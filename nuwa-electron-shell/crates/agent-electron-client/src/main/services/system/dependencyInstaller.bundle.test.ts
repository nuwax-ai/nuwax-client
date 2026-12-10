/**
 * 单元测试: dependencyInstaller 的 pnpm 随包分支
 *
 * specs/intranet-offline-runtime-bundles.md Q1–Q3：要装的 pnpm 版本与随包一致时，
 * 从 resources/pnpm 复制包目录与 .bin 垫片（不执行 npm）；不满足条件、复制失败
 * 或复核不过都回落 npm。用真实临时目录搭夹具，走真实 installNpmPackage 队列。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "child_process";
import { copyDirReplacing } from "../utils/atomicDirCopy";

let dataDir = "";
let resourcesDir = "";

// 走 npm 的用例断言 spawn 有没有被调用；真机器上跑 npm 的路径全部用假子进程
// （退出码 1，立即 close），runNpmInstall 直接解析为失败，不会真的联网装包
vi.mock("child_process", () => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
  execFileSync: vi.fn(),
  execSync: vi.fn(),
}));

// 真实 electron-log 的 console transport 会把 warn 连同堆栈打进测试输出
vi.mock("electron-log", () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(() => "/mock/home"),
    isPackaged: false,
    getAppPath: vi.fn(() => process.cwd()),
    getLocale: vi.fn(() => "zh-CN"),
    getVersion: vi.fn(() => "9.9.9"),
  },
}));

vi.mock("./appPaths", () => ({
  getAppDataDir: () => dataDir,
  getAppBinDir: () => path.join(dataDir, "bin"),
  getAppNodeModules: () => path.join(dataDir, "node_modules"),
  getResourcesPath: () => resourcesDir,
}));

vi.mock("./appEnv", () => ({
  getAppEnv: () => ({ PATH: process.env.PATH || "" }),
}));

const mockIsWindows = vi.fn(() => false);
vi.mock("./shellEnv", () => ({
  isWindows: () => mockIsWindows(),
}));

// 复制默认走真实实现（vi.importActual），只有特定用例把它覆盖成拒绝/空操作
vi.mock("../utils/atomicDirCopy", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../utils/atomicDirCopy")>();
  return { copyDirReplacing: vi.fn(actual.copyDirReplacing) };
});

import { installNpmPackage } from "./dependencyInstaller";

const mockSpawn = vi.mocked(spawn);
const mockCopyDirReplacing = vi.mocked(copyDirReplacing);
// 工厂在首次 import 时把默认实现设成真实实现，这里取一份用于每条用例恢复
// （vi.importActual 不能在模块顶层用）
const realCopyDirReplacing = mockCopyDirReplacing.getMockImplementation() as
  | typeof copyDirReplacing
  | undefined;

/** npm 回落用例：假子进程在下一次事件循环以退出码 1 触发 close */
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

/** 随包夹具：resources/pnpm/node_modules/pnpm + .bin/pnpm 相对符号链接 */
function writeBundledPnpmFixture(): void {
  const bundledNm = path.join(resourcesDir, "pnpm", "node_modules");
  const nmPnpm = path.join(bundledNm, "pnpm");
  fs.mkdirSync(path.join(nmPnpm, "bin"), { recursive: true });
  fs.writeFileSync(
    path.join(nmPnpm, "package.json"),
    JSON.stringify({ name: "pnpm", version: "10.30.3" }),
  );
  fs.writeFileSync(path.join(nmPnpm, "bin", "pnpm.cjs"), "// pnpm bin\n");
  const binDir = path.join(bundledNm, ".bin");
  fs.mkdirSync(binDir, { recursive: true });
  // npm 在类 Unix 上生成的形态：指向包内 bin 的相对符号链接
  fs.symlinkSync("../pnpm/bin/pnpm.cjs", path.join(binDir, "pnpm"), "file");
}

/** 数据目录现存的 package.json（npm 之前 --save 写入的形态） */
function writeDataDirPackageJson(
  pkg: Record<string, unknown> = {
    name: "nuwax",
    private: true,
    dependencies: { other: "^1.0.0" },
  },
): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, "package.json"),
    JSON.stringify(pkg, null, 2),
  );
}

function readDataDirPackageJson(): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(dataDir, "package.json"), "utf-8"),
  );
}

describe("dependencyInstaller / bundled pnpm", () => {
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dep-installer-data-"));
    resourcesDir = fs.mkdtempSync(path.join(os.tmpdir(), "dep-installer-res-"));
    mockIsWindows.mockReturnValue(false);
    mockSpawn.mockReset();
    mockSpawn.mockImplementation(() => fakeFailingNpmChild());
    mockCopyDirReplacing.mockReset();
    mockCopyDirReplacing.mockImplementation((src, dest, options) =>
      realCopyDirReplacing!(src, dest, options),
    );
    delete process.env.NUWAX_DISABLE_BUNDLED_RUNTIME;
  });

  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(resourcesDir, { recursive: true, force: true });
    dataDir = "";
    resourcesDir = "";
    delete process.env.NUWAX_DISABLE_BUNDLED_RUNTIME;
  });

  it("随包命中：复制不执行 npm，垫片仍是相对符号链接，依赖写入 package.json", async () => {
    writeBundledPnpmFixture();
    const result = await installNpmPackage("pnpm", { version: "10.30.3" });

    expect(result.success).toBe(true);
    expect(result.version).toBe("10.30.3");
    expect(result.binPath).toBeTruthy();
    expect(mockSpawn).not.toHaveBeenCalled();

    // 复制出来的 .bin/pnpm 仍是符号链接，目标仍是包内相对路径
    const binLink = path.join(dataDir, "node_modules", ".bin", "pnpm");
    expect(fs.lstatSync(binLink).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(binLink)).toBe("../pnpm/bin/pnpm.cjs");
    // package.json 的 dependencies 里补了 pnpm（其余字段不动）
    const pkg = readDataDirPackageJson();
    expect((pkg.dependencies as Record<string, string>).pnpm).toBe(
      "^10.30.3",
    );
  });

  it("写入 dependencies 时保留 package.json 的其他字段与其他依赖项", async () => {
    writeBundledPnpmFixture();
    writeDataDirPackageJson();
    await installNpmPackage("pnpm", { version: "10.30.3" });

    const pkg = readDataDirPackageJson();
    expect(pkg.name).toBe("nuwax");
    expect(pkg.private).toBe(true);
    const deps = pkg.dependencies as Record<string, string>;
    expect(deps.other).toBe("^1.0.0");
    expect(deps.pnpm).toBe("^10.30.3");
  });

  it("要装的版本与随包不同时回落 npm", async () => {
    writeBundledPnpmFixture();
    const result = await installNpmPackage("pnpm", { version: "10.30.4" });

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(mockSpawn.mock.calls[0][1]).toContain("pnpm@10.30.4");
    // 假 npm 子进程退出码 1，回落路径整体失败（不真的装包）
    expect(result.success).toBe(false);
  });

  it("随包目录不存在时回落 npm", async () => {
    const result = await installNpmPackage("pnpm", { version: "10.30.3" });

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
  });

  it("NUWAX_DISABLE_BUNDLED_RUNTIME=1 时回落 npm", async () => {
    writeBundledPnpmFixture();
    process.env.NUWAX_DISABLE_BUNDLED_RUNTIME = "1";

    const result = await installNpmPackage("pnpm", { version: "10.30.3" });

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
  });

  it("复制抛错时回落 npm，且不留暂存目录残留", async () => {
    writeBundledPnpmFixture();
    mockCopyDirReplacing.mockRejectedValue(new Error("bundled copy boom"));

    const result = await installNpmPackage("pnpm", { version: "10.30.3" });

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    // 拒绝的复制不该在数据目录留下 .pnpm.new-/.pnpm.old- 残留
    const nodeModulesDir = path.join(dataDir, "node_modules");
    const residue = [dataDir, nodeModulesDir]
      .filter((dir) => fs.existsSync(dir))
      .flatMap((dir) => fs.readdirSync(dir))
      .filter((name) => /\.pnpm\.(new|old)-/.test(name));
    expect(residue).toEqual([]);
  });

  it("复制没抛错但复核不过（copyDirReplacing 空操作）时回落 npm", async () => {
    writeBundledPnpmFixture();
    mockCopyDirReplacing.mockImplementation(async () => {});

    const result = await installNpmPackage("pnpm", { version: "10.30.3" });

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    // 复核不过：包目录没到位，node_modules 下不该有 pnpm
    expect(
      fs.existsSync(path.join(dataDir, "node_modules", "pnpm")),
    ).toBe(false);
  });

  it("包目录换入之后垫片步骤失败：回滚删掉半成品，回落 npm 且不留 node_modules/pnpm", async () => {
    writeBundledPnpmFixture();
    // 让第 2 步（mkdir .bin）失败：数据目录的 node_modules/.bin 是普通文件，
    // mkdir({recursive}) 只容忍已存在的目录，遇文件抛 EEXIST
    const nodeModulesDir = path.join(dataDir, "node_modules");
    fs.mkdirSync(nodeModulesDir, { recursive: true });
    fs.writeFileSync(path.join(nodeModulesDir, ".bin"), "not a dir");

    const result = await installNpmPackage("pnpm", { version: "10.30.3" });

    // 回落了 npm（假子进程退出码 1 → 整体失败）
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    // 换入的包目录被回滚删掉：不会留下「有 package.json、没 .bin」的半成品
    expect(fs.existsSync(path.join(nodeModulesDir, "pnpm"))).toBe(false);
    // 数据目录 package.json 不该被写过 dependencies（第 3 步没走到）
    expect((readDataDirPackageJson().dependencies as Record<string, string>)
      ?.pnpm).toBeUndefined();
  });
});
