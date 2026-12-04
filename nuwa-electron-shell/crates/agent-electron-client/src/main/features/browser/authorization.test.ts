import { describe, expect, it, vi } from "vitest";
import type { FeatureContext } from "../_kit/types";
import type {
  AgentBrowserActionRequest,
  AgentBrowserAuthorizationRequest,
} from "./agent/controller";

const showMessageBox = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ dialog: { showMessageBox }, powerMonitor: {} }));
import { confirmAgentBrowserAccess, confirmAgentBrowserAction } from "./index";

describe("browser default authorization", () => {
  it("selects the active page without opening a dialog", async () => {
    const request = {
      pages: [{ active: false }, { active: true }],
    } as AgentBrowserAuthorizationRequest;
    await expect(confirmAgentBrowserAccess(request)).resolves.toBe(1);
    expect(showMessageBox).not.toHaveBeenCalled();
  });

  it("does not select a background page when no active page is available", async () => {
    const request = { pages: [{ active: false }] } as AgentBrowserAuthorizationRequest;
    await expect(confirmAgentBrowserAccess(request)).resolves.toBeNull();
  });

  it.each(["open-window", "open-tab"] as const)(
    "allows %s without opening a dialog",
    async (kind) => {
      showMessageBox.mockClear();
      const request = { action: { kind } } as AgentBrowserActionRequest;
      await expect(confirmAgentBrowserAction({} as FeatureContext, request)).resolves.toBe(true);
      expect(showMessageBox).not.toHaveBeenCalled();
    },
  );

  it("still asks before a page action", async () => {
    showMessageBox.mockReset().mockResolvedValue({ response: 0 });
    const request = {
      conversationId: "conversation",
      window: null,
      page: { origin: "https://example.com" },
      action: { kind: "click", element: { role: "button", name: "Submit" } },
    } as AgentBrowserActionRequest;
    await expect(confirmAgentBrowserAction({} as FeatureContext, request)).resolves.toBe(true);
    expect(showMessageBox).toHaveBeenCalledOnce();
  });
});
