/**
 * ACP sessionUpdate → 内部事件映射（纯函数，从 AcpEngine.handleAcpSessionUpdate 提取）
 *
 * 仅负责把（已 normalize 的）ACP update 翻译成事件描述数组；
 * terminating 抑制、permission-gated normalize、session.title 回写等
 * 与会话状态相关的处理仍在 AcpEngine。
 */

import log from "electron-log";
import type {
  AcpSessionUpdate,
  AcpAgentMessageChunk,
  AcpAgentThoughtChunk,
  AcpToolCall,
  AcpToolCallUpdate,
  AcpSessionInfoUpdate,
} from "./acpClient";
import { safeStringify } from "../utils/safeStringify";

export interface MappedAcpUpdate {
  events: Array<{ event: string; payload: Record<string, unknown> }>;
  /** session_info_update 携带新标题时由调用方回写 AcpSession.title */
  sessionTitle?: string;
}

/** Turn ids whose reasoning-control fallback notice was already emitted, so a
 * replayed `session_info_update` does not toast twice; the next turn carries a
 * new id and is reported on its own. */
const noticedReasoningControlTurns = new Set<string>();

interface ReasoningControlMeta {
  turnId: string;
  requested: string;
  effective: string;
  reason: string | null;
}

function readReasoningControl(meta: unknown): ReasoningControlMeta | null {
  const codex = (meta as { codex?: { reasoningControl?: unknown } } | undefined)?.codex;
  const raw = codex?.reasoningControl;
  if (raw === null || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const turnId = record.turnId;
  if (typeof turnId !== "string" || turnId.length === 0) return null;
  return {
    turnId,
    requested: String(record.requested ?? ""),
    effective: String(record.effective ?? ""),
    reason: typeof record.reason === "string" ? record.reason : null,
  };
}

export function mapAcpUpdateToEvents(
  acpSessionId: string,
  update: AcpSessionUpdate,
  logTag: string,
): MappedAcpUpdate {
  switch (update.sessionUpdate) {
    case "agent_message_chunk": {
      const u = update as AcpAgentMessageChunk;
      return {
        events: [
          {
            event: "message.part.updated",
            payload: {
              sessionId: acpSessionId,
              type: "text",
              text: u.content?.text || "",
            },
          },
        ],
      };
    }

    case "agent_thought_chunk": {
      const u = update as AcpAgentThoughtChunk;
      return {
        events: [
          {
            event: "message.part.updated",
            payload: {
              sessionId: acpSessionId,
              type: "reasoning",
              thinking: u.content?.text || "",
            },
          },
        ],
      };
    }

    case "tool_call": {
      const u = update as AcpToolCall;
      return {
        events: [
          {
            event: "message.part.updated",
            payload: {
              sessionId: acpSessionId,
              type: "tool",
              toolCallId: u.toolCallId,
              name: u.title,
              kind: u.kind,
              status: u.status,
              input: u.rawInput,
              content: u.content,
            },
          },
        ],
      };
    }

    case "tool_call_update": {
      const u = update as AcpToolCallUpdate;
      return {
        events: [
          {
            event: "message.part.updated",
            payload: {
              sessionId: acpSessionId,
              type: "tool",
              toolCallId: u.toolCallId,
              name: u.title,
              status: u.status,
              input: u.rawInput,
              output: u.rawOutput,
              content: u.content,
            },
          },
        ],
      };
    }

    case "session_info_update": {
      const u = update as AcpSessionInfoUpdate;
      const events: Array<{ event: string; payload: Record<string, unknown> }> = [];
      if (u.title !== undefined) {
        events.push({
          event: "session.updated",
          payload: {
            sessionId: acpSessionId,
            title: u.title,
          },
        });
      }
      // Fork (2026-12-05): the engine sent an explicit "thinking off" with the
      // vendor default because the route has no known off encoding. The
      // adapter carries it on `_meta.codex.reasoningControl` with the turn id.
      // It is a non-assistant notice: the turn completed normally, so it goes
      // out as its own `session.notice` event and never becomes a message.
      // Dedupe per turn here as well as in the engine — a replayed update
      // must not show the toast twice, and the next turn has a new turnId.
      const reasoningControl = readReasoningControl(u._meta);
      if (reasoningControl) {
        const key = `${acpSessionId}:${reasoningControl.turnId}`;
        if (!noticedReasoningControlTurns.has(key)) {
          noticedReasoningControlTurns.add(key);
          // `computer:progress` is the one channel the HTTP forwarder pushes
          // to the web client's SSE (`pushSseEvent(sessionId, subType, data)`),
          // the same way `session_context_exhausted` travels.
          events.push({
            event: "computer:progress",
            payload: {
              sessionId: acpSessionId,
              acpSessionId,
              messageType: "agentSessionUpdate",
              subType: "session_notice",
              data: {
                kind: "reasoning_control_vendor_default",
                turnId: reasoningControl.turnId,
                requested: reasoningControl.requested,
                effective: reasoningControl.effective,
                reason: reasoningControl.reason,
              },
              timestamp: new Date().toISOString(),
            },
          });
        }
      }
      return {
        events,
        sessionTitle: u.title || undefined,
      };
    }

    case "usage_update": {
      log.info(`${logTag} 📊 Usage update:`, safeStringify(update));
      return { events: [] };
    }

    default: {
      log.info(
        `${logTag} ❓ Unhandled ACP update: ${update.sessionUpdate}`,
        safeStringify(update),
      );
      return { events: [] };
    }
  }
}
