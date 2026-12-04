import { describe, expect, it, vi } from "vitest";
import type {
  AgentBrowserAuthorizationRequest,
} from "./agent/controller";

const showMessageBox = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ dialog: { showMessageBox }, powerMonitor: {} }));
import { allowAgentBrowserAction, confirmAgentBrowserAccess } from "./index";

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

  it("allows actions without asking for native confirmation", async () => {
    await expect(allowAgentBrowserAction()).resolves.toBe(true);
    expect(showMessageBox).not.toHaveBeenCalled();
  });
});
