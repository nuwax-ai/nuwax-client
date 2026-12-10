import type {
  GuidedPermission,
  PermissionGuideTarget,
  PermissionKey,
} from "@shared/types/permissionOnboarding";

/** Shared with the Modal wrapper in App.tsx so the sheet scrolls inside itself, never in the modal. */
export const GUIDE_MAX_HEIGHT = "76vh";

/** These macOS grants reach already-running processes only after a relaunch. */
const RESTARTABLE_KEYS: ReadonlySet<PermissionKey> = new Set([
  "screen_recording",
  "file_access",
  "microphone",
  "camera",
]);

/** "overview" is a landing request: start on the first permission that still needs attention. */
export function resolveGuideSelection(
  items: GuidedPermission[],
  selected: PermissionGuideTarget,
): GuidedPermission | undefined {
  return (
    items.find((item) => item.key === selected) ??
    items.find((item) => item.status !== "granted") ??
    items[0]
  );
}

/** A plain denial only suggests a restart once the user has tried to grant it here. */
export function needsRestartHint(
  item: GuidedPermission,
  attempted: boolean,
): boolean {
  return (
    RESTARTABLE_KEYS.has(item.key) &&
    item.status !== "granted" &&
    (item.status === "restart_required" || attempted)
  );
}
