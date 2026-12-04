/** nuwaxBridgeHandlers 的 cookie 会话、升级和业务域切换回归。 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { BrowserWindow, session, nativeTheme } from "electron";
import log from "electron-log";
import { disposeDesktopFeatures } from "../features";

const settings = new Map<string, unknown>();
const handlers = new Map<
  string,
  (event: unknown, ...args: unknown[]) => unknown
>();
const emitters = new Map<string, ((...args: unknown[]) => void)[]>();
let mainWindowSender: ((channel: string, payload: unknown) => void) | undefined;
const mainFrame = { url: "file:///app/index.html" };
const mainWindowContents = {
  mainFrame,
  getURL: () => mainFrame.url,
  send: (channel: string, payload: unknown) => mainWindowSender?.(channel, payload),
};

// vi.mock 工厂被提升，共享 mock 需经 vi.hoisted 提前创建
const mocks = vi.hoisted(() => ({
  openExternal: vi.fn(async () => undefined),
  hostActivitySnapshot: vi.fn(() => ({ visible: false })),
  syncHostActivityGuest: vi.fn(),
  attachHostActivityBusinessWindow: vi.fn(),
  showSaveDialog: vi.fn(),
  showOpenDialog: vi.fn(),
  netFetch: vi.fn(),
  probeHost: vi.fn(async (): Promise<"ok" | "dns" | "unreachable"> => "ok"),
  relaunch: vi.fn(), quit: vi.fn(),
  stop: vi.fn(async () => ({ success: true, results: {} })),
  storage: vi.fn(async () => undefined),
  // captureTicketCookie 的 session.cookies.get（默认查不到 ticket）
  cookiesGet: vi.fn(async () => []),
  cookiesSet: vi.fn(async () => undefined),
  cookiesRemove: vi.fn(async () => undefined),
  cookiesOn: vi.fn(),
  loadURL: vi.fn(async () => undefined),
  windowOptions: vi.fn(),
  windows: [] as Array<{
    webContents: { getURL: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> };
    show: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    isDestroyed: () => boolean;
  }>,
  sessionOn: vi.fn(),
  destroyWindow: vi.fn(),
  refreshGateway: vi.fn(async () => undefined),
  mainLang: "zh-cn",
  setMainLang: vi.fn(),
  trayRefresh: vi.fn(),
  partitionSessions: new Map<string, {
    setPermissionRequestHandler: ReturnType<typeof vi.fn>;
    setPermissionCheckHandler: ReturnType<typeof vi.fn>;
  }>(),
  installContextMenu: vi.fn(),
  startIM: vi.fn(), stopIM: vi.fn(), unreadIM: vi.fn(() => ({sessionGeneration: 1, revision: 1, total: 2, dndTotal: 3})),
  retryIM: vi.fn(), enabledIM: vi.fn(), ackIM: vi.fn(),
  unreadChanged: vi.fn((_listener: (snapshot: unknown) => void) => () => {}),
}));

vi.mock("../services/imReceiverRuntime", () => ({
  initIMReceiver: vi.fn(), startIMReceiver: mocks.startIM, stopIMReceiver: mocks.stopIM,
  getIMUnreadSnapshot: mocks.unreadIM, retryIMReceiver: mocks.retryIM,
  onIMUnreadChanged: mocks.unreadChanged,
  setIMNotificationEnabled: mocks.enabledIM, ackIMOpenConversation: mocks.ackIM,
}));

vi.mock("../services/hostActivity", () => ({
  getHostActivitySnapshot: mocks.hostActivitySnapshot,
  syncHostActivityGuest: mocks.syncHostActivityGuest,
  attachHostActivityBusinessWindow: mocks.attachHostActivityBusinessWindow,
}));

vi.mock("../services/loopbackGateway", () => ({
  refreshLoopbackGateway: mocks.refreshGateway,
}));
vi.mock("../services/serverHostProbe", () => ({ probeServerHost: mocks.probeHost }));

vi.mock("../services/sessionAuthInjection", () => ({
  initSessionAuthInjection: vi.fn(),
  trustInitialBusinessNavigation: vi.fn(),
}));

vi.mock("../services/contextMenu", () => ({
  installContextMenuService: mocks.installContextMenu,
}));

vi.mock("../services/i18n", () => ({
  t: (key: string) => key,
  getMainLang: () => mocks.mainLang,
  setMainLang: (lang: string) => {
    mocks.mainLang = lang.toLowerCase();
    mocks.setMainLang(lang);
  },
}));

vi.mock("../window/trayManager", () => ({
  getTrayManager: () => ({ refresh: mocks.trayRefresh }),
}));

vi.mock("electron", () => ({
  // app.on：registerCuaQuitCleanup（will-quit 停 daemon）与 fullDiskAccess
  // boot 钩子（browser-window-created/focus）在注册期挂监听
  shell: { openExternal: mocks.openExternal },
  app: { isPackaged: false, getVersion: () => "3.3.0-beta.20", on: vi.fn(), getAppPath: () => process.cwd(), relaunch: mocks.relaunch, quit: mocks.quit },
  powerMonitor: { on: vi.fn() },
  nativeTheme: { shouldUseDarkColors: false },
  ipcMain: {
    removeHandler: (channel: string) => handlers.delete(channel),
    handle: (
      channel: string,
      fn: (event: unknown, ...a: unknown[]) => unknown,
    ) => {
      handlers.set(channel, fn);
    },
    on: (channel: string, fn: (...a: unknown[]) => void) => {
      const list = emitters.get(channel) ?? [];
      list.push(fn);
      emitters.set(channel, list);
    },
  },
  dialog: { showSaveDialog: mocks.showSaveDialog, showOpenDialog: mocks.showOpenDialog },
  net: { fetch: mocks.netFetch },
  BrowserWindow: class {
    constructor(options: unknown) {
      mocks.windowOptions(options);
      this.webContents.session = (options as { webPreferences: { session: unknown } }).webPreferences.session;
      mocks.windows.push(this);
    }
    webContents = {
      once: vi.fn(), on: vi.fn(), removeListener: vi.fn(),
      session: undefined as unknown,
      getURL: vi.fn(() => ""),
      isDestroyed: () => false,
    };
    private destroyed = false;
    on = vi.fn();
    removeListener = vi.fn();
    show = vi.fn();
    focus = vi.fn();
    loadURL = mocks.loadURL;
    isDestroyed = () => this.destroyed;
    destroy = () => {
      this.destroyed = true;
      mocks.destroyWindow();
      for (const [name, callback] of this.on.mock.calls)
        if (name === "closed") callback();
    };
  },
  webContents: {
    // isDestroyed/getType：注册期 webview 导航真值通道会遍历现有 webContents
    // （nuwax:webview-nav-*，bug 2432）；browser 类型使其跳过 guest 事件挂载。
    getAllWebContents: () => [
      {
        session: { clearStorageData: mocks.storage },
        isDestroyed: () => false,
        getType: () => "browser",
        on: vi.fn(),
      },
    ],
  },
  session: {
    defaultSession: { on: mocks.sessionOn, cookies: { get: mocks.cookiesGet, set: mocks.cookiesSet,
      remove: mocks.cookiesRemove, on: mocks.cookiesOn } },
    fromPartition: (partition: string) => {
      const ses = {
        on: vi.fn(),
        setPermissionRequestHandler: vi.fn(),
        setPermissionCheckHandler: vi.fn(),
        setSpellCheckerEnabled: vi.fn(),
      };
      mocks.partitionSessions.set(partition, ses);
      return ses;
    },
  },
}));

vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("../db", () => ({
  readSetting: (key: string) => settings.get(key) ?? null,
  writeSetting: (key: string, value: unknown) => {
    settings.set(key, value);
  },
  // clearShellAuthState 的 savedKey 前缀批删走 getDb()；测试环境用内存 Map 模拟
  getDb: () => ({
    prepare: (sql: string) => ({
      run: () => {
        if (sql.includes("auth.saved_keys.%")) {
          let changes = 0;
          for (const key of [...settings.keys()]) {
            if (key.startsWith("auth.saved_keys.")) {
              settings.delete(key);
              changes++;
            }
          }
          return { changes };
        }
        return { changes: 0 };
      },
    }),
  }),
}));

vi.mock("./processHandlers", () => ({
  stopAllServicesNow: mocks.stop,
  restartAllServicesNow: vi.fn(async () => ({ success: true })),
}));

import {
  registerNuwaxBridgeHandlers,
  NUWAX_TOKEN_KEY_PREFIX,
} from "./nuwaxBridgeHandlers";
import { APP_NAME_IDENTIFIER, DEFAULT_SERVER_HOST } from "../../shared/constants";
import { getMainLang, setMainLang } from "../services/i18n";
import { IM_IPC_CHANNELS } from "@shared/types/imReceiver";
import * as bridgeConstants from '@shared/constants';
import * as desktopFeatures from '../features';
import { CAN_USE_IPC } from '@shared/hostCapabilities';

const GW_ORIGIN = "http://127.0.0.1:46800";
const HOST_ORIGIN = "https://testagent.xspaceagi.com";
const DEV_ORIGIN = "http://localhost:3000";

function senderEvent(origin: string, id?: number) {
  return {
    senderFrame: { url: `${origin}/home`, processId: id, routingId: id },
    sender: { id, getURL: () => `${origin}/home`, once: vi.fn(), removeListener: vi.fn() },
  };
}

function hostEvent() {
  return { senderFrame: mainFrame, sender: mainWindowContents };
}

async function seedTicket(value: string): Promise<void> {
  const ticket = await import("../services/commercialTicketSession");
  await ticket.mirrorGatewaySetCookies([`ticket=${value}; Path=/; Secure`], HOST_ORIGIN, ticket.ticketEpoch());
}

afterEach(async () => { await disposeDesktopFeatures(); });

beforeEach(() => {
  mocks.probeHost.mockReset().mockResolvedValue("ok");
  mocks.relaunch.mockClear(); mocks.quit.mockClear();
  for (const mock of [mocks.startIM, mocks.stopIM, mocks.unreadIM, mocks.retryIM, mocks.enabledIM, mocks.ackIM]) mock.mockClear();
  mocks.hostActivitySnapshot.mockClear();
  mocks.syncHostActivityGuest.mockClear();
  mocks.attachHostActivityBusinessWindow.mockClear();
  mocks.mainLang = "zh-cn";
  mocks.setMainLang.mockClear();
  mocks.trayRefresh.mockClear();
  mocks.stop.mockResolvedValue({ success: true, results: {} });
  mocks.storage.mockClear();
  mocks.cookiesGet.mockReset().mockResolvedValue([]);
  mocks.cookiesSet.mockReset().mockResolvedValue(undefined);
  mocks.cookiesRemove.mockReset().mockResolvedValue(undefined);
  mocks.cookiesOn.mockClear();
  mocks.loadURL.mockReset().mockResolvedValue(undefined);
  mocks.windows.length = 0;
  mocks.showSaveDialog.mockClear();
  mocks.showOpenDialog.mockClear();
  mocks.windowOptions.mockClear();
  mocks.destroyWindow.mockClear();
  mocks.partitionSessions.clear();
  mocks.refreshGateway.mockReset().mockResolvedValue(undefined);
  mocks.installContextMenu.mockClear();
  settings.clear();
  settings.set("nuwax.cookieAuthMigrated", true);
  handlers.clear();
  emitters.clear();
  mainWindowSender = undefined;
  registerNuwaxBridgeHandlers({
    getMainWindow: () =>
      ({
        webContents: mainWindowContents,
      }) as never,
  } as never);
  settings.set("step1_config", { serverHost: HOST_ORIGIN });
  settings.set("nuwax.loopback", { enabled: true, origin: GW_ORIGIN });
  handlers.get("auth:getContext")!(senderEvent(GW_ORIGIN));
});

describe("host activity read-only IPC", () => {
  it("当前壳主文档读取快照，业务 guest、外域导航和壳子 frame 均不获得快照", () => {
    const read = handlers.get("window:getHostActivity")!;
    expect(read(hostEvent())).toEqual({ visible: false });
    expect(read(senderEvent(GW_ORIGIN))).toBeNull();
    expect(read({ sender: mainWindowContents, senderFrame: { ...mainFrame } })).toBeNull();
    const previous = mainFrame.url;
    try {
      mainFrame.url = "https://external.example/home";
      expect(read(hostEvent())).toBeNull();
    } finally {
      mainFrame.url = previous;
    }
    expect(mocks.hostActivitySnapshot).toHaveBeenCalledOnce();
  });

  it("只有受信 guest 的主文档可以请求活动态同步", () => {
    const receive = emitters.get("nuwax:host-activity-sync")![0];
    const frame = { url: `${GW_ORIGIN}/home` };
    const guest = { mainFrame: frame, getURL: () => frame.url };
    const event = { sender: guest, senderFrame: frame };
    receive(event);
    expect(mocks.syncHostActivityGuest).toHaveBeenCalledWith(guest);
    mocks.syncHostActivityGuest.mockClear();
    receive({ ...event, senderFrame: { ...frame } });
    receive({ ...event, senderFrame: { url: "https://external.example/home" } });
    const foreign = { mainFrame: frame, getURL: () => "https://external.example/home" };
    receive({ sender: foreign, senderFrame: frame });
    expect(mocks.syncHostActivityGuest).not.toHaveBeenCalled();
  });
});

describe("native IM preference IPC", () => {
  it('canUse 重新检查受信顶层、文档代次、开关和注册状态；启动 getContext 可先探测', async () => {
    const product = vi.spyOn(bridgeConstants, 'APP_NAME_IDENTIFIER', 'get').mockReturnValue('nuwax');
    // 注册/开关判定已下沉到特性汇合点；本用例以等价可控门模拟其结果，
    // 聚合语义本身由 features/index.test 的 canUse 归属用例覆盖。
    const gate = new Map<string, boolean>([['capture', true], ['localFiles', true]]);
    const featureIds: Record<string, string> = { capture: "capture", localFiles: "local-files" };
    const featureGate = vi.spyOn(desktopFeatures, 'isFeatureCapabilityAvailable')
      .mockImplementation((namespace: string) => gate.has(namespace)
        ? gate.get(namespace)! && settings.get(`features.${featureIds[namespace]}.enabled`) !== false
        : undefined);
    const frame = { url: `${GW_ORIGIN}/home`, processId: 100, routingId: 200 };
    const sender = { id: 300, mainFrame: frame, getURL: () => frame.url };
    const event = { sender, senderFrame: frame }; const probe = handlers.get(CAN_USE_IPC)!;
    expect(probe(event, 'auth.getContext')).toBe(true);
    expect(probe(event, 'capture.record.mp4')).toBe(false);
    handlers.get('auth:getContext')!(event);
    expect(probe(event, 'capture.record.mp4')).toBe(true);
    for (const name of ['unknown', 'auth.getToken', 'auth.persistToken', 'capture.record.unknown']) expect(probe(event, name)).toBe(false);
    expect(probe({ ...event, senderFrame: { ...frame } }, 'capture')).toBe(false);
    settings.set('features.capture.enabled', false); expect(probe(event, 'capture')).toBe(false);
    settings.delete('features.capture.enabled'); gate.set('capture', false); expect(probe(event, 'capture')).toBe(false);
    gate.set('capture', true);
    expect(probe(event, 'localFiles.listFiles')).toBe(true);
    settings.set('features.local-files.enabled', false); expect(probe(event, 'localFiles')).toBe(false);
    settings.delete('features.local-files.enabled'); gate.set('localFiles', false); expect(probe(event, 'localFiles')).toBe(false);
    gate.set('localFiles', true);
    await handlers.get('auth:clear')!(event); expect(probe(event, 'native.openWindow')).toBe(false);
    handlers.get('auth:getContext')!(event); expect(probe(event, 'im')).toBe(true);
    frame.url = 'https://external.example/home'; expect(probe(event, 'im')).toBe(false);
    featureGate.mockRestore(); product.mockRestore();
  });
  it("unread is available only after auth binding and changes recheck top-frame/account/origin", async () => {
    const frame = {url: `${GW_ORIGIN}/home`, processId: 14, routingId: 24};
    const sender = {id: 34, mainFrame: frame, getURL: () => frame.url, once: vi.fn(), isDestroyed: () => false, send: vi.fn()};
    const event = {sender, senderFrame: frame};
    const read = handlers.get(IM_IPC_CHANNELS.UNREAD_SNAPSHOT)!;
    expect(read(event)).toBeNull();
    handlers.get("auth:getContext")!(event);
    expect(read(event)).toEqual({sessionGeneration: 1, revision: 1, total: 2, dndTotal: 3});
    expect(read({...event, senderFrame: {...frame, routingId: 25}})).toBeNull();
    const publish = mocks.unreadChanged.mock.calls.at(-1)![0] as (snapshot: unknown) => void;
    const next = {sessionGeneration: 1, revision: 2, total: 126, dndTotal: 0};
    publish(next);
    expect(sender.send).toHaveBeenLastCalledWith(IM_IPC_CHANNELS.UNREAD_CHANGED, next);
    sender.send.mockClear();
    await handlers.get("auth:clear")!(event);
    publish(next); expect(sender.send).not.toHaveBeenCalled(); expect(read(event)).toBeNull();
    handlers.get("auth:getContext")!(event); read(event);
    frame.url = "https://external.example/home";
    publish(next); expect(sender.send).not.toHaveBeenCalled(); expect(read(event)).toBeNull();
  });

  it("accepts only boolean preferences from the current trusted top document", async () => {
    const frame = { url: `${GW_ORIGIN}/home`, processId: 11, routingId: 21 };
    const sender = { id: 31, mainFrame: frame, getURL: () => frame.url };
    const event = { sender, senderFrame: frame };
    const setEnabled = handlers.get(IM_IPC_CHANNELS.NOTIFICATION_ENABLED)!;
    setEnabled(event, false);
    expect(mocks.enabledIM).not.toHaveBeenCalled();
    handlers.get("auth:getContext")!(event);
    setEnabled(event, false);
    expect(mocks.enabledIM.mock.calls).toEqual([[false]]);
    mocks.enabledIM.mockClear();
    setEnabled(event, "false");
    setEnabled({ ...event, senderFrame: { ...frame } }, true);
    setEnabled(senderEvent("https://external.example"), true);
    expect(mocks.enabledIM).not.toHaveBeenCalled();
    await handlers.get("auth:clear")!(event);
    setEnabled(event, true);
    expect(mocks.enabledIM).not.toHaveBeenCalled();
    expect(mocks.stopIM).toHaveBeenCalledOnce();
  });
});

describe("cookie 会话与旧 token 桥", () => {
  it("logs sanitized logout provenance, correlates completion, and records stale requests", async () => {
    const event = senderEvent(HOST_ORIGIN);
    handlers.get("auth:getContext")!(event);
    vi.mocked(log.info).mockClear();
    const payload = { eventId: "auth-test-1", source: "web-request", reason: "http-401",
      requestPath: "/api/user/12345?ticket=private-ticket#private-fragment", status: 401,
      ticket: "private-ticket", message: "private-body" };
    expect(await handlers.get("auth:clear")!(event, payload)).toBe(true);
    expect(log.info).toHaveBeenCalledWith("[AuthDiagnostic]", expect.objectContaining({
      eventId: "auth-test-1", stage: "clear-received", disposition: "accepted",
      requestPath: "/api/user/*", status: 401, source: "web-request", reason: "http-401",
    }));
    expect(log.info).toHaveBeenCalledWith("[AuthDiagnostic]", expect.objectContaining({
      eventId: "auth-test-1", stage: "clear-completed", success: true,
    }));
    expect(JSON.stringify(vi.mocked(log.info).mock.calls)).not.toContain("private-");
    expect(await handlers.get("auth:clear")!(event, payload)).toBe(false);
    expect(log.info).toHaveBeenCalledWith("[AuthDiagnostic]", expect.objectContaining({ disposition: "stale-document" }));
  });
  it("开发覆盖地址带路径时，桥信任仍按 origin 判断", () => {
    settings.set("nuwax.webviewOverride", { origin: `${DEV_ORIGIN}/app/` });
    expect(handlers.get("auth:getContext")!(senderEvent(DEV_ORIGIN)))
      .toMatchObject({ businessOrigin: HOST_ORIGIN });
  });

  it("带 userinfo 的 URL 不能借相同 origin 调用业务桥", () => {
    expect(handlers.get("auth:getContext")!(
      senderEvent("https://user:pass@testagent.xspaceagi.com"),
    )).toBeNull();
  });
  it("direct WebView cookie 同步到主进程并触发首次设备注册", async () => {
    settings.set("nuwax.loopback", { enabled: false, origin: null });
    mocks.cookiesGet.mockResolvedValue([{ name: "ticket", value: "direct-new", path: "/", secure: true,
      domain: new URL(HOST_ORIGIN).hostname }] as never);
    const user = () => new Response(JSON.stringify({ code: "0000", data: { userName: "alice" } }));
    mocks.netFetch.mockReset().mockResolvedValueOnce(user()).mockResolvedValueOnce(user())
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: "0000", data: {
        configKey: "device-key", serverHost: "tunnel.example", serverPort: 443,
      } })));
    expect(await handlers.get("auth:syncSession")!(senderEvent(HOST_ORIGIN))).toBe(true);
    expect(mocks.startIM).toHaveBeenCalledWith("username:alice");
    expect(settings.get(`nuwax.ticket.${HOST_ORIGIN}`)).toBe("direct-new");
    await vi.waitFor(() => expect(settings.get("auth.config_key")).toBe("device-key"));
    expect(mocks.netFetch.mock.calls[0][1].headers.Cookie).toBe("ticket=direct-new");
    mocks.cookiesGet.mockResolvedValue([{ name: "ticket", value: "direct-rotated", path: "/", secure: true,
      domain: new URL(HOST_ORIGIN).hostname }] as never);
    const changed = mocks.cookiesOn.mock.calls.find(([event]) => event === "changed")?.[1];
    changed?.({}, { name: "ticket", domain: new URL(HOST_ORIGIN).hostname, value: "direct-rotated" }, "explicit", false);
    await vi.waitFor(() => expect(settings.get(`nuwax.ticket.${HOST_ORIGIN}`)).toBe("direct-rotated"));
  });

  it("旧桥不再返回或持久化 token", async () => {
    settings.set(`${NUWAX_TOKEN_KEY_PREFIX}${HOST_ORIGIN}`, "LEGACY");
    expect(await handlers.get("auth:getToken")!(senderEvent(GW_ORIGIN))).toBeNull();
    expect(await handlers.get("auth:persistToken")!(senderEvent(GW_ORIGIN), "LEGACY")).toBe(false);
  });

  it.each([
    [{ id: 101, uid: "old-user", userName: null, nickName: "旧账号" }, "uid:old-user"],
    [{ id: 101, userName: null, nickName: null }, "id:101"],
  ])("用户名和昵称缺失不阻断有效 Cookie 登录：%j", async (user, accountId) => {
    settings.set("nuwax.loopback", { enabled: false, origin: null });
    mocks.cookiesGet.mockResolvedValue([{ name: "ticket", value: "valid-old-user", path: "/", secure: true,
      domain: new URL(HOST_ORIGIN).hostname }] as never);
    mocks.netFetch.mockReset().mockImplementation(async () => new Response(JSON.stringify({ code: "0000", data: user })));
    expect(await handlers.get("auth:syncSession")!(senderEvent(HOST_ORIGIN))).toBe(true);
    expect(settings.get("auth.account_id")).toBe(accountId);
    expect(mocks.startIM).toHaveBeenCalledWith(accountId);
  });

  it("同名或未知名称的不同账号仍清除旧设备凭据", async () => {
    settings.set("nuwax.loopback", { enabled: false, origin: null });
    settings.set("auth.account_id", "uid:first-user");
    settings.set("auth.username", "同名");
    settings.set("auth.saved_key", "first-device-key");
    mocks.cookiesGet.mockResolvedValue([{ name: "ticket", value: "second-user-ticket", path: "/", secure: true,
      domain: new URL(HOST_ORIGIN).hostname }] as never);
    const user = { uid: "second-user", userName: null, nickName: "同名" };
    mocks.netFetch.mockReset().mockImplementation(async () => new Response(JSON.stringify({ code: "0000", data: user })));
    expect(await handlers.get("auth:syncSession")!(senderEvent(HOST_ORIGIN))).toBe(true);
    expect(settings.get("auth.saved_key")).toBeNull();
    expect(settings.get("auth.account_id")).toBe("uid:second-user");
    expect(mocks.startIM).toHaveBeenCalledWith("uid:second-user");
  });

  it("同一账号修改用户名或昵称仍保留设备凭据", async () => {
    settings.set("nuwax.loopback", { enabled: false, origin: null });
    settings.set("auth.account_id", "uid:same-user");
    settings.set("auth.username", "旧用户名");
    settings.set("auth.saved_key", "same-device-key");
    settings.set("auth.user_info", { id: 700, currentDomain: HOST_ORIGIN });
    mocks.cookiesGet.mockResolvedValue([{ name: "ticket", value: "same-user-ticket", path: "/", secure: true,
      domain: new URL(HOST_ORIGIN).hostname }] as never);
    const user = { id: 101, uid: "same-user", userName: "新用户名", nickName: "新昵称" };
    mocks.netFetch.mockReset().mockImplementation(async () => new Response(JSON.stringify({ code: "0000", data: user })));
    expect(await handlers.get("auth:syncSession")!(senderEvent(HOST_ORIGIN))).toBe(true);
    expect(settings.get("auth.saved_key")).toBe("same-device-key");
    expect(settings.get("auth.user_info")).toMatchObject({ id: 700 });
    expect(await handlers.get("auth:syncSession")!(senderEvent(HOST_ORIGIN))).toBe(true);
    expect(settings.get("auth.user_info")).toMatchObject({ id: 700 });
  });

  it("成功码且只有昵称的响应不被当成有效账号", async () => {
    settings.set("nuwax.loopback", { enabled: false, origin: null });
    mocks.cookiesGet.mockResolvedValue([{ name: "ticket", value: "invalid-account-ticket", path: "/", secure: true,
      domain: new URL(HOST_ORIGIN).hostname }] as never);
    mocks.netFetch.mockReset().mockResolvedValueOnce(new Response(JSON.stringify({ code: "0000", data: { nickName: "昵称" } })));
    await expect(handlers.get("auth:syncSession")!(senderEvent(HOST_ORIGIN))).rejects.toThrow("Cookie session validation unavailable");
    expect(mocks.startIM).not.toHaveBeenCalled();
  });

  it.each(["500", "503", "502-html", "network", "business"])("验证异常 %s 保留 Cookie/设备注册，重试后恢复", async (failure) => {
    vi.useFakeTimers();
    try {
    settings.set("nuwax.loopback", { enabled: false, origin: null });
    settings.set("auth.saved_key", "existing-device-key");
    mocks.cookiesGet.mockResolvedValue([{ name: "ticket", value: "existing-ticket", path: "/", secure: true,
      domain: new URL(HOST_ORIGIN).hostname }] as never);
    mocks.netFetch.mockReset().mockImplementation(async () => {
      if (failure === "network") throw new TypeError("Failed to fetch");
      if (failure === "502-html") return new Response("<html>Bad Gateway</html>", { status: 502 });
      return new Response(JSON.stringify({ code: "5000", data: null }), { status: failure === "business" ? 200 : Number(failure) });
    });
    const failed = expect(handlers.get("auth:syncSession")!(senderEvent(HOST_ORIGIN))).rejects.toThrow("Cookie session validation unavailable");
    await vi.advanceTimersByTimeAsync(125_000);
    await failed;
    expect(settings.get(`nuwax.ticket.${HOST_ORIGIN}`)).toBe("existing-ticket");
    expect(settings.get("auth.saved_key")).toBe("existing-device-key");
    expect(mocks.storage).not.toHaveBeenCalled();
    expect(mocks.startIM).not.toHaveBeenCalled();
    mocks.netFetch.mockImplementation(async () => new Response(JSON.stringify({ code: "0000", data: { userName: "alice" } })));
    expect(await handlers.get("auth:syncSession")!(senderEvent(HOST_ORIGIN))).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("启动校验遇到 502 后自动恢复，不清理原会话", async () => {
    vi.useFakeTimers();
    try {
      settings.set("nuwax.loopback", { enabled: false, origin: null });
      settings.set("auth.saved_key", "existing-device-key");
      mocks.cookiesGet.mockResolvedValue([{ name: "ticket", value: "existing-ticket", path: "/", secure: true,
        domain: new URL(HOST_ORIGIN).hostname }] as never);
      mocks.netFetch.mockReset().mockResolvedValueOnce(new Response("<!DOCTYPE html>", { status: 502 }))
        .mockImplementation(async () => new Response(JSON.stringify({ code: "0000", data: { userName: "alice" } })));
      const result = handlers.get("auth:syncSession")!(senderEvent(HOST_ORIGIN));
      await vi.advanceTimersByTimeAsync(500);
      expect(await result).toBe(true);
      expect(settings.get(`nuwax.ticket.${HOST_ORIGIN}`)).toBe("existing-ticket");
      expect(settings.get("auth.saved_key")).toBe("existing-device-key");
      expect(mocks.storage).not.toHaveBeenCalled();
      expect(mocks.startIM).toHaveBeenCalledWith("username:alice");
    } finally { vi.useRealTimers(); }
  });

  it("重试等待期间登出，旧请求不会恢复会话或继续访问", async () => {
    vi.useFakeTimers();
    try {
      settings.set("nuwax.loopback", { enabled: false, origin: null });
      mocks.cookiesGet.mockResolvedValue([{ name: "ticket", value: "old-ticket", path: "/", secure: true,
        domain: new URL(HOST_ORIGIN).hostname }] as never);
      mocks.netFetch.mockReset().mockResolvedValue(new Response("bad gateway", { status: 502 }));
      const event = senderEvent(HOST_ORIGIN);
      const result = handlers.get("auth:syncSession")!(event);
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.netFetch).toHaveBeenCalledTimes(1);
      await handlers.get("auth:clear")!(event);
      await vi.advanceTimersByTimeAsync(500);
      expect(await result).toBe(false);
      expect(mocks.netFetch).toHaveBeenCalledTimes(1);
      expect(mocks.startIM).not.toHaveBeenCalled();
      expect(settings.get(`nuwax.ticket.${HOST_ORIGIN}`)).toBeFalsy();
    } finally { vi.useRealTimers(); }
  });

  it.each(["4010", "4011", "http-401"])("明确认证失效 %s 仍清会话并返回 false", async (code) => {
    settings.set("nuwax.loopback", { enabled: false, origin: null });
    mocks.cookiesGet.mockResolvedValue([{ name: "ticket", value: "expired-ticket", path: "/", secure: true,
      domain: new URL(HOST_ORIGIN).hostname }] as never);
    mocks.netFetch.mockReset().mockResolvedValue(new Response(JSON.stringify({ code }), { status: code === "http-401" ? 401 : 200 }));
    expect(await handlers.get("auth:syncSession")!(senderEvent(HOST_ORIGIN))).toBe(false);
    expect(settings.get(`nuwax.ticket.${HOST_ORIGIN}`)).toBeFalsy();
    expect(mocks.storage).toHaveBeenCalled();
  });

  it("老账号登录后重复恢复会话成功，设备注册失败也不清除有效登录", async () => {
    settings.set("nuwax.loopback", { enabled: false, origin: null });
    const authChanges: boolean[] = [];
    mainWindowSender = (channel, payload) => {
      if (channel === "nuwax:authChanged") authChanges.push((payload as { loggedIn: boolean }).loggedIn);
    };
    mocks.cookiesGet.mockResolvedValue([{ name: "ticket", value: "valid-old-user", path: "/", secure: true,
      domain: new URL(HOST_ORIGIN).hostname }] as never);
    mocks.netFetch.mockReset().mockImplementation(async (url) => new Response(JSON.stringify(
      String(url).endsWith("/api/user/getLoginInfo")
        ? { code: "0000", data: { uid: "old-user", userName: null, nickName: null } }
        : { code: "4000", message: "Device registration unavailable" },
    )));
    const event = senderEvent(HOST_ORIGIN);
    expect(await handlers.get("auth:syncSession")!(event)).toBe(true);
    await vi.waitFor(() => expect(mocks.netFetch.mock.calls.some(([url]) => String(url).endsWith("/api/sandbox/config/reg/v2"))).toBe(true));
    expect(await handlers.get("auth:syncSession")!(event)).toBe(true);
    expect(settings.get(`nuwax.ticket.${HOST_ORIGIN}`)).toBe("valid-old-user");
    expect(settings.get("auth.user_info")).toMatchObject({ displayName: "未知" });
    expect(authChanges).toEqual([true, true]);
  });

  it("开始新登录前清除业务域和网关旧 cookie", async () => {
    settings.set(`nuwax.ticket.${HOST_ORIGIN}`, "old");
    mocks.cookiesGet.mockResolvedValue([{ name: "ticket", value: "old", path: "/", secure: true,
      domain: new URL(HOST_ORIGIN).hostname }] as never);
    await handlers.get("auth:beginLogin")!(senderEvent(GW_ORIGIN));
    expect(mocks.stopIM).toHaveBeenCalledOnce();
    expect(settings.get(`nuwax.ticket.${HOST_ORIGIN}`)).toBeNull();
    expect(mocks.cookiesRemove).toHaveBeenCalledWith(HOST_ORIGIN, "ticket");
    expect(mocks.cookiesRemove).toHaveBeenCalledWith(GW_ORIGIN, "ticket");
  });

  it("恢复期间被新登录取代的 beginLogin 不再清理新一代会话", async () => {
    let finishRead!: (cookies: unknown[]) => void;
    mocks.cookiesGet.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }) as never);
    const first = handlers.get("auth:beginLogin")!(senderEvent(GW_ORIGIN));
    const second = handlers.get("auth:beginLogin")!(senderEvent(GW_ORIGIN));
    finishRead([]);
    expect(await first).toBe(false);
    expect(await second).toBe(true);
    expect(mocks.cookiesRemove).toHaveBeenCalledTimes(2);
  });

  it("登出清业务域和网关 ticket，并保留同账号设备注册键", async () => {
    const sent: string[] = [];
    mainWindowSender = (channel) => sent.push(channel);
    await seedTicket("old");
    settings.set("auth.saved_key", "sk");
    settings.set("auth.username", "alice");
    await handlers.get("auth:clear")!(senderEvent(GW_ORIGIN));
    expect(settings.get(`nuwax.ticket.${HOST_ORIGIN}`)).toBeNull();
    expect(settings.get(`nuwax.ticket.${GW_ORIGIN}`)).toBeNull();
    expect(settings.get("auth.saved_key")).toBe("sk");
    expect(settings.get("auth.username")).toBe("alice");
    expect(sent).not.toContain("nuwax:serverHostChanged");
    expect(mocks.storage).toHaveBeenCalledWith(expect.objectContaining({ storages: ["cookies"] }));
  });

  it("升级后无 ticket 的 401 不反复清除 webview 存储", async () => {
    await handlers.get("auth:clear")!(senderEvent(GW_ORIGIN));
    expect(mocks.storage).not.toHaveBeenCalled();
    handlers.get("auth:getContext")!(senderEvent(GW_ORIGIN));
    await handlers.get("auth:clear")!(senderEvent(GW_ORIGIN));
    expect(mocks.storage).not.toHaveBeenCalled();
  });
});

describe("configureServerHost（企业登录切换域名）", () => {
  it("preflight failure leaves credentials and services untouched and allows retry", async () => {
    settings.set("auth.saved_key", "keep-me");
    mocks.probeHost.mockResolvedValueOnce("dns");
    const stopCount = mocks.stop.mock.calls.length;
    expect(await handlers.get("services:configureServerHost")!(hostEvent(), "bad.example"))
      .toEqual({ success: false, error: "Server host probe failed", probe: "dns" });
    expect(settings.get("auth.saved_key")).toBe("keep-me");
    expect(settings.get("step1_config")).toEqual({ serverHost: HOST_ORIGIN });
    expect(mocks.stop).toHaveBeenCalledTimes(stopCount);
    expect(mocks.storage).not.toHaveBeenCalled();
    expect(await handlers.get("services:configureServerHost")!(hostEvent(), "intranet", { allowUnreachable: true }))
      .toMatchObject({ success: true, serverHost: "https://intranet" });
    expect(settings.get("nuwax.previousServerHost")).toBe(HOST_ORIGIN);
  });

  it("does not let a guest bypass failed preflight", async () => {
    mocks.probeHost.mockResolvedValueOnce("unreachable");
    expect(await handlers.get("auth:configureServerHost")!(senderEvent(GW_ORIGIN), "intranet", { allowUnreachable: true }))
      .toMatchObject({ success: false, probe: "unreachable" });
  });
  it("rejects a guest that navigates away during preflight", async () => {
    let finish!: (value: "ok") => void;
    mocks.probeHost.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const caller = senderEvent(GW_ORIGIN);
    const stopCount = mocks.stop.mock.calls.length;
    const switchingHost = handlers.get("auth:configureServerHost")!(caller, "intranet") as Promise<unknown>;
    caller.senderFrame.url = "https://other.example/";
    finish("ok");
    expect(await switchingHost).toEqual({ success: false, error: "Stale document" });
    expect(mocks.stop).toHaveBeenCalledTimes(stopCount);
  });

  it("restores the previous host via the transaction and restarts only after success", async () => {
    expect(await handlers.get("services:configureServerHost")!(hostEvent(), "new.example"))
      .toMatchObject({ success: true });
    expect(settings.get("nuwax.previousServerHost")).toBe(HOST_ORIGIN);
    settings.set(`nuwax.accessToken.${HOST_ORIGIN}`, "old");
    settings.set("nuwax.accessToken.https://new.example", "new");
    expect(await handlers.get("services:configureServerHost")!(hostEvent(), HOST_ORIGIN, { restart: true }))
      .toMatchObject({ success: true, serverHost: HOST_ORIGIN });
    expect(settings.get(`nuwax.accessToken.${HOST_ORIGIN}`)).toBeNull();
    expect(settings.get("nuwax.accessToken.https://new.example")).toBeNull();
    expect(mocks.relaunch).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(mocks.relaunch).toHaveBeenCalledOnce());
    expect(mocks.quit).toHaveBeenCalledOnce();
  });
  it("requests a supervised restart after a successful domain switch in Dev", async () => {
    const devProfile = vi.spyOn(bridgeConstants, "IS_DEV_PROFILE", "get").mockReturnValue(true);
    vi.stubEnv("NUWAX_DEV_SUPERVISED", "1");
    try {
      expect(await handlers.get("services:configureServerHost")!(hostEvent(), "new.example", { restart: true }))
        .toMatchObject({ success: true, serverHost: "https://new.example" });
      await vi.waitFor(() => expect(mocks.quit).toHaveBeenCalledOnce());
      expect(mocks.relaunch).not.toHaveBeenCalled();
      const { applicationExitCode } = await import("../services/restartApplication");
      expect(applicationExitCode()).toBe(75);
    } finally {
      devProfile.mockRestore();
      vi.unstubAllEnvs();
    }
  });
  it("NUW-49：直连页面登出后无需刷新即可切换企业域名，其他旧页面仍被拒绝", async () => {
    settings.set("nuwax.loopback", { enabled: false, origin: null });
    const caller = senderEvent(HOST_ORIGIN, 11);
    const other = senderEvent(HOST_ORIGIN, 12);
    handlers.get("auth:getContext")!(caller);
    handlers.get("auth:getContext")!(other);
    await seedTicket("old-ticket");
    expect(await handlers.get("auth:clear")!(caller)).toBe(true);
    expect(await handlers.get("auth:configureServerHost")!(other, "other.example.com"))
      .toEqual({ success: false, error: "Stale document" });
    // preload 在显式切域前读取最新上下文，保留主进程对其他旧文档的拒绝。
    handlers.get("auth:getContext")!(caller);
    expect(await handlers.get("auth:configureServerHost")!(caller, "agent.nuwax.com"))
      .toMatchObject({ success: true, serverHost: "https://agent.nuwax.com" });
  });

  it("迟到的登出不能重新授权已经被新登录取代的页面", async () => {
    const caller = senderEvent(GW_ORIGIN, 11);
    const newer = senderEvent(GW_ORIGIN, 12);
    handlers.get("auth:getContext")!(caller);
    let finishStop!: (value: { success: boolean; results: Record<string, never> }) => void;
    mocks.stop.mockImplementationOnce(() => new Promise((resolve) => { finishStop = resolve; }));
    await seedTicket("old-ticket");
    const clearing = handlers.get("auth:clear")!(caller);
    await vi.waitFor(() => expect(finishStop).toBeTypeOf("function"));
    const beginning = handlers.get("auth:beginLogin")!(newer);
    finishStop({ success: true, results: {} });
    expect(await clearing).toBe(true);
    expect(await beginning).toBe(true);
    expect(await handlers.get("auth:configureServerHost")!(caller, "old.example.com"))
      .toEqual({ success: false, error: "Stale document" });
  });

  it("拒绝宿主在前一次切域未完成时再次切域", async () => {
    let finishStop!: (value: { success: boolean; results: Record<string, never> }) => void;
    mocks.stop.mockImplementationOnce(() => new Promise((resolve) => { finishStop = resolve; }));
    const priorStops = mocks.stop.mock.calls.length;
    const first = handlers.get("auth:configureServerHost")!(senderEvent(GW_ORIGIN), "first.example.com");
    const second = await handlers.get("services:configureServerHost")!(hostEvent(), "second.example.com") as {
      success: boolean; error?: string;
    };
    expect(second).toEqual({ success: false, error: "Domain switch already in progress" });
    await vi.waitFor(() => expect(mocks.stop).toHaveBeenCalledTimes(priorStops + 1));
    finishStop({ success: true, results: {} });
    expect((await first as { success: boolean }).success).toBe(true);
    expect((settings.get("step1_config") as { serverHost: string }).serverHost)
      .toBe("https://first.example.com");
  });
  it("closes existing business secondary windows before changing the trusted origin", async () => {
    expect(handlers.get("native:openWindow")!(senderEvent(GW_ORIGIN), {
      path: `${HOST_ORIGIN}/agent/detail`,
    })).toEqual({ success: true });
    expect(mocks.destroyWindow).not.toHaveBeenCalled();

    const result = await handlers.get("auth:configureServerHost")!(
      senderEvent(GW_ORIGIN), "biz.example.com",
    ) as { success: boolean };
    expect(result.success).toBe(true);
    expect(mocks.destroyWindow).toHaveBeenCalledTimes(1);
  });

  it("合法域名 → 写 step1_config.serverHost（保留其余字段）并广播重载事件", async () => {
    const sent: [string, unknown][] = [];
    mainWindowSender = (c, p) => sent.push([c, p]);

    const res = (await handlers.get("auth:configureServerHost")!(
      senderEvent(GW_ORIGIN),
      "biz.example.com",
    )) as { success: boolean; serverHost?: string };

    expect(res.success).toBe(true);
    expect(res.serverHost).toBe("https://biz.example.com");
    const step1 = settings.get("step1_config") as Record<string, unknown>;
    expect(step1.serverHost).toBe("https://biz.example.com");
    expect(sent.some(([c]) => c === "nuwax:serverHostChanged")).toBe(true);
  });

  it("非法输入 → 失败返回且不写配置", async () => {
    const before = settings.get("step1_config");
    const empty = (await handlers.get("auth:configureServerHost")!(
      senderEvent(GW_ORIGIN),
      "   ",
    )) as { success: boolean };
    const bad = (await handlers.get("auth:configureServerHost")!(
      senderEvent(GW_ORIGIN),
      "ht tp://bad domain",
    )) as { success: boolean };
    expect(empty.success).toBe(false);
    expect(bad.success).toBe(false);
    expect(settings.get("step1_config")).toEqual(before);
  });

  it("切换域名 → 清旧域派生凭据与旧域 token 键（否则 Start All / lanproxy 用旧域 key）", async () => {
    // 旧域登录态残留：savedKey/configKey（lanproxy clientKey 来源）+ 旧域 token 键
    settings.set("auth.saved_key", "OLD-SK");
    settings.set("auth.config_key", "OLD-CK");
    settings.set("auth.username", "user1");
    settings.set(
      `auth.saved_keys.${new URL(HOST_ORIGIN).hostname}_user1`,
      "OLD-SK1",
    );
    settings.set(`${NUWAX_TOKEN_KEY_PREFIX}${GW_ORIGIN}`, "OLD-TOKEN-GW");
    settings.set(`${NUWAX_TOKEN_KEY_PREFIX}${HOST_ORIGIN}`, "OLD-TOKEN-HOST");
    // 旧域隧道地址（serviceManager 起 lanproxy 时读）
    settings.set("lanproxy.server_host", new URL(HOST_ORIGIN).host);
    settings.set("lanproxy.server_port", 8080);

    const res = (await handlers.get("auth:configureServerHost")!(
      senderEvent(GW_ORIGIN),
      "biz.example.com",
    )) as { success: boolean };

    expect(res.success).toBe(true);
    // 派生凭据清空
    expect(settings.get("auth.saved_key")).toBeNull();
    expect(settings.get("auth.config_key")).toBeNull();
    expect(settings.get("auth.username")).toBeNull();
    expect(
      settings.get(`auth.saved_keys.${new URL(HOST_ORIGIN).hostname}_user1`),
    ).toBeUndefined();
    // 旧域 token 键（含网关键）清空，避免换域后仍被代注/回退链读到
    expect(settings.get(`${NUWAX_TOKEN_KEY_PREFIX}${GW_ORIGIN}`)).toBeNull();
    expect(settings.get(`${NUWAX_TOKEN_KEY_PREFIX}${HOST_ORIGIN}`)).toBeNull();
    // 旧域隧道地址清空，由新域登录的 reg 回写
    expect(settings.get("lanproxy.server_host")).toBeNull();
    expect(settings.get("lanproxy.server_port")).toBeNull();
    // 业务域本身照旧写入新域
    const step1 = settings.get("step1_config") as Record<string, unknown>;
    expect(step1.serverHost).toBe("https://biz.example.com");
  });

  it("新域网关刷新失败时恢复旧配置和旧网关，登录态仍清除", async () => {
    settings.set("auth.saved_key", "OLD-SK");
    mocks.refreshGateway.mockRejectedValueOnce(new Error("new gateway failed"));
    const result = (await handlers.get("auth:configureServerHost")!(
      senderEvent(GW_ORIGIN), "other.example.com",
    )) as { success: boolean; error: string };
    expect(result.success).toBe(false);
    expect(result.error).toContain("previous gateway restored");
    expect(mocks.refreshGateway).toHaveBeenCalledTimes(2);
    expect((settings.get("step1_config") as { serverHost: string }).serverHost).toBe(HOST_ORIGIN);
    expect(settings.get("auth.saved_key")).toBeNull();
  });
});

describe("native:saveImage（另存图片）", () => {
  const tmpFile = path.join(os.tmpdir(), `nuwax-saveimage-${process.pid}.png`);

  beforeEach(() => {
    mocks.showSaveDialog.mockReset();
    mocks.netFetch.mockReset();
    vi.stubGlobal("fetch", mocks.netFetch);
    mocks.showSaveDialog.mockResolvedValue({
      canceled: false,
      filePath: tmpFile,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(tmpFile, { force: true });
  });

  it("相对地址 → 按调用方 frame origin 归一为绝对地址再取图并流式落盘", async () => {
    mocks.netFetch.mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
    );

    const res = (await handlers.get("native:saveImage")!(
      senderEvent(GW_ORIGIN),
      { url: "/api/computer/static/photo.png" },
    )) as { success: boolean; path?: string };

    expect(res.success).toBe(true);
    expect(mocks.netFetch).toHaveBeenCalledWith(
      `${HOST_ORIGIN}/api/computer/static/photo.png`,
      expect.objectContaining({ method: "GET" }),
    );
    expect(fs.readFileSync(tmpFile)).toEqual(Buffer.from([1, 2, 3]));
  });

  it.each([
    ["report.json", "application/json", '{"title":"真实产物"}'],
    ["report.html", "text/html; charset=utf-8", "<!doctype html><h1>真实产物</h1>"],
  ])("通用文件保存 %s 的真实字节", async (filename, contentType, payload) => {
    mocks.netFetch.mockResolvedValue(new Response(payload, { headers: { "content-type": contentType } }));
    const result = await handlers.get("native:saveFile")!(senderEvent(GW_ORIGIN), {
      url: `/api/computer/static/123/${filename}`, filename,
    });
    expect(result.success).toBe(true);
    expect(fs.readFileSync(tmpFile, "utf8")).toBe(payload);
  });

  it.each([
    ["/api/export-project", "report.json", "application/json"],
    ["/api/computer/static/123/project.zip", "project.zip", "application/json"],
    ["/api/computer/static/123/report.json", "report.json", "text/html"],
  ])("通用下载拒绝接口/类型不符的错误正文 %s", async (url, filename, contentType) => {
    fs.writeFileSync(tmpFile, "original file");
    mocks.netFetch.mockResolvedValue(new Response("error page", { headers: { "content-type": contentType } }));
    const result = await handlers.get("native:saveFile")!(senderEvent(GW_ORIGIN), { url, filename });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/error page/);
    expect(fs.readFileSync(tmpFile, "utf8")).toBe("original file");
  });

  it("图片另存继续拒绝 HTML 即使源路径以 html 结尾", async () => {
    mocks.netFetch.mockResolvedValue(new Response("<!doctype html>", { headers: { "content-type": "text/html" } }));
    const result = await handlers.get("native:saveImage")!(senderEvent(GW_ORIGIN), { url: "/report.html", filename: "report.html" });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/error page/);
  });

  it("通用文件保存仍拒绝非受信调用", async () => {
    const result = await handlers.get("native:saveFile")!({ senderFrame: { url: "https://external.example" } }, { url: `${HOST_ORIGIN}/report.json` });
    expect(result).toEqual({ success: false, error: "untrusted sender" });
    expect(mocks.showSaveDialog).not.toHaveBeenCalled();
    expect(mocks.netFetch).not.toHaveBeenCalled();
  });

  it("绝对地址 → 原样取图", async () => {
    mocks.netFetch.mockResolvedValue(
      new Response(new Uint8Array([9]), { status: 200 }),
    );

    const res = (await handlers.get("native:saveImage")!(
      senderEvent(GW_ORIGIN),
      { url: `${HOST_ORIGIN}/a/b.png` },
    )) as { success: boolean };

    expect(res.success).toBe(true);
    expect(mocks.netFetch).toHaveBeenCalledWith(
      `${HOST_ORIGIN}/a/b.png`,
      expect.objectContaining({
        method: "GET",
      }),
    );
  });

  it("非 http(s) 协议 → 拒绝且不发起取图", async () => {
    const res = (await handlers.get("native:saveImage")!(
      senderEvent(GW_ORIGIN),
      { url: "file:///etc/passwd" },
    )) as { success: boolean; error?: string };

    expect(res.success).toBe(false);
    expect(res.error).toBe("unsupported protocol");
    expect(mocks.netFetch).not.toHaveBeenCalled();
  });

  it("相对地址但 frame 无 origin → 判非法（不猜基准地址）", async () => {
    const res = (await handlers.get("native:saveImage")!(
      { senderFrame: { url: "" } },
      { url: "/x.png" },
    )) as { success: boolean; error?: string };

    expect(res.success).toBe(false);
    expect(res.error).toBe("untrusted sender");
    expect(mocks.netFetch).not.toHaveBeenCalled();
  });

  it("取消保存对话框 → 返回 canceled 且不取图", async () => {
    mocks.showSaveDialog.mockResolvedValue({ canceled: true });

    const res = (await handlers.get("native:saveImage")!(
      senderEvent(GW_ORIGIN),
      { url: `${HOST_ORIGIN}/a/b.png` },
    )) as { success: boolean; canceled?: boolean };

    expect(res.canceled).toBe(true);
    expect(mocks.netFetch).not.toHaveBeenCalled();
  });

  it("外链窗口右键保存业务域图片不代注 ticket，站内右键仍可代注", async () => {
    await seedTicket("private-ticket");
    mocks.netFetch.mockImplementation(async () =>
      new Response(new Uint8Array([1]), { status: 200 }),
    );
    const saveFromMenu = (mocks.installContextMenu.mock.lastCall?.[0] as {
      saveImage: (
        opts: { url: string },
        frameUrl: string,
        source: { isDestroyed: () => boolean; getURL: () => string; session: unknown },
      ) => Promise<{ success: boolean }>;
    }).saveImage;
    const source = (origin: string, isolated = false) => ({
      isDestroyed: () => false,
      getURL: () => `${origin}/home`,
      session: isolated ? {} : session.defaultSession,
    });

    const external = await saveFromMenu(
      { url: `${HOST_ORIGIN}/private.png` },
      "https://external.example/page",
      source("https://external.example"),
    );
    expect(external.success).toBe(true);
    expect(mocks.netFetch.mock.calls[0][1].headers).toEqual({});

    const externalFrame = await saveFromMenu(
      { url: `${HOST_ORIGIN}/private.png` },
      "https://external.example/embedded",
      source(GW_ORIGIN),
    );
    expect(externalFrame.success).toBe(true);
    expect(mocks.netFetch.mock.calls[1][1].headers).toEqual({});

    const loopback = await saveFromMenu(
      { url: `${GW_ORIGIN}/private.png` },
      "https://external.example/page",
      source("https://external.example"),
    );
    expect(loopback).toEqual({ success: false, error: "untrusted source" });
    expect(mocks.netFetch).toHaveBeenCalledTimes(2);

    const internal = await saveFromMenu(
      { url: `${HOST_ORIGIN}/private.png` },
      `${GW_ORIGIN}/home`,
      source(GW_ORIGIN),
    );
    expect(internal.success).toBe(true);
    expect(mocks.netFetch.mock.calls[2][1].headers).toEqual({
      Cookie: "ticket=private-ticket",
    });

    const isolatedOnBusinessOrigin = await saveFromMenu(
      { url: `${HOST_ORIGIN}/private.png` },
      `${GW_ORIGIN}/home`,
      source(GW_ORIGIN, true),
    );
    expect(isolatedOnBusinessOrigin.success).toBe(true);
    expect(mocks.netFetch.mock.calls[3][1].headers).toEqual({});
  });
});

describe("语言同步（webview 多语言 → 壳）", () => {
  it("nuwax:lang-sync → 持久化 webview 语言，更新主进程和 renderer", () => {
    const sent: [string, unknown][] = [];
    mainWindowSender = (c, p) => sent.push([c, p]);

    const emit = emitters.get("nuwax:lang-sync")?.[0];
    expect(emit).toBeDefined();
    emit!(senderEvent(GW_ORIGIN), { lang: "en-US" });

    const changed = sent.find(([c]) => c === "nuwax:lang-changed");
    expect(changed).toBeDefined();
    expect(changed![1]).toEqual({ lang: "en-us", sourceLang: "en-US" });
    expect(settings.get("nuwax.webview_lang")).toBe("en-us");
    expect(mocks.setMainLang).toHaveBeenCalledOnce();
    expect(mocks.setMainLang).toHaveBeenCalledWith("en-us");
    expect(mocks.trayRefresh).toHaveBeenCalledOnce();
  });

  it("壳不支持的语种仅壳回退简体中文，保留 webview 原语言", () => {
    const sent: [string, unknown][] = [];
    mainWindowSender = (c, p) => sent.push([c, p]);
    emitters.get("nuwax:lang-sync")?.[0](senderEvent(GW_ORIGIN), { lang: "ja-JP" });

    expect(settings.get("nuwax.webview_lang")).toBe("ja-jp");
    expect(sent).toContainEqual(["nuwax:lang-changed", { lang: "zh-cn", sourceLang: "ja-JP" }]);
    expect(mocks.setMainLang).not.toHaveBeenCalled();
    expect(mocks.trayRefresh).toHaveBeenCalledOnce();
  });

  it("繁体语言的脚本和地区同时上报时，壳使用对应繁体词典", () => {
    const sent: [string, unknown][] = [];
    mainWindowSender = (c, p) => sent.push([c, p]);

    emitters.get("nuwax:lang-sync")?.[0](senderEvent(GW_ORIGIN), { lang: "zh-Hant-HK" });

    expect(getMainLang()).toBe("zh-hk");
    expect(sent).toContainEqual([
      "nuwax:lang-changed", { lang: "zh-hk", sourceLang: "zh-Hant-HK" },
    ]);
  });

  it("非法/空语言 → 不转发", () => {
    const sent: [string, unknown][] = [];
    mainWindowSender = (c, p) => sent.push([c, p]);

    const emit = emitters.get("nuwax:lang-sync")?.[0];
    emit!(senderEvent(GW_ORIGIN), { lang: "   " });
    emit!(senderEvent(GW_ORIGIN), { lang: 123 });
    emit!(senderEvent(GW_ORIGIN), null);
    emit!(senderEvent(GW_ORIGIN), { lang: "../../en-US" });

    expect(sent.some(([c]) => c === "nuwax:lang-changed")).toBe(false);
    expect(settings.has("nuwax.webview_lang")).toBe(false);
  });
});

describe("trusted runtime auth context and window navigation", () => {
  it('browser appearance follows the same dark-mode gate, setting and OS policy as the host', async () => {
    const flags = (await import('@shared/featureFlags')).FEATURES as {DARK_THEME: boolean};
    const initialGate = flags.DARK_THEME;
    const systemTheme = nativeTheme as {shouldUseDarkColors: boolean};
    const initialSystem = systemTheme.shouldUseDarkColors;
    const start = vi.spyOn(desktopFeatures, 'startDesktopFeatures');
    try {
      registerNuwaxBridgeHandlers({getMainWindow: () => null} as never);
      const isDarkMode = start.mock.lastCall![0].host!.windows.isDarkMode!;
      systemTheme.shouldUseDarkColors = true;
      flags.DARK_THEME = false;
      for (const mode of ['dark', 'light', 'system']) {
        settings.set('theme_mode', mode);
        expect(isDarkMode()).toBe(false);
      }
      flags.DARK_THEME = true;
      settings.set('theme_mode', 'light'); expect(isDarkMode()).toBe(false);
      settings.set('theme_mode', 'dark'); expect(isDarkMode()).toBe(true);
      settings.set('theme_mode', 'system'); expect(isDarkMode()).toBe(true);
      systemTheme.shouldUseDarkColors = false; expect(isDarkMode()).toBe(false);
    } finally {
      flags.DARK_THEME = initialGate;
      systemTheme.shouldUseDarkColors = initialSystem;
      start.mockRestore();
    }
  });

  const windowEvent = (frameOrigin = GW_ORIGIN, topOrigin = GW_ORIGIN) => ({
    senderFrame: { url: `${frameOrigin}/home` },
    sender: { getURL: () => `${topOrigin}/home`, once: vi.fn(), removeListener: vi.fn() },
  });

  function fire(contents: { on: ReturnType<typeof vi.fn> }, name: string, ...args: unknown[]) {
    const callbacks = contents.on.mock.calls.filter(([event]) => event === name);
    expect(callbacks.length).toBeGreaterThan(0);
    for (const [, callback] of callbacks) callback(...args);
  }

  it.each(['gateway', 'direct'])('internal reader keeps %s login even when browser is unavailable and system preferred', (mode) => {
    settings.set('nuwax.linkOpenMode', 'system');
    settings.set('features.browser.enabled', false);
    if (mode === 'direct') settings.set('nuwax.loopback', { enabled: false, origin: null });
    mocks.openExternal.mockClear();
    const source = mode === 'gateway' ? GW_ORIGIN : HOST_ORIGIN;
    expect(handlers.get('native:openWindow')!(windowEvent(source, source), { path: `${HOST_ORIGIN}/repo/doc/fixture`, purpose: 'page' })).toEqual({ success: true });
    expect(mocks.loadURL).toHaveBeenCalledWith(`${source}/repo/doc/fixture?_shell=1`);
    expect(mocks.openExternal).not.toHaveBeenCalled();
    expect(mocks.attachHostActivityBusinessWindow).toHaveBeenCalledOnce();
  });

  it('falls back to the system browser when the browser feature is not registered', async () => {
    const product = vi.spyOn(bridgeConstants, 'APP_NAME_IDENTIFIER', 'get').mockReturnValue('nuwax');
    try {
    settings.set('features.browser.enabled', false);
    mocks.openExternal.mockClear();
    const result = await handlers.get('native:openWindow')!(windowEvent(), { path: 'https://external.example/fallback', purpose: 'page' });
    expect(result).toEqual({ success: true });
    expect(mocks.openExternal).toHaveBeenCalledWith('https://external.example/fallback');
    expect(mocks.windowOptions).not.toHaveBeenCalled();
    } finally { product.mockRestore(); }
  });

  it('keeps unmarked legacy windows dedicated and rejects invalid purposes before navigation', () => {
    settings.set('nuwax.linkOpenMode', 'system'); mocks.openExternal.mockClear();
    expect(handlers.get('native:openWindow')!(windowEvent(), { path: 'https://external.example/legacy-cashier' })).toEqual({ success: true });
    expect(mocks.loadURL).toHaveBeenCalledWith('https://external.example/legacy-cashier');
    expect(mocks.openExternal).not.toHaveBeenCalled();
    expect(handlers.get('native:openWindow')!(windowEvent(), { path: '/home', purpose: 'invalid' })).toEqual({ success: false, error: 'invalid window purpose' });
  });

  it.each([
    {path: `${HOST_ORIGIN}/instant-message`, purpose: undefined, isolated: false},
    {path: 'https://external.example/legacy', purpose: undefined, isolated: false},
    {path: 'https://external.example/cashier', purpose: 'payment', isolated: true},
  ])('Nuwax routes legacy/page/payment calls through the same custom browser: $path', ({path: target, purpose, isolated}) => {
    const product = vi.spyOn(bridgeConstants, 'APP_NAME_IDENTIFIER', 'get').mockReturnValue('nuwax');
    const available = vi.spyOn(desktopFeatures, 'isDesktopBrowserAvailable').mockReturnValue(true);
    const create = vi.spyOn(desktopFeatures, 'createDesktopBrowserPage').mockImplementation(({windowOptions}) => {
      const window = new BrowserWindow(windowOptions);
      return {window, contents: window.webContents, destroy: () => window.destroy(), hide: vi.fn()};
    });
    try {
      expect(handlers.get('native:openWindow')!(windowEvent(), {path: target, purpose})).toEqual({success: true});
      expect(create).toHaveBeenCalledOnce();
      expect(Boolean(create.mock.calls[0][0].isolated)).toBe(isolated);
      expect(mocks.openExternal).not.toHaveBeenCalled();
    } finally { create.mockRestore(); available.mockRestore(); product.mockRestore(); }
  });

  it('payment descendants keep an isolated window even for unmarked relative business links', async () => {
    const product = vi.spyOn(bridgeConstants, 'APP_NAME_IDENTIFIER', 'get').mockReturnValue('nuwax');
    const create = vi.spyOn(desktopFeatures, 'createDesktopBrowserPage').mockImplementation(({windowOptions}) => {
      const window = new BrowserWindow(windowOptions);
      return {window, contents: window.webContents, destroy: () => window.destroy(), hide: vi.fn()};
    });
    try {
      const event = windowEvent();
      const {markDedicatedPage} = await import('../services/system/webviewPolicy');
      markDedicatedPage(event.sender as never);
      expect(handlers.get('native:openWindow')!(event, {path: '/payment/result'})).toEqual({success: true});
      expect(create).toHaveBeenCalledWith(expect.objectContaining({isolated: true}));
      expect(mocks.loadURL).toHaveBeenCalledWith(`${GW_ORIGIN}/payment/result?_shell=1`);
    } finally { create.mockRestore(); product.mockRestore(); }
  });

  it("keeps native windows hidden until a real document is ready, then shows and focuses once", () => {
    handlers.get("native:openWindow")!(windowEvent(), { path: "https://external.example/docs", purpose: "payment" });
    const win = mocks.windows.at(-1)!;
    expect(mocks.windowOptions.mock.lastCall?.[0]).toMatchObject({ show: false });
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();
    fire(win.webContents, "dom-ready");
    expect(win.show).not.toHaveBeenCalled();
    win.webContents.getURL.mockReturnValue("https://external.example/docs");
    fire(win.webContents, "did-navigate", {}, "https://external.example/docs");
    fire(win.webContents, "dom-ready");
    fire(win.webContents, "did-finish-load");
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
  });

  it.each(["completed", "cancelled", "interrupted"])("closes an empty native download window after %s", (state) => {
    handlers.get("native:openWindow")!(windowEvent(), { path: `${HOST_ORIGIN}/api/f/s3/fixture.zip` });
    const win = mocks.windows.at(-1)!;
    const download = { getFilename: () => "fixture.zip", getTotalBytes: () => 42,
      getSavePath: () => "/tmp/fixture.zip", on: vi.fn(), once: vi.fn() };
    fire({ on: mocks.sessionOn }, "will-download", {}, download, win.webContents);
    fire(win.webContents, "did-fail-load", {}, -3, "ERR_ABORTED", "", true);
    expect(win.isDestroyed()).toBe(false);
    download.once.mock.calls.find(([name]) => name === "done")![1]({}, state);
    expect(win.isDestroyed()).toBe(true);
    expect(win.show).not.toHaveBeenCalled();
  });

  it("closes a native window after its initial document fails", () => {
    handlers.get("native:openWindow")!(windowEvent(), { path: "https://external.example/unavailable", purpose: "payment" });
    const win = mocks.windows.at(-1)!;
    fire(win.webContents, "did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "", true);
    expect(win.isDestroyed()).toBe(true);
    expect(win.show).not.toHaveBeenCalled();
  });

  it("handles native loadURL rejection and closes the empty window", async () => {
    mocks.loadURL.mockRejectedValueOnce({ code: "ERR_NAME_NOT_RESOLVED" });
    expect(handlers.get("native:openWindow")!(windowEvent(), { path: "https://external.example/unavailable", purpose: "payment" }))
      .toEqual({ success: true });
    await Promise.resolve();
    expect(mocks.windows.at(-1)!.isDestroyed()).toBe(true);
  });

  it("keeps a native download window until its item finishes when loadURL rejects ERR_ABORTED", async () => {
    mocks.loadURL.mockRejectedValueOnce({ code: "ERR_ABORTED" });
    handlers.get("native:openWindow")!(windowEvent(), { path: `${HOST_ORIGIN}/api/f/s3/fixture.zip` });
    const win = mocks.windows.at(-1)!;
    const download = { getFilename: () => "fixture.zip", getTotalBytes: () => 42,
      getSavePath: () => "/tmp/fixture.zip", on: vi.fn(), once: vi.fn() };
    fire({ on: mocks.sessionOn }, "will-download", {}, download, win.webContents);
    await Promise.resolve();
    expect(win.isDestroyed()).toBe(false);
    download.once.mock.calls.find(([name]) => name === "done")![1]({}, "completed");
    expect(win.isDestroyed()).toBe(true);
  });

  it("closes native child windows with their opener and removes the opener listener", () => {
    const event = windowEvent();
    handlers.get("native:openWindow")!(event, { path: "https://external.example/docs", purpose: "payment" });
    const win = mocks.windows.at(-1)!;
    const listener = event.sender.once.mock.calls.find(([name]) => name === "destroyed")![1];
    listener();
    expect(win.isDestroyed()).toBe(true);
    expect(event.sender.removeListener).toHaveBeenCalledWith("destroyed", listener);
  });

  it("returns the runtime business/gateway origins only to admitted pages", () => {
    expect(handlers.get("auth:getContext")!(senderEvent(GW_ORIGIN))).toEqual({
      businessOrigin: HOST_ORIGIN, gatewayOrigin: GW_ORIGIN, loadMode: "gateway",
    });
    expect(handlers.get("auth:getContext")!(senderEvent("https://external.example"))).toBeNull();
    settings.set("nuwax.loopback", { enabled: false, origin: null });
    expect(handlers.get("auth:getContext")!(senderEvent(HOST_ORIGIN))).toEqual({
      businessOrigin: HOST_ORIGIN, gatewayOrigin: null, loadMode: "direct",
    });
  });

  it("keeps business SPA paths while rewriting standalone windows through the gateway", () => {
    handlers.get("native:openWindow")!(windowEvent(), { path: `${HOST_ORIGIN}/agent/detail?id=1#section` });
    expect(mocks.loadURL).toHaveBeenCalledWith(`${GW_ORIGIN}/agent/detail?id=1&_shell=1#section`);
    expect(mocks.attachHostActivityBusinessWindow).toHaveBeenCalledOnce();
    expect(mocks.attachHostActivityBusinessWindow.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.loadURL.mock.invocationCallOrder[0]);
  });

  it("relative new-window business pages also attach their own activity bridge", () => {
    settings.set("step1_config", { serverHost: HOST_ORIGIN, secondaryPages: "new-window" });
    expect(handlers.get("native:openWindow")!(windowEvent(), { path: "/agent/detail?id=1" }))
      .toEqual({ success: true });
    expect(mocks.attachHostActivityBusinessWindow).toHaveBeenCalledOnce();
    expect(mocks.loadURL).toHaveBeenCalledWith(`${GW_ORIGIN}/agent/detail?id=1&_shell=1`);
  });

  it("marks an absolute same-origin popup as a standalone window in direct mode", () => {
    settings.set("nuwax.loopback", { enabled: false, origin: null });
    expect(handlers.get("native:openWindow")!(windowEvent(HOST_ORIGIN, HOST_ORIGIN), {
      path: `${HOST_ORIGIN}/agent/detail?id=1`,
    })).toEqual({ success: true });
    expect(mocks.loadURL).toHaveBeenCalledWith(`${HOST_ORIGIN}/agent/detail?id=1&_shell=1`);
    expect(mocks.attachHostActivityBusinessWindow).toHaveBeenCalledOnce();
  });

  it("keeps a double-slash business pathname under the gateway authority", () => {
    handlers.get("native:openWindow")!(windowEvent(), { path: `${HOST_ORIGIN}//external.example/path?q=1#section` });
    expect(mocks.loadURL).toHaveBeenCalledWith(`${GW_ORIGIN}//external.example/path?q=1&_shell=1#section`);
    expect(new URL(mocks.loadURL.mock.calls[0][0]).origin).toBe(GW_ORIGIN);
  });

  it.each(["https://external.example/path", "http://testagent.xspaceagi.com/path", "https://username:password@testagent.xspaceagi.com/path"])("does not rewrite non-business or credentialed URLs: %s", (url) => {
    handlers.get("native:openWindow")!(windowEvent(), { path: url, purpose: "payment" });
    expect(mocks.loadURL).toHaveBeenCalledWith(url);
    const preferences = (mocks.windowOptions.mock.lastCall?.[0] as { webPreferences: Record<string, unknown> }).webPreferences;
    expect(preferences.preload).toMatch(/webviewPerfBridge\.js$/);
    expect(preferences.session).toBe(session.defaultSession);
    expect(preferences.partition).toBeUndefined();
    expect(mocks.attachHostActivityBusinessWindow).toHaveBeenCalledOnce();
  });

  it.each([
    ["https://external.example", "https://external.example"],
    ["https://external.example", GW_ORIGIN],
    [GW_ORIGIN, "https://external.example"],
  ])("rejects external callers or frames before granting an authenticated new window: %s %s", (frameOrigin, topOrigin) => {
    expect(handlers.get("native:openWindow")!(windowEvent(frameOrigin, topOrigin), { path: `${HOST_ORIGIN}/api/protected` }))
      .toEqual({ success: false, error: "untrusted sender" });
    expect(mocks.loadURL).not.toHaveBeenCalled();
  });

  it("跨域导航后旧 preload 无法触发目录选择、另存、设置或更新主进程状态", async () => {
    const navigated = windowEvent(GW_ORIGIN, "https://external.example");
    expect(handlers.get("auth:getContext")!(navigated)).toBeNull();
    // 产品门控关闭时无该 IPC；商业产品仍在可信文档门拒绝旧 preload。
    const picker = handlers.get("localFiles:pickDirectory");
    if (APP_NAME_IDENTIFIER === "nuwax") {
      expect(picker).toBeTypeOf("function");
      expect(await picker!(navigated)).toEqual({ canceled: true, paths: [] });
    } else expect(picker).toBeUndefined();
    expect(await handlers.get("native:saveImage")!(navigated, { url: `${HOST_ORIGIN}/a.png` }))
      .toEqual({ success: false, error: "untrusted sender" });
    expect(handlers.get("native:openClientSettings")!(navigated))
      .toEqual({ success: false, error: "untrusted sender" });
    expect(mocks.showOpenDialog).not.toHaveBeenCalled();
    expect(mocks.showSaveDialog).not.toHaveBeenCalled();
  });
});


describe("webview is the shell language source", () => {
  it("trusted language sync persists raw language, updates main and never reloads guest", () => {
    setMainLang("zh-cn");
    const handler = emitters.get("nuwax:lang-sync")![0];
    handler(senderEvent(HOST_ORIGIN), { lang: "en-US" });
    expect(settings.get("nuwax.webview_lang")).toBe("en-us");
    expect(getMainLang()).toBe("en-us");
    expect(mocks.loadURL).not.toHaveBeenCalled();
  });
  it("unsupported guest language falls back only in shell", () => {
    emitters.get("nuwax:lang-sync")![0](senderEvent(HOST_ORIGIN), { lang: "ja-JP" });
    expect(settings.get("nuwax.webview_lang")).toBe("ja-jp");
    expect(getMainLang()).toBe("zh-cn");
    expect(mocks.loadURL).not.toHaveBeenCalled();
  });
  it("untrusted or malformed language cannot overwrite mirror", () => {
    const handler = emitters.get("nuwax:lang-sync")![0];
    handler(senderEvent("https://untrusted.example"), { lang: "en-US" });
    handler(senderEvent(HOST_ORIGIN), { lang: "../../en-US" });
    expect(settings.has("nuwax.webview_lang")).toBe(false);
  });
});
