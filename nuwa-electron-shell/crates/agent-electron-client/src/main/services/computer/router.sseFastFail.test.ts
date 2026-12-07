/**
 * GET /computer/progress/{session_id} — a prompt that ended before the stream opened
 *
 * 2026-12-04: the frontend opens its progress stream only after /chat responds.
 * A prompt rejected within those few hundred ms pushed its `error` with no client
 * connected, and the close right after promptEnd wiped the buffer: the late stream
 * replayed nothing and the UI stayed "working" forever. The terminal event must be
 * replayed to the late stream, which is then closed like a live one would have been.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as http from "http";
import type { AddressInfo } from "net";

vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../bootstrap/logConfig", () => ({
  getPerfLogger: () => ({ info: vi.fn() }),
}));

vi.mock("../engines/perf/firstTokenTrace", () => ({
  firstTokenTrace: { trace: vi.fn() },
}));

vi.mock("../startupPorts", () => ({
  getConfiguredPorts: () => ({ fileServer: 18080, computer: 60006 }),
}));

vi.mock("../packages/fileServerHealth", () => ({
  checkFileServerHealth: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock("./devcomputerAutoReload", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./devcomputerAutoReload")>()),
  shouldAutoReload: vi.fn(() => false),
  reloadEngineForRequest: vi.fn(),
  attachReloadedToChatResult: vi.fn((result: unknown) => result),
}));

vi.mock("./ensureChatSessionId", () => ({
  ensureSessionIdFromRegistry: vi.fn(),
}));

vi.mock("./closeStaleSseForChat", () => ({
  closeStaleSseBeforeChat: vi.fn(),
}));

const agentState = vi.hoisted(() => ({ hasRunningEngines: true, hasEngine: true }));

vi.mock("../engines/unifiedAgent", () => ({
  agentService: {
    isReady: true,
    get hasRunningEngines() {
      return agentState.hasRunningEngines;
    },
    getAcpEngine: () => (agentState.hasEngine ? {} : null),
  },
}));

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return {
    ...actual,
    existsSync: vi.fn(() => true),
  };
});

import { handleRequest } from "./router";
import {
  pushSseEvent,
  settleSsePromptEnd,
  getSseEventBufferSize,
  closeAndClearAllSseClients,
} from "./sseManager";

/** What a prompt rejected 3 ms after /chat responded leaves behind, with no client connected. */
function fastFail(sessionId: string, description: string): void {
  pushSseEvent(sessionId, "prompt_start", {
    sessionId,
    messageType: "sessionPromptStart",
    subType: "prompt_start",
    data: { request_id: "req-fast-fail" },
  });
  pushSseEvent(sessionId, "error", {
    sessionId,
    messageType: "sessionPromptEnd",
    subType: "error",
    data: { reason: "error", description },
  });
  settleSsePromptEnd(sessionId, "error");
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`timeout: ${label}`)), ms),
    ),
  ]);
}

/** Resolves with the whole body once the server closes the stream. */
async function readUntilClosed(url: string): Promise<string> {
  const res = await fetch(url);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  return res.text();
}

describe("GET /computer/progress — prompt ended before the stream opened", () => {
  let server: http.Server;
  let base: string;

  beforeEach(async () => {
    closeAndClearAllSseClients();
    agentState.hasRunningEngines = true;
    agentState.hasEngine = true;
    server = http.createServer((req, res) => {
      void handleRequest(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    closeAndClearAllSseClients();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections?.();
  });

  it("replays the buffered prompt_start + error to the late stream, then closes it", async () => {
    const sessionId = "ses-fast-fail";
    fastFail(sessionId, "The Chat thinking_off mechanism requires Nuwax Harness");

    const body = await withTimeout(
      readUntilClosed(`${base}/computer/progress/${sessionId}`),
      3000,
      "the stream must close after replaying the terminal event",
    );

    expect(body).toContain("event: prompt_start");
    expect(body).toContain("event: error");
    expect(body).toContain("requires Nuwax Harness");
    // Closed right after the replay: no keep-alive heartbeats.
    expect(body).not.toContain("event: ping");
    expect(getSseEventBufferSize(sessionId)).toBe(0);
  });

  it("delivers the buffered error once; a reconnect gets the idle placeholder", async () => {
    const sessionId = "ses-fast-fail-reconnect";
    fastFail(sessionId, "boom");
    agentState.hasRunningEngines = false;

    const first = await withTimeout(
      readUntilClosed(`${base}/computer/progress/${sessionId}`),
      3000,
      "idle stream with a buffered end must close",
    );
    expect(first).toContain("event: error");
    expect(first).not.toContain("Agent has no task in progress");

    const second = await withTimeout(
      readUntilClosed(`${base}/computer/progress/${sessionId}`),
      3000,
      "idle stream must close",
    );
    expect(second).toContain("Agent has no task in progress");
    expect(second).not.toContain("event: error");
  });

  it("keeps streaming a prompt that is still running", async () => {
    const sessionId = "ses-running";
    pushSseEvent(sessionId, "prompt_start", {
      sessionId,
      messageType: "sessionPromptStart",
      subType: "prompt_start",
    });
    pushSseEvent(sessionId, "agent_message_chunk", {
      sessionId,
      messageType: "agentSessionUpdate",
      subType: "agent_message_chunk",
      data: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } },
    });

    const controller = new AbortController();
    try {
      const res = await fetch(`${base}/computer/progress/${sessionId}`, {
        signal: controller.signal,
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      while (!text.includes("agent_message_chunk")) {
        const { value, done} = await withTimeout(reader.read(), 3000, "replayed chunks");
        if (done) throw new Error("stream closed while the prompt is still running");
        text += decoder.decode(value, { stream: true });
      }
      expect(text).toContain("event: prompt_start");
      expect(text).toContain("event: agent_message_chunk");
    } finally {
      controller.abort();
    }
  });
});
