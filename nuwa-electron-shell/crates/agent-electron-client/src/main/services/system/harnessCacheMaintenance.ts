import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import log from "electron-log";

const execFileAsync = promisify(execFile);
const STABLE_VERSION = /^\d+\.\d+\.\d+$/;
const BUNDLE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PLATFORM_TRIPLE = /^(?:aarch64|x86_64)-(?:apple-darwin|unknown-linux-(?:gnu|musl)|pc-windows-msvc)$/;
const QUIET_PERIOD_MS = 10 * 60 * 1000;
const PROBE_OPTIONS = { timeout: 10_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true };
const WINDOWS_ENGINE = "nuwax-harness.exe";
const WINDOWS_BUNDLE_FILES = new Set([
  WINDOWS_ENGINE, "codex-code-mode-host.exe", "codex-windows-sandbox-setup.exe",
  "codex-command-runner.exe", "sha256sums",
]);

function isOlder(version: string, current: string): boolean {
  const parts = version.split(".").map(Number);
  const baseline = current.split(".").map(Number);
  const firstDifference = parts.findIndex((part, i) => part !== baseline[i]);
  return firstDifference >= 0 && parts[firstDifference] < baseline[firstDifference];
}

async function listOpenPaths(root: string): Promise<string[]> {
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot) throw new Error("Windows PowerShell path unavailable");
    const powershell = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const { stdout } = await execFileAsync(powershell, [
      "-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
        "Get-CimInstance Win32_Process | ForEach-Object { $_.ExecutablePath }",
    ], PROBE_OPTIONS);
    if (!stdout.trim()) throw new Error("Windows process list unavailable");
    return stdout.split(/\r?\n/);
  }

  let output: string;
  try {
    const { stdout, stderr } = await execFileAsync("lsof", ["-nP", "-Fn", "+D", root], PROBE_OPTIONS);
    if (stderr) throw new Error("Incomplete Harness file scan");
    output = stdout;
  } catch (error) {
    const result = error as { code?: number; stdout?: string; stderr?: string };
    // macOS lsof +D can exit 1 even after reporting matching open files.
    if (result.code !== 1 || result.stderr) throw new Error("Unable to inspect open Harness cache files");
    output = result.stdout ?? "";
  }
  return output.split("\n").filter((line) => line.startsWith("n")).map((line) => line.slice(1));
}

async function treeIncludesRunningFile(root: string, openPaths: typeof listOpenPaths) {
  const key = (file: string) => process.platform === "win32" ? file.toLowerCase() : file;
  const open = (await openPaths(root)).map(key);
  return (directory: string) => {
    const candidate = key(directory);
    return open.some((file) => file === candidate || file.startsWith(candidate + path.sep));
  };
}

async function bundledHarness(adapter: string, binary: string) {
  const vendor = path.join(adapter, "vendor", "nuwax-harness");
  try {
    for (const directory of [adapter, path.dirname(vendor), vendor]) {
      if (!(await fs.lstat(directory)).isDirectory()) return null;
    }
    const manifest = JSON.parse(await fs.readFile(path.join(adapter, "package.json"), "utf8"));
    const version: unknown = manifest.harnessEngineVersion;
    if (typeof version !== "string" || !BUNDLE_VERSION.test(version)) return null;
    const current = path.join(vendor, version);
    if (!(await fs.lstat(current)).isDirectory() ||
        !(await fs.lstat(path.join(current, binary))).isFile() ||
        !(await fs.lstat(path.join(adapter, "dist", "index.js"))).isFile()) return null;
    return { current: version, vendor: await fs.realpath(vendor) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Repair earlier Windows upgrades that moved obsolete bundled versions back into vendor. */
export async function pruneWindowsHarnessBundles(adapter: string, openPaths = listOpenPaths): Promise<string[]> {
  const bundle = await bundledHarness(adapter, WINDOWS_ENGINE);
  if (!bundle) return [];
  const { current, vendor } = bundle;
  const entries = await fs.readdir(vendor, { withFileTypes: true });
  const obsolete = entries.filter((entry) =>
    entry.isDirectory() && BUNDLE_VERSION.test(entry.name) && entry.name.toLowerCase() !== current.toLowerCase());
  if (obsolete.length === 0) return [];
  const isInUse = await treeIncludesRunningFile(vendor, openPaths);
  const removed: string[] = [];
  for (const { name } of obsolete) {
    const directory = path.join(vendor, name);
    if (isInUse(directory)) continue;
    try {
      if (!(await fs.lstat(directory)).isDirectory()) continue;
      const entries = await fs.readdir(directory, { withFileTypes: true });
      if (entries.length === 0 || entries.some((entry) => !entry.isFile() ||
          !WINDOWS_BUNDLE_FILES.has(entry.name.toLowerCase()))) continue;
      // Check the main executable first so a Windows file lock protects its companion files.
      entries.sort((a, b) => Number(b.name.toLowerCase() === WINDOWS_ENGINE) - Number(a.name.toLowerCase() === WINDOWS_ENGINE));
      for (const entry of entries) await fs.unlink(path.join(directory, entry.name));
      await fs.rmdir(directory);
      removed.push(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") log.warn("[HarnessCache] Could not prune installed bundle:", name, error);
    }
  }
  return removed;
}

/** Shared with standalone Harness launchers. Preserve current, newer and busy versions. */
export async function pruneOldHarnessCacheVersions(cacheRoot: string, adapter: string, openPaths = listOpenPaths): Promise<string[]> {
  const bundle = await bundledHarness(adapter, process.platform === "win32" ? WINDOWS_ENGINE : "nuwax-harness");
  if (!bundle || !STABLE_VERSION.test(bundle.current)) return [];
  let root: string;
  try {
    if (!(await fs.lstat(cacheRoot)).isDirectory()) return [];
    root = await fs.realpath(cacheRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const entries = await fs.readdir(root, { withFileTypes: true });
  const obsolete = entries.filter((entry) =>
    entry.isDirectory() && STABLE_VERSION.test(entry.name) && isOlder(entry.name, bundle.current));
  if (obsolete.length === 0) return [];
  const isInUse = await treeIncludesRunningFile(root, openPaths);
  const cutoff = Date.now() - QUIET_PERIOD_MS;
  const removed: string[] = [];
  for (const { name } of obsolete) {
    const directory = path.join(root, name);
    if (isInUse(directory)) continue;
    try {
      const stats = await fs.lstat(directory);
      if (!stats.isDirectory() || stats.mtimeMs >= cutoff) continue;
      const triples = await fs.readdir(directory, { withFileTypes: true });
      // A launcher may be publishing in this version. Only completed platform layouts qualify.
      if (triples.length === 0 || triples.some((entry) => !entry.isDirectory() || !PLATFORM_TRIPLE.test(entry.name))) continue;
      const latest = await fs.lstat(directory);
      if (!latest.isDirectory() || latest.ino !== stats.ino || latest.mtimeMs !== stats.mtimeMs) continue;
      await fs.rm(directory, { recursive: true });
      removed.push(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") log.warn("[HarnessCache] Could not prune shared version:", name, error);
    }
  }
  return removed;
}
