/**
 * SSE session close on prompt turn end
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ServerResponse } from "http";

vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../bootstrap/logConfig", () => ({
  getPerfLogger: () => ({ info: vi.fn() }),
}));

vi.mock("../engines/perf/firstTokenTrace", () => ({
  firstTokenTrace: { trace: vi.fn() },
}));

import {
  closeSseClientsForSession,
  collectOpenSseSessionIdsForProjectKeys,
  shouldCloseSseAfterPromptEnd,
  getSseEventBufferSize,
  pushSseEvent,
  sseClients,
  registerSseClient,
  bindSessionFirstTokenContext,
  closeAndClearAllSseClients,
  clearSseEventBuffer,
  clearAllSseEventBuffers,
  settleSsePromptEnd,
  replayUndeliveredPromptEnd,
} from "./sseManager";

function mockResponse(): ServerResponse {
  return { end: vi.fn(), write: vi.fn() } as unknown as ServerResponse;
}

describe("shouldCloseSseAfterPromptEnd", () => {
  it.each([
    "end_turn",
    "max_tokens",
    "max_turn_requests",
    "refusal",
    "cancelled",
    "error",
  ])("returns true for terminal reason %s", (reason) => {
    expect(shouldCloseSseAfterPromptEnd(reason)).toBe(true);
  });

  it("returns true when reason is undefined (defaults to end_turn)", () => {
    expect(shouldCloseSseAfterPromptEnd(undefined)).toBe(true);
  });

  it("returns false for mcp_reconnecting", () => {
    expect(shouldCloseSseAfterPromptEnd("mcp_reconnecting")).toBe(false);
  });

  it("returns true for unknown stop reasons", () => {
    expect(shouldCloseSseAfterPromptEnd("custom_stop")).toBe(true);
  });
});

describe("closeSseClientsForSession", () => {
  const sessionId = "ses-close-test";

  beforeEach(() => {
    sseClients.clear();
  });

  it("ends all registered clients and removes session from map", () => {
    const res1 = mockResponse();
    const res2 = mockResponse();
    registerSseClient(sessionId, res1);
    registerSseClient(sessionId, res2);

    closeSseClientsForSession(sessionId);

    expect(res1.end).toHaveBeenCalledTimes(1);
    expect(res2.end).toHaveBeenCalledTimes(1);
    expect(sseClients.has(sessionId)).toBe(false);
  });

  it("clears buffered events for the session", () => {
    pushSseEvent(sessionId, "prompt_start", { sessionId });
    expect(getSseEventBufferSize(sessionId)).toBe(1);

    closeSseClientsForSession(sessionId);

    expect(getSseEventBufferSize(sessionId)).toBe(0);
  });

  it("is a no-op for empty sessionId", () => {
    expect(() => closeSseClientsForSession("")).not.toThrow();
  });
});

describe("settleSsePromptEnd", () => {
  // 2026-12-04: the frontend opens its progress stream only after /chat
  // responds. A prompt rejected within those few hundred ms pushed its
  // `error` with no client connected, and the close right after wiped the
  // buffer — the late connector replayed nothing and the UI stayed "working".
  const sessionId = "ses-settle-test";

  beforeEach(() => {
    closeAndClearAllSseClients();
  });

  it("keeps the buffered terminal event for the late connector when no client is connected", () => {
    pushSseEvent(sessionId, "prompt_start", { sessionId });
    pushSseEvent(sessionId, "error", {
      sessionId,
      messageType: "sessionPromptEnd",
      subType: "error",
      data: { reason: "error", description: "rejected before the stream opened" },
    });

    settleSsePromptEnd(sessionId, "error");

    expect(getSseEventBufferSize(sessionId)).toBe(2);
    const late = mockResponse();
    expect(replayUndeliveredPromptEnd(sessionId, late)).toBe(2);
    const wire = late.write.mock.calls.map(call => String(call[0])).join("");
    expect(wire).toContain("event: prompt_start");
    expect(wire).toContain("event: error");
    expect(wire).toContain("rejected before the stream opened");
    // Delivered once, like a live delivery; the buffer goes with it.
    expect(getSseEventBufferSize(sessionId)).toBe(0);
    expect(replayUndeliveredPromptEnd(sessionId, mockResponse())).toBe(0);
  });

  it("closes live clients and clears the buffer as before", () => {
    const res = mockResponse();
    registerSseClient(sessionId, res);
    pushSseEvent(sessionId, "end_turn", { sessionId });

    settleSsePromptEnd(sessionId, "end_turn");

    expect(String(res.write.mock.calls[0]?.[0])).toContain("event: end_turn");
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(sseClients.has(sessionId)).toBe(false);
    expect(getSseEventBufferSize(sessionId)).toBe(0);
    expect(replayUndeliveredPromptEnd(sessionId, mockResponse())).toBe(0);
  });

  it("leaves the buffer alone on mcp_reconnecting", () => {
    pushSseEvent(sessionId, "mcp_reconnecting", { sessionId });

    settleSsePromptEnd(sessionId, "mcp_reconnecting");

    expect(getSseEventBufferSize(sessionId)).toBe(1);
    expect(replayUndeliveredPromptEnd(sessionId, mockResponse())).toBe(0);
    expect(getSseEventBufferSize(sessionId)).toBe(1);
  });

  it("is a no-op without a buffer", () => {
    expect(() => settleSsePromptEnd(sessionId, "end_turn")).not.toThrow();
    expect(() => settleSsePromptEnd("", "end_turn")).not.toThrow();
    expect(replayUndeliveredPromptEnd(sessionId, mockResponse())).toBe(0);
  });

  it("clearing the buffer (new /chat, cancel, stop) drops the undelivered end", () => {
    pushSseEvent(sessionId, "error", { sessionId });
    settleSsePromptEnd(sessionId, "error");

    clearSseEventBuffer(sessionId);

    expect(replayUndeliveredPromptEnd(sessionId, mockResponse())).toBe(0);
  });

  it("clearAllSseEventBuffers drops every undelivered end", () => {
    pushSseEvent(sessionId, "error", { sessionId });
    settleSsePromptEnd(sessionId, "error");

    clearAllSseEventBuffers();

    expect(replayUndeliveredPromptEnd(sessionId, mockResponse())).toBe(0);
  });
});

describe("collectOpenSseSessionIdsForProjectKeys", () => {
  beforeEach(() => {
    closeAndClearAllSseClients();
  });

  it("finds open SSE via TTFT projectId even when registry points elsewhere", () => {
    const orphan = "ses-orphan";
    registerSseClient(orphan, mockResponse());
    bindSessionFirstTokenContext(orphan, {
      requestId: "r1",
      projectId: "1553934",
      engine: "nuwaxcode",
      chatReceivedAt: Date.now(),
      isNewSession: false,
    });

    const ids = collectOpenSseSessionIdsForProjectKeys(["1553934"]);
    expect(ids).toContain(orphan);
  });
});
