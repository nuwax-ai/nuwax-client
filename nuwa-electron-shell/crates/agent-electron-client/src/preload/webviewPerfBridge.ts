import { contextBridge, ipcRenderer } from "electron";
import { APP_NAME_IDENTIFIER } from "@shared/constants";
import { restoreSpaDocumentRoute } from "./spaDocumentRestore";
import { SPA_RESTORE_ARGUMENT } from "@shared/utils/spaDocumentRoute";
import {
  parseComputerServiceStateCommand,
  type ComputerServiceStateCommand,
} from "@shared/types/computerServiceState";
import {
  IM_IPC_CHANNELS,
  type IMReceiverBridge,
  type IMUnreadSnapshot,
} from "@shared/types/imReceiver";
import type {
  ClientUpdateCheckResult,
  ClientUpdateState,
  HostBridgeContract,
  HostCommand,
  ShellThemePayload,
} from "@shared/types/hostBridge";
import { featureNamespaces } from "./features";
import { CAN_USE_IPC } from "@shared/hostCapabilities";
import { createCanUse } from "./canUse";
import { installWindowInteraction } from "./windowInteraction";
import {
  BUSINESS_DISPLAY_CAPTURE_CANCELLED,
  installBusinessDisplayCaptureCancellation,
} from "@shared/businessDisplayCaptureCancellation";

/** 跨域导航会重新执行 preload，只有当前受信文档才获得业务桥对象。 */
function mayExposeBusinessBridge(): boolean {
  const runtimeProduct = process.argv
    .find((arg) => arg.startsWith("--nuwax-host-product="))
    ?.slice("--nuwax-host-product=".length);
  const product = runtimeProduct || APP_NAME_IDENTIFIER;
  if (product !== "nuwax") return true;
  const encoded = process.argv
    .find((arg) => arg.startsWith("--nuwax-trusted-origins="))
    ?.slice("--nuwax-trusted-origins=".length);
  if (!encoded || typeof window === "undefined") return false;
  try {
    const allowed: unknown = JSON.parse(decodeURIComponent(encoded));
    if (window.location.href) {
      const documentUrl = new URL(window.location.href);
      if (!/^https?:$/.test(documentUrl.protocol) || documentUrl.username || documentUrl.password)
        return false;
    }
    return Array.isArray(allowed) && allowed.includes(window.location.origin);
  } catch {
    return false;
  }
}

const bridgeAllowed = mayExposeBusinessBridge();

/** IM 展示桥仅供商业客户端的受信顶层业务页消费。 */
function mayExposeIMBridge(): boolean {
  const runtimeProduct = process.argv
    .find((arg) => arg.startsWith("--nuwax-host-product="))
    ?.slice("--nuwax-host-product=".length);
  return bridgeAllowed && (runtimeProduct || APP_NAME_IDENTIFIER) === "nuwax"
    && typeof window !== "undefined" && window.top === window;
}

// Umi 创建路由前同步恢复业务 URL，页面首个脚本即能挂载完整主站布局。
if (typeof window !== "undefined") {
  const isBusinessDocument = mayExposeIMBridge();
  restoreSpaDocumentRoute(isBusinessDocument && process.argv.includes(SPA_RESTORE_ARGUMENT), window);
  if (isBusinessDocument) {
    contextBridge.executeInMainWorld?.({
      func: installBusinessDisplayCaptureCancellation,
      args: [BUSINESS_DISPLAY_CAPTURE_CANCELLED],
    });
  }
}

const im: IMReceiverBridge = {
  async setNotificationEnabled(enabled): Promise<void> {
    await ipcRenderer.invoke(IM_IPC_CHANNELS.NOTIFICATION_ENABLED, enabled === true);
  },
  getUnreadSnapshot: () => ipcRenderer.invoke(IM_IPC_CHANNELS.UNREAD_SNAPSHOT),
  onUnreadChanged(listener) {
    let disposed = false;
    const receive = (_event: Electron.IpcRendererEvent, snapshot: IMUnreadSnapshot | null) => {
      if (!disposed) listener(snapshot);
    };
    ipcRenderer.on(IM_IPC_CHANNELS.UNREAD_CHANGED, receive);
    return () => {
      disposed = true;
      ipcRenderer.removeListener(IM_IPC_CHANNELS.UNREAD_CHANGED, receive);
    };
  },
};

// guest 与宿主是独立文档：点击 webview 不会触发宿主 antd 菜单的外部点击监听。
// 捕获阶段通知主进程收起顶栏菜单，即使 guest 原本已有焦点也能生效。
if (bridgeAllowed && typeof window !== "undefined") {
  window.addEventListener(
    "pointerdown",
    () => ipcRenderer.send("nuwax:guest-pointer-down"),
    true,
  );
  if (typeof document !== "undefined") {
    const updateWindowFocus = installWindowInteraction(document, window);
    ipcRenderer.on("nuwax:window-focus-changed", (_event, focused: unknown) => {
      if (typeof focused === "boolean") updateWindowFocus(focused);
    });
  }
}

type PerfPayload = Record<string, unknown>;

const CHAT_ROUTE_RE = /^\/home\/chat\/\d+\/\d+$/;
const CHAT_ROOT_SELECTOR = '[data-nuwaclaw-perf-scope="chat-root"]';

function resolveRoutePath(): string {
  const pathname = window.location.pathname || "";
  if (CHAT_ROUTE_RE.test(pathname)) {
    return pathname;
  }

  // 兼容 hash 路由写法：/#/home/chat/:id/:agentId
  const hash = window.location.hash || "";
  const hashPath = hash.startsWith("#") ? hash.slice(1) : hash;
  return hashPath || pathname;
}

function isChatScopeEnabled(): boolean {
  const routePath = resolveRoutePath();
  if (!CHAT_ROUTE_RE.test(routePath)) {
    return false;
  }
  return Boolean(document.querySelector(CHAT_ROOT_SELECTOR));
}

function safeStringify(data: unknown): string {
  try {
    return JSON.stringify(data ?? {});
  } catch {
    return "{}";
  }
}

/**
 * onceKeySet 用于 markOnce 去重，确保同一 key 只触发一次日志。
 * 清理策略：
 * - 当集合大小超过 ONCE_KEY_MAX_SIZE 时，直接清空（简单粗暴但有效）。
 * - 对于单个消息的生命周期，在 stream_end 时调用 cleanupMessageOnceKeys
 *   清理该消息相关的 key，允许同一条消息在重新加载后再次触发 markOnce。
 *
 * 设计说明：
 * markOnce 的 key 格式为 `${mid}:first_chunk` 和 `${mid}:stream_end`。
 * 当消息流结束时，我们清理这些 key，这样如果用户刷新页面或重新进入同一会话，
 * 该消息的性能日志可以重新记录一次（而不是被 markOnce 永久跳过）。
 */
const onceKeySet = new Set<string>();
const ONCE_KEY_MAX_SIZE = 5000;

function maybeCompactOnceKeys(): void {
  if (onceKeySet.size <= ONCE_KEY_MAX_SIZE) return;
  // 简单上限保护：超过阈值时清空，避免长期运行导致集合无限增长。
  onceKeySet.clear();
}

/**
 * 清理指定消息的 once keys，允许该消息在下次加载时重新记录性能日志。
 * 仅在 stream_end 阶段调用（见 markOnce 内部）。
 */
function cleanupMessageOnceKeys(payload: PerfPayload): void {
  const mid = payload.mid;
  if (typeof mid !== "string" || !mid) return;
  onceKeySet.delete(`${mid}:first_chunk`);
  onceKeySet.delete(`${mid}:stream_end`);
}

const perf = {
  enabled(): boolean {
    return isChatScopeEnabled();
  },

  mark(stage: string, payload: PerfPayload = {}): void {
    if (!this.enabled()) return;
    const nowTs = Date.now();
    const routePath = resolveRoutePath();
    const msg = `[PERF][FE] stage=${stage} route=${routePath} ts=${nowTs} extra=${safeStringify(payload)}`;
    ipcRenderer.send("perf:log", msg);
  },

  markOnce(key: string, stage: string, payload: PerfPayload = {}): void {
    if (onceKeySet.has(key)) return;
    onceKeySet.add(key);
    maybeCompactOnceKeys();
    this.mark(stage, payload);
    if (stage === "stream_end") {
      cleanupMessageOnceKeys(payload);
    }
  },
};

/**
 * auth 命名空间：业务 webview 与宿主的会话协调。
 * 商业宿主以 ticket cookie 为登录事实源，由主进程确认并持久化会话；
 * getToken/persistToken 仅保留旧调用兼容，在商业宿主为 no-op。
 * 后端见 main/ipc/nuwaxBridgeHandlers.ts。
 */
const auth = {
  /** 主进程提供当前业务域与加载形态；不从回环页面的 origin 推断业务域。 */
  getContext(): Promise<{
    businessOrigin: string;
    gatewayOrigin: string | null;
    loadMode: "gateway" | "direct";
  } | null> {
    return ipcRenderer.invoke("auth:getContext");
  },
  /** Chromium has already stored Set-Cookie; ask main to validate and mirror it. */
  syncSession(): Promise<boolean> {
    return ipcRenderer.invoke("auth:syncSession");
  },
  beginLogin(): Promise<boolean> {
    return ipcRenderer.invoke("auth:beginLogin");
  },
  /** @deprecated 商业宿主返回 null；请使用 cookie 会话与 syncSession。 */
  getToken(): Promise<string | null> {
    return ipcRenderer.invoke("auth:getToken");
  },
  /** @deprecated 商业宿主返回 false，不持久化 token。 */
  persistToken(token: string): Promise<boolean> {
    return ipcRenderer.invoke("auth:persistToken", token);
  },
  /** 业务登出联动：清除宿主会话并停止对应服务。 */
  clear(diagnostic?: unknown): Promise<boolean> {
    return ipcRenderer.invoke("auth:clear", diagnostic);
  },
  /**
   * 企业登录：切换客户端后端域名并重新初始化（写业务域名配置 + 立即停全部
   * 本地服务 + webview 重载到新域登录页）。仅壳内有效；浏览器端返回未处理。
   */
  async configureServerHost(
    host: string,
  ): Promise<{ success: boolean; serverHost?: string; error?: string }> {
    // SPA 登出会更新会话代次；显式切域前重新绑定当前可信文档。
    const context = await ipcRenderer.invoke("auth:getContext");
    if (!context) return { success: false, error: "Stale document" };
    return ipcRenderer.invoke("auth:configureServerHost", host);
  },
};

/**
 * native 命名空间：宿主原生能力。浏览器端不存在此桥，nuwax 自行降级。
 */
const native = {
  /** 右键另存图片：调用系统保存对话框并下载。 */
  saveImage(
    url: string,
    filename?: string,
  ): Promise<{ success: boolean; path?: string; error?: string }> {
    return ipcRenderer.invoke("native:saveImage", { url, filename });
  },
  /** 产物文件另存：允许源扩展与 MIME 对应的 HTML/JSON 文档。 */
  saveFile(
    url: string,
    filename?: string,
  ): Promise<{ success: boolean; path?: string; canceled?: boolean; error?: string }> {
    return ipcRenderer.invoke("native:saveFile", { url, filename });
  },
  /**
   * 新开独立窗口打开 nuwax 页面（智能体详情/工作流/我的电脑等全屏页）。
   * 新窗口带系统标题栏（无沉浸式工具栏浮层，页面零遮挡），注入同一 webview
   * 桥 preload（isNuwaClaw/主题/避让等桥能力一致）。path 为 nuwax 站内相对路径。
   */
  openWindow(path: string, options?: { purpose?: 'page' | 'payment' }): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke("native:openWindow", { path, ...(options?.purpose && { purpose: options.purpose }) });
  },
  /**
   * 打开宿主壳的「客户端配置」设置弹窗（设置 UI 由壳 renderer 承载，webview
   * 无法直接操作，经主进程转发 nuwax:open-client-settings 给壳 renderer 打开）。
   * 旧版宿主无此 handler 时 invoke 会 reject，调用方（nuwax hostBridge）自行降级。
   */
  openClientSettings(): Promise<{ success: boolean; error?: string }> {
    return ipcRenderer.invoke("native:openClientSettings");
  },
};

/**
 * updater 命名空间：宿主客户端自身的更新状态与动作（nuwax 前端 logo 旁版本徽标消费）。
 * 与壳关于页共用主进程同一 autoUpdater 单例（不会双下载）；旧宿主无此命名空间，
 * nuwax 侧 feature-detect 后整体隐藏徽标。
 */
const updater = {
  /** 当前更新状态 + 宿主客户端版本号（hostVersion）。 */
  getState(): Promise<ClientUpdateState | null> {
    return ipcRenderer.invoke("updater:get-state");
  },
  onStateChange(listener: (state: ClientUpdateState) => void): () => void {
    const receive = (
      _event: Electron.IpcRendererEvent,
      state: ClientUpdateState,
    ) => listener(state);
    ipcRenderer.on("update:status", receive);
    return () => ipcRenderer.removeListener("update:status", receive);
  },
  /** 触发一次更新检查（与关于页「检查更新」同源）。 */
  check(): Promise<ClientUpdateCheckResult | null> {
    return ipcRenderer.invoke("updater:check");
  },
  /** 下载更新；installAfterDownload 策略由主进程继续安装并重启。 */
  download(): Promise<{ success: boolean; error?: string; canceled?: boolean }> {
    return ipcRenderer.invoke("updater:download");
  },
  /** 重启并安装；一键策略按需补齐下载，其他宿主须先下载。 */
  install(): Promise<{ success: boolean; error?: string; canceled?: boolean }> {
    return ipcRenderer.invoke("updater:install");
  },
};

/**
 * events 命名空间：宿主→nuwax 入站命令通道。
 * 工具栏经 <webview>.send、主进程直接向受信 guest 下发 nuwax:host-command，
 * 此处 ipcRenderer.on 接收并转发给 nuwax 注册的回调（contextBridge 保证回调在 guest
 * 上下文执行，从而能操作 nuwax 的 React/model 状态）。payload 协议见 nuwax 侧
 * shared/types/hostBridge 的 HostCommand。
 */
let hostCommandHandler: ((payload: HostCommand) => void) | null = null;
let latestHostActivity: { type: "host-activity"; visible: boolean } | null = null;
let latestComputerServiceState: ComputerServiceStateCommand | null = null;
if (bridgeAllowed) {
  ipcRenderer.on("nuwax:host-command", (_e, payload: unknown) => {
    // 状态允许迟订阅同步；动作命令只在到达时分发，不能重放新建任务等业务动作。
    if (payload && typeof payload === "object") {
      const activity = payload as { type?: unknown; visible?: unknown };
      if (activity.type === "host-activity" && typeof activity.visible === "boolean") {
        latestHostActivity = { type: "host-activity", visible: activity.visible };
      }
    }
    const computerState = parseComputerServiceStateCommand(payload);
    if (computerState) {
      latestComputerServiceState = computerState;
      hostCommandHandler?.({ ...computerState });
      return;
    }
    if ((payload as { type?: unknown } | null)?.type === "computer-service-state") return;
    // IPC 载荷仍原样转发；宿主命令的编译期契约在桥边界统一。
    hostCommandHandler?.(payload as HostCommand);
  });
}
const events = {
  /** 注册/注销宿主命令回调（传 null 注销）。 */
  onHostCommand(cb: ((payload: HostCommand) => void) | null): void {
    hostCommandHandler = cb;
    if (cb) {
      // 新文档没有旧 preload 的缓存，向宿主请求当前态补齐重载/冷启动时序。
      ipcRenderer.send("nuwax:host-activity-sync");
      if (host.getProduct() === "nuwax") ipcRenderer.send("nuwax:computer-service-state-sync");
      if (latestHostActivity) cb({ ...latestHostActivity });
      if (latestComputerServiceState) cb({ ...latestComputerServiceState });
    }
  },
};

/**
 * theme 命名空间：nuwax → 壳的主题同步（guest→host）。
 * 女娲主题生效/让位时 nuwax 推送 { active, 调色板 }，主进程转发给壳 renderer
 * （nuwax:theme-changed），壳给自己的 antd tokens / CSS 变量叠加同套米白调色板，
 * 实现原生 UI（设置弹窗等）与 nuwax 统一。fire-and-forget，不等待结果。
 */
const theme = {
  /** 推送主题状态给壳。 */
  syncTheme(payload: ShellThemePayload): void {
    ipcRenderer.send("nuwax:theme-sync", payload);
  },
};

/**
 * layout 命名空间：nuwax → 壳的布局状态同步（guest→host）。
 * 如「当前页是否存在可收起的二级菜单」→ 主进程转发（nuwax:layout-changed）给壳
 * renderer，工具栏据此显隐收起按钮。fire-and-forget。
 */
const layout = {
  /** 新建任务是否由后台菜单启用，宿主菜单和快捷键使用同一状态。 */
  setNewTaskAvailable(available: boolean): void {
    ipcRenderer.send("nuwax:layout-sync", { newTaskAvailable: available === true });
  },
  /** 告知壳当前页是否有二级菜单可收起。 */
  setSecondMenuAvailable(available: boolean): void {
    ipcRenderer.send("nuwax:layout-sync", { secondMenuAvailable: !!available });
  },
  /** 同步二级菜单真实收起态（壳工具栏 icon 以此为准，修 reload 后失同步）。 */
  setSecondMenuCollapsed(collapsed: boolean): void {
    ipcRenderer.send("nuwax:layout-sync", { secondMenuCollapsed: !!collapsed });
  },
  /** 页面只上报明确空白矩形；宿主负责校验并创建真实 drag region。 */
  setTitlebarDragRegions(
    regions: Array<{ x: number; y: number; width: number; height: number }>,
  ): void {
    ipcRenderer.send("nuwax:layout-sync", { titlebarDragRegions: regions });
  },
};

/**
 * titlebar 命名空间：标题栏手势（guest→host，fire-and-forget）。
 * guest 在 mousedown 捕获阶段命中判定（目标空白且位于顶部带内）后请求主进程
 * 跟随光标拖窗/双击切换最大化——壳层不再常驻拖拽矩形，页面点击零吞没。
 */
const titlebar = {
  /** 空白处按下：开始拖拽会话（主进程 16ms 光标轮询移动窗口）。 */
  beginDrag(): void {
    ipcRenderer.send("nuwax:titlebar-drag-start");
  },
  /** 结束拖拽会话（mouseup / blur / buttons 异常时由 guest 补发）。 */
  endDrag(): void {
    ipcRenderer.send("nuwax:titlebar-drag-end");
  },
  /** 空白处双击：切换最大化/还原。 */
  toggleMaximize(): void {
    ipcRenderer.send("nuwax:titlebar-toggle-maximize");
  },
};

/**
 * i18n 命名空间：nuwax → 壳的语言同步（guest→host，fire-and-forget）。
 * nuwax 切换多语言时推送当前语言，壳的 UI 文案与主进程语言跟随切换。
 */
const i18n = {
  /** 推送当前语言给壳（如 en-US / zh-CN）。 */
  syncLang(lang: string): void {
    ipcRenderer.send("nuwax:lang-sync", { lang });
  },
};

/**
 * meta 命名空间：nuwax → 壳的页面元信息上报（guest→host，fire-and-forget）。
 * 页面启动时上报自身构建版本，壳关于页「界面版本（nuwax pc web）」展示。
 */
const meta = {
  /** 上报前端构建信息（appVersion 来自构建期生成的版本常量）。 */
  syncWebInfo(payload: { appVersion: string; gitHash?: string }): void {
    ipcRenderer.send("nuwax:web-meta", payload);
  },
};

/**
 * host 命名空间：宿主身份只读信息（host→nuwax）。
 * nuwax 凭 getProduct() 区分宿主产品：`nuwaclaw`（社区版）/ `nuwax`（商业版，
 * 2026-09 前为 nuwawork，存量宿主仍可能返回历史值），
 * 用于按宿主开关桌面专属能力或降级。主进程通过 additionalArguments 传递运行时
 * 身份；旧宿主未传时回退到构建期 define 注入值，避免 dev 整页导航后读到被其他
 * 构建覆盖的 preload 身份。
 */
const host = {
  /** 宿主产品标识：优先读取运行时主进程身份，未提供时回退构建期常量。 */
  getProduct(): string {
    // Dev 中可能在主进程未退出时重建 preload。此时构建期常量会变，
    // 但正在运行的主进程身份不会变；优先使用主进程传给 guest 的运行时身份。
    const runtimeProduct = process.argv
      .find((arg) => arg.startsWith("--nuwax-host-product="))
      ?.slice("--nuwax-host-product=".length);
    if (runtimeProduct) return runtimeProduct;
    return APP_NAME_IDENTIFIER;
  },
};

const businessFeatures = featureNamespaces(ipcRenderer);
if (bridgeAllowed) {
  const bridge = {
    perf,
    auth,
    native,
    localFiles: businessFeatures.localFiles,
    updater,
    events,
    theme,
    layout,
    titlebar,
    i18n,
    meta,
    host,
    ...(mayExposeIMBridge() ? { im, capture: businessFeatures.capture } : {}),
  } satisfies HostBridgeContract;
  contextBridge.exposeInMainWorld("NuwaClawBridge", {
    ...bridge,
    canUse: createCanUse(bridge, name => ipcRenderer.invoke(CAN_USE_IPC, name)),
  } satisfies HostBridgeContract);
}
