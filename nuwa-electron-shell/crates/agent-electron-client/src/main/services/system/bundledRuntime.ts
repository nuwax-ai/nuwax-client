/**
 * Bundled Runtime — 随包运行时资源（opencode-plugin / mcp / pnpm）的清单读取与 npx 改写
 *
 * 内网离线方案（specs/intranet-offline-runtime-bundles.md）的运行时侧公共模块：
 * 1. 三个随包目录的版本/入口读取（构建期由 prepare:* 脚本生成，见 Task 1）；
 * 2. 把 `npx -y <pkg>` 启动改写为「内置 Node + 随包入口脚本」，不再访问 registry。
 *
 * 分层：本模块位于 services/system，只依赖 system 内部模块（appPaths /
 * binaryLocator / shellEnv）；不 import services/packages、services/engines
 * 或 dependencies.ts（后者经 barrel 反向引入会形成循环依赖）。消费方
 * （mcp.ts、mcpCacheWarmup.ts 及后续的插件复制 / pnpm 安装）一律 import 本模块。
 *
 * 健壮性约定：随包目录缺失（开发环境未 prepare 资源）、清单损坏、入口文件不在
 * 都属于正常态，所有读取失败一律返回 null、绝不抛错，由调用方回落到原有
 * npx/npm 行为。
 */

import * as fs from "fs";
import * as path from "path";
import { getResourcesPath } from "./appPaths";
import { isWindows } from "./shellEnv";
import { getNodeBinPathWithFallback } from "./binaryLocator";

// ==================== Types ====================

export interface BundledPackage {
  name: string;
  version: string;
}

export interface BundledOpencodePlugin extends BundledPackage {
  /** resources/opencode-plugin 目录的绝对路径 */
  dir: string;
}

export interface BundledMcpPackage extends BundledPackage {
  /** 入口脚本的绝对路径 */
  entry: string;
  /** 随包启动时要加的环境变量 */
  env?: Record<string, string>;
}

export interface BundledPnpm extends BundledPackage {
  /** resources/pnpm/node_modules/pnpm（pnpm 包自身目录）的绝对路径 */
  packageDir: string;
  /** resources/pnpm/node_modules/.bin（npm 生成的入口垫片目录）的绝对路径 */
  binDir: string;
}

/**
 * 排查开关：NUWAX_DISABLE_BUNDLED_RUNTIME=1 关闭随包运行时（插件/pnpm 的复制、
 * MCP 的改写），回到旧的 npx/npm 行为。每次调用时读取（而非模块加载时），
 * 测试之间互不影响，启动代码跑完后仍可生效。
 */
export function isBundledRuntimeEnabled(): boolean {
  return process.env.NUWAX_DISABLE_BUNDLED_RUNTIME !== "1";
}

// ==================== MCP 清单（resources/mcp/manifest.json） ====================

/** manifest.json 中单个包的声明 */
interface McpManifestEntry {
  version: string;
  /** 入口脚本相对 resources/mcp 的路径，正斜杠分隔（构建期归一化） */
  entry: string;
  /** 随包启动时要加的环境变量（如 chrome-devtools 关更新检查） */
  env?: Record<string, string>;
}

interface McpManifest {
  schema: number;
  packages: Record<string, McpManifestEntry>;
}

/** manifest.json 读成功（合法 schema=1）后缓存于模块；失败不缓存，下次调用重试 */
let cachedMcpManifest: McpManifest | null = null;

function getMcpDir(): string {
  return path.join(getResourcesPath(), "mcp");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    isPlainObject(value) &&
    Object.values(value).every((v) => typeof v === "string")
  );
}

function readMcpManifest(): McpManifest | null {
  if (cachedMcpManifest) return cachedMcpManifest;
  try {
    const manifestPath = path.join(getMcpDir(), "manifest.json");
    const parsed: unknown = JSON.parse(fs.readFileSync(manifestPath, "utf-8"));
    if (!isPlainObject(parsed)) return null;
    if (parsed.schema !== 1) return null;
    if (!isPlainObject(parsed.packages)) return null;
    // schema/packages 形状已验证；单条 entry 的字段在 getBundledMcpPackage 里逐项校验
    cachedMcpManifest = parsed as unknown as McpManifest;
    return cachedMcpManifest;
  } catch {
    return null;
  }
}

export function getBundledMcpPackage(name: string): BundledMcpPackage | null {
  if (!isBundledRuntimeEnabled()) return null;
  try {
    const manifest = readMcpManifest();
    if (!manifest) return null;
    const entry = manifest.packages[name];
    if (!isPlainObject(entry)) return null;
    if (typeof entry.version !== "string" || entry.version === "") return null;
    if (typeof entry.entry !== "string" || entry.entry === "") return null;
    const env = entry.env;
    if (env !== undefined && !isStringRecord(env)) return null;
    // 清单 entry 用正斜杠分隔；path.join 拼到目录后面，三平台通用
    const entryPath = path.join(getMcpDir(), ...entry.entry.split("/"));
    // 入口必须是普通文件：目录也能过 existsSync，但目录没法作为入口脚本执行
    if (!fs.statSync(entryPath).isFile()) return null;
    const pkg: BundledMcpPackage = {
      name,
      version: entry.version,
      entry: entryPath,
    };
    if (env !== undefined) pkg.env = env;
    return pkg;
  } catch {
    return null;
  }
}

// ==================== 插件（resources/opencode-plugin） ====================

export function getBundledOpencodePlugin(): BundledOpencodePlugin | null {
  if (!isBundledRuntimeEnabled()) return null;
  try {
    const dir = path.join(getResourcesPath(), "opencode-plugin");
    // 版本以 .version 为准（构建期校验其与引擎版本一致）；package.json 存在
    // 且是普通文件才认为目录完整（目录也能过 existsSync）
    const version = fs.readFileSync(path.join(dir, ".version"), "utf-8").trim();
    if (!version) return null;
    const pkgJsonPath = path.join(dir, "package.json");
    if (!fs.statSync(pkgJsonPath).isFile()) return null;
    return { name: "@opencode-ai/plugin", version, dir };
  } catch {
    return null;
  }
}

// ==================== pnpm（resources/pnpm） ====================

export function getBundledPnpm(): BundledPnpm | null {
  if (!isBundledRuntimeEnabled()) return null;
  try {
    // 随包布局是最小 npm 项目：包本体在 node_modules/pnpm，入口垫片在 node_modules/.bin
    const pnpmRoot = path.join(getResourcesPath(), "pnpm");
    const packageDir = path.join(pnpmRoot, "node_modules", "pnpm");
    const pkgJsonPath = path.join(packageDir, "package.json");
    const pkgJson: unknown = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8"));
    const version = isPlainObject(pkgJson) ? pkgJson.version : undefined;
    if (typeof version !== "string" || version === "") return null;
    const binDir = path.join(pnpmRoot, "node_modules", ".bin");
    // Windows 上 npm 生成 pnpm.cmd（另有 pnpm.ps1）；类 Unix 上是相对符号链接 pnpm
    const binName = isWindows() ? "pnpm.cmd" : "pnpm";
    if (!fs.existsSync(path.join(binDir, binName))) return null;
    return { name: "pnpm", version, packageDir, binDir };
  } catch {
    return null;
  }
}

// ==================== npx 启动改写 ====================

/**
 * 解析 npx 的包 spec（`pkg`、`pkg@latest`、`@scope/pkg@^1.0.0`）。
 *
 * 只认 registry 包名形态：
 * - 不带版本 → `range: null`
 * - `@scope/pkg@1.2.3` → `{ name: "@scope/pkg", range: "1.2.3" }`
 * - 以 `-` 开头（flag）、`file:` 协议、含路径分隔符的非 scope 形态
 *   （`user/repo`、`./x`）→ `null`
 */
export function parseNpxPackageSpec(
  spec: string,
): { name: string; range: string | null } | null {
  if (typeof spec !== "string" || spec === "") return null;
  if (spec.startsWith("-")) return null;
  if (spec.startsWith("file:")) return null;

  if (spec.startsWith("@")) {
    // @scope/pkg[@range]：scope 名不含 /，包名部分恰一段（@scope/pkg/sub 这类无效）
    const idx = spec.indexOf("@", 1);
    const name = idx === -1 ? spec : spec.slice(0, idx);
    const range = idx === -1 ? null : spec.slice(idx + 1);
    if (!/^@[^/]+\/[^/]+$/.test(name)) return null;
    return range === "" ? { name, range: null } : { name, range };
  }

  const idx = spec.lastIndexOf("@");
  const name = idx === -1 ? spec : spec.slice(0, idx);
  const range = idx === -1 ? null : spec.slice(idx + 1);
  // user/repo、./local 等路径形态不是 registry 包名
  if (name === "" || name.includes("/")) return null;
  return range === "" ? { name, range: null } : { name, range };
}

/** npx 前缀 flag：无副作用的确认/静默项，改写时直接跳过 */
const Npx_PREFIX_FLAGS: ReadonlySet<string> = new Set([
  "-y",
  "--yes",
  "-q",
  "--quiet",
]);

/**
 * 把 `npx [-y] <pkg>[<range>] [args...]` 改写为「内置 Node + 随包入口脚本 + 其余参数」。
 *
 * 所有 stdio MCP 启动的统一改写点（mcp.ts 的 resolveServersConfig 与预热过滤共用）。
 * 规则按序：
 * 1. 命令 basename 去掉 `.cmd`/`.exe`/`.bat` 后缀后必须是 `npx`（大小写不敏感：
 *    Windows 上会出现 `npx.CMD`、`NPX.EXE`），否则返回 null。
 * 2. 开头连续的 `-y`/`--yes`/`-q`/`--quiet` 跳过；遇到其他以 `-` 开头的项
 *    （如 `-p <pkg>`）返回 null。
 * 3. 第一个不以 `-` 开头的项是包 spec；解析失败或 lookup 找不到返回 null。
 * 4. `range` 为 null（不带版本）、`latest` 或恰好等于随包版本才改写，否则 null
 *    （精确版本与随包不同、范围写法都保持 npx，跟随客户端发版的包不做静默升级）。
 * 5. `nodeBin` 为 null 返回 null（入口脚本必须由 Node 运行）。
 *
 * lookup 与 nodeBin 可注入（单测）；默认读 resources/mcp 清单与 binaryLocator 的
 * `getNodeBinPathWithFallback()`（不从 dependencies.ts 取，会形成循环依赖）。
 */
export function resolveBundledMcpLaunch(
  command: string,
  args: readonly string[],
  lookup: (name: string) => BundledMcpPackage | null = getBundledMcpPackage,
  nodeBin?: string | null,
): { command: string; args: string[]; package: BundledMcpPackage } | null {
  if (!isBundledRuntimeEnabled()) return null;

  // 规则 1：只认 npx 命令
  const base = path
    .basename(command)
    .replace(/\.(cmd|exe|bat)$/i, "")
    .toLowerCase();
  if (base !== "npx") return null;

  // 规则 2：跳过开头的前缀 flag；其他 flag（-p 等）意味着 npx 行为不只是「跑一个包」，不改写
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    if (!Npx_PREFIX_FLAGS.has(args[i])) return null;
    i += 1;
  }
  if (i >= args.length) return null;

  // 规则 3：第一个非 flag 项是包
  const spec = parseNpxPackageSpec(args[i]);
  if (!spec) return null;
  const pkg = lookup(spec.name);
  if (!pkg) return null;

  // 规则 4：不带版本 / @latest / 恰好等于随包版本才跟随客户端发版
  if (
    spec.range !== null &&
    spec.range !== "latest" &&
    spec.range !== pkg.version
  ) {
    return null;
  }

  // 规则 5：找不到可用的 Node 无法运行入口脚本，保持 npx
  const bin = nodeBin === undefined ? getNodeBinPathWithFallback() : nodeBin;
  if (!bin) return null;

  return {
    command: bin,
    args: [pkg.entry, ...args.slice(i + 1)],
    package: pkg,
  };
}
