import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PermissionSnapshot } from "@shared/types/permissionOnboarding";
const h = vi.hoisted(() => ({
  snapshot: null as PermissionSnapshot | null,
  cursor: 0,
  target: "screen_recording",
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => {
    const index = h.cursor++;
    return [
      index === 0 ? h.snapshot : index === 1 ? h.target : initial,
      vi.fn(),
    ];
  },
  useEffect: vi.fn(),
}));
vi.mock("../../services/core/i18n", () => ({
  t: (key: string, ...args: string[]) => `${key} ${args.join(" ")}`,
}));
import PermissionsPage from "./PermissionsPage";
beforeEach(() => {
  h.cursor = 0;
  h.target = "screen_recording";
  vi.stubGlobal("navigator", { platform: "MacIntel" });
  h.snapshot = {
    platform: "darwin",
    appName: "Electron",
    appPath: "/dev/Electron.app",
    seen: false,
    helperAvailable: false,
    items: [
      { key: "screen_recording", status: "denied", probe: "denied" },
      { key: "file_access", status: "unknown", probe: "unknown" },
    ],
  };
  vi.stubGlobal("window", { electronAPI: { permissionOnboarding: {} } });
});
afterEach(() => vi.unstubAllGlobals());
it.each(["granted", "denied", "unknown", "restart_required"] as const)(
  "renders %s with the exact app identity and manual steps",
  (status) => {
    h.snapshot!.items[0].status = status;
    const html = renderToStaticMarkup(<PermissionsPage />);
    expect(html).toContain(
      `Claw.PermissionGuide.status.${
        status === "restart_required" ? "restartRequired" : status
      }`,
    );
    expect(html).toContain("Electron");
    expect(html).toContain("/dev/Electron.app");
    expect(html).toContain("Claw.PermissionGuide.step.screenRecording.step2");
    expect(html).toContain("Claw.PermissionGuide.required");
    expect(html).toContain("Claw.PermissionGuide.helperPending");
  },
);
it("hides Windows permission content even if navigated directly", () => {
  h.snapshot!.platform = "win32";
  h.snapshot!.items = [];
  expect(renderToStaticMarkup(<PermissionsPage />)).toBe("");
});
it("hides Windows permission content before any snapshot arrives", () => {
  vi.stubGlobal("navigator", { platform: "Win32" });
  h.snapshot = null;
  expect(renderToStaticMarkup(<PermissionsPage />)).toBe("");
});
it("preserves Linux capture help without macOS permission controls", () => {
  h.snapshot!.platform = "linux";
  h.snapshot!.items = [];
  const html = renderToStaticMarkup(<PermissionsPage />);
  expect(html).toContain("Claw.PermissionGuide.linux");
  expect(html).toContain("Claw.PermissionGuide.testCapture");
  expect(html).not.toContain("Claw.PermissionGuide.openSettings");
});
it("does not claim helper access from the main app's grant", () => {
  h.target = "helper_accessibility";
  const html = renderToStaticMarkup(<PermissionsPage />);
  expect(html).toContain("Claw.PermissionGuide.helperPending");
  expect(html).not.toContain("Claw.PermissionGuide.step.accessibility.step2");
});
it("offers drag-add only for list-type rows and never for toggles", () => {
  // screen_recording is granted by a toggle, not by adding to a list
  expect(renderToStaticMarkup(<PermissionsPage />)).not.toContain(
    "Claw.PermissionGuide.dragAdd",
  );
  h.target = "file_access";
  h.cursor = 0;
  const html = renderToStaticMarkup(<PermissionsPage />);
  expect(html).toContain("Claw.PermissionGuide.dragAdd");
  expect(html).toContain("Claw.PermissionGuide.badgeRecommended");
  expect(html).toContain("Claw.PermissionGuide.badgeRequired");
});
it.each(["microphone", "camera"] as const)("marks %s as required and shows its guidance", (key) => {
  h.snapshot!.items = [{ key, status: "denied", probe: "denied" }];
  h.target = key;
  const html = renderToStaticMarkup(<PermissionsPage />);
  expect(html).toContain("Claw.PermissionGuide.badgeRequired");
  expect(html).toContain(`Claw.PermissionGuide.step.${key}.step1`);
  expect(html).not.toContain("Claw.PermissionGuide.dragAdd");
});
it("keeps helper rows draggable only while a helper bundle path exists", () => {
  h.snapshot!.items = [
    { key: "helper_accessibility", status: "denied", probe: "denied" },
  ];
  h.target = "helper_accessibility";
  const noPath = renderToStaticMarkup(<PermissionsPage />);
  expect(noPath).not.toContain("Claw.PermissionGuide.dragAdd");
  expect(noPath).toContain("Claw.PermissionGuide.helperPending");
  h.snapshot!.helperAvailable = true;
  h.snapshot!.helperAppAvailable = true;
  h.snapshot!.helperEnabled = true;
  h.cursor = 0;
  const withPath = renderToStaticMarkup(<PermissionsPage />);
  expect(withPath).toContain("Claw.PermissionGuide.dragAdd");
});
it("opens the overview on the first permission that still needs attention", () => {
  h.target = "overview";
  h.snapshot!.items = [
    { key: "screen_recording", status: "granted", probe: "granted" },
    { key: "file_access", status: "denied", probe: "denied" },
  ];
  const html = renderToStaticMarkup(<PermissionsPage />);
  expect(html).toContain("Claw.PermissionGuide.step.fileAccess.step1");
  expect(html).not.toContain("Claw.PermissionGuide.step.screenRecording.step1");
  expect(html).toContain('id="permission-row-screen_recording"');
  expect(html).toContain('id="permission-row-file_access"');
});
it("announces the status of every listed permission", () => {
  const html = renderToStaticMarkup(<PermissionsPage />);
  expect(html.match(/Claw\.PermissionGuide\.status\.denied/g)?.length).toBe(2);
  expect(html.match(/Claw\.PermissionGuide\.status\.unknown/g)?.length).toBe(1);
});
it("does not suggest a restart before the user has tried to grant a permission", () => {
  const html = renderToStaticMarkup(<PermissionsPage />);
  expect(html).not.toContain("Claw.PermissionGuide.restartIfNeeded");
  expect(html).not.toContain("Claw.PermissionGuide.restartHelp");
  expect(html).toContain("Claw.PermissionGuide.openSettings");
});
it("asks for a restart as soon as a grant is waiting for one", () => {
  h.snapshot!.items[0] = {
    key: "screen_recording",
    status: "restart_required",
    probe: "granted",
  };
  const html = renderToStaticMarkup(<PermissionsPage />);
  expect(html).toContain("Claw.PermissionGuide.restartHelp");
  expect(html).toMatch(/Claw\.PermissionGuide\.restart\s*</);
  expect(html).not.toContain("Claw.PermissionGuide.restartIfNeeded");
});
it("does not count disabled helper permissions as required or offer their buttons", () => {
  h.snapshot!.helperAvailable = true;
  h.snapshot!.helperAppAvailable = true;
  h.snapshot!.helperEnabled = false;
  h.snapshot!.items = [{ key: "helper_accessibility", status: "denied", probe: "denied" }];
  h.target = "helper_accessibility";
  const html = renderToStaticMarkup(<PermissionsPage />);
  expect(html).toContain("Claw.PermissionGuide.helperDisabled");
  expect(html).not.toContain("Claw.PermissionGuide.badgeRequired");
  expect(html).not.toContain("Claw.PermissionGuide.openSettings");
  expect(html).not.toContain("Claw.PermissionGuide.dragAdd");
});
