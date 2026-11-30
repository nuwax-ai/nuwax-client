import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  settings: new Map<string, unknown>(),
  fetch: vi.fn(),
  isPackaged: true,
  appVersion: "3.3.0-beta.20",
  ticketUsable: true,
  development: false,
  epoch: 0,
}));
vi.mock("@shared/constants", async original => ({
  ...await original<typeof import("@shared/constants")>(),
  get IS_DEV_PROFILE() { return mocks.development; },
}));
vi.mock("electron", () => ({
  // getter 双向绑定：dev 种值分支测试可按用例切 isPackaged
  app: {
    getVersion: () => mocks.appVersion,
    get isPackaged() {
      return mocks.isPackaged;
    },
  },
  net: { fetch: mocks.fetch },
}));
vi.mock("../db", () => ({
  readSetting: (k: string) => mocks.settings.get(k) ?? null,
  writeSetting: (k: string, v: unknown) => mocks.settings.set(k, v),
  getDb: () => ({
    prepare: (query: string) => ({
      run: () => {
        for (const k of mocks.settings.keys())
          if (k.startsWith("auth.saved_keys.") || k.startsWith("auth.tokens.") ||
            (query.includes("nuwax.accessToken") && (k.startsWith("nuwax.accessToken.") || k.startsWith("nuwax.ticket."))))
            mocks.settings.delete(k);
      },
    }),
  }),
}));
vi.mock("../services/commercialTicketSession", () => ({
  currentTicket: () => {
    if (!mocks.ticketUsable) return null;
    const config = mocks.settings.get("step1_config") as { serverHost?: string } | undefined;
    return mocks.settings.get(`nuwax.ticket.${config?.serverHost || "https://agent.nuwax.com"}`) ?? null;
  },
  ticketEpoch: () => mocks.epoch,
  mirrorNativeResponseTicket: vi.fn(async () => undefined),
}));
vi.mock("../services/startupPorts", () => ({
  getConfiguredPorts: () => ({ agent: 61006, fileServer: 61005, ttyd: 61009 }),
}));
vi.mock("../services/system/deviceId", () => ({
  getDeviceId: () => "commercial-device",
}));
// 退出/停止钩子经桌面特性汇合点；mock 掉避免拖入整条特性求值链
vi.mock("../features", () => ({
  emitFeatureSessionInvalidated: vi.fn(),
  runFeatureServicesStopping: vi.fn(async () => ({ success: true })),
  settleDesktopFeaturesForQuit: vi.fn(async () => undefined),
}));
vi.mock("os", () => ({
  hostname: () => "fengfei-mac-xx.local",
}));
import {
  clearRegistration,
  getComputerName,
  initializeCommercialAuth,
  readTicketCookieValue,
  resolveCommercialAccount,
} from "./commercialAuth";
const origin = "https://enterprise.example.com";
describe("可选用户名与账号身份", () => {
  it("用户名优先展示，昵称及手机号不改变稳定账号标识", () => {
    expect(resolveCommercialAccount({ uid: "user-1", userName: " alice ", nickName: "昵称", phone: "18000000001" }))
      .toMatchObject({ accountId: "uid:user-1", loginName: "alice", displayName: "alice" });
  });
  it("无用户名时邮箱只用于兼容注册，展示昵称", () => {
    expect(resolveCommercialAccount({ id: "9007199254740993", userName: null, nickName: "旧账号", email: "user@example.com" }))
      .toMatchObject({ accountId: "id:9007199254740993", loginName: "user@example.com", displayName: "旧账号" });
  });
  it.each([null, [], {}, { id: 0 }, { id: -1 }, { id: {} }, { id: Number.MAX_SAFE_INTEGER + 1 }, { uid: 123 }, { nickName: "昵称" }])
    ("无可用账号标识的响应不通过认证：%j", (data) => {
      expect(resolveCommercialAccount(data)).toBeNull();
    });
});
function fixture() {
  const start = vi.fn(async () => ({ success: true }));
  const stop = vi.fn(async () => ({ success: true }));
  return { flow: initializeCommercialAuth(start, stop, vi.fn()), start, stop };
}
beforeEach(() => {
  mocks.settings.clear();
  mocks.settings.set("nuwax.cookieAuthMigrated", true);
  mocks.fetch.mockReset();
  mocks.isPackaged = true;
  mocks.appVersion = "3.3.0-beta.20";
  mocks.ticketUsable = true;
  mocks.epoch = 0;
  delete process.env.NUWAX_SERVER_HOST;
  delete process.env.NUWAX_RELEASE_CHANNEL;
});
describe("commercial registration protocol", () => {
  it("fresh installation disables local acceleration without importing legacy credentials", () => {
    fixture();
    expect(mocks.settings.get("step1_config")).toMatchObject({
      serverHost: "https://agent.nuwax.com",
      nuwaxLoadMode: "direct",
    });
    expect(mocks.settings.get("auth.saved_key")).toBeNull();
  });
  it("legacy client upgrade clears token and ticket while preserving savedKey", () => {
    mocks.settings.delete("nuwax.cookieAuthMigrated");
    mocks.settings.set("step1_config", { serverHost: origin });
    mocks.settings.set(`nuwax.accessToken.${origin}`, "web-token");
    mocks.settings.set(`nuwax.ticket.${origin}`, "old-ticket");
    mocks.settings.set("auth.saved_key", "old-device-key");
    mocks.settings.set("auth.config_key", "old-config");
    mocks.settings.set("auth.saved_keys.old.example_user", "domain-key");
    mocks.settings.set("lanproxy_config", {
      serverIp: "old",
      serverPort: 123,
      ssl: true,
    });
    fixture();
    expect(mocks.settings.has(`nuwax.accessToken.${origin}`)).toBe(false);
    expect(mocks.settings.has(`nuwax.ticket.${origin}`)).toBe(false);
    expect(mocks.settings.get("nuwax.cookieAuthMustRelogin")).toBe(true);
    // savedKey 是唯一能重新注册的凭据（后端必查；实测接受旧 savedKey+新
    // deviceId）——盐变更迁移时保留，否则存量用户升级后永远无法注册。
    expect(mocks.settings.get("auth.saved_key")).toBe("old-device-key");
    expect(mocks.settings.get("auth.config_key")).toBeNull();
    expect(mocks.settings.get("auth.saved_keys.old.example_user")).toBeUndefined();
    expect(mocks.settings.get("lanproxy_config")).toEqual({ ssl: true });
    expect(mocks.settings.get("nuwax.registrationDeviceId")).toBe(
      "commercial-device",
    );
  });
  it.each([
    { development: false, appVersion: "3.3.0-beta.20", registeredVersion: "3.3.0-beta.20" },
    { development: false, appVersion: "v3.3.0", registeredVersion: "3.3.0" },
    { development: true, appVersion: "v3.3.0-alpha.2", registeredVersion: "3.3.0-alpha.2" },
  ])("registers the running version $appVersion as $registeredVersion (development=$development)", async ({ development, appVersion, registeredVersion }) => {
    mocks.development = development;
    mocks.appVersion = appVersion;
    mocks.settings.set("step1_config", { serverHost: origin });
    mocks.settings.set(`nuwax.ticket.${origin}`, "ticket-1");
    mocks.fetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: "0000", data: { userName: "alice" } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: "0000", data: {
        configKey: "new", serverHost: "tunnel.example.com", serverPort: 443,
      } })));
    const { flow, start } = fixture();
    expect((await flow.start()).success).toBe(true);
    expect(mocks.fetch.mock.calls[0][0]).toBe(origin + "/api/user/getLoginInfo");
    const [url, options] = mocks.fetch.mock.calls[1];
    expect(url).toBe(origin + "/api/sandbox/config/reg/v2");
    expect(options.credentials).toBe("omit");
    expect(options.headers.Cookie).toBe("ticket=ticket-1");
    expect(options.headers.Authorization).toBeUndefined();
    const body = JSON.parse(options.body);
    expect(body.username).toBe("alice");
    expect(body.deviceId).toBe("commercial-device");
    expect(body.computerName).toBe(development ? "fengfei-mac-xx Dev" : "fengfei-mac-xx");
    expect(getComputerName()).toBe(body.computerName);
    expect(body.savedKey).toBeUndefined();
    expect(body.sandboxConfigValue).toMatchObject({
      fileServerPort: 61005,
      version: registeredVersion,
    });
    expect(mocks.settings.get("auth.config_key")).toBe("new");
    expect(start).toHaveBeenCalledTimes(1);
  });
  it.each(["fengfei-mac-xx", "My custom workstation"])("syncs only this development device's default label (%s)", async existingName => {
    mocks.development = true;
    mocks.settings.set("step1_config", { serverHost: origin });
    mocks.settings.set(`nuwax.ticket.${origin}`, "ticket-1");
    const session = () => new Response(JSON.stringify({ code: "0000", data: { userName: "alice" } }));
    const registration = () => new Response(JSON.stringify({ code: "0000", data: {
      id: 436, configKey: "new", serverHost: "tunnel.example.com", serverPort: 443,
    } }));
    mocks.fetch.mockResolvedValueOnce(session()).mockResolvedValueOnce(registration())
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: "0000", data: [
        { id: 999, name: "fengfei-mac-xx" },
        { id: 436, name: existingName, description: "keep description", maxAgentCount: 2 },
      ] })));
    if (existingName === "fengfei-mac-xx") mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ code: "0000", data: null })));
    expect((await fixture().flow.start()).success).toBe(true);
    const updates = mocks.fetch.mock.calls.filter(([url]) => url.endsWith("/api/sandbox/config/update"));
    expect(updates).toHaveLength(existingName === "fengfei-mac-xx" ? 1 : 0);
    if (updates.length) expect(JSON.parse(updates[0][1].body)).toEqual({ id: 436, name: "fengfei-mac-xx Dev", description: "keep description", maxAgentCount: 2 });
    expect(mocks.settings.get(`nuwax.devComputerNameSynced.${origin}/436`)).toBe(true);
    const count = mocks.fetch.mock.calls.length;
    mocks.fetch.mockResolvedValueOnce(session()).mockResolvedValueOnce(registration());
    expect((await fixture().flow.start()).success).toBe(true);
    expect(mocks.fetch.mock.calls.length - count).toBe(2);
  });
  it("a failed development label sync keeps login available and retries on a later registration", async () => {
    mocks.development = true;
    mocks.settings.set("step1_config", { serverHost: origin });
    mocks.settings.set(`nuwax.ticket.${origin}`, "ticket-1");
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ code: "0000", data: { userName: "alice" } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: "0000", data: { id: 436, configKey: "new", serverHost: "tunnel.example.com", serverPort: 443 } })))
      .mockRejectedValueOnce(new Error("temporary network failure"));
    expect((await fixture().flow.start()).success).toBe(true);
    expect(mocks.settings.has(`nuwax.devComputerNameSynced.${origin}/436`)).toBe(false);
  });
  it("never updates a computer label or stores its migration after the login changes", async () => {
    mocks.development = true;
    mocks.settings.set("step1_config", { serverHost: origin });
    mocks.settings.set(`nuwax.ticket.${origin}`, "ticket-1");
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ code: "0000", data: { userName: "alice" } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: "0000", data: { id: 436, configKey: "new", serverHost: "tunnel.example.com", serverPort: 443 } })))
      .mockImplementationOnce(async () => {
        mocks.ticketUsable = false;
        return new Response(JSON.stringify({ code: "0000", data: [{ id: 436, name: "fengfei-mac-xx" }] }));
      });
    expect((await fixture().flow.start()).success).toBe(false);
    expect(mocks.fetch.mock.calls.some(([url]) => url.endsWith("/api/sandbox/config/update"))).toBe(false);
    expect(mocks.settings.has(`nuwax.devComputerNameSynced.${origin}/436`)).toBe(false);
    expect(mocks.settings.get("auth.config_key")).toBeFalsy();
  });
  it("does not register a token-only upgraded session", async () => {
    mocks.settings.set("step1_config", { serverHost: origin });
    mocks.settings.set(`nuwax.accessToken.${origin}`, "legacy-token");
    const { flow } = fixture();
    expect((await flow.start()).success).toBe(false);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it.each([
    [{ id: 101, uid: "old-user", userName: null, nickName: "旧账号", phone: "18000000001" }, "旧账号", "18000000001"],
    [{ id: 101, uid: "old-user", userName: " ", nickName: " ", phone: "18000000001" }, "未知", "18000000001"],
    [{ id: 101, uid: "old-user", userName: null, nickName: null }, "未知", ""],
  ])("无用户名老账号仍可注册，展示名称与注册字段分开：%j", async (user, displayName, loginName) => {
    mocks.settings.set("step1_config", { serverHost: origin });
    mocks.settings.set(`nuwax.ticket.${origin}`, "valid-ticket");
    mocks.fetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: "0000", data: user })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: "0000", data: {
        id: 700, configKey: "old-user-device", serverHost: "tunnel.example.com", serverPort: 443,
        name: "我的电脑",
      } })));
    const { flow, start } = fixture();
    expect((await flow.start()).success).toBe(true);
    expect(JSON.parse(mocks.fetch.mock.calls[1][1].body).username).toBe(loginName);
    expect(mocks.settings.get("auth.account_id")).toBe("uid:old-user");
    expect(mocks.settings.get("auth.user_info")).toMatchObject({ id: 700, displayName });
    expect(start).toHaveBeenCalledOnce();
  });
  it("成功码但没有账号身份的数据不触发注册", async () => {
    mocks.settings.set("step1_config", { serverHost: origin });
    mocks.settings.set(`nuwax.ticket.${origin}`, "valid-ticket");
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ code: "0000", data: { nickName: "同名" } })));
    const { flow, start } = fixture();
    expect((await flow.start()).success).toBe(false);
    expect(mocks.fetch).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
  });
  it("does not authenticate a rejected mirror even if its old DB key remains", async () => {
    mocks.settings.set("step1_config", { serverHost: origin });
    mocks.settings.set(`nuwax.ticket.${origin}`, "old-ticket");
    mocks.ticketUsable = false;
    const { flow } = fixture();
    expect((await flow.start()).success).toBe(false);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it("stops before registration if the mirror becomes unusable during session validation", async () => {
    mocks.settings.set("step1_config", { serverHost: origin });
    mocks.settings.set(`nuwax.ticket.${origin}`, "old-ticket");
    mocks.fetch.mockImplementationOnce(async () => {
      mocks.ticketUsable = false;
      return new Response(JSON.stringify({ code: "0000", data: { userName: "alice" } }));
    });
    const { flow, start } = fixture();
    expect((await flow.start()).success).toBe(false);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
  });
  it("readTicketCookieValue 跳过过期与不兼容的候选 cookie", () => {
    mocks.settings.set("nuwax.ticket.https://a.example.com", "t-1");
    mocks.settings.set("nuwax.ticket.http://127.0.0.1:46800", "fallback");
    expect(readTicketCookieValue(["https://a.example.com"])).toBe("t-1");
    mocks.settings.set("nuwax.ticketMeta.https://a.example.com", { expirationDate: 1 });
    expect(
      readTicketCookieValue(["https://a.example.com", "http://127.0.0.1:46800"]),
    ).toBe("fallback");
    expect(readTicketCookieValue(["https://missing.example.com"])).toBeNull();
    mocks.settings.set("nuwax.ticketSecureHttp.https://a.example.com", true);
    expect(readTicketCookieValue(["https://a.example.com"])).toBeNull();
  });
  it("late HTTP result after logout never commits or starts", async () => {
    mocks.settings.set("step1_config", { serverHost: origin });
    mocks.settings.set(`nuwax.ticket.${origin}`, "ticket-1");
    let resolve!: (r: Response) => void;
    mocks.fetch.mockReturnValue(new Promise((r) => (resolve = r)));
    const { flow, start } = fixture();
    const pending = flow.start();
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
    const stopped = flow.stop();
    resolve(new Response(JSON.stringify({ code: "0000", data: { userName: "alice" } })));
    await pending;
    await stopped;
    expect(mocks.settings.get("auth.config_key")).toBeNull();
    expect(start).not.toHaveBeenCalled();
  });
  it("does not start on incomplete or rejected registration", async () => {
    mocks.settings.set("step1_config", { serverHost: origin });
    mocks.settings.set(`nuwax.ticket.${origin}`, "ticket-1");
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ code: "0000", data: { userName: "alice" } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: "4000", message: "Password required" })));
    const { flow, start } = fixture();
    expect((await flow.start()).success).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });
});

describe("dev 首启种值（NUWAX_SERVER_HOST 旋钮）", () => {
  it("dev 全新库 + env → 种 serverHost + 默认 direct", () => {
    mocks.isPackaged = false;
    process.env.NUWAX_SERVER_HOST = "https://testagent.xspaceagi.com";
    try {
      fixture();
      expect(mocks.settings.get("step1_config")).toMatchObject({
        serverHost: "https://testagent.xspaceagi.com",
        nuwaxLoadMode: "direct",
      });
    } finally {
      delete process.env.NUWAX_SERVER_HOST;
    }
  });
  it("dev 全新库无 env → 不种值（业务域候选由 nuwaxTokenScopes 缺省兜底对齐）", () => {
    mocks.isPackaged = false;
    fixture();
    expect(mocks.settings.has("step1_config")).toBe(false);
  });
});

describe("本地加速默认关闭（2026-10-08）", () => {
  it("存量库 direct 无旧迁移旗标也不自动开启 gateway", () => {
    mocks.settings.set("step1_config", {
      serverHost: origin,
      nuwaxLoadMode: "direct",
    });
    fixture();
    expect(mocks.settings.get("step1_config")).toMatchObject({
      nuwaxLoadMode: "direct",
    });
    expect(mocks.settings.has("nuwax.loadModeDefaultMigrated")).toBe(false);
  });
  it("旗标已存在 → 保留用户显式 direct 不再覆盖", () => {
    mocks.settings.set("step1_config", {
      serverHost: origin,
      nuwaxLoadMode: "direct",
    });
    mocks.settings.set("nuwax.loadModeDefaultMigrated", true);
    fixture();
    expect(mocks.settings.get("step1_config")).toMatchObject({
      nuwaxLoadMode: "direct",
    });
  });
  it("缺少模式补 direct，保留既有域名与工作区配置", () => {
    mocks.settings.set("step1_config", {
      serverHost: origin,
      workspaceDir: "/Users/x/Nuwax",
      agentPort: 61016,
    });
    fixture();
    expect(mocks.settings.get("step1_config")).toEqual({
      serverHost: origin,
      workspaceDir: "/Users/x/Nuwax",
      agentPort: 61016,
      nuwaxLoadMode: "direct",
    });
  });
  it("保留用户显式开启的 gateway", () => {
    mocks.settings.set("step1_config", {
      serverHost: origin,
      nuwaxLoadMode: "gateway",
    });
    fixture();
    expect(mocks.settings.get("step1_config")).toMatchObject({
      serverHost: origin,
      nuwaxLoadMode: "gateway",
    });
  });
});

describe("serverHost backfill（真实时序：ensureDefaultWorkspaceDir 先写 step1_config，首启种子恒不命中）", () => {
  it("稳定版：step1_config 已存在（仅 workspaceDir）缺 serverHost → 补正式域并保留既有字段", () => {
    mocks.settings.set("step1_config", { workspaceDir: "/Users/x/Nuwax" });
    fixture();
    expect(mocks.settings.get("step1_config")).toMatchObject({
      workspaceDir: "/Users/x/Nuwax",
      serverHost: "https://agent.nuwax.com",
      nuwaxLoadMode: "direct",
    });
  });
  it("Beta 新安装与缺失域名补值均使用正式域", () => {
    process.env.NUWAX_RELEASE_CHANNEL = "beta";
    fixture();
    expect(mocks.settings.get("step1_config")).toMatchObject({
      serverHost: "https://agent.nuwax.com",
    });
    mocks.settings.set("step1_config", { workspaceDir: "/Users/x/Nuwax" });
    fixture();
    expect(mocks.settings.get("step1_config")).toMatchObject({
      serverHost: "https://agent.nuwax.com",
      workspaceDir: "/Users/x/Nuwax",
    });
  });
  it("显式配置过的域名（configureServerHost 落值）不被 backfill 覆盖", () => {
    mocks.settings.set("step1_config", {
      workspaceDir: "/Users/x/Nuwax",
      serverHost: "https://enterprise.example.com",
    });
    fixture();
    expect(mocks.settings.get("step1_config")).toMatchObject({
      serverHost: "https://enterprise.example.com",
      workspaceDir: "/Users/x/Nuwax",
    });
  });
  it("dev：缺 serverHost 且有 NUWAX_SERVER_HOST → backfill env 域", () => {
    mocks.isPackaged = false;
    process.env.NUWAX_SERVER_HOST = "https://testagent.xspaceagi.com";
    try {
      mocks.settings.set("step1_config", { workspaceDir: "/Users/x/Nuwax" });
      fixture();
      expect(mocks.settings.get("step1_config")).toMatchObject({
        serverHost: "https://testagent.xspaceagi.com",
        workspaceDir: "/Users/x/Nuwax",
      });
    } finally {
      delete process.env.NUWAX_SERVER_HOST;
    }
  });
  it("dev：缺 serverHost 且无 env → 不种值（缺省兜底语义不变）", () => {
    mocks.isPackaged = false;
    mocks.settings.set("step1_config", { workspaceDir: "/Users/x/Nuwax" });
    fixture();
    // serverHost 不被凭空种值（loadMode 迁移与本题无关）
    expect(
      (mocks.settings.get("step1_config") as Record<string, unknown>)
        .serverHost,
    ).toBeUndefined();
  });
});

describe("clearRegistration 注册凭据语义（2026-09-14 收口）", () => {
  beforeEach(() => {
  mocks.development = false;
    mocks.settings.clear();
    mocks.settings.set("auth.saved_key", "sk-1");
    mocks.settings.set("auth.config_key", "sk-1");
    mocks.settings.set("auth.username", "18000000000");
    mocks.settings.set("auth.account_id", "uid:original-user");
    mocks.settings.set("lanproxy_config", {
      serverIp: "old",
      serverPort: 123,
      enabled: true,
    });
  });

  it("默认全清（换账号/换域场景）：savedKey/username/configKey/lanproxy 指针全清", () => {
    clearRegistration();
    expect(mocks.settings.get("auth.saved_key")).toBeNull();
    expect(mocks.settings.get("auth.config_key")).toBeNull();
    expect(mocks.settings.get("auth.username")).toBeNull();
    expect(mocks.settings.get("auth.account_id")).toBeNull();
    expect(mocks.settings.get("lanproxy_config")).toEqual({ enabled: true });
  });

  it("preserveSavedKey=true（token 过期重登/登出/设备盐变更）：savedKey+username 成对保留，其余照清", () => {
    clearRegistration({ preserveSavedKey: true });
    expect(mocks.settings.get("auth.saved_key")).toBe("sk-1");
    expect(mocks.settings.get("auth.username")).toBe("18000000000");
    expect(mocks.settings.get("auth.account_id")).toBe("uid:original-user");
    expect(mocks.settings.get("auth.config_key")).toBeNull();
    expect(mocks.settings.get("lanproxy_config")).toEqual({ enabled: true });
  });

  it("preserveSavedKey 且无历史凭据（真首登）→ 不凭空造值", () => {
    mocks.settings.delete("auth.saved_key");
    mocks.settings.delete("auth.username");
    clearRegistration({ preserveSavedKey: true });
    // mock 的 writeSetting(null) = set null（真实库为删除），此处语义 = 无值
    expect(mocks.settings.get("auth.saved_key")).toBeNull();
    expect(mocks.settings.get("auth.username")).toBeNull();
  });
});

describe("stopExtras — 退出期附加清理接线", () => {
  it("flow.stopExtras() 等待桌面特性收尾（daemon 等不随引擎树回收，须经此钩子）", async () => {
    const { flow } = fixture();
    await flow.stopExtras();
    const { settleDesktopFeaturesForQuit } = await import("../features");
    expect(settleDesktopFeaturesForQuit).toHaveBeenCalled();
  });
});


describe("NW-173 feature cleanup isolation", () => {
  it("keeps service stop successful on cleanup rejection without a delayed retry against a new session", async () => {
    const { runFeatureServicesStopping } = await import("../features");
    const cleanup = vi.mocked(runFeatureServicesStopping);
    cleanup.mockClear();
    cleanup.mockRejectedValueOnce(new Error("helperStillRunning"));
    const { flow, stop } = fixture();
    vi.useFakeTimers();
    try {
      expect(await flow.stop()).toEqual({ success: true });
      expect(stop).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(cleanup).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  it("bounds a stalled feature cleanup so service restart remains available", async () => {
    const { runFeatureServicesStopping } = await import("../features");
    const cleanup = vi.mocked(runFeatureServicesStopping);
    let finish!: (result: { success: boolean }) => void;
    cleanup.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const { flow, stop } = fixture();
    vi.useFakeTimers();
    try {
      let result: unknown;
      const pending = flow.stop().then(value => { result = value; });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(result).toEqual({ success: true });
      expect(stop).toHaveBeenCalledTimes(1);
      finish({ success: true });
      await pending;
    } finally { finish?.({ success: true }); vi.useRealTimers(); }
  });
});

describe("registration cookie consistency", () => {
  it.each(["identity", "registration"])("rejects a late %s JSON body after the session epoch changes even when its cookie text stays equal", async (stage) => {
    mocks.settings.set("step1_config", { serverHost: origin });
    mocks.settings.set(`nuwax.ticket.${origin}`, "same-cookie");
    let finish!: (value: unknown) => void;
    const slowBody = new Promise(resolve => { finish = resolve; });
    const identity = { code: "0000", data: { uid: "old-account", userName: "alice" } };
    const registration = { code: "0000", data: { configKey: "old-device-key", serverHost: "tunnel.example.com", serverPort: 443 } };
    const slowResponse = { ok: true, status: 200, headers: new Headers(), json: vi.fn(() => slowBody) };
    mocks.fetch.mockResolvedValueOnce(stage === "identity" ? slowResponse : new Response(JSON.stringify(identity)))
      .mockResolvedValueOnce(stage === "identity" ? new Response(JSON.stringify(registration)) : slowResponse);
    const { flow, start } = fixture();
    const pending = flow.start();
    await vi.waitFor(() => expect(slowResponse.json).toHaveBeenCalled());
    mocks.epoch++;
    finish(stage === "identity" ? identity : registration);
    expect(await pending).toMatchObject({ success: false });
    expect(mocks.settings.get("auth.account_id")).toBeFalsy();
    expect(mocks.settings.get("auth.config_key")).toBeFalsy();
    expect(start).not.toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenCalledTimes(stage === "identity" ? 1 : 2);
  });

  it("rejects a late response when the cookie rotates before user verification completes", async () => {
    mocks.settings.set("step1_config", { serverHost: origin });
    mocks.settings.set(`nuwax.ticket.${origin}`, "old-ticket");
    let resolve!: (value: Response) => void;
    mocks.fetch.mockReturnValueOnce(new Promise((r) => { resolve = r; }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: "0000", data: {
        configKey: "wrong-session", serverHost: "tunnel.example.com", serverPort: 443,
      } })));
    const { flow, start } = fixture();
    const pending = flow.start();
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalled());
    mocks.settings.set(`nuwax.ticket.${origin}`, "new-ticket");
    resolve(new Response(JSON.stringify({ code: "0000", data: { userName: "alice" } })));
    expect((await pending).success).toBe(false);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
  });
});


describe("NW-151 401 双样本确认 — 网关抖动单次 401 不再直接判登出", () => {
  function fixtureWithExpired() {
    const start = vi.fn(async () => ({ success: true }));
    const stop = vi.fn(async () => ({ success: true }));
    const expired = vi.fn();
    return { flow: initializeCommercialAuth(start, stop, vi.fn(), expired), start, stop, expired };
  }
  const loginOk = () => new Response(JSON.stringify({ code: "0000", data: { userName: "alice" } }));
  const regOk = () => new Response(JSON.stringify({ code: "0000", data: {
    configKey: "new", serverHost: "tunnel.example.com", serverPort: 443,
  } }));
  const resp401 = () => new Response("unauthorized", { status: 401 });

  it("session-check 首 401、1.5s 复核 200：注册继续且不触发登出", async () => {
    vi.useFakeTimers();
    try {
      mocks.settings.set("step1_config", { serverHost: origin });
      mocks.settings.set(`nuwax.ticket.${origin}`, "ticket-1");
      mocks.fetch
        .mockResolvedValueOnce(resp401())
        .mockResolvedValueOnce(loginOk())
        .mockResolvedValueOnce(regOk());
      const { flow, expired } = fixtureWithExpired();
      const pending = flow.start();
      await vi.advanceTimersByTimeAsync(1_500);
      expect((await pending).success).toBe(true);
      expect(expired).not.toHaveBeenCalled();
      expect(mocks.fetch).toHaveBeenCalledTimes(3);
      expect(mocks.fetch.mock.calls[0][0]).toContain("getLoginInfo");
      expect(mocks.fetch.mock.calls[1][0]).toContain("getLoginInfo");
      expect(mocks.fetch.mock.calls[2][0]).toContain("reg/v2");
    } finally {
      vi.useRealTimers();
    }
  });

  it("session-check 双 401：复核仍 401 才触发登出", async () => {
    vi.useFakeTimers();
    try {
      mocks.settings.set("step1_config", { serverHost: origin });
      mocks.settings.set(`nuwax.ticket.${origin}`, "ticket-1");
      mocks.fetch.mockResolvedValueOnce(resp401()).mockResolvedValueOnce(resp401());
      const { flow, expired } = fixtureWithExpired();
      const pending = flow.start().catch(() => null);
      await vi.advanceTimersByTimeAsync(1_500);
      await pending;
      expect(expired).toHaveBeenCalledTimes(1);
      expect(mocks.fetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reg v2 首 401、复核 200：注册继续且不触发登出", async () => {
    vi.useFakeTimers();
    try {
      mocks.settings.set("step1_config", { serverHost: origin });
      mocks.settings.set(`nuwax.ticket.${origin}`, "ticket-1");
      mocks.fetch
        .mockResolvedValueOnce(loginOk())
        .mockResolvedValueOnce(resp401())
        .mockResolvedValueOnce(regOk());
      const { flow, expired } = fixtureWithExpired();
      const pending = flow.start();
      await vi.advanceTimersByTimeAsync(1_500);
      expect((await pending).success).toBe(true);
      expect(expired).not.toHaveBeenCalled();
      expect(mocks.fetch).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("业务码 4010 保持立即登出：无 1.5s 复核、无第二次 reg 请求", async () => {
    mocks.settings.set("step1_config", { serverHost: origin });
    mocks.settings.set(`nuwax.ticket.${origin}`, "ticket-1");
    mocks.fetch
      .mockResolvedValueOnce(loginOk())
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: "4010", message: "kicked" })));
    const { flow, expired } = fixtureWithExpired();
    await flow.start().catch(() => null);
    expect(expired).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it("复核窗口内票证轮换：按 Session changed 中止，不吞轮换守卫", async () => {
    vi.useFakeTimers();
    try {
      mocks.settings.set("step1_config", { serverHost: origin });
      mocks.settings.set(`nuwax.ticket.${origin}`, "old-ticket");
      mocks.fetch.mockResolvedValueOnce(resp401()).mockResolvedValueOnce(loginOk());
      const { flow, expired, start } = fixtureWithExpired();
      const pending = flow.start();
      await vi.advanceTimersByTimeAsync(1_499);
      mocks.settings.set(`nuwax.ticket.${origin}`, "new-ticket");
      await vi.advanceTimersByTimeAsync(1);
      expect((await pending).success).toBe(false);
      expect(expired).not.toHaveBeenCalled();
      expect(mocks.fetch).toHaveBeenCalledTimes(1);
      expect(start).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
