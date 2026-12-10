/**
 * 单元测试: mirrorConfig — 镜像源配置的读取、校验与按优先级合并
 *
 * appPaths 指到临时目录（不碰真实数据目录）；其余走真实实现。
 */

import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const h = vi.hoisted(() => {
  const os = require("os") as typeof import("os");
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "nuwax-mirror-config-"));
  return { tmpHome };
});

vi.mock("electron", () => ({
  app: {
    // 任一声明的路径都指向临时目录，避免真实数据目录被触碰
    getPath: (name: string) => h.tmpHome,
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
  // readMirrorFile 只允许碰临时目录里的 mirrors.json
  getAppDataDir: () => h.tmpHome,
}));

const mirrorFilePath = () => path.join(h.tmpHome, "mirrors.json");

afterAll(() => {
  fs.rmSync(h.tmpHome, { recursive: true, force: true });
});

// 逐用例读回模块：readMirrorFile 的文件残留不能串场；_effectiveMirror 缓存每例重置
beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  fs.rmSync(mirrorFilePath(), { force: true });
});

describe("validateMirrorSettings", () => {
  it("adds trailing slash to npmRegistry without one", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    const result = validateMirrorSettings({
      npmRegistry: "http://host:8081/repository/npm-public",
    });
    expect(result.values.npmRegistry).toBe(
      "http://host:8081/repository/npm-public/",
    );
    expect(result.problems).toEqual([]);
  });

  it("keeps npmRegistry trailing slash when already present", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    const result = validateMirrorSettings({
      npmRegistry: "http://host:8081/repository/npm-public/",
    });
    expect(result.values.npmRegistry).toBe(
      "http://host:8081/repository/npm-public/",
    );
  });

  it("rejects ftp protocol, missing protocol and non-string values", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    // 协议不是 http/https
    expect(validateMirrorSettings({ npmRegistry: "ftp://x/" })).toEqual({
      values: {},
      problems: ["npmRegistry: ignored (ftp://x/)"],
    });
    // 没有协议
    expect(validateMirrorSettings({ npmRegistry: "host:8081/x" })).toEqual({
      values: {},
      problems: ["npmRegistry: ignored (host:8081/x)"],
    });
    // 数字
    expect(validateMirrorSettings({ npmRegistry: 123 })).toEqual({
      values: {},
      problems: ["npmRegistry: ignored (123)"],
    });
  });

  it("keeps pythonInstallMirror as-is with and without trailing slash", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    expect(
      validateMirrorSettings({ pythonInstallMirror: "http://host:8081/python/" })
        .values.pythonInstallMirror,
    ).toBe("http://host:8081/python/");
    expect(
      validateMirrorSettings({ pythonInstallMirror: "http://host:8081/python" })
        .values.pythonInstallMirror,
    ).toBe("http://host:8081/python");
  });

  it("strips URL-parser whitespace before validating and stores the stripped address", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    // URL 解析器会忽略这类空白：去掉后再校验，存的也是去空白后的同一个字符串
    // （否则带空白的值过校验，却让锚定在行首的脱敏正则匹配不上）
    expect(
      validateMirrorSettings({ npmRegistry: " http://user:secret@host:8081/simple" })
        .values.npmRegistry,
    ).toBe("http://user:secret@host:8081/simple/");
    expect(
      validateMirrorSettings({ pypiIndexUrl: "\thttps://user:secret@host/x" })
        .values.pypiIndexUrl,
    ).toBe("https://user:secret@host/x");
    expect(
      validateMirrorSettings({ pythonInstallMirror: "ht\ntp://user:secret@host/x" })
        .values.pythonInstallMirror,
    ).toBe("http://user:secret@host/x");
    expect(
      validateMirrorSettings({ pypiIndexUrl: "\rhttps://host/simple\r" })
        .values.pypiIndexUrl,
    ).toBe("https://host/simple");
  });

  it("stores plain addresses byte-for-byte: no full URL normalization", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    const { values, problems } = validateMirrorSettings({
      pypiIndexUrl: "https://PyPI.example.com:8081/simple%20path",
      pythonInstallMirror: "http://mirror.example.internal/python-standalone/",
    });
    // 大小写、端口、百分号编码保持用户写的原样：只去空白，别的都不碰
    expect(problems).toEqual([]);
    expect(values.pypiIndexUrl).toBe("https://PyPI.example.com:8081/simple%20path");
    expect(values.pythonInstallMirror).toBe(
      "http://mirror.example.internal/python-standalone/",
    );
  });

  it("redacts the credentials of a whitespace-padded invalid value in the problem line", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    const { values, problems } = validateMirrorSettings({
      npmRegistry: " ftp://user:secret@host/x/",
    });
    expect(values.npmRegistry).toBeUndefined();
    // 问题行里的值带首部空白原样进来：凭据也必须被替换掉
    expect(problems).toEqual(["npmRegistry: ignored ( ftp://***@host/x/)"]);
    expect(problems.join()).not.toContain("secret");
  });

  it("redacts the credentials of a scheme-internal control-character value in the problem line", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    const { values, problems } = validateMirrorSettings({
      npmRegistry: "ht\ntp\nz://user:secret@host/x/",
    });
    expect(values.npmRegistry).toBeUndefined();
    // 对抗性输入（scheme 内夹控制字符）：redactUrlCredentials 走清洗兜底路径，
    // 问题行里同样不能出现密码
    expect(problems).toEqual(["npmRegistry: ignored (httpz://***@host/x/)"]);
    expect(problems.join()).not.toContain("secret");
  });

  it("redacts every array item in the problem line for a non-string value", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    const result = validateMirrorSettings({
      pypiIndexUrl: [
        "https://alice:secret1@host/simple",
        "https://bob:secret2@host/simple",
      ],
    });
    expect(result.values.pypiIndexUrl).toBeUndefined();
    // String(数组) 把数组拼成一个串，锚在行首的脱敏只覆盖第一项：
    // 必须逐项脱敏，第二项起的凭据不能原样进日志和设置页
    expect(result.problems).toEqual([
      "pypiIndexUrl: ignored (https://***@host/simple,https://***@host/simple)",
    ]);
    expect(result.problems.join()).not.toContain("secret1");
    expect(result.problems.join()).not.toContain("secret2");
  });

  it("redacts nested array items in the problem line recursively", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    const result = validateMirrorSettings({
      npmRegistry: [["https://u:secret@h/x", 1], "https://v:secret@h/y"],
    });
    expect(result.values.npmRegistry).toBeUndefined();
    // 递归逐项脱敏、逗号拼接与 String(数组) 同形（嵌套数组摊平，数字原样）
    expect(result.problems).toEqual([
      "npmRegistry: ignored (https://***@h/x,1,https://***@h/y)",
    ]);
    expect(result.problems.join()).not.toContain("secret");
  });

  it("keeps caCertFile when it is an existing absolute path", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    const certPath = path.join(h.tmpHome, "cert.txt");
    fs.writeFileSync(certPath, "placeholder");
    const result = validateMirrorSettings({ caCertFile: certPath });
    expect(result.values.caCertFile).toBe(certPath);
    expect(result.problems).toEqual([]);
  });

  it("ignores caCertFile when the injected fileExists returns false", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    const certPath = path.join(h.tmpHome, "cert.txt");
    const result = validateMirrorSettings({ caCertFile: certPath }, () => false);
    expect(result.values.caCertFile).toBeUndefined();
    expect(result.problems).toEqual([`caCertFile: ignored (${certPath})`]);
  });

  it("ignores relative caCertFile path", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    const result = validateMirrorSettings(
      { caCertFile: "certs/ca.txt" },
      () => true,
    );
    expect(result.values.caCertFile).toBeUndefined();
    expect(result.problems).toEqual(["caCertFile: ignored (certs/ca.txt)"]);
  });

  it("ignores caCertFile when the path is a directory", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    const dirPath = path.join(h.tmpHome, "certs-dir");
    fs.mkdirSync(dirPath, { recursive: true });
    // 目录不算：目录路径读不出 PEM 证书内容，拒掉并记问题行
    const result = validateMirrorSettings({ caCertFile: dirPath });
    expect(result.values.caCertFile).toBeUndefined();
    expect(result.problems).toEqual([`caCertFile: ignored (${dirPath})`]);
  });

  it("ignores nativeTls written as a string in JSON", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    const result = validateMirrorSettings({ nativeTls: "true" });
    expect(result.values.nativeTls).toBeUndefined();
    expect(result.problems).toEqual(["nativeTls: ignored (true)"]);
  });

  it("accepts boolean nativeTls including explicit false", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    expect(validateMirrorSettings({ nativeTls: true }).values.nativeTls).toBe(true);
    expect(validateMirrorSettings({ nativeTls: false }).values.nativeTls).toBe(false);
  });

  it("dedupes insecureHosts and drops invalid entries", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    const result = validateMirrorSettings({
      insecureHosts: ["nexus.partner.internal", "nexus.partner.internal", "bad host"],
    });
    expect(result.values.insecureHosts).toEqual(["nexus.partner.internal"]);
    expect(result.problems).toEqual(["insecureHosts: ignored (bad host)"]);
  });

  it("drops insecureHosts entries whose port exceeds 65535", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    const result = validateMirrorSettings({
      insecureHosts: [
        "nexus.partner.internal:65535",
        "nexus.partner.internal:99999",
        "nexus.partner.internal:65536",
      ],
    });
    // 越界端口随包 uv 在参数解析阶段就拒掉（一个笔误会让所有 uv 命令起不来）：
    // 按不合法项处理，同一数组里其余合法项照常生效
    expect(result.values.insecureHosts).toEqual(["nexus.partner.internal:65535"]);
    expect(result.problems).toEqual([
      "insecureHosts: ignored (nexus.partner.internal:99999)",
      "insecureHosts: ignored (nexus.partner.internal:65536)",
    ]);
  });

  it("keeps insecureHosts port 0 (bundled uv accepts it)", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    expect(
      validateMirrorSettings({ insecureHosts: ["nexus.partner.internal:0"] })
        .values.insecureHosts,
    ).toEqual(["nexus.partner.internal:0"]);
  });

  it("does not output empty insecureHosts", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    const result = validateMirrorSettings({ insecureHosts: [] });
    expect(result.values.insecureHosts).toBeUndefined();
    expect(result.problems).toEqual([]);
  });

  it("returns not an object for non-object input", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    expect(validateMirrorSettings("hello")).toEqual({
      values: {},
      problems: ["not an object"],
    });
    expect(validateMirrorSettings([1, 2])).toEqual({
      values: {},
      problems: ["not an object"],
    });
  });

  it("ignores unknown keys", async () => {
    const { validateMirrorSettings } = await import("./mirrorConfig");
    const result = validateMirrorSettings({
      unknown: "x",
      npmRegistry: "http://host:8081/npm",
    });
    expect(result.values).toEqual({ npmRegistry: "http://host:8081/npm/" });
    expect(result.problems).toEqual([]);
  });
});

describe("resolveMirrorConfig: env layer", () => {
  it("parses NUWAX_NATIVE_TLS truthy, falsy and unrecognized values", async () => {
    const { resolveMirrorConfig } = await import("./mirrorConfig");
    const yes = resolveMirrorConfig({ env: { NUWAX_NATIVE_TLS: "YES" } });
    expect(yes.settings.nativeTls).toBe(true);
    expect(yes.sources.nativeTls).toBe("env");

    const zero = resolveMirrorConfig({ env: { NUWAX_NATIVE_TLS: "0" } });
    expect(zero.settings.nativeTls).toBe(false);
    expect(zero.sources.nativeTls).toBe("env");

    const maybe = resolveMirrorConfig({ env: { NUWAX_NATIVE_TLS: "maybe" } });
    expect(maybe.settings.nativeTls).toBeUndefined();
    expect(maybe.sources.nativeTls).toBeUndefined();
    expect(maybe.problems).toEqual(["nativeTls: ignored (maybe) from env"]);
  });

  it("treats empty env values as not set", async () => {
    const { resolveMirrorConfig } = await import("./mirrorConfig");
    const resolved = resolveMirrorConfig({
      env: { NUWAX_NPM_REGISTRY: "", NUWAX_NATIVE_TLS: "" },
    });
    expect(resolved.sources).toEqual({});
    expect(resolved.problems).toEqual([]);
  });

  it("splits NUWAX_INSECURE_HOSTS by comma", async () => {
    const { resolveMirrorConfig } = await import("./mirrorConfig");
    const resolved = resolveMirrorConfig({
      env: { NUWAX_INSECURE_HOSTS: "a.host,b.host:8443" },
    });
    expect(resolved.settings.insecureHosts).toEqual(["a.host", "b.host:8443"]);
    expect(resolved.sources.insecureHosts).toBe("env");
  });

  it("drops env insecureHosts entries whose port exceeds 65535", async () => {
    const { resolveMirrorConfig } = await import("./mirrorConfig");
    const resolved = resolveMirrorConfig({
      env: { NUWAX_INSECURE_HOSTS: "a.host:1,b.host:99999" },
    });
    expect(resolved.settings.insecureHosts).toEqual(["a.host:1"]);
    expect(resolved.sources.insecureHosts).toBe("env");
    expect(resolved.problems).toEqual([
      "insecureHosts: ignored (b.host:99999) from env",
    ]);
  });

  it("strips whitespace around env-layer addresses like the URL parser", async () => {
    const { resolveMirrorConfig } = await import("./mirrorConfig");
    const resolved = resolveMirrorConfig({
      env: { NUWAX_NPM_REGISTRY: "  https://env.example.com/npm/  " },
    });
    // 环境变量层的值带首尾空白：与文件层同一规则，存去空白后的地址
    expect(resolved.settings.npmRegistry).toBe("https://env.example.com/npm/");
    expect(resolved.sources.npmRegistry).toBe("env");
    expect(resolved.problems).toEqual([]);
  });
});

describe("resolveMirrorConfig: priority", () => {
  it("prefers the server value when all four layers provide one", async () => {
    const { resolveMirrorConfig } = await import("./mirrorConfig");
    const resolved = resolveMirrorConfig({
      server: { npmRegistry: "https://server.example/npm/" },
      file: { npmRegistry: "https://file.example/npm/" },
      env: { NUWAX_NPM_REGISTRY: "https://env.example/npm/" },
      sqlite: { npmRegistry: "https://sqlite.example/npm/" },
    });
    expect(resolved.settings.npmRegistry).toBe("https://server.example/npm/");
    expect(resolved.sources.npmRegistry).toBe("server");
  });

  it("falls back to file when server is absent", async () => {
    const { resolveMirrorConfig } = await import("./mirrorConfig");
    const resolved = resolveMirrorConfig({
      file: { npmRegistry: "https://file.example/npm/" },
      env: { NUWAX_NPM_REGISTRY: "https://env.example/npm/" },
      sqlite: { npmRegistry: "https://sqlite.example/npm/" },
    });
    expect(resolved.settings.npmRegistry).toBe("https://file.example/npm/");
    expect(resolved.sources.npmRegistry).toBe("file");
  });

  it("falls through an invalid file value to env", async () => {
    const { resolveMirrorConfig } = await import("./mirrorConfig");
    const resolved = resolveMirrorConfig({
      file: { npmRegistry: "ftp://file.example/npm/" },
      env: { NUWAX_NPM_REGISTRY: "https://env.example/npm/" },
    });
    expect(resolved.settings.npmRegistry).toBe("https://env.example/npm/");
    expect(resolved.sources.npmRegistry).toBe("env");
    expect(resolved.problems).toContain(
      "npmRegistry: ignored (ftp://file.example/npm/) from file",
    );
  });

  it("accepts legacy sqlite field name uvIndexUrl as pypiIndexUrl", async () => {
    const { resolveMirrorConfig } = await import("./mirrorConfig");
    const resolved = resolveMirrorConfig({
      sqlite: { uvIndexUrl: "https://pypi.org/simple/" },
    });
    expect(resolved.settings.pypiIndexUrl).toBe("https://pypi.org/simple/");
    expect(resolved.sources.pypiIndexUrl).toBe("sqlite");
  });

  it("resolves caCertFile by layer priority: file over env over sqlite", async () => {
    const { resolveMirrorConfig } = await import("./mirrorConfig");
    const fileCert = path.join(h.tmpHome, "file-ca.txt");
    const envCert = path.join(h.tmpHome, "env-ca.txt");
    const sqliteCert = path.join(h.tmpHome, "sqlite-ca.txt");
    for (const cert of [fileCert, envCert, sqliteCert]) {
      fs.writeFileSync(cert, "placeholder");
    }

    const allThree = resolveMirrorConfig({
      file: { caCertFile: fileCert },
      env: { NUWAX_CA_CERT_FILE: envCert },
      sqlite: { caCertFile: sqliteCert },
    });
    expect(allThree.settings.caCertFile).toBe(fileCert);
    expect(allThree.sources.caCertFile).toBe("file");

    // 文件层缺席时逐层落：环境变量层，再往下 SQLite 层
    const withoutFile = resolveMirrorConfig({
      env: { NUWAX_CA_CERT_FILE: envCert },
      sqlite: { caCertFile: sqliteCert },
    });
    expect(withoutFile.settings.caCertFile).toBe(envCert);
    expect(withoutFile.sources.caCertFile).toBe("env");

    const withoutEnv = resolveMirrorConfig({
      sqlite: { caCertFile: sqliteCert },
    });
    expect(withoutEnv.settings.caCertFile).toBe(sqliteCert);
    expect(withoutEnv.sources.caCertFile).toBe("sqlite");
  });

  it("falls back to built-in presets when no layer provides values", async () => {
    const { resolveMirrorConfig, hasCustomMirror } = await import("./mirrorConfig");
    const resolved = resolveMirrorConfig({});
    expect(resolved.settings).toEqual({
      npmRegistry: "https://registry.npmmirror.com/",
      pypiIndexUrl: "https://mirrors.aliyun.com/pypi/simple/",
    });
    expect(resolved.sources).toEqual({});
    expect(hasCustomMirror(resolved)).toBe(false);
  });
});

describe("readMirrorFile", () => {
  it("returns undefined file when mirrors.json does not exist", async () => {
    const { readMirrorFile } = await import("./mirrorConfig");
    const result = readMirrorFile();
    expect(result.file).toBeUndefined();
    expect(result.problems).toEqual([]);
  });

  it("reads and parses a valid mirrors.json", async () => {
    const { readMirrorFile } = await import("./mirrorConfig");
    const config = {
      npmRegistry: "http://nexus.partner.internal:8081/repository/npm-public/",
    };
    fs.writeFileSync(mirrorFilePath(), JSON.stringify(config), "utf-8");
    const result = readMirrorFile();
    expect(result.file).toEqual(config);
    expect(result.problems).toEqual([]);
  });

  it("ignores the whole file when it is not valid JSON", async () => {
    const { readMirrorFile, resolveMirrorConfig } = await import("./mirrorConfig");
    fs.writeFileSync(mirrorFilePath(), "{ not json", "utf-8");
    const readResult = readMirrorFile();
    expect(readResult.file).toBeUndefined();
    expect(readResult.problems).toEqual([
      "mirrors.json: ignored (not valid JSON) from file",
    ]);

    // 按 startup 的写法（{ ...readMirrorFile() }）合并时，问题行随展开带进 resolved
    const resolved = resolveMirrorConfig({ ...readResult, env: {} });
    expect(Object.values(resolved.sources)).not.toContain("file");
    expect(resolved.problems).toEqual([
      "mirrors.json: ignored (not valid JSON) from file",
    ]);
  });

  it("reads a file with a UTF-8 BOM (PowerShell 5.1 Set-Content -Encoding UTF8)", async () => {
    const { readMirrorFile } = await import("./mirrorConfig");
    const config = {
      npmRegistry: "http://nexus.partner.internal:8081/repository/npm-public/",
    };
    // EF BB BF：JSON.parse 不认开头的 U+FEFF，去 BOM 后各项照常读出
    fs.writeFileSync(
      mirrorFilePath(),
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(JSON.stringify(config), "utf-8"),
      ]),
    );
    const result = readMirrorFile();
    expect(result.file).toEqual(config);
    expect(result.problems).toEqual([]);
  });

  it("reports a clear problem line for a UTF-16 BOM file and falls back", async () => {
    const { readMirrorFile, resolveMirrorConfig } = await import("./mirrorConfig");
    // FF FE（UTF-16 LE；BE 的 FE FF 同样处理）：解不出 JSON，给明确的问题行
    fs.writeFileSync(mirrorFilePath(), Buffer.from([0xff, 0xfe, 0x7b, 0x00, 0x00, 0x00]));
    const readResult = readMirrorFile();
    expect(readResult.file).toBeUndefined();
    expect(readResult.problems).toEqual([
      "mirrors.json: ignored (UTF-16 encoded; save it as UTF-8) from file",
    ]);

    // 按 startup 的写法合并：各层回落（没有自定义项），问题行随展开带进 resolved
    const resolved = resolveMirrorConfig({ ...readResult, env: {} });
    expect(resolved.sources).toEqual({});
    expect(resolved.problems).toEqual([
      "mirrors.json: ignored (UTF-16 encoded; save it as UTF-8) from file",
    ]);
  });
});

describe("redactMirrorUrl", () => {
  it("replaces credentials in http(s) URLs and leaves other strings as-is", async () => {
    const { redactMirrorUrl } = await import("./mirrorConfig");
    expect(redactMirrorUrl("http://user:secret@host:8081/simple")).toBe(
      "http://***@host:8081/simple",
    );
    expect(redactMirrorUrl("https://user@host/simple")).toBe(
      "https://***@host/simple",
    );
    expect(redactMirrorUrl("https://host/simple")).toBe("https://host/simple");
    expect(redactMirrorUrl("not a url at all")).toBe("not a url at all");
  });
});

describe("applyMirrorConfig", () => {
  it("logs one effective info line with redacted URLs and source labels", async () => {
    const { resolveMirrorConfig, applyMirrorConfig } = await import("./mirrorConfig");
    const log = (await import("electron-log")).default;
    applyMirrorConfig(
      resolveMirrorConfig({
        file: {
          npmRegistry:
            "http://user:secret@nexus.partner.internal:8081/repository/npm-public/",
        },
      }),
    );
    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining(
        "[Mirrors] effective: npm=http://***@nexus.partner.internal:8081/repository/npm-public/ (file)",
      ),
    );
    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining(
        "pypi=https://mirrors.aliyun.com/pypi/simple/ (preset)",
      ),
    );
    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining(
        "python=-, ca=-, nativeTls=false, insecureHosts=0",
      ),
    );
    for (const call of vi.mocked(log.info).mock.calls) {
      expect(String(call[0])).not.toContain("secret");
    }
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("warns one [Mirrors] line per problem, redacted", async () => {
    const { resolveMirrorConfig, applyMirrorConfig } = await import("./mirrorConfig");
    const log = (await import("electron-log")).default;
    applyMirrorConfig(
      resolveMirrorConfig({
        file: { npmRegistry: "ftp://user:secret@host/x/" },
        env: { NUWAX_NPM_REGISTRY: "https://env.example/npm/" },
      }),
    );
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      "[Mirrors] npmRegistry: ignored (ftp://***@host/x/) from file",
    );
  });

  it("feeds the resolved settings into appEnv's setMirrorConfig", async () => {
    const { resolveMirrorConfig, applyMirrorConfig } = await import("./mirrorConfig");
    const { getMirrorConfig } = await import("./appEnv");
    applyMirrorConfig(
      resolveMirrorConfig({
        file: {
          npmRegistry:
            "http://nexus.partner.internal:8081/repository/npm-public",
          pypiIndexUrl:
            "http://nexus.partner.internal:8081/repository/pypi-public/simple",
        },
        env: {
          NUWAX_NATIVE_TLS: "YES",
          NUWAX_INSECURE_HOSTS: "a.host,b.host:8443",
        },
      }),
    );
    const runtime = getMirrorConfig();
    expect(runtime.npmRegistry).toBe(
      "http://nexus.partner.internal:8081/repository/npm-public/",
    );
    expect(runtime.uvIndexUrl).toBe(
      "http://nexus.partner.internal:8081/repository/pypi-public/simple",
    );
    expect(runtime.nativeTls).toBe(true);
    expect(runtime.insecureHosts).toEqual(["a.host", "b.host:8443"]);
    expect(runtime.customFields).toEqual([
      "npmRegistry",
      "pypiIndexUrl",
      "nativeTls",
      "insecureHosts",
    ]);
  });

  it("replaces the runtime state wholesale: fields absent from the second apply are cleared", async () => {
    // 真实的 applyMirrorConfig（不是 spy）：残留问题只在真实函数里才看得出来。
    // 用纯函数 getMirrorEnv()（= buildMirrorEnv(getMirrorConfig())）读镜像变量，
    // 不依赖本机 resources/uv；getAppEnv() 包含镜像变量已有 dependencies.test.ts 覆盖
    const { resolveMirrorConfig, applyMirrorConfig, getResolvedMirrorConfig, summarizeMirror } =
      await import("./mirrorConfig");
    const { getMirrorEnv } = await import("./appEnv");
    const certPath = path.join(h.tmpHome, "cert.txt");
    fs.writeFileSync(certPath, "placeholder");

    // 第一步：证书三项与解释器镜像都生效
    applyMirrorConfig(
      resolveMirrorConfig({
        file: {
          pythonInstallMirror: "http://mirror.example.internal/python",
          caCertFile: certPath,
          nativeTls: true,
          insecureHosts: ["insecure.example.internal"],
        },
      }),
    );
    let env = getMirrorEnv();
    expect(env.NODE_EXTRA_CA_CERTS).toBe(certPath);
    expect(env.UV_NATIVE_TLS).toBe("1");
    expect(env.UV_INSECURE_HOST).toBe("insecure.example.internal");
    expect(env.UV_PYTHON_INSTALL_MIRROR).toBe("http://mirror.example.internal/python");

    // 第二步：这些字段都不再出现。整层替换：上一次生效的值不能残留
    applyMirrorConfig(
      resolveMirrorConfig({
        env: { NUWAX_NPM_REGISTRY: "https://env.example.com/npm/" },
      }),
    );
    env = getMirrorEnv();
    expect(env.NODE_EXTRA_CA_CERTS).toBeUndefined();
    expect(env.UV_NATIVE_TLS).toBeUndefined();
    expect(env.UV_INSECURE_HOST).toBeUndefined();
    expect(env.UV_PYTHON_INSTALL_MIRROR).toBeUndefined();
    // 与 getResolvedMirrorConfig 的摘要一致（npm 自定义、PyPI 预设）
    const summary = summarizeMirror(getResolvedMirrorConfig());
    expect(env.NPM_CONFIG_REGISTRY).toBe(summary.npmRegistry);
    expect(env.UV_DEFAULT_INDEX).toBe(summary.pypiIndexUrl);
  });

  it("keeps whitespace-padded addresses redacted in the effective log, problems and summary", async () => {
    const { resolveMirrorConfig, applyMirrorConfig, summarizeMirror } =
      await import("./mirrorConfig");
    const log = (await import("electron-log")).default;
    const logInfo = vi.mocked(log.info);
    const logWarn = vi.mocked(log.warn);
    const resolved = applyMirrorConfig(
      resolveMirrorConfig({
        file: {
          // 带空白的合法地址：已按去空白值存储，脱敏正则能锚到 scheme
          npmRegistry: " http://user:secret@nexus.partner.internal:8081/repository/npm-public",
          pypiIndexUrl: "\thttps://user:secret@host/simple",
        },
        env: { NUWAX_NPM_REGISTRY: " ftp://user:secret@host/x/" },
      }),
    );
    // 生效日志与问题行里都没有密码
    for (const call of logInfo.mock.calls) {
      expect(String(call[0])).not.toContain("secret");
    }
    expect(logWarn).toHaveBeenCalledWith(
      "[Mirrors] npmRegistry: ignored ( ftp://***@host/x/) from env",
    );
    expect(JSON.stringify(logWarn.mock.calls)).not.toContain("secret");
    // 摘要同样脱敏
    const summary = summarizeMirror(resolved);
    expect(summary.npmRegistry).toBe(
      "http://***@nexus.partner.internal:8081/repository/npm-public/",
    );
    expect(summary.pypiIndexUrl).toBe("https://***@host/simple");
    expect(JSON.stringify(summary)).not.toContain("secret");
  });

  it("keeps an @-carrying password out of the effective log and the summary", async () => {
    // 密码里带未编码的 @（user:prefix@secret@host）：凭据段是 authority 里最后
    // 一个 @ 之前的全部内容。校验不去凭据（存原地址），生效日志与 mirror:get
    // 的摘要（summarizeMirror）都不得带出账号密码
    const { resolveMirrorConfig, applyMirrorConfig, summarizeMirror } =
      await import("./mirrorConfig");
    const log = (await import("electron-log")).default;
    const raw = "https://user:prefix@secret@host/repository/npm-public/";
    const resolved = applyMirrorConfig(
      resolveMirrorConfig({ file: { npmRegistry: raw } }),
    );
    // 存下来的值是原地址（npm 地址只补末尾斜杠，这里本来就有）
    expect(resolved.settings.npmRegistry).toBe(raw);
    for (const call of vi.mocked(log.info).mock.calls) {
      expect(String(call[0])).not.toContain("prefix");
      expect(String(call[0])).not.toContain("secret");
    }
    const summary = summarizeMirror(resolved);
    expect(summary.npmRegistry).toBe("https://***@host/repository/npm-public/");
    expect(JSON.stringify(summary)).not.toContain("prefix");
    expect(JSON.stringify(summary)).not.toContain("secret");
  });

  it("redacts every array item when a non-string value reaches the effective log and problems", async () => {
    // 字段写成数组被校验拒掉：问题行经 applyMirrorConfig 进 warn 日志、
    // 经 summarizeMirror 回给设置页，每一项的凭据都不得出现
    const { resolveMirrorConfig, applyMirrorConfig, summarizeMirror } =
      await import("./mirrorConfig");
    const log = (await import("electron-log")).default;
    const resolved = applyMirrorConfig(
      resolveMirrorConfig({
        file: {
          pypiIndexUrl: [
            "https://alice:secret1@host/simple",
            "https://bob:secret2@host/simple",
          ],
        },
      }),
    );
    expect(log.warn).toHaveBeenCalledWith(
      "[Mirrors] pypiIndexUrl: ignored (https://***@host/simple,https://***@host/simple) from file",
    );
    for (const call of vi.mocked(log.warn).mock.calls) {
      expect(String(call[0])).not.toContain("secret1");
      expect(String(call[0])).not.toContain("secret2");
    }
    for (const problem of summarizeMirror(resolved).problems) {
      expect(problem).not.toContain("secret1");
      expect(problem).not.toContain("secret2");
    }
  });

  it("returns the applied config from getResolvedMirrorConfig", async () => {
    const { resolveMirrorConfig, applyMirrorConfig, getResolvedMirrorConfig } =
      await import("./mirrorConfig");
    const resolved = applyMirrorConfig(
      resolveMirrorConfig({
        env: { NUWAX_NPM_REGISTRY: "https://env.example/npm/" },
      }),
    );
    expect(getResolvedMirrorConfig()).toBe(resolved);
  });

  it("falls back to a fresh read when nothing has been applied", async () => {
    // 兜底读一遍文件与环境变量（进程环境里不得残留 NUWAX_* 变量干扰）
    const { MIRROR_ENV_VARS, getResolvedMirrorConfig } = await import(
      "./mirrorConfig"
    );
    const saved: Record<string, string | undefined> = {};
    for (const name of Object.values(MIRROR_ENV_VARS)) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    try {
      fs.writeFileSync(
        mirrorFilePath(),
        JSON.stringify({ pypiIndexUrl: "https://pypi.example/simple/" }),
        "utf-8",
      );
      const resolved = getResolvedMirrorConfig();
      expect(resolved.settings.pypiIndexUrl).toBe("https://pypi.example/simple/");
      expect(resolved.sources.pypiIndexUrl).toBe("file");
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe("summarizeMirror", () => {
  it("redacts URLs, passes sources through and omits presets", async () => {
    const { resolveMirrorConfig, summarizeMirror } = await import("./mirrorConfig");
    const resolved = resolveMirrorConfig({
      env: {
        NUWAX_NPM_REGISTRY: "http://user:secret@host/npm",
        NUWAX_PYPI_INDEX_URL: "http://user:secret@host/simple",
      },
    });
    const summary = summarizeMirror(resolved);
    expect(summary.pypiIndexUrl).toBe("http://***@host/simple");
    expect(summary.npmRegistry).toBe("http://***@host/npm/");
    expect(summary.sources).toEqual({ npmRegistry: "env", pypiIndexUrl: "env" });
    expect(summary.probe).toBeNull();
    // presets 由调用方补，摘要对象里不得有这个键
    expect("presets" in summary).toBe(false);
    expect(JSON.stringify(summary)).not.toContain("secret");
  });
});
