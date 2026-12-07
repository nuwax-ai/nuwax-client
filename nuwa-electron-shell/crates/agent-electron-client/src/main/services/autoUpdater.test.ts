/**
 * 单元测试: autoUpdater - 安装类型检测
 *
 * 测试 Windows 安装类型检测逻辑（NSIS vs MSI）
 * 通过 mock electron 和 fs 模块验证 getInstallerType() / canAutoUpdate() 的行为
 *
 * 注意: detectInstallerType 是私有函数，但 getInstallerType / canAutoUpdate 已导出
 * 每个测试重置模块缓存以清除 cachedInstallerType
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ── Mocks ──

const mockExistsSync = vi.fn((...args: unknown[]) => false);
const mockReaddirSync = vi.fn((...args: unknown[]) => [] as string[]);
const mockUnlink = vi.fn(async (..._args: unknown[]) => {});
const mockAppOnce = vi.fn();
const mockAppVersion = vi.fn(() => "0.9.4");
let lastFakeUpdater: any;
const mockPowerMonitorOn = vi.fn();
const mockNetRequest = vi.fn();
const mockUpdaterOn = vi.fn();
const mockUpdaterSetFeedURL = vi.fn();
const mockUpdaterCheckForUpdates = vi.fn();
const mockUpdaterDownloadUpdate = vi.fn();
const mockUpdaterQuitAndInstall = vi.fn();
const mockReadFileSync = vi.fn((..._args: unknown[]): string => {
  throw new Error("ENOENT");
});
const mockAppRelaunch = vi.fn();
const mockAppQuit = vi.fn();
const mockShowMessageBox = vi.fn();
const mockInstallLinuxDeb = vi.fn();
const mockScheduleLinuxDebRelaunch = vi.fn(async (..._args: unknown[]) => {});
const mockWindowsInstallPreflight = vi.fn(async (..._args: unknown[]) => {});
const mockWindowsCommit = vi.fn();
const mockWindowsCancel = vi.fn();
const mockPrepareWindowsUpdate = vi.fn(async (..._args: unknown[]) => ({ commit: mockWindowsCommit, cancel: mockWindowsCancel }));
const mockInspectWindowsUpdate = vi.fn(async (..._args: unknown[]): Promise<any> => null);
const mockPushGuestState = vi.fn();
const mockShellOpenExternal = vi.fn();
const mockShellOpenPath = vi.fn();

beforeEach(() => {
  mockWindowsCommit.mockClear();
  mockWindowsCancel.mockClear();
  mockPrepareWindowsUpdate.mockClear();
  mockInspectWindowsUpdate.mockReset().mockResolvedValue(null);
  mockAppQuit.mockClear();
  mockShellOpenPath.mockClear();
});

vi.mock("./hostActivity", () => ({ sendToMainWindowGuests: (...args: unknown[]) => mockPushGuestState(...args) }));

vi.mock("fs", () => ({
  existsSync: (...args: unknown[]) => mockExistsSync(...args),
  readdirSync: (...args: unknown[]) => mockReaddirSync(...args),
  readFileSync: (...args: unknown[]) => mockReadFileSync(...args),
  promises: { unlink: (...args: unknown[]) => mockUnlink(...args) },
}));

vi.mock("./linuxDebInstaller", () => ({
  installLinuxDeb: (...args: unknown[]) => mockInstallLinuxDeb(...args),
}));
vi.mock("./linuxDebRelaunch", () => ({
  scheduleLinuxDebRelaunch: (...args: unknown[]) => mockScheduleLinuxDebRelaunch(...args),
}));
vi.mock("./windowsInstallPreflight", () => ({
  checkWindowsInstallRuntime: (...args: unknown[]) => mockWindowsInstallPreflight(...args),
}));
vi.mock("./windowsUpdateSession", () => ({
  prepareWindowsUpdate: (...args: unknown[]) => mockPrepareWindowsUpdate(...args),
  inspectWindowsUpdate: (...args: unknown[]) => mockInspectWindowsUpdate(...args),
  windowsUpdateRoot: (directory: string) => directory + "/updates",
}));
vi.mock("./system/dependencies", () => ({ getAppEnv: () => ({ SystemRoot: "C:\\Windows" }) }));

vi.mock("electron-log", () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("electron", () => ({
  app: {
    isPackaged: true,
    getName: () => "NuwaClaw",
    getPath: (name: string) => {
      if (name === "exe")
        return "C:\\Users\\user\\AppData\\Local\\Programs\\NuwaClaw\\NuwaClaw.exe";
      if (name === "home") return "/home/u";
      return "";
    },
    getAppPath: () => "/app",
    getVersion: () => mockAppVersion(),
    once: (...args: unknown[]) => mockAppOnce(...args),
    relaunch: (...args: unknown[]) => mockAppRelaunch(...args),
    quit: (...args: unknown[]) => mockAppQuit(...args),
  },
  BrowserWindow: class {},
  shell: {
    openExternal: (...args: unknown[]) => mockShellOpenExternal(...args),
    openPath: (...args: unknown[]) => mockShellOpenPath(...args),
  },
  dialog: {
    showMessageBox: (...args: unknown[]) => mockShowMessageBox(...args),
  },
  net: {
    request: (...args: unknown[]) => mockNetRequest(...args),
  },
  powerMonitor: {
    on: (...args: unknown[]) => mockPowerMonitorOn(...args),
  },
}));

// electron-updater 走 require 直加载，vi.mock 拦不住（vitest 限制），
// 测试经 _setAutoUpdaterModuleLoaderForTest 注入下面这份 fake 模块
const fakeElectronUpdaterModule = () => ({
  autoUpdater: (lastFakeUpdater = {
    allowPrerelease: false,
    allowDowngrade: false,
    get channel() {
      return "latest";
    },
    set channel(_value: string) {
      this.allowDowngrade = true;
    },
    on: (...args: unknown[]) => mockUpdaterOn(...args),
    setFeedURL: (...args: unknown[]) => mockUpdaterSetFeedURL(...args),
    checkForUpdates: (...args: unknown[]) =>
      mockUpdaterCheckForUpdates(...args),
    downloadUpdate: (...args: unknown[]) => mockUpdaterDownloadUpdate(...args),
    quitAndInstall: (...args: unknown[]) => mockUpdaterQuitAndInstall(...args),
    autoDownload: false,
    autoInstallOnAppQuit: true,
  }),
});

vi.mock("@shared/constants", () => ({
  APP_DATA_DIR_NAME: ".nuwaclaw",
  APP_NAME_IDENTIFIER: "nuwaclaw",
  LOGS_DIR_NAME: "logs",
}));

vi.mock("../db", () => ({
  readSetting: vi.fn(),
  writeSetting: vi.fn(() => true),
}));

vi.mock("./i18n", () => ({
  t: (key: string) => key,
}));

vi.mock("./updatePlatformUtils", () => ({
  getWindowsDownloadUrl: vi.fn(),
  getMacosDownloadUrl: vi.fn(),
  getLinuxDownloadUrl: vi.fn(),
}));

// ── Helper ──

/** 重置模块缓存并重新导入，确保 cachedInstallerType 被清除 */
async function importFresh() {
  vi.resetModules();
  return import("./autoUpdater");
}

/** 重置并导入，同时注入 fake 的 electron-updater（require 路径需走加载缝） */
async function importFreshWithUpdaterMock() {
  const mod = await importFresh();
  const fake = fakeElectronUpdaterModule();
  mod._setAutoUpdaterModuleLoaderForTest(() => fake);
  return mod;
}

/** net.request 回放一份 latest.json 响应 */
function respondLatestJson(latest: Record<string, unknown>, chunks = [Buffer.from(JSON.stringify(latest))]) {
  mockNetRequest.mockImplementation((() => {
    const listeners: Record<string, (arg?: unknown) => void> = {};
    return {
      on: (event: string, cb: (arg?: unknown) => void) => {
        listeners[event] = cb;
      },
      abort: vi.fn(),
      end: () => {
        queueMicrotask(() => {
          listeners.response?.({
            statusCode: 200,
            on: (event: string, cb: (arg?: unknown) => void) => {
              if (event === "data") chunks.forEach((chunk) => cb(chunk));
              if (event === "end") cb();
            },
          });
        });
      },
    };
  }) as any);
}

/** 让 process.platform 模拟为 win32 */
function mockWin32() {
  Object.defineProperty(process, "platform", {
    value: "win32",
    configurable: true,
  });
}

/** 让 process.platform 模拟为 darwin */
function mockDarwin() {
  Object.defineProperty(process, "platform", {
    value: "darwin",
    configurable: true,
  });
}

/** 让 process.platform 模拟为 linux */
function mockLinux() {
  Object.defineProperty(process, "platform", {
    value: "linux",
    configurable: true,
  });
}

/** 恢复 platform */
function restorePlatform() {
  // vitest 在 Node 中 process.platform 原值已丢失，记录初始值
  // 这里不做恢复，每个测试自己设 platform
}

// ── Tests ──

describe("autoUpdater - getInstallerType & canAutoUpdate", () => {
  beforeEach(() => {
    mockExistsSync.mockReset();
    mockReaddirSync.mockReset();
    mockExistsSync.mockReturnValue(false);
    mockReaddirSync.mockReturnValue([]);
  });

  describe("macOS / Linux 平台", () => {
    it("macOS 应返回 'mac'", async () => {
      mockDarwin();
      const { getInstallerType } = await importFresh();
      expect(getInstallerType()).toBe("mac");
    });

    it("Linux 应返回 'linux'", async () => {
      mockLinux();
      const { getInstallerType } = await importFresh();
      expect(getInstallerType()).toBe("linux");
    });
  });

  describe("Windows NSIS 检测", () => {
    beforeEach(() => {
      mockWin32();
    });

    it("标准 NSIS: 存在 'Uninstall NuwaClaw.exe' 应返回 'nsis'", async () => {
      mockExistsSync.mockImplementation((...args: unknown[]) =>
        String(args[0]).includes("Uninstall NuwaClaw.exe"),
      );

      const { getInstallerType } = await importFresh();
      expect(getInstallerType()).toBe("nsis");
    });

    it("通用 NSIS: 存在 unins000.exe 应返回 'nsis'", async () => {
      mockReaddirSync.mockReturnValue(["app.exe", "resources", "unins000.exe"]);

      const { getInstallerType } = await importFresh();
      expect(getInstallerType()).toBe("nsis");
    });

    it("通用 NSIS: unins001.exe 也应返回 'nsis'", async () => {
      mockReaddirSync.mockReturnValue(["app.exe", "unins001.exe"]);

      const { getInstallerType } = await importFresh();
      expect(getInstallerType()).toBe("nsis");
    });

    it("方式3: Uninstall.exe (无产品名) 应返回 'nsis'", async () => {
      mockReaddirSync.mockReturnValue(["app.exe", "Uninstall.exe"]);

      const { getInstallerType } = await importFresh();
      expect(getInstallerType()).toBe("nsis");
    });

    it("方式3: unins.exe 应返回 'nsis'", async () => {
      mockReaddirSync.mockReturnValue(["app.exe", "unins.exe"]);

      const { getInstallerType } = await importFresh();
      expect(getInstallerType()).toBe("nsis");
    });

    it("优先级: 标准 NSIS 优先于通用 NSIS", async () => {
      mockExistsSync.mockImplementation((...args: unknown[]) =>
        String(args[0]).includes("Uninstall NuwaClaw.exe"),
      );
      // 即使目录中也有 unins000.exe，应该先走 existsSync 的标准检测
      mockReaddirSync.mockReturnValue(["app.exe", "unins000.exe"]);

      const { getInstallerType } = await importFresh();
      expect(getInstallerType()).toBe("nsis");
      // readdirSync 不应被调用（标准检测先命中）
      expect(mockReaddirSync).not.toHaveBeenCalled();
    });
  });

  describe("Windows MSI 检测 (注册表证据)", () => {
    beforeEach(() => {
      mockWin32();
    });

    afterEach(async () => {
      const { _setRegistryAdapterForTest } = await import("./autoUpdater");
      _setRegistryAdapterForTest(null);
    });

    /**
     * 注入 fake 注册表：keys = DisplayName 命中的键路径列表，values = 键路径 → {值名 → 数据}。
     * 须在 importFresh 之后调用（操作的是当前模块实例的注入缝）。
     */
    function stubRegistry(
      mod: typeof import("./autoUpdater"),
      keys: string[],
      values: Record<string, Record<string, string>>,
    ) {
      mod._setRegistryAdapterForTest({
        searchUninstallKeysByDisplayName: () => keys,
        queryValue: (key: string, valueName: string) =>
          values[key]?.[valueName] ?? null,
      });
    }

    it("无卸载程序文件 + 注册表 MSI 证据（msiexec）应返回 'msi'", async () => {
      mockReaddirSync.mockReturnValue(["app.exe", "resources", "locales"]);
      const mod = await importFresh();
      stubRegistry(
        mod,
        [
          "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{GUID}",
        ],
        {
          "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{GUID}":
            {
              DisplayName: "NuwaClaw",
              UninstallString:
                "MsiExec.exe /I{12345678-AAAA-BBBB-CCCC-DDDDEEEEFFFF}",
            },
        },
      );
      expect(mod.getInstallerType()).toBe("msi");
    });

    it("无卸载程序文件 + 注册表无任何证据应兜底 'nsis'（解压/绿色部署）", async () => {
      mockReaddirSync.mockReturnValue(["app.exe", "resources", "locales"]);
      const mod = await importFresh();
      stubRegistry(mod, [], {});
      expect(mod.getInstallerType()).toBe("nsis");
    });

    it("readdirSync 抛出异常 + 注册表无证据应兜底 'nsis'", async () => {
      mockReaddirSync.mockImplementation(() => {
        throw new Error("ENOENT");
      });
      const mod = await importFresh();
      stubRegistry(mod, [], {});
      expect(mod.getInstallerType()).toBe("nsis");
    });

    it("DisplayName 确实不存在的残留键（只是数据里带产品名）不构成证据不全：兜底 'nsis' 并缓存", async () => {
      mockReaddirSync.mockReturnValue(["app.exe"]);
      const mod = await importFresh();
      stubRegistry(mod, ["HKLM\\...\\Uninstall\\{STALE}"], {
        "HKLM\\...\\Uninstall\\{STALE}": {
          InstallLocation: "C:\\Apps\\NuwaClaw",
        },
      });
      expect(mod.getInstallerType()).toBe("nsis");
      expect(mod.canAutoUpdate()).toBe(true);
      // 已缓存：之后即便 reg 故障也不再探测
      mod._setRegistryAdapterForTest({
        searchUninstallKeysByDisplayName: () => {
          throw new mod.RegistryProbeError("late failure");
        },
        queryValue: () => null,
      });
      expect(mod.getInstallerType()).toBe("nsis");
    });

    it("名称匹配但没有 UninstallString 的键不是 MSI，兜底 'nsis'", async () => {
      mockReaddirSync.mockReturnValue(["app.exe"]);
      const mod = await importFresh();
      stubRegistry(mod, ["HKLM\\...\\Uninstall\\{K}"], {
        "HKLM\\...\\Uninstall\\{K}": { DisplayName: "NuwaClaw" },
      });
      expect(mod.getInstallerType()).toBe("nsis");
    });

    it("读取键值时 reg 瞬时故障（超时 / 无法启动）：保守判 'msi'、禁用自动更新、不抛错", async () => {
      mockReaddirSync.mockReturnValue(["app.exe"]);
      const mod = await importFresh();
      mod._setRegistryAdapterForTest({
        searchUninstallKeysByDisplayName: () => ["HKLM\\...\\Uninstall\\{K}"],
        queryValue: () => {
          throw new mod.RegistryProbeError(
            "reg query did not complete (ETIMEDOUT)",
          );
        },
      });
      expect(() => mod.getInstallerType()).not.toThrow();
      expect(mod.getInstallerType()).toBe("msi");
      expect(mod.canAutoUpdate()).toBe(false);
    });

    it("搜索阶段 reg 瞬时故障同样保守判 'msi'", async () => {
      mockReaddirSync.mockReturnValue(["app.exe"]);
      const mod = await importFresh();
      mod._setRegistryAdapterForTest({
        searchUninstallKeysByDisplayName: () => {
          throw new mod.RegistryProbeError(
            "reg query did not complete (ETIMEDOUT)",
          );
        },
        queryValue: () => null,
      });
      expect(mod.getInstallerType()).toBe("msi");
      expect(mod.canAutoUpdate()).toBe(false);
    });

    it("故障结果有退避：窗口内复用不重复同步探测，窗口后重新探测，注册表恢复即得确定结果", async () => {
      mockReaddirSync.mockReturnValue(["app.exe"]);
      const mod = await importFresh();
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-10-09T00:00:00Z"));
        let searches = 0;
        let healthy = false;
        mod._setRegistryAdapterForTest({
          searchUninstallKeysByDisplayName: () => {
            searches += 1;
            if (!healthy) throw new mod.RegistryProbeError("timeout");
            return [];
          },
          queryValue: () => null,
        });
        expect(mod.getInstallerType()).toBe("msi");
        expect(mod.getInstallerType()).toBe("msi");
        expect(mod.canAutoUpdate()).toBe(false);
        expect(searches).toBe(1);

        healthy = true;
        vi.advanceTimersByTime(59_000);
        expect(mod.getInstallerType()).toBe("msi");
        expect(searches).toBe(1);

        vi.advanceTimersByTime(1_001);
        expect(mod.getInstallerType()).toBe("nsis");
        expect(searches).toBe(2);
        expect(mod.getInstallerType()).toBe("nsis");
        expect(searches).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("DisplayName 不存在的候选键不阻断后续真 MSI 键的判定，且确定结果会被缓存", async () => {
      mockReaddirSync.mockReturnValue(["app.exe"]);
      const mod = await importFresh();
      stubRegistry(
        mod,
        ["HKLM\\...\\Uninstall\\{NO_NAME}", "HKLM\\...\\Uninstall\\{REAL}"],
        {
          "HKLM\\...\\Uninstall\\{REAL}": {
            DisplayName: "NuwaClaw",
            UninstallString: "MsiExec.exe /I{REAL}",
          },
        },
      );
      expect(mod.getInstallerType()).toBe("msi");
      stubRegistry(mod, [], {});
      expect(mod.getInstallerType()).toBe("msi");
    });

    it("可读且名称不匹配的无关键不构成证据不全，仍按 'nsis' 兜底", async () => {
      mockReaddirSync.mockReturnValue(["app.exe"]);
      const mod = await importFresh();
      stubRegistry(mod, ["HKLM\\...\\Uninstall\\{OTHER}"], {
        "HKLM\\...\\Uninstall\\{OTHER}": {
          DisplayName: "Some Other Product",
          UninstallString: "MsiExec.exe /I{OTHER}",
        },
      });
      expect(mod.getInstallerType()).toBe("nsis");
    });

    it("isTransientRegFailure：reg 的非零退出码是明确的查不到，超时 / 无法启动才是瞬时故障", async () => {
      const { isTransientRegFailure } = await importFresh();
      expect(
        isTransientRegFailure(
          Object.assign(new Error("Command failed"), {
            status: 1,
            signal: null,
          }),
        ),
      ).toBe(false);
      expect(
        isTransientRegFailure(
          Object.assign(new Error("spawnSync reg ETIMEDOUT"), {
            code: "ETIMEDOUT",
            status: null,
            signal: "SIGTERM",
          }),
        ),
      ).toBe(true);
      expect(
        isTransientRegFailure(
          Object.assign(new Error("spawnSync reg ENOENT"), { code: "ENOENT" }),
        ),
      ).toBe(true);
      expect(isTransientRegFailure(undefined)).toBe(true);
    });

    it("目录为空 + 注册表无证据应兜底 'nsis'", async () => {
      mockReaddirSync.mockReturnValue([]);
      const mod = await importFresh();
      stubRegistry(mod, [], {});
      expect(mod.getInstallerType()).toBe("nsis");
    });

    it("注册表 DisplayName 带版本后缀（win-pc 真机形态 'Nuwax 1.0.24'）且 msiexec 应判 MSI", async () => {
      mockReaddirSync.mockReturnValue(["app.exe"]);
      const mod = await importFresh();
      stubRegistry(mod, ["HKLM\\...\\Uninstall\\{GUID}"], {
        "HKLM\\...\\Uninstall\\{GUID}": {
          DisplayName: "NuwaClaw 1.0.24",
          UninstallString: "MsiExec.exe /I{GUID}",
        },
      });
      expect(mod.getInstallerType()).toBe("msi");
    });

    it("注册表 DisplayName 子串命中他款产品（非精确匹配）不算 MSI", async () => {
      mockReaddirSync.mockReturnValue(["app.exe"]);
      const mod = await importFresh();
      stubRegistry(mod, ["HKLM\\...\\Uninstall\\OtherSoft"], {
        "HKLM\\...\\Uninstall\\OtherSoft": {
          DisplayName: "Some Other NuwaClaw Helper",
          UninstallString: "MsiExec.exe /I{OTHER}",
        },
      });
      expect(mod.getInstallerType()).toBe("nsis");
    });

    it("注册表命中但 UninstallString 非 msiexec（win-pc 真机 NSIS 键，tar 部署丢了卸载文件）不算 MSI", async () => {
      mockReaddirSync.mockReturnValue(["app.exe"]);
      const mod = await importFresh();
      stubRegistry(mod, ["HKCU\\...\\Uninstall\\Nuwax"], {
        "HKCU\\...\\Uninstall\\Nuwax": {
          DisplayName: "NuwaClaw 1.0.24",
          UninstallString:
            '"C:\\Users\\user\\AppData\\Local\\Programs\\NuwaClaw\\Uninstall NuwaClaw.exe" /currentuser',
        },
      });
      expect(mod.getInstallerType()).toBe("nsis");
    });

    it("无关文件（非卸载程序形态）不阻断注册表 MSI 判定", async () => {
      mockReaddirSync.mockReturnValue([
        "app.exe",
        "nuwaclaw.exe",
        "setup.exe",
        "uninstall.dat",
        "uninstall", // 无扩展名
        "helper.dll",
      ]);
      const mod = await importFresh();
      stubRegistry(mod, ["HKLM\\...\\Uninstall\\{GUID}"], {
        "HKLM\\...\\Uninstall\\{GUID}": {
          DisplayName: "NuwaClaw",
          UninstallString: "msiexec /X{GUID}",
        },
      });
      expect(mod.getInstallerType()).toBe("msi");
    });
  });

  describe("canAutoUpdate", () => {
    it("NSIS 应支持自动更新", async () => {
      mockWin32();
      mockExistsSync.mockImplementation((...args: unknown[]) =>
        String(args[0]).includes("Uninstall NuwaClaw.exe"),
      );

      const { canAutoUpdate } = await importFresh();
      expect(canAutoUpdate()).toBe(true);
    });

    it("真 MSI（注册表证据）不支持自动更新", async () => {
      mockWin32();
      mockReaddirSync.mockReturnValue(["app.exe"]);
      const mod = await importFresh();
      mod._setRegistryAdapterForTest({
        searchUninstallKeysByDisplayName: () => ["HKLM\\...\\Uninstall\\{G}"],
        queryValue: (key: string, valueName: string) =>
          key.includes("{G}") && valueName === "DisplayName"
            ? "NuwaClaw"
            : key.includes("{G}") && valueName === "UninstallString"
              ? "MsiExec.exe /I{G}"
              : null,
      });
      expect(mod.canAutoUpdate()).toBe(false);
      mod._setRegistryAdapterForTest(null);
    });

    it("解压态（无卸载程序 + 无注册表证据）应支持自动更新（2026-09-22 修复回归）", async () => {
      mockWin32();
      mockReaddirSync.mockReturnValue(["app.exe"]);
      const mod = await importFresh();
      mod._setRegistryAdapterForTest({
        searchUninstallKeysByDisplayName: () => [],
        queryValue: () => null,
      });
      expect(mod.canAutoUpdate()).toBe(true);
      mod._setRegistryAdapterForTest(null);
    });

    it("macOS 应支持自动更新", async () => {
      mockDarwin();
      const { canAutoUpdate } = await importFresh();
      expect(canAutoUpdate()).toBe(true);
    });
  });
});

describe("Dev subscription switching", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    mockDarwin(); mockUpdaterOn.mockClear(); mockUpdaterQuitAndInstall.mockClear();
    mockAppVersion.mockReturnValue("3.0.10");
    mockUpdaterCheckForUpdates.mockReset().mockResolvedValue(undefined);
    mockUpdaterDownloadUpdate.mockReset();
    const { readSetting } = await import("../db");
    vi.mocked(readSetting).mockReturnValue("dev");
  });
  afterEach(async () => {
    const { readSetting } = await import("../db");
    vi.mocked(readSetting).mockReset();
    mockAppVersion.mockReturnValue("0.9.4"); vi.useRealTimers();
  });
  const emit = (name: string, payload: unknown) => {
    const handler = mockUpdaterOn.mock.calls.find(([event]) => event === name)![1] as (info: unknown) => void;
    handler(payload);
  };

  it("requires Beta before Dev and clears a downloaded Dev when returning to Beta", async () => {
    const { readSetting } = await import("../db");
    const mod = await importFreshWithUpdaterMock(); mod.initAutoUpdater(() => null);
    vi.mocked(readSetting).mockReturnValue("stable");
    const persist = vi.fn();
    expect(mod.changeUpdateChannel("dev", persist)).toBe(false);
    expect(persist).not.toHaveBeenCalled();
    vi.mocked(readSetting).mockReturnValue("dev");
    emit("update-downloaded", { version: "3.0.11-alpha.1" });
    expect(lastFakeUpdater.autoInstallOnAppQuit).toBe(true);
    expect(mod.changeUpdateChannel("beta", () => vi.mocked(readSetting).mockReturnValue("beta"))).toBe(true);
    expect(lastFakeUpdater.autoInstallOnAppQuit).toBe(false);
    expect(mod.getUpdateState()).toMatchObject({ status: "idle", version: undefined });
    expect((await mod.installUpdate()).success).toBe(false);
    expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
  });

  it.each([false, true])("rechecks Beta after a stale Dev response (old request failed: %s)", async (failure) => {
    const { readSetting } = await import("../db");
    const mod = await importFreshWithUpdaterMock();
    let finish!: () => void;
    const pendingFeed = new Promise<void>((resolve, reject) => { finish = () => failure ? reject(new Error("stale request failed")) : resolve(); });
    mockUpdaterCheckForUpdates.mockImplementationOnce(() => pendingFeed);
    respondLatestJson({ version: "3.0.11-alpha.1", yml: { darwin: "https://example.invalid/dev-build/v3.0.11-alpha.1/latest-mac.yml" } });
    const pending = mod.checkForUpdates();
    await vi.waitFor(() => expect(mockUpdaterCheckForUpdates).toHaveBeenCalledOnce());
    expect(mod.changeUpdateChannel("beta", () => vi.mocked(readSetting).mockReturnValue("beta"))).toBe(true);
    respondLatestJson({ version: "3.0.11-beta.9", yml: { darwin: "https://example.invalid/beta-build/v3.0.11-beta.9/latest-mac.yml" } });
    finish();
    expect(await pending).toMatchObject({ hasUpdate: true, version: "3.0.11-beta.9" });
    expect(mod.getUpdateState()).toMatchObject({ status: "available", version: "3.0.11-beta.9" });
  });

  it("rejects a downloaded Beta while subscribed to Dev", async () => {
    const mod = await importFreshWithUpdaterMock(); mod.initAutoUpdater(() => null);
    emit("update-downloaded", { version: "3.0.11-beta.9" });
    expect(mod.getUpdateState().status).toBe("error");
    expect(lastFakeUpdater.autoInstallOnAppQuit).toBe(false);
    expect((await mod.installUpdate()).success).toBe(false);
    expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
  });

  it("uses the Dev installer URL for manual Windows downloads", async () => {
    mockWin32(); mockShellOpenExternal.mockClear();
    const { getWindowsDownloadUrl } = await import("./updatePlatformUtils");
    vi.mocked(getWindowsDownloadUrl).mockReturnValue("https://example.invalid/dev-build/v3.0.11-alpha.1/setup.exe");
    respondLatestJson({ version: "3.0.11-alpha.1", platforms: {} });
    const mod = await importFreshWithUpdaterMock();
    await mod.openReleasesPage();
    expect(mockShellOpenExternal).toHaveBeenCalledWith("https://example.invalid/dev-build/v3.0.11-alpha.1/setup.exe");
    expect(mockNetRequest.mock.calls.at(-1)![0]).toContain("/dev/latest.json");
  });

  it("keeps the download target fixed until the download finishes", async () => {
    const { readSetting } = await import("../db");
    const mod = await importFreshWithUpdaterMock(); mod.initAutoUpdater(() => null);
    respondLatestJson({ version: "3.0.11-alpha.1", yml: { darwin: "https://example.invalid/dev-build/v3.0.11-alpha.1/latest-mac.yml" } });
    let finish!: () => void;
    mockUpdaterDownloadUpdate.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const pending = mod.downloadUpdate();
    await vi.waitFor(() => expect(mockUpdaterDownloadUpdate).toHaveBeenCalledOnce());
    const persist = vi.fn(() => vi.mocked(readSetting).mockReturnValue("beta"));
    expect(mod.changeUpdateChannel("beta", persist)).toBe(false);
    expect(persist).not.toHaveBeenCalled();
    emit("update-downloaded", { version: "3.0.11-alpha.1" }); finish();
    expect((await pending).success).toBe(true);
    expect(mod.changeUpdateChannel("beta", persist)).toBe(true);
    expect(lastFakeUpdater.autoInstallOnAppQuit).toBe(false);
  });
});

describe("explicit same-series channel downgrade", () => {
  let settings: Map<string, unknown>;
  beforeEach(async () => {
    vi.useFakeTimers(); mockDarwin();
    mockAppVersion.mockReturnValue("3.1.1-beta.7");
    mockUpdaterOn.mockClear(); mockUpdaterQuitAndInstall.mockClear();
    mockUpdaterCheckForUpdates.mockReset(); mockUpdaterDownloadUpdate.mockReset();
    mockShowMessageBox.mockReset().mockResolvedValue({ response: 0 });
    settings = new Map([["update_channel", "beta"]]);
    const { readSetting, writeSetting } = await import("../db");
    vi.mocked(readSetting).mockImplementation(key => settings.get(key));
    vi.mocked(writeSetting).mockReset().mockImplementation((key, value) => { settings.set(key, value); return true; });
  });
  afterEach(async () => {
    const { readSetting, writeSetting } = await import("../db");
    vi.mocked(readSetting).mockReset(); vi.mocked(writeSetting).mockReset().mockReturnValue(true);
    mockAppVersion.mockReturnValue("0.9.4"); vi.useRealTimers();
  });
  const offer = (version = "3.1.1-alpha.2") => {
    respondLatestJson({ version, yml: { darwin: `https://example.invalid/${version}/latest-mac.yml` } });
    mockUpdaterCheckForUpdates.mockResolvedValue({ updateInfo: { version } });
  };
  const boot = async (oneClick = false) => {
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null, undefined, undefined, { installAfterDownload: oneClick });
    return mod;
  };
  const switchTo = (mod: Awaited<ReturnType<typeof boot>>, channel: "stable" | "beta" | "dev") =>
    mod.changeUpdateChannel(channel, () => { settings.set("update_channel", channel); });
  const downloaded = (version = "3.1.1-alpha.2") => {
    const callback = mockUpdaterOn.mock.calls.find(([name]) => name === "update-downloaded")![1] as Function;
    callback({ version, downloadedFile: "/cache/alpha.zip" });
  };

  it("keeps ordinary checks from downgrading even with a saved Dev subscription", async () => {
    settings.set("update_channel", "dev"); offer();
    const mod = await boot();
    expect(await mod.checkForUpdates()).toMatchObject({ hasUpdate: false });
    expect(lastFakeUpdater.allowDowngrade).toBe(false);
  });
  it("persists an explicit switch and admits only its matching manifest", async () => {
    offer(); const mod = await boot(); expect(switchTo(mod, "dev")).toBe(true);
    expect(settings.get("update_channel_switch")).toEqual({ fromVersion: "3.1.1-beta.7", channel: "dev" });
    expect(await mod.checkForUpdates()).toMatchObject({ hasUpdate: true, version: "3.1.1-alpha.2" });
    expect(lastFakeUpdater.allowDowngrade).toBe(true);
    mockUpdaterCheckForUpdates.mockResolvedValue({ updateInfo: { version: "3.1.1-alpha.3" } });
    expect(await mod.checkForUpdates()).toMatchObject({ hasUpdate: false, error: expect.stringContaining("manifest") });
    downloaded(); expect(mod.getUpdateState().status).toBe("error");
  });
  it("retains switch intent across restart but invalidates it after the installed version changes", async () => {
    offer(); const first = await boot(); switchTo(first, "dev");
    const restarted = await boot();
    expect(await restarted.checkForUpdates()).toMatchObject({ hasUpdate: true });
    mockAppVersion.mockReturnValue("3.1.1-beta.8");
    expect(await restarted.checkForUpdates()).toMatchObject({ hasUpdate: false });
  });
  it.each([
    ["3.1.2-beta.1", "3.1.1-alpha.1"],
    ["3.1.1-alpha.3", "3.1.1-alpha.1"],
  ])("rejects cross-series and same-release rollbacks from %s", async (installed, target) => {
    mockAppVersion.mockReturnValue(installed); offer(target);
    const mod = await boot(); switchTo(mod, "dev");
    expect(await mod.checkForUpdates()).toMatchObject({ hasUpdate: false });
    expect(lastFakeUpdater.allowDowngrade).toBe(false);
  });
  it("allows explicitly leaving Stable for a same-series Beta", async () => {
    mockAppVersion.mockReturnValue("3.1.1"); settings.set("update_channel", "stable");
    offer("3.1.1-beta.6"); const mod = await boot(); switchTo(mod, "beta");
    expect(await mod.checkForUpdates()).toMatchObject({ hasUpdate: true, version: "3.1.1-beta.6" });
  });
  it.each([["beta", "3.1.1-beta.6"], ["stable", "3.1.1"]] as const)("continues from Alpha to %s without enabling downgrade", async (channel, version) => {
    mockAppVersion.mockReturnValue("3.1.1-alpha.1"); settings.set("update_channel", "dev");
    offer(version); const mod = await boot(); switchTo(mod, channel);
    expect(await mod.checkForUpdates()).toMatchObject({ hasUpdate: true, version });
    expect(lastFakeUpdater.allowDowngrade).toBe(false);
  });
  it("keeps the subscription when saving the intent fails and rolls back on preference failure", async () => {
    const { writeSetting } = await import("../db"); const mod = await boot();
    vi.mocked(writeSetting).mockReturnValueOnce(false); const persist = vi.fn();
    expect(mod.changeUpdateChannel("dev", persist)).toBe(false); expect(persist).not.toHaveBeenCalled();
    expect(settings.get("update_channel")).toBe("beta");
    expect(() => mod.changeUpdateChannel("dev", () => { throw new Error("disk full"); })).toThrow("disk full");
    expect(settings.get("update_channel_switch")).toBeUndefined();
  });
  it("requires a prepared target and never installs a downloaded downgrade on quit", async () => {
    offer(); const mod = await boot(); switchTo(mod, "dev");
    downloaded(); expect(mod.getUpdateState().status).toBe("error");
    expect(lastFakeUpdater.autoInstallOnAppQuit).toBe(false);
    mockUpdaterDownloadUpdate.mockImplementation(async () => { downloaded(); return ["/cache/alpha.zip"]; });
    expect(await mod.downloadUpdate()).toMatchObject({ success: true });
    expect(lastFakeUpdater.autoInstallOnAppQuit).toBe(false);
    expect(await mod.installUpdate()).toMatchObject({ success: false, canceled: true });
    expect(mod.getUpdateState().status).toBe("downloaded"); expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
    mockShowMessageBox.mockResolvedValue({ response: 1 });
    expect(await mod.installUpdate()).toMatchObject({ success: true });
    expect(mockShowMessageBox.mock.calls.at(-1)![0]).toMatchObject({ detail: "3.1.1-beta.7 → 3.1.1-alpha.2", defaultId: 0 });
    expect(mockUpdaterQuitAndInstall).toHaveBeenCalledOnce();
  });
  it("clears one-click busy state when confirmation is canceled", async () => {
    offer(); const mod = await boot(true); switchTo(mod, "dev");
    mockUpdaterDownloadUpdate.mockImplementation(async () => { downloaded(); return ["/cache/alpha.zip"]; });
    expect(await mod.downloadUpdate()).toMatchObject({ success: false, canceled: true });
    expect(mod.getUpdateState().status).toBe("downloaded");
    expect(switchTo(mod, "beta")).toBe(true); expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
  });
  it("rejects a target invalidated while the install confirmation is open", async () => {
    offer(); const mod = await boot(); switchTo(mod, "dev");
    mockUpdaterDownloadUpdate.mockImplementation(async () => { downloaded(); return ["/cache/alpha.zip"]; });
    await mod.downloadUpdate();
    let finish!: (value: { response: number }) => void;
    mockShowMessageBox.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const pending = mod.installUpdate(); await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    expect(switchTo(mod, "beta")).toBe(true); finish({ response: 1 });
    expect(await pending).toMatchObject({ success: false }); expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
  });
});

describe("shouldDisableDifferentialDownload", () => {
  it("win32 未设 env 时应关闭差分下载", async () => {
    const { shouldDisableDifferentialDownload } = await importFresh();
    expect(shouldDisableDifferentialDownload("win32", {})).toBe(true);
  });

  it("win32 设 NUWAX_DISABLE_DIFF_UPDATE=0 时应开启差分下载", async () => {
    const { shouldDisableDifferentialDownload } = await importFresh();
    expect(
      shouldDisableDifferentialDownload("win32", {
        NUWAX_DISABLE_DIFF_UPDATE: "0",
      }),
    ).toBe(false);
  });

  it("win32 设 NUWAX_DISABLE_DIFF_UPDATE=1 时应关闭差分下载", async () => {
    const { shouldDisableDifferentialDownload } = await importFresh();
    expect(
      shouldDisableDifferentialDownload("win32", {
        NUWAX_DISABLE_DIFF_UPDATE: "1",
      }),
    ).toBe(true);
  });

  it("darwin 不应强制关闭差分下载", async () => {
    const { shouldDisableDifferentialDownload } = await importFresh();
    expect(shouldDisableDifferentialDownload("darwin", {})).toBe(false);
  });

  it("linux 不应强制关闭差分下载", async () => {
    const { shouldDisableDifferentialDownload } = await importFresh();
    expect(shouldDisableDifferentialDownload("linux", {})).toBe(false);
  });
});

// ── yml URL 处理逻辑测试 ──
// 测试 electron-updater generic provider 的 URL 构造行为：
// setFeedURL({ provider: "generic", url: "https://.../dir/" }) 会自动拼接 {channel}.yml
// 因此传入的 URL 必须是目录路径（以 / 结尾），而不是文件 URL

describe("autoUpdater - yml URL 处理", () => {
  // 纯函数测试：模拟 doCheckViaLatestJson 中的 URL 推导逻辑
  function deriveFeedUrl(params: {
    ymlUrl: string | null;
    updateChannel: "stable" | "beta";
    version: string;
  }): string {
    const OSS_BASE =
      "https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwaclaw-electron";
    const { ymlUrl, updateChannel, version } = params;
    // 从 yml 文件 URL 提取目录路径（electron-updater generic provider 期望目录 URL）
    const ymlDir = ymlUrl ? ymlUrl.replace(/\/[^/]+\.yml$/, "/") : null;
    return ymlDir
      ? ymlDir
      : updateChannel === "beta"
        ? `${OSS_BASE}/beta-build/prerelease-v${version}`
        : `${OSS_BASE}/electron-v${version}`;
  }

  describe("yml 文件 URL → 目录 URL 转换（供 electron-updater generic provider 使用）", () => {
    it("Windows: yml 文件 URL 应提取为目录 URL", () => {
      const ymlUrl =
        "https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwaclaw-electron/beta-build/prerelease-v0.10.7/latest.yml";
      const result = deriveFeedUrl({
        ymlUrl,
        updateChannel: "beta",
        version: "0.10.7",
      });
      expect(result).toBe(
        "https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwaclaw-electron/beta-build/prerelease-v0.10.7/",
      );
    });

    it("macOS: yml 文件 URL 应提取为目录 URL", () => {
      const ymlUrl =
        "https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwaclaw-electron/beta-build/prerelease-v0.10.7/latest-mac.yml";
      const result = deriveFeedUrl({
        ymlUrl,
        updateChannel: "beta",
        version: "0.10.7",
      });
      expect(result).toBe(
        "https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwaclaw-electron/beta-build/prerelease-v0.10.7/",
      );
    });

    it("Linux: yml 文件 URL 应提取为目录 URL", () => {
      const ymlUrl =
        "https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwaclaw-electron/beta-build/prerelease-v0.10.7/latest-linux.yml";
      const result = deriveFeedUrl({
        ymlUrl,
        updateChannel: "beta",
        version: "0.10.7",
      });
      expect(result).toBe(
        "https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwaclaw-electron/beta-build/prerelease-v0.10.7/",
      );
    });

    it("stable 通道: yml 文件 URL 应提取为目录 URL", () => {
      const ymlUrl =
        "https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwaclaw-electron/electron-v0.10.7/latest.yml";
      const result = deriveFeedUrl({
        ymlUrl,
        updateChannel: "stable",
        version: "0.10.7",
      });
      expect(result).toBe(
        "https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwaclaw-electron/electron-v0.10.7/",
      );
    });
  });

  describe("降级逻辑（yml 字段缺失时的 fallback）", () => {
    it("yml 字段缺失时，beta 通道应使用 beta-build/prerelease-v{version} 路径", () => {
      const result = deriveFeedUrl({
        ymlUrl: null,
        updateChannel: "beta",
        version: "0.10.7",
      });
      expect(result).toBe(
        "https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwaclaw-electron/beta-build/prerelease-v0.10.7",
      );
    });

    it("yml 字段缺失时，stable 通道应使用 electron-v{version} 路径", () => {
      const result = deriveFeedUrl({
        ymlUrl: null,
        updateChannel: "stable",
        version: "0.10.7",
      });
      expect(result).toBe(
        "https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwaclaw-electron/electron-v0.10.7",
      );
    });
  });

  describe("electron-updater generic provider URL 拼接验证", () => {
    // 模拟 GenericProvider 的 URL 构造行为：
    // new URL(channelFile, newBaseUrl(directoryUrl))
    // newBaseUrl 会确保目录 URL 以 / 结尾
    function simulateGenericProvider(
      channelFile: string,
      feedUrl: string,
    ): string {
      const url = new URL(feedUrl);
      if (!url.pathname.endsWith("/")) {
        url.pathname += "/";
      }
      return new URL(channelFile, url).toString();
    }

    it("目录 URL 传给 electron-updater 应拼接出正确的 yml 文件路径", () => {
      const feedUrl =
        "https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwaclaw-electron/beta-build/prerelease-v0.10.7/";
      const windowsResult = simulateGenericProvider("latest.yml", feedUrl);
      const macResult = simulateGenericProvider("latest-mac.yml", feedUrl);
      const linuxResult = simulateGenericProvider("latest-linux.yml", feedUrl);

      expect(windowsResult).toBe(
        "https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwaclaw-electron/beta-build/prerelease-v0.10.7/latest.yml",
      );
      expect(macResult).toBe(
        "https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwaclaw-electron/beta-build/prerelease-v0.10.7/latest-mac.yml",
      );
      expect(linuxResult).toBe(
        "https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwaclaw-electron/beta-build/prerelease-v0.10.7/latest-linux.yml",
      );
    });

    it("文件 URL 传给 electron-updater 会导致路径重复（Bug 演示）", () => {
      // 这是之前错误的做法：直接传文件 URL
      const fileUrl =
        "https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwaclaw-electron/beta-build/prerelease-v0.10.7/latest.yml";
      const result = simulateGenericProvider("latest.yml", fileUrl);

      // URL 构造器会将 /latest.yml 当作文件名，拼接后变成 /beta-build/prerelease-v0.10.7//latest.yml/latest.yml
      // 最终标准化为 .../beta-build/prerelease-v0.10.7/latest.yml/latest.yml（路径重复）
      expect(result).toContain("latest.yml/latest.yml");
    });
  });
});

// ── 后台定时复检（获取新版本逻辑）──

describe("resolveRecheckIntervalMs", () => {
  it("未设置 env 时回默认 1h", async () => {
    const { resolveRecheckIntervalMs } = await importFresh();
    expect(resolveRecheckIntervalMs({})).toBe(60 * 60 * 1000);
  });

  it("合法值生效（QA/dev 短间隔验证）", async () => {
    const { resolveRecheckIntervalMs } = await importFresh();
    expect(
      resolveRecheckIntervalMs({ NUWAX_UPDATE_CHECK_INTERVAL_MS: "120000" }),
    ).toBe(120_000);
  });

  it("非法字符串回默认", async () => {
    const { resolveRecheckIntervalMs } = await importFresh();
    expect(
      resolveRecheckIntervalMs({ NUWAX_UPDATE_CHECK_INTERVAL_MS: "abc" }),
    ).toBe(60 * 60 * 1000);
  });

  it("0/负数视为非法回默认", async () => {
    const { resolveRecheckIntervalMs } = await importFresh();
    expect(
      resolveRecheckIntervalMs({ NUWAX_UPDATE_CHECK_INTERVAL_MS: "0" }),
    ).toBe(60 * 60 * 1000);
    expect(
      resolveRecheckIntervalMs({ NUWAX_UPDATE_CHECK_INTERVAL_MS: "-5000" }),
    ).toBe(60 * 60 * 1000);
  });

  it("正值低于下限 60s 时按下限 clamp", async () => {
    const { resolveRecheckIntervalMs } = await importFresh();
    expect(
      resolveRecheckIntervalMs({ NUWAX_UPDATE_CHECK_INTERVAL_MS: "1000" }),
    ).toBe(60_000);
  });
});

describe("shouldSkipBackgroundCheck", () => {
  it("checking/downloading/installing 应跳过，已下载仍允许后台复检", async () => {
    const { shouldSkipBackgroundCheck } = await importFresh();
    expect(shouldSkipBackgroundCheck("checking")).toBe(true);
    expect(shouldSkipBackgroundCheck("downloading")).toBe(true);
    expect(shouldSkipBackgroundCheck("downloaded")).toBe(false);
    expect(shouldSkipBackgroundCheck("installing")).toBe(true);
  });

  it("available 不跳过（允许刷新到更新的版本元数据）", async () => {
    const { shouldSkipBackgroundCheck } = await importFresh();
    expect(shouldSkipBackgroundCheck("available")).toBe(false);
  });

  it("idle/not-available/error 不跳过", async () => {
    const { shouldSkipBackgroundCheck } = await importFresh();
    expect(shouldSkipBackgroundCheck("idle")).toBe(false);
    expect(shouldSkipBackgroundCheck("not-available")).toBe(false);
    expect(shouldSkipBackgroundCheck("error")).toBe(false);
  });
});

describe("后台静默检查（checkForUpdates({background:true})）", () => {
  beforeEach(() => {
    mockDarwin();
    mockNetRequest.mockReset();
    mockUpdaterSetFeedURL.mockReset();
    mockUpdaterCheckForUpdates.mockReset();
    mockUpdaterCheckForUpdates.mockResolvedValue(undefined);
  });

  /** net.request 直接抛错（模拟 OSS 不可达） */
  function failNetRequest() {
    mockNetRequest.mockImplementation(() => {
      throw new Error("HTTP 502 fetching latest.json");
    });
  }


  it.each([1, 2, 3, 4, 7])("preserves UTF-8 release notes across %d-byte chunks", async (chunkSize) => {
    const latest = {
      version: "3.0.10",
      notes: "新版本就绪：更新并重启升级 🚀，繁體中文。",
      yml: { darwin: "https://example.invalid/v3.0.10/latest-mac.yml" },
    };
    const bytes = Buffer.from(JSON.stringify(latest), "utf8");
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      chunks.push(bytes.subarray(offset, offset + chunkSize));
    }
    respondLatestJson(latest, chunks);
    const mod = await importFreshWithUpdaterMock();
    expect((await mod.checkForUpdates({ background: true })).hasUpdate).toBe(true);
    expect(mod.getUpdateState().releaseNotes).toBe(latest.notes);
  });

  it.each([
    ["3.0.10", "3.0.11-alpha.1", "dev", true],
    ["3.0.11-alpha.1", "3.0.11-alpha.2", "dev", true],
    ["3.0.11-alpha.10", "3.0.11-alpha.2", "dev", false],
    ["3.0.11-alpha.1", "3.0.11-beta.8", "dev", false],
    ["3.0.11-alpha.1", "3.0.11", "dev", false],
    ["3.0.11-beta.8", "3.0.11-alpha.2", "dev", false],
    ["3.0.11-beta.8", "3.0.12-alpha.1", "dev", true],
    ["3.0.10", "3.0.11-alpha.1", "beta", false],
    ["3.0.10", "3.0.11-alpha.1", "stable", false],
    ["3.0.10", "3.0.11-beta.1", "beta", true],
    ["3.0.11-beta.1", "3.0.11-beta.2", "beta", true],
    ["3.0.11-beta.2", "3.0.11-beta.10", "beta", true],
    ["3.0.11-beta.10", "3.0.11", "beta", true],
    ["3.0.11-beta.1", "3.0.10", "stable", false],
    ["3.0.10", "3.0.11-beta.1", "stable", false],
    ["3.0.11-beta.2", "3.0.11-beta.1", "beta", false],
    ["0.9.4", "3.0.10", "stable", true],
  ])(
    "version %s → %s, subscription %s",
    async (current, target, subscription, available) => {
      const { readSetting } = await import("../db");
      vi.mocked(readSetting).mockReturnValue(subscription);
      mockAppVersion.mockReturnValue(current as string);
      respondLatestJson({
        version: target,
        yml: { darwin: `https://example.invalid/v${target}/latest-mac.yml` },
      });
      try {
        const mod = await importFreshWithUpdaterMock();
        expect(
          (await mod.checkForUpdates({ background: true })).hasUpdate,
        ).toBe(available);
        expect(lastFakeUpdater.allowPrerelease).toBe(subscription !== "stable");
        expect(mockNetRequest.mock.calls[0][0]).toContain(`/${subscription === "stable" ? "latest" : subscription}/latest.json`);
        expect(lastFakeUpdater.allowDowngrade).toBe(false);
        if (available)
          expect(mockUpdaterSetFeedURL).toHaveBeenCalledWith({
            provider: "generic",
            url: `https://example.invalid/v${target}/`,
          });
        else expect(mockUpdaterCheckForUpdates).not.toHaveBeenCalled();
      } finally {
        vi.mocked(readSetting).mockReset();
        mockAppVersion.mockReturnValue("0.9.4");
      }
    },
  );

  it("rejects invalid SemVer before using the tolerant comparator", async () => {
    const { isValidUpdateVersion } = await importFresh();
    for (const value of [
      undefined,
      "",
      "3.0",
      "03.0.11",
      "3.0.11-beta.01",
      "3.0.11-beta..1",
      "3.0.11\n",
    ])
      expect(isValidUpdateVersion(value)).toBe(false);
    for (const value of [
      "3.0.11",
      "3.0.11-beta.1",
      "3.0.11-rc.1",
      "3.0.11+build.1",
    ])
      expect(isValidUpdateVersion(value)).toBe(true);
  });

  it("失败不置 error 态：保持初始 idle", async () => {
    failNetRequest();
    const mod = await importFreshWithUpdaterMock();
    const result = await mod.checkForUpdates({ background: true });
    expect(result.hasUpdate).toBe(false);
    expect(mod.getUpdateState().status).toBe("idle");
  });

  it("失败保住先前 available 状态（版本与 notes 不丢）", async () => {
    respondLatestJson({
      version: "0.9.5",
      notes: "release notes",
      pub_date: "2026-09-16T00:00:00Z",
    });
    const mod = await importFreshWithUpdaterMock();
    await mod.checkForUpdates();
    expect(mod.getUpdateState().status).toBe("available");

    mockNetRequest.mockReset();
    failNetRequest();
    await mod.checkForUpdates({ background: true });
    const state = mod.getUpdateState();
    expect(state.status).toBe("available");
    expect(state.version).toBe("0.9.5");
    expect(state.releaseNotes).toBe("release notes");
    expect(mockPushGuestState).toHaveBeenLastCalledWith("update:status", {
      ...state, hostVersion: mockAppVersion(),
    });
  });

  it("成功路径推 available 并携带全量元数据", async () => {
    respondLatestJson({
      version: "0.9.5",
      notes: "release notes",
      pub_date: "2026-09-16T00:00:00Z",
      yml: {
        darwin:
          "https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwax-electron/beta-build/prerelease-v0.9.5/latest-mac.yml",
      },
    });
    const mod = await importFreshWithUpdaterMock();
    const result = await mod.checkForUpdates({ background: true });
    expect(result.hasUpdate).toBe(true);
    const state = mod.getUpdateState();
    expect(state.status).toBe("available");
    expect(state.version).toBe("0.9.5");
    expect(state.releaseDate).toBe("2026-09-16T00:00:00Z");
    expect(state.releaseNotes).toBe("release notes");
    expect(mockUpdaterSetFeedURL).toHaveBeenCalledWith({
      provider: "generic",
      url: "https://nuwa-packages.oss-rg-china-mainland.aliyuncs.com/nuwax-electron/beta-build/prerelease-v0.9.5/",
    });
  });

  it("手动检查（非 background）失败仍置 error 态（回归）", async () => {
    failNetRequest();
    const mod = await importFreshWithUpdaterMock();
    await mod.checkForUpdates();
    expect(mod.getUpdateState().status).toBe("error");
  });
});

describe("后台复检调度器（initAutoUpdater）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockDarwin();
    mockNetRequest.mockReset();
    mockNetRequest.mockImplementation(() => {
      throw new Error("HTTP 502 fetching latest.json");
    });
    mockUpdaterDownloadUpdate.mockReset();
    mockUpdaterDownloadUpdate.mockResolvedValue(undefined);
    mockAppOnce.mockReset();
    mockPowerMonitorOn.mockReset();
    process.env.NUWAX_UPDATE_CHECK_INTERVAL_MS = "60000";
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.NUWAX_UPDATE_CHECK_INTERVAL_MS;
  });

  it("启动 1s 首查 + 间隔后复检 + before-quit 停摆", async () => {
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null);
    expect(mockNetRequest).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(999);
    expect(mockNetRequest).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mockNetRequest).toHaveBeenCalledTimes(1);
    expect(
      mod.getBackgroundCheckDebugInfo().lastBackgroundCheckAt,
    ).not.toBeNull();
    expect(
      mod.getBackgroundCheckDebugInfo().nextBackgroundCheckAt,
    ).not.toBeNull();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(mockNetRequest).toHaveBeenCalledTimes(2);

    // before-quit 清定时器，调度链停止
    const quitHandler = mockAppOnce.mock.calls.find(
      (c) => c[0] === "before-quit",
    )?.[1] as (() => void) | undefined;
    expect(quitHandler).toBeTypeOf("function");
    quitHandler!();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(mockNetRequest).toHaveBeenCalledTimes(2);
    expect(mod.getBackgroundCheckDebugInfo().nextBackgroundCheckAt).toBeNull();
  });

  it("downloading 态跳过复检但调度链不断", async () => {
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null);

    // 进入 downloading 态后，不再改写当前下载目标。
    respondLatestJson({ version: "0.9.5" });
    await mod.downloadUpdate();
    mockNetRequest.mockClear();
    expect(mod.getUpdateState().status).toBe("downloading");

    await vi.advanceTimersByTimeAsync(10_000);
    expect(mockNetRequest).not.toHaveBeenCalled();
    expect(
      mod.getBackgroundCheckDebugInfo().nextBackgroundCheckAt,
    ).not.toBeNull();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(mockNetRequest).not.toHaveBeenCalled();
  });

  it("注册 powerMonitor resume 唤醒补查（30s 延迟）", async () => {
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null);
    expect(mockPowerMonitorOn).toHaveBeenCalledWith(
      "resume",
      expect.any(Function),
    );

    const resumeCb = mockPowerMonitorOn.mock.calls.find(
      (c) => c[0] === "resume",
    )![1] as () => void;
    resumeCb();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(mockNetRequest).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mockNetRequest).toHaveBeenCalledTimes(1);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// installUpdate：安装前清理必须 await 完成后才 quitAndInstall——
// fire-and-forget 会与秒级退出竞速，树杀（每引擎最长 5s）被截断而残留进程。
// ────────────────────────────────────────────────────────────────────────────
describe("installUpdate — 安装前清理 await 语义", () => {
  beforeEach(() => {
    mockWin32();
    mockExistsSync.mockImplementation((...args: unknown[]) =>
      String(args[0]).includes("Uninstall NuwaClaw.exe"),
    );
    mockUpdaterQuitAndInstall.mockClear();
    mockUpdaterOn.mockClear();
  });

  it("cleanup 未完成前不提交安装或退出，完成后才交接", async () => {
    vi.useFakeTimers();
    try {
      const { initAutoUpdater, installUpdate } =
        await importFreshWithUpdaterMock();

      let resolveCleanup!: () => void;
      const cleanupGate = new Promise<void>((r) => (resolveCleanup = r));
      let cleanupFinished = false;
      initAutoUpdater(
        () => null,
        async () => {
          await cleanupGate;
          cleanupFinished = true;
        },
        () => {},
      );

      const downloaded = mockUpdaterOn.mock.calls.find(([event]) => event === "update-downloaded")![1] as (info: unknown) => void;
      downloaded({ version: "0.9.5", downloadedFile: "C:/cache/update.exe" });
      const pending = installUpdate();
      await Promise.resolve();
      // 清理挂起中：不得触发安装
      expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
      expect(mockAppQuit).not.toHaveBeenCalled();
      expect(cleanupFinished).toBe(false);

      resolveCleanup();
      const result = await pending;
      expect(result.success).toBe(true);
      expect(cleanupFinished).toBe(true);
      expect(mockWindowsCommit).toHaveBeenCalledOnce();
      expect(mockAppQuit).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("清理被卡死时 10s 上限放行安装（不拖死安装流程）", async () => {
    vi.useFakeTimers();
    try {
      const { initAutoUpdater, installUpdate } =
        await importFreshWithUpdaterMock();

      initAutoUpdater(
        () => null,
        () => new Promise<void>(() => {}), // 永不 resolve
        () => {},
      );

      const downloaded = mockUpdaterOn.mock.calls.find(([event]) => event === "update-downloaded")![1] as (info: unknown) => void;
      downloaded({ version: "0.9.5", downloadedFile: "C:/cache/update.exe" });
      const pending = installUpdate();
      await vi.advanceTimersByTimeAsync(9_999);
      expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
      expect(mockAppQuit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const result = await pending;
      expect(result.success).toBe(true);
      expect(mockWindowsCommit).toHaveBeenCalledOnce();
      expect(mockAppQuit).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Linux deb：不走 electron-updater 的同步 pkexec，由 linuxDebInstaller 接管安装
// ────────────────────────────────────────────────────────────────────────────
describe("Linux deb 安装形态", () => {
  const DEB_PATH =
    "/home/u/.cache/nuwaclaw-updater/pending/NuwaClaw-0.9.5-amd64.deb";

  function mockDebPackage(type = "deb") {
    mockLinux();
    (process as any).resourcesPath = "/opt/NuwaClaw/resources";
    mockReadFileSync.mockImplementation((...args: unknown[]) => {
      if (String(args[0]) === "/opt/NuwaClaw/resources/package-type")
        return `${type}\n`;
      throw new Error("ENOENT");
    });
  }

  function emitUpdaterEvent(name: string, payload: unknown) {
    const handler = mockUpdaterOn.mock.calls.find((c) => c[0] === name)?.[1] as
      | ((info: unknown) => void)
      | undefined;
    expect(handler).toBeTypeOf("function");
    handler!(payload);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    mockUpdaterOn.mockClear();
    mockUpdaterQuitAndInstall.mockClear();
    mockAppRelaunch.mockClear();
    mockAppQuit.mockClear();
    mockInstallLinuxDeb.mockReset();
    mockScheduleLinuxDebRelaunch.mockReset().mockResolvedValue(undefined);
    mockReadFileSync.mockReset();
    mockReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT");
    });
    mockNetRequest.mockImplementation(() => {
      throw new Error("offline");
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (process as any).resourcesPath;
  });

  it("package-type 为 deb 时识别为 deb 安装，AppImage 与其他平台不是", async () => {
    mockDebPackage();
    expect((await importFresh()).isLinuxDebInstall()).toBe(true);

    mockDebPackage("AppImage");
    expect((await importFresh()).isLinuxDebInstall()).toBe(false);

    mockLinux();
    mockReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT");
    });
    expect((await importFresh()).isLinuxDebInstall()).toBe(false);

    mockDarwin();
    expect((await importFresh()).isLinuxDebInstall()).toBe(false);
  });

  it("deb 开启一键更新时仍不在普通退出时安装，AppImage 保持原策略", async () => {
    mockDebPackage();
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null, undefined, undefined, { installAfterDownload: true });
    expect(mod.getUpdateState().installAfterDownload).toBe(true);
    expect(lastFakeUpdater.autoInstallOnAppQuit).toBe(false);

    mockDebPackage("AppImage");
    const mod2 = await importFreshWithUpdaterMock();
    mod2.initAutoUpdater(() => null, undefined, undefined, { installAfterDownload: true });
    expect(mod2.getUpdateState().installAfterDownload).toBe(false);
    expect(lastFakeUpdater.autoInstallOnAppQuit).toBe(true);
  });

  it("手动点击后下载校验完成即请求系统授权，取消后复用安装包", async () => {
    mockDebPackage();
    respondLatestJson({ version: "0.9.5" });
    mockUpdaterCheckForUpdates.mockResolvedValueOnce(undefined);
    let finishDownload!: () => void;
    mockUpdaterDownloadUpdate.mockClear().mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { finishDownload = resolve; });
      emitUpdaterEvent("update-downloaded", { version: "0.9.5", downloadedFile: DEB_PATH });
    });
    mockInstallLinuxDeb.mockResolvedValueOnce({ ok: false, reason: "auth-failed" })
      .mockResolvedValueOnce({ ok: true });
    const cleanup = vi.fn(), markQuitting = vi.fn();
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null, cleanup, markQuitting, { installAfterDownload: true });

    const updating = mod.downloadUpdate();
    await vi.waitFor(() => expect(finishDownload).toBeTypeOf("function"));
    expect(mockInstallLinuxDeb).not.toHaveBeenCalled();
    finishDownload();
    expect(await updating).toEqual({
      success: false, canceled: true, error: "Claw.AutoUpdater.linuxAuthFailed",
    });
    expect(mod.getUpdateState()).toMatchObject({ status: "downloaded", version: "0.9.5", hint: undefined });
    expect(mockInstallLinuxDeb).toHaveBeenCalledWith(expect.objectContaining({ debPath: DEB_PATH }));
    expect(cleanup).not.toHaveBeenCalled();
    expect(markQuitting).not.toHaveBeenCalled();
    expect(mockAppQuit).not.toHaveBeenCalled();
    expect(lastFakeUpdater.autoInstallOnAppQuit).toBe(false);

    expect(await mod.installUpdate()).toEqual({ success: true });
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledOnce();
    expect(mockInstallLinuxDeb).toHaveBeenCalledTimes(2);
    expect(mockAppQuit).toHaveBeenCalledOnce();
  });

  it("安装成功且重启已安排后才清理并退出", async () => {
    mockDebPackage();
    const mod = await importFreshWithUpdaterMock();
    const markQuitting = vi.fn();
    const cleanup = vi.fn(async () => {});
    mod.initAutoUpdater(() => null, cleanup, markQuitting);
    emitUpdaterEvent("update-downloaded", {
      version: "0.9.5",
      downloadedFile: DEB_PATH,
    });
    mockInstallLinuxDeb.mockImplementation(async () => {
      // 授权框被取消或安装失败时服务一步都不能停：安装期间还没有任何清理
      expect(markQuitting).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
      // 系统授权框里写的是将要执行的程序，应用自己先说明一句
      expect(mod.getUpdateState()).toMatchObject({
        status: "installing",
        hint: "Claw.AutoUpdater.linuxAuthPrompt",
      });
      return { ok: true };
    });
    mockScheduleLinuxDebRelaunch.mockImplementationOnce(async () => {
      expect(mockInstallLinuxDeb).toHaveBeenCalledTimes(1);
      expect(markQuitting).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
      expect(mockAppQuit).not.toHaveBeenCalled();
    });

    const result = await mod.installUpdate();

    expect(result).toEqual({ success: true });
    expect(mockInstallLinuxDeb.mock.calls).toEqual([
      [{ debPath: DEB_PATH, logPath: "/home/u/.nuwaclaw/logs/update-install.log" }],
    ]);
    expect(markQuitting).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
    expect(mockScheduleLinuxDebRelaunch).toHaveBeenCalledWith({
      executable: process.execPath,
      args: process.argv.slice(1),
      logPath: "/home/u/.nuwaclaw/logs/update-install.log",
    });
    expect(mockAppRelaunch).not.toHaveBeenCalled();
    expect(mockAppQuit).toHaveBeenCalledTimes(1);
  });

  it("图形授权密码被拒绝时显示错误并允许重试", async () => {
    mockDebPackage();
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null);
    emitUpdaterEvent("update-downloaded", { version: "0.9.5", downloadedFile: DEB_PATH });
    mockInstallLinuxDeb.mockResolvedValueOnce({ ok: false, reason: "auth-rejected" });
    expect(await mod.installUpdate()).toEqual({ success: false, error: "Claw.AutoUpdater.linuxAuthRetry" });
    expect(mod.getUpdateState()).toMatchObject({ status: "error", error: "Claw.AutoUpdater.linuxAuthRetry" });
    expect(mockAppQuit).not.toHaveBeenCalled();
  });

  it.each([
    ["unavailable", "Claw.AutoUpdater.linuxManualInstall"],
    ["install-failed", "Claw.AutoUpdater.linuxInstallFailed"],
    ["needs-desktop-restart", "Claw.AutoUpdater.linuxNeedsDesktopRestart"],
  ])("%s 时返回错误，不清理、不重启，并撤掉安装中的提示", async (reason, errorKey) => {
    mockDebPackage();
    const mod = await importFreshWithUpdaterMock();
    const markQuitting = vi.fn();
    const cleanup = vi.fn(async () => {});
    mod.initAutoUpdater(() => null, cleanup, markQuitting);
    emitUpdaterEvent("update-downloaded", {
      version: "0.9.5",
      downloadedFile: DEB_PATH,
    });
    mockInstallLinuxDeb.mockResolvedValue({ ok: false, reason });

    const result = await mod.installUpdate();

    expect(result).toEqual({ success: false, error: errorKey });
    expect(mod.getUpdateState()).toMatchObject({ status: "error", error: errorKey });
    expect(mod.getUpdateState().hint).toBeUndefined();
    expect(markQuitting).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    expect(mockScheduleLinuxDebRelaunch).not.toHaveBeenCalled();
    expect(mockAppRelaunch).not.toHaveBeenCalled();
    expect(mockAppQuit).not.toHaveBeenCalled();
    expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
  });

  it("安装成功但无法安排重启时保留服务，后续点击只提示打开已安装的新版本", async () => {
    mockDebPackage();
    const mod = await importFreshWithUpdaterMock();
    const markQuitting = vi.fn();
    const cleanup = vi.fn(async () => {});
    mod.initAutoUpdater(() => null, cleanup, markQuitting);
    emitUpdaterEvent("update-downloaded", {
      version: "0.9.5",
      downloadedFile: DEB_PATH,
    });
    mockInstallLinuxDeb.mockResolvedValue({ ok: true });
    mockScheduleLinuxDebRelaunch.mockRejectedValueOnce(new Error("relaunch unavailable"));

    const restartRequired = { success: false, error: "Claw.AutoUpdater.linuxRestartAfterInstall" };
    expect(await mod.installUpdate()).toEqual(restartRequired);
    expect(await mod.installUpdate()).toEqual(restartRequired);
    expect(mockInstallLinuxDeb).toHaveBeenCalledTimes(1);
    expect(markQuitting).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    expect(mockAppQuit).not.toHaveBeenCalled();
    expect(mockAppRelaunch).not.toHaveBeenCalled();
  });

  it("尚未下载完成时不启动安装", async () => {
    mockDebPackage();
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null);

    const result = await mod.installUpdate();

    expect(result.success).toBe(false);
    expect(mockInstallLinuxDeb).not.toHaveBeenCalled();
  });

  it("安装进行中重复点击不会再次启动安装", async () => {
    mockDebPackage();
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null);
    emitUpdaterEvent("update-downloaded", {
      version: "0.9.5",
      downloadedFile: DEB_PATH,
    });
    let finish!: (value: unknown) => void;
    mockInstallLinuxDeb.mockReturnValue(new Promise((r) => (finish = r)));

    const first = mod.installUpdate();
    const second = await mod.installUpdate();
    expect(second.success).toBe(false);
    expect(mockInstallLinuxDeb).toHaveBeenCalledTimes(1);

    finish({ ok: true });
    expect(await first).toEqual({ success: true });
  });
});

describe("Windows / macOS 可选一键更新策略", () => {
  function emit(name: string, info: any = {}) {
    const handler = mockUpdaterOn.mock.calls.find(
      (call) => call[0] === name,
    )?.[1] as Function;
    expect(handler).toBeTypeOf("function");
    handler(info);
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    mockWin32();
    mockExistsSync.mockImplementation((file) =>
      String(file).includes("Uninstall NuwaClaw.exe"),
    );
    mockUpdaterOn.mockClear();
    mockUpdaterDownloadUpdate.mockReset();
    mockUpdaterQuitAndInstall.mockReset();
    mockUpdaterCheckForUpdates.mockReset();
    const { readSetting } = await import("../db");
    vi.mocked(readSetting).mockReturnValue("stable");
    respondLatestJson({ version: "0.9.5" });
    mockShowMessageBox.mockReset().mockResolvedValue({ response: 0 });
    mockUpdaterDownloadUpdate.mockImplementation(async () => {
      emit("update-downloaded", {
        version: "0.9.5",
        downloadedFile: "C:/cache/update.exe",
      });
      return ["C:/cache/update.exe"];
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.NUWAX_UPDATE_SERVER;
  });

  async function setup(enabled = true, cleanup = vi.fn(async () => {})) {
    const mod = await importFreshWithUpdaterMock();
    const markQuitting = vi.fn();
    mod.initAutoUpdater(
      () => null,
      cleanup,
      markQuitting,
      { installAfterDownload: enabled },
    );
    emit("update-available", { version: "0.9.5" });
    return { mod, cleanup, markQuitting };
  }

  it("macOS 更新事件将磁盘空间不足转换为可操作的提示", async () => {
    mockDarwin();
    const { mod } = await setup();
    emit("error", new Error("ditto: /cache/Nuwax.app: No space left on device ditto: Couldn't read pkzip signature."));
    expect(mod.getUpdateState()).toMatchObject({
      status: "error",
      error: "Claw.AutoUpdater.insufficientDiskSpace",
    });
  });

  it.each([
    new Error("ditto: No space left on device"),
    Object.assign(new Error("write failed"), { code: "ENOSPC" }),
    new Error("There is not enough space on the disk"),
  ])("下载更新遇到空间不足时返回提示并保留失败状态", async (error) => {
    mockDarwin();
    const { mod } = await setup();
    mockUpdaterDownloadUpdate.mockRejectedValueOnce(error);
    expect(await mod.downloadUpdate()).toEqual({
      success: false,
      error: "Claw.AutoUpdater.insufficientDiskSpace",
    });
    expect(mod.getUpdateState()).toMatchObject({
      status: "error",
      error: "Claw.AutoUpdater.insufficientDiskSpace",
    });
    expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
  });

  it("启动安装时空间不足也返回同一提示", async () => {
    mockDarwin();
    const { mod } = await setup();
    mockUpdaterQuitAndInstall.mockImplementationOnce(() => {
      throw new Error("No space left on device");
    });
    expect(await mod.downloadUpdate()).toEqual({
      success: false,
      error: "Claw.AutoUpdater.insufficientDiskSpace",
    });
    expect(mod.getUpdateState()).toMatchObject({
      status: "error",
      error: "Claw.AutoUpdater.insufficientDiskSpace",
    });
  });

  it("环境预检失败不关闭客户端、不清理服务、不在退出时重试，环境恢复可重新校验并安装", async () => {
    const { mod, cleanup, markQuitting } = await setup();
    mockWindowsInstallPreflight.mockRejectedValueOnce(new Error("PowerShell blocked by policy"));
    expect(await mod.downloadUpdate()).toEqual({ success: false, error: "PowerShell blocked by policy" });
    expect(cleanup).not.toHaveBeenCalled();
    expect(markQuitting).not.toHaveBeenCalled();
    expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
    expect(lastFakeUpdater.autoInstallOnAppQuit).toBe(false);
    expect(mod.getUpdateState()).toMatchObject({ status: "error", error: "PowerShell blocked by policy" });
    expect(await mod.installUpdate()).toEqual({ success: true });
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledTimes(2);
    expect(markQuitting).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(mockWindowsCommit).toHaveBeenCalledOnce();
    expect(mockAppQuit).toHaveBeenCalledOnce();
  });

  it("默认分步策略只下载，不自动清理或安装", async () => {
    const { mod, cleanup } = await setup(false);
    await mod.downloadUpdate();
    expect(mod.getUpdateState()).toMatchObject({
      status: "downloaded",
      installAfterDownload: false,
    });
    expect(cleanup).not.toHaveBeenCalled();
    expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
  });

  it("监控器启动失败时不设置退出标志、不清理服务，保留错误", async () => {
    const { mod, cleanup, markQuitting } = await setup();
    mockPrepareWindowsUpdate.mockRejectedValueOnce(new Error("Signed monitor blocked"));
    expect(await mod.downloadUpdate()).toMatchObject({ success: false, error: "Signed monitor blocked" });
    expect(cleanup).not.toHaveBeenCalled();
    expect(markQuitting).not.toHaveBeenCalled();
    expect(mockWindowsCommit).not.toHaveBeenCalled();
    expect(mockAppQuit).not.toHaveBeenCalled();
    expect(mod.getUpdateState()).toMatchObject({ status: "error", error: "Signed monitor blocked" });
  });
  it("监控器就绪后在提交前退出也不清理或关闭客户端", async () => {
    const { mod, cleanup, markQuitting } = await setup();
    mockWindowsCommit.mockImplementationOnce(() => { throw new Error("Monitor exited before commit"); });
    expect(await mod.downloadUpdate()).toMatchObject({ success: false, error: "Monitor exited before commit" });
    expect(mockWindowsCancel).toHaveBeenCalledOnce();
    expect(cleanup).not.toHaveBeenCalled();
    expect(markQuitting).not.toHaveBeenCalled();
    expect(mockAppQuit).not.toHaveBeenCalled();
  });

  it("启动时显示失败恢复提示，查看诊断后保留证据并记录已读", async () => {
    const acknowledge = vi.fn();
    mockInspectWindowsUpdate.mockResolvedValueOnce({
      kind: "failed", directory: "C:\\Users\\user\\.nuwaclaw\\updates\\attempt",
      targetVersion: "0.9.5", acknowledged: false, acknowledge,
    });
    mockShowMessageBox.mockResolvedValueOnce({ response: 1 });
    await setup();
    await vi.waitFor(() => expect(mockShellOpenPath).toHaveBeenCalledOnce());
    expect(mockShowMessageBox).toHaveBeenCalledWith(expect.objectContaining({
      type: "warning", title: "Claw.AutoUpdater.recoveryTitle", defaultId: 2, cancelId: 2,
    }));
    expect(acknowledge).toHaveBeenCalledOnce();
    expect(mockWindowsCommit).not.toHaveBeenCalled();
    expect(mockAppQuit).not.toHaveBeenCalled();
  });

  it("安装仍进行时不提供并发安装入口，已读故障不重复弹窗", async () => {
    mockInspectWindowsUpdate.mockResolvedValueOnce({
      kind: "in-progress", directory: "C:\\diagnostics", targetVersion: "0.9.5",
      acknowledged: false, acknowledge: vi.fn(),
    });
    await setup();
    await vi.waitFor(() => expect(mockShowMessageBox).toHaveBeenCalledOnce());
    expect(mockShowMessageBox.mock.calls[0][0].buttons).toEqual([
      "Claw.AutoUpdater.openDiagnostics", "Claw.AutoUpdater.later",
    ]);
    mockShowMessageBox.mockClear();
    mockInspectWindowsUpdate.mockResolvedValueOnce({
      kind: "failed", directory: "C:\\diagnostics", targetVersion: "0.9.5",
      acknowledged: true, acknowledge: vi.fn(),
    });
    await setup();
    await Promise.resolve();
    expect(mockShowMessageBox).not.toHaveBeenCalled();
  });

  it("已发现旧版本后再发布多个版本，下载前改用最新 feed 和发布说明", async () => {
    const { mod } = await setup(false);
    await mod.checkForUpdates({ background: true });
    respondLatestJson({
      version: "0.9.8",
      notes: "latest notes",
      pub_date: "2026-10-30T00:00:00Z",
      yml: { win: "https://example.invalid/v0.9.8/latest.yml" },
    });
    mockUpdaterDownloadUpdate.mockImplementation(async () => {
      expect(mockUpdaterSetFeedURL).toHaveBeenLastCalledWith({
        provider: "generic", url: "https://example.invalid/v0.9.8/",
      });
      emit("update-downloaded", { version: "0.9.8", downloadedFile: "C:/cache/update.exe" });
    });
    expect(await mod.downloadUpdate()).toEqual({ success: true });
    expect(mod.getUpdateState()).toMatchObject({
      status: "downloaded", version: "0.9.8", releaseNotes: "latest notes",
      releaseDate: "2026-10-30T00:00:00Z",
    });
  });

  it("下载等待在途检查，两个下载入口只下载一次且检查期间不提前下载", async () => {
    const { mod } = await setup(false);
    let finishCheck!: () => void;
    mockUpdaterCheckForUpdates.mockImplementationOnce(() => new Promise<void>((resolve) => { finishCheck = resolve; }));
    const firstCheck = mod.checkForUpdates({ background: true });
    const secondCheck = mod.checkForUpdates({ background: true });
    await vi.waitFor(() => expect(finishCheck).toBeTypeOf("function"));
    const firstDownload = mod.downloadUpdate();
    const secondDownload = mod.downloadUpdate();
    expect(mockUpdaterDownloadUpdate).not.toHaveBeenCalled();
    finishCheck();
    const results = await Promise.all([firstCheck, secondCheck, firstDownload, secondDownload]);
    expect(results[0]).toMatchObject({ hasUpdate: true, version: "0.9.5" });
    expect(results[1]).toEqual(results[0]);
    expect(mockUpdaterCheckForUpdates).toHaveBeenCalledTimes(1);
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledTimes(1);
  });

  it("核对最新目标失败时不下载、不安装，网络恢复后可重试", async () => {
    const { mod, cleanup } = await setup();
    mockNetRequest.mockImplementationOnce(() => { throw new Error("offline"); });
    expect(await mod.downloadUpdate()).toMatchObject({ success: false, error: "offline" });
    expect(mockUpdaterDownloadUpdate).not.toHaveBeenCalled();
    expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    expect(mod.getUpdateState()).toMatchObject({ status: "error", version: "0.9.5" });
    expect(await mod.downloadUpdate()).toEqual({ success: true });
  });

  it("正在下载和已下载时手动检查也不能改写目标", async () => {
    const { mod } = await setup(false);
    mockUpdaterDownloadUpdate.mockImplementationOnce(async () => {});
    await mod.downloadUpdate();
    mockUpdaterCheckForUpdates.mockClear();
    expect(await mod.checkForUpdates()).toMatchObject({ alreadyChecking: true });
    emit("update-downloaded", { version: "0.9.5" });
    expect(await mod.checkForUpdates()).toMatchObject({ alreadyChecking: true });
    expect(mockUpdaterCheckForUpdates).not.toHaveBeenCalled();
  });

  it("一次下载操作串起校验、清理、可见安装，并保留当前目录", async () => {
    const { mod, cleanup } = await setup();
    expect(await mod.downloadUpdate()).toEqual({ success: true });
    expect(mockWindowsInstallPreflight).toHaveBeenCalled();
    expect(lastFakeUpdater.autoInstallOnAppQuit).toBe(false);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
    expect(mockWindowsCommit).toHaveBeenCalledOnce();
    expect(mockAppQuit).toHaveBeenCalledOnce();
    expect(mockPrepareWindowsUpdate).toHaveBeenCalledWith(expect.objectContaining({
      currentExe: "C:\\Users\\user\\AppData\\Local\\Programs\\NuwaClaw\\NuwaClaw.exe",
      installerPath: "C:/cache/update.exe", targetVersion: "0.9.5",
    }));
    expect(mod.getUpdateState()).toMatchObject({
      status: "installing",
      installAfterDownload: true,
    });
  });

  it("两个入口同时点击、检查更新及安装后的再次点击均不重复执行", async () => {
    let finish!: () => void;
    const cleanup = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const { mod } = await setup(true, cleanup);
    const first = mod.downloadUpdate();
    const second = mod.installUpdate();
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1));
    expect(await mod.checkForUpdates()).toMatchObject({
      alreadyChecking: true,
    });
    expect(mockUpdaterCheckForUpdates).toHaveBeenCalledTimes(1);
    expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
    finish();
    await Promise.all([first, second]);
    await mod.downloadUpdate();
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledTimes(1);
    expect(mockWindowsCommit).toHaveBeenCalledOnce();
  });

  it("已有已校验缓存时，安装入口直接复用，不再次下载", async () => {
    const { mod } = await setup();
    emit("update-downloaded", {
      version: "0.9.5",
      downloadedFile: "C:/cache/update.exe",
    });
    await mod.installUpdate();
    expect(mockUpdaterDownloadUpdate).not.toHaveBeenCalled();
    expect(mockWindowsCommit).toHaveBeenCalledOnce();
  });

  it("下载或校验失败不清理、不安装，下一次点击可以重试", async () => {
    const { mod, cleanup } = await setup();
    mockUpdaterDownloadUpdate.mockRejectedValueOnce(
      new Error("checksum mismatch"),
    );
    expect(await mod.downloadUpdate()).toEqual({
      success: false,
      error: "checksum mismatch",
    });
    expect(mod.getUpdateState()).toMatchObject({
      status: "error",
      error: "checksum mismatch",
    });
    expect(cleanup).not.toHaveBeenCalled();
    expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
    expect(await mod.downloadUpdate()).toEqual({ success: true });
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledTimes(2);
    expect(mockWindowsCommit).toHaveBeenCalledOnce();
  });

  it("下载时网络变化后自动重试，不显示中间错误并在成功后显示已下载", async () => {
    mockLinux();
    const { mod } = await setup(false);
    mockUpdaterDownloadUpdate.mockImplementationOnce(async () => {
      const error = new Error("net::ERR_NETWORK_CHANGED");
      emit("error", error);
      throw error;
    }).mockImplementationOnce(async () => {
      emit("update-downloaded", { version: "0.9.5", downloadedFile: "/cache/update.deb" });
    });

    const download = mod.downloadUpdate();
    await vi.waitFor(() => expect(mockUpdaterDownloadUpdate).toHaveBeenCalledTimes(1));
    expect(mod.getUpdateState()).toMatchObject({ status: "downloading", error: undefined });
    await vi.advanceTimersByTimeAsync(500);
    expect(await download).toEqual({ success: true });
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledTimes(2);
    expect(mod.getUpdateState()).toMatchObject({ status: "downloaded", error: undefined });
  });

  it("网络持续变化时最多重试三次并报告错误", async () => {
    mockLinux();
    const { mod, cleanup } = await setup(false);
    mockUpdaterDownloadUpdate.mockImplementation(async () => {
      const error = new Error("net::ERR_NETWORK_CHANGED");
      emit("error", error);
      throw error;
    });

    const download = mod.downloadUpdate();
    await vi.waitFor(() => expect(mockUpdaterDownloadUpdate).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(3_500);
    expect(await download).toEqual({ success: false, error: "net::ERR_NETWORK_CHANGED" });
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledTimes(4);
    expect(mod.getUpdateState()).toMatchObject({ status: "error", error: "net::ERR_NETWORK_CHANGED" });
    expect(cleanup).not.toHaveBeenCalled();
  });

  it("macOS 未启用策略时保持分步安装", async () => {
    mockDarwin();
    const { mod, cleanup } = await setup(false);
    await mod.downloadUpdate();
    expect(mod.getUpdateState().installAfterDownload).toBe(false);
    expect(cleanup).not.toHaveBeenCalled();
    expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
  });

  it("macOS 下载校验完成前不退出，完成后一次清理并安装，不写入 NSIS 路径", async () => {
    mockDarwin();
    let finish!: () => void;
    mockUpdaterDownloadUpdate.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = () => {
            emit("update-downloaded", {
              version: "0.9.5",
              downloadedFile: "/cache/update.zip",
            });
            resolve();
          };
        }),
    );
    const { mod, cleanup } = await setup();
    expect(mod.getUpdateState().installAfterDownload).toBe(true);
    const first = mod.downloadUpdate();
    const second = mod.installUpdate();
    await vi.waitFor(() =>
      expect(mockUpdaterDownloadUpdate).toHaveBeenCalledTimes(1),
    );
    expect(cleanup).not.toHaveBeenCalled();
    expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
    finish();
    expect(await first).toEqual({ success: true });
    expect(await second).toEqual({ success: true });
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(mockUpdaterQuitAndInstall).toHaveBeenCalledTimes(1);
    expect(mockUpdaterQuitAndInstall).toHaveBeenCalledWith(false, true);
    expect(lastFakeUpdater.installDirectory).toBeUndefined();
    expect(lastFakeUpdater.autoRunAppAfterInstall).toBe(true);
    expect(mockShowMessageBox).not.toHaveBeenCalled();
    await mod.installUpdate();
    expect(mockUpdaterQuitAndInstall).toHaveBeenCalledTimes(1);
  });

  it("macOS 已下载时直接复用缓存；下载校验失败留在当前版本并允许重试", async () => {
    mockDarwin();
    const { mod, cleanup } = await setup();
    mockUpdaterDownloadUpdate.mockRejectedValueOnce(
      new Error("checksum mismatch"),
    );
    expect(await mod.downloadUpdate()).toEqual({
      success: false,
      error: "checksum mismatch",
    });
    expect(cleanup).not.toHaveBeenCalled();
    expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
    emit("update-downloaded", {
      version: "0.9.5",
      downloadedFile: "/cache/update.zip",
    });
    expect(await mod.installUpdate()).toEqual({ success: true });
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdaterQuitAndInstall).toHaveBeenCalledTimes(1);
    expect(lastFakeUpdater.installDirectory).toBeUndefined();
  });

  it("Linux 即使设置策略也保持分步安装", async () => {
    mockLinux();
    const { mod } = await setup();
    await mod.downloadUpdate();
    expect(mod.getUpdateState().installAfterDownload).toBe(false);
    expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
  });

  it.each(["win32", "darwin"])(
    "%s 菜单/托盘只确认一次，下载完成后不再弹第二次安装确认",
    async (platform) => {
      if (platform === "darwin") mockDarwin();
      process.env.NUWAX_UPDATE_SERVER = "http://127.0.0.1:45678";
      const { readSetting } = await import("../db");
      vi.mocked(readSetting).mockReturnValue("stable");
      const { mod } = await setup();
      mockUpdaterCheckForUpdates.mockResolvedValue({
        updateInfo: { version: "0.9.5" },
      });
      await mod.showUpdateDialogFlow();
      expect(mockShowMessageBox).toHaveBeenCalledTimes(1);
      if (platform === "win32") {
        expect(mockWindowsCommit).toHaveBeenCalledOnce();
        expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
      } else {
        expect(mockUpdaterQuitAndInstall).toHaveBeenCalledOnce();
        expect(mockWindowsCommit).not.toHaveBeenCalled();
      }
    },
  );

  it("后台复检遵循同一个自定义源，不覆盖为默认 OSS 源", async () => {
    process.env.NUWAX_UPDATE_SERVER = "http://127.0.0.1:45678";
    const { readSetting } = await import("../db");
    vi.mocked(readSetting).mockReturnValue("stable");
    mockNetRequest.mockClear();
    mockUpdaterCheckForUpdates.mockResolvedValue({
      updateInfo: { version: "0.9.5" },
    });
    const { mod } = await setup();
    await vi.advanceTimersByTimeAsync(1000);
    expect(mockUpdaterCheckForUpdates).toHaveBeenCalledTimes(1);
    expect(mockNetRequest).not.toHaveBeenCalled();
    expect(mod.getUpdateState()).toMatchObject({
      status: "available",
      version: "0.9.5",
    });
  });
});

describe("自动下载更新（默认关闭）", () => {
  let preference: unknown;

  function emitDownloaded() {
    const handler = mockUpdaterOn.mock.calls.find(call => call[0] === "update-downloaded")?.[1] as (info: unknown) => void;
    handler({ version: "0.9.5", downloadedFile: "/cache/update.zip" });
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    mockDarwin();
    preference = null;
    delete process.env.NUWAX_UPDATE_SERVER;
    mockAppVersion.mockReturnValue("0.9.4");
    mockExistsSync.mockImplementation(file => String(file).includes("Uninstall NuwaClaw.exe"));
    mockUpdaterOn.mockClear();
    mockUpdaterCheckForUpdates.mockReset().mockResolvedValue(undefined);
    mockUpdaterDownloadUpdate.mockReset().mockImplementation(async () => { emitDownloaded(); });
    mockUpdaterQuitAndInstall.mockReset();
    mockAppOnce.mockClear();
    mockPowerMonitorOn.mockClear();
    mockShellOpenExternal.mockClear();
    mockUnlink.mockClear();
    const { readSetting } = await import("../db");
    vi.mocked(readSetting).mockImplementation(key => key === "update_auto_download" ? preference : null);
    respondLatestJson({ version: "0.9.5" });
  });

  afterEach(async () => {
    vi.clearAllTimers();
    vi.useRealTimers();
    delete (process as any).resourcesPath;
    const { readSetting } = await import("../db");
    vi.mocked(readSetting).mockReset();
  });

  it.each([null, false, "true", 1])("%s 不自动下载，手动下载仍可用", async value => {
    preference = value;
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null);
    expect(await mod.checkForUpdates({ background: true })).toMatchObject({ hasUpdate: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(mockUpdaterDownloadUpdate).not.toHaveBeenCalled();
    expect(mod.getUpdateState().status).toBe("available");
    expect(await mod.downloadUpdate()).toEqual({ success: true });
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledOnce();
    expect(mod.getUpdateState().status).toBe("downloaded");
  });

  it.each(["win32", "darwin", "linux-deb"])("%s 启动后自动下载，即使手动更新策略是一键安装也不重启", async platform => {
    if (platform === "win32") mockWin32();
    if (platform === "linux-deb") {
      mockLinux();
      (process as any).resourcesPath = "/opt/NuwaClaw/resources";
      mockReadFileSync.mockReturnValueOnce("deb\n");
    }
    mockInstallLinuxDeb.mockClear();
    preference = true;
    const cleanup = vi.fn(), markQuitting = vi.fn();
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null, cleanup, markQuitting, { installAfterDownload: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(mod.getUpdateState().installAfterDownload).toBe(true);
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledOnce();
    expect(mod.getUpdateState()).toMatchObject({ status: "downloaded", version: "0.9.5" });
    if (platform === "darwin") expect(lastFakeUpdater.autoInstallOnAppQuit).toBe(false);
    expect(cleanup).not.toHaveBeenCalled();
    expect(markQuitting).not.toHaveBeenCalled();
    expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
    expect(mockInstallLinuxDeb).not.toHaveBeenCalled();
    expect(mockWindowsCommit).not.toHaveBeenCalled();
    expect(mockAppQuit).not.toHaveBeenCalled();
    await mod.checkForUpdates({ background: true });
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledOnce();
  });

  it("发现新版后开启设置立即下载，无需重启或等待下一次定时检查", async () => {
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null);
    await mod.checkForUpdates({ background: true });
    preference = true;
    mod.refreshAutoDownloadPreference();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledOnce();
    expect(mod.getUpdateState().status).toBe("downloaded");
  });

  it("准备下载时关闭设置，不再启动传输，仍可手动下载", async () => {
    preference = true;
    let finishCheck!: () => void;
    mockUpdaterCheckForUpdates.mockImplementationOnce(async () => undefined)
      .mockImplementationOnce(() => new Promise<void>(resolve => { finishCheck = resolve; }));
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null);
    await mod.checkForUpdates({ background: true });
    await vi.waitFor(() => expect(finishCheck).toBeTypeOf("function"));
    preference = false;
    mod.refreshAutoDownloadPreference();
    finishCheck();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockUpdaterDownloadUpdate).not.toHaveBeenCalled();
    expect(await mod.downloadUpdate()).toEqual({ success: true });
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledOnce();
  });

  it("并发检查只启动一次自动下载，失败保留错误且后续检查可重试", async () => {
    preference = true;
    mockUpdaterDownloadUpdate.mockRejectedValueOnce(new Error("checksum mismatch"));
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null);
    await Promise.all([mod.checkForUpdates({ background: true }), mod.checkForUpdates({ background: true })]);
    await vi.advanceTimersByTimeAsync(0);
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledOnce();
    expect(mod.getUpdateState()).toMatchObject({ status: "error", error: "checksum mismatch" });
    await mod.checkForUpdates({ background: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledTimes(2);
    expect(mod.getUpdateState().status).toBe("downloaded");
  });

  it("已下载后定时检查更高版本并替换，只删除更新器目录里的旧包", async () => {
    preference = true;
    const emit = (version: string) => {
      const handler = mockUpdaterOn.mock.calls.find(call => call[0] === "update-downloaded")![1] as (info: unknown) => void;
      handler({ version, downloadedFile: `/cache/pending/update-${version}.zip` });
    };
    let next = "0.9.5";
    mockUpdaterDownloadUpdate.mockImplementation(async () => emit(next));
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mod.getUpdateState()).toMatchObject({ status: "downloaded", version: "0.9.5" });
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledTimes(1);
    expect(mod.getUpdateState().status).toBe("downloaded");
    next = "0.9.7";
    respondLatestJson({ version: next });
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(mod.getUpdateState()).toMatchObject({ status: "downloaded", version: next });
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledTimes(2);
    expect(mockUnlink).toHaveBeenCalledOnce();
    expect(mockUnlink).toHaveBeenCalledWith("/cache/pending/update-0.9.5.zip");
    expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
  });

  it("已下载后复检失败或源版本回退时，保留原包和安装状态", async () => {
    preference = true;
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null);
    await vi.advanceTimersByTimeAsync(1000);
    respondLatestJson({ version: "0.9.4" });
    await mod.checkForUpdates({ background: true });
    expect(mod.getUpdateState()).toMatchObject({ status: "downloaded", version: "0.9.5" });
    mockNetRequest.mockImplementation(() => { throw new Error("offline"); });
    await mod.checkForUpdates({ background: true });
    expect(mod.getUpdateState()).toMatchObject({ status: "downloaded", version: "0.9.5" });
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledOnce();
    expect(mockUnlink).not.toHaveBeenCalled();
  });

  it("新版下载失败不会删除旧包或在退出时安装旧版本，后续检查可重试", async () => {
    preference = true;
    mockUpdaterDownloadUpdate.mockImplementation(async () => {
      const handler = mockUpdaterOn.mock.calls.find(call => call[0] === "update-downloaded")![1] as (info: unknown) => void;
      handler({ version: "0.9.5", downloadedFile: "/cache/pending/update-0.9.5.zip" });
    });
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null);
    await vi.advanceTimersByTimeAsync(1000);
    respondLatestJson({ version: "0.9.6" });
    mockUpdaterDownloadUpdate.mockRejectedValueOnce(new Error("offline"));
    await mod.checkForUpdates({ background: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(mod.getUpdateState()).toMatchObject({ status: "error" });
    expect(lastFakeUpdater.autoInstallOnAppQuit).toBe(false);
    expect(mockUnlink).not.toHaveBeenCalled();
    mockUpdaterDownloadUpdate.mockImplementation(async () => {
      const handler = mockUpdaterOn.mock.calls.find(call => call[0] === "update-downloaded")![1] as (info: unknown) => void;
      handler({ version: "0.9.6", downloadedFile: "/cache/pending/update-0.9.6.zip" });
    });
    await mod.checkForUpdates({ background: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(mod.getUpdateState()).toMatchObject({ status: "downloaded", version: "0.9.6" });
    expect(mockUnlink).toHaveBeenCalledWith("/cache/pending/update-0.9.5.zip");
  });

  it("新版元数据与安装清单不一致时保留已下载的版本", async () => {
    preference = true;
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null);
    await vi.advanceTimersByTimeAsync(1000);
    respondLatestJson({ version: "0.9.7" });
    mockUpdaterCheckForUpdates.mockResolvedValueOnce({ updateInfo: { version: "0.9.6" } });
    const result = await mod.checkForUpdates({ background: true });
    expect(result.error).toContain("manifest");
    expect(mod.getUpdateState()).toMatchObject({ status: "downloaded", version: "0.9.5" });
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledOnce();
    expect(mockUnlink).not.toHaveBeenCalled();
  });

  it("已下载后关闭自动下载，不主动替换现有安装包", async () => {
    preference = true;
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null);
    await vi.advanceTimersByTimeAsync(1000);
    preference = false;
    respondLatestJson({ version: "0.9.6" });
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(mod.getUpdateState()).toMatchObject({ status: "downloaded", version: "0.9.5" });
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledOnce();
    expect(mockUnlink).not.toHaveBeenCalled();
  });

  it("托盘更新入口在下载完成后提示更新客户端并直接安装", async () => {
    preference = true;
    mockShowMessageBox.mockReset().mockResolvedValue({ response: 0 });
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null, undefined, undefined, { installAfterDownload: true });
    await vi.advanceTimersByTimeAsync(1000);
    await mod.showUpdateDialogFlow();
    expect(mockShowMessageBox).toHaveBeenCalledOnce();
    expect(mockShowMessageBox.mock.calls[0][0]).toMatchObject({
      detail: "Claw.AutoUpdater.updateDownloaded",
      buttons: ["Claw.About.updateClient", "Claw.AutoUpdater.later"],
    });
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledOnce();
    expect(mockUpdaterQuitAndInstall).toHaveBeenCalledOnce();
  });

  it("复检期间用户点击更新，等待新版本替换后再安装", async () => {
    preference = true;
    let next = "0.9.5";
    mockUpdaterDownloadUpdate.mockImplementation(async () => {
      const handler = mockUpdaterOn.mock.calls.find(call => call[0] === "update-downloaded")![1] as (info: unknown) => void;
      handler({ version: next, downloadedFile: `/cache/pending/update-${next}.zip` });
    });
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null, undefined, undefined, { installAfterDownload: true });
    await vi.advanceTimersByTimeAsync(1000);
    next = "0.9.6";
    respondLatestJson({ version: next });
    let finish!: () => void;
    mockUpdaterCheckForUpdates.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const check = mod.checkForUpdates({ background: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(finish).toBeTypeOf("function");
    const install = mod.installUpdate();
    expect(mockUpdaterQuitAndInstall).not.toHaveBeenCalled();
    finish();
    await check;
    expect(await install).toEqual({ success: true });
    expect(mod.getUpdateState()).toMatchObject({ status: "installing", version: next });
    expect(mockUpdaterDownloadUpdate).toHaveBeenCalledTimes(2);
    expect(mockUpdaterQuitAndInstall).toHaveBeenCalledOnce();
  });

  it("检查失败或没有新版时不自动下载", async () => {
    preference = true;
    const mod = await importFreshWithUpdaterMock();
    mod.initAutoUpdater(() => null);
    respondLatestJson({ version: "0.9.4" });
    await mod.checkForUpdates({ background: true });
    mockNetRequest.mockImplementation(() => { throw new Error("offline"); });
    await mod.checkForUpdates({ background: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(mockUpdaterDownloadUpdate).not.toHaveBeenCalled();
  });

  it("MSI 安装保持手动下载引导，不自动下载或打开网页", async () => {
    preference = true;
    mockWin32();
    mockExistsSync.mockReturnValue(false);
    const mod = await importFreshWithUpdaterMock();
    mod._setRegistryAdapterForTest({
      searchUninstallKeysByDisplayName: () => ["HKLM\\Uninstall\\Nuwax"],
      queryValue: (_key, value) => value === "DisplayName" ? "NuwaClaw" : "MsiExec.exe /I{PRODUCT}",
    });
    mod.initAutoUpdater(() => null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(mod.getUpdateState().canAutoUpdate).toBe(false);
    expect(mockUpdaterDownloadUpdate).not.toHaveBeenCalled();
    expect(mockShellOpenExternal).not.toHaveBeenCalled();
  });

  it("开发运行只检查，不自动下载", async () => {
    preference = true;
    const { app } = await import("electron");
    Object.defineProperty(app, "isPackaged", { value: false, configurable: true });
    try {
      const mod = await importFreshWithUpdaterMock();
      mod.initAutoUpdater(() => null);
      await vi.advanceTimersByTimeAsync(1000);
      expect(mod.getUpdateState().status).toBe("available");
      expect(mockUpdaterDownloadUpdate).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(app, "isPackaged", { value: true, configurable: true });
    }
  });
});
