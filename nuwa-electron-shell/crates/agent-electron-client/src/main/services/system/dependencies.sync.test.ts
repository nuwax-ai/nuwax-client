/**
 * 单元测试: dependencies / syncInitDependencies 的失败不记状态（specs Q4）
 *
 * 安装全部成功才把 init deps 状态记为已同步；有失败不记，下次启动重试。
 * 旧实现失败也记，同一客户端版本内不再重试，内网机器 pnpm 永远装不上。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "child_process";

let dataDir = "";

// checkAllDependencies 的 uv 分支会真跑 `uv --version`：mock 成退出码 1 的
// 假子进程，测试不依赖宿主环境有没有装 uv
vi.mock("child_process", () => ({
  spawn: vi.fn(() => {
    const proc = new EventEmitter() as unknown as ChildProcess;
    // pid 在 ChildProcess 类型上是只读属性，假子进程用 Object.assign 写入
    Object.assign(proc, { pid: 23456 });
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
  }),
  execFile: vi.fn(),
  execFileSync: vi.fn(),
  execSync: vi.fn(),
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

// 失败用例会走 warn 分支；真实 electron-log 会把 warn 连同堆栈打进测试输出
vi.mock("electron-log", () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock("./dependencyInstaller", () => ({
  installNpmPackage: vi.fn(),
}));

// setInitDepsState 是本测试的观察点；其余路径 getter 指向临时目录
// （detectNpmPackage 读 getAppNodeModules，空目录 → 未安装 → 触发安装）
vi.mock("./appPaths", () => ({
  getAppDataDir: () => dataDir,
  getAppBinDir: () => path.join(dataDir, "bin"),
  getAppNodeModules: () => path.join(dataDir, "node_modules"),
  getResourcesPath: () => path.join(dataDir, "resources"),
  getInitDepsState: vi.fn(() => null),
  setInitDepsState: vi.fn(),
}));

import { syncInitDependencies, checkAllDependencies } from "./dependencies";
import { installNpmPackage } from "./dependencyInstaller";
import { setInitDepsState } from "./appPaths";

const mockInstall = vi.mocked(installNpmPackage);
const mockSetState = vi.mocked(setInitDepsState);

/**
 * 半成品夹具：node_modules/pnpm/package.json（版本与 installVersion 一致）、
 * 没有 .bin/pnpm —— installPnpmFromBundle 分步失败（杀软拦 .bin、中途退出）
 * 会留下这种「看起来已安装」的状态。
 */
function writeHalfInstalledPnpmFixture(version = "10.30.3"): void {
  const nmPnpm = path.join(dataDir, "node_modules", "pnpm");
  fs.mkdirSync(nmPnpm, { recursive: true });
  fs.writeFileSync(
    path.join(nmPnpm, "package.json"),
    JSON.stringify({ name: "pnpm", version }),
  );
}

// dataDir 必须挂在文件级：挂在某个 describe 里时，其他 describe 的用例会拿到
// 空串，夹具会按相对路径写进工作目录（crate 的 node_modules）
beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "deps-sync-"));
  vi.clearAllMocks();
});

afterEach(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  dataDir = "";
});

describe("dependencies / syncInitDependencies", () => {

  it("安装失败时不记为已同步（下次启动重试）", async () => {
    mockInstall.mockResolvedValue({ success: false, error: "npm offline" });

    const result = await syncInitDependencies();

    expect(mockSetState).not.toHaveBeenCalled();
    expect(result.updated).toEqual([]);
  });

  it("安装成功时写入 appVersion 与 packages（版本取自 app.getVersion）", async () => {
    mockInstall.mockResolvedValue({ success: true });

    await syncInitDependencies();

    expect(mockSetState).toHaveBeenCalledTimes(1);
    expect(mockSetState).toHaveBeenCalledWith({
      appVersion: "9.9.9",
      packages: { pnpm: "10.30.3" },
    });
  });

  it("安装成功时 updated 记录包名", async () => {
    mockInstall.mockResolvedValue({ success: true, version: "10.30.3" });

    const result = await syncInitDependencies();

    expect(result.updated).toEqual(["pnpm"]);
  });

  it("半成品（有 package.json、没 .bin/pnpm）仍触发安装，失败不记状态（Q4 不被半成品跳过）", async () => {
    writeHalfInstalledPnpmFixture();
    mockInstall.mockResolvedValue({ success: false, error: "npm offline" });

    const result = await syncInitDependencies();

    expect(mockInstall).toHaveBeenCalledTimes(1);
    expect(mockInstall).toHaveBeenCalledWith("pnpm", { version: "10.30.3" });
    expect(mockSetState).not.toHaveBeenCalled();
    expect(result.updated).toEqual([]);
  });

  it("半成品在随包复制可用时安装成功，状态记为已同步", async () => {
    writeHalfInstalledPnpmFixture();
    mockInstall.mockResolvedValue({ success: true, version: "10.30.3" });

    const result = await syncInitDependencies();

    expect(mockInstall).toHaveBeenCalledTimes(1);
    expect(mockSetState).toHaveBeenCalledWith({
      appVersion: "9.9.9",
      packages: { pnpm: "10.30.3" },
    });
    expect(result.updated).toEqual(["pnpm"]);
  });
});

describe("dependencies / checkAllDependencies 的启动器判据", () => {
  it("binName 已声明而启动器缺失的半成品按 missing 记（依赖页有安装入口）", async () => {
    writeHalfInstalledPnpmFixture();

    const items = await checkAllDependencies();

    const pnpmItem = items.find((item) => item.name === "pnpm");
    expect(pnpmItem?.status).toBe("missing");
    // 版本照常带出，便于展示与排查
    expect(pnpmItem?.version).toBe("10.30.3");
    expect(pnpmItem?.binPath).toBeUndefined();
  });

  it("启动器齐全的完整安装不受判据影响（仍按版本判）", async () => {
    writeHalfInstalledPnpmFixture();
    // .bin/pnpm 垫片指向包内真实存在的目标（npm 生成的形态）
    fs.mkdirSync(path.join(dataDir, "node_modules", "pnpm", "bin"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(dataDir, "node_modules", "pnpm", "bin", "pnpm.cjs"),
      "// pnpm bin\n",
    );
    fs.mkdirSync(path.join(dataDir, "node_modules", ".bin"), {
      recursive: true,
    });
    fs.symlinkSync(
      "../pnpm/bin/pnpm.cjs",
      path.join(dataDir, "node_modules", ".bin", "pnpm"),
      "file",
    );

    const items = await checkAllDependencies();

    const pnpmItem = items.find((item) => item.name === "pnpm");
    expect(pnpmItem?.status).toBe("installed");
    expect(pnpmItem?.binPath).toBeTruthy();
  });

  it("binName 未声明的依赖不受启动器判据影响（版本对即已安装）", async () => {
    writeHalfInstalledPnpmFixture();
    // 不带 binName 的依赖：只有 package.json 在、没有 .bin —— 只按版本判
    vi.doMock("./dependencyChecker", async (importOriginal) => {
      const actual =
        await importOriginal<typeof import("./dependencyChecker")>();
      return {
        ...actual,
        getSetupRequiredDependencies: () => [
          {
            name: "pnpm",
            displayName: "pnpm",
            type: "npm-local" as const,
            description: "",
            required: true,
            installVersion: "10.30.3",
          },
        ],
      };
    });
    try {
      vi.resetModules();
      const { checkAllDependencies } = await import("./dependencies");
      const items = await checkAllDependencies();
      const pnpmItem = items.find((item) => item.name === "pnpm");
      expect(pnpmItem?.status).toBe("installed");
    } finally {
      vi.doUnmock("./dependencyChecker");
      vi.resetModules();
    }
  });
});
