/**
 * 单元测试: mirror:get / mirror:check / mirror:set IPC 处理器。
 *
 * ipcMain.handle 收集处理器；../db 与外部边界 mock，绝不触碰真实 ~/.nuwax
 * 与 SQLite。校验与分层合并走真实的 validateMirrorSettings / resolveMirrorConfig /
 * summarizeMirror；读文件、生效与检测是 spy。环境变量层把 NUWAX_* 全部置空串
 * （空串按未设置），测试不随开发者本机环境漂移。
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const mocks = vi.hoisted(() => {
  const os = require("os") as typeof import("os");
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "nuwax-mirror-ipc-"));
  return {
    tmpHome,
    handlers: new Map<string, (...args: unknown[]) => unknown>(),
    resolvedGet: vi.fn(),
    readFile: vi.fn(),
    apply: vi.fn(),
    run: vi.fn(),
    last: vi.fn(),
    read: vi.fn(),
    write: vi.fn(),
    warn: vi.fn(),
    /** 模拟 SQLite settings 表（writeSetting 整体替换语义）。 */
    settings: new Map<string, unknown>(),
  };
});

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      mocks.handlers.set(channel, handler),
  },
  // appPaths 的真实实现从 app.getPath 取数据目录：指向临时目录
  app: { getPath: () => mocks.tmpHome },
}));

vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: mocks.warn, error: vi.fn(), debug: vi.fn() },
}));

vi.mock("../db", () => ({
  getDb: () => null,
  readSetting: (key: string) => mocks.read(key),
  writeSetting: (key: string, value: unknown) => mocks.write(key, value),
}));

// 数据目录指向临时目录（真实 mirrorConfig 经 importActual 加载时不会碰真实目录）
vi.mock("../services/system/appPaths", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  getAppDataDir: () => mocks.tmpHome,
}));

// 校验、分层合并与摘要用真实实现；读文件、生效、当前生效配置是 spy
vi.mock("../services/system/mirrorConfig", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  getResolvedMirrorConfig: mocks.resolvedGet,
  readMirrorFile: mocks.readFile,
  applyMirrorConfig: mocks.apply,
}));

vi.mock("../services/system/mirrorProbe", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  runMirrorProbe: mocks.run,
  getLastMirrorProbe: mocks.last,
}));

// 只透出 MIRROR_PRESETS：真实模块经 appEnv 引用（跳过 dependencies 的重依赖链）
vi.mock("../services/system/dependencies", async () => {
  const { MIRROR_PRESETS } = await import("../services/system/appEnv");
  return { MIRROR_PRESETS };
});

vi.mock("../services/hostActivity", () => ({
  DORMANCY_SETTING_KEY: "nuwax.dormancy",
  refreshHostActivity: vi.fn(),
}));
vi.mock("../bootstrap/quickInit", () => ({ readQuickInitConfig: vi.fn() }));
vi.mock("../features", () => ({
  refreshDesktopBrowserWindows: vi.fn(),
  refreshDesktopBrowserAgentPreference: vi.fn(),
  notifyCapturePreferencesChanged: vi.fn(),
  saveCaptureShortcutPreference: vi.fn(),
}));

import { registerSettingsHandlers } from "./settingsHandlers";

const NUWAX_ENV_VARS = [
  "NUWAX_NPM_REGISTRY",
  "NUWAX_PYPI_INDEX_URL",
  "NUWAX_PYTHON_INSTALL_MIRROR",
  "NUWAX_CA_CERT_FILE",
  "NUWAX_NATIVE_TLS",
  "NUWAX_INSECURE_HOSTS",
];

afterAll(() => {
  fs.rmSync(mocks.tmpHome, { recursive: true, force: true });
});

beforeEach(() => {
  mocks.handlers.clear();
  mocks.settings.clear();
  mocks.resolvedGet.mockReset();
  mocks.readFile.mockReset().mockReturnValue({ problems: [] });
  mocks.apply.mockReset();
  mocks.run.mockReset();
  mocks.last.mockReset();
  mocks.warn.mockClear();
  mocks.read.mockReset().mockImplementation((key: string) => mocks.settings.get(key) ?? null);
  mocks.write
    .mockReset()
    .mockImplementation((key: string, value: unknown) => {
      mocks.settings.set(key, value);
      return true;
    });
  for (const name of NUWAX_ENV_VARS) vi.stubEnv(name, "");
  registerSettingsHandlers();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("mirror:get", () => {
  it("返回摘要（含来源与地址）+ 预设 + 最近检测结果", async () => {
    const { MIRROR_PRESETS } = await import("../services/system/appEnv");
    mocks.resolvedGet.mockReturnValue({
      settings: {
        npmRegistry: "https://registry.example.com/npm/",
        pypiIndexUrl: "https://pypi.example.com/simple/",
      },
      sources: { npmRegistry: "file", pypiIndexUrl: "env" },
      problems: ["mirrors.json: ignored (not valid JSON) from file"],
    });
    const lastProbe = [
      {
        field: "npmRegistry",
        url: "https://registry.example.com/npm/",
        status: "ok",
        detail: "HTTP 200",
        ms: 12,
      },
    ] as const;
    mocks.last.mockReturnValue(lastProbe);

    const result = (await mocks.handlers.get("mirror:get")!()) as Record<
      string,
      unknown
    >;

    expect(result).toEqual({
      npmRegistry: "https://registry.example.com/npm/",
      pypiIndexUrl: "https://pypi.example.com/simple/",
      sources: { npmRegistry: "file", pypiIndexUrl: "env" },
      problems: ["mirrors.json: ignored (not valid JSON) from file"],
      presets: MIRROR_PRESETS,
      probe: lastProbe,
    });
    // 最近检测结果与预设是同一份引用，渲染层不再复制
    expect(result.probe).toBe(lastProbe);
    expect(result.presets).toBe(MIRROR_PRESETS);
  });
});

describe("mirror:check", () => {
  it("成功返回 results", async () => {
    const results = [
      {
        field: "pypiIndexUrl",
        url: "https://pypi.example.com/simple/",
        status: "auth_required",
        detail: "HTTP 401",
        ms: 5,
      },
    ];
    mocks.run.mockResolvedValue(results);
    await expect(
      mocks.handlers.get("mirror:check")!(),
    ).resolves.toEqual({ success: true, results });
  });

  it("抛错不外抛，返回 success:false 与错误文本", async () => {
    mocks.run.mockRejectedValue(new Error("probe failed"));
    await expect(
      mocks.handlers.get("mirror:check")!(),
    ).resolves.toEqual({
      success: false,
      error: expect.stringContaining("probe failed"),
    });
  });
});

describe("mirror:set", () => {
  it("合法入参存进 SQLite 整层替换，随后重新生效（sqlite 层即刚写入的值）", async () => {
    // 旧对象不与新值合并：整层被替换
    mocks.settings.set("mirror_config", {
      npmRegistry: "https://old.example.com/npm/",
      insecureHosts: ["old.example.com"],
    });
    const result = (await mocks.handlers.get("mirror:set")!(
      {},
      {
        npmRegistry: "https://registry.example.com/npm",
        pypiIndexUrl: "https://pypi.example.com/simple",
      },
    )) as { success: boolean; error?: string };

    expect(result).toEqual({ success: true });
    expect(mocks.write).toHaveBeenCalledTimes(1);
    expect(mocks.write).toHaveBeenCalledWith("mirror_config", {
      npmRegistry: "https://registry.example.com/npm/",
      pypiIndexUrl: "https://pypi.example.com/simple",
    });
    expect(mocks.apply).toHaveBeenCalledTimes(1);
    const applied = mocks.apply.mock.calls[0][0] as {
      settings: Record<string, unknown>;
      sources: Record<string, string>;
    };
    expect(applied.settings.npmRegistry).toBe("https://registry.example.com/npm/");
    expect(applied.settings.pypiIndexUrl).toBe("https://pypi.example.com/simple");
    expect(applied.sources).toEqual({
      npmRegistry: "sqlite",
      pypiIndexUrl: "sqlite",
    });
  });

  it("部分不合法只存合法值，返回 success:false 且 error 含问题行", async () => {
    const result = (await mocks.handlers.get("mirror:set")!(
      {},
      {
        npmRegistry: "https://registry.example.com/npm",
        pypiIndexUrl: "not a url",
      },
    )) as { success: boolean; error?: string };

    expect(result.success).toBe(false);
    expect(result.error).toContain("pypiIndexUrl");
    expect(mocks.write).toHaveBeenCalledTimes(1);
    expect(mocks.write).toHaveBeenCalledWith("mirror_config", {
      npmRegistry: "https://registry.example.com/npm/",
    });
    expect(mocks.apply).toHaveBeenCalledTimes(1);
    expect(mocks.apply.mock.calls[0][0].sources).toEqual({
      npmRegistry: "sqlite",
    });
  });

  // 空对象没有问题行：success 仍为 true，只是合法值为空不写库、不重新生效
  it.each([
    ["入参不是对象", "not-a-config", false],
    ["全不合法", { pypiIndexUrl: "::nope::" }, false],
    ["入参为空对象", {}, true],
  ])("%s：不写库、不重新生效，success 按问题数", async (_, input, success) => {
    const result = (await mocks.handlers.get("mirror:set")!(
      {},
      input,
    )) as { success: boolean; error?: string };

    expect(result.success).toBe(success);
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it("writeSetting 抛错时不重新生效，返回 success:false 与错误文本", async () => {
    mocks.write.mockImplementationOnce(() => {
      throw new Error("write failed");
    });
    const result = (await mocks.handlers.get("mirror:set")!(
      {},
      { npmRegistry: "https://registry.example.com/npm" },
    )) as { success: boolean; error?: string };

    expect(result.success).toBe(false);
    expect(result.error).toContain("write failed");
    expect(mocks.write).toHaveBeenCalledTimes(1);
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it("writeSetting 返回 false（数据库未打开）时按失败处理，不重新生效", async () => {
    // writeSetting 在 db 未打开时返回 false 而不抛：不能当成写成功
    mocks.write.mockImplementationOnce(() => false);
    const result = (await mocks.handlers.get("mirror:set")!(
      {},
      { npmRegistry: "https://registry.example.com/npm" },
    )) as { success: boolean; error?: string };

    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
    expect(mocks.write).toHaveBeenCalledTimes(1);
    expect(mocks.apply).not.toHaveBeenCalled();
  });
});
