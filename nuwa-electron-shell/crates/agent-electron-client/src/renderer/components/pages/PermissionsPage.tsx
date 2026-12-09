import React, { useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { Alert, Button, Spin, message, theme } from "antd";
import {
  CloseOutlined,
  ExportOutlined,
  InfoCircleOutlined,
  LeftOutlined,
  RightOutlined,
  ReloadOutlined,
} from "@ant-design/icons";
import type {
  GuidedPermission,
  GuidedPermissionStatus,
  PermissionGuideTarget,
  PermissionKey,
  PermissionSnapshot,
} from "@shared/types/permissionOnboarding";
import {
  isDragAddPermissionKey,
  supportsPermissionGuide,
} from "@shared/types/permissionOnboarding";
import { watchPermissionSnapshot } from "../../services/permissionPolling";
import {
  GUIDE_MAX_HEIGHT,
  needsRestartHint,
  resolveGuideSelection,
} from "../../services/permissionGuideModel";
import { t } from "../../services/core/i18n";
import styles from "../../styles/components/PermissionsPage.module.css";
import { IS_DEV_PROFILE } from "@shared/constants";
import { permissionHelperName } from "@shared/utils/permissionIdentityText";

const text = (key: string, ...values: string[]) =>
  t(`Claw.PermissionGuide.${key}`, ...values);
type Level = "required" | "recommended" | "optional";
const levelBadge: Record<Level, string> = {
  required: "badgeRequired",
  recommended: "badgeRecommended",
  optional: "badgeOptional",
};
const labelKey = (key: string) =>
  key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
const pane = (key: PermissionKey) => labelKey(key.replace("helper_", ""));
const helperKey = (key: PermissionKey) => key.startsWith("helper_");
const level = (key: PermissionKey): Level =>
  key === "file_access"
    ? "recommended"
    : key === "notifications"
    ? "optional"
    : "required";

function StatusGlyph({
  status,
  className,
}: {
  status: GuidedPermissionStatus;
  className?: string;
}) {
  if (status === "granted")
    return (
      <svg className={className} viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="9" fill="currentColor" />
        <path
          d="m6.1 10.3 2.5 2.5 5.2-5.4"
          fill="none"
          stroke="#fff"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  if (status === "restart_required")
    return (
      <svg className={className} viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="9" fill="currentColor" />
        <path
          d="M13.2 8.3a3.7 3.7 0 1 0 .5 2.4M13.2 8.3V6.2M13.2 8.3h-2.1"
          fill="none"
          stroke="#fff"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  return (
    <svg className={className} viewBox="0 0 20 20" aria-hidden="true">
      <circle
        cx="10"
        cy="10"
        r="8.25"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeDasharray={status === "unknown" ? "2.4 2.7" : undefined}
      />
    </svg>
  );
}

export default function PermissionsPage({
  target = "overview",
  onClose,
}: {
  target?: PermissionGuideTarget;
  onClose?(): void;
}) {
  const [snapshot, setSnapshot] = useState<PermissionSnapshot | null>(null);
  const [selected, setSelected] = useState<PermissionGuideTarget>(target);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [attempted, setAttempted] = useState<
    Partial<Record<PermissionKey, true>>
  >({});
  const chipRequested = useRef(false);
  const { token } = theme.useToken();
  const api = window.electronAPI?.permissionOnboarding;
  const available = supportsPermissionGuide(navigator.platform);
  useEffect(() => {
    setSelected(target);
  }, [target]);
  useEffect(() => {
    if (!available) return;
    if (!api) {
      setFailed(true);
      return;
    }
    return watchPermissionSnapshot({
      read: () => api.snapshot(),
      update: (value) => {
        setSnapshot(value);
        setFailed(false);
      },
      error: () => setFailed(true),
      document,
      window,
    });
  }, [api, available]);
  useEffect(
    // The drag palette follows System Settings on its own; leaving the page is what dismisses it.
    () => () => {
      if (chipRequested.current)
        void api?.hideDragChip?.().catch(() => undefined);
    },
    [api],
  );
  useEffect(() => {
    // Pin the landing choice so a later status change never pulls the view away.
    if (!snapshot || selected !== "overview") return;
    const items = snapshot.items.filter(
      (item) => !helperKey(item.key) || snapshot.helperEnabled === true,
    );
    setSelected(resolveGuideSelection(items, "overview")?.key ?? "overview");
  }, [snapshot, selected]);
  const action = async (run: () => Promise<boolean>) => {
    setBusy(true);
    try {
      if (!(await run())) message.error(text("actionFailed"));
    } catch {
      message.error(text("actionFailed"));
    } finally {
      setBusy(false);
    }
  };
  if (!available || (snapshot && !supportsPermissionGuide(snapshot.platform)))
    return null;
  const sheetStyle = {
    "--pg-accent": token.colorPrimary,
    maxHeight: GUIDE_MAX_HEIGHT,
  } as CSSProperties;
  const header = (
    <header className={styles.header}>
      <img className={styles.appIcon} src="./icon.png" alt="" draggable={false} />
      <div className={styles.headerText}>
        <h2 className={styles.title}>{text("title")}</h2>
        <p className={styles.intro}>{text("intro")}</p>
      </div>
      {onClose && (
        <Button
          type="text"
          size="small"
          className={styles.close}
          aria-label={t("Claw.Common.close")}
          onClick={onClose}
        >
          <CloseOutlined />
        </Button>
      )}
    </header>
  );
  if (!snapshot)
    return (
      <div className={styles.page} style={sheetStyle}>
        {header}
        <div className={styles.state}>
          {failed ? (
            <Alert type="warning" showIcon message={text("unavailable")} />
          ) : (
            <Spin />
          )}
        </div>
      </div>
    );
  if (snapshot.platform !== "darwin")
    return (
      <div className={styles.page} style={sheetStyle}>
        {header}
        <div className={styles.single}>
          <section className={styles.detail}>
            <h3 className={styles.detailTitle}>{text("noPermissions")}</h3>
            <p className={styles.purpose}>
              {text(snapshot.platform === "win32" ? "windows" : "linux")}
            </p>
            <p className={`${styles.note} ${styles.noteText}`}>
              {text(
                snapshot.platform === "win32"
                  ? "windowsTrouble"
                  : "linuxTest",
              )}
            </p>
            {snapshot.platform === "linux" && (
              <Button
                loading={busy}
                onClick={() => {
                  void action(async () => {
                    const capture = window.electronAPI?.capture;
                    if (!capture) return false;
                    const result = await capture.screenshot();
                    if (!result.success) return result.code === "canceled";
                    await capture.release(result.resultId);
                    message.success(text("testPassed"));
                    return true;
                  });
                }}
              >
                {text("testCapture")}
              </Button>
            )}
          </section>
        </div>
      </div>
    );
  // Installation does not mean the user enabled Computer Use. Its permissions
  // become actionable only after that explicit enable intent.
  const items = snapshot.items.filter(
    (item) => !helperKey(item.key) || snapshot.helperEnabled === true,
  );
  const missingHelper =
    selected !== "overview" &&
    selected.startsWith("helper_") &&
    !snapshot.helperAvailable;
  const helperNotice =
    !snapshot.helperEnabled || missingHelper
      ? snapshot.helperAppAvailable
        ? "helperDisabled"
        : "helperPending"
      : null;
  // A helper that cannot be guided yet explains itself instead of an unrelated permission.
  const current = missingHelper
    ? undefined
    : resolveGuideSelection(items, selected);
  const index = current ? items.indexOf(current) : -1;
  const granted = items.filter((item) => item.status === "granted").length;
  const allGranted = items.length > 0 && granted === items.length;
  const subject = (key: PermissionKey) =>
    helperKey(key) ? permissionHelperName(IS_DEV_PROFILE) : snapshot.appName;
  const canDrag = (key: PermissionKey) =>
    isDragAddPermissionKey(key) &&
    (!helperKey(key) || snapshot.helperAppAvailable === true);
  const markAttempted = (key: PermissionKey, opened: boolean) => {
    if (opened)
      setAttempted((previous) =>
        previous[key] ? previous : { ...previous, [key]: true },
      );
    return opened;
  };
  const openSettings = (key: PermissionKey) =>
    action(async () => markAttempted(key, await api!.openSettings(key)));
  const dragAdd = (key: PermissionKey) =>
    action(async () => {
      const chip = await api!.showDragChip(key);
      const opened = await api!.openSettings(key);
      if (chip) chipRequested.current = true;
      return markAttempted(key, chip || opened);
    });
  const row = (item: GuidedPermission) => {
    const active = current?.key === item.key;
    const name = text(`name.${pane(item.key)}`);
    return (
      <div
        key={item.key}
        className={`${styles.item} ${active ? styles.itemActive : ""}`}
        data-status={item.status}
      >
        <button
          type="button"
          id={`permission-row-${item.key}`}
          className={styles.itemButton}
          aria-current={active ? "true" : undefined}
          onClick={() => setSelected(item.key)}
        >
          <StatusGlyph status={item.status} className={styles.itemGlyph} />
          <span className={styles.srOnly}>
            {text(`status.${labelKey(item.status)}`)}
          </span>
          <span className={styles.itemText}>
            <span className={styles.itemName}>{name}</span>
            <span className={styles.itemLevel}>
              {text(levelBadge[level(item.key)])}
            </span>
          </span>
        </button>
        {!active &&
          (item.status === "denied" || item.status === "unknown") && (
            <Button
              type="text"
              size="small"
              className={styles.itemQuick}
              aria-label={`${name} · ${text("openSettings")}`}
              title={text("openSettings")}
              loading={busy}
              onClick={() => void openSettings(item.key)}
            >
              <ExportOutlined />
            </Button>
          )}
      </div>
    );
  };
  const core = items.filter((item) => !helperKey(item.key));
  const helpers = items.filter((item) => helperKey(item.key));
  return (
    <div className={styles.page} style={sheetStyle}>
      {header}
      <div className={styles.body}>
        <aside className={styles.side}>
          <p className={styles.progress} aria-live="polite">
            {text("progress", String(granted), String(items.length))}
          </p>
          <p className={styles.autoRefresh}>{text("autoRefresh")}</p>
          <nav className={styles.list} aria-label={text("title")}>
            {core.map(row)}
            {helpers.length > 0 && (
              <p className={styles.group}>Computer Use</p>
            )}
            {helpers.map(row)}
          </nav>
          {!missingHelper && helperNotice && (
            <details className={styles.help}>
              <summary>
                <RightOutlined className={styles.helpCaret} />
                Computer Use
              </summary>
              <p>{text(helperNotice)}</p>
            </details>
          )}
          <details className={styles.help}>
            <summary>
              <RightOutlined className={styles.helpCaret} />
              {text("troubleshooting")}
            </summary>
            <ol>
              <li>{text("troubleIdentity", snapshot.appName)}</li>
              <li>{text("troubleRestart")}</li>
              <li>{text("troubleReadd")}</li>
            </ol>
          </details>
        </aside>
        {helperNotice && missingHelper ? (
          <section className={styles.detail}>
            <h3 className={styles.detailTitle}>Computer Use</h3>
            <p className={styles.purpose}>{text(helperNotice)}</p>
          </section>
        ) : current ? (
          <section
            key={current.key}
            className={styles.detail}
            data-status={current.status}
            aria-label={text(`name.${pane(current.key)}`)}
          >
            <div className={styles.detailHead}>
              <StatusGlyph
                status={current.status}
                className={styles.detailGlyph}
              />
              <h3 className={styles.detailTitle}>
                {text(`name.${pane(current.key)}`)}
              </h3>
              <span
                aria-live="polite"
                className={`${styles.status} ${styles[`status_${current.status}`]}`}
              >
                {text(`status.${labelKey(current.status)}`)}
              </span>
            </div>
            <p className={styles.level}>{text(level(current.key))}</p>
            <p className={styles.purpose}>
              {text(`purpose.${labelKey(current.key)}`)}
            </p>
            <ol className={styles.steps}>
              {[
                text(`step.${pane(current.key)}.step1`),
                text(`step.${pane(current.key)}.step2`, subject(current.key)),
                text(`step.${pane(current.key)}.step3`),
              ].map((step, order) => (
                <li key={step} className={styles.step}>
                  <span className={styles.stepIndex} aria-hidden="true">
                    {order + 1}
                  </span>
                  <span>{step}</span>
                </li>
              ))}
            </ol>
            <div className={styles.subject}>
              <div className={styles.subjectText}>
                <span className={styles.subjectLabel}>
                  {text("subject", subject(current.key))}
                </span>
                {!helperKey(current.key) && (
                  <code className={styles.path} title={snapshot.appPath}>
                    {snapshot.appPath}
                  </code>
                )}
              </div>
              {!helperKey(current.key) && (
                <Button
                  type="text"
                  size="small"
                  onClick={() => void action(() => api!.showApp())}
                >
                  {text("showApp")}
                </Button>
              )}
            </div>
            {helperKey(current.key) && (
              <div className={styles.note}>
                <InfoCircleOutlined />
                <p className={styles.noteText}>{text("separateIdentity")}</p>
              </div>
            )}
            {current.status === "unknown" && (
              <div className={styles.note}>
                <InfoCircleOutlined />
                <p className={styles.noteText}>{text("unknownHelp")}</p>
              </div>
            )}
            {(current.key === "screen_recording" ||
              current.key === "helper_screen_recording") && (
              <div className={styles.note}>
                <InfoCircleOutlined />
                <p className={styles.noteText}>{text("screenConfirmation")}</p>
              </div>
            )}
            {needsRestartHint(current, attempted[current.key] === true) && (
              <div
                className={`${styles.note} ${
                  current.status === "restart_required"
                    ? styles.noteWarning
                    : ""
                }`}
              >
                <ReloadOutlined />
                <div className={styles.noteBody}>
                  <p className={styles.noteText}>
                    {text(
                      current.status === "restart_required"
                        ? "restartHelp"
                        : "restartIfNeeded",
                    )}
                  </p>
                  <Button
                    size="small"
                    loading={busy}
                    onClick={() => void action(() => api!.restart())}
                  >
                    {text("restart")}
                  </Button>
                </div>
              </div>
            )}
          </section>
        ) : (
          <section className={styles.detail}>
            <p className={styles.purpose}>
              {t("Claw.PermissionsPage.allGranted")}
            </p>
          </section>
        )}
      </div>
      {(onClose || current) && (
        <footer className={styles.footer}>
          <div>
            {onClose && (
              <Button onClick={onClose}>
                {text(allGranted ? "done" : "later")}
              </Button>
            )}
          </div>
          <div className={styles.footerEnd}>
            {current && (
              <>
                <Button
                  type="text"
                  disabled={index < 1}
                  icon={<LeftOutlined />}
                  onClick={() => setSelected(items[index - 1].key)}
                >
                  {text("previous")}
                </Button>
                <Button
                  type="text"
                  disabled={index >= items.length - 1}
                  onClick={() => setSelected(items[index + 1].key)}
                >
                  {text("next")} <RightOutlined />
                </Button>
                <Button
                  type="primary"
                  loading={busy}
                  onClick={() => void openSettings(current.key)}
                >
                  {text("openSettings")}
                </Button>
                {canDrag(current.key) && (
                  <Button
                    loading={busy}
                    onClick={() => void dragAdd(current.key)}
                  >
                    {text("dragAdd")}
                  </Button>
                )}
              </>
            )}
          </div>
        </footer>
      )}
    </div>
  );
}
