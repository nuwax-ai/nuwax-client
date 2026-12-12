/**
 * 单元测试: mirrorProbe — 检测分类、逐地址编排、默认请求实现与启动入口。
 *
 * 分类与编排用注入的 request/now 断言（不联网）；requestOnce 在 127.0.0.1
 * 临时端口上起真实 http 服务验证，不碰真实网络、数据目录或真实证书；
 * runMirrorProbe 用 mock 的 mirrorConfig 隔离配置层。node:http/https 的
 * request 被包了一层 vi.fn（仍走真实实现）：既统计调用、保证「没被调用」的
 * 断言有实际意义，也让「ca 选项」两条用例可以在用例内临时换实现捕获入参。
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import * as path from "node:path";
import * as tls from "node:tls";
import log from "electron-log";
import type { MirrorProbeStatus, MirrorSource } from "@shared/types/electron";
import type { ResolvedMirror } from "./mirrorConfig";
import {
  classifyProbe,
  getLastMirrorProbe,
  probeMirrorEndpoints,
  requestOnce,
  runMirrorProbe,
} from "./mirrorProbe";

const h = vi.hoisted(() => {
  const os = require("os") as typeof import("os");
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "nuwax-mirror-probe-"));
  return { tmpHome, resolved: null as null | ResolvedMirror };
});

vi.mock("electron", () => ({
  app: {
    // 任一声明的路径都指向临时目录，避免真实数据目录被触碰
    getPath: () => h.tmpHome,
  },
}));

vi.mock("electron-log", () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock("./appPaths", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  getAppDataDir: () => h.tmpHome,
}));

vi.mock("./mirrorConfig", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  // runMirrorProbe 走这个口子取「当前生效配置」；逐用例改 h.resolved
  getResolvedMirrorConfig: () => h.resolved,
}));

vi.mock("node:http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:http")>();
  // request 仍走真实实现，但调用可被统计（见文件头说明）
  return { ...actual, request: vi.fn(actual.request) };
});

// https 同法：request 包一层 vi.fn 并默认走真实实现；「ca 选项」两条用例
// 只在用例内临时换实现捕获入参（spyHttpsRequest），用后恢复委托。
vi.mock("node:https", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:https")>();
  return { ...actual, request: vi.fn(actual.request) };
});

interface ResolvedMirrorInit {
  npmRegistry?: string;
  pypiIndexUrl?: string;
  pythonInstallMirror?: string;
  caCertFile?: string;
}

/** 手工构造生效配置：给了哪项就带哪项来源，没给的 npm/PyPI 用预设、解释器镜像不设。 */
function buildResolved(init: ResolvedMirrorInit): ResolvedMirror {
  return {
    settings: {
      npmRegistry: init.npmRegistry ?? "https://registry.npmmirror.com/",
      pypiIndexUrl: init.pypiIndexUrl ?? "https://mirrors.aliyun.com/pypi/simple/",
      ...(init.pythonInstallMirror !== undefined
        ? { pythonInstallMirror: init.pythonInstallMirror }
        : {}),
      ...(init.caCertFile !== undefined ? { caCertFile: init.caCertFile } : {}),
    },
    sources: {
      ...(init.npmRegistry !== undefined ? { npmRegistry: "file" as MirrorSource } : {}),
      ...(init.pypiIndexUrl !== undefined ? { pypiIndexUrl: "env" as MirrorSource } : {}),
      ...(init.pythonInstallMirror !== undefined
        ? { pythonInstallMirror: "sqlite" as MirrorSource }
        : {}),
      ...(init.caCertFile !== undefined ? { caCertFile: "file" as MirrorSource } : {}),
    },
    problems: [],
  };
}

// ==================== 临时服务（只在 127.0.0.1 临时端口上） ====================

const servers: http.Server[] = [];
const serverSockets = new Set<net.Socket>();

function trackServer(server: http.Server): void {
  servers.push(server);
  // 记录每个连接：不回应的服务靠 destroy 收尾，server.close 才能结束
  server.on("connection", (socket) => {
    serverSockets.add(socket);
    socket.once("close", () => serverSockets.delete(socket));
  });
}

/** 起一个临时 http 服务，返回 http://127.0.0.1:<临时端口>。 */
async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<string> {
  const server = http.createServer(handler);
  trackServer(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return `http://127.0.0.1:${port}`;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.resolved = buildResolved({});
});

afterEach(async () => {
  for (const socket of serverSockets) socket.destroy();
  serverSockets.clear();
  await Promise.all(
    servers.splice(0).map(
      (server) => new Promise<void>((done) => server.close(() => done())),
    ),
  );
});

afterAll(() => {
  fs.rmSync(h.tmpHome, { recursive: true, force: true });
});

// ==================== classifyProbe：三个字段逐格 ====================

describe("classifyProbe", () => {
  // npm 仓库、PyPI 索引共用同一张表：404 是 http_error（多半是路径写错）
  const indexCells: Array<[number, MirrorProbeStatus]> = [
    [200, "ok"],
    [302, "ok"],
    [401, "auth_required"],
    [403, "auth_required"],
    [404, "http_error"],
    [503, "http_error"],
  ];
  // 解释器镜像：404 算通过（它只需要能按路径取到文件）
  const mirrorCells: Array<[number, MirrorProbeStatus]> = [
    [200, "ok"],
    [302, "ok"],
    [401, "auth_required"],
    [403, "auth_required"],
    [404, "ok"],
    [503, "http_error"],
  ];

  for (const field of ["npmRegistry", "pypiIndexUrl"] as const) {
    describe(`${field} (404 is an http error)`, () => {
      it.each(indexCells)("HTTP %i → %s", (status, expected) => {
        expect(classifyProbe(field, { kind: "response", status })).toEqual({
          status: expected,
          detail: `HTTP ${status}`,
        });
      });
      it("tls error → tls_error with the error code", () => {
        expect(
          classifyProbe(field, { kind: "tls_error", code: "SELF_SIGNED_CERT_IN_CHAIN" }),
        ).toEqual({ status: "tls_error", detail: "SELF_SIGNED_CERT_IN_CHAIN" });
      });
      it("connection error → unreachable with the error code", () => {
        expect(classifyProbe(field, { kind: "unreachable", code: "ECONNREFUSED" })).toEqual(
          { status: "unreachable", detail: "ECONNREFUSED" },
        );
      });
    });
  }

  describe("pythonInstallMirror (404 still ok: it only needs to serve files by path)", () => {
    it.each(mirrorCells)("HTTP %i → %s", (status, expected) => {
      expect(
        classifyProbe("pythonInstallMirror", { kind: "response", status }),
      ).toEqual({ status: expected, detail: `HTTP ${status}` });
    });
    it("tls error → tls_error with the error code", () => {
      expect(
        classifyProbe("pythonInstallMirror", {
          kind: "tls_error",
          code: "DEPTH_ZERO_SELF_SIGNED_CERT",
        }),
      ).toEqual({ status: "tls_error", detail: "DEPTH_ZERO_SELF_SIGNED_CERT" });
    });
    it("connection error → unreachable with the error code", () => {
      expect(
        classifyProbe("pythonInstallMirror", { kind: "unreachable", code: "ETIMEDOUT" }),
      ).toEqual({ status: "unreachable", detail: "ETIMEDOUT" });
    });
  });
});

// ==================== probeMirrorEndpoints：注入 request 与 now ====================

describe("probeMirrorEndpoints", () => {
  it("probes the three custom addresses in order: npm ping, pypi index, mirror root", async () => {
    const request = vi.fn(
      async (
        _url: string,
        _options: { ca?: Buffer; timeoutMs: number },
      ): Promise<{ kind: "response"; status: number }> => ({ kind: "response", status: 200 }),
    );
    let tick = 0;
    const now = () => (tick += 10);
    const resolved = buildResolved({
      npmRegistry: "http://nexus.partner.internal:8081/repository/npm-public/",
      pypiIndexUrl: "http://nexus.partner.internal:8081/repository/pypi-public/simple",
      // 配置值不带末尾斜杠：检测地址补上
      pythonInstallMirror: "http://nexus.partner.internal:8081/repository/python-public",
    });
    const results = await probeMirrorEndpoints(resolved, { request, now });
    expect(results.map((r) => r.status)).toEqual(["ok", "ok", "ok"]);
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      "http://nexus.partner.internal:8081/repository/npm-public/-/ping",
      "http://nexus.partner.internal:8081/repository/pypi-public/simple",
      "http://nexus.partner.internal:8081/repository/python-public/",
    ]);
    // 每次请求都带 5 秒限时；无证书场景不带 ca
    expect(request.mock.calls[0][1]).toEqual({ ca: undefined, timeoutMs: 5000 });
    // ms 来自注入的 now（每例恰好 10ms）
    expect(results.map((r) => r.ms)).toEqual([10, 10, 10]);
  });

  it("falls back to the registry root when /-/ping returns 404 and uses the second result", async () => {
    const request = vi.fn(
      async (
        url: string,
        _options: { ca?: Buffer; timeoutMs: number },
      ): Promise<{ kind: "response"; status: number }> => ({
        kind: "response",
        // ping 404、根地址 200：取后一次的结果
        status: url.endsWith("/-/ping") ? 404 : 200,
      }),
    );
    const resolved = buildResolved({
      npmRegistry: "http://nexus.partner.internal:8081/repository/npm-public/",
    });
    const results = await probeMirrorEndpoints(resolved, { request, now: () => 0 });
    expect(results).toEqual([
      {
        field: "npmRegistry",
        url: "http://nexus.partner.internal:8081/repository/npm-public/",
        status: "ok",
        detail: "HTTP 200",
        ms: 0,
      },
    ]);
    expect(request).toHaveBeenCalledTimes(2);
    // 第二次访问的是仓库根地址
    expect(request.mock.calls[1][0]).toBe(
      "http://nexus.partner.internal:8081/repository/npm-public/",
    );
  });

  it("reports http_error with both attempts in the detail when ping and root both return 404", async () => {
    const request = vi.fn(
      async (): Promise<{ kind: "response"; status: number }> => ({
        kind: "response",
        status: 404,
      }),
    );
    const resolved = buildResolved({
      npmRegistry: "http://nexus.partner.internal:8081/repository/npm-public/",
    });
    const results = await probeMirrorEndpoints(resolved, { request, now: () => 0 });
    expect(results[0].status).toBe("http_error");
    expect(results[0].detail).toContain("404");
    expect(results[0].detail).toBe(
      "HTTP 404 on /-/ping and on /; check the URL path",
    );
  });

  it("treats a 404 on the python install mirror root as ok", async () => {
    const request = vi.fn(
      async (
        url: string,
        _options: { ca?: Buffer; timeoutMs: number },
      ): Promise<{ kind: "response"; status: number }> => ({
        kind: "response",
        status: url.endsWith("/") ? 404 : 200,
      }),
    );
    const resolved = buildResolved({
      pythonInstallMirror: "http://nexus.partner.internal:8081/repository/python-public",
    });
    const results = await probeMirrorEndpoints(resolved, { request, now: () => 0 });
    // 配置地址不带斜杠，检测地址带斜杠
    expect(request.mock.calls[0][0]).toBe(
      "http://nexus.partner.internal:8081/repository/python-public/",
    );
    expect(results[0]).toMatchObject({
      field: "pythonInstallMirror",
      status: "ok",
      detail: "HTTP 404",
    });
  });

  it("classifies a 401 from the pypi index as auth_required", async () => {
    const request = vi.fn(
      async (): Promise<{ kind: "response"; status: number }> => ({
        kind: "response",
        status: 401,
      }),
    );
    const resolved = buildResolved({
      pypiIndexUrl: "http://nexus.partner.internal:8081/repository/pypi-public/simple",
    });
    const results = await probeMirrorEndpoints(resolved, { request, now: () => 0 });
    expect(results).toEqual([
      {
        field: "pypiIndexUrl",
        url: "http://nexus.partner.internal:8081/repository/pypi-public/simple",
        status: "auth_required",
        detail: "HTTP 401",
        ms: 0,
      },
    ]);
  });

  it("probes only the npm registry when it is the only custom field", async () => {
    const request = vi.fn(
      async (
        _url: string,
        _options: { ca?: Buffer; timeoutMs: number },
      ): Promise<{ kind: "response"; status: number }> => ({ kind: "response", status: 200 }),
    );
    const resolved = buildResolved({
      npmRegistry: "http://nexus.partner.internal:8081/repository/npm-public/",
    });
    const results = await probeMirrorEndpoints(resolved, { request, now: () => 0 });
    expect(request).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.field)).toEqual(["npmRegistry"]);
  });

  it("sends no request and returns [] when no field has a custom source", async () => {
    const request = vi.fn(
      async (): Promise<{ kind: "response"; status: number }> => ({
        kind: "response",
        status: 200,
      }),
    );
    const results = await probeMirrorEndpoints(buildResolved({}), {
      request,
      now: () => 0,
    });
    expect(results).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });

  it("probes the raw url (for the Basic auth header) but reports it redacted", async () => {
    const request = vi.fn(
      async (
        _url: string,
        _options: { ca?: Buffer; timeoutMs: number },
      ): Promise<{ kind: "response"; status: number }> => ({ kind: "response", status: 200 }),
    );
    const resolved = buildResolved({
      pypiIndexUrl: "http://user:secret@host/simple",
    });
    const results = await probeMirrorEndpoints(resolved, { request, now: () => 0 });
    // 请求拿原始地址（凭据要随请求走）；结果里只出现脱敏地址
    expect(request.mock.calls[0][0]).toBe("http://user:secret@host/simple");
    expect(results[0].url).toBe("http://***@host/simple");
    expect(JSON.stringify(results)).not.toContain("secret");
  });

  it("passes the caCertFile contents as ca when configured", async () => {
    const caPath = path.join(h.tmpHome, "partner-ca.txt");
    fs.writeFileSync(caPath, "placeholder-ca-contents");
    const request = vi.fn(
      async (
        _url: string,
        _options: { ca?: Buffer; timeoutMs: number },
      ): Promise<{ kind: "response"; status: number }> => ({ kind: "response", status: 200 }),
    );
    const resolved = buildResolved({
      npmRegistry: "http://nexus.partner.internal:8081/repository/npm-public/",
      caCertFile: caPath,
    });
    await probeMirrorEndpoints(resolved, { request, now: () => 0 });
    expect(request.mock.calls[0][1]).toEqual({
      ca: Buffer.from("placeholder-ca-contents"),
      timeoutMs: 5000,
    });
  });
});

// ==================== requestOnce：真实本地服务 ====================

describe("requestOnce", () => {
  it("resolves from the response headers alone without waiting for the body", async () => {
    // 只发响应头（flushHeaders）、不结束响应：客户端拿不到正文
    const baseUrl = await startServer((req, res) => {
      res.writeHead(401);
      res.flushHeaders();
    });
    const outcome = await requestOnce(`${baseUrl}/-/ping`, { timeoutMs: 2000 });
    expect(outcome).toEqual({ kind: "response", status: 401 });
    // 真实请求确实走的是 node:http 的包装实现（下面 not.toHaveBeenCalled 的断言据此有实际意义）
    expect(http.request).toHaveBeenCalledTimes(1);
  });

  it("reports ECONNREFUSED for a port nobody listens on", async () => {
    // 稳妥拿一个没人监听的端口：起一个占住读端口号再关掉（不硬编码端口）
    const holder = http.createServer();
    const port = await new Promise<number>((resolve) => {
      holder.listen(0, "127.0.0.1", () => {
        resolve((holder.address() as { port: number }).port);
      });
    });
    await new Promise<void>((done) => holder.close(() => done()));
    const outcome = await requestOnce(`http://127.0.0.1:${port}/`, {
      timeoutMs: 2000,
    });
    expect(outcome).toEqual({ kind: "unreachable", code: "ECONNREFUSED" });
  });

  it("sends an uppercase-scheme HTTPS url through https.request, not http", async () => {
    // 校验原样保留大写 HTTPS://：协议判断以 URL 解析器为准，前缀判断会把它交给
    // http.request 抛 ERR_INVALID_PROTOCOL，合法的 HTTPS 镜像被误报成不可达
    const holder = http.createServer();
    const port = await new Promise<number>((resolve) => {
      holder.listen(0, "127.0.0.1", () => {
        resolve((holder.address() as { port: number }).port);
      });
    });
    await new Promise<void>((done) => holder.close(() => done()));
    const outcome = await requestOnce(`HTTPS://127.0.0.1:${port}/`, {
      timeoutMs: 2000,
    });
    expect(outcome).toEqual({ kind: "unreachable", code: "ECONNREFUSED" });
    expect(https.request).toHaveBeenCalledTimes(1);
    expect(http.request).not.toHaveBeenCalled();
  });

  it("sends the Basic auth header when the url carries credentials", async () => {
    // 地址里带账号密码：Node 对字符串 URL 自己解析并带上 Basic 认证头
    let authHeader: string | undefined;
    const baseUrl = await startServer((req, res) => {
      authHeader = req.headers.authorization;
      res.writeHead(200);
      res.end();
    });
    const outcome = await requestOnce(
      `http://user:secret@${baseUrl.slice("http://".length)}/`,
      { timeoutMs: 2000 },
    );
    expect(outcome).toEqual({ kind: "response", status: 200 });
    expect(authHeader).toBe(`Basic ${Buffer.from("user:secret").toString("base64")}`);
  });

  it("treats an unanswered server as ETIMEDOUT within the injected timeout", async () => {
    // 处理函数什么都不做：连接挂起，只能靠超时收场（对应「配错时不挂住」）
    const baseUrl = await startServer(() => {
      // no response
    });
    const startedAt = Date.now();
    const outcome = await requestOnce(`${baseUrl}/`, { timeoutMs: 200 });
    expect(outcome).toEqual({ kind: "unreachable", code: "ETIMEDOUT" });
    // 超时之外不许再等：限时 1 秒
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });

  it("classifies a TLS handshake failure (https to a plain http server) as a certificate error", async () => {
    // 不用任何真实证书：https 客户端与明文 http 服务的握手失败在记录层就挂（EPROTO）
    const baseUrl = await startServer((req, res) => {
      res.writeHead(400);
      res.end();
    });
    const outcome = await requestOnce(
      `https://127.0.0.1:${baseUrl.slice("http://127.0.0.1:".length)}/`,
      { timeoutMs: 2000 },
    );
    expect(outcome).toEqual({ kind: "tls_error", code: "EPROTO" });
  });

  // 这两条只看传给 https.request 的选项：临时替换上面的 vi.fn 实现以捕获
  // 入参（仍委托真实请求），断言后恢复默认委托，不影响其余用例。
  async function spyHttpsRequest(): Promise<{
    captured: () => https.RequestOptions | undefined;
    restore: () => void;
  }> {
    const actual = await vi.importActual<typeof import("node:https")>("node:https");
    const requestMock = https.request as unknown as Mock;
    let capturedOptions: https.RequestOptions | undefined;
    requestMock.mockImplementation(((requestUrl: string, options: https.RequestOptions) => {
      capturedOptions = options;
      return actual.request(requestUrl, options);
    }) as unknown as typeof https.request);
    return {
      captured: () => capturedOptions,
      restore: () => requestMock.mockImplementation(actual.request),
    };
  }

  it("trusts the default roots plus the extra CA when ca is given", async () => {
    // 额外 CA 追加在默认信任库之上（NODE_EXTRA_CA_CERTS 的语义），
    // 不替换默认根：公网证书链的镜像才不会误报证书错误
    const baseUrl = await startServer((req, res) => {
      res.writeHead(400);
      res.end();
    });
    const probe = await spyHttpsRequest();
    try {
      await requestOnce(
        `https://127.0.0.1:${baseUrl.slice("http://127.0.0.1:".length)}/`,
        { ca: Buffer.from("extra-ca-pem"), timeoutMs: 2000 },
      );
    } finally {
      probe.restore();
    }
    const ca = probe.captured()?.ca;
    // 默认根（rootCertificates）和额外 CA 都在信任列表里
    expect(ca).toEqual(
      expect.arrayContaining([tls.rootCertificates[0], Buffer.from("extra-ca-pem")]),
    );
  });

  it("passes no ca option when none is given", async () => {
    const baseUrl = await startServer((req, res) => {
      res.writeHead(400);
      res.end();
    });
    const probe = await spyHttpsRequest();
    try {
      await requestOnce(
        `https://127.0.0.1:${baseUrl.slice("http://127.0.0.1:".length)}/`,
        { timeoutMs: 2000 },
      );
    } finally {
      probe.restore();
    }
    expect(probe.captured()).toBeDefined();
    expect(probe.captured()).not.toHaveProperty("ca");
  });
});

// ==================== runMirrorProbe ====================

describe("runMirrorProbe", () => {
  it("returns [] and sends no request when nothing is custom", async () => {
    h.resolved = buildResolved({});
    const results = await runMirrorProbe();
    expect(results).toEqual([]);
    expect(http.request).not.toHaveBeenCalled();
    expect(getLastMirrorProbe()).toEqual([]);
  });

  it("logs one [Mirrors] line per result: needs login carries the no-credentials note", async () => {
    const baseUrl = await startServer((req, res) => {
      res.writeHead(401);
      res.end();
    });
    // npm 仓库带账号密码：请求原样（要 Basic 认证头），日志与结果只出现脱敏地址
    const authority = baseUrl.slice("http://".length);
    h.resolved = buildResolved({
      npmRegistry: `http://user:secret@${authority}/repository/npm-public/`,
    });
    const results = await runMirrorProbe();
    expect(results[0]).toMatchObject({
      field: "npmRegistry",
      status: "auth_required",
      detail: "HTTP 401",
      url: `http://***@${authority}/repository/npm-public/`,
    });
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      `[Mirrors] npm registry http://***@${authority}/repository/npm-public/ ` +
        `(source: file): needs login (HTTP 401; probe sends no credentials)`,
    );
    for (const call of [
      ...vi.mocked(log.warn).mock.calls,
      ...vi.mocked(log.info).mock.calls,
    ]) {
      expect(String(call[0])).not.toContain("secret");
    }
    // 结果保存下来供 getLastMirrorProbe 用
    expect(getLastMirrorProbe()).toEqual(results);
  });

  it("logs the ok verdict with the response time", async () => {
    const baseUrl = await startServer((req, res) => {
      res.writeHead(200);
      res.end();
    });
    h.resolved = buildResolved({
      npmRegistry: `${baseUrl}/repository/npm-public/`,
    });
    const results = await runMirrorProbe();
    expect(results.map((r) => r.status)).toEqual(["ok"]);
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith(
      expect.stringMatching(
        /\[Mirrors\] npm registry http:\/\/127\.0\.0\.1:\d+\/repository\/npm-public\/ \(source: file\): ok \(HTTP 200, \d+ms\)/,
      ),
    );
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("logs the double-404 http error with both attempts in the detail", async () => {
    const baseUrl = await startServer((req, res) => {
      res.writeHead(404);
      res.end();
    });
    h.resolved = buildResolved({
      npmRegistry: `${baseUrl}/repository/npm-public/`,
    });
    const results = await runMirrorProbe();
    expect(results[0].status).toBe("http_error");
    expect(log.warn).toHaveBeenCalledWith(
      `[Mirrors] npm registry ${baseUrl}/repository/npm-public/ ` +
        `(source: file): http error (HTTP 404 on /-/ping and on /; check the URL path)`,
    );
  });

  it("returns the same in-flight promise instead of starting a second probe", async () => {
    // 响应延迟 150ms：两次 runMirrorProbe 之间第一次仍在进行中
    const baseUrl = await startServer((req, res) => {
      setTimeout(() => {
        res.writeHead(200);
        res.end();
      }, 150);
    });
    h.resolved = buildResolved({
      npmRegistry: `${baseUrl}/repository/npm-public/`,
    });
    const first = runMirrorProbe();
    const second = runMirrorProbe();
    expect(second).toBe(first);
    const results = await first;
    expect(results.map((r) => r.status)).toEqual(["ok"]);
    // 进行中标记在结束后清空：再触发一次是新一轮检测
    const third = runMirrorProbe();
    expect(third).not.toBe(first);
    const thirdResults = await third;
    expect(thirdResults.map((r) => r.status)).toEqual(["ok"]);
  });

  it("logs the certificate-rejected verdict line verbatim", async () => {
    // https 客户端打到明文 http 服务：握手在记录层就挂（EPROTO），按证书错误归类。
    // 内网实机验收 A3 靠这行日志判断，措辞逐字断言。
    const baseUrl = await startServer((req, res) => {
      res.writeHead(400);
      res.end();
    });
    const port = baseUrl.slice("http://127.0.0.1:".length);
    h.resolved = buildResolved({
      npmRegistry: `https://127.0.0.1:${port}/repository/npm-public/`,
    });
    const results = await runMirrorProbe();
    expect(results[0]).toMatchObject({ field: "npmRegistry", status: "tls_error" });
    expect(log.warn).toHaveBeenCalledWith(
      `[Mirrors] npm registry https://127.0.0.1:${port}/repository/npm-public/ ` +
        `(source: file): certificate rejected (EPROTO)`,
    );
  });

  it("logs the unreachable verdict line verbatim", async () => {
    // 起一个占住端口号的服务再关掉：拿一个没人监听的临时端口（不硬编码端口）。
    // 内网实机验收 A4 靠这行日志判断，措辞逐字断言。
    const holder = http.createServer();
    const port = await new Promise<number>((resolve) => {
      holder.listen(0, "127.0.0.1", () => {
        resolve((holder.address() as { port: number }).port);
      });
    });
    await new Promise<void>((done) => holder.close(() => done()));
    h.resolved = buildResolved({
      npmRegistry: `http://127.0.0.1:${port}/repository/npm-public/`,
    });
    const results = await runMirrorProbe();
    expect(results[0]).toMatchObject({ field: "npmRegistry", status: "unreachable" });
    expect(log.warn).toHaveBeenCalledWith(
      `[Mirrors] npm registry http://127.0.0.1:${port}/repository/npm-public/ ` +
        `(source: file): unreachable (ECONNREFUSED)`,
    );
  });
});
