import Anthropic from "@anthropic-ai/sdk";
import { discardSession, runHomepageBuild, runHomepageBuildChat, type RunPhase } from "@homepage/agent-core";
import { shouldAutoRebuild } from "./auto-rebuild";
import { browserBridge } from "./browser-bridge";
import { explainBuildError } from "./host-access";
import {
  INITIAL_BUILD_STATE,
  LOG_RETENTION,
  reduce,
  stepForPhase,
  type BuildMsg,
  type BuildState,
  type PageMsg,
} from "./protocol";
import {
  KEYS,
  extensionStore,
  hasProviderKey,
  loadHomepage,
  loadSettings,
  saveCache,
  saveHomepage,
  type ActiveBuild,
  type Settings,
} from "./storage";
import { BROWSER_NAME } from "./platform";

type Port = Parameters<Parameters<typeof browser.runtime.onConnect.addListener>[0]>[0];

/**
 * While a turn is active, ping a cheap chrome API on this interval to reset the
 * ~30s MV3 idle-unload timer. The ~1 min alarm heartbeat is the slower safety
 * net that reattaches after an unexpected kill.
 */
const KEEPALIVE_INTERVAL_MS = 20_000;
/** Times a build that the browser stopped is resumed or started again, before it gives up. */
const MAX_RESTARTS = 3;

/** Storage snapshots are throttled so narration deltas don't flood chrome.storage. */
const SNAPSHOT_THROTTLE_MS = 2_000;
/** A late-joining tab doesn't need the whole narration, just enough to look alive. */
const NARRATION_STORAGE_CAP = 2_000;

/**
 * Owns the single build. Runs `runHomepageBuild` in the worker, holds live state,
 * enforces a single-flight lock, broadcasts progress to every connected tab,
 * mirrors a throttled snapshot to storage, and reattaches to an interrupted run
 * on wake.
 *
 * There is one instance per service worker — i.e. one per browser profile — so
 * single-flight is per-profile, which is the right grain.
 */
export class BuildManager {
  private state: BuildState = { ...INITIAL_BUILD_STATE };
  private readonly ports = new Set<Port>();
  private controller: AbortController | null = null;
  private running = false;
  private keepalive: ReturnType<typeof setInterval> | null = null;
  private lastSnapshotAt = 0;
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set when the provider or a key changed mid-build: start again once the cancel lands. */
  private restartPending = false;

  // ---- port lifecycle ------------------------------------------------------

  attach(port: Port) {
    this.ports.add(port);
    port.onMessage.addListener((raw: unknown) => this.onPageMessage(port, raw as PageMsg));
    port.onDisconnect.addListener(() => this.ports.delete(port));
  }

  private onPageMessage(port: Port, msg: PageMsg) {
    switch (msg.kind) {
      case "subscribe":
        this.send(port, { kind: "snapshot", state: this.state });
        break;
      case "startBuild":
        void this.startBuild({ resume: msg.resume });
        break;
      case "cancel":
        this.cancel();
        break;
    }
  }

  private send(port: Port, msg: BuildMsg) {
    try {
      port.postMessage(msg);
    } catch {
      // Port went away between the has-check and the post; drop it.
      this.ports.delete(port);
    }
  }

  private broadcast(msg: BuildMsg) {
    for (const port of [...this.ports]) this.send(port, msg);
  }

  // ---- heartbeat -----------------------------------------------------------

  /**
   * Called on worker wake and on every alarm tick. If a session was left
   * mid-flight, reattach and continue (lossless — the orchestrator replays the
   * event log and re-answers orphaned tool calls). Otherwise, consider the daily
   * rebuild. The single-flight lock is the arbiter that keeps these from racing.
   */
  async tick() {
    if (this.running) {
      // A run is live but the worker may have just woken; make sure the
      // self-keepalive is ticking so the active turn stays warm.
      this.startKeepalive();
      return;
    }

    // A build this worker did not see end: the browser stopped the worker.
    // An Anthropic session resumes from its event log; any other build starts
    // again, and the page and filter caches make it continue where it stopped.
    const [settings, sessionId, interrupted] = await Promise.all([
      loadSettings(),
      extensionStore.get<string>(KEYS.activeSessionId),
      extensionStore.get<ActiveBuild>(KEYS.activeBuild),
    ]);
    const resumable = await this.dropStaleSession(settings, sessionId);
    if (interrupted || resumable) {
      const attempts = interrupted?.attempts ?? 0;
      if (attempts >= MAX_RESTARTS) {
        // Give up on the session too, or the next tick would resume it with a new count.
        if (resumable) await this.discardAnthropicSession(resumable, settings.apiKey);
        await extensionStore.remove(KEYS.activeBuild);
        const message = `${BROWSER_NAME} stopped the build several times. Keep a Your Edition tab open, then try again.`;
        this.state = { ...INITIAL_BUILD_STATE, phase: "error", error: message };
        this.broadcast({ kind: "error", message });
        await this.mirror(true);
        return;
      }
      void this.startBuild({ resume: Boolean(resumable), attempt: attempts + 1 });
      return;
    }

    await this.maybeAutoRebuild(settings);
  }

  /** Whether opening the day's first tab should already show a fresh homepage. */
  private async maybeAutoRebuild(settings: Settings) {
    const [homepage, lastAttempt] = await Promise.all([
      loadHomepage(),
      extensionStore.get<string>(KEYS.lastAutoBuildAttempt),
    ]);
    const now = new Date();

    if (
      !shouldAutoRebuild({
        enabled: settings.autoRebuild,
        hasApiKey: hasProviderKey(settings),
        isRunning: this.running,
        lastBuildTimestamp: homepage?.timestamp,
        lastAutoAttemptTimestamp: lastAttempt,
        now,
      })
    ) {
      return;
    }

    // Stamp the attempt before starting so a second wake (or a cancel/failure)
    // doesn't re-trigger it this morning.
    await extensionStore.set(KEYS.lastAutoBuildAttempt, now.toISOString());
    void this.startBuild({ resume: false });
  }

  // ---- the build -----------------------------------------------------------

  /**
   * The chosen provider always wins: a leftover Anthropic session is kept only
   * while Anthropic is chosen. Otherwise it is deleted. Returns the session to resume.
   */
  private async dropStaleSession(settings: Settings, sessionId: string | undefined): Promise<string | undefined> {
    if (!sessionId || settings.provider === "anthropic") return sessionId;
    await this.discardAnthropicSession(sessionId, settings.apiKey);
    return undefined;
  }

  /** Delete a leftover Anthropic session and its uploads; clear the IDs even if that fails. */
  private async discardAnthropicSession(sessionId: string, apiKey: string | null) {
    console.log("[BuildManager] provider is not Anthropic — discarding the interrupted Anthropic session");
    // discardSession clears both IDs; without a key (or if it fails), clear them here.
    const discarded = apiKey
      ? await discardSession(new Anthropic({ apiKey, dangerouslyAllowBrowser: true }), extensionStore, sessionId).then(
          () => true,
          () => false,
        )
      : false;
    if (!discarded) {
      await extensionStore.remove(KEYS.activeSessionId);
      await extensionStore.remove(KEYS.uploadedFileIds);
    }
  }

  async startBuild(opts: { resume?: boolean; attempt?: number } = {}) {
    if (this.running) {
      console.log("[BuildManager] startBuild ignored — a build is already running");
      return; // single-flight: a second start just attaches.
    }

    // Claim the lock before the first await. On wake, tick() fires from several
    // listeners at once (top level, onStartup, onInstalled, the alarm); if the
    // lock waited for loadSettings, each of them would start its own session.
    this.running = true;
    this.controller = new AbortController();

    try {
      const [settings, storedSession] = await Promise.all([
        loadSettings(),
        extensionStore.get<string>(KEYS.activeSessionId),
      ]);
      const { apiKey, systemPrompt } = settings;
      if (!hasProviderKey(settings)) {
        // Manual builds are gated behind the key-setup screen and auto-builds
        // require a key, so this only happens if the key was removed.
        console.warn("[BuildManager] startBuild aborted — no API key in storage");
        const message =
          settings.provider === "chat"
            ? "No API key found for the chosen provider. Add it in Settings and try again."
            : "No Anthropic API key found. Add your key and try again.";
        this.state = { ...INITIAL_BUILD_STATE, phase: "error", error: message };
        this.broadcast({ kind: "error", message });
        return;
      }

      this.state = { ...INITIAL_BUILD_STATE, running: true, phase: "setup" };
      this.broadcast({ kind: "snapshot", state: this.state });
      this.startKeepalive();
      console.log("[BuildManager] build started", { resume: Boolean(opts.resume) });

      const callbacks = {
        onPhase: (phase: RunPhase, detail?: string) => this.onPhase(phase, detail),
        onText: (chunk: string) => this.onText(chunk),
        onLog: (line: string) => this.onLog(line),
      };
      const blockedSites = async () => (await loadSettings()).blockedSites;
      // A resume request (an old tab's button) only applies to Anthropic; with
      // another provider, the old session is deleted first.
      const leftover = await this.dropStaleSession(settings, storedSession);
      const record: ActiveBuild = { attempts: opts.attempt ?? 0 };
      await extensionStore.set(KEYS.activeBuild, record);
      if (opts.attempt) this.onLog(`${BROWSER_NAME} stopped the build; continuing (attempt ${opts.attempt} of ${MAX_RESTARTS})`);

      // The key is the user's own, read from local storage — there is no server
      // to hide it behind. See ARCHITECTURE.md → Privacy.
      const result =
        settings.provider === "chat"
          ? // No session to resume: the chat loop lives only as long as this worker.
            await runHomepageBuildChat({
              baseUrl: settings.chatBaseUrl,
              apiKey: settings.chatApiKey!,
              model: settings.chatModel,
              bridge: browserBridge,
              userSystemPrompt: systemPrompt,
              blockedSites,
              signal: this.controller.signal,
              callbacks,
            })
          : await runHomepageBuild({
              client: new Anthropic({ apiKey: apiKey!, dangerouslyAllowBrowser: true }),
              bridge: browserBridge,
              store: extensionStore,
              userSystemPrompt: systemPrompt,
              blockedSites,
              resumeSessionId: opts.resume ? leftover : undefined,
              signal: this.controller.signal,
              callbacks,
            });

      // Persist the page's HTML; the new tab shows it in a frame that runs no scripts.
      await saveHomepage(result.code);

      this.state = { ...this.state, running: false, phase: "done" };
      this.broadcast({ kind: "done", code: result.code });
      await this.mirror(true);
      console.log("[BuildManager] build done", { bytes: result.code.length, source: result.source });
    } catch (error) {
      // A cancel is not a failure. For a provider change, the restart below takes
      // over. For the user's Cancel, the tabs go back to where they were.
      if (this.controller?.signal.aborted) {
        console.log("[BuildManager] build cancelled", { restart: this.restartPending });
        if (!this.restartPending) {
          this.state = { ...INITIAL_BUILD_STATE };
          this.broadcast({ kind: "snapshot", state: this.state });
          await this.mirror(true);
        }
        return;
      }
      const message = await explainBuildError(error);
      this.state = { ...this.state, running: false, phase: "error", error: message };
      this.broadcast({ kind: "error", message });
      await this.mirror(true);
      this.notifyFailure(message);
      console.error("[BuildManager] build failed", error);
    } finally {
      this.running = false;
      this.controller = null;
      this.stopKeepalive();
      // Reached only when this worker saw the build end (done, failed or
      // cancelled); a stopped worker never gets here and leaves the record set.
      await extensionStore.remove(KEYS.activeBuild);
      if (this.restartPending) {
        this.restartPending = false;
        void this.startBuild();
      }
    }
  }

  /**
   * The provider or a key changed. A running build is cancelled and started
   * again with the new settings; pages read in the cancelled build are reused
   * from the page cache (browser-bridge.ts), so only the model calls repeat.
   */
  restartIfRunning() {
    if (!this.running) return;
    console.log("[BuildManager] provider settings changed — restarting the build");
    this.restartPending = true;
    this.cancel();
  }

  cancel() {
    this.controller?.abort();
  }

  // ---- callback fan-out ----------------------------------------------------

  /** Apply a progress message to the worker's state with the tabs' reducer, then send it. */
  private progress(msg: BuildMsg) {
    this.state = reduce(this.state, msg);
    this.broadcast(msg);
    void this.mirror(false);
  }

  private onPhase(phase: RunPhase, detail?: string) {
    this.progress({ kind: "phase", phase, stepIndex: stepForPhase(phase) ?? this.state.stepIndex, detail: detail ?? "" });
  }

  private onText(chunk: string) {
    this.progress({ kind: "text", chunk });
  }

  private onLog(line: string) {
    this.progress({ kind: "log", line });
  }

  // ---- storage mirror ------------------------------------------------------

  /**
   * Mirror a lightweight snapshot to storage so a tab that opens while the worker
   * is asleep paints last-known state instantly; the heartbeat then revives the
   * live run. Deltas go over the port; storage only gets a throttled snapshot.
   */
  private async mirror(force: boolean) {
    const now = Date.now();
    if (!force && now - this.lastSnapshotAt < SNAPSHOT_THROTTLE_MS) {
      this.snapshotTimer ??= setTimeout(() => {
        this.snapshotTimer = null;
        void this.mirror(true);
      }, SNAPSHOT_THROTTLE_MS);
      return;
    }

    this.lastSnapshotAt = now;
    if (this.snapshotTimer) {
      clearTimeout(this.snapshotTimer);
      this.snapshotTimer = null;
    }

    const trimmed: BuildState = {
      ...this.state,
      narration: this.state.narration.slice(-NARRATION_STORAGE_CAP),
      logs: this.state.logs.slice(-LOG_RETENTION),
    };
    // The snapshot only paints a tab faster. A failed write (a full storage quota)
    // must never turn a finished build into a failed one.
    await saveCache(KEYS.buildSnapshot, trimmed);
  }

  // ---- worker keepalive ----------------------------------------------------

  private startKeepalive() {
    this.keepalive ??= setInterval(() => {
      // A cheap chrome API call resets the ~30s idle-unload timer while a turn is
      // in flight (the in-flight session fetch does most of the work; this covers
      // the gaps between requests).
      void browser.runtime.getPlatformInfo();
    }, KEEPALIVE_INTERVAL_MS);
  }

  private stopKeepalive() {
    if (this.keepalive) clearInterval(this.keepalive);
    this.keepalive = null;
  }

  // ---- failure surfacing ---------------------------------------------------

  private notifyFailure(message: string) {
    // Only ping when nobody is watching — an open tab already shows the error
    // inline. A headless daily build that fails otherwise vanishes silently.
    if (this.ports.size > 0) return;
    try {
      browser.notifications.create({
        type: "basic",
        iconUrl: browser.runtime.getURL("/icon/128.png"),
        title: "Homepage build failed",
        message: message.slice(0, 200),
      });
    } catch {
      // notifications permission missing or API unavailable — nothing else to do.
    }
  }
}
