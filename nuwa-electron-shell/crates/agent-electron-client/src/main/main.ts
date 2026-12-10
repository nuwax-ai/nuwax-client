import { getAppDisplayName, onAppDisplayNameChanged, setAppDisplayLanguage } from "./services/appDisplayName";
import { stopManagedProcesses } from "./bootstrap/stopManagedProcesses";
import { commercialLifecycle } from "./services/auth/lifecycle";
import { disposeIMReceiver } from "./services/imReceiverRuntime";
import { prepareDesktopFeaturesBeforeReady, runDesktopActivity, disposeDesktopFeatures, settleDesktopFeaturesForQuit, isDesktopFeatureRegistered, closeBrowserTabForWindow } from "./features";
import { HOST_CAPTURE_MENU_IPC, type CaptureMenuAction } from "@shared/features/capture/contract";
import {
  app,
  BrowserWindow,
  Menu,
  dialog,
  ipcMain,
  nativeImage,
  nativeTheme,
  powerMonitor,
  screen,
  session,
  webContents,
} from "electron";
import * as path from "path";
import * as fs from "fs";
import { pathToFileURL } from "node:url";
import { guardHostNavigation } from "./services/system/hostNavigation";
import log from "electron-log";
import { initDatabase, closeDb, readSetting } from "./db";
import { ManagedProcess } from "./processManager";
import { registerAllHandlers } from "./ipc/index";
import { unregisterEventForwarders } from "./ipc/eventForwarders";
import { runStartupTasks } from "./bootstrap/startup";
import { agentService } from "./services/engines/unifiedAgent";
import { stopComputerServer } from "./services/computerServer";
import { mcpProxyManager } from "./services/packages/mcp";
import { FEATURES } from "@shared/featureFlags";
import { stopTtydGateway } from "./services/packages/ttydGateway";
import type { HandlerContext } from "@shared/types/ipc";
import { DEFAULT_DEV_SERVER_PORT } from "./services/constants";
import {
  APP_DISPLAY_NAME,
  APP_NAME_IDENTIFIER,
  CLEANUP_TIMEOUT,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_MIN_HEIGHT,
  DEFAULT_WINDOW_MIN_WIDTH,
  DEFAULT_WINDOW_WIDTH,
  DEFAULT_SERVER_HOST,
} from "@shared/constants";
import { initLogging, updateLogLevel } from "./bootstrap/logConfig";
import { initI18n, setMainLang, DEFAULT_MAIN_LANG, onMainLangChanged, t } from "./services/i18n";
import { CAPTURE_SHORTCUT_SETTING, CAPTURE_RECORD_SHORTCUT_SETTING, captureShortcut, recordShortcut } from '@shared/features/capture/contract';
import { routeCaptureShortcut } from './features';
import { onCapturePreferencesChanged, bindCaptureShortcuts } from './features';
import { bindCaptureMenuShortcuts, buildMacApplicationMenu } from "./window/applicationMenu";
import { isMainNewTaskAvailable, onMainNewTaskAvailabilityChanged } from "./services/newTaskAvailability";
import { NUWAX_WEBVIEW_LANG_KEY, resolveShellLang } from "@shared/utils/shellLanguage";
import { createTrayManager, TrayStatus } from "./window/trayManager";
import { createAutoLaunchManager } from "./window/autoLaunchManager";
import { createDockVisibility } from "./window/dockVisibility";
import { revealWhenReady } from "./window/revealWhenReady";
import { selectLinuxDisplayBackend } from "./window/linuxDisplayBackend";
import { createServiceReadinessGate } from "./services/serviceReadinessGate";
import { createServiceManager } from "./window/serviceManager";
import { createTrayServiceActions } from "./window/trayServiceActions";
import { initAutoUpdater } from "./services/commercialAutoUpdater";
import { showUpdateDialogFlow } from "./services/autoUpdater";
import {
  attachHostActivityWindow,
  initHostActivity,
  sendHostCommandToMainWindowGuests,
} from "./services/hostActivity";
import {
  EDIT_ACTIONS,
  resolveEditTargetWebContents,
  type EditAction,
} from "./ipc/windowHandlers";
import { openLogDirectory } from "./ipc/appHandlers";
import { shouldInjectWebviewPerfBridge } from "./ipc/bridgeTrust";
import { migrateDataDir, migrateSettingsPaths } from "./bootstrap/migrate";
import { configureCommercialAppIdentity } from "./bootstrap/appIdentity";
import { getDeviceId, logSystemInfo } from "./services/system/deviceId";
import { initWebviewPolicy, configureSharedWebview } from "./services/system/webviewPolicy";
import { configurePlatformWebAuthn, registerWebAuthnAccountSelection } from "./services/webauthn";
import { stopAllEngines } from "./services/engines/engineManager";
import { processRegistry } from "./services/system/processRegistry";
import { APP_DATA_DIR_NAME, IS_DEV_PROFILE, COMMERCIAL_PROFILE_NAME } from "@shared/constants";
import { initFrameEmbeddingPolicy } from "./services/frameEmbeddingPolicy";
import { attachRendererRecovery } from "./services/rendererRecovery";
import { initBusinessRequestRouting } from "./services/businessRequestRouting";
import { protocol } from "electron";
import { redactLocalFileUrl } from "@shared/features/local-files/contract";
import { businessBridgeOrigins, httpOrigin } from "./services/auth/businessOrigins";
import { SPA_RESTORE_ARGUMENT } from "@shared/utils/spaDocumentRoute";
import { configureCdpDiagnostics, describeCdpDecision } from "./diagnostics/cdpDiagnostics";
import { applicationExitCode } from "./services/restartApplication";
import { spawn } from "child_process";

// Linux Wayland：合成器没有 text-input-v3 时，原生客户端接不到输入法（如统信 UOS 20），此时回退到 XWayland；
// 合成器有 v3、或没有 X 服务可回退时保持原生 Wayland。
//
// 为什么是重启而不是 appendSwitch：Chromium 在主进程 JS 执行之前就按默认值连上了显示服务器，
// appendSwitch(ozone-platform) 只会传给之后创建的子进程 —— 浏览器进程留在 Wayland、渲染/GPU 却按
// X11 初始化，两边对不上，窗口画不出来（实测 GPU 报 XGetWindowAttributes failed for window 1）。
// 所以这里带 --ozone-platform 参数把自己重启一轮；第二轮 argv 已带该参数，决策函数直接放行，不会循环。
// 重启失败时保持默认后端（Wayland 窗口仍能显示，只是没有输入法），不能退回 appendSwitch。
// 注意: 此代码在 initLogging() 之前执行，所以使用 console 而不是 log；
// 实例马上要退出，日志用同步写，避免管道缓冲被 app.exit 截断。
if (process.platform === "linux") {
  const display = selectLinuxDisplayBackend();
  if (display.platform) {
    const flag = `--ozone-platform=${display.platform}`;
    const note = `[Display] ${display.reason}; restarting with ${flag}`;
    try { fs.writeSync(1, `${note}\n`); } catch { console.info(note); }
    try {
      const child = spawn(process.execPath, [...process.argv.slice(1), flag], { stdio: "inherit" });
      child.once("spawn", () => app.exit(0));
      child.once("error", (error) => console.error(`[Display] restart failed (${error}); keeping the default backend`));
    } catch (error) {
      console.error(`[Display] restart failed (${error}); keeping the default backend`);
    }
  } else {
    console.info(`[Display] ${display.reason}`);
  }
}

const featureSchemes = prepareDesktopFeaturesBeforeReady(APP_NAME_IDENTIFIER, app.commandLine);
if (featureSchemes.length) protocol.registerSchemesAsPrivileged(featureSchemes);

// Separate development and installed profiles before Chromium storage and instance locking.
let cdpDiagnosticsDecision: ReturnType<typeof configureCdpDiagnostics> | null = null;
if (APP_NAME_IDENTIFIER === "nuwax") {
  configureCommercialAppIdentity(app, APP_DISPLAY_NAME, process.platform, COMMERCIAL_PROFILE_NAME);
  // Keep the Windows updater/taskbar identity under the commercial product guard.
  if (process.platform === "win32") app.setAppUserModelId(IS_DEV_PROFILE ? "com.nuwax-ai.nuwax.dev" : "com.nuwax-ai.nuwax");
  // 商业版诊断通道：userData/diagnostics.json 显式开启本机 CDP（默认关闭、仅 127.0.0.1、
  // 剥离外部 remote-debugging* 命令行、坏配置 fail closed）。commandLine 开关仅在
  // app.ready 前生效，此处应用、改动下次启动生效；此处早于 initLogging，先不落日志。
  cdpDiagnosticsDecision = configureCdpDiagnostics({
    userDir: app.getPath("userData"),
    commandLine: app.commandLine,
  });
}

// 处理 EPIPE 错误（社区最佳实践）
// 当 stdout/stderr 的接收端关闭时，写入操作会触发 EPIPE 错误
// 这里静默忽略这些错误，防止 uncaughtException 无限循环
process.stdout.on("error", (err) => {
  if (err.code === "EPIPE") return;
  throw err;
});

process.stderr.on("error", (err) => {
  if (err.code === "EPIPE") return;
  throw err;
});

// macOS 26 Tahoe 兼容性：禁用 Fontations 字体后端
// 参考: https://github.com/electron/electron/issues/49522
if (process.platform === "darwin") {
  app.commandLine.appendSwitch("disable-features", "FontationsFontBackend");
}

// Linux 沙箱处理
// 参考: https://github.com/electron/electron/issues/17972
// 参考: https://github.com/electron-userland/electron-builder/issues/8951
//
// 沙箱启用策略：
// 1. deb/rpm 包：通过 postinst 脚本设置 chrome-sandbox 的 SUID 权限
// 2. AppImage：依赖 unprivileged user namespaces（内核需要支持）
// 3. 开发模式：默认禁用沙箱以方便调试；需要保留沙箱时用 NUWAX_DEV_KEEP_SANDBOX=1
// 4. 用户可通过环境变量 ELECTRON_DISABLE_SANDBOX=1 强制禁用
//
// 注意: 此代码在 initLogging() 之前执行，所以使用 console 而不是 log
if (process.platform === "linux") {
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  const isAppImage = process.env.APPIMAGE !== undefined;
  const disableSandbox = process.env.ELECTRON_DISABLE_SANDBOX === "1";
  const isDev = !app.isPackaged;
  // 开发时用 app.commandLine 追加 --no-sandbox 太晚：宿主已按启用沙箱派生 zygote，
  // 来宾渲染进程再拿真实沙箱时缺少 /dev/shm 共享内存准备，直接崩溃。
  // 允许在支持 user namespace 的机器上保留沙箱（与正式包行为一致）。
  const keepDevSandbox = process.env.NUWAX_DEV_KEEP_SANDBOX === "1";

  // 警告: 以 root 身份运行存在安全风险
  if (isRoot) {
    console.warn("[Security] Running as root is not recommended.");
    console.warn("[Security] This poses significant security risks.");
  }

  // AppImage 使用 namespace-based sandbox
  if (isAppImage) {
    console.info(
      "[AppImage] Using namespace-based sandbox (requires kernel unprivileged user namespaces)",
    );
  }

  if (disableSandbox) {
    // 用户显式禁用沙箱
    console.warn("[Security] Sandbox disabled by ELECTRON_DISABLE_SANDBOX=1");
    app.commandLine.appendSwitch("no-sandbox");
    app.commandLine.appendSwitch("disable-setuid-sandbox");
  } else if (isDev && !keepDevSandbox) {
    // 开发模式：禁用沙箱
    console.info("[Dev] Sandbox disabled in development mode");
    app.commandLine.appendSwitch("no-sandbox");
    app.commandLine.appendSwitch("disable-setuid-sandbox");
  } else {
    // 生产模式：默认启用沙箱
    console.info(
      "[Production] Sandbox enabled (SUID for deb/rpm, namespace for AppImage)",
    );
  }
}

// 日志：轮转 + TTL 清理 + 开发/正式差异化（见 logConfig.ts）
initLogging();
initI18n();
log.info("Application starting...");
log.info("[FeatureFlags][main]", FEATURES);
// 日志通道就绪后再输出 CDP 决策：开启=info 明示（日志可见"调试中"），坏配置=warn 诊断。
if (cdpDiagnosticsDecision) {
  const described = describeCdpDecision(cdpDiagnosticsDecision);
  if (described.level === "info") log.info(described.message);
  else if (described.level === "warn") log.warn(described.message);
}

// Global references
let mainWindow: BrowserWindow | null = null;
let trayManager: ReturnType<typeof createTrayManager> | null = null;
let isQuitting = false; // 标志：是否正在真正退出应用
let isInstallingUpdate = false; // 标志：是否正在执行 quitAndInstall 安装更新
let pendingSecondInstanceFocus = false; // 标志：窗口未创建前收到 second-instance 事件
const dockVisibility = createDockVisibility({ app, platform: process.platform, isQuitting: () => isQuitting, log });

// 单实例保护：Windows 托盘常驻场景下再次启动时，复用当前实例而不是创建新实例
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  log.warn("[App] Another instance is already running, quitting current one");
  app.quit();
}

app.on("second-instance", () => {
  log.info("[App] second-instance event received");
  ensureDockVisible();
  if (!mainWindow) {
    pendingSecondInstanceFocus = true;
    if (app.isReady()) {
      createWindow();
    }
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
  mainWindow.focus();
});

// Get icon path (works in both dev and production)
function getIconPath() {
  // Windows 任务栏按 DPI 从 ICO 取精确层（20/40/48/96…）；
  // 整张 PNG 交给系统缩放会在 125%/150% 缩放下发糊
  if (process.platform === "win32") {
    return app.isPackaged
      ? path.join(process.resourcesPath, "icon.ico")
      : path.join(process.cwd(), "public", "icon.ico");
  }
  if (app.isPackaged) {
    // Production: icons in app.asar (Resources)
    if (process.platform === "darwin") {
      return path.join(process.resourcesPath, "icon.icns");
    }
    return path.join(process.resourcesPath, "icon.png");
  }
  // Development: icons in project root
  if (process.platform === "darwin") {
    return path.join(process.cwd(), "public", "icon.icns");
  }
  return path.join(process.cwd(), "public", "icon.png");
}

// Get icon path for Dock (must be PNG - nativeImage cannot load .icns)
function getDockIconPath() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "icon-dock.png");
  }
  return path.join(process.cwd(), "public", "icon-dock.png");
}

/**
 * 确保 macOS Dock 栏常驻显示应用图标，并保持激活策略为 regular。
 * 避免因系统自启动 (openAsHidden) 或无窗口状态导致应用图标在 Dock 栏消失。
 */
function ensureDockVisible(reason = "app-lifecycle"): void {
  dockVisibility.ensure(reason);
}

function setupDockIcon(): void {
  if (process.platform !== "darwin") return;
  ensureDockVisible();
  if (app.dock) {
    const iconPath = getDockIconPath();
    log.info("Setting Dock icon from:", iconPath);
    try {
      const iconImage = nativeImage.createFromPath(iconPath);
      log.info(
        "Icon image size:",
        iconImage.getSize(),
        "isEmpty:",
        iconImage.isEmpty(),
      );
      if (!iconImage.isEmpty()) {
        app.dock.setIcon(iconImage);
        log.info("Dock icon set successfully");
      } else {
        log.warn("Icon image is empty");
      }
    } catch (e) {
      log.warn("Failed to set Dock icon:", e);
    }
    ensureDockVisible();
  }
}

const isDev = process.env.NODE_ENV === "development" || !app.isPackaged;
if (isDev) {
  app.commandLine.appendSwitch("disable-http-cache");
}
const WEBVIEW_PERF_BRIDGE_PRELOAD = path.join(
  __dirname,
  "..",
  "preload",
  "webviewPerfBridge.js",
);
// Managed child processes
const lanproxy = new ManagedProcess("lanproxy");
const fileServer = new ManagedProcess("fileServer");
const agentRunner = new ManagedProcess("agentRunner");
const ttyd = new ManagedProcess("ttyd");
let agentRunnerPorts: { backendPort: number; proxyPort: number } | null = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT,
    minWidth: DEFAULT_WINDOW_MIN_WIDTH,
    minHeight: DEFAULT_WINDOW_MIN_HEIGHT,
    title: getAppDisplayName(),
    icon: getIconPath(),
    // 首帧底色对齐 .app-loading（index.css --color-bg-layout 两态值），
    // 消除窗口显示瞬间白→浅灰的色跳。
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#09090b" : "#f8f9fa",
    // 沉浸式无边框：隐藏原生系统标题栏，让 nuwax 内容顶到窗口上沿。
    // mac 保留原生红绿灯（悬浮于内容之上）；Win/Linux 完全无边框，由 renderer 自绘窗口控制按钮。
    ...(process.platform === "darwin"
      ? {
          titleBarStyle: "hidden" as const,
          trafficLightPosition: { x: 16, y: 16 },
        }
      : { frame: false, hasShadow: true }),
    webPreferences: {
      preload: path.join(__dirname, "..", "preload", "index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // Need to access node for MCP
      webviewTag: true,
      spellcheck: false, // 禁用拼写检查
    },
    show: false,
  });

  const indexPath = path.join(process.resourcesPath, "app.asar", "dist", "index.html");
  const rendererEntry = isDev
    ? `http://localhost:${DEFAULT_DEV_SERVER_PORT}/`
    : pathToFileURL(indexPath).href;
  if (APP_NAME_IDENTIFIER === "nuwax") {
    mainWindow.on("page-title-updated", event => event.preventDefault());
    guardHostNavigation(mainWindow.webContents, rendererEntry);
  }

  // 为 webview guest 注入轻量 Bridge（NuwaClawBridge）。
  // 商业网页共享会话，桥由轻量 preload 按实际业务文档暴露。
  mainWindow.webContents.on(
    "will-attach-webview",
    (event, webPreferences, params) => {
      const targetUrl = String(params.src || "");
      if (APP_NAME_IDENTIFIER === "nuwax") {
        if (!configureSharedWebview(webPreferences, params)) {
          event.preventDefault();
        } else {
          // 仅主窗口 guest 获得私有恢复标记处理；弹窗/独立窗口不继承。
          webPreferences.additionalArguments = [
            ...(webPreferences.additionalArguments ?? []).filter((arg) => arg !== SPA_RESTORE_ARGUMENT),
            SPA_RESTORE_ARGUMENT,
          ];
        }
        return;
      }
      if (!shouldInjectWebviewPerfBridge(targetUrl, APP_NAME_IDENTIFIER)) {
        return;
      }
      webPreferences.preload = WEBVIEW_PERF_BRIDGE_PRELOAD;
      log.info("[WebviewBridge] Injected guest preload for:", targetUrl);
    },
  );

  // Load the app
  if (isDev) {
    const devCacheBust = Date.now();
    const devUrl = `${rendererEntry}?_ncd=${devCacheBust}`;
    void mainWindow.webContents.session
      .clearCache()
      .catch((err) => log.warn("[DevCache] clearCache failed:", err))
      .finally(() => {
        void mainWindow?.loadURL(devUrl);
      });
    if (process.env.NUWAX_DEVTOOLS === "1") {
      mainWindow.webContents.openDevTools({ mode: "right", activate: false });
    }
  } else {
    // 生产环境：dist 目录被打包到 app.asar 中
    // 用 loadFile 让 Electron 内部走 pathToFileURL，避免 Windows 上路径含空格 / 中文 / 反斜杠时
    // 拼出畸形 file:// URL，进而影响 Monaco 等通过 window.location.href 解析相对路径的资源加载
    log.info("Loading app from:", indexPath);
    mainWindow.loadFile(indexPath);
  }

  // Handle load failures
  mainWindow.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, validatedURL) => {
      log.error("Failed to load:", redactLocalFileUrl(validatedURL), errorCode, errorDescription);
      dialog.showErrorBox(
        "Load Error",
        `Failed to load application: ${errorDescription}\n\nURL: ${redactLocalFileUrl(validatedURL)}`,
      );
    },
  );

  // 壳 renderer 崩溃 / 卡死自愈；放弃自动恢复时让用户选择重启，否则托盘常驻下只剩空白窗口
  attachRendererRecovery(mainWindow.webContents, {
    isQuitting: () => isQuitting,
    onGiveUp: () => {
      void dialog
        .showMessageBox({
          type: "error",
          title: getAppDisplayName(),
          message:
            "界面进程多次异常退出，已停止自动恢复。\nThe window process kept crashing; automatic recovery has stopped.",
          buttons: ["重启应用 / Restart", "退出 / Quit"],
          defaultId: 0,
          cancelId: 1,
        })
        .then(({ response }) => {
          if (response === 0) app.relaunch();
          app.quit();
        });
    },
  });

  // Wayland 下隐藏窗口可能永远等不到 ready-to-show（窗口一直不可见），页面加载后兜底显示。
  revealWhenReady(mainWindow, () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    // 开发验收在当前操作的显示器打开，避免窗口出现在另一块屏幕上。
    if (isDev) {
      mainWindow.setBounds(
        screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea,
      );
    }
    mainWindow.maximize();
    mainWindow.show();
    if (isDev && process.platform === "darwin") {
      app.focus({ steal: true });
    }
    mainWindow.focus();
    log.info("Main window shown (maximized)");
    ensureDockVisible();
    // macOS 开发模式：窗口显示后再创建托盘，提高菜单栏图标出现概率
    if (process.platform === "darwin" && !app.isPackaged && !trayManager) {
      setTimeout(
        () =>
          initTrayManager().catch((e) =>
            log.warn("[Tray] Delayed init failed:", e),
          ),
        300,
      );
    }
  }, {
    onFallback: (fallback) => log.info("Main window shown by fallback", { fallback }),
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  // 隐藏/最小化不代表退出；恢复 Dock 与显示主窗各自独立，不抢用户焦点。
  mainWindow.on("show", () => ensureDockVisible("window-show"));
  mainWindow.on("hide", () => ensureDockVisible("window-hide"));
  mainWindow.on("minimize", () => ensureDockVisible("window-minimize"));
  mainWindow.on("restore", () => ensureDockVisible("window-restore"));

  // 所有平台：点击关闭按钮时隐藏到托盘，而不是退出应用
  // 只有从托盘菜单点击"退出"时才真正退出
  mainWindow.on("close", (e) => {
    if (isQuitting) {
      // 正在退出，允许关闭
      return;
    }
    // 阻止关闭，改为隐藏
    e.preventDefault();
    mainWindow?.hide();
    ensureDockVisible();
    log.info("[App] Window hidden to tray (close intercepted)");
  });

  // 休眠控制：主窗口可见性 + 锁屏状态桥（不可见时通知 webview 暂停后台轮询）
  attachHostActivityWindow(mainWindow);

  if ((process.platform === "win32" || process.platform === "linux") && isDesktopFeatureRegistered("capture")) {
    // 菜单点击走宿主预览；快捷键优先由聚焦的 IM 编辑器认领并回填草稿。
    // Linux 录制控制窗隐藏时，回到宿主即可通过 R 停止、P 暂停/继续。
    const shortcutOptions = { platform: process.platform, getScreenshotShortcut: () => captureShortcut(readSetting(CAPTURE_SHORTCUT_SETTING)), getRecordShortcut: () => recordShortcut(readSetting(CAPTURE_RECORD_SHORTCUT_SETTING)), controlRecording: (action: "pause" | "stop") => runDesktopActivity("capture", action) };
    bindCaptureMenuShortcuts(mainWindow.webContents, action => { void dispatchCaptureMenuAction(action, "shortcut"); }, shortcutOptions);
    mainWindow.webContents.on("did-attach-webview", (_event, guest) => {
      bindCaptureMenuShortcuts(guest, action => { void dispatchCaptureMenuAction(action, "shortcut", guest); }, shortcutOptions);
    });
  }

  // 应用退到后台或隐藏到托盘时，截图/录屏仍由系统全局快捷键触发。
  if (isDesktopFeatureRegistered('capture')) {
    bindCaptureShortcuts(mainWindow, () => [
      [captureShortcut(readSetting(CAPTURE_SHORTCUT_SETTING)), 'screenshot'],
      [recordShortcut(readSetting(CAPTURE_RECORD_SHORTCUT_SETTING)), 'mp4'],
    ], action => { void dispatchCaptureMenuAction(action, 'shortcut'); }, {
      enabled: !IS_DEV_PROFILE,
      onUnavailable: shortcut => log.warn('[Capture] Shortcut unavailable', shortcut),
    });
  }
  // Create application menu
  createMenu();
}

async function dispatchCaptureMenuAction(action: CaptureMenuAction, trigger: "menu" | "shortcut" = "menu", focused = webContents.getFocusedWebContents()) {
  if (!isDesktopFeatureRegistered("capture") || !mainWindow || mainWindow.isDestroyed()) return;
  const originWindow = mainWindow;
  if (trigger === 'shortcut' && originWindow.isFocused() && focused && focused.hostWebContents === originWindow.webContents &&
    await routeCaptureShortcut(focused, action)) return;
  if (mainWindow !== originWindow || originWindow.isDestroyed()) return;
  // 后台全局热键保持桌面原状，捕获成功后由服务显示结果窗口。
  if (trigger === 'menu') {
    originWindow.show();
    originWindow.focus();
  }
  originWindow.webContents.send(HOST_CAPTURE_MENU_IPC, action);
}

function createMenu() {
  if (process.platform === "darwin") {
    // 与 Win/Linux 自绘菜单保持入口对齐，文案使用原生菜单独立 key。
    // 动作每次点击时解析活跃 webContents，不持有可能已销毁的 guest。
    const hostCommand = (payload: unknown) => () => {
      sendHostCommandToMainWindowGuests(payload);
    };
    const template = buildMacApplicationMenu(t, getAppDisplayName(), {
      about: () => {
        mainWindow?.webContents.send("menu:about");
      },
      checkUpdate: async () => {
        await showUpdateDialogFlow();
      },
      settings: () => {
        mainWindow?.webContents.send("menu:settings");
      },
      newTask: () => {
        if (isMainNewTaskAvailable()) {
          sendHostCommandToMainWindowGuests({ type: "new-task" });
        }
      },
      search: hostCommand({ type: "open-search" }),
      modifyWorkspace: () => {
        mainWindow?.webContents.send("menu:workspace", { action: "modify" });
      },
      openWorkspace: () => {
        mainWindow?.webContents.send("menu:workspace", { action: "open" });
      },
      edit: (action: EditAction) => {
        const target = resolveEditTargetWebContents(() => mainWindow);
        if (target) EDIT_ACTIONS[action](target);
      },
      reload: () => {
        const wc = webContents.getFocusedWebContents();
        if (wc && !wc.isDestroyed()) wc.reload();
      },
      // 回环 gateway guest 的 goBack/goForward 在 Electron 40 会失明，
      // 保留 navigationHistory 真值索引与旧版 fallback。
      back: () => {
        const wc = webContents.getFocusedWebContents();
        if (!wc || wc.isDestroyed()) return;
        try {
          const h = wc.navigationHistory;
          const active = h.getActiveIndex();
          if (active > 0) h.goToIndex(active - 1);
        } catch {
          wc.goBack();
        }
      },
      forward: () => {
        const wc = webContents.getFocusedWebContents();
        if (!wc || wc.isDestroyed()) return;
        try {
          const h = wc.navigationHistory;
          const active = h.getActiveIndex();
          if (active < h.getAllEntries().length - 1) h.goToIndex(active + 1);
        } catch {
          wc.goForward();
        }
      },
      // 内置浏览器窗口一次只关当前页签，最后一个页签关闭时由特性自身销毁窗口。
      close: () => {
        const win = BrowserWindow.getFocusedWindow();
        if (!win || win.isDestroyed()) {
          // DevTools 等非 BrowserWindow 的焦点窗口仍交给系统原生关闭。
          Menu.sendActionToFirstResponder("performClose:");
          return;
        }
        if (closeBrowserTabForWindow(win)) return;
        win.close();
      },
      openLogs: () => {
        void openLogDirectory();
      },
      capture: dispatchCaptureMenuAction,
    }, { newTaskAvailable: isMainNewTaskAvailable(), captureAvailable: isDesktopFeatureRegistered("capture"), captureShortcut: captureShortcut(readSetting(CAPTURE_SHORTCUT_SETTING)), recordShortcut: recordShortcut(readSetting(CAPTURE_RECORD_SHORTCUT_SETTING)) });
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  } else {
    // Windows/Linux: 去掉菜单栏，功能由界面（自绘顶行菜单栏）和系统托盘提供
    Menu.setApplicationMenu(null);
  }
}

async function initTrayManager() {
  // 创建服务管理器
  const serviceManager = createServiceManager({
    lanproxy,
    fileServer,
    agentRunner,
    ttyd,
  });
  const serviceActions = createTrayServiceActions({
    getCommercialLifecycle: () => commercialLifecycle,
    serviceManager,
    updateServicesStatus: (running) => trayManager?.updateServicesStatus(running),
    setErrorStatus: () => trayManager?.setStatus("error"),
  });

  trayManager = createTrayManager({
    onOpenSettings: () => {
      if (!mainWindow || mainWindow.isDestroyed()) createWindow();
      const window = mainWindow;
      if (!window || window.isDestroyed()) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      const openSettings = () => {
        if (!window.isDestroyed()) window.webContents.send("nuwax:open-client-settings", {});
      };
      if (window.webContents.isLoadingMainFrame()) window.webContents.once("did-finish-load", openSettings);
      else openSettings();
    },
    onShowWindow: () => {
      ensureDockVisible();
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      } else {
        // 窗口不存在时重新创建
        createWindow();
      }
    },
    onRestartServices: async () => {
      log.info("[Tray] Restarting all services...");
      await serviceActions.onRestartServices();
    },
    onStopServices: async () => {
      log.info("[Tray] Stopping all services...");
      await serviceActions.onStopServices();
      log.info("[Tray] All services stopped");
    },
  });

  await trayManager.create();
  log.info("[Tray] TrayManager initialized");
}

// IPC handler for tray status updates from renderer
ipcMain.handle("tray:updateStatus", (_, status: TrayStatus) => {
  if (trayManager) {
    trayManager.setStatus(status);
  }
});

ipcMain.handle("tray:updateServicesStatus", (_, running: boolean) => {
  if (trayManager) {
    trayManager.updateServicesStatus(running);
  }
});

async function cleanupAllProcesses(): Promise<void> {
  log.info("[Cleanup] Stopping all processes...");
  disposeIMReceiver();
  // Cancel registration/start before shutting down any dependent service.
  commercialLifecycle?.invalidate();

  const stepTimeoutMs = Math.max(1500, Math.floor(CLEANUP_TIMEOUT / 6));
  const runCleanupStep = async (
    label: string,
    fn: () => Promise<void> | void,
    timeoutMs = stepTimeoutMs,
  ): Promise<void> => {
    let completed = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const task = (async () => {
      try {
        await fn();
      } catch (e) {
        log.error(`[Cleanup] ${label} error:`, e);
      } finally {
        completed = true;
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
      }
    })();
    await Promise.race([
      task,
      new Promise<void>((resolve) => {
        timeoutHandle = setTimeout(() => {
          if (!completed) {
            log.warn(`[Cleanup] ${label} timed out after ${timeoutMs}ms`);
          }
          timeoutHandle = null;
          resolve();
        }, timeoutMs);
      }),
    ]);
  };

  await runCleanupStep("Computer server stop", async () => {
    await stopComputerServer();
  });

  // 商业 overlay 注入的退出期附加清理（CUA daemon 等）；社区版未注入为 no-op。
  // 置于长耗时步骤（引擎回收）前执行，防止被引擎超时耗尽总预算截断。
  await runCleanupStep(
    "Commercial extras stop",
    async () => {
      await commercialLifecycle?.stopExtras();
    },
    Math.max(stepTimeoutMs, 5000),
  );

  await runCleanupStep("ttyd gateway stop", async () => {
    await stopTtydGateway();
  });

  await runCleanupStep("Event forwarders unregister", () => {
    unregisterEventForwarders();
  });

  await runCleanupStep("Agent service destroy", async () => {
    await agentService.destroy();
  });

  await runCleanupStep("MCP proxy cleanup", async () => {
    await mcpProxyManager.cleanup();
  });

  // 先撤销文件授权、停止录制，再释放引擎，避免迟到回调沿用退出中的资源。
  // Both paths share the same feature shutdown promise, including daemon cleanup.
  await runCleanupStep("Desktop features stop", disposeDesktopFeatures, Math.max(stepTimeoutMs, 8000));

  await runCleanupStep("Engine processes stop", () => {
    stopAllEngines();
    log.info("[Cleanup] Engine processes stopped");
  });

  await runCleanupStep("Process registry killAll", async () => {
    await processRegistry.killAll();
    log.info("[Cleanup] Process registry cleared");
  });

  // Await owned process trees before app.exit; fire-and-forget kill loses escalation.
  await stopManagedProcesses([
    agentRunner,
    lanproxy,
    fileServer,
    ttyd,
  ]);

  log.info("[Cleanup] All processes stopped");
}

// 更新入口须在 Windows 窗口/IPC 可调用前完成策略和清理回调初始化。
function initializeClientUpdater(): void {
  initAutoUpdater(
    () => mainWindow,
    cleanupAllProcesses,
    () => {
      // 在 quitAndInstall 前被调用：
      // - isQuitting=true 防止窗口 close 事件被拦截到托盘
      // - isInstallingUpdate=true 让 before-quit 跳过 e.preventDefault()，
      //   保留 Squirrel.Mac 的正常退出流程
      isQuitting = true;
      isInstallingUpdate = true;
      log.info(
        "[App] Update install flagged: isQuitting=true, isInstallingUpdate=true",
      );
    },
    { installAfterDownload: true },
  );
}

// App lifecycle

/**
 * 产品 UA 标识：默认 UA 里的 `@nuwax-ai/nuwaclaw/<ver>`（内部包名/version）换为
 * 随产品标识的 `@nuwax-ai/<identifier>/<ver>`（商业版 identifier=nuwax →
 * @nuwax-ai/nuwax/1.0.0；2026-09-11 用户定，替代此前按显示名替换的 Nuwax/<ver>）。
 * userAgentFallback 是所有 window/webview 默认 UA 的源头，须在 whenReady 前设置。
 * 社区版 identifier=nuwaclaw 时与默认 UA 一致（无操作），保持基座中立。
 */
{
  const token = `@nuwax-ai/${APP_NAME_IDENTIFIER}/${app.getVersion()}`;
  if (!app.userAgentFallback.includes(token)) {
    app.userAgentFallback = app.userAgentFallback.replace(
      /@\S*nuwaclaw\/[\d.]+/,
      token,
    );
  }
  log.info(`[UA] product token: ${token}`);
}

app.whenReady().then(async () => {
  if (!hasSingleInstanceLock) {
    return;
  }

  log.info("App ready");
  logSystemInfo();

  // 必须在任何页面发起 WebAuthn 请求前启用，否则内置浏览器里的 passkey 流程只会挂起。
  configurePlatformWebAuthn();
  registerWebAuthnAccountSelection();

  // 在首个窗口导航前安装；开发 CORS 与商业防嵌入兼容共用监听器，避免相互覆盖。
  initFrameEmbeddingPolicy({
    app,
    defaultSession: session.defaultSession,
    isCommercial: APP_NAME_IDENTIFIER === "nuwax",
    isDev,
    allowLocalFiles: url => isDesktopFeatureRegistered("local-files") &&
      businessBridgeOrigins().includes(httpOrigin(url) ?? ""),
  });
  if (APP_NAME_IDENTIFIER === "nuwax") {
    log.info("Frame embedding response header policy enabled for all sessions");
  }
  if (isDev) log.info("Dev CORS fix enabled");

  // 为所有 http/https 出站请求注入客户端标识头，供 nuwax 后端识别「桌面客户端内」环境，
  // 后端凭该头在登录响应里返回 token（nuwax 用 Authorization 头鉴权）。值非敏感
  // （客户端身份本就体现在 UA 中），对所有域生效，避免漏掉 nuwax 后端域名导致识别失败。
  //
  // 但当请求「来源 origin」是 nuwax 本地开发调试服务(localhost / 127.0.0.1)时跳过注入：
  // 后端为前端调试设计——凭 origin=localhost 即返回 token，无需此头；且注入这个自定义头
  // 会使跨域请求触发 CORS preflight（后端 CORS 未放行 x-client-type）而被拦下、请求发不出。
  // 生产 webview 加载 nuwax 线上域(origin 非 localhost)，正常注入、凭头识别。
  // 注意：判断维度是「nuwax dev server 的来源 origin」，不是 electron 客户端自身的 isDev。
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ["http://*/*", "https://*/*"] },
    (details, callback) => {
      // 跳过维度 = 请求「目标」是回环（网关/dev server）——网关对云端方向已自行
      // 注入 x-client-type，不重复；目标为云端的请求无论发起方（webview/壳
      // renderer）一律注入（FR-03：后端仅凭该头在登录响应返回 token）。
      let targetLocal = false;
      try {
        const host = new URL(details.url).hostname;
        targetLocal =
          host === "localhost" || host === "127.0.0.1" || host === "::1";
      } catch {
        targetLocal = false;
      }
      if (targetLocal) {
        callback({ requestHeaders: details.requestHeaders });
        return;
      }
      // 客户端标识头值跟随构建期注入的产品标识（nuwaclaw=社区版 / nuwax=商业版，2026-09 前为 nuwawork），
      // nuwax 后端凭该头区分宿主产品并在登录响应返回 token。
      details.requestHeaders["x-client-type"] = APP_NAME_IDENTIFIER;
      callback({ requestHeaders: details.requestHeaders });
    },
  );
  log.info(
    "x-client-type header injection enabled (skipped for localhost/127.0.0.1 dev origin)",
  );

  // Set Dock icon on macOS and ensure regular activation policy
  setupDockIcon();
  if (process.platform === "darwin") {
    powerMonitor.on("resume", () => ensureDockVisible("resume"));
    powerMonitor.on("unlock-screen", () => ensureDockVisible("unlock-screen"));
  }

  migrateDataDir();
  initDatabase();
  await createAutoLaunchManager().initializeDefault();
  migrateSettingsPaths();
  getDeviceId();

  // 数据库就绪后，根据更新通道设置日志级别
  const updateChannel = readSetting("update_channel") as string | undefined;
  updateLogLevel(updateChannel || "stable");

  // 商业版仅恢复 webview 上次上报的语言；没有上报记录才默认简体中文。
  // i18n.active_lang 可能是旧壳设置所留，不再作为商业版语言来源。
  const savedLang =
    APP_NAME_IDENTIFIER === "nuwax"
      ? resolveShellLang(readSetting(NUWAX_WEBVIEW_LANG_KEY))
      : (readSetting("i18n.active_lang") as string | undefined);
  setAppDisplayLanguage(readSetting(NUWAX_WEBVIEW_LANG_KEY));
  setMainLang(savedLang || DEFAULT_MAIN_LANG);

  if (process.platform === "win32") initializeClientUpdater();

  const ctx: HandlerContext = {
    getMainWindow: () => mainWindow,
    lanproxy,
    fileServer,
    agentRunner,
    ttyd,
    get agentRunnerPorts() {
      return agentRunnerPorts;
    },
    setAgentRunnerPorts: (ports) => {
      agentRunnerPorts = ports;
    },
  };

  registerAllHandlers(ctx);
  await runStartupTasks();

  // 须在 createWindow 之前初始化，否则主窗口 webContents 会错过 did-attach-webview 监听
  if (APP_NAME_IDENTIFIER === "nuwax") {
    initBusinessRequestRouting(() => {
      const step1 = readSetting("step1_config") as { serverHost?: string; nuwaxLoadMode?: string } | null;
      const runtime = readSetting("nuwax.loopback") as { enabled?: boolean } | null;
      if (runtime?.enabled || (step1?.nuwaxLoadMode ?? (process.env.NUWAX_LOOPBACK === "1" ? "gateway" : "direct")) !== "direct") return null;
      const host = step1?.serverHost || DEFAULT_SERVER_HOST;
      return httpOrigin(/^https?:\/\//i.test(host) ? host : `https://${host}`);
    }, () => mainWindow?.webContents ?? null);
  }
  initWebviewPolicy(() => mainWindow);

  // 休眠控制：powerMonitor 须在 app ready 后注册（锁屏/唤醒沿）
  initHostActivity();

  // 主进程只订阅一次；guest 上报和壳 IPC 均经 setMainLang 更新原生菜单。
  if (process.platform === "darwin") {
    onMainLangChanged(createMenu);
    onAppDisplayNameChanged(createMenu);
    onCapturePreferencesChanged(createMenu);
    onMainNewTaskAvailabilityChanged(createMenu);
  }

  createWindow();
  // 启动服务门禁：核心服务 ready 前壳层停在 loading（renderer 监听 services:ready）。
  {
    const gate = createServiceReadinessGate({
      probe: async () => {
        const { runServicesGate } = await import("./services/servicesGate");
        return runServicesGate();
      },
      publish: result => mainWindow?.webContents.send("services:ready", result),
      warn: reason => log.warn("[ServicesGate] recovery", { reason }),
    });
    ipcMain.handle("services:readyState", () => gate.result());
    ipcMain.handle("services:waitForReady", () => {
      void gate.run();
      return null;
    });
    void gate.run();
  }
  // 诊断探针（NUWAX_AVOID_PROBE=1）：guest 的避让判定输入真值（桥/platform/菜单 paddingTop）
  if (process.env.NUWAX_AVOID_PROBE === "1") {
    const probe = (): void => {
      for (const wc of webContents.getAllWebContents()) {
        if (!wc.getURL().startsWith("http://")) continue;
        void wc
          .executeJavaScript(
            `(() => ({
              url: location.href.slice(0, 80),
              bridge: typeof window.NuwaClawBridge !== 'undefined',
              authNs: (() => { try { return typeof window.NuwaClawBridge?.auth?.getToken; } catch { return 'err'; } })(),
              lsToken: (() => { const t = localStorage.getItem('ACCESS_TOKEN'); return t ? t.slice(0, 16) + '…len' + t.length : null; })(),
              bridgeToken: null,
              bridgeTokenErr: null,
              shellSticky: (() => { try { return sessionStorage.getItem('nuwax:shell-window'); } catch { return 'na'; } })(),
              pad36: [...document.querySelectorAll('*')].filter(el => getComputedStyle(el).paddingTop === '36px').length,
              themePrimary: getComputedStyle(document.documentElement).getPropertyValue('--xagi-color-primary').trim(),
              themeBg: getComputedStyle(document.documentElement).getPropertyValue('--xagi-layout-bg-primary').trim(),
              lsUser: !!localStorage.getItem('xagi-user-theme-config'),
              lsUserColor: (() => { try { return JSON.parse(localStorage.getItem('xagi-user-theme-config') || '{}').selectedThemeColor ?? null; } catch { return 'parse-err'; } })(),
              lsGlobalColor: (() => { try { return JSON.parse(localStorage.getItem('xagi-global-settings') || '{}').primaryColor ?? null; } catch { return 'parse-err'; } })(),
              lsTenantTpl: (() => { try { return !!JSON.parse(localStorage.getItem('TENANT_CONFIG_INFO') || '{}').templateConfig; } catch { return 'parse-err'; } })(),
              shellPrimary: getComputedStyle(document.documentElement).getPropertyValue('--color-primary').trim(),
              shellBg: getComputedStyle(document.documentElement).getPropertyValue('--color-bg-layout').trim(),
            }))()
              .then((base) => {
                const p = window.NuwaClawBridge?.auth?.getToken?.();
                if (!p) return base;
                return p.then((t) => ({ ...base, bridgeToken: t ? t.slice(0, 16) + '…len' + t.length : 'null' })).catch((e) => ({ ...base, bridgeTokenErr: String(e).slice(0, 80) }));
              })`,
          )
          .then((r: unknown) => log.info("[AvoidProbe]", JSON.stringify(r)))
          .catch(() => {});
      }
    };
    setTimeout(probe, 15000);
    setTimeout(probe, 40000);
  }
  if (pendingSecondInstanceFocus && mainWindow) {
    pendingSecondInstanceFocus = false;
    mainWindow.show();
    mainWindow.focus();
  }

  ensureDockVisible();

  // 非 macOS 或已打包：立即创建托盘。macOS 开发模式改为在 ready-to-show 后创建
  if (!(process.platform === "darwin" && !app.isPackaged)) {
    await initTrayManager();
  }

  if (process.platform !== "win32") initializeClientUpdater();
});

app.on("window-all-closed", () => {
  if (isInstallingUpdate || isQuitting) {
    log.info(
      "[App] window-all-closed during update or quit, calling app.quit()",
    );
    app.quit();
    return;
  }
  // 窗口已隐藏到托盘，此事件不应触发
  // 如果触发，说明窗口被意外关闭，不退出应用
  log.info(
    "[App] window-all-closed event fired (should not happen with tray mode)",
  );
});

app.on("activate", () => {
  ensureDockVisible();
  // macOS：点击 Dock 图标时，窗口若被隐藏到托盘则重新显示并聚焦
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
  mainWindow.focus();
});

let isCleaningUp = false;

// SIGINT/SIGTERM（Ctrl+C、make dev 进程组 TERM）：转 app.quit() 走 before-quit
// 完整清理链（引擎树/本地服务/CUA daemon/loopback）。裸信号退出会跳过该链并
// 把子进程孤儿化——与 app.exit(0) 同类问题。第二次同信号强制 exit，防止卡清理。
let signalQuitArmed = true;
function quitOnSignal(signal: NodeJS.Signals): void {
  if (!signalQuitArmed) {
    // 128+signo：SIGINT=130，SIGTERM=143（避免 SIGTERM 也写死 130）
    const exitCode = signal === "SIGTERM" ? 143 : 130;
    log.warn(`[App] ${signal} during cleanup, force exit ${exitCode}`);
    process.exit(exitCode);
  }
  signalQuitArmed = false;
  log.info(`[App] ${signal} received, app.quit() for full cleanup`);
  app.quit();
}
process.on("SIGINT", () => quitOnSignal("SIGINT"));
process.on("SIGTERM", () => quitOnSignal("SIGTERM"));

// GPU / utility 子进程异常退出只留诊断日志（Chromium 会自行重启 GPU 进程）
app.on("child-process-gone", (_event, details) => {
  log.warn(
    `[App] Child process gone: type=${details.type} name=${details.name ?? ""} reason=${details.reason} exitCode=${details.exitCode}`,
  );
});

app.on("before-quit", (e) => {
  if (isCleaningUp) return;
  isCleaningUp = true;
  isQuitting = true; // 通知窗口 close 事件允许关闭

  if (isInstallingUpdate) {
    // quitAndInstall 场景（macOS Squirrel.Mac / Windows NSIS / Linux AppImage 均走此路径）：
    // - cleanup 已在 installUpdate() 中先行触发，无需重复执行
    // - 不能调用 e.preventDefault()：各平台安装器依赖 app.quit() 的正常退出流程；
    //   若阻止退出再 app.exit(0)，安装器可能已经失去对退出时机的感知，导致安装失败
    // 关闭数据库，确保 CUA daemon 停止，并在短延迟后强制退出以防未清理句柄阻止进程终止
    log.info(
      "[App] Before quit - update install in progress, ensuring exit for installer",
    );
    // Share the pre-install cleanup; do not reload the removed legacy CUA entry.
    void settleDesktopFeaturesForQuit().catch((error) =>
      log.warn("[App] Update feature cleanup failed", error),
    );
    closeDb();
    setTimeout(() => {
      log.info("[App] Exiting process for update installer");
      app.exit(0);
    }, 500);
    return;
  }

  // 普通退出流程：阻止立即退出，异步清理完成后再调用 app.exit(0)
  e.preventDefault();

  log.info("[App] Before quit - starting cleanup");

  void (async () => {
    const start = Date.now();
    try {
      await cleanupAllProcesses();
    } catch (error) {
      log.error("[App] Process cleanup failed", error);
    } finally {
      // Loopback Gateway 收尾（幂等；未启用时为 no-op）
      try {
        const { stopLoopbackGateway } =
          await import("./services/loopbackGateway");
        await stopLoopbackGateway();
      } catch (e) {
        log.warn("[App] Loopback gateway stop failed (ignored):", e);
      }
      const elapsed = Date.now() - start;
      if (elapsed > CLEANUP_TIMEOUT) {
        log.warn(
          `[App] Cleanup exceeded budget (${elapsed}ms > ${CLEANUP_TIMEOUT}ms), forcing exit`,
        );
      }
      closeDb();
      log.info("[App] Cleanup complete, exiting");
      app.exit(applicationExitCode());
    }
  })();
});

app.on("will-quit", () => {
  log.info("[App] Will quit");
});

/**
 * 直接写入错误日志到文件，完全绕过 electron-log 的 transport 机制
 * 这样可以彻底避免 EPIPE 错误导致的无限循环
 */
function writeErrorLog(errorType: string, error: unknown): void {
  try {
    // 获取日志目录（使用预先导入的模块，避免在异常处理器中 require）
    const nuwaxHome = path.join(app.getPath("home"), APP_DATA_DIR_NAME);
    const logDir = path.join(nuwaxHome, "logs");
    // 使用本地时间，与 logConfig.ts 中的 todayDateStr() 保持一致
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const logFile = path.join(logDir, `main.${today}.log`);

    // 确保目录存在
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }

    // 格式化错误信息
    const timestamp = new Date().toISOString();
    const errorMsg =
      error instanceof Error ? error.stack || error.message : String(error);
    const logEntry = `[${timestamp}] ERROR ${errorType}: ${errorMsg}\n`;

    // 直接追加到文件
    fs.appendFileSync(logFile, logEntry, { encoding: "utf8" });

    // 同时尝试写入控制台（如果失败则忽略）
    try {
      process.stderr.write(logEntry);
    } catch {
      // 忽略 stderr 写入失败
    }
  } catch {
    // 如果文件写入也失败，尝试最后的手段
    try {
      const errorMsg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[FATAL] ${errorType}: ${errorMsg}\n`);
    } catch {
      // 完全失败，无法记录错误
    }
  }
}

// Handle uncaught exceptions - 使用直接文件写入，完全绕过 electron-log 的 transport 机制
process.on("uncaughtException", (error) => {
  writeErrorLog("uncaughtException", error);
});

// Handle unhandled rejections - 使用直接文件写入，避免可能的无限循环
process.on("unhandledRejection", (reason) => {
  writeErrorLog("unhandledRejection", reason);
});
