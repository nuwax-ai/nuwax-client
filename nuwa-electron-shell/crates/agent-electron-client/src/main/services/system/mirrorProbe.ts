/**
 * 镜像源检测：只诊断、不切换、不阻塞启动。
 *
 * - 只检测有自定义来源的地址：npm 仓库、PyPI 索引一定有来源才测，解释器镜像
 *   配了才测（它没有预设值）。npm 仓库先 GET <仓库>/-/ping，404 再 GET 仓库
 *   根路径并取后一次的结果（有的制品库不提供 ping）；PyPI GET 索引地址；
 *   解释器镜像 GET <地址>/（根路径 404 算通过，它只需要能按路径取到文件）。
 * - 证书这一档反映 npm、npx 这条路径（Node 的信任方式）：caCertFile 的内容
 *   按「默认信任库之上再加一份」（NODE_EXTRA_CA_CERTS 的语义）传给请求，
 *   不替换默认根；uv 配 insecureHosts 后通不通不在这项检测里。检测不附带
 *   任何凭据（不读 npmrc 令牌），需要登录的仓库一律 auth_required。
 * - 单个地址限时 5 秒，超时按不可达（ETIMEDOUT）处理。
 * - 结果与日志里的地址一律脱敏（redactMirrorUrl），凭据不进日志。
 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as tls from "node:tls";
import log from "electron-log";
import type {
  MirrorField,
  MirrorProbeResult,
  MirrorProbeStatus,
  MirrorSource,
} from "@shared/types/electron";
import type { ResolvedMirror } from "./mirrorConfig";
import {
  getResolvedMirrorConfig,
  hasCustomMirror,
  redactMirrorUrl,
} from "./mirrorConfig";

export type MirrorProbeField = "npmRegistry" | "pypiIndexUrl" | "pythonInstallMirror";

export type ProbeOutcome =
  | { kind: "response"; status: number }
  | { kind: "tls_error"; code: string }
  | { kind: "unreachable"; code: string };

/**
 * 可注入的单次检测请求。options.ca 是「额外信任的 CA 证书」：在默认信任库
 * 之上再加这一份（对齐 npm/npx 走的 NODE_EXTRA_CA_CERTS 语义，不替换默认根）。
 * 与默认信任库的合并只由默认实现 requestOnce 做，见其说明。
 */
export type ProbeRequest = (
  url: string,
  options: { ca?: Buffer; timeoutMs: number },
) => Promise<ProbeOutcome>;

/** 单个地址的检测限时：socket 超时和总定时器都用这个值。 */
const PROBE_TIMEOUT_MS = 5000;

/** npm 仓库的 ping 路径（仓库地址已带末尾斜杠，直接拼在后面）。 */
const NPM_PING_PATH = "-/ping";

/** 证书错误码前缀；其余连接类错误一律算不可达。 */
const TLS_ERROR_CODE_PREFIXES = [
  "CERT_",
  "DEPTH_ZERO_",
  "SELF_SIGNED_",
  "UNABLE_TO_VERIFY",
  "UNABLE_TO_GET_ISSUER",
  "ERR_TLS_",
  "EPROTO",
] as const;

function isTlsErrorCode(code: string | undefined): boolean {
  return (
    code !== undefined &&
    TLS_ERROR_CODE_PREFIXES.some((prefix) => code.startsWith(prefix))
  );
}

// ==================== 分类 ====================

/**
 * 检测结果五分类。detail 是 `HTTP <状态码>` 或错误码。
 * 解释器镜像的 404 算通过：它只需要能按路径取到文件。
 */
export function classifyProbe(
  field: MirrorProbeField,
  outcome: ProbeOutcome,
): { status: MirrorProbeStatus; detail?: string } {
  if (outcome.kind === "tls_error" || outcome.kind === "unreachable") {
    // 错误一档和连接一档的 detail 都是错误码
    return { status: outcome.kind, detail: outcome.code };
  }
  const status = outcome.status;
  const detail = `HTTP ${status}`;
  if (status >= 200 && status < 400) {
    return { status: "ok", detail };
  }
  if (status === 401 || status === 403) {
    return { status: "auth_required", detail };
  }
  if (status === 404 && field === "pythonInstallMirror") {
    return { status: "ok", detail };
  }
  return { status: "http_error", detail };
}

// ==================== 逐地址检测 ====================

/**
 * 证书文件内容，作为「额外信任的 CA」传给请求实现；与默认信任库的合并由
 * requestOnce 做。读不出来（比如配置之后文件被删）不挡住检测：记一条警告，
 * 按无证书继续——这样证书错误会如实反映出来。
 */
function loadCaBuffer(caCertFile: string | undefined): Buffer | undefined {
  if (caCertFile === undefined) return undefined;
  try {
    return fs.readFileSync(caCertFile);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    log.warn(
      `[Mirrors] caCertFile unreadable (${code ?? "unknown"}); probing without it`,
    );
    return undefined;
  }
}

/**
 * 按生效配置逐地址检测，返回结果数组（地址已脱敏）。顺序固定：npm 仓库、
 * PyPI 索引、解释器镜像。只测有自定义来源的地址；不联网、不发送请求的
 * 「没有任何自定义项」的短路由 runMirrorProbe 做，这里不做判断。
 */
export async function probeMirrorEndpoints(
  resolved: ResolvedMirror,
  deps: { request: ProbeRequest; now?: () => number },
): Promise<MirrorProbeResult[]> {
  const now = deps.now ?? Date.now;
  const ca = loadCaBuffer(resolved.settings.caCertFile);
  // ca 是「额外信任的 CA」；与默认信任库的合并由默认实现 requestOnce 做
  const options = { ca, timeoutMs: PROBE_TIMEOUT_MS };
  const results: MirrorProbeResult[] = [];

  if (resolved.sources.npmRegistry !== undefined) {
    const registry = resolved.settings.npmRegistry;
    const startedAt = now();
    const ping = await deps.request(registry + NPM_PING_PATH, options);
    // ping 404 再访问根路径（有的制品库不提供 ping），取后一次的结果
    const outcome =
      ping.kind === "response" && ping.status === 404
        ? await deps.request(registry, options)
        : ping;
    const { status, detail } = classifyProbe("npmRegistry", outcome);
    // 两次都 404：多半是地址的路径写错了，detail 带上两次尝试的上下文
    const both404 =
      ping.kind === "response" &&
      ping.status === 404 &&
      outcome.kind === "response" &&
      outcome.status === 404;
    results.push({
      field: "npmRegistry",
      url: redactMirrorUrl(registry),
      status,
      detail: both404
        ? "HTTP 404 on /-/ping and on /; check the URL path"
        : detail,
      ms: now() - startedAt,
    });
  }

  if (resolved.sources.pypiIndexUrl !== undefined) {
    const indexUrl = resolved.settings.pypiIndexUrl;
    const startedAt = now();
    const outcome = await deps.request(indexUrl, options);
    const { status, detail } = classifyProbe("pypiIndexUrl", outcome);
    results.push({
      field: "pypiIndexUrl",
      url: redactMirrorUrl(indexUrl),
      status,
      detail,
      ms: now() - startedAt,
    });
  }

  if (resolved.settings.pythonInstallMirror !== undefined) {
    const mirror = resolved.settings.pythonInstallMirror;
    const startedAt = now();
    // 检测地址带末尾斜杠；配置值原样保留（uv 拼路径不差这一杠）
    const mirrorUrl = mirror.endsWith("/") ? mirror : `${mirror}/`;
    const outcome = await deps.request(mirrorUrl, options);
    const { status, detail } = classifyProbe("pythonInstallMirror", outcome);
    results.push({
      field: "pythonInstallMirror",
      url: redactMirrorUrl(mirror),
      status,
      detail,
      ms: now() - startedAt,
    });
  }

  return results;
}

// ==================== 默认请求实现 ====================

/**
 * Node http/https 的单次请求实现：GET 到响应头为止，关掉连接、不下载正文。
 * 地址里带账号密码时 Node 自己带上 Basic 认证头；caCertFile 的内容由
 * probeMirrorEndpoints 读成 Buffer 经 options.ca 传入。ca 的语义是
 * 「默认信任库之上再加这份」：传给 https 的是 tls.rootCertificates（默认根，
 * 与 npm/npx 的信任方式一致）拼上额外 CA，而不是只信这一份证书。
 * socket 超时和总定时器都是 timeoutMs：到点 destroy，按不可达（ETIMEDOUT）处理。
 */
export function requestOnce(
  url: string,
  options: { ca?: Buffer; timeoutMs: number },
): Promise<ProbeOutcome> {
  return new Promise<ProbeOutcome>((resolve) => {
    let settled = false;
    let totalTimer: NodeJS.Timeout | undefined;
    let req: http.ClientRequest;

    const finish = (outcome: ProbeOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(totalTimer);
      resolve(outcome);
    };
    // 超时不算错误：按不可达收场；destroy 之后的 error 事件被 settled 挡掉
    const onTimeout = (): void => {
      if (settled) return;
      finish({ kind: "unreachable", code: "ETIMEDOUT" });
      req.destroy();
    };

    try {
      // 协议以 URL 解析器为准、不按前缀（与校验同口径）：大写 HTTPS:// 交给 http.request 会抛 ERR_INVALID_PROTOCOL，把合法的 HTTPS 镜像误报成不可达
      const isHttps = new URL(url).protocol === "https:";
      req = isHttps
        ? https.request(
            url,
            // 只信证书文件会替换默认信任库（NODE_EXTRA_CA_CERTS 是「追加」）：
            // 拿默认根拼上额外 CA，公网证书链的镜像才不会误报证书错误
            options.ca !== undefined
              ? { ca: [...tls.rootCertificates, options.ca] }
              : {},
          )
        : http.request(url, {});
    } catch (error) {
      // 同步异常（URL 过不了解析或 http.request）：按不可达收场，不让单个地址的异常打断整轮检测
      resolve({
        kind: "unreachable",
        code: (error as NodeJS.ErrnoException)?.code ?? "UNKNOWN",
      });
      return;
    }
    totalTimer = setTimeout(onTimeout, options.timeoutMs);
    req.setTimeout(options.timeoutMs, onTimeout);
    req.on("response", (res) => {
      finish({ kind: "response", status: res.statusCode ?? 0 });
      // 不下载正文：拿到响应头即关连接（空 error 监听防未处理事件）
      res.on("error", () => {});
      res.destroy();
      req.destroy();
    });
    req.on("error", (error) => {
      if (settled) return;
      const code = (error as NodeJS.ErrnoException)?.code ?? "UNKNOWN";
      finish(
        isTlsErrorCode(code)
          ? { kind: "tls_error", code }
          : { kind: "unreachable", code },
      );
    });
    req.end();
  });
}

// ==================== 启动与手动触发入口 ====================

/** 日志里各字段的固定称呼。 */
const FIELD_LABELS: Record<MirrorProbeField, string> = {
  npmRegistry: "npm registry",
  pypiIndexUrl: "pypi index",
  pythonInstallMirror: "python install mirror",
};

/** 检测结论的固定措辞（needs login = 401/403，检测不带凭据）。 */
const VERDICT_PHRASES: Record<MirrorProbeStatus, string> = {
  ok: "ok",
  auth_required: "needs login",
  tls_error: "certificate rejected",
  unreachable: "unreachable",
  http_error: "http error",
};

/** 逐项记一行日志：结果里的地址已脱敏；通过记 info，四类失败记 warn。 */
function logProbeResult(
  result: MirrorProbeResult,
  sources: Partial<Record<MirrorField, MirrorSource>>,
): void {
  const detail = result.detail ?? "";
  const inner =
    result.status === "ok"
      ? `${detail}, ${result.ms}ms`
      : result.status === "auth_required"
        ? `${detail}; probe sends no credentials`
        : detail;
  const line =
    `[Mirrors] ${FIELD_LABELS[result.field]} ${result.url} ` +
    `(source: ${sources[result.field] ?? "preset"}): ` +
    `${VERDICT_PHRASES[result.status]} (${inner})`;
  if (result.status === "ok") log.info(line);
  else log.warn(line);
}

let _lastProbeResults: MirrorProbeResult[] | null = null;
let _inFlight: Promise<MirrorProbeResult[]> | null = null;

/** 最近一次检测的结果（副本）；还没有检测过时是 null。返回副本，调用方原地修改不影响后续读取。 */
export function getLastMirrorProbe(): MirrorProbeResult[] | null {
  return _lastProbeResults === null ? null : [..._lastProbeResults];
}

/**
 * 检测当前生效的镜像源并逐项记一行 [Mirrors] 日志。
 * 没有自定义项直接返回空数组、一个请求都不发；有进行中的检测返回同一个
 * Promise。只做诊断：不通过也不切回公网。异常抛给调用方（startup 记 warn）。
 */
export function runMirrorProbe(): Promise<MirrorProbeResult[]> {
  if (_inFlight) return _inFlight;
  const resolved = getResolvedMirrorConfig();
  if (!hasCustomMirror(resolved)) {
    _lastProbeResults = [];
    return Promise.resolve([]);
  }
  const task = probeMirrorEndpoints(resolved, { request: requestOnce }).then(
    (results) => {
      for (const result of results) logProbeResult(result, resolved.sources);
      _lastProbeResults = results;
      return results;
    },
  );
  _inFlight = task;
  // 结束后清掉「进行中」标记；分支自身吞掉 rejection（原始 task 的异常交给调用方）
  void task
    .finally(() => {
      if (_inFlight === task) _inFlight = null;
    })
    .catch(() => {});
  return task;
}
