import { expect, it } from "vitest";
import type { GuidedPermission } from "@shared/types/permissionOnboarding";
import { GUIDE_MAX_HEIGHT, needsRestartHint, resolveGuideSelection } from "./permissionGuideModel";

const item = (
  key: string,
  status: GuidedPermission["status"],
): GuidedPermission => ({
  key: key as GuidedPermission["key"],
  status,
  probe: status === "restart_required" ? "granted" : status,
});

it("lands the overview on the first permission that still needs attention", () => {
  const items = [
    item("screen_recording", "granted"),
    item("file_access", "restart_required"),
    item("microphone", "denied"),
  ];
  expect(resolveGuideSelection(items, "overview")?.key).toBe("file_access");
  expect(
    resolveGuideSelection([item("screen_recording", "granted")], "overview")?.key,
  ).toBe("screen_recording");
  expect(resolveGuideSelection([], "overview")).toBeUndefined();
});
it("keeps an explicit selection and falls back when it is not listed", () => {
  const items = [item("screen_recording", "granted"), item("camera", "denied")];
  expect(resolveGuideSelection(items, "screen_recording")?.key).toBe(
    "screen_recording",
  );
  expect(resolveGuideSelection(items, "helper_accessibility")?.key).toBe(
    "camera",
  );
});
it("only suggests a restart when one is pending or the user already tried to grant", () => {
  expect(needsRestartHint(item("microphone", "denied"), false)).toBe(false);
  expect(needsRestartHint(item("microphone", "denied"), true)).toBe(true);
  expect(needsRestartHint(item("file_access", "restart_required"), false)).toBe(
    true,
  );
  expect(needsRestartHint(item("camera", "unknown"), true)).toBe(true);
  expect(needsRestartHint(item("screen_recording", "granted"), true)).toBe(false);
  // The helper's capture grant and notifications apply without a relaunch.
  expect(
    needsRestartHint(item("helper_screen_recording", "denied"), true),
  ).toBe(false);
  expect(
    needsRestartHint(item("notifications", "restart_required"), true),
  ).toBe(false);
});
it("bounds the sheet to the same height as its modal wrapper", () => {
  expect(Number.parseInt(GUIDE_MAX_HEIGHT, 10)).toBeLessThan(100);
});
