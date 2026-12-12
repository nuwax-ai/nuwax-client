import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { EventEmitter } from "node:events";
import { execFile, spawn, type ChildProcess } from "child_process";
import { copyDirReplacing } from "../../utils/atomicDirCopy";
import {
  getBundledOpencodePlugin,
  type BundledOpencodePlugin,
} from "../../system/bundledRuntime";

const mockAppData = path.join(
  os.tmpdir(),
  `nuwaclaw-opencode-plugin-share-${process.pid}`,
);
const mockResources = path.join(mockAppData, "resources");
const bundledPluginDir = path.join(mockResources, "opencode-plugin");

// 走 npm 的用例断言 spawn 有没有被调用；真机器上跑 npm 的路径全部用假子进程
vi.mock("child_process", () => ({ spawn: vi.fn(), execFile: vi.fn() }));

// 日志走 mock：真实 electron-log 的 console transport 会把 warn 连同堆栈
// 打进测试输出（stderr），基线输出应保持干净
vi.mock("electron-log", () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// 复制默认走真实实现（vi.importActual），只有特定用例把它覆盖成拒绝/空操作
vi.mock("../../utils/atomicDirCopy", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../utils/atomicDirCopy")>();
  return { copyDirReplacing: vi.fn(actual.copyDirReplacing) };
});

vi.mock("../../system/appPaths", () => ({
  getAppDataDir: () => mockAppData,
  getResourcesPath: () => mockResources,
}));

// getBundledOpencodePlugin 可按用例改写（预检通过而任务体里随包失效的场景）；
// 默认走真实实现（读 mockResources 夹具）
vi.mock("../../system/bundledRuntime", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../system/bundledRuntime")>();
  return {
    ...actual,
    getBundledOpencodePlugin: vi.fn(actual.getBundledOpencodePlugin),
  };
});

vi.mock("../../system/appEnv", () => ({
  getAppEnv: () => ({ PATH: process.env.PATH || "" }),
}));

const mockIsWindows = vi.fn(() => false);
vi.mock("../../system/shellEnv", () => ({
  isWindows: () => mockIsWindows(),
}));

import {
  sanitizeVersionSegment,
  getSharedOpencodePluginDir,
  getSharedOpencodePluginRoot,
  ensureSharedOpencodePlugin,
  warmSharedOpencodePlugin,
  linkSharedOpencodePluginNodeModules,
  resolveOpencodePluginVersion,
} from "./opencodePluginShare";

const mockSpawn = vi.mocked(spawn);
const mockExecFile = vi.mocked(execFile);
const mockCopyDirReplacing = vi.mocked(copyDirReplacing);
const mockGetBundled = vi.mocked(getBundledOpencodePlugin);
// 工厂在首次 import 时把默认实现设成真实实现，这里取一份用于每条用例恢复
// （vi.importActual 不能在模块顶层用）
const realCopyDirReplacing = mockCopyDirReplacing.getMockImplementation() as
  | typeof copyDirReplacing
  | undefined;
const realGetBundledOpencodePlugin =
  mockGetBundled.getMockImplementation() as
    | (() => BundledOpencodePlugin | null)
    | undefined;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 走 npm 的用例：假子进程在下一次事件循环以退出码 1 触发 close */
function fakeFailingNpmChild(): ChildProcess {
  const proc = new EventEmitter() as unknown as ChildProcess;
  // pid 在 ChildProcess 类型上是只读属性，假子进程用 Object.assign 写入
  Object.assign(proc, { pid: 12345 });
  proc.stderr = new EventEmitter() as unknown as NonNullable<
    ChildProcess["stderr"]
  >;
  proc.stdin = new EventEmitter() as unknown as NonNullable<
    ChildProcess["stdin"]
  >;
  setImmediate(() => {
    proc.emit("close", 1);
  });
  return proc;
}

/** 随包插件夹具：getBundledOpencodePlugin 要求 .version 与 package.json 都在 */
function writeBundledPluginFixture(version: string): void {
  const nmPlugin = path.join(
    bundledPluginDir,
    "node_modules",
    "@opencode-ai",
    "plugin",
  );
  fs.mkdirSync(nmPlugin, { recursive: true });
  fs.writeFileSync(path.join(bundledPluginDir, ".version"), `${version}\n`);
  fs.writeFileSync(
    path.join(bundledPluginDir, "package.json"),
    JSON.stringify({
      name: "nuwax-bundled-opencode-plugin",
      private: true,
      dependencies: { "@opencode-ai/plugin": version },
      version,
    }),
  );
  fs.writeFileSync(
    path.join(nmPlugin, "index.js"),
    "module.exports={plugin:true}\n",
  );
}

/** 共享目录里随包复制的标志性文件 */
function sharedPluginIndexJs(version: string): string {
  return path.join(
    getSharedOpencodePluginDir(version),
    "node_modules",
    "@opencode-ai",
    "plugin",
    "index.js",
  );
}

describe("opencodePluginShare", () => {
  beforeEach(() => {
    mockIsWindows.mockReturnValue(false);
    fs.mkdirSync(path.join(mockResources, "nuwaxcode"), { recursive: true });
    fs.writeFileSync(
      path.join(mockResources, "nuwaxcode", ".version"),
      "1.17.5\n",
    );
    writeBundledPluginFixture("1.17.5");
    mockSpawn.mockReset();
    mockExecFile.mockReset();
    mockCopyDirReplacing.mockReset();
    mockCopyDirReplacing.mockImplementation((src, dest, options) =>
      realCopyDirReplacing!(src, dest, options),
    );
    mockGetBundled.mockReset();
    mockGetBundled.mockImplementation(() => realGetBundledOpencodePlugin!());
  });

  afterEach(() => {
    if (fs.existsSync(mockAppData)) {
      fs.rmSync(mockAppData, { recursive: true, force: true });
    }
  });

  it("sanitizeVersionSegment blocks path traversal", () => {
    expect(sanitizeVersionSegment("1.17.5")).toBe("1.17.5");
    expect(sanitizeVersionSegment("../evil")).toBe("__evil");
  });

  it("resolveOpencodePluginVersion reads bundled .version", () => {
    expect(resolveOpencodePluginVersion()).toBe("1.17.5");
  });

  it("links with dir symlink on Unix and preserves package.json", () => {
    const version = "1.17.5";
    const sharedDir = getSharedOpencodePluginDir(version);
    const sharedNm = path.join(
      sharedDir,
      "node_modules",
      "@opencode-ai",
      "plugin",
    );
    fs.mkdirSync(sharedNm, { recursive: true });
    fs.writeFileSync(path.join(sharedNm, "index.js"), "module.exports={}");

    const home = path.join(mockAppData, "run", "home-unix");
    const result = linkSharedOpencodePluginNodeModules(home, sharedDir);

    expect(result.ok).toBe(true);
    expect(result.linkType).toBe("dir");
    const linkPath = path.join(home, ".config", "opencode", "node_modules");
    expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(
      fs.existsSync(path.join(linkPath, "@opencode-ai", "plugin", "index.js")),
    ).toBe(true);
    const pkg = JSON.parse(
      fs.readFileSync(
        path.join(home, ".config", "opencode", "package.json"),
        "utf-8",
      ),
    );
    expect(pkg.dependencies["@opencode-ai/plugin"]).toBe(version);
  });

  it("uses junction type on Windows", () => {
    mockIsWindows.mockReturnValue(true);
    const version = "1.17.5";
    const sharedDir = getSharedOpencodePluginDir(version);
    const sharedNm = path.join(
      sharedDir,
      "node_modules",
      "@opencode-ai",
      "plugin",
    );
    fs.mkdirSync(sharedNm, { recursive: true });
    fs.writeFileSync(path.join(sharedNm, "index.js"), "ok");

    const home = path.join(mockAppData, "run", "home-win");
    const result = linkSharedOpencodePluginNodeModules(home, sharedDir);

    // Node：非 Windows 上 type=junction 等价于 dir symlink，仍应成功
    expect(result.ok).toBe(true);
    expect(result.linkType).toBe("junction");
    const linkPath = path.join(home, ".config", "opencode", "node_modules");
    expect(
      fs.existsSync(path.join(linkPath, "@opencode-ai", "plugin", "index.js")),
    ).toBe(true);
  });

  it("replaces real node_modules directory with link", () => {
    const version = "1.17.5";
    const sharedDir = getSharedOpencodePluginDir(version);
    const sharedNm = path.join(
      sharedDir,
      "node_modules",
      "@opencode-ai",
      "plugin",
    );
    fs.mkdirSync(sharedNm, { recursive: true });
    fs.writeFileSync(path.join(sharedNm, "index.js"), "shared");

    const home = path.join(mockAppData, "run", "home-replace");
    const linkPath = path.join(home, ".config", "opencode", "node_modules");
    fs.mkdirSync(linkPath, { recursive: true });
    fs.writeFileSync(path.join(linkPath, "legacy.js"), "old-copy");

    const result = linkSharedOpencodePluginNodeModules(home, sharedDir);
    expect(result.ok).toBe(true);
    expect(fs.existsSync(path.join(linkPath, "legacy.js"))).toBe(false);
    expect(
      fs.existsSync(path.join(linkPath, "@opencode-ai", "plugin", "index.js")),
    ).toBe(true);
  });

  it("is idempotent when already linked to shared", () => {
    const version = "1.17.5";
    const sharedDir = getSharedOpencodePluginDir(version);
    const sharedNmRoot = path.join(sharedDir, "node_modules");
    const sharedNm = path.join(sharedNmRoot, "@opencode-ai", "plugin");
    fs.mkdirSync(sharedNm, { recursive: true });
    fs.writeFileSync(path.join(sharedNm, "index.js"), "shared");

    const home = path.join(mockAppData, "run", "home-idemp");
    const first = linkSharedOpencodePluginNodeModules(home, sharedDir);
    const second = linkSharedOpencodePluginNodeModules(home, sharedDir);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second.skipped).toBe(true);
  });

  describe("bundled-first install", () => {
    it("copies from the bundled dir when versions match (no npm)", async () => {
      const ensured = await ensureSharedOpencodePlugin("1.17.5");
      expect(ensured.ok).toBe(true);
      expect(fs.readFileSync(sharedPluginIndexJs("1.17.5"), "utf-8")).toBe(
        "module.exports={plugin:true}\n",
      );
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it("falls back to npm install when the bundled version differs", async () => {
      mockSpawn.mockImplementation(() => fakeFailingNpmChild());
      fs.writeFileSync(path.join(bundledPluginDir, ".version"), "1.17.4\n");
      const ensured = await ensureSharedOpencodePlugin("1.17.5");
      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(ensured.ok).toBe(false);
    });

    it("falls back to npm install when the bundled copy fails", async () => {
      mockSpawn.mockImplementation(() => fakeFailingNpmChild());
      mockCopyDirReplacing.mockRejectedValue(new Error("bundled copy boom"));
      const ensured = await ensureSharedOpencodePlugin("1.17.5");
      expect(ensured.ok).toBe(false);
      expect(mockSpawn).toHaveBeenCalledTimes(1);
      // 拒绝的复制不该在共享目录旁留下暂存/让位残留
      const residue = fs
        .readdirSync(getSharedOpencodePluginRoot())
        .filter((n) => /\.1\.17\.5\.(new|old)-/.test(n));
      expect(residue).toEqual([]);
    });

    it("shares a single in-flight copy between concurrent ensure calls", async () => {
      mockCopyDirReplacing.mockImplementationOnce(async (src, dest, options) => {
        await delay(50);
        return realCopyDirReplacing!(src, dest, options);
      });
      const [first, second] = await Promise.all([
        ensureSharedOpencodePlugin("1.17.5"),
        ensureSharedOpencodePlugin("1.17.5"),
      ]);
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      expect(mockCopyDirReplacing).toHaveBeenCalledTimes(1);
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it("warms the shared dir from the bundled dir without npm", async () => {
      const warmed = await warmSharedOpencodePlugin();
      expect(warmed).toBe(true);
      expect(fs.existsSync(sharedPluginIndexJs("1.17.5"))).toBe(true);
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it("returns false from warm when the bundled dir is missing", async () => {
      fs.rmSync(bundledPluginDir, { recursive: true, force: true });
      const warmed = await warmSharedOpencodePlugin();
      expect(warmed).toBe(false);
    });

    it("预检通过而任务体里随包失效：warm 返回 false，不碰 npm（不变量在任务体内）", async () => {
      // getBundledOpencodePlugin 第一次调用（warm 的预检）返回版本匹配的
      // 随包、第二次（任务体里）返回 null——任务体不能依赖调用方的预检
      mockGetBundled.mockImplementationOnce(() =>
        realGetBundledOpencodePlugin!(),
      );
      mockGetBundled.mockImplementation(() => null);

      const warmed = await warmSharedOpencodePlugin();

      expect(warmed).toBe(false);
      // warm 只复制、不回落 npm：npm 安装没有被调用
      expect(mockSpawn).not.toHaveBeenCalled();
      // 也不该有 npm 安装任务留下的 package.json / 共享目录
      expect(
        fs.existsSync(path.join(getSharedOpencodePluginDir("1.17.5"))),
      ).toBe(false);
    });

    it("共享目录已就绪时 ensure 直接返回就绪：不复制、不跑 npm（P1 热路径）", async () => {
      const sharedDir = getSharedOpencodePluginDir("1.17.5");
      fs.mkdirSync(path.dirname(sharedPluginIndexJs("1.17.5")), {
        recursive: true,
      });
      fs.writeFileSync(sharedPluginIndexJs("1.17.5"), "already ready\n");

      const ensured = await ensureSharedOpencodePlugin("1.17.5");

      expect(ensured.ok).toBe(true);
      expect(ensured.sharedDir).toBe(sharedDir);
      expect(mockCopyDirReplacing).not.toHaveBeenCalled();
      expect(mockSpawn).not.toHaveBeenCalled();
      // 已就绪的原内容原样保留
      expect(fs.readFileSync(sharedPluginIndexJs("1.17.5"), "utf-8")).toBe(
        "already ready\n",
      );
    });

    it("引擎版本取不到时 warm 不起任务：返回 false、不复制、不跑 npm", async () => {
      fs.rmSync(path.join(mockResources, "nuwaxcode", ".version"));

      const warmed = await warmSharedOpencodePlugin();

      expect(warmed).toBe(false);
      expect(mockCopyDirReplacing).not.toHaveBeenCalled();
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it("reuses the warm-up's in-flight copy when a session arrives (P6)", async () => {
      mockCopyDirReplacing.mockImplementationOnce(async (src, dest, options) => {
        await delay(50);
        return realCopyDirReplacing!(src, dest, options);
      });
      const warmPromise = warmSharedOpencodePlugin();
      const ensured = await ensureSharedOpencodePlugin("1.17.5");
      const warmed = await warmPromise;
      expect(ensured.ok).toBe(true);
      expect(warmed).toBe(true);
      expect(mockCopyDirReplacing).toHaveBeenCalledTimes(1);
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it("warm failure lets ensure retry copy then fall back to npm", async () => {
      mockSpawn.mockImplementation(() => fakeFailingNpmChild());
      mockCopyDirReplacing.mockRejectedValue(new Error("bundled copy boom"));
      const warmPromise = warmSharedOpencodePlugin();
      const ensured = await ensureSharedOpencodePlugin("1.17.5");
      const warmed = await warmPromise;
      expect(warmed).toBe(false);
      expect(ensured.ok).toBe(false);
      expect(mockSpawn).toHaveBeenCalledTimes(1);
    });

    it("clears the in-flight task after failure so retry starts fresh", async () => {
      mockSpawn.mockImplementation(() => fakeFailingNpmChild());
      mockCopyDirReplacing.mockRejectedValue(new Error("bundled copy boom"));
      const first = await ensureSharedOpencodePlugin("1.17.5");
      expect(first.ok).toBe(false);
      const second = await ensureSharedOpencodePlugin("1.17.5");
      expect(second.ok).toBe(false);
      // 新任务会再试一次复制（而不是拿到上次的失败结果），npm 也各跑一次
      expect(mockCopyDirReplacing).toHaveBeenCalledTimes(2);
      expect(mockSpawn).toHaveBeenCalledTimes(2);
    });

    it("treats a no-op copy as failure: ensure falls back to npm, warm gives up", async () => {
      mockSpawn.mockImplementation(() => fakeFailingNpmChild());
      mockCopyDirReplacing.mockImplementation(async () => {});
      const ensured = await ensureSharedOpencodePlugin("1.17.5");
      expect(ensured.ok).toBe(false);
      expect(mockSpawn).toHaveBeenCalledTimes(1);
      const warmed = await warmSharedOpencodePlugin();
      expect(warmed).toBe(false);
      // warm 只复制、不回落 npm
      expect(mockSpawn).toHaveBeenCalledTimes(1);
    });
  });
});
