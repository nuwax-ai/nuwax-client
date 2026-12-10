/**
 * OpenCode / nuwaxcode 插件依赖共享
 *
 * 问题：XDG_CONFIG_HOME 隔离后，每个 project home 会在
 *   .config/opencode/ 下 npm install @opencode-ai/plugin → ~60MB node_modules
 *
 * 方案：
 *   ~/.nuwaclaw/shared/opencode-plugin/{version}/node_modules  全局一份
 *   project/.config/opencode/node_modules → 链接到上述目录
 *
 * 跨平台链接策略（Windows 使用 junction）：
 *   - Windows：directory junction（无需管理员 / Developer Mode）
 *   - macOS / Linux：symbolic link (type=dir)
 *   - 链接失败：记录警告并跳过（引擎仍可自行安装，不阻断启动）
 *
 * 安装来源（内网离线方案 specs/intranet-offline-runtime-bundles.md）：
 *   共享目录未就绪时优先从随包目录复制（resources/opencode-plugin，版本与
 *   引擎一致），复制失败或随包缺失/版本不一致才回落 npm install；应用
 *   启动后由 bootstrap/startup.ts 后台预热，会话与预热共用同一次进行中
 *   的任务（P6），复制走暂存 + 整体换入（atomicDirCopy）。
 */

import { execFile, spawn, type ChildProcess } from "child_process";
import * as fs from "fs";
import * as path from "path";
import log from "electron-log";
import { getAppDataDir, getResourcesPath } from "../../system/appPaths";
import { getAppEnv } from "../../system/appEnv";
import { isWindows } from "../../system/shellEnv";
import {
  getBundledOpencodePlugin,
  type BundledOpencodePlugin,
} from "../../system/bundledRuntime";
import { getAcpSetupBudgets, setupTimeoutMessage } from "./acpSetupBudgets";
import { copyDirReplacing } from "../../utils/atomicDirCopy";

const PLUGIN_PACKAGE = "@opencode-ai/plugin";
const SHARED_SEGMENT = "shared";
const OPENCODE_PLUGIN_SEGMENT = "opencode-plugin";

export type EnsureOpencodePluginLinkResult = {
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  version?: string;
  sharedDir?: string;
  linkPath?: string;
  linkType?: "junction" | "dir" | "none";
};

/** 解析插件版本：优先 bundled nuwaxcode .version（与引擎插件版本对齐） */
export function resolveOpencodePluginVersion(): string | null {
  const versionFile = path.join(getResourcesPath(), "nuwaxcode", ".version");
  try {
    if (fs.existsSync(versionFile)) {
      const v = fs.readFileSync(versionFile, "utf-8").trim();
      if (v) return sanitizeVersionSegment(v);
    }
  } catch (err) {
    log.warn("[OpencodePluginShare] Failed to read nuwaxcode .version:", err);
  }
  return null;
}

/** 拒绝路径穿越；版本号一般是 1.17.5，非法字符替换为下划线 */
export function sanitizeVersionSegment(version: string): string {
  const trimmed = version.trim();
  if (!trimmed) return "unknown";
  return trimmed.replace(/[/\\]/g, "_").replace(/\.\./g, "_");
}

export function getSharedOpencodePluginRoot(): string {
  return path.join(getAppDataDir(), SHARED_SEGMENT, OPENCODE_PLUGIN_SEGMENT);
}

export function getSharedOpencodePluginDir(version: string): string {
  return path.join(
    getSharedOpencodePluginRoot(),
    sanitizeVersionSegment(version),
  );
}

function pluginPackageJson(version: string): string {
  return JSON.stringify(
    {
      dependencies: {
        [PLUGIN_PACKAGE]: version,
      },
    },
    null,
    2,
  );
}

function sharedNodeModulesReady(sharedDir: string): boolean {
  const nm = path.join(sharedDir, "node_modules", "@opencode-ai", "plugin");
  return fs.existsSync(nm);
}

/**
 * npm install 没有内建超时；网络卡住时会拖住引擎启动（它在 spawn 之前被 await）。
 * 到点按进程树收掉：Windows 上经 shell 启动，只杀 npm.cmd 会留下子进程。
 */
const DEFAULT_NPM_INSTALL_TIMEOUT_MS = 40_000;

function killInstallProcess(proc: ChildProcess): void {
  const pid = proc.pid;
  if (!pid) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // 已退出
    }
    return;
  }
  if (isWindows()) {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], () => {});
    return;
  }
  try {
    proc.kill("SIGKILL");
  } catch {
    // 已退出
  }
}

function runNpmInstallInDir(
  cwd: string,
  version: string,
  timeoutMs: number = DEFAULT_NPM_INSTALL_TIMEOUT_MS,
): Promise<{ success: boolean; error?: string }> {
  return new Promise((resolve) => {
    const npmCmd = isWindows() ? "npm.cmd" : "npm";
    const args = [
      "install",
      "--omit=dev",
      "--no-fund",
      "--no-audit",
      `${PLUGIN_PACKAGE}@${version}`,
    ];
    const env = { ...process.env, ...getAppEnv() };
    log.info(
      `[OpencodePluginShare] Installing ${PLUGIN_PACKAGE}@${version} into ${cwd} (timeout ${timeoutMs}ms)`,
    );
    const proc = spawn(npmCmd, args, {
      cwd,
      env,
      stdio: "pipe",
      shell: isWindows(),
    });
    let settled = false;
    let stderr = "";
    const settle = (result: { success: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      killInstallProcess(proc);
      log.warn(
        `[OpencodePluginShare] npm install timed out after ${timeoutMs}ms; continuing without the shared plugin`,
      );
      settle({
        success: false,
        error: setupTimeoutMessage("plugin install", timeoutMs),
      });
    }, Math.max(0, timeoutMs));
    proc.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    proc.on("error", (error) => {
      settle({ success: false, error: error.message });
    });
    proc.on("close", (code) => {
      if (code === 0) settle({ success: true });
      else
        settle({
          success: false,
          error: stderr.trim() || `npm install exited ${code}`,
        });
    });
  });
}

/** ensureSharedOpencodePlugin / warmSharedOpencodePlugin 的结果形态 */
interface SharedPluginResult {
  ok: boolean;
  sharedDir: string;
  error?: string;
}

/**
 * 进行中的共享插件准备任务（规格 P6：会话启动时复用同一次任务）。
 *
 * 以 sharedDir 为键：同版本并发调用共用同一次复制，不同版本互不影响；
 * 任务结束（无论成败）后从 Map 删除，失败结果不缓存。
 * allowNpmFallback=false 是 warm 发起的「只复制、不回落 npm」任务。
 */
interface InflightSharedPluginTask {
  promise: Promise<SharedPluginResult>;
  allowNpmFallback: boolean;
}

const inflightSharedPluginTasks = new Map<string, InflightSharedPluginTask>();

/**
 * 把随包插件目录复制到共享目录（暂存 + 整体换入，见 atomicDirCopy）。
 * 成功记一行 info 带耗时；失败抛出，由调用方决定回落与否；
 * 换入后删不干净的旧目录由 onLeftover 记一行 warn。
 */
async function copyBundledPlugin(
  bundled: BundledOpencodePlugin,
  sharedDir: string,
): Promise<void> {
  const startedAt = Date.now();
  await copyDirReplacing(bundled.dir, sharedDir, {
    onLeftover: (dir) =>
      log.warn(
        `[OpencodePluginShare] Bundled plugin replace left old dir behind: ${dir}`,
      ),
  });
  log.info(
    `[OpencodePluginShare] Copied bundled plugin ${PLUGIN_PACKAGE}@${bundled.version} to ${sharedDir} (${Date.now() - startedAt}ms)`,
  );
}

/**
 * 单次准备任务（不进 Map，不带并发去重）：
 * 1. 共享目录已就绪 → 直接成功（P1）。
 * 2. 随包命中（存在且版本等于请求版本）→ 复制；复制没抛错但仍不就绪，
 *    视同复制失败（半成品内容不可用）。allowNpmFallback=false（warm）到
 *    此为止；true（ensure）记 warn 后往下走。
 * 3. 现有 npm 安装路径，原样保留（P3：随包缺失/版本不一致；P4：回落）。
 */
async function runSharedPluginTask(
  version: string,
  sharedDir: string,
  allowNpmFallback: boolean,
): Promise<SharedPluginResult> {
  if (sharedNodeModulesReady(sharedDir)) {
    return { ok: true, sharedDir };
  }

  const bundled = getBundledOpencodePlugin();
  const bundledHit = bundled && bundled.version === version ? bundled : null;
  if (!allowNpmFallback && !bundledHit) {
    // warm（不回落 npm）只在随包命中时动作：预检（warmSharedOpencodePlugin）
    // 之后随包随时可能缺失/失效（开关、资源被删），任务体自身保证这一不变量，
    // 绝不落进下面的 npm 安装段
    return {
      ok: false,
      sharedDir,
      error: `bundled opencode plugin unavailable for version ${version}`,
    };
  }
  if (bundledHit) {
    let copyError: unknown = null;
    try {
      await copyBundledPlugin(bundledHit, sharedDir);
      if (!sharedNodeModulesReady(sharedDir)) {
        copyError = new Error(
          "bundled plugin copied but shared node_modules missing",
        );
      }
    } catch (err) {
      copyError = err;
    }
    if (copyError === null) {
      return { ok: true, sharedDir };
    }
    log.warn("[OpencodePluginShare] Bundled plugin copy failed:", copyError);
    if (!allowNpmFallback) {
      return {
        ok: false,
        sharedDir,
        error:
          copyError instanceof Error ? copyError.message : String(copyError),
      };
    }
  }

  fs.mkdirSync(sharedDir, { recursive: true });

  const pkgPath = path.join(sharedDir, "package.json");
  if (!fs.existsSync(pkgPath)) {
    fs.writeFileSync(pkgPath, pluginPackageJson(version) + "\n", "utf-8");
  }

  // 写明依赖后再 install，便于 npm / 排障查看
  fs.writeFileSync(pkgPath, pluginPackageJson(version) + "\n", "utf-8");
  const install = await runNpmInstallInDir(
    sharedDir,
    version,
    getAcpSetupBudgets().pluginInstallHardMs,
  );
  if (!install.success) {
    return { ok: false, sharedDir, error: install.error };
  }
  if (!sharedNodeModulesReady(sharedDir)) {
    return {
      ok: false,
      sharedDir,
      error: "npm install finished but plugin package missing",
    };
  }
  return { ok: true, sharedDir };
}

function startSharedPluginTask(
  version: string,
  sharedDir: string,
  allowNpmFallback: boolean,
): Promise<SharedPluginResult> {
  const task: InflightSharedPluginTask = {
    allowNpmFallback,
    promise: runSharedPluginTask(version, sharedDir, allowNpmFallback).finally(
      () => {
        // 任务结束（无论成败）后清掉：失败结果不缓存，下次调用起全新任务
        inflightSharedPluginTasks.delete(sharedDir);
      },
    ),
  };
  inflightSharedPluginTasks.set(sharedDir, task);
  return task.promise;
}

/**
 * 取共享插件准备任务；已有进行中的任务则复用同一次（P6）。
 *
 * warm（allowNpmFallback=false）直接复用任何既有任务的结果；ensure 等
 * warm 发起（不许回落）的任务且结果不 ok 时，自己再起一个允许 npm 的
 * 任务（随包仍命中就再试一次复制，再失败才 npm）——ensure 不能因为
 * 「等了一个不许回落的任务」而丢掉自己的 npm 安装。
 */
function startOrJoinSharedPluginTask(
  version: string,
  allowNpmFallback: boolean,
): Promise<SharedPluginResult> {
  const sharedDir = getSharedOpencodePluginDir(version);
  const existing = inflightSharedPluginTasks.get(sharedDir);
  if (!existing) {
    return startSharedPluginTask(version, sharedDir, allowNpmFallback);
  }
  if (!allowNpmFallback || existing.allowNpmFallback) {
    return existing.promise;
  }
  return existing.promise.then((result) =>
    // 重试期间第三个调用者通过递归共用这次新任务，不重复起任务
    result.ok ? result : startOrJoinSharedPluginTask(version, true),
  );
}

/**
 * 确保共享目录已安装指定版本插件（幂等）；随包优先复制、失败回落 npm，
 * 与后台预热共用同一次进行中的任务（P6）。
 */
export async function ensureSharedOpencodePlugin(
  version: string,
): Promise<SharedPluginResult> {
  return startOrJoinSharedPluginTask(version, true);
}

/**
 * 应用启动后的后台预热（spec 4.2「应用启动后在后台先复制一份」）：
 * 引擎版本与随包插件都有且版本相等才动作；只复制，失败不回落 npm
 * （后台不该自己跑安装）；与 ensure 共用同一次进行中的任务。
 * 返回共享目录是否就绪。
 */
export async function warmSharedOpencodePlugin(): Promise<boolean> {
  const version = resolveOpencodePluginVersion();
  if (!version) {
    return false;
  }
  const bundled = getBundledOpencodePlugin();
  if (!bundled || bundled.version !== version) {
    return false;
  }
  const result = await startOrJoinSharedPluginTask(version, false);
  return result.ok;
}

function pathIsSymlinkOrJunction(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function readLinkTarget(p: string): string | null {
  try {
    if (!pathIsSymlinkOrJunction(p)) return null;
    return fs.readlinkSync(p);
  } catch {
    return null;
  }
}

/**
 * 将 shared node_modules 链接到 isolated home 的 .config/opencode/node_modules。
 * Windows 用 junction，Unix 用 dir symlink。
 */
export function linkSharedOpencodePluginNodeModules(
  isolatedHome: string,
  sharedDir: string,
): EnsureOpencodePluginLinkResult {
  const configDir = path.join(isolatedHome, ".config", "opencode");
  const linkPath = path.join(configDir, "node_modules");
  const sharedNm = path.join(sharedDir, "node_modules");
  const version =
    path.basename(sharedDir) === OPENCODE_PLUGIN_SEGMENT
      ? undefined
      : path.basename(sharedDir);

  if (!fs.existsSync(sharedNm)) {
    return {
      ok: false,
      reason: "shared node_modules missing",
      sharedDir,
      linkPath,
      version,
      linkType: "none",
    };
  }

  fs.mkdirSync(configDir, { recursive: true });

  // 对齐 package.json 版本，便于引擎/人工检查
  if (version) {
    const pkgPath = path.join(configDir, "package.json");
    fs.writeFileSync(pkgPath, pluginPackageJson(version) + "\n", "utf-8");
  }

  // 已指向正确目标则跳过
  const existingTarget = readLinkTarget(linkPath);
  if (existingTarget) {
    const resolvedExisting = path.resolve(configDir, existingTarget);
    const resolvedShared = path.resolve(sharedNm);
    if (
      resolvedExisting === resolvedShared ||
      path.normalize(existingTarget) === path.normalize(sharedNm)
    ) {
      return {
        ok: true,
        skipped: true,
        reason: "already linked",
        sharedDir,
        linkPath,
        version,
        linkType: isWindows() ? "junction" : "dir",
      };
    }
  }

  // 去掉错误链接或实体目录（实体为历史每项目安装残留）
  try {
    if (fs.existsSync(linkPath) || pathIsSymlinkOrJunction(linkPath)) {
      fs.rmSync(linkPath, { recursive: true, force: true });
    }
  } catch (err) {
    log.warn(
      `[OpencodePluginShare] Failed to remove existing node_modules at ${linkPath}:`,
      err,
    );
    return {
      ok: false,
      reason: "cannot replace existing node_modules",
      sharedDir,
      linkPath,
      version,
      linkType: "none",
    };
  }

  const linkType = isWindows() ? "junction" : "dir";
  try {
    // Windows: junction 不要求管理员；目标须为绝对路径
    // Unix: dir symlink
    fs.symlinkSync(sharedNm, linkPath, linkType);
    log.info(
      `[OpencodePluginShare] Linked ${linkPath} -> ${sharedNm} (${linkType})`,
    );
    return {
      ok: true,
      sharedDir,
      linkPath,
      version,
      linkType,
    };
  } catch (err) {
    log.warn(
      `[OpencodePluginShare] ${linkType} link failed, engine may install its own copy:`,
      err,
    );
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
      sharedDir,
      linkPath,
      version,
      linkType: "none",
    };
  }
}

/**
 * nuwaxcode 启动前：确保共享插件已安装，并链接进 isolated HOME。
 * 失败不抛错，避免阻断引擎启动。
 */
export async function prepareOpencodePluginShareForHome(
  isolatedHome: string,
  versionOverride?: string | null,
): Promise<EnsureOpencodePluginLinkResult> {
  const version = versionOverride || resolveOpencodePluginVersion();
  if (!version) {
    return {
      ok: false,
      skipped: true,
      reason: "nuwaxcode version unknown; skip plugin share",
      linkType: "none",
    };
  }

  try {
    const ensured = await ensureSharedOpencodePlugin(version);
    if (!ensured.ok) {
      log.warn(
        `[OpencodePluginShare] ensure shared plugin failed: ${ensured.error}`,
      );
      return {
        ok: false,
        reason: ensured.error,
        version,
        sharedDir: ensured.sharedDir,
        linkType: "none",
      };
    }
    return linkSharedOpencodePluginNodeModules(isolatedHome, ensured.sharedDir);
  } catch (err) {
    log.warn("[OpencodePluginShare] prepare failed:", err);
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
      version,
      linkType: "none",
    };
  }
}
