/**
 * App 环境变量构建 — getAppEnv() 与镜像源配置
 *
 * 所有 spawned 子进程通过此模块获得统一的隔离环境：
 * - 应用内 node/npm/uv 优先于系统 PATH
 * - 镜像源由运行时配置覆盖
 */

import * as path from "path";
import * as fs from "fs";
import log from "electron-log";
import type { MirrorField } from "@shared/types/electron";
import { NPM_MIRRORS, UV_MIRRORS, DEFAULT_MIRROR_CONFIG } from "../constants";
import { isWindows } from "./shellEnv";
import { getAppDataDir, getAppBinDir } from "./appPaths";
import { redactUrlCredentials } from "../utils/logRedact";
import {
  getUvBinPath,
  ensureUvInAppBin,
  getRipgrepBinPath,
  getTtydBinPath,
  getBundledNodeBinDir,
  getBundledGitBinDir,
  getBundledGitBashPath,
  getElectronNodeBinDir,
  getNuwaxcodeBundledBinPath,
} from "./binaryLocator";
import { compareVersions } from "./dependencyUtils";

let appEnvBuildCount = 0;

function nextAppEnvLogLevel(): "info" | "debug" {
  appEnvBuildCount += 1;
  return appEnvBuildCount === 1 ? "info" : "debug";
}

function logAppEnv(
  level: "info" | "debug",
  message: string,
  ...args: unknown[]
): void {
  if (level === "info") {
    log.info(message, ...args);
  } else {
    log.debug(message, ...args);
  }
}

// ==================== Mirror / Registry ====================

/** 预置镜像源 */
export const MIRROR_PRESETS = {
  npm: {
    official: NPM_MIRRORS.OFFICIAL,
    taobao: NPM_MIRRORS.TAOBAO,
    tencent: NPM_MIRRORS.TENCENT,
  },
  uv: {
    official: UV_MIRRORS.OFFICIAL,
    tuna: UV_MIRRORS.TUNA,
    aliyun: UV_MIRRORS.ALIYUN,
    tencent: UV_MIRRORS.TENCENT,
  },
} as const;

export interface MirrorConfig {
  npmRegistry: string;
  uvIndexUrl: string;
  pythonInstallMirror?: string;
  caCertFile?: string;
  nativeTls?: boolean;
  insecureHosts?: string[];
  /** 来自自定义配置（文件、环境变量、SQLite、服务端）的字段。决定哪些变量只对自定义源输出。 */
  customFields: readonly MirrorField[];
}

/** npm 仓库地址必须带末尾斜杠：内嵌的 Bun 遇到不带斜杠的地址会把路径丢掉。 */
export function ensureTrailingSlash(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}

const DEFAULT_MIRROR: MirrorConfig = {
  npmRegistry: DEFAULT_MIRROR_CONFIG.npmRegistry,
  uvIndexUrl: DEFAULT_MIRROR_CONFIG.uvIndexUrl,
  customFields: [],
};

/** 运行时缓存，避免每次 spawn 都读 SQLite */
let _mirrorConfig: MirrorConfig = { ...DEFAULT_MIRROR };

/**
 * 把运行时镜像状态整体重置回内置预设（可选项与 customFields 清空）。重新生效
 * （mirrorConfig.applyMirrorConfig）先重置再设置本次的值：配置里消失的字段
 * （如去掉证书三项）不能残留着继续生效。setMirrorConfig 本身保持局部更新
 * 语义，供依赖检测等调用方单独更新一项。
 */
export function resetMirrorConfig(): void {
  _mirrorConfig = { ...DEFAULT_MIRROR };
}

/** 设置镜像配置（持久化由调用方负责写 settings） */
export function setMirrorConfig(
  config: Partial<Omit<MirrorConfig, "customFields">>,
  customFields?: readonly MirrorField[],
): void {
  if (config.npmRegistry !== undefined)
    _mirrorConfig.npmRegistry = config.npmRegistry;
  if (config.uvIndexUrl !== undefined) _mirrorConfig.uvIndexUrl = config.uvIndexUrl;
  if (config.pythonInstallMirror !== undefined)
    _mirrorConfig.pythonInstallMirror = config.pythonInstallMirror;
  if (config.caCertFile !== undefined) _mirrorConfig.caCertFile = config.caCertFile;
  if (config.nativeTls !== undefined) _mirrorConfig.nativeTls = config.nativeTls;
  if (config.insecureHosts !== undefined)
    _mirrorConfig.insecureHosts = [...config.insecureHosts];
  if (customFields !== undefined) _mirrorConfig.customFields = [...customFields];
  // 只打脱敏后的地址，不打整个配置对象（地址可能内嵌账号密码）。
  // debug 级：每次生效的正式日志是 applyMirrorConfig 的 [Mirrors] effective:
  // 一行（内容重复的这行保留给排查用）
  log.debug(
    `[Dependencies] Mirror config updated: npm=${redactUrlCredentials(_mirrorConfig.npmRegistry)}, ` +
      `pypi=${redactUrlCredentials(_mirrorConfig.uvIndexUrl)}, ` +
      `python=${_mirrorConfig.pythonInstallMirror ? redactUrlCredentials(_mirrorConfig.pythonInstallMirror) : "-"}, ` +
      `ca=${_mirrorConfig.caCertFile ?? "-"}, ` +
      `nativeTls=${_mirrorConfig.nativeTls ?? false}, ` +
      `insecureHosts=${_mirrorConfig.insecureHosts?.length ?? 0}, ` +
      `customFields=${_mirrorConfig.customFields.join(",")}`,
  );
}

export function getMirrorConfig(): MirrorConfig {
  return {
    ..._mirrorConfig,
    insecureHosts: _mirrorConfig.insecureHosts
      ? [..._mirrorConfig.insecureHosts]
      : undefined,
    customFields: [..._mirrorConfig.customFields],
  };
}

/**
 * 镜像源环境变量（输出规则见规格 4.4）：
 * - NPM_CONFIG_REGISTRY / UV_DEFAULT_INDEX 总是输出；npm 地址一律带末尾斜杠
 *   （内嵌 Bun 不带斜杠会把路径丢掉）。
 * - NPM_CONFIG_FETCH_RETRIES / COREPACK_NPM_REGISTRY 只对自定义 npm 源输出，
 *   PIP_INDEX_URL 只对自定义 PyPI 源输出（机器上自己装的 pip 走它）；
 *   预设用户不输出这三个，公网用户的环境变量除 UV_INDEX_URL 改名外不变。
 * 纯函数：getAppEnv() 每次 spawn 都会执行，不在这里读文件或设置。
 */
export function buildMirrorEnv(mirror: MirrorConfig): Record<string, string> {
  const env: Record<string, string> = {
    NPM_CONFIG_REGISTRY: ensureTrailingSlash(mirror.npmRegistry),
    UV_DEFAULT_INDEX: mirror.uvIndexUrl,
  };

  if (mirror.customFields.includes("npmRegistry")) {
    env.NPM_CONFIG_FETCH_RETRIES = "1";
    env.COREPACK_NPM_REGISTRY = env.NPM_CONFIG_REGISTRY;
  }
  if (mirror.customFields.includes("pypiIndexUrl")) {
    env.PIP_INDEX_URL = mirror.uvIndexUrl;
  }
  if (mirror.pythonInstallMirror) {
    env.UV_PYTHON_INSTALL_MIRROR = mirror.pythonInstallMirror;
  }
  if (mirror.caCertFile) {
    env.NODE_EXTRA_CA_CERTS = mirror.caCertFile;
  }
  // UV_NATIVE_TLS 只在 nativeTls 为真时输出；显式 false 与未配置都视为关
  if (mirror.nativeTls) {
    env.UV_NATIVE_TLS = "1";
  }
  if (mirror.insecureHosts && mirror.insecureHosts.length > 0) {
    // uv 用空格分隔这个环境变量里的多个主机；逗号连接会被当成端口的一部分
    // 而拒绝启动（invalid port for --trusted-host）
    env.UV_INSECURE_HOST = mirror.insecureHosts.join(" ");
  }

  return env;
}

/** 当前生效镜像配置的环境变量：getAppEnv 与终端合并共用同一输出。 */
export function getMirrorEnv(): Record<string, string> {
  return buildMirrorEnv(getMirrorConfig());
}

// ==================== System PATH ====================

let cachedSystemPaths: string[] | null = null;

function getSystemPaths(): string[] {
  if (cachedSystemPaths) return cachedSystemPaths;

  const systemPath = process.env.PATH || "";
  const pathSep = isWindows() ? ";" : ":";
  const allPaths = systemPath.split(pathSep).filter(Boolean);

  const excludedPatterns = ["/node_modules/", "\\node_modules\\"];

  cachedSystemPaths = allPaths.filter((p) => {
    const normalizedPath = path.normalize(p).toLowerCase();
    return !excludedPatterns.some((pattern) =>
      normalizedPath.includes(pattern.toLowerCase()),
    );
  });

  const fallbackPaths: string[] = [];

  if (process.platform === "darwin") {
    const electronPath = process.execPath.replace(
      /\/Contents\/MacOS\/.*/,
      "/Contents/Frameworks/Electron Framework.framework/Versions/Current/node/bin",
    );
    if (fs.existsSync(electronPath)) fallbackPaths.push(electronPath);

    fallbackPaths.push(
      "/usr/local/bin",
      "/opt/homebrew/bin",
      "/usr/bin",
      "/bin",
    );

    const homeMac = process.env.HOME || "";
    if (homeMac) {
      const localBin = path.join(homeMac, ".local", "bin");
      if (fs.existsSync(localBin)) fallbackPaths.push(localBin);
    }

    const home = process.env.HOME || "";
    if (home) {
      const nvmDir = process.env.NVM_DIR || path.join(home, ".nvm");
      if (fs.existsSync(nvmDir)) {
        const nvmVersionsDir = path.join(nvmDir, "versions", "node");
        if (fs.existsSync(nvmVersionsDir)) {
          const versions = fs
            .readdirSync(nvmVersionsDir)
            .filter((v) => v.startsWith("v"));
          if (versions.length > 0) {
            const latestVersion = versions
              .sort((a, b) =>
                compareVersions(a.replace(/^v/, ""), b.replace(/^v/, "")),
              )
              .pop();
            if (latestVersion) {
              fallbackPaths.push(
                path.join(nvmVersionsDir, latestVersion, "bin"),
              );
            }
          }
        }
      }

      const fnmDir = path.join(home, ".fnm");
      if (fs.existsSync(fnmDir)) {
        const fnmNodeDir = path.join(fnmDir, "node-installations");
        if (fs.existsSync(fnmNodeDir)) {
          const versions = fs
            .readdirSync(fnmNodeDir)
            .filter((v) => v.startsWith("v"));
          if (versions.length > 0) {
            const latestVersion = versions
              .sort((a, b) =>
                compareVersions(a.replace(/^v/, ""), b.replace(/^v/, "")),
              )
              .pop();
            if (latestVersion) {
              fallbackPaths.push(
                path.join(fnmNodeDir, latestVersion, "installation", "bin"),
              );
            }
          }
        }
      }
    }
  } else if (process.platform === "linux") {
    const homeLinux = process.env.HOME || "";
    if (homeLinux) {
      const localBin = path.join(homeLinux, ".local", "bin");
      if (fs.existsSync(localBin)) fallbackPaths.push(localBin);
    }
    fallbackPaths.push("/usr/local/bin", "/usr/bin", "/bin");
  } else if (isWindows()) {
    const home = process.env.USERPROFILE || process.env.HOME || "";
    const programFiles = process.env.PROGRAMFILES || "C:\\Program Files";
    const programFilesX86 =
      process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";

    if (home) {
      fallbackPaths.push(path.join(home, "AppData", "Roaming", "npm"));
    }
    fallbackPaths.push(
      path.join(programFiles, "nodejs"),
      path.join(programFilesX86, "nodejs"),
      "C:\\Windows\\system32",
      "C:\\Windows",
    );
  }

  const allSystemPaths = [...cachedSystemPaths];
  for (const fp of fallbackPaths) {
    if (fs.existsSync(fp) && !allSystemPaths.includes(fp)) {
      allSystemPaths.push(fp);
    }
  }

  cachedSystemPaths = allSystemPaths;
  return cachedSystemPaths;
}

/** Git Bash 用 POSIX `:` 分隔；优先保留 python/uv 路径供 ensure-python.sh 恢复。 */
function buildOriginalPathPosix(pathEntries: string[]): string {
  const MAX_ORIGINAL_PATH_ENTRIES = 20;
  const isPythonOrUv = (entry: string): boolean => {
    const lower = entry.toLowerCase();
    return lower.includes("python") || lower.includes("uv");
  };
  const pythonEntries = pathEntries.filter(isPythonOrUv);
  const otherEntries = pathEntries.filter((e) => !isPythonOrUv(e));
  const limitedEntries = [...pythonEntries, ...otherEntries].slice(
    0,
    MAX_ORIGINAL_PATH_ENTRIES,
  );
  return limitedEntries.map((p) => p.replace(/\\/g, "/")).join(":");
}

// ==================== getAppEnv ====================

export interface GetAppEnvOptions {
  /**
   * 是否包含系统 PATH。
   * - true: 包含（默认，适用于需要访问系统工具的进程）
   * - false: 仅应用内集成路径（适用于 MCP 代理等需要精简环境的进程）
   * @default true
   */
  includeSystemPath?: boolean;
}

export function getAppEnv(opts?: GetAppEnvOptions): Record<string, string> {
  const { includeSystemPath = true } = opts ?? {};

  const appDataDir = getAppDataDir();
  const nodeModulesBin = path.join(appDataDir, "node_modules", ".bin");
  const appBin = getAppBinDir();

  ensureUvInAppBin();
  const uvBinPath = getUvBinPath();
  const uvBin = fs.existsSync(uvBinPath)
    ? path.dirname(uvBinPath)
    : fs.existsSync(path.join(appBin, isWindows() ? "uv.exe" : "uv"))
      ? appBin
      : "";

  const pathSep = isWindows() ? ";" : ":";

  const uvDataDir = path.join(appDataDir, "uv");
  const uvToolBinDir = uvBin ? path.join(uvDataDir, "tools", "bin") : "";

  const npmCacheDir = path.join(appDataDir, "npm-cache");
  const pnpmHome = path.join(appDataDir, "pnpm", "global");

  const mirror = getMirrorConfig();

  const bundledNodeBinDir = getBundledNodeBinDir();
  const bundledGitBinDir = getBundledGitBinDir();
  const bundledGitBashPath = getBundledGitBashPath();
  const electronNodeBinDir = getElectronNodeBinDir();

  const ripgrepBinPath = getRipgrepBinPath();
  const ripgrepBinDir = fs.existsSync(ripgrepBinPath)
    ? path.dirname(ripgrepBinPath)
    : "";

  const ttydBinPath = getTtydBinPath();
  const ttydBinDir = fs.existsSync(ttydBinPath)
    ? path.dirname(ttydBinPath)
    : "";

  const nuwaxcodeBinPath = getNuwaxcodeBundledBinPath();
  const nuwaxcodeBinDir = nuwaxcodeBinPath
    ? path.dirname(nuwaxcodeBinPath)
    : "";

  const systemPathPaths = includeSystemPath ? getSystemPaths() : [];

  const priorityPathParts = [
    bundledNodeBinDir,
    electronNodeBinDir,
    bundledGitBinDir,
    ttydBinDir,
    uvBin,
    ripgrepBinDir,
    nuwaxcodeBinDir,
    uvToolBinDir,
    pnpmHome,
    nodeModulesBin,
    appBin,
    ...systemPathPaths,
  ].filter(Boolean);

  const seen = new Set<string>();
  const dedupedParts: string[] = [];
  for (const p of priorityPathParts) {
    const key = isWindows() ? p.toLowerCase() : p;
    if (seen.has(key)) continue;
    seen.add(key);
    dedupedParts.push(p);
  }
  const priorityPath = dedupedParts.join(pathSep);

  const detailLevel = nextAppEnvLogLevel();
  if (detailLevel === "debug") {
    logAppEnv(
      "debug",
      `[getAppEnv] PATH rebuilt (${process.platform}, segments=${dedupedParts.length}, includeSystemPath=${includeSystemPath})`,
    );
  } else {
    logAppEnv("info", `[getAppEnv] PATH priority (${process.platform}):`);
    logAppEnv(
      "info",
      `[getAppEnv]   1. Bundled Node.js 24: ${bundledNodeBinDir || "(not found)"}`,
    );
    logAppEnv(
      "info",
      `[getAppEnv]   2. Electron Node: ${electronNodeBinDir || "(not found)"}`,
    );
    logAppEnv(
      "info",
      `[getAppEnv]   3. Bundled Git: ${bundledGitBinDir || (isWindows() ? "(not found)" : "(macOS/Linux using system)")}`,
    );
    logAppEnv(
      "info",
      `[getAppEnv]   4. uv/uvx (bundled preferred): ${uvBin || "(not found, falling back to system PATH)"}`,
    );
    logAppEnv(
      "info",
      `[getAppEnv]   4.5 ripgrep (bundled): ${ripgrepBinDir || "(not found)"}`,
    );
    logAppEnv("info", `[getAppEnv]   5. node_modules: ${nodeModulesBin}`);
    logAppEnv("info", `[getAppEnv]   6. app bin: ${appBin}`);
    logAppEnv(
      "info",
      `[getAppEnv]   7. System PATH fallback: ${systemPathPaths.slice(0, 3).join(", ")}...`,
    );
    const pathSegments = priorityPath.split(pathSep);
    const uvRelated = pathSegments.filter(
      (p) => p && (p.includes("uv") || p.includes("nuwaclaw")),
    );
    logAppEnv(
      "info",
      `[getAppEnv] uv/uvx trace: uv-related segments in PATH=${uvRelated.length}, top 5=${uvRelated.slice(0, 5).join(" | ") || "(none)"}`,
    );
  }

  const env: Record<string, string | undefined> = {
    PATH: priorityPath,
    NODE_PATH: path.join(appDataDir, "node_modules"),
    NODE_ENV: process.env.NODE_ENV || "production",
    NPM_CONFIG_CACHE: npmCacheDir,
    NPM_CONFIG_PREFIX: appDataDir,
    ...buildMirrorEnv(mirror),
    NPM_CONFIG_USERCONFIG: path.join(appDataDir, ".npmrc"),
    NO_UPDATE_NOTIFIER: "true",
    PNPM_HOME: pnpmHome,
    PNPM_STORE_DIR: path.join(appDataDir, "pnpm", "store"),
    PNPM_CACHE_DIR: path.join(appDataDir, "pnpm", "cache"),
    PNPM_STATE_DIR: path.join(appDataDir, "pnpm", "state"),
    UV_TOOL_DIR: path.join(uvDataDir, "tools"),
    UV_TOOL_BIN_DIR: uvToolBinDir,
    UV_CACHE_DIR: path.join(uvDataDir, "cache"),
    UV_PYTHON_INSTALL_DIR: path.join(uvDataDir, "python"),
    UV_NO_INSTALL: "1",
    HOME: process.env.HOME || process.env.USERPROFILE,
    USER: process.env.USER || process.env.USERNAME,
    USERNAME: process.env.USERNAME || process.env.USER,
    LANG: process.env.LANG || "en_US.UTF-8",
    TZ: process.env.TZ,
    ...(isWindows()
      ? { USERPROFILE: process.env.USERPROFILE || process.env.HOME }
      : {}),
  };

  const cleanEnv: Record<string, string> = {};
  for (const [key, val] of Object.entries(env)) {
    if (val !== undefined) cleanEnv[key] = val;
  }

  if (bundledNodeBinDir) {
    cleanEnv.NUWAXCODE_NODE_DIR = bundledNodeBinDir;
    cleanEnv.CLAUDE_CODE_NODE_DIR = bundledNodeBinDir;
  }

  if (bundledGitBashPath) {
    // claude-code-acp-ts 等引擎读取；nuwaxcode 走 OPENCODE_CONFIG_CONTENT.shell（见 acpEngine）
    cleanEnv.NUWAXCODE_GIT_BASH_PATH = bundledGitBashPath;
    cleanEnv.CLAUDE_CODE_GIT_BASH_PATH = bundledGitBashPath;
    cleanEnv.MSYS2_PATH_TYPE = "inherit";
  }

  if (bundledGitBinDir) {
    cleanEnv.NUWAXCODE_GIT_BIN_DIR = bundledGitBinDir;
    cleanEnv.CLAUDE_CODE_GIT_BIN_DIR = bundledGitBinDir;
  }

  if (ripgrepBinDir) {
    cleanEnv.NUWAXCODE_RIPGREP_DIR = ripgrepBinDir;
    cleanEnv.CLAUDE_CODE_RIPGREP_DIR = ripgrepBinDir;
  }

  if (isWindows()) {
    const windowsCriticalEnvVars: Record<string, string> = {
      SystemRoot:
        process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\windows",
      windir:
        process.env.windir ||
        process.env.WINDIR ||
        process.env.SystemRoot ||
        "C:\\windows",
      COMSPEC: process.env.COMSPEC || "C:\\windows\\system32\\cmd.exe",
      SYSTEMDRIVE: process.env.SYSTEMDRIVE || "C:",
      PATHEXT:
        process.env.PATHEXT ||
        ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC",
    };
    for (const [key, value] of Object.entries(windowsCriticalEnvVars)) {
      if (!cleanEnv[key]) {
        cleanEnv[key] = value;
        logAppEnv(
          detailLevel,
          `[getAppEnv] Adding Windows system env var: ${key}=${value}`,
        );
      }
    }

    const windowsSystemPathEntries = [
      "C:\\Windows\\System32",
      "C:\\Windows\\System32\\Wbem",
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0",
      "C:\\Windows\\System32\\OpenSSH",
    ];
    let currentPath = cleanEnv.PATH || "";
    const currentPathLower = currentPath.split(";").map((p) => p.toLowerCase());
    for (const sysPath of windowsSystemPathEntries) {
      if (!currentPathLower.includes(sysPath.toLowerCase())) {
        currentPath = currentPath + ";" + sysPath;
        cleanEnv.PATH = currentPath;
      }
    }

    if (includeSystemPath) {
      try {
        const { execSync } = require("child_process");
        const psScript = [
          '$machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")',
          '$userPath = [Environment]::GetEnvironmentVariable("Path", "User")',
          '[Console]::Write("$machinePath;$userPath")',
        ].join("; ");
        const encodedCommand = Buffer.from(psScript, "utf16le").toString(
          "base64",
        );
        const result = execSync(
          `powershell -NoProfile -NonInteractive -EncodedCommand ${encodedCommand}`,
          { encoding: "utf-8", timeout: 10000, windowsHide: true },
        );
        const registryPath = result.trim();
        if (registryPath) {
          const registryEntries = registryPath
            .split(";")
            .map((entry: string) => entry.trim())
            .filter(Boolean);
          const MAX_REGISTRY_PATH_ENTRIES = 10;
          const existingPaths = new Set(
            currentPath.split(";").map((p) => p.toLowerCase()),
          );
          const missingEntries: string[] = [];
          for (const entry of registryEntries) {
            if (missingEntries.length >= MAX_REGISTRY_PATH_ENTRIES) {
              logAppEnv(
                detailLevel,
                `[getAppEnv] Registry PATH entry limit reached (${MAX_REGISTRY_PATH_ENTRIES}), skipping remaining entries`,
              );
              break;
            }
            if (!existingPaths.has(entry.toLowerCase())) {
              missingEntries.push(entry);
              existingPaths.add(entry.toLowerCase());
            }
          }
          if (missingEntries.length > 0) {
            cleanEnv.PATH = currentPath + ";" + missingEntries.join(";");
            logAppEnv(
              detailLevel,
              `[getAppEnv] Appended ${missingEntries.length} PATH entries from registry`,
            );
          }
        }
      } catch (error) {
        log.warn(`[getAppEnv] Failed to read registry PATH: ${error}`);
      }
    } else {
      logAppEnv(
        detailLevel,
        `[getAppEnv] Skipping registry PATH read (includeSystemPath=false)`,
      );
    }

    // 须在 registry PATH 合并之后构建，否则用户 Python 目录不会进入 ORIGINAL_PATH。
    if (includeSystemPath && bundledGitBashPath) {
      const allPathEntries = (cleanEnv.PATH || "").split(";").filter(Boolean);
      cleanEnv.ORIGINAL_PATH = buildOriginalPathPosix(allPathEntries);
      logAppEnv(
        detailLevel,
        `[getAppEnv] Set ORIGINAL_PATH (${allPathEntries.length} entries, python/uv prioritized)`,
      );
    }
  }

  cleanEnv.NUWACLAW_RUNTIME = "1";

  return cleanEnv;
}

/**
 * 包管理器共享缓存相关环境变量。
 * HOME / XDG_CACHE_HOME 重定向到 isolated home 后，这些键必须重新写回 ~/.nuwaclaw 共享路径，
 * 否则 pnpm/npm/uv 会落到每个 project home 的 .cache/.npm，造成 run/ 目录膨胀。
 */
export const SHARED_PACKAGE_MANAGER_CACHE_ENV_KEYS = [
  "NPM_CONFIG_CACHE",
  "PNPM_HOME",
  "PNPM_STORE_DIR",
  "PNPM_CACHE_DIR",
  "PNPM_STATE_DIR",
  "UV_CACHE_DIR",
  "UV_TOOL_DIR",
  "UV_TOOL_BIN_DIR",
  // 防止 uv python 落到 isolated home 的 XDG_DATA_HOME/.local/share/uv
  "UV_PYTHON_INSTALL_DIR",
] as const;

/**
 * 在 HOME/XDG 隔离之后，强制把包管理器缓存路径写回 getAppEnv() 的共享目录。
 */
export function applySharedPackageManagerCacheEnv(
  env: Record<string, string>,
  appEnv: Record<string, string>,
): void {
  for (const key of SHARED_PACKAGE_MANAGER_CACHE_ENV_KEYS) {
    const value = appEnv[key];
    if (value) {
      env[key] = value;
    }
  }
}
