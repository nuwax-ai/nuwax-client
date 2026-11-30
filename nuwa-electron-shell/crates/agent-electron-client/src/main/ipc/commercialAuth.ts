import { app, net } from "electron";
import log from "electron-log";
import { readSetting, writeSetting, getDb } from "../db";
import {
  LOCAL_HOST_URL,
  DEFAULT_GUI_MCP_PORT,
  DEFAULT_SERVER_HOST,
  IS_DEV_PROFILE,
} from "@shared/constants";
import type { SandboxValue } from "@shared/types/registration";
import { getConfiguredPorts } from "../services/startupPorts";
import { initializeCommercialLocalPorts } from "../services/commercialLocalPorts";
import { currentBusinessOrigin } from "../services/commercialSessionScope";
import { currentTicket } from "../services/commercialTicketSession";
import { nativeTicketHeaders } from "../services/nativeTicketCapability";
export { currentBusinessOrigin, readTicketCookieValue } from "../services/commercialSessionScope";
import { getDeviceId } from "../services/system/deviceId";
import { getComputerName } from "../services/system/computerName";
export { getComputerName } from "../services/system/computerName";
import { emitFeatureSessionInvalidated, runFeatureServicesStopping, settleDesktopFeaturesForQuit } from "../features";
import {
  AuthLifecycle,
  setCommercialLifecycle,
  type ServiceResult,
} from "../services/auth/lifecycle";

const FEATURE_STOP_TIMEOUT_MS = 1500;

/** Existing registration keeps its old label; migrate only this dev device's default name once. */
async function syncDevelopmentComputerName(origin: string, ticket: string, id: unknown, signal: AbortSignal): Promise<void> {
  if (!IS_DEV_PROFILE || typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return;
  const key = `nuwax.devComputerNameSynced.${origin}/${id}`;
  if (readSetting(key) === true) return;
  const current = () => !signal.aborted && origin === currentBusinessOrigin() && ticket === currentTicket();
  const request = async (endpoint: string, body?: object) => {
    if (!current()) throw new Error("Session changed during computer name sync");
    const response = await net.fetch(origin + endpoint, {
      method: body ? "POST" : "GET", redirect: "error", credentials: "omit",
      headers: { "Content-Type": "application/json", "x-client-type": "nuwax", ...nativeTicketHeaders(ticket) },
      signal: AbortSignal.any([signal, timeout]),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok || !current()) throw new Error("Computer name sync unavailable");
    const result = await response.json();
    if (result.code !== "0000" || !current()) throw new Error("Computer name sync unavailable");
    return result.data;
  };
  const timeout = AbortSignal.timeout(3_000);
  try {
    const computers = await request("/api/sandbox/config/list");
    const computer = Array.isArray(computers) ? computers.find(item => item?.id === id) : undefined;
    if (!computer || typeof computer.name !== "string") return;
    if (computer.name === getComputerName(false)) {
      await request("/api/sandbox/config/update", {
        id, name: getComputerName(),
        ...(typeof computer.description === "string" ? { description: computer.description } : {}),
        ...(typeof computer.maxAgentCount === "number" ? { maxAgentCount: computer.maxAgentCount } : {}),
      });
    }
    // Keep a user-chosen name; domain/device scoping also preserves it across environment changes.
    if (current()) writeSetting(key, true);
  } catch {
    // Optional display metadata cannot fail login; retry at the next registration.
    log.warn("[CommercialAuth] Development computer name sync deferred");
  }
}

/** Revocation is synchronous; a stalled optional feature must not hold the service queue. */
async function stopFeaturesForServiceChange(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = runFeatureServicesStopping().then((result) => {
    if (!result.success) log.warn("[CommercialAuth] Desktop feature cleanup degraded");
  }).catch((error) => log.warn("[CommercialAuth] Desktop feature cleanup failed", error));
  try {
    await Promise.race([cleanup, new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        log.warn("[CommercialAuth] Desktop feature cleanup timed out; services may continue");
        resolve();
      }, FEATURE_STOP_TIMEOUT_MS);
    })]);
  } finally { if (timer) clearTimeout(timer); }
  // Never schedule a fresh stop after restart: it could revoke a new task/session.
}

/** 账号身份与展示名称分离：老账号可以没有用户名，昵称不用于判定换账号。 */
export function resolveCommercialAccount(data: unknown): {
  accountId: string;
  loginName: string;
  displayName: string;
  userId?: string | number;
} | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const user = data as Record<string, unknown>;
  const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const userName = text(user.userName);
  const uid = text(user.uid);
  const userId = typeof user.id === "string" && /^\d+$/.test(user.id) && /[1-9]/.test(user.id)
    ? user.id
    : typeof user.id === "number" && Number.isSafeInteger(user.id) && user.id > 0 ? user.id : undefined;
  // 兼容旧接口只返回 userName 的响应；昵称和“未知”永不充当账号标识。
  const accountId = uid ? `uid:${uid}` : userId !== undefined ? `id:${userId}` : userName ? `username:${userName}` : "";
  if (!accountId) return null;
  return {
    accountId,
    loginName: userName || text(user.phone) || text(user.email),
    displayName: userName || text(user.nickName) || "未知",
    userId,
  };
}

/** Diagnostic only: never include ticket, savedKey, username, or response bodies. */
export type RegistrationTrace = {
  attempt?: number;
  stage: "sync-session-start" | "sync-session-no-cookie" | "sync-session-validation-failed" |
    "sync-session-validation-error" | "sync-session-valid" |
    "session-check-start" | "session-check-response" | "session-check-result" | "session-check-ok" |
    "reg-request" | "reg-response" | "reg-network-error" | "reg-result" | "reg-committed";
  origin: string;
  phase?: string;
  status?: number;
  code?: string;
  elapsedMs?: number;
};
export function registrationTraceCode(value: unknown): string {
  const code = String(value);
  return /^[A-Za-z0-9_-]{1,16}$/.test(code) ? code : "other";
}
/**
 * nuwax web 登录会话 ticket cookie（服务端 Set-Cookie，内存态 session cookie）。
 *
 * 后端 reg 把「动态认证码或密码」当鉴权主体（Bearer 不算数）——全新设备无
 * savedKey 时 4000「动态认证码或密码不能为空」（2026-09-14 新装实测）。解法
 * （产品拍板）：登录会话的 ticket cookie 同步进壳、reg 请求附 Cookie——后端
 * 认会话即可放行首次设备注册。
 *
 * 主进程按当前业务 origin 保存 cookie 镜像，直连与回环模式共用该事实源；
 * 回环 cookie 由网关响应和镜像模块同步，注册请求从业务域镜像取值。
 */
/**
 * 清注册派生凭据（configKey/savedKey/lanproxy 指针）。
 *
 * preserveSavedKey（默认 false=全清）：后端 reg 仍要求 savedKey（Bearer 非鉴权
 * 主体，缺省即「动态认证码或密码不能为空」），而 savedKey 只能由 reg 成功发放
 * ——非换账号场景清掉它 = 此后永远无法重新注册（2026-09-14 实证）。因此
 * 「token 过期重登 / 显式登出 / 设备盐变更」一律保留；仅账号体系变化（换账号
 * 登录、换域）由调用方判账号切换后全清，防跨账号串用。savedKey+username 是
 * 「设备×账号」维度的注册凭据族，成对保留/清除。
 */
export function clearRegistration(
  opts?: { preserveSavedKey?: boolean },
): void {
  const legacySavedKey = readSetting("auth.saved_key");
  const legacyUsername = readSetting("auth.username");
  const legacyAccountId = readSetting("auth.account_id");
  for (const key of [
    "auth.config_key",
    "auth.saved_key",
    "auth.username",
    "auth.account_id",
    "auth.token",
    "auth.online_status",
    "lanproxy.server_host",
    "lanproxy.server_port",
  ])
    writeSetting(key, null);
  getDb()
    ?.prepare(
      "DELETE FROM settings WHERE key LIKE 'auth.saved_keys.%' OR key LIKE 'auth.tokens.%'",
    )
    .run();
  const lp = (readSetting("lanproxy_config") || {}) as Record<string, unknown>;
  const preferences = { ...lp };
  delete preferences.serverIp;
  delete preferences.serverPort;
  delete preferences.clientKey;
  writeSetting("lanproxy_config", preferences);
  if (opts?.preserveSavedKey) {
    if (legacySavedKey != null) writeSetting("auth.saved_key", legacySavedKey);
    if (legacyUsername != null) writeSetting("auth.username", legacyUsername);
    if (legacyAccountId != null) writeSetting("auth.account_id", legacyAccountId);
  }
}
export function initializeCommercialAuth(
  start: (signal: AbortSignal) => Promise<ServiceResult>,
  stop: () => Promise<ServiceResult>,
  changed: (phase: string, error?: string) => void,
  expired?: () => void,
  trace?: (event: RegistrationTrace) => void,
  reconnect?: (signal: AbortSignal) => Promise<void>,
) {
  const localPorts = initializeCommercialLocalPorts();
  // Cookie auth is intentionally incompatible with legacy token-only sessions.
  // Delete both the token and the old token-paired ticket mirror once, then
  // require a fresh backend Set-Cookie login. Registration keys are preserved.
  if (!readSetting("nuwax.cookieAuthMigrated")) {
    getDb()?.prepare("DELETE FROM settings WHERE key LIKE 'nuwax.accessToken.%' OR key LIKE 'nuwax.ticket.%' OR key LIKE 'nuwax.ticketMeta.%'").run();
    writeSetting("nuwax.cookieAuthMustRelogin", true);
    writeSetting("nuwax.cookieAuthMigrated", true);
  }
  // 本地加速默认关闭，直连业务域；用户在设置页显式开启 gateway 的偏好保留。
  // 安装包始终使用正式业务域。beta/stable 仅控制更新订阅；用户显式配置的
  // 企业域或测试域继续保留，不因客户端版本升级而被覆盖。
  // NUWAX_SERVER_HOST 仅用于 dev；两种形态都默认 direct。
  const devSeedHost = process.env.NUWAX_SERVER_HOST?.trim();
  const packagedSeedHost = DEFAULT_SERVER_HOST;
  const seeded = readSetting("step1_config") as {
    serverHost?: string;
  } | null;
  if (!seeded) {
    if (app?.isPackaged) {
      writeSetting("step1_config", {
        serverHost: packagedSeedHost,
        nuwaxLoadMode: "direct",
      });
    } else if (devSeedHost) {
      writeSetting("step1_config", {
        serverHost: devSeedHost,
        nuwaxLoadMode: "direct",
      });
    }
  } else if (!seeded.serverHost) {
    // serverHost backfill：真实时序里 ensureDefaultWorkspaceDir（migrate）
    // 先写 step1_config（workspaceDir），上面的「首启种子」恒不命中——全新
    // 凡配置行存在但域名从未显式落值，补正式默认域；显式设置的
    // 企业域不受影响。已有测试域作为显式值也不会被升级覆盖。
    const backfillHost = app?.isPackaged ? packagedSeedHost : devSeedHost;
    if (backfillHost) {
      writeSetting("step1_config", { ...seeded, serverHost: backfillHost });
      log.info(
        "[CommercialAuth] step1_config 存在但缺 serverHost，backfill 默认域",
        { serverHost: backfillHost },
      );
    }
  }
  // 首次安装 beta 包默认订阅 beta 更新；更新通道与业务域互不影响。
  // 存量用户在「关于」页显式选择的 stable/beta 值始终保留。
  if (app?.isPackaged && process.env.NUWAX_RELEASE_CHANNEL === "beta" &&
      readSetting("update_channel") == null) {
    writeSetting("update_channel", "beta");
  }
  // 旧库缺少模式时补默认 direct；不再把已有 direct 强制迁移为 gateway。
  // 旧版本的 loadModeDefaultMigrated 旗标不再影响默认值或用户显式选择。
  const existingStep1 = readSetting("step1_config") as {
    nuwaxLoadMode?: "direct" | "gateway";
  } | null;
  if (
    existingStep1 &&
    existingStep1.nuwaxLoadMode == null
  ) {
    writeSetting("step1_config", {
      ...existingStep1,
      nuwaxLoadMode: "direct",
    });
    log.info(
      "[CommercialAuth] 本地加速默认关闭：缺失 nuwaxLoadMode 补为 direct",
    );
  }
  const deviceId = getDeviceId();
  if (readSetting("nuwax.registrationDeviceId") !== deviceId) {
    // 设备身份算法升级（安装 ID → 硬件 ID）/盐变更/换设备时清注册派生凭据，
    // 但保留 savedKey：现行后端注册必须携带 savedKey（首登 Bearer-only 返回
    // 4000），且实测接受「旧 savedKey + 新 deviceId」重注册——若一并清掉，
    // 1.0.3 存量用户升级后将永远无法重新注册（savedKey 无处再获取）。
    clearRegistration({ preserveSavedKey: true });
    writeSetting("nuwax.registrationDeviceId", deviceId);
  }
  let registrationAttempt = 0;
  const flow = new AuthLifecycle({
    authenticated: () => !!currentTicket(),
    register: async (signal: AbortSignal) => {
      const origin = currentBusinessOrigin();
      const attempt = ++registrationAttempt;
      const report = (
        stage: RegistrationTrace["stage"],
        details: Partial<Pick<RegistrationTrace, "status" | "code" | "elapsedMs">> = {},
      ) => trace?.({ attempt, stage, origin, ...details });
      let ticket = currentTicket();
      if (!ticket) throw new Error("Login required");
      const ticketSession = await import("../services/commercialTicketSession");
      const requestEpoch = ticketSession.ticketEpoch();
      await localPorts?.prepare(["agent", "fileServer", "ttyd"], signal);
      signal.throwIfAborted();
      const ports = getConfiguredPorts();
      const portsGeneration = localPorts?.generation;
      const sessionStartedAt = Date.now();
      report("session-check-start");
      const sessionCheckFetch = () => net.fetch(`${origin}/api/user/getLoginInfo`, {
        method: "GET", redirect: "error", credentials: "omit",
        headers: { ...nativeTicketHeaders(ticket!), "x-client-type": "nuwax" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      });
      let sessionResponse = await sessionCheckFetch();
      report("session-check-response", { status: sessionResponse.status, elapsedMs: Date.now() - sessionStartedAt });
      if (origin !== currentBusinessOrigin() || ticket !== currentTicket() || requestEpoch !== ticketSession.ticketEpoch())
        throw new Error("Session changed during registration");
      await ticketSession.mirrorNativeResponseTicket(sessionResponse, origin, requestEpoch);
      // NW-151：401 双样本确认——网关抖动可能单次误报 401（观测到的偶发误登出）；
      // 等 1.5s 复核一次，复 401 才判登出。业务码 4010/4011 是服务端明确判定，
      // 不走此路径（见 payload 判定处，保持立即）。
      if (sessionResponse.status === 401) {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        if (origin !== currentBusinessOrigin() || ticket !== currentTicket() || requestEpoch !== ticketSession.ticketEpoch())
          throw new Error("Session changed during registration");
        sessionResponse = await sessionCheckFetch();
        report("session-check-response", { status: sessionResponse.status, elapsedMs: Date.now() - sessionStartedAt });
        if (origin !== currentBusinessOrigin() || ticket !== currentTicket() || requestEpoch !== ticketSession.ticketEpoch())
          throw new Error("Session changed during registration");
        await ticketSession.mirrorNativeResponseTicket(sessionResponse, origin, requestEpoch);
        if (sessionResponse.status === 401) expired?.();
      }
      ticket = currentTicket();
      if (!ticket) throw new Error("Session expired during registration");
      if (!sessionResponse.ok) throw new Error(`Session HTTP ${sessionResponse.status}`);
      const sessionPayload = await sessionResponse.json();
      report("session-check-result", { status: sessionResponse.status, code: registrationTraceCode(sessionPayload?.code) });
      const account = resolveCommercialAccount(sessionPayload?.data);
      if (sessionPayload?.code !== "0000" || !account)
        throw new Error("Cookie session is not authenticated");
      if (origin !== currentBusinessOrigin() || ticket !== currentTicket() || requestEpoch !== ticketSession.ticketEpoch())
        throw new Error("Session changed during registration");
      report("session-check-ok");
      const savedKey = readSetting("auth.saved_key");
      const regStartedAt = Date.now();
      report("reg-request");
      const regFetch = () => net.fetch(`${origin}/api/sandbox/config/reg/v2`, {
        method: "POST",
        redirect: "error",
        // net.fetch otherwise adds defaultSession's jar cookie even when our
        // paired mirror was rejected. Only the explicit, token-matched ticket
        // below may authenticate registration (Electron retains it with omit).
        credentials: "omit",
        headers: {
          "Content-Type": "application/json",
          "x-client-type": "nuwax",
          ...nativeTicketHeaders(ticket!),
        },
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        body: JSON.stringify({
          // Cookie 决定认证主体；兼容字段只带真实登录名，不使用昵称或展示兜底。
          username: account.loginName,
          password: "",
          ...(savedKey ? { savedKey } : {}),
          deviceId,
          computerName: getComputerName(),
          sandboxConfigValue: {
            hostWithScheme: LOCAL_HOST_URL,
            version: app.getVersion().replace(/^v/i, ""),
            agentPort: ports.agent,
            vncPort: 0,
            fileServerPort: ports.fileServer,
            guiMcpPort: DEFAULT_GUI_MCP_PORT,
            adminServerPort: ports.agent,
            ttydPort: ports.ttyd,
            apiKey: "",
            maxUsers: 1,
          } satisfies SandboxValue,
        }),
      }).catch((error) => {
        report("reg-network-error", { elapsedMs: Date.now() - regStartedAt });
        throw error;
      });
      let response = await regFetch();
      report("reg-response", { status: response.status, elapsedMs: Date.now() - regStartedAt });
      if (origin !== currentBusinessOrigin() || ticket !== currentTicket() || requestEpoch !== ticketSession.ticketEpoch())
        throw new Error("Session changed during registration");
      await ticketSession.mirrorNativeResponseTicket(response, origin, requestEpoch);
      // NW-151：reg 401 同款双样本确认——401 属鉴权层判定，服务端未执行写
      // 操作，重发同一请求体无业务副作用；复 401 才判登出。
      if (response.status === 401) {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        if (origin !== currentBusinessOrigin() || ticket !== currentTicket() || requestEpoch !== ticketSession.ticketEpoch())
          throw new Error("Session changed during registration");
        response = await regFetch();
        report("reg-response", { status: response.status, elapsedMs: Date.now() - regStartedAt });
        if (origin !== currentBusinessOrigin() || ticket !== currentTicket() || requestEpoch !== ticketSession.ticketEpoch())
          throw new Error("Session changed during registration");
        await ticketSession.mirrorNativeResponseTicket(response, origin, requestEpoch);
        if (response.status === 401) expired?.();
      }
      ticket = currentTicket();
      if (!ticket) throw new Error("Session expired during registration");
      signal.throwIfAborted();
      if (origin !== currentBusinessOrigin() || ticket !== currentTicket() || requestEpoch !== ticketSession.ticketEpoch())
        throw new Error("Session changed during registration");
      if (!response.ok) throw new Error(`Registration HTTP ${response.status}`);
      const payload = await response.json();
      report("reg-result", {
        status: response.status,
        code: registrationTraceCode(payload?.code),
        elapsedMs: Date.now() - regStartedAt,
      });
      signal.throwIfAborted();
      if (origin !== currentBusinessOrigin() || ticket !== currentTicket() || requestEpoch !== ticketSession.ticketEpoch())
        throw new Error("Session changed during registration");
      if (["4010", "4011"].includes(payload.code)) expired?.();
      if (payload.code !== "0000")
        throw new Error(payload.message || `Registration ${payload.code}`);
      const value = payload.data;
      if (
        !value?.configKey ||
        !value?.serverHost ||
        !Number.isInteger(value?.serverPort) ||
        value.serverPort <= 0 ||
        value.serverPort > 65535
      )
        throw new Error("Incomplete registration response");
      await syncDevelopmentComputerName(origin, ticket, value.id, signal);
      signal.throwIfAborted();
      if (origin !== currentBusinessOrigin() || ticket !== currentTicket() || requestEpoch !== ticketSession.ticketEpoch())
        throw new Error("Session changed during registration");
      return { ...value, origin, account, portsGeneration };
    },
    registrationCurrent: (value) => !localPorts || value.portsGeneration === localPorts.generation,
    servicesReady: () => !localPorts || ["agent", "fileServer", "ttyd"].every((service) =>
      localPorts.get(service as "agent" | "fileServer" | "ttyd")?.status === "ready"),
    reconnect,
    failed: localPorts ? async () => {
      localPorts.invalidateBusiness();
      const [stopped] = await Promise.allSettled([stop(), stopFeaturesForServiceChange()]);
      if (stopped.status === "rejected") throw stopped.reason;
      if (!stopped.value.success) throw new Error(stopped.value.error || "Service cleanup failed");
    } : undefined,
    commit: (value) => {
      writeSetting("auth.config_key", value.configKey);
      writeSetting("auth.saved_key", value.configKey);
      writeSetting("auth.username", value.account.loginName || null);
      writeSetting("auth.account_id", value.account.accountId);
      writeSetting("auth.online_status", value.online);
      writeSetting("auth.user_info", {
        id: value.id,
        username: value.account.loginName,
        displayName: value.account.displayName,
        currentDomain: value.origin,
      });
      writeSetting("lanproxy.server_host", value.serverHost);
      writeSetting("lanproxy.server_port", value.serverPort);
      writeSetting("lanproxy_config", {
        ...((readSetting("lanproxy_config") as object) || {}),
        serverIp: value.serverHost.replace(/^https?:\/\//, ""),
        serverPort: value.serverPort,
        enabled: true,
      });
      trace?.({ attempt: registrationAttempt, stage: "reg-committed", origin: value.origin });
      // 注册返回的 ticket 不覆盖 ACCESS_TOKEN；商业版仅由网页登录建立登录态。
    },
    invalidated: () => {
      localPorts?.invalidateBusiness();
      emitFeatureSessionInvalidated();
    },
    start,
    stop: async () => {
      const [stopped] = await Promise.allSettled([stop(), stopFeaturesForServiceChange()]);
      if (stopped.status === "rejected") throw stopped.reason;
      return stopped.value;
    },
    changed,
    stopExtras: async () => {
      await localPorts?.dispose();
      await settleDesktopFeaturesForQuit();
    },
  });
  localPorts?.setOperationSignalProvider(() => flow.operationSignal);
  localPorts?.setBeforePublish(async (signal) => { await flow.reconcileRegistration(signal); });
  setCommercialLifecycle(flow);
  return flow;
}
