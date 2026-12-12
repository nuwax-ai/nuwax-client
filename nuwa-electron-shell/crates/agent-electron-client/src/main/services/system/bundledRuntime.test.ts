/**
 * 单元测试: bundledRuntime（随包运行时清单读取 + npx 启动改写）
 *
 * 用真实临时目录搭 resources 夹具（manifest.json / 入口脚本 / .version /
 * package.json / pnpm 垫片），不依赖构建期生成的 resources/（CI 只准备
 * mcp-proxy-ts）。appPaths / binaryLocator mock 成可变注入点。
 * 清单相关用例每个都取全新模块实例：manifest 读成功后模块内有缓存，
 * 复用实例会跨用例串味。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { BundledMcpPackage } from "./bundledRuntime";

let resourcesRoot = "";
let nodeBinPath: string | null = "/fake/node";

// 工厂闭包在调用时读取上述变量；工厂体本身不引用，无 TDZ 风险
vi.mock("./appPaths", () => ({
  getResourcesPath: () => resourcesRoot,
}));

vi.mock("./binaryLocator", () => ({
  getNodeBinPathWithFallback: vi.fn(() => nodeBinPath),
}));

/** manifest 读成功后有模块级缓存，清单相关断言都取全新实例 */
async function importBundledRuntime() {
  vi.resetModules();
  return import("./bundledRuntime");
}

// ==================== 夹具 ====================

function makeResourcesRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bundled-runtime-test-"));
  resourcesRoot = dir;
  return dir;
}

function cleanupResourcesRoot(): void {
  if (resourcesRoot && fs.existsSync(resourcesRoot)) {
    fs.rmSync(resourcesRoot, { recursive: true, force: true });
  }
  resourcesRoot = "";
}

/** 写 resources/mcp/manifest.json（字符串原样写入，其余 JSON.stringify） */
function writeMcpManifest(content: unknown): void {
  const mcpDir = path.join(resourcesRoot, "mcp");
  fs.mkdirSync(mcpDir, { recursive: true });
  fs.writeFileSync(
    path.join(mcpDir, "manifest.json"),
    typeof content === "string" ? content : JSON.stringify(content),
  );
}

/** 创建清单 entry 指向的入口脚本文件，返回其绝对路径 */
function writeEntryFile(entryRel: string): string {
  const entryPath = path.join(resourcesRoot, "mcp", ...entryRel.split("/"));
  fs.mkdirSync(path.dirname(entryPath), { recursive: true });
  fs.writeFileSync(entryPath, "// entry\n");
  return entryPath;
}

function writeOpencodePluginFixture(version = "1.17.11"): string {
  const pluginDir = path.join(resourcesRoot, "opencode-plugin");
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, ".version"), `${version}\n`);
  fs.writeFileSync(
    path.join(pluginDir, "package.json"),
    JSON.stringify({ name: "nuwax-bundled-opencode-plugin", version }),
  );
  return pluginDir;
}

function writePnpmFixture(version = "10.30.3"): void {
  const nodeModules = path.join(resourcesRoot, "pnpm", "node_modules");
  fs.mkdirSync(path.join(nodeModules, "pnpm"), { recursive: true });
  fs.writeFileSync(
    path.join(nodeModules, "pnpm", "package.json"),
    JSON.stringify({ name: "pnpm", version }),
  );
  fs.mkdirSync(path.join(nodeModules, ".bin"), { recursive: true });
  fs.writeFileSync(
    path.join(nodeModules, ".bin", "pnpm"),
    "#!/usr/bin/env node\n",
  );
  // Windows 上 getBundledPnpm 判的是 pnpm.cmd；缺了在本机 Windows 跑此文件会红
  fs.writeFileSync(
    path.join(nodeModules, ".bin", "pnpm.cmd"),
    "@echo off\n",
  );
}

/** 排查开关用例的后备恢复：finally 里 delete；万一外层泄露由 afterEach 兜底 */
const envBackup = process.env.NUWAX_DISABLE_BUNDLED_RUNTIME;
afterEach(() => {
  if (envBackup === undefined) {
    delete process.env.NUWAX_DISABLE_BUNDLED_RUNTIME;
  } else {
    process.env.NUWAX_DISABLE_BUNDLED_RUNTIME = envBackup;
  }
});

// ==================== parseNpxPackageSpec ====================

describe("bundledRuntime / parseNpxPackageSpec", () => {
  it("解析不带版本、带版本、带 scope 的 registry 包名", async () => {
    const { parseNpxPackageSpec } = await importBundledRuntime();
    expect(parseNpxPackageSpec("pkg")).toEqual({ name: "pkg", range: null });
    expect(parseNpxPackageSpec("pkg@latest")).toEqual({
      name: "pkg",
      range: "latest",
    });
    expect(parseNpxPackageSpec("pkg@1.2.3")).toEqual({
      name: "pkg",
      range: "1.2.3",
    });
    expect(parseNpxPackageSpec("@scope/pkg")).toEqual({
      name: "@scope/pkg",
      range: null,
    });
    expect(parseNpxPackageSpec("@scope/pkg@latest")).toEqual({
      name: "@scope/pkg",
      range: "latest",
    });
    expect(parseNpxPackageSpec("@scope/pkg@^1.0.0")).toEqual({
      name: "@scope/pkg",
      range: "^1.0.0",
    });
  });

  it("拒绝 flag、路径形态与 file: 协议", async () => {
    const { parseNpxPackageSpec } = await importBundledRuntime();
    expect(parseNpxPackageSpec("-y")).toBeNull();
    expect(parseNpxPackageSpec("user/repo")).toBeNull();
    expect(parseNpxPackageSpec("./local")).toBeNull();
    expect(parseNpxPackageSpec("file:../local")).toBeNull();
    expect(parseNpxPackageSpec("")).toBeNull();
    // 只有 scope 没有包名也不是包名形态
    expect(parseNpxPackageSpec("@scope")).toBeNull();
  });
});

// ==================== resolveBundledMcpLaunch ====================

describe("bundledRuntime / resolveBundledMcpLaunch", () => {
  const bundledPkg = (): BundledMcpPackage => ({
    name: "pkg",
    version: "1.0.0",
    entry: "/entry.js",
  });
  const lookup = vi.fn((name: string): BundledMcpPackage | null =>
    name === "pkg" ? bundledPkg() : null,
  );

  beforeEach(() => {
    lookup.mockClear();
  });

  // 规格第 9 节的八种输入（前六种，lookup 返回 null 与开关见下面两条用例）
  it.each([
    { args: ["-y", "pkg"], rewrite: true },
    { args: ["-y", "pkg@latest"], rewrite: true },
    { args: ["-y", "pkg@1.0.0"], rewrite: true }, // 随包就是 1.0.0
    { args: ["-y", "pkg@1.0.1"], rewrite: false },
    { args: ["-y", "pkg@^1.0.0"], rewrite: false },
    { args: ["-y", "other-pkg"], rewrite: false },
  ])("八种输入之 $args：改写=$rewrite", async ({ args, rewrite }) => {
    const { resolveBundledMcpLaunch } = await importBundledRuntime();
    const result = resolveBundledMcpLaunch("npx", args, lookup);
    if (rewrite) {
      expect(result).toEqual({
        command: "/fake/node",
        args: ["/entry.js"],
        package: bundledPkg(),
      });
    } else {
      expect(result).toBeNull();
    }
  });

  it("lookup 找不到时返回 null", async () => {
    const { resolveBundledMcpLaunch } = await importBundledRuntime();
    expect(
      resolveBundledMcpLaunch("npx", ["-y", "pkg"], () => null),
    ).toBeNull();
  });

  it("NUWAX_DISABLE_BUNDLED_RUNTIME=1 时返回 null（恢复后同一实例重新可用）", async () => {
    const { resolveBundledMcpLaunch, isBundledRuntimeEnabled } =
      await importBundledRuntime();
    // 开关在每次调用时读取，不在模块加载时
    expect(isBundledRuntimeEnabled()).toBe(true);
    process.env.NUWAX_DISABLE_BUNDLED_RUNTIME = "1";
    try {
      expect(isBundledRuntimeEnabled()).toBe(false);
      expect(resolveBundledMcpLaunch("npx", ["-y", "pkg"], lookup)).toBeNull();
    } finally {
      delete process.env.NUWAX_DISABLE_BUNDLED_RUNTIME;
    }
    expect(
      resolveBundledMcpLaunch("npx", ["-y", "pkg"], lookup),
    ).not.toBeNull();
  });

  it("其余参数原样转发到随包入口之后", async () => {
    const { resolveBundledMcpLaunch } = await importBundledRuntime();
    const result = resolveBundledMcpLaunch(
      "npx",
      ["-y", "pkg@latest", "--maxTabs=10", "--no-usage-statistics"],
      lookup,
    );
    expect(result?.args).toEqual([
      "/entry.js",
      "--maxTabs=10",
      "--no-usage-statistics",
    ]);
  });

  it("--yes 与 -q -y 前缀 flag 结果相同", async () => {
    const { resolveBundledMcpLaunch } = await importBundledRuntime();
    for (const flags of [["--yes"], ["-q", "-y"]] as const) {
      const result = resolveBundledMcpLaunch(
        "npx",
        [...flags, "pkg@latest", "--maxTabs=10"],
        lookup,
      );
      expect(result?.args).toEqual(["/entry.js", "--maxTabs=10"]);
    }
  });

  it("遇到 -p 等其他 flag 直接放弃改写", async () => {
    const { resolveBundledMcpLaunch } = await importBundledRuntime();
    expect(
      resolveBundledMcpLaunch("npx", ["-p", "a", "-y", "pkg"], lookup),
    ).toBeNull();
  });

  it("npx.cmd / NPX.EXE 按 basename 判断都算 npx", async () => {
    const { resolveBundledMcpLaunch } = await importBundledRuntime();
    expect(
      resolveBundledMcpLaunch("npx.cmd", ["-y", "pkg"], lookup),
    ).not.toBeNull();
    expect(
      resolveBundledMcpLaunch("NPX.EXE", ["-y", "pkg"], lookup),
    ).not.toBeNull();
    // 非 npx 命令不改写
    expect(resolveBundledMcpLaunch("npm", ["-y", "pkg"], lookup)).toBeNull();
    expect(
      resolveBundledMcpLaunch("/usr/bin/node", ["-y", "pkg"], lookup),
    ).toBeNull();
  });

  it("nodeBin 为 null 返回 null；显式传入时用传入的 Node", async () => {
    const saved = nodeBinPath;
    nodeBinPath = null;
    try {
      const { resolveBundledMcpLaunch } = await importBundledRuntime();
      // 默认值（getNodeBinPathWithFallback）解析为 null
      expect(resolveBundledMcpLaunch("npx", ["-y", "pkg"], lookup)).toBeNull();
      // 显式传 null 同样不改写
      expect(
        resolveBundledMcpLaunch("npx", ["-y", "pkg"], lookup, null),
      ).toBeNull();
      expect(
        resolveBundledMcpLaunch("npx", ["-y", "pkg"], lookup, "/explicit/node")
          ?.command,
      ).toBe("/explicit/node");
    } finally {
      nodeBinPath = saved;
    }
  });
});

// ==================== getBundledMcpPackage（manifest 读取） ====================

describe("bundledRuntime / getBundledMcpPackage", () => {
  beforeEach(() => {
    makeResourcesRoot();
  });
  afterEach(() => {
    cleanupResourcesRoot();
  });

  it("正常返回：绝对入口路径与随包 env", async () => {
    writeMcpManifest({
      schema: 1,
      packages: {
        pkg: {
          version: "1.0.0",
          entry: "node_modules/pkg/dist/index.js",
          env: { SOME_VAR: "1" },
        },
      },
    });
    const entryPath = writeEntryFile("node_modules/pkg/dist/index.js");
    const { getBundledMcpPackage } = await importBundledRuntime();
    expect(getBundledMcpPackage("pkg")).toEqual({
      name: "pkg",
      version: "1.0.0",
      entry: entryPath,
      env: { SOME_VAR: "1" },
    });
  });

  it("入口文件删掉后返回 null（清单读成功后缓存，入口存在性每次都查）", async () => {
    writeMcpManifest({
      schema: 1,
      packages: {
        pkg: { version: "1.0.0", entry: "node_modules/pkg/dist/index.js" },
      },
    });
    writeEntryFile("node_modules/pkg/dist/index.js");
    const { getBundledMcpPackage } = await importBundledRuntime();
    expect(getBundledMcpPackage("pkg")).not.toBeNull();
    fs.rmSync(
      path.join(
        resourcesRoot,
        "mcp",
        "node_modules",
        "pkg",
        "dist",
        "index.js",
      ),
    );
    expect(getBundledMcpPackage("pkg")).toBeNull();
  });

  it("入口路径是个目录时返回 null（入口必须是普通文件，existsSync 会放过目录）", async () => {
    writeMcpManifest({
      schema: 1,
      packages: {
        pkg: { version: "1.0.0", entry: "node_modules/pkg/dist/index.js" },
      },
    });
    // 入口路径被目录占住
    fs.mkdirSync(
      path.join(resourcesRoot, "mcp", "node_modules", "pkg", "dist", "index.js"),
      { recursive: true },
    );
    const { getBundledMcpPackage } = await importBundledRuntime();
    expect(getBundledMcpPackage("pkg")).toBeNull();
  });

  it("读成功后缓存清单：清单随后损坏也不重读", async () => {
    writeMcpManifest({
      schema: 1,
      packages: {
        pkg: { version: "1.0.0", entry: "node_modules/pkg/dist/index.js" },
      },
    });
    writeEntryFile("node_modules/pkg/dist/index.js");
    const { getBundledMcpPackage } = await importBundledRuntime();
    expect(getBundledMcpPackage("pkg")).not.toBeNull();
    // 读成功后缓存于模块：manifest 变成坏 JSON 也不再重读
    writeMcpManifest("{ broken json");
    expect(getBundledMcpPackage("pkg")).not.toBeNull();
  });

  it("清单里没有这个包返回 null", async () => {
    writeMcpManifest({
      schema: 1,
      packages: {
        other: { version: "1.0.0", entry: "node_modules/other/dist/index.js" },
      },
    });
    const { getBundledMcpPackage } = await importBundledRuntime();
    expect(getBundledMcpPackage("pkg")).toBeNull();
  });

  it("清单不是合法 JSON 返回 null", async () => {
    writeMcpManifest("{ broken json");
    const { getBundledMcpPackage } = await importBundledRuntime();
    expect(getBundledMcpPackage("pkg")).toBeNull();
  });

  it("schema 不是 1 返回 null", async () => {
    writeMcpManifest({
      schema: 2,
      packages: {
        pkg: { version: "1.0.0", entry: "node_modules/pkg/dist/index.js" },
      },
    });
    const { getBundledMcpPackage } = await importBundledRuntime();
    expect(getBundledMcpPackage("pkg")).toBeNull();
  });

  it("resources/mcp 目录不存在返回 null", async () => {
    const { getBundledMcpPackage } = await importBundledRuntime();
    expect(getBundledMcpPackage("pkg")).toBeNull();
  });
});

// ==================== getBundledOpencodePlugin ====================

describe("bundledRuntime / getBundledOpencodePlugin", () => {
  beforeEach(() => {
    makeResourcesRoot();
  });
  afterEach(() => {
    cleanupResourcesRoot();
  });

  it(".version 非空且 package.json 在时返回插件", async () => {
    const pluginDir = writeOpencodePluginFixture();
    const { getBundledOpencodePlugin } = await importBundledRuntime();
    expect(getBundledOpencodePlugin()).toEqual({
      name: "@opencode-ai/plugin",
      version: "1.17.11",
      dir: pluginDir,
    });
  });

  it("缺 .version、缺 package.json 或 .version 为空时返回 null", async () => {
    const pluginDir = path.join(resourcesRoot, "opencode-plugin");
    fs.mkdirSync(pluginDir, { recursive: true });
    const { getBundledOpencodePlugin } = await importBundledRuntime();
    // 目录在但两个文件都没有
    expect(getBundledOpencodePlugin()).toBeNull();
    // .version 为空白
    fs.writeFileSync(path.join(pluginDir, ".version"), "  \n");
    expect(getBundledOpencodePlugin()).toBeNull();
    // 有 .version 但没有 package.json
    fs.writeFileSync(path.join(pluginDir, ".version"), "1.17.11");
    expect(getBundledOpencodePlugin()).toBeNull();
  });

  it("resources/opencode-plugin 目录不存在返回 null", async () => {
    const { getBundledOpencodePlugin } = await importBundledRuntime();
    expect(getBundledOpencodePlugin()).toBeNull();
  });
});

// ==================== getBundledPnpm ====================

describe("bundledRuntime / getBundledPnpm", () => {
  beforeEach(() => {
    makeResourcesRoot();
  });
  afterEach(() => {
    cleanupResourcesRoot();
  });

  it("返回随包 pnpm 的版本与目录", async () => {
    writePnpmFixture();
    const { getBundledPnpm } = await importBundledRuntime();
    expect(getBundledPnpm()).toEqual({
      name: "pnpm",
      version: "10.30.3",
      packageDir: path.join(resourcesRoot, "pnpm", "node_modules", "pnpm"),
      binDir: path.join(resourcesRoot, "pnpm", "node_modules", ".bin"),
    });
  });

  it("packageDir 指向 pnpm 包自身目录，其 package.json 版本等于返回的 version", async () => {
    writePnpmFixture();
    const { getBundledPnpm } = await importBundledRuntime();
    const bundled = getBundledPnpm();
    expect(bundled).not.toBeNull();
    expect(bundled!.packageDir.endsWith(
      path.join("node_modules", "pnpm"),
    )).toBe(true);
    const pkgJson = JSON.parse(
      fs.readFileSync(path.join(bundled!.packageDir, "package.json"), "utf-8"),
    );
    expect(pkgJson.version).toBe(bundled!.version);
  });

  it(".bin/pnpm 删掉后返回 null", async () => {
    writePnpmFixture();
    // 平台各自的判存在项（类 Unix pnpm / Windows pnpm.cmd）都删掉
    fs.rmSync(path.join(resourcesRoot, "pnpm", "node_modules", ".bin", "pnpm"));
    fs.rmSync(
      path.join(resourcesRoot, "pnpm", "node_modules", ".bin", "pnpm.cmd"),
    );
    const { getBundledPnpm } = await importBundledRuntime();
    expect(getBundledPnpm()).toBeNull();
  });

  it("resources/pnpm 目录不存在返回 null", async () => {
    const { getBundledPnpm } = await importBundledRuntime();
    expect(getBundledPnpm()).toBeNull();
  });
});

// ==================== 排查开关对 getters 的影响 ====================

describe("bundledRuntime / NUWAX_DISABLE_BUNDLED_RUNTIME", () => {
  beforeEach(() => {
    makeResourcesRoot();
  });
  afterEach(() => {
    cleanupResourcesRoot();
  });

  it("开关打开时所有 getter 返回 null（恢复后同一实例重新命中）", async () => {
    // 三类随包资源夹具全部就绪
    writeMcpManifest({
      schema: 1,
      packages: {
        pkg: { version: "1.0.0", entry: "node_modules/pkg/dist/index.js" },
      },
    });
    writeEntryFile("node_modules/pkg/dist/index.js");
    writeOpencodePluginFixture();
    writePnpmFixture();

    const mod = await importBundledRuntime();
    // 开关打开前一切正常
    expect(mod.isBundledRuntimeEnabled()).toBe(true);
    expect(mod.getBundledMcpPackage("pkg")).not.toBeNull();
    expect(mod.getBundledOpencodePlugin()).not.toBeNull();
    expect(mod.getBundledPnpm()).not.toBeNull();

    process.env.NUWAX_DISABLE_BUNDLED_RUNTIME = "1";
    try {
      expect(mod.isBundledRuntimeEnabled()).toBe(false);
      expect(mod.getBundledMcpPackage("pkg")).toBeNull();
      expect(mod.getBundledOpencodePlugin()).toBeNull();
      expect(mod.getBundledPnpm()).toBeNull();
    } finally {
      delete process.env.NUWAX_DISABLE_BUNDLED_RUNTIME;
    }

    // 开关每次调用时读取：恢复后无需重新 import 就能命中
    expect(mod.isBundledRuntimeEnabled()).toBe(true);
    expect(mod.getBundledMcpPackage("pkg")).not.toBeNull();
    expect(mod.getBundledOpencodePlugin()).not.toBeNull();
    expect(mod.getBundledPnpm()).not.toBeNull();
  });

  it("开关只有精确等于 1 才关闭（0/空串都视为打开）", async () => {
    const mod = await importBundledRuntime();
    const saved = process.env.NUWAX_DISABLE_BUNDLED_RUNTIME;
    try {
      process.env.NUWAX_DISABLE_BUNDLED_RUNTIME = "0";
      expect(mod.isBundledRuntimeEnabled()).toBe(true);
      process.env.NUWAX_DISABLE_BUNDLED_RUNTIME = "";
      expect(mod.isBundledRuntimeEnabled()).toBe(true);
    } finally {
      if (saved === undefined) {
        delete process.env.NUWAX_DISABLE_BUNDLED_RUNTIME;
      } else {
        process.env.NUWAX_DISABLE_BUNDLED_RUNTIME = saved;
      }
    }
  });
});
