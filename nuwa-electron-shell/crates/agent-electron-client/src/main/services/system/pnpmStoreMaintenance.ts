import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import log from "electron-log";
import { getAppDataDir } from "./appPaths";
import { getAppEnv } from "./appEnv";
import { getNodeBinPath } from "./binaryLocator";

const execFileAsync = promisify(execFile);
const LAYOUT = /^v([1-9]\d*)$/;
const PNPM_COMMAND = /(?:^|[\\/\s"'])pnpm(?:@[\w.-]+|\.(?:cjs|mjs|js|exe|cmd|ps1))?(?=$|[\s"'])/i;
const RUN_OPTIONS = { timeout: 10_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true };

async function resolveActiveStore(appDir: string): Promise<string | null> {
  const node = getNodeBinPath();
  if (!node) return null;
  const pnpm = path.join(appDir, "node_modules", "pnpm", "bin", "pnpm.cjs");
  try { await fs.access(pnpm); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const { stdout } = await execFileAsync(node, [pnpm, "store", "path"], {
    ...RUN_OPTIONS,
    cwd: appDir,
    env: { ...process.env, ...getAppEnv(), npm_config_manage_package_manager_versions: "false" },
  });
  const store = stdout.trim();
  return /[\r\n]/.test(store) ? null : store;
}

async function pnpmRunning(): Promise<boolean> {
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot) throw new Error("Windows PowerShell path unavailable");
    const powershell = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const { stdout } = await execFileAsync(powershell, [
      "-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; " +
        "Get-CimInstance Win32_Process -Filter \"Name='node.exe' OR Name='pnpm.exe' OR Name='cmd.exe'\" " +
        "| ForEach-Object { $_.CommandLine }",
    ], RUN_OPTIONS);
    return PNPM_COMMAND.test(stdout);
  }
  const { stdout } = await execFileAsync("ps", ["-axo", "args="], RUN_OPTIONS);
  return PNPM_COMMAND.test(stdout);
}

export async function pruneOldPnpmStores(
  appDir = getAppDataDir(),
  activeStore = resolveActiveStore,
  hasActivePnpm = pnpmRunning,
): Promise<string[]> {
  const selected = await activeStore(appDir);
  if (!selected || !path.isAbsolute(selected)) return [];
  const current = LAYOUT.exec(path.basename(selected));
  if (!current) return [];
  const storeRoot = path.dirname(selected);
  const ownedRoots = [path.join(appDir, "pnpm", "global", "store"), path.join(appDir, "pnpm", "store")];
  const key = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;
  if (!ownedRoots.some((root) => key(root) === key(storeRoot))) return [];
  try {
    const canonicalApp = await fs.realpath(appDir);
    const canonicalStore = await fs.realpath(storeRoot);
    const expected = path.join(canonicalApp, path.relative(appDir, storeRoot));
    if (key(canonicalStore) !== key(expected) || !(await fs.lstat(selected)).isDirectory()) return [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const entries = await fs.readdir(storeRoot, { withFileTypes: true });
  const older = entries.filter((entry) => {
    const version = LAYOUT.exec(entry.name);
    return entry.isDirectory() && version && BigInt(version[1]) < BigInt(current[1]);
  });
  if (older.length === 0) return [];
  try {
    if (await hasActivePnpm()) return [];
  } catch {
    // Process listings can contain private arguments. Keep the diagnostic generic.
    throw new Error("Unable to determine whether pnpm is running");
  }

  const removed: string[] = [];
  for (const { name } of older) {
    const directory = path.join(storeRoot, name);
    try {
      if (!(await fs.lstat(directory)).isDirectory() ||
          !(await fs.lstat(path.join(directory, "files"))).isDirectory()) continue;
      await fs.rm(directory, { recursive: true });
      removed.push(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") log.warn("[PnpmStore] Could not remove:", name, error);
    }
  }
  return removed;
}
