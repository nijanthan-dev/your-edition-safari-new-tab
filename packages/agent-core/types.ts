/**
 * Contracts shared by every host that can drive the homepage agent.
 *
 * The orchestrator is deliberately ignorant of *where* it runs. The extension
 * supplies a bridge backed by `chrome.history` / `chrome.tabs`; the Node test
 * harness supplies one backed by fixtures and `fetch`. Nothing in this package
 * may import `chrome`, `browser`, or `node:*`.
 */

/** One domain's worth of browsing history, narrowed to fit in a context window. */
export interface SiteDigest {
  domain: string;
  visits: number;
  pages: number;
  /** ISO 8601 — the model reasons about dates, not epoch milliseconds. */
  lastVisit: string;
  score: number;
  /** Capped. Page URLs never reach the model. */
  sampleTitles: string[];
}

export interface GetHistoryResult {
  windowDays: number;
  /** What the model is *not* seeing. Without this it assumes the digest is exhaustive. */
  totalSitesSeen: number;
  sites: SiteDigest[];
}

/** A page whose HTML now lives in the session sandbox rather than in context. */
export interface PageRef {
  url: string;
  title: string;
  /**
   * The path the sandbox actually resolved, read back off the `resources.add()`
   * response. Never the path we asked for — the API re-roots every file resource
   * under `/mnt/session/uploads/`, so a requested `/workspace/x.html` lands at
   * `/mnt/session/uploads/workspace/x.html`.
   */
  mountPath: string;
  /** Lets the model choose grep-first over read-whole. */
  bytes: number;
}

export interface GetPageHtmlResult {
  pages: PageRef[];
  /** Surfaced, never swallowed: partial failure is information the model needs. */
  failed: Array<{ url: string; reason: string }>;
}

/** Raw per-domain history, as a BrowserBridge returns it — before `buildHistoryDigest` narrows it. */
export interface RawSiteMetadata {
  domain: string;
  totalVisits: number;
  uniquePages: number;
  lastVisitTime: number;
  averageVisitsPerDay: number;
  titles: string[];
  relevanceScore: number;
}

/** What a BrowserBridge's getPageHtml returns: the pages it read, and why the others failed. */
export interface PageHtmlReport {
  pages: ScrapedPage[];
  failed: Array<{ url: string; reason: string }>;
}

export interface ScrapedPage {
  url: string;
  /** Where the page ended up after redirects, when the host can tell. */
  finalUrl?: string;
  /** The address the browser connected to for the page, when the host can tell it is not a proxy's. */
  ip?: string;
  title: string;
  html: string;
}

/**
 * The two capabilities only a real browser has. Everything else the agent needs
 * (a filesystem, grep, read) comes from the host: the session sandbox for
 * Anthropic, or the chat loop's in-memory files.
 */
export interface BrowserBridge {
  getHistory(args: {
    daysToAnalyze: number;
    maxResults: number;
  }): Promise<{ sites: RawSiteMetadata[]; totalSitesSeen: number }>;

  getPageHtml(args: {
    urls: string[];
    loadDelayMs?: number;
    /** Short progress notes ("read page 2 of 3"), shown under the step and in the log. */
    onProgress?: (detail: string) => void;
  }): Promise<PageHtmlReport>;
}

/** Minimal persistence. `chrome.storage.local` in the extension, a JSON file in Node. */
export interface KVStore {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

export type RunPhase =
  | "setup"
  | "session-create"
  | "thinking"
  | "history"
  | "scraping"
  | "analyzing"
  | "writing"
  | "cleanup"
  | "done"
  | "error";

export interface RunCallbacks {
  onPhase?(phase: RunPhase, detail?: string): void;
  /** Streamed assistant prose, for a progress panel. */
  onText?(text: string): void;
  onLog?(line: string): void;
}

export interface HomepageBuildResult {
  code: string;
  sessionId: string;
  /** The finished page's HTML. */
  /** Where the page came from: a session output file, the agent's last write to it, or a fenced block in the final message. */
  source: "session-output" | "write-event" | "message-fence";
}
