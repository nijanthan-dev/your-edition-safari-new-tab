import { describe, expect, test } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import { runHomepageBuild, type BrowserBridge, type KVStore } from "@homepage/agent-core";
import { pageFromWrite } from "../packages/agent-core/orchestrator";
import { OUTPUT_PATH } from "../packages/agent-core/prompt";
import { fixtureHistory } from "./node-bridge";

const PAGE = "<!doctype html><html><body>Today</body></html>";

describe("pageFromWrite", () => {
  test("takes the page from a write to the output file", () => {
    expect(pageFromWrite("write", { file_path: OUTPUT_PATH, content: PAGE })).toBe(PAGE);
    expect(pageFromWrite("write", { path: "homepage.html", content: "```html\n" + PAGE + "\n```" })).toBe(PAGE);
  });

  test("ignores other tools, other files and empty content", () => {
    expect(pageFromWrite("read", { file_path: OUTPUT_PATH, content: PAGE })).toBeNull();
    expect(pageFromWrite("write", { file_path: "/mnt/session/outputs/notes.html", content: PAGE })).toBeNull();
    expect(pageFromWrite("write", { file_path: "/tmp/myhomepage.html", content: PAGE })).toBeNull();
    expect(pageFromWrite("write", { file_path: OUTPUT_PATH, content: "  " })).toBeNull();
  });
});

/**
 * The output listing can come back empty after the agent wrote the page. The
 * build must take the page from the agent's write call, not fail.
 */
test("recovers the page from the write call when the output listing is empty", async () => {
  const log: any[] = [];
  const write = { id: "w", type: "agent.tool_use", name: "write", input: { file_path: OUTPUT_PATH, content: PAGE } };
  const message = { id: "msg", type: "agent.message", content: [{ type: "text", text: "I saved it." }] };
  const idle = { id: "idle", type: "session.status_idle", stop_reason: { type: "end_turn" } };

  async function* stream() {
    log.push(write, message, idle);
    yield write;
    yield message;
    yield idle;
  }

  const client = { beta: {
    agents: { retrieve: async () => ({}), update: async () => ({}) },
    environments: { retrieve: async () => ({}) },
    sessions: {
      create: async () => ({ id: "session" }),
      retrieve: async () => ({ status: "idle" }), delete: async () => {},
      resources: { add: async (_id: string, body: any) => ({ mount_path: body.mount_path }) },
      events: {
        stream: async () => stream(),
        list: async function* () { yield* [...log]; },
        send: async (_id: string, body: any) => {
          log.push(...body.events.map((e: any, i: number) => ({ id: `user-${log.length + i}`, ...e })));
        },
      },
    },
    files: {
      list: async function* () {},
      download: async () => new Response(""),
      upload: async () => ({ id: "file-1" }),
      delete: async () => {},
    },
  } } as unknown as Anthropic;
  const store: KVStore = {
    get: async <T>(key: string) => (key === "uploadedFileIds" ? [] : "cached") as T,
    set: async () => {}, remove: async () => {},
  };
  const bridge: BrowserBridge = {
    getHistory: async () => ({ sites: fixtureHistory(), totalSitesSeen: fixtureHistory().length }),
    getPageHtml: async () => ({ pages: [], failed: [] }),
  };

  const result = await runHomepageBuild({ client, store, bridge });

  expect(result.code).toBe(PAGE);
  expect(result.source).toBe("write-event");
}, 15_000);
