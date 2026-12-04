import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pruneOldHarnessCacheVersions, pruneWindowsHarnessBundles } from "./harnessCacheMaintenance";
import { pruneOldPnpmStores } from "./pnpmStoreMaintenance";

vi.mock("electron-log", () => ({ default: { warn: vi.fn() } }));
vi.mock("./appPaths", () => ({}));
vi.mock("./appEnv", () => ({}));
vi.mock("./binaryLocator", () => ({}));

let root: string;
let adapter: string;
let vendor: string;
const current = "0.18.83";
const binary = process.platform === "win32" ? "nuwax-harness.exe" : "nuwax-harness";

async function writeFile(file: string, contents = "payload") {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, contents);
}

async function cachedVersion(version: string, old = true) {
  const directory = path.join(root, "cache", version);
  const file = path.join(directory, "aarch64-apple-darwin", binary);
  await writeFile(file);
  if (old) {
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await fs.utimes(directory, yesterday, yesterday);
  }
  return file;
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "nuwax-storage-test-"));
  adapter = path.join(root, "adapter");
  vendor = path.join(adapter, "vendor", "nuwax-harness");
  await writeFile(path.join(adapter, "dist", "index.js"));
  await writeFile(path.join(adapter, "package.json"), JSON.stringify({ harnessEngineVersion: current }));
  await writeFile(path.join(vendor, current, binary));
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

it("repairs Windows vendor leftovers but retains the declared, active and unrecognized bundles", async () => {
  for (const version of ["0.18.37", "0.18.72", "0.18.80", current, "0.18.90"]) {
    await writeFile(path.join(vendor, version, "nuwax-harness.exe"), version);
  }
  await writeFile(path.join(vendor, "0.18.80", "local-notes.txt"));
  await fs.symlink(path.join(vendor, "0.18.80"), path.join(vendor, "0.18.81"), "junction");
  const running = async () => [path.join(vendor, "0.18.72", "nuwax-harness.exe")];
  expect((await pruneWindowsHarnessBundles(adapter, running)).sort()).toEqual(["0.18.37", "0.18.90"]);
  expect((await fs.readdir(vendor)).sort()).toEqual(["0.18.72", "0.18.80", "0.18.81", current]);
  expect(await fs.readFile(path.join(vendor, current, "nuwax-harness.exe"), "utf8")).toBe(current);
});

it("preserves current, newer, recently written and active shared cache versions", async () => {
  const cache = path.join(root, "cache");
  await cachedVersion("0.18.9");
  const active = await cachedVersion("0.18.70");
  await cachedVersion("0.18.72", false);
  await cachedVersion(current);
  await cachedVersion("0.18.100");
  expect(await pruneOldHarnessCacheVersions(cache, adapter, async () => [active])).toEqual(["0.18.9"]);
  expect((await fs.readdir(cache)).sort()).toEqual(["0.18.100", "0.18.70", "0.18.72", current]);
});

it.skipIf(process.platform !== "darwin")("uses lsof's actual output to preserve an open shared cache", async () => {
  const active = await cachedVersion("0.18.72");
  await cachedVersion("0.18.64");
  const handle = await fs.open(active);
  try {
    expect(await pruneOldHarnessCacheVersions(path.join(root, "cache"), adapter)).toEqual(["0.18.64"]);
  } finally { await handle.close(); }
}, 15_000);

it("preserves the selected pnpm store and only removes older layouts inside the product store", async () => {
  const store = path.join(root, "pnpm", "global", "store");
  for (const name of ["v3", "v10", "v11", "unknown"]) await fs.mkdir(path.join(store, name, "files"), { recursive: true });
  await fs.symlink(path.join(store, "unknown"), path.join(store, "v4"), "junction");
  expect(await pruneOldPnpmStores(root, async () => path.join(root, "elsewhere", "v10"))).toEqual([]);
  expect(await pruneOldPnpmStores(root, async () => path.join(store, "v20"))).toEqual([]);
  const activeStore = async () => path.join(store, "v10");
  expect(await pruneOldPnpmStores(root, activeStore, async () => true)).toEqual([]);
  expect(await fs.stat(path.join(store, "v3", "files"))).toBeDefined();
  expect(await pruneOldPnpmStores(root, activeStore, async () => false)).toEqual(["v3"]);
  expect((await fs.readdir(store)).sort()).toEqual(["unknown", "v10", "v11", "v4"]);
});
