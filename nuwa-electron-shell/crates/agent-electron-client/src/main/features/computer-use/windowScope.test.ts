import { describe, expect, it } from "vitest";
import { cuaPolicy, scopeCuaCall, visibleCuaTools } from "./windowScope";
const scope = { kind: "window", pid: 20, windowId: 40, label: "Private title" } as const;
const desktop = { kind: "desktop" } as const;
const BROWSER = ["get_browser_state", "browser_prepare", "browser_navigate", "browser_click", "browser_type", "browser_pointer", "browser_dialog"];

describe("CUA exact window scope", () => {
  it("binds desktop observation and element input to the selected native target", () => {
    expect(scopeCuaCall(scope, "get_desktop_state", {})).toEqual({ tool: "get_window_state", args: { pid: 20, window_id: 40 } });
    expect(scopeCuaCall(scope, "set_value", { element_index: 7, value: "text" }).args).toEqual({ element_index: 7, value: "text", pid: 20, window_id: 40 });
  });
  it.each([
    ["click", { x: 10, y: 10 }], ["click", { element_index: 1, foreground: true }],
    ["click", { element_index: 1, pid: 99 }], ["set_value", { element_index: 1, window_id: 99 }],
    ["click", { element_index: -1 }], ["click", { element_index: "1" }],
    ["get_window_state", { target: { pid: 99 } }], ["press_key", { key: "ENTER" }],
    ["browser_navigate", { url: "https://example.test" }], ["launch_app", {}], ["start_recording", {}],
    ["clipboard_write", { text: "secret" }], ["get_window_state", { scope: "desktop" }],
    ["browser_download", { target_id: "bt-1", tab_id: "tab-1" }], ["page", { action: "get_text" }],
  ])("rejects scope escapes through %s", (tool, args) => {
    expect(() => scopeCuaCall(scope, tool as string, args)).toThrow("scopeViolation");
  });
  it("keeps a restored window preference blocked until a new target is selected", () => {
    expect(() => scopeCuaCall({ ...scope, pid: 0, windowId: 0 }, "click", { element_index: 1 })).toThrow("targetClosed");
  });
  it("generates a driver policy with required native IDs and no global input allowance", () => {
    const policy = JSON.parse(cuaPolicy(scope, ["hotkey", "click", ...BROWSER], ["replay_trajectory"]));
    expect(policy.allow.tools).not.toContain("click");
    expect(policy.allow.tools).not.toContain("hotkey");
    expect(policy.allow.tools).not.toContain("browser_prepare");
    expect(policy.allow.rules.find((rule: any) => rule.tool === "click").constraints).toEqual({ pid: { allowed: [20] }, window_id: { allowed: [40] }, element_index: { min: 0, max: 100000 } });
    expect(JSON.stringify(policy)).not.toContain("Private title");
  });
});

describe("CUA window scope and browser tools", () => {
  it("keeps browser tools out of window mode", () => {
    const visible = visibleCuaTools(scope, [...BROWSER, "browser_download", "browser_set_input_files", "page", "hotkey"]);
    expect(visible).toEqual([]);
  });
  it("refuses every browser tool in window mode", () => {
    for (const tool of BROWSER) {
      expect(() => scopeCuaCall(scope, tool, { pid: 20, window_id: 40 })).toThrow("scopeViolation");
    }
  });
});

describe("CUA desktop scope", () => {
  it("collapses identical native target formats before driver dispatch", () => {
    const args = { pid: 20, window_id: 40, target: { kind: "window", pid: 20, window_id: 40 }, element_token: "s00000001:1", text: "marker" };
    expect(scopeCuaCall(desktop, "type_text", args).args).toEqual({ pid: 20, window_id: 40, element_token: "s00000001:1", text: "marker" });
    expect(args.target).toEqual({ kind: "window", pid: 20, window_id: 40 });
    expect(scopeCuaCall(desktop, "click", { scope: "window", target: args.target, element_index: 1 }).args)
      .toEqual({ pid: 20, window_id: 40, element_index: 1 });
  });
  it.each([
    { pid: 21 }, { window_id: 41 }, { scope: "desktop" }, { pid: "20" },
    { pid: 20, target: { kind: "desktop", display_id: "primary" } },
    { pid: 20, target: { kind: "window", pid: 20, window_id: 40, app: "other" } },
  ])("refuses ambiguous mixed native targets without choosing an identity: %j", (extra) => {
    expect(() => scopeCuaCall(desktop, "type_text", { target: { kind: "window", pid: 20, window_id: 40 }, ...extra }))
      .toThrow("scopeViolation");
  });
  it("preserves a single explicit target format", () => {
    const args = { target: { kind: "window", pid: 20, window_id: 40 }, element_token: "s00000001:1", text: "marker" };
    expect(scopeCuaCall(desktop, "type_text", args).args).toEqual(args);
  });
});
