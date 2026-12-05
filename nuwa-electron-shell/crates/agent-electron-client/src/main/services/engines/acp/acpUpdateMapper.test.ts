// Fork (2026-12-05): the engine's "reasoning off fell back to the vendor
// default" notice rides `session_info_update._meta.codex.reasoningControl`.
// It becomes a non-assistant `computer:progress` message (subType
// `session_notice`, the SSE channel the web client reads), deduped per turn;
// a title-only update keeps its old shape.
import { describe, expect, it, vi } from "vitest";

vi.mock("electron-log", () => ({
    default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { mapAcpUpdateToEvents } from "./acpUpdateMapper";

const acpSessionId = "acp-session-1";

function infoUpdate(meta: Record<string, unknown>, title?: string) {
    return {
        sessionUpdate: "session_info_update",
        ...(title === undefined ? {} : { title }),
        _meta: meta,
    } as never;
}

const fallbackMeta = {
    codex: {
        reasoningControl: {
            turnId: "turn-1",
            requested: "none",
            effective: "vendor_default",
            reason: "off_encoding_unknown",
        },
    },
};

describe("acpUpdateMapper session_info_update reasoningControl", () => {
    it("emits a session.notice (never a message) with the turn id and the engine's fields", () => {
        const mapped = mapAcpUpdateToEvents(acpSessionId, infoUpdate(fallbackMeta), "test");
        expect(mapped.events).toHaveLength(1);
        const notice = mapped.events[0]!;
        expect(notice.event).toBe("computer:progress");
        expect(notice.payload).toMatchObject({
            sessionId: acpSessionId,
            messageType: "agentSessionUpdate",
            subType: "session_notice",
            data: {
                kind: "reasoning_control_vendor_default",
                turnId: "turn-1",
                requested: "none",
                effective: "vendor_default",
                reason: "off_encoding_unknown",
            },
        });
        expect(mapped.sessionTitle).toBeUndefined();
    });

    it("dedupes per session and turn, and reports the next turn on its own", () => {
        // The engine emits once per turn; a replayed or re-delivered update
        // must not toast twice. The next turn has a new turn id.
        mapAcpUpdateToEvents(acpSessionId, infoUpdate(fallbackMeta), "test");
        const replay = mapAcpUpdateToEvents(acpSessionId, infoUpdate(fallbackMeta), "test");
        expect(replay.events).toEqual([]);
        const nextTurn = mapAcpUpdateToEvents(
            acpSessionId,
            infoUpdate({
                codex: { reasoningControl: { ...fallbackMeta.codex.reasoningControl, turnId: "turn-2" } },
            }),
            "test",
        );
        expect(nextTurn.events).toHaveLength(1);
        expect(nextTurn.events[0]?.payload).toMatchObject({ data: { turnId: "turn-2" } });
    });

    it("keeps a title-only update exactly as before and ignores unrelated or malformed meta", () => {
        const titled = mapAcpUpdateToEvents(acpSessionId, infoUpdate({}, "New title"), "test");
        expect(titled.events).toEqual([{ event: "session.updated", payload: { sessionId: acpSessionId, title: "New title" } }]);
        expect(titled.sessionTitle).toBe("New title");

        for (const meta of [
            undefined,
            {},
            { codex: {} },
            { codex: { reasoningControl: null } },
            { codex: { reasoningControl: { requested: "none" } } },
            { codex: { reasoningControl: { turnId: "" } } },
        ]) {
            const mapped = mapAcpUpdateToEvents(acpSessionId, infoUpdate(meta as Record<string, unknown>), "test");
            expect(mapped.events).toEqual([]);
        }
    });

    it("does not touch assistant or thought streams", () => {
        const mapped = mapAcpUpdateToEvents(acpSessionId, infoUpdate(fallbackMeta), "test");
        expect(mapped.events.every((event) => event.event === "computer:progress")).toBe(true);
    });
});
