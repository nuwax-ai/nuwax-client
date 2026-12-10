/**
 * 依赖安装 — npm 本地包的安装与串行队列管理
 */

import * as path from "path";
import * as fs from "fs";
import { spawn } from "child_process";
import log from "electron-log";
import { APP_NAME_IDENTIFIER } from "@shared/constants";
import { isWindows } from "./shellEnv";
import { getAppDataDir } from "./appPaths";
import { getAppEnv } from "./appEnv";
import { detectNpmPackage } from "./dependencyChecker";
import { getBundledPnpm, type BundledPnpm } from "./bundledRuntime";
import { copyDirReplacing } from "../utils/atomicDirCopy";

function runNpmInstall(
  packageName: string,
  appDataDir: string,
  options?: { registry?: string; version?: string },
): Promise<{
  success: boolean;
  version?: string;
  binPath?: string;
  error?: string;
}> {
  return new Promise((resolve) => {
    const npmCmd = isWindows() ? "npm.cmd" : "npm";
    const args = ["install", "--save"];

    if (options?.version) {
      args.push(`${packageName}@${options.version}`);
    } else {
      args.push(packageName);
    }
    if (options?.registry) args.push(`--registry=${options.registry}`);

    log.info(`[Dependencies] Installing ${packageName} in ${appDataDir}...`);

    const proc = spawn(npmCmd, args, {
      cwd: appDataDir,
      env: { ...process.env, ...getAppEnv() },
      stdio: "pipe",
      shell: isWindows(),
    });

    let stderr = "";
    proc.stderr?.on("data", (data) => {
      stderr += data.toString();
    });
    proc.on("error", (error) => {
      log.error(`[Dependencies] Install error:`, error);
      resolve({ success: false, error: error.message });
    });
    proc.on("close", (code) => {
      if (code === 0) {
        detectNpmPackage(packageName)
          .then((result) => {
            log.info(`[Dependencies] ${packageName} installed:`, result);
            resolve({
              success: true,
              version: result.version,
              binPath: result.binPath,
            });
          })
          .catch((err) => {
            log.warn(
              `[Dependencies] ${packageName} post-install detect failed:`,
              err,
            );
            resolve({ success: true });
          });
      } else {
        log.error(`[Dependencies] Install failed:`, stderr);
        resolve({ success: false, error: stderr || "Install failed" });
      }
    });
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 去掉开头的 v：npm 包版本可能带 v 前缀，比较前两边归一 */
function stripLeadingV(version: string): string {
  return version.replace(/^v/, "");
}

/**
 * 从随包目录复制 pnpm 进应用数据目录（specs Q1，不执行 npm）：
 * 1. `node_modules/pnpm` 经 copyDirReplacing 原子换入（失败自清暂存目录）；
 * 2. `node_modules/.bin` 垫片逐项原样复制（符号链接必须 verbatimSymlinks，
 *    否则会变成指向随包目录的绝对链接）；
 * 3. `package.json` 的 dependencies 补上 `pnpm: ^<版本>`——数据目录是 npm 管理
 *    的目录，未声明的包会被后续 `npm install` 当多余包删掉；其他字段不动；
 * 4. detectNpmPackage 复核：已安装、版本相等、binPath 有，缺一不可。
 *
 * 本函数不 catch：任何一步失败（package.json 无效、复制抛错、复核不过）
 * 都直接抛错，由调用处统一记 warn 并回落 npm 安装（Q3）。第 1 步换入之后
 * 的失败会先回滚——删掉换入的包目录再抛——否则留下的半成品会被检测判成
 * 「已安装」（detectNpmPackage 读的就是 package.json），下次启动不再重试，
 * 依赖页也不再给安装入口，错误状态无法自愈。
 */
async function installPnpmFromBundle(
  bundled: BundledPnpm,
  appDataDir: string,
): Promise<{
  success: boolean;
  version?: string;
  binPath?: string;
  error?: string;
}> {
  const nodeModulesDir = path.join(appDataDir, "node_modules");
  const bundleVersion = stripLeadingV(bundled.version);
  const packageJsonPath = path.join(appDataDir, "package.json");

  // 先读并校验数据目录的 package.json：不是合法 JSON 对象时本分支按失败处理
  // （不覆盖此文件），也不必先复制 21 MB 包目录才发现装不进去
  const pkg: unknown = JSON.parse(
    await fs.promises.readFile(packageJsonPath, "utf-8"),
  );
  if (!isPlainObject(pkg)) {
    throw new Error(
      `invalid package.json (not a JSON object): ${packageJsonPath}`,
    );
  }

  // 1. 包目录整体换入
  await copyDirReplacing(bundled.packageDir, path.join(nodeModulesDir, "pnpm"));

  // 2–4 任一步失败都先回滚：删掉刚换入的包目录再抛原错误（见函数头注释）。
  // 已复制进 .bin 的垫片不用清：包目录不在时它们只是孤立文件，下次随包
  // 复制会逐项让位覆盖。
  try {
    // 2. .bin 垫片逐项原样复制
    const destBinDir = path.join(nodeModulesDir, ".bin");
    await fs.promises.mkdir(destBinDir, { recursive: true });
    for (const entry of await fs.promises.readdir(bundled.binDir)) {
      const from = path.join(bundled.binDir, entry);
      const to = path.join(destBinDir, entry);
      // 只删文件/链接本身（不带 recursive），让位后原样复制
      await fs.promises.rm(to, { force: true });
      await fs.promises.cp(from, to, { verbatimSymlinks: true });
    }

    // 3. dependencies 补 pnpm，其余字段与依赖项原样保留
    const dependencies: Record<string, string> = {
      ...(isPlainObject(pkg.dependencies)
        ? (pkg.dependencies as Record<string, string>)
        : {}),
      pnpm: `^${bundleVersion}`,
    };
    pkg.dependencies = dependencies;
    await fs.promises.writeFile(
      packageJsonPath,
      JSON.stringify(pkg, null, 2),
    );

    // 4. 复核：复制的产物要真能被检测到（依赖页「已安装」显示走 detect）
    const detected = await detectNpmPackage("pnpm", "pnpm");
    const detectedVersion = stripLeadingV(detected.version ?? "");
    if (
      !detected.installed ||
      !detected.binPath ||
      detectedVersion !== bundleVersion
    ) {
      throw new Error(
        `bundled pnpm verification failed: installed=${detected.installed}, version=${detected.version ?? "none"}, binPath=${detected.binPath ?? "none"}`,
      );
    }

    return {
      success: true,
      version: detected.version,
      binPath: detected.binPath,
    };
  } catch (err) {
    try {
      // 与 atomicDirCopy 删旧目录同样的重试参数（Windows 杀软/占用瞬时失败）
      await fs.promises.rm(path.join(nodeModulesDir, "pnpm"), {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    } catch (rmErr) {
      // 回滚失败不改变结果：原错误照旧抛出、照旧回落 npm（Q3）
      log.warn(
        "[Dependencies] Bundled pnpm rollback failed to remove the swapped-in package dir:",
        rmErr,
      );
    }
    throw err;
  }
}

/**
 * npm install 串行锁，防止并发 npm install 互相干扰
 * （syncInitDependencies 和 IPC installPackage 可能同时触发）
 */
let _npmInstallQueue: Promise<unknown> = Promise.resolve();

/**
 * 安装 npm 本地包，所有调用自动排队串行执行。
 *
 * ENOTEMPTY 处理：Linux 上 npm install 偶发 rmdir 竞态错误，
 * 遇到时删除该包的 node_modules 子目录后重试一次。
 */
export function installNpmPackage(
  packageName: string,
  options?: { registry?: string; version?: string },
): Promise<{
  success: boolean;
  version?: string;
  binPath?: string;
  error?: string;
}> {
  const task = _npmInstallQueue.then(() =>
    _installNpmPackageImpl(packageName, options),
  );
  _npmInstallQueue = task.catch(() => {});
  return task;
}

async function _installNpmPackageImpl(
  packageName: string,
  options?: { registry?: string; version?: string },
): Promise<{
  success: boolean;
  version?: string;
  binPath?: string;
  error?: string;
}> {
  const appDataDir = getAppDataDir();

  if (!fs.existsSync(appDataDir)) fs.mkdirSync(appDataDir, { recursive: true });

  const packageJsonPath = path.join(appDataDir, "package.json");
  if (!fs.existsSync(packageJsonPath)) {
    fs.writeFileSync(
      packageJsonPath,
      JSON.stringify(
        { name: APP_NAME_IDENTIFIER, version: "1.0.0", private: true },
        null,
        2,
      ),
    );
  }

  // 随包分支（specs Q1–Q3）：要装 pnpm 且随包版本一致时，从 resources 复制，
  // 不执行 npm。不满足条件、复制失败或复核不过都回落到 npm 安装——内网
  // 机器 npm 必然失败，但联网机器行为不变（这正是回落的语义）。
  if (packageName === "pnpm" && options?.version) {
    const bundled = getBundledPnpm();
    const wantedVersion = stripLeadingV(options.version);
    if (bundled && stripLeadingV(bundled.version) === wantedVersion) {
      const startedAt = Date.now();
      try {
        const bundledResult = await installPnpmFromBundle(bundled, appDataDir);
        log.info(
          `[Dependencies] Copied bundled pnpm@${bundled.version} (${Date.now() - startedAt}ms)`,
        );
        return bundledResult;
      } catch (err) {
        // Q3：暂存目录由 copyDirReplacing 自清；这里只记失败原因并回落 npm
        log.warn(
          `[Dependencies] Bundled pnpm install failed, falling back to npm:`,
          err,
        );
      }
    }
  }

  const result = await runNpmInstall(packageName, appDataDir, options);
  if (result.success) return result;

  if (result.error && result.error.includes("ENOTEMPTY")) {
    log.warn(
      `[Dependencies] ${packageName} encountered ENOTEMPTY, cleaning up and retrying...`,
    );
    const match = result.error.match(/ENOTEMPTY[^']*'([^']+)'/);
    const nodeModulesDir = path.join(appDataDir, "node_modules");
    // Normalize both paths to forward slashes for comparison — npm error messages
    // on Windows may use forward slashes regardless of path.sep.
    const normalizedNodeModulesDir = nodeModulesDir.replace(/\\/g, "/");
    if (
      match &&
      match[1].replace(/\\/g, "/").startsWith(normalizedNodeModulesDir + "/")
    ) {
      const conflictDir = match[1];
      try {
        fs.rmSync(conflictDir, { recursive: true, force: true });
        log.info(
          `[Dependencies] Cleaned conflicting directory: ${conflictDir}`,
        );
      } catch (e) {
        log.warn(
          `[Dependencies] Failed to clean conflicting directory: ${conflictDir}`,
          e,
        );
      }
    }
    const pkgDir = path.join(appDataDir, "node_modules", packageName);
    try {
      if (fs.existsSync(pkgDir)) {
        fs.rmSync(pkgDir, { recursive: true, force: true });
        log.info(`[Dependencies] Cleaned package directory: ${pkgDir}`);
      }
    } catch (e) {
      log.warn(
        `[Dependencies] Failed to clean package directory: ${pkgDir}`,
        e,
      );
    }
    return runNpmInstall(packageName, appDataDir, options);
  }

  return result;
}
