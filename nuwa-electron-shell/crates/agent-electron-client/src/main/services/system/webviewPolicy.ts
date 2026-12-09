/**
 * Webview / iframe 浏览器策略统一管理
 *
 * 集中处理：
 * 1. 权限请求（剪贴板、媒体、全屏等）
 * 2. window.open 弹窗（应用内打开，尺寸在页面请求基础上 ×2）
 * 3. 文件下载（导出等场景，支持进度条）
 */

import { redactLocalFileUrl } from "@shared/features/local-files/contract";
import { app, session as electronSession, BrowserWindow, dialog, systemPreferences } from "electron";
import type { HandlerDetails, BrowserWindowConstructorOptions, Session, WebContents, WebPreferences, WindowOpenHandlerResponse } from "electron";
import * as path from "path";
import log from "electron-log";
import {
  APP_NAME_IDENTIFIER,
  WEBVIEW_POPUP_BASE_WIDTH,
  WEBVIEW_POPUP_BASE_HEIGHT,
  WEBVIEW_POPUP_MIN_WIDTH,
  WEBVIEW_POPUP_MIN_HEIGHT,
} from "@shared/constants";
import { businessBridgeOrigins } from "../auth/businessOrigins";
import { attachHostActivityBusinessWindow } from "../hostActivity";
import { isGuestNewTaskAvailable } from "../newTaskAvailability";
import { t } from "../i18n";
import { trustInitialBusinessNavigation } from "../sessionAuthInjection";
import { createDesktopBrowserPage, isAgentOwnedBrowserPage, notifyAgentBrowserNewWindow } from '../../features';
import { prefersDesktopBrowser, openSystemPopupLink, openSystemWebLink } from './webLinkRouting';
import { externalWebUrl } from '../../ipc/openExternal';
import { openWebviewFind } from './webviewFind';
import { configureBusinessDisplayMedia } from './businessDisplayMedia';

// ---------- 权限白名单 ----------

const ALLOWED_PERMISSIONS = new Set([
  "clipboard-read",
  "clipboard-sanitized-write",
  "media",
  "mediaKeySystem",
  "notifications",
  "fullscreen",
  "pointerLock",
  "openExternal",
]);
// 外部网站仍可使用普通复制/全屏；设备、通知、剪贴板读取等需留在业务会话。
const ALLOWED_EXTERNAL_PERMISSIONS = new Set([
  "clipboard-sanitized-write",
  "fullscreen",
]);
const configuredPermissionSessions = new WeakSet<Session>();
const guardedBusinessContents = new WeakSet<WebContents>();
const trustedBusinessPopups = new Set<BrowserWindow>();
const configuredDownloadSessions = new WeakSet<Session>();
type PopupWindowState = {
  window: BrowserWindow;
  opener?: WebContents;
  hasDocument: boolean;
  downloads: number;
  keepFailedDocument?: boolean;
  destroy(): void;
  hide(): void;
};
const popupWindows = new WeakMap<WebContents, PopupWindowState>();
let downloadMainWindow: () => BrowserWindow | null = () => null;
const dedicatedContents = new WeakSet<WebContents>();
const unloadContents = new WeakSet<WebContents>();
export function markDedicatedPage(contents: WebContents): void { dedicatedContents.add(contents); }
export function isDedicatedPage(contents: WebContents): boolean { return dedicatedContents.has(contents); }

/** Close popups whose preload captured the previous business-origin allowlist. */
export function destroyTrustedBusinessPopups(): void {
  for (const win of [...trustedBusinessPopups]) {
    if (!win.isDestroyed()) win.destroy();
  }
  trustedBusinessPopups.clear();
}

// ---------- 权限 ----------

function configurePermissionHandlers(ses: Session, allowed: ReadonlySet<string>): void {
  if (configuredPermissionSessions.has(ses)) return;
  ses.setPermissionRequestHandler(
    (contents, permission, callback, details) => {
      const trusted = ses !== electronSession.defaultSession ||
        APP_NAME_IDENTIFIER !== "nuwax" ||
        isTrustedPermissionSource(contents, details?.requestingUrl);
      if (!allowed.has(permission) || (!trusted && !ALLOWED_EXTERNAL_PERMISSIONS.has(permission))) {
        log.warn(`[WebviewPolicy] Denied permission request: ${permission}`);
        callback(false);
        return;
      }
      if (process.platform !== "darwin" || APP_NAME_IDENTIFIER !== "nuwax" || permission !== "media") {
        callback(true);
        return;
      }
      const mediaTypes = "mediaTypes" in details ? details.mediaTypes : undefined;
      const devices = [...new Set(mediaTypes ?? [])].map((type) => type === "audio" ? "microphone" as const : "camera" as const);
      if (!devices.length) {
        callback(false);
        return;
      }
      void (async () => {
        try {
          for (const device of devices) {
            if (!(await systemPreferences.askForMediaAccess(device))) return callback(false);
          }
          // The user may have navigated or switched the business domain while the OS prompt was open.
          callback(ses !== electronSession.defaultSession || isTrustedPermissionSource(contents, details.requestingUrl));
        } catch {
          log.warn("[WebviewPolicy] macOS media authorization failed");
          callback(false);
        }
      })();
    },
  );

  ses.setPermissionCheckHandler(
    (contents, permission, requestingOrigin, details) => {
      if (!allowed.has(permission)) return false;
      if (ses !== electronSession.defaultSession || APP_NAME_IDENTIFIER !== "nuwax") return true;
      if (ALLOWED_EXTERNAL_PERMISSIONS.has(permission)) return true;
      return isTrustedPermissionSource(contents, requestingOrigin) &&
        (!details?.requestingUrl || isTrustedBusinessUrl(details.requestingUrl)) &&
        (!details?.embeddingOrigin || isTrustedBusinessUrl(details.embeddingOrigin)) &&
        (!details?.securityOrigin || isTrustedBusinessUrl(details.securityOrigin));
    },
  );
  configuredPermissionSessions.add(ses);
}

function setupPermissions(): void {
  configurePermissionHandlers(electronSession.defaultSession, ALLOWED_PERMISSIONS);
  if (APP_NAME_IDENTIFIER === "nuwax") {
    configureBusinessDisplayMedia(electronSession.defaultSession, (contents, url) =>
      isTrustedPermissionSource(contents, url) && !isAgentOwnedBrowserPage(contents));
  }
}

// ---------- 拼写检查 ----------

/**
 * 在 session 级别禁用拼写检查。
 *
 * BrowserWindow 的 webPreferences.spellcheck:false 只对该窗口自身的 webContents
 * 生效；而应用内打开网页用的是 <webview>，它是独立的 webContents、不会继承该设置，
 * 因此 Windows 上网页输入框仍会出现红色拼写波浪线。这里在 default session（所有
 * 未指定 partition 的 webview 与主窗口共用）上关闭拼写检查器，一次性覆盖全部。
 */
function setupSpellCheck(): void {
  electronSession.defaultSession.setSpellCheckerEnabled(false);
}

// ---------- window.open ----------

function parseHttpUrl(value: string | undefined): URL | null {
  try {
    const url = new URL(value || "");
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function isTrustedBusinessUrl(value: string | undefined): boolean {
  const parsed = parseHttpUrl(value);
  return !!parsed && !parsed.username && !parsed.password &&
    businessBridgeOrigins().includes(parsed.origin);
}

function isTrustedPermissionSource(contents: WebContents | null, frameUrl: string | undefined): boolean {
  return !!contents && !contents.isDestroyed() &&
    contents.session === electronSession.defaultSession &&
    isTrustedBusinessUrl(contents.getURL()) && isTrustedBusinessUrl(frameUrl);
}

/** noreferrer 不提供发起 frame；有任何外域或不明 origin 的 iframe 时不借用文件鉴权。 */
function hasOnlyBusinessFrames(contents: WebContents): boolean {
  try {
    const frames = contents.mainFrame.framesInSubtree;
    return frames.length > 0 && frames.every((frame) => isTrustedBusinessUrl(frame.origin));
  } catch {
    return false;
  }
}

/** 全部普通网页共享浏览器存储；轻量 preload 按每次实际文档决定是否暴露桥。 */
export function configureSharedWebview(
  webPreferences: WebPreferences,
  params: Record<string, string>,
): boolean {
  if (APP_NAME_IDENTIFIER !== "nuwax" || !parseHttpUrl(params.src))
    return false;
  webPreferences.session = electronSession.defaultSession;
  delete webPreferences.partition;
  delete params.partition;
  webPreferences.preload = path.join(__dirname, "..", "preload", "webviewPerfBridge.js");
  webPreferences.contextIsolation = true;
  webPreferences.nodeIntegration = false;
  webPreferences.sandbox = true;
  webPreferences.additionalArguments = [
    ...(webPreferences.additionalArguments ?? []).filter((arg) =>
      !arg.startsWith("--nuwax-host-product=") && !arg.startsWith("--nuwax-trusted-origins=")),
    `--nuwax-host-product=${APP_NAME_IDENTIFIER}`,
    `--nuwax-trusted-origins=${encodeURIComponent(JSON.stringify(businessBridgeOrigins()))}`,
  ];
  return true;
}

/**
 * 解析 window.open 的 features 字符串（如 "width=500,height=300"）。
 */
function parseWindowFeatures(features: string): {
  width?: number;
  height?: number;
} {
  const result: { width?: number; height?: number } = {};
  if (!features) return result;

  for (const part of features.split(",")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;

    const key = trimmed.slice(0, eq).trim().toLowerCase();
    const value = parseInt(trimmed.slice(eq + 1).trim(), 10);
    if (Number.isNaN(value) || value <= 0) continue;

    if (key === "width") result.width = value;
    if (key === "height") result.height = value;
  }

  return result;
}

/**
 * 将页面请求的弹窗尺寸放大一倍；未指定时使用 Electron 常见默认 600×400 再 ×2。
 */
function resolveWebviewPopupSize(features: string): {
  width: number;
  height: number;
} {
  const parsed = parseWindowFeatures(features);
  const baseWidth = parsed.width ?? WEBVIEW_POPUP_BASE_WIDTH;
  const baseHeight = parsed.height ?? WEBVIEW_POPUP_BASE_HEIGHT;
  return { width: baseWidth * 2, height: baseHeight * 2 };
}

/** 应用内 http(s) 弹窗的 BrowserWindow 配置 */
function buildPopupWindowOptions(
  features: string,
): BrowserWindowConstructorOptions {
  const { width, height } = resolveWebviewPopupSize(features);
  const webPreferences: NonNullable<BrowserWindowConstructorOptions["webPreferences"]> = {
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    spellcheck: false,
  };
  if (APP_NAME_IDENTIFIER === "nuwax") {
    webPreferences.session = electronSession.defaultSession;
    webPreferences.preload = path.join(__dirname, "..", "preload", "webviewPerfBridge.js");
    webPreferences.additionalArguments = [
      `--nuwax-host-product=${APP_NAME_IDENTIFIER}`,
      `--nuwax-trusted-origins=${encodeURIComponent(JSON.stringify(businessBridgeOrigins()))}`,
    ];
  }
  return {
    width,
    height,
    minWidth: WEBVIEW_POPUP_MIN_WIDTH,
    minHeight: WEBVIEW_POPUP_MIN_HEIGHT,
    // 收银台等页面没有壳工具栏，必须由原生标题栏提供关闭入口；覆盖页面的 frame=no。
    frame: true,
    titleBarStyle: "default",
    titleBarOverlay: false,
    closable: true,
    webPreferences,
    show: APP_NAME_IDENTIFIER !== "nuwax",
    backgroundColor: "#ffffff",
  };
}

function registerTrustedPopup(win: BrowserWindow, contents: WebContents = win.webContents): void {
  if (APP_NAME_IDENTIFIER !== "nuwax" ||
      contents.session !== electronSession.defaultSession) return;
  if (!trustedBusinessPopups.has(win)) {
    trustedBusinessPopups.add(win);
    win.on("closed", () => trustedBusinessPopups.delete(win));
  }
  if (contents === win.webContents) attachHostActivityBusinessWindow(win);
  else attachHostActivityBusinessWindow(win, contents);
}

/** Caller must admit the business URL first. Reader failure keeps the shared-session window. */
export function createBusinessReadingPage(windowOptions: BrowserWindowConstructorOptions, url: string, guest?: WebContents, isolated = false): NonNullable<ReturnType<typeof createDesktopBrowserPage>> {
  try {
    const page = createDesktopBrowserPage({ windowOptions, guest, initialUrl: url, isolated });
    if (page) return page;
  } catch {
    log.warn('[WebviewPolicy] Reader unavailable, using native business window');
  }
  const window = new BrowserWindow(windowOptions);
  return { window, contents: window.webContents, destroy: () => window.destroy(), hide: () => window.hide() };
}

/** Shared ordinary-link entry; dedicated business/payment windows do not use it. */
export function openOrdinaryWebLink(value: string, opener?: WebContents): { success: boolean; error?: string } | Promise<{ success: boolean; error?: string }> {
  if (opener && isAgentOwnedBrowserPage(opener))
    return { success: false, error: 'agentPagePopupBlocked' };
  const url = externalWebUrl(value);
  if (!url) return { success: false, error: 'Invalid webpage URL' };
  if (!prefersDesktopBrowser()) return openSystemWebLink(url);
  try {
    if (opener) notifyAgentBrowserNewWindow(opener);
    const page = createDesktopBrowserPage({ windowOptions: buildPopupWindowOptions(''), initialUrl: url });
    if (!page) return openSystemWebLink(url);
    trackPopupWindow(page.window, opener, page.contents, { page, closeWithOpener: false });
    registerTrustedPopup(page.window, page.contents);
    loadPopupDocument(page.window, url, undefined, page.contents);
    return { success: true };
  } catch {
    return openSystemWebLink(url);
  }
}

/** 附件不提交页面；等待真实文档后显示，并只清理下载专用窗口。 */
export function trackPopupWindow(
  win: BrowserWindow, opener?: WebContents, contents: WebContents = win.webContents,
  options: { page?: { destroy(): void; hide(): void }; closeWithOpener?: boolean } = {},
): void {
  const destroy = () => {
    if (contents.isDestroyed()) return;
    if (options.page) options.page.destroy();
    else if (!win.isDestroyed()) win.destroy();
  };
  const state: PopupWindowState = {
    window: win, opener, hasDocument: false, downloads: 0,
    keepFailedDocument: contents !== win.webContents,
    destroy,
    hide: () => options.page ? options.page.hide() : win.hide(),
  };
  configurePopupUnloadConfirmation(win, contents);
  popupWindows.set(contents, state);
  configureDownloads(contents.session);
  let shown = false;
  // 主文档提交后即需保留；慢图片/iframe 可能让 did-finish-load 晚于下载完成。
  contents.on("did-navigate", (_event, url) => {
    if (parseHttpUrl(url)) state.hasDocument = true;
  });
  const showDocument = () => {
    // Browser pages own local-toolbar readiness and show immediately while
    // loading. Do not steal focus again when their remote DOM arrives later.
    if (contents !== win.webContents) return;
    if (shown || win.isDestroyed() || !parseHttpUrl(contents.getURL())) return;
    shown = true;
    win.show();
    win.focus();
  };
  contents.on("dom-ready", () => {
    if (state.hasDocument) showDocument();
  });
  contents.on("did-finish-load", () => {
    if (win.isDestroyed() || !parseHttpUrl(contents.getURL())) return;
    state.hasDocument = true;
    showDocument();
  });
  contents.on("did-fail-load", (_event, code, _description, _url, isMainFrame) => {
    if (!isMainFrame || state.hasDocument || state.downloads > 0 || state.keepFailedDocument) return;
    // 下载触发 ERR_ABORTED；已存在 DownloadItem 时由其终态负责清理。
    if (code !== -3) log.warn("[WebviewPolicy] Popup document failed", { code });
    destroy();
  });
  // createWindow 的原生 link 路径不会安装默认 opener 生命周期。
  if (options.closeWithOpener ?? !options.page) opener?.once("destroyed", destroy);
  const cleanup = () => {
    popupWindows.delete(contents);
    opener?.removeListener("destroyed", destroy);
    win.removeListener("closed", cleanup);
  };
  contents.once("destroyed", cleanup);
  if (!options.page) win.on("closed", cleanup);
}

export function loadPopupDocument(win: BrowserWindow, url: string, details?: HandlerDetails, contents: WebContents = win.webContents): void {
  const postBody = details?.postBody;
  const load = (target: string, options?: Electron.LoadURLOptions) => contents === win.webContents
    ? (options ? win.loadURL(target, options) : win.loadURL(target))
    : (options ? contents.loadURL(target, options) : contents.loadURL(target));
  const loading = details ? load(url, {
    httpReferrer: details.referrer,
    ...(postBody && {
      postData: postBody.data,
      extraHeaders: `content-type: ${postBody.contentType}${
        postBody.boundary != null ? `; boundary=${postBody.boundary}` : ""
      }`,
    }),
  }) : load(url);
  void loading.catch((error: { code?: string }) => {
    // loadURL 对下载与中止也会 reject，不能留下未处理的 Promise。
    const state = popupWindows.get(contents);
    if (!win.isDestroyed() && state && !state.keepFailedDocument && !state.hasDocument && state.downloads === 0) state.destroy();
    if (error.code !== "ERR_ABORTED")
      log.warn("[WebviewPolicy] Popup navigation failed", { code: error.code });
  });
}

function handleHttpPopupOpen(details: HandlerDetails, opener: WebContents): WindowOpenHandlerResponse {
  const { url, features } = details;
  if (isAgentOwnedBrowserPage(opener)) return { action: "deny" };
  if (url === "about:blank" && APP_NAME_IDENTIFIER === "nuwax") {
    const referrer = details.referrer?.url;
    const documentPip = details.disposition === "other" && !details.frameName && !features;
    const meetingPopup = details.disposition === "new-window" && details.frameName === "nuwax-im-meeting-window";
    if ((documentPip || meetingPopup) && !details.postBody &&
        isTrustedPermissionSource(opener, referrer) &&
        parseHttpUrl(referrer)?.origin === parseHttpUrl(opener.getURL())?.origin) {
      // Chromium owns the same-origin blank document. Loading a URL here
      // would replace the document the meeting uses to mount its existing UI.
      return { action: "allow" };
    }
  }
  const target = parseHttpUrl(url);
  if (!target) {
    return { action: "deny" };
  }
  if (APP_NAME_IDENTIFIER === 'nuwax' && (target.username || target.password)) return { action: 'deny' };

  const openerUrl = parseHttpUrl(opener.getURL());
  const referrerUrl = parseHttpUrl(details.referrer?.url);
  const allowed = APP_NAME_IDENTIFIER === "nuwax" ? businessBridgeOrigins() : [];
  const businessPair = APP_NAME_IDENTIFIER === "nuwax" &&
    opener.session === electronSession.defaultSession &&
    !!openerUrl &&
    !openerUrl.username && !openerUrl.password &&
    !target.username && !target.password &&
    allowed.includes(openerUrl.origin) && allowed.includes(target.origin);
  // 普通 GET 文档遵循浏览器导航；无关 iframe 不决定顶层站内链接的登录。
  const noReferrerBusinessNavigation = businessPair && !details.referrer?.url &&
    !details.postBody;
  const trustedBusiness = (businessPair && !!referrerUrl &&
    !referrerUrl.username && !referrerUrl.password &&
    allowed.includes(referrerUrl.origin)) ||
    (noReferrerBusinessNavigation && target.pathname !== "/api" && !target.pathname.startsWith("/api/"));
  // 附件首请求仍校验来源；页面桥按实际文档 origin 决定，其它 API 的范围不变。
  const authenticatedDownload = noReferrerBusinessNavigation &&
    target.pathname.startsWith("/api/f/s3/") && hasOnlyBusinessFrames(opener);
  // Authenticated business pages must stay in the app even with system preference.
  const ordinaryLink = APP_NAME_IDENTIFIER === 'nuwax' && !isTrustedBusinessUrl(url) && !details.postBody && !dedicatedContents.has(opener);
  const isolated = dedicatedContents.has(opener);
  const browser = ordinaryLink && prefersDesktopBrowser();
  if (ordinaryLink && !browser) { openSystemPopupLink(target.href); return { action: 'deny' }; }
  // A new in-app page is a different WebContents; the authorized opener must be
  // re-authorized even when the destination stays on the same origin.
  notifyAgentBrowserNewWindow(opener);
  const options = buildPopupWindowOptions(features ?? "");
  log.debug(
    `[WebviewPolicy] Opening in-app popup: ${target.origin} (${options.width}x${options.height})`,
  );
  if (APP_NAME_IDENTIFIER !== "nuwax")
    return { action: "allow", overrideBrowserWindowOptions: options };
  return {
    action: "allow",
    overrideBrowserWindowOptions: options,
    createWindow: (windowOptions) => {
      const guest = (windowOptions as BrowserWindowConstructorOptions & { webContents?: WebContents }).webContents;
      let managed: ReturnType<typeof createDesktopBrowserPage> = null;
      if (!ordinaryLink) managed = createBusinessReadingPage(windowOptions, target.href, guest, isolated);
      else if (browser) {
        try { managed = createDesktopBrowserPage({ windowOptions, guest, initialUrl: target.href }); }
        catch { log.warn('[WebviewPolicy] Browser creation failed, using system browser'); }
      }
      if (browser && !managed) {
        openSystemPopupLink(target.href);
        // Electron requires a real WebContents return even if the feature was revoked
        // after the open decision. Abort this hidden native guest after that handoff.
        const abortedWindow = guest ? null : new BrowserWindow({ ...windowOptions, show: false });
        const abortedContents = guest ?? abortedWindow!.webContents;
        queueMicrotask(() => {
          if (abortedWindow && !abortedWindow.isDestroyed()) abortedWindow.destroy();
          else if (guest && !guest.isDestroyed()) guest.close({ waitForBeforeUnload: false });
        });
        return abortedContents;
      }
      const win = managed?.window ?? new BrowserWindow(windowOptions);
      const contents = managed?.contents ?? win.webContents;
      if (isolated) markDedicatedPage(contents);
      trackPopupWindow(win, opener, contents, { page: managed ?? undefined, closeWithOpener: isolated });
      registerTrustedPopup(win, contents);
      if (trustedBusiness || authenticatedDownload) {
        // 必须早于首个请求；自定义 createWindow 不会触发 did-create-window。
        trustInitialBusinessNavigation(contents, target.href);
      }
      // 有 Chromium guest 时由它导航；普通链接路径需要显式加载。
      if (!guest) loadPopupDocument(win, target.href, details, contents);
      return contents;
    },
  };
}

/** 普通 HTTP(S) 导航留在原窗口；阻止非网页协议进入商业网页容器。 */
function guardBusinessNavigation(contents: WebContents): void {
  if (APP_NAME_IDENTIFIER !== "nuwax" ||
      contents.session !== electronSession.defaultSession ||
      guardedBusinessContents.has(contents)) return;
  guardedBusinessContents.add(contents);

  const handleTarget = (event: Electron.Event, targetUrl: string, isMainFrame: boolean) => {
    if (!isMainFrame || parseHttpUrl(targetUrl)) return;
    event.preventDefault();
    log.warn(`[WebviewPolicy] Blocked non-HTTP top-level navigation: ${redactLocalFileUrl(targetUrl)}`);
  };
  // will-frame-navigate covers _self / location changes, including named-frame
  // targeting the top frame. will-redirect covers server redirects from loadURL
  // and initial <webview src>, which do not emit will-frame-navigate.
  contents.on("will-frame-navigate", (event) =>
    handleTarget(event, event.url, event.isMainFrame));
  contents.on("will-redirect", (event) =>
    handleTarget(event, event.url, event.isMainFrame));
}

function setupWindowOpen(): void {
  app.on("web-contents-created", (_event, contents) => {
    // A guest can start loading its initial src before did-attach-webview.
    // Install the redirect guard at creation, then let attach be a fallback.
    if (["webview", "browserView"].includes(contents.getType())) guardBusinessNavigation(contents);
    contents.on("did-create-window", (win) => registerTrustedPopup(win));
    // <webview> tag 内部的 window.open
    contents.on("did-attach-webview", (_event, webContents) => {
      guardBusinessNavigation(webContents);
      webContents.setWindowOpenHandler((details) =>
        handleHttpPopupOpen(details, webContents),
      );

      // Webview captures keyboard events — they don't bubble to the host page.
      // Intercept Ctrl/Cmd+Shift+I here to open webview DevTools.
      // Ctrl/Cmd+N: "new task" — reserved by real browsers (new window) so the
      // guest page never receives it there; the shell takes over and forwards
      // it as a host command (HostCommand "new-task", see nuwax nuwaClawHostEvents).
      webContents.on("before-input-event", (event, input) => {
        if (
          input.type === "keyDown" &&
          !input.shift &&
          !input.alt &&
          (input.control || input.meta) &&
          input.key.toLowerCase() === "n"
        ) {
          event.preventDefault();
          if (isGuestNewTaskAvailable(webContents)) {
            webContents.send("nuwax:host-command", { type: "new-task" });
          }
          return;
        }
        if (
          input.type === "keyDown" &&
          input.shift &&
          (input.control || input.meta) &&
          input.key.toLowerCase() === "i"
        ) {
          event.preventDefault();
          webContents.openDevTools();
          return;
        }
        if (
          input.type === "keyDown" &&
          !input.shift &&
          !input.alt &&
          (input.control || input.meta) &&
          input.key.toLowerCase() === "f"
        ) {
          event.preventDefault();
          openWebviewFind(contents, webContents);
        }
      });
    });

    // BrowserWindow 内部的 window.open（独立 webview 窗口等）
    if (["window", "browserView"].includes(contents.getType())) {
      contents.setWindowOpenHandler((details) => handleHttpPopupOpen(details, contents));
      guardBusinessNavigation(contents);
    }
  });
}

// ---------- 独立页面离开确认 ----------

function setupPopupUnloadConfirmation(getMainWindow: () => BrowserWindow | null): void {
  // 同时覆盖 native.openWindow、window.open 和跨域导航创建的独立窗口。
  // beforeunload 不会自动弹出浏览器确认框；不处理会让收银台的关闭按钮无响应。
  app.on("browser-window-created", (_event, win) => {
    configurePopupUnloadConfirmation(win, win.webContents);
  });
}
function configurePopupUnloadConfirmation(win: BrowserWindow, contents: WebContents): void {
  if (APP_NAME_IDENTIFIER !== 'nuwax' || unloadContents.has(contents)) return;
  unloadContents.add(contents);
    contents.on("will-prevent-unload", (event) => {
      if (win.isDestroyed() || win === downloadMainWindow() || !parseHttpUrl(contents.getURL())) return;
      try {
        const choice = dialog.showMessageBoxSync(win, {
          type: "question",
          title: t("Claw.Webview.leaveTitle"),
          message: t("Claw.Webview.leaveMessage"),
          buttons: [t("Claw.Webview.leave"), t("Claw.Webview.stay")],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
        });
        // Electron 此事件的 preventDefault 是忽略页面拦截，允许离开。
        if (choice === 0) event.preventDefault();
      } catch (error) {
        log.warn("[WebviewPolicy] Failed to confirm page unload", error);
      }
    });
}

// ---------- 文件下载 ----------

function configureDownloads(ses: Session): void {
  if (configuredDownloadSessions.has(ses)) return;
  configuredDownloadSessions.add(ses);
  ses.on("will-download", (_event, item, contents) => {
    const popup = contents ? popupWindows.get(contents) : undefined;
    if (popup) {
      popup.downloads++;
      // A slow ordinary URL may have displayed its loading toolbar before the
      // response proved to be a download. Hide it until terminal cleanup.
      if (!popup.hasDocument && contents !== popup.window.webContents && !popup.window.isDestroyed())
        popup.hide();
    }
    const filename = item.getFilename();
    log.info(
      `[WebviewPolicy] Download started: ${filename} (${item.getTotalBytes()} bytes)`,
    );

    item.on("updated", (_event, state) => {
      if (state === "progressing" && !item.isPaused()) {
        const received = item.getReceivedBytes();
        const total = item.getTotalBytes();
        if (total > 0) {
          downloadMainWindow()?.setProgressBar(received / total);
        }
      }
    });

    item.once("done", (_event, state) => {
      downloadMainWindow()?.setProgressBar(-1);
      if (popup) {
        popup.downloads--;
        if (!popup.hasDocument && popup.downloads === 0 && !popup.window.isDestroyed())
          popup.destroy();
      }
      if (state === "completed") {
        log.info(
          `[WebviewPolicy] Download completed: ${filename} → ${item.getSavePath()}`,
        );
      } else {
        log.warn(`[WebviewPolicy] Download failed: ${filename} (${state})`);
      }
    });
  });
}

// ---------- 统一入口 ----------

/**
 * 初始化 webview / iframe 浏览器策略。
 * 须在 createWindow() 之前调用，确保主窗口 webContents 能注册 did-attach-webview 监听。
 */
export function initWebviewPolicy(
  getMainWindow: () => BrowserWindow | null,
): void {
  downloadMainWindow = getMainWindow;
  setupPermissions();
  setupSpellCheck();
  setupWindowOpen();
  if (APP_NAME_IDENTIFIER === "nuwax") setupPopupUnloadConfirmation(getMainWindow);
  configureDownloads(electronSession.defaultSession);
  log.info(
    "[WebviewPolicy] Initialized (permissions, spellcheck off, window.open, downloads)",
  );
}
