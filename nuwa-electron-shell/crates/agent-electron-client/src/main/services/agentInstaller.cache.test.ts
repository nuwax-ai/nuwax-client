import { createServer } from "node:http";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installFromUrl, pruneAgentDownloadCache } from "./agentInstaller";

let appDir: string;
vi.mock("./system/appPaths", () => ({ getAppDataDir: () => appDir }));
vi.mock("./system/dependencies", () => ({}));
vi.mock("electron-log", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

beforeEach(async () => { appDir = await fs.mkdtemp(path.join(os.tmpdir(), "nuwax-agent-download-test-")); });
afterEach(async () => { await fs.rm(appDir, { recursive: true, force: true }); });

it("prunes only disposable history during a download, then removes new scratch on success or failure", async () => {
  const installRoot = path.join(appDir, "acp-agent");
  const cache = path.join(installRoot, "cache");
  const historicalDownload = path.join(cache, "sample", "1.0.0");
  const oldInstalled = path.join(installRoot, "sample", "1.0.0");
  const registered = path.join(cache, "registered", "main.mjs");
  await fs.mkdir(historicalDownload, { recursive: true });
  await fs.writeFile(path.join(historicalDownload, "old.zip"), "old download");
  await fs.mkdir(path.dirname(registered), { recursive: true });
  await fs.writeFile(registered, "registered installation");
  await fs.mkdir(oldInstalled, { recursive: true });
  await fs.writeFile(path.join(oldInstalled, "main.mjs"), "old installed version");
  await fs.writeFile(path.join(installRoot, "registry.json"), JSON.stringify([
    { agent_id: "registered", binary_path: registered },
  ]));
  const zip = new AdmZip();
  zip.addFile("main.mjs", Buffer.from("new installed version"));
  let holdResponse = true;
  let respond = () => {};
  let arrived!: () => void;
  const requestArrived = new Promise<void>((resolve) => { arrived = resolve; });
  const server = createServer((_req, res) => {
    if (!holdResponse) {
      res.end(zip.toBuffer());
      return;
    }
    respond = () => res.end(zip.toBuffer());
    arrived();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const os = process.platform === "win32" ? "windows" : process.platform;
  const arch = process.arch === "x64" ? "x86_64" : "aarch64";
  const install = (version: string, sha256?: string) => installFromUrl({
    agent: { agent_id: "sample", command: "node", args: ["main.mjs"], version },
    platforms: { [`${os}-${arch}`]: { url: `http://127.0.0.1:${port}/package.zip`, sha256 } },
  });
  const installation = install("2.0.0");
  try {
    await Promise.race([requestArrived, installation]);
    expect(await pruneAgentDownloadCache()).toBe(1);
    expect((await fs.readdir(cache)).sort()).toEqual([expect.stringMatching(/^\.install-/), "registered"]);
    holdResponse = false;
    respond();
    await expect(installation).resolves.toMatchObject({ installed: true, version: "2.0.0" });
    await expect(install("3.0.0", "0".repeat(64))).rejects.toThrow("SHA-256 checksum mismatch");
    expect(await fs.readdir(cache)).toEqual(["registered"]);
    expect(await fs.readFile(registered, "utf8")).toBe("registered installation");
    expect(await fs.readFile(path.join(oldInstalled, "main.mjs"), "utf8")).toBe("old installed version");
    expect(await fs.readFile(path.join(installRoot, "sample", "2.0.0", "main.mjs"), "utf8")).toBe("new installed version");
  } finally {
    respond();
    await installation.catch(() => {});
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  }
});
