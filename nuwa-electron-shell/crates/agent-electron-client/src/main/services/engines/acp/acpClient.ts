/**
 * ACP Client - Agent Client Protocol connection manager for Electron
 *
 * Spawns an ACP-compatible agent binary as a subprocess and communicates
 * via NDJSON over stdio. Uses @agentclientprotocol/sdk's ClientSideConnection + ndJsonStream.
 *
 * Supported engines:
 * - claude-code:  spawn `claude-code-acp-ts` (npm-local dependency)
 * - nuwaxcode:    spawn `nuwaxcode acp` (npm-local dependency)
 *
 * References Tauri client's rcoder_impl.rs pattern:
 * - Binaries installed as npm-local dependencies in ~/.nuwaclaw/node_modules/.bin/
 * - CLAUDE_CODE_ACP_PATH env var points to claude-code-acp-ts binary
 * - ACP protocol uses NDJSON (newline-delimited JSON) over stdin/stdout
 */

import type { ChildProcess } from "child_process";
import { spawnAcpProcess } from "./acpProcess";
import { getAcpSetupBudgets } from "./acpSetupBudgets";
import { Readable, Writable, Transform } from "stream";
import * as path from "path";
import * as fs from "fs";
import { app } from "electron";
import log from "electron-log";
import { resolveCodexRoute, takeAliasedEnv } from "./acpEnvAliases";
import {
  getAppEnv,
  applySharedPackageManagerCacheEnv,
  getNuwaxcodeBundledBinPath,
  getHarnessAcpBundledDir,
  resolveBundledHarnessEnginePath,
  getNodeBinPathWithFallback,
  getClaudeCodeAcpBundledDir,
} from "../../system/dependencies";
import { APP_DATA_DIR_NAME, LOGS_DIR_NAME } from "../../constants";
import { resolveHarnessAcp } from "@nuwax-ai/agent-kit";
import { getAppDataDir } from "../../system/appPaths";
import {
  resolveEngineHome,
  resolveIsolatedHomePath,
  type IsolatedHomeScope,
} from "./isolatedHomePaths";
import { prepareOpencodePluginShareForHome } from "./opencodePluginShare";
import { isWindows } from "../../system/shellEnv";
import { createPlatformAdapter } from "../../system/platformAdapter";
import {
  resolveNpmPackageEntry,
  resolveNpmBinShimSpawnTarget,
} from "../../utils/spawnNoWindow";
import { processRegistry } from "../../system/processRegistry";
import { killProcessTreeGraceful } from "../../utils/processTree";
import { writeBundledDevShellProfiles } from "../../utils/shellProfile";
import { perfEmitter } from "../perf/perfEmitter";
import { firstTokenTrace } from "../perf/firstTokenTrace";
import { resolveCustomAgentBinary } from "../../agentInstaller";
import {
  HARNESS_LOG_DIR_MIN_ADAPTER_VERSION,
  adapterSupportsHarnessLogDir,
} from "./harnessLogDirSupport";
import {
  applyOpenAICompatibleEnv,
  resolveOpenAICompatModel,
} from "./openAICompatRouting";
import { isHarnessEngineId } from "../types";
import { redactStringForLog } from "../../utils/logRedact";

/**
 * 解析引擎日志目录：宿主机给的绝对路径优先，否则用默认值。
 *
 * 适配器会把该值转成 `-c log_dir=`，相对路径会让它在启动时报错（agent 完全起不来），
 * 所以宿主机误配时这里只回退并上报，不把错误传给子进程。
 */
export function resolveHarnessLogDir(
  hostValue: string | undefined,
  fallback: string,
): { dir: string; usedHostValue: boolean; ignoredHostValue?: string } {
  const trimmed = hostValue?.trim();
  if (!trimmed) return { dir: fallback, usedHostValue: false };
  if (!path.isAbsolute(trimmed)) {
    return { dir: fallback, usedHostValue: false, ignoredHostValue: trimmed };
  }
  return { dir: trimmed, usedHostValue: true };
}

/** 进程内只提示一次：宿主机长期误配时不该每个会话刷一条。 */
const loggedOnce = new Set<string>();

function logOnce(level: "info" | "warn", message: string, meta?: Record<string, unknown>): void {
  if (loggedOnce.has(message)) return;
  loggedOnce.add(message);
  if (level === "warn") log.warn(message, meta);
  else log.info(message, meta);
}

/** 读取随包/已安装适配器的版本；读不到时返回 undefined。 */
function readAdapterPackageVersion(): string | undefined {
  const adapterDir =
    getHarnessAcpBundledDir() ?? getAcpPackageDir("@nuwax-ai/nuwax-harness-acp-ts");
  if (!adapterDir) return undefined;
  try {
    const raw = fs.readFileSync(path.join(adapterDir, "package.json"), "utf8");
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version;
  } catch {
    return undefined;
  }
}

/** ACP 线上日志单行预览上限 */
const WIRE_LOG_PREVIEW_CHARS = 500;

/** 流式分片通知：一轮思考/输出就是上千行，内容只记 debug。 */
const STREAMING_SESSION_UPDATE_RE =
  /"sessionUpdate":"(?:agent_thought_chunk|agent_message_chunk|tool_call_update|usage_update)"/;

/** 是否为流式分片类 session/update（stdout 按数据块切分，一行可能被拆成两段，故只认 update 类型）。 */
export function isStreamingSessionUpdate(line: string): boolean {
  return STREAMING_SESSION_UPDATE_RE.test(line);
}

function truncateForLog(text: string): string {
  return text.length > WIRE_LOG_PREVIEW_CHARS
    ? `${text.substring(0, WIRE_LOG_PREVIEW_CHARS)}...`
    : text;
}

function extractSessionIdFromLine(line: string): string | undefined {
  try {
    const obj = JSON.parse(line) as {
      sessionId?: unknown;
      params?: { sessionId?: unknown };
      result?: { sessionId?: unknown };
      data?: { sessionId?: unknown };
      update?: { sessionId?: unknown };
    };
    const candidates = [
      obj.sessionId,
      obj.params?.sessionId,
      obj.result?.sessionId,
      obj.data?.sessionId,
      obj.update?.sessionId,
    ];
    for (const c of candidates) {
      if (typeof c === "string" && c) return c;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

type McpTransportStatus = "stable" | "reconnecting";

interface McpTransportTelemetry {
  status: McpTransportStatus;
  lastDisconnectAt?: number;
  lastReconnectAttemptAt?: number;
  lastReconnectAt?: number;
  lastSignal?: string;
}

/**
 * 后端未按模型下发上下文窗口时的兜底值。仅当 NUWAX_MODEL_CONTEXT_WINDOW /
 * CODEX_MODEL_CONTEXT_WINDOW 都没设置时使用；后端下发值优先（2026-11-09 事故复盘）。
 * 对外只暴露 NUWAX_ 前缀：日志与进程环境里不应出现上游引擎的名字。
 */
const DEFAULT_NUWAX_MODEL_CONTEXT_WINDOW = "200000";

const mcpTransportTelemetry = new WeakMap<
  ChildProcess,
  McpTransportTelemetry
>();

export interface McpTransportSnapshot {
  status: McpTransportStatus;
  lastDisconnectAt?: number;
  lastReconnectAttemptAt?: number;
  lastReconnectAt?: number;
  lastSignal?: string;
}

function ensureTelemetry(proc: ChildProcess): McpTransportTelemetry {
  const existing = mcpTransportTelemetry.get(proc);
  if (existing) return existing;
  const initial: McpTransportTelemetry = { status: "stable" };
  mcpTransportTelemetry.set(proc, initial);
  return initial;
}

function updateMcpTransportTelemetry(proc: ChildProcess, line: string): void {
  const telemetry = ensureTelemetry(proc);
  const lower = line.toLowerCase();
  const now = Date.now();
  const preview = line.length > 240 ? line.slice(0, 240) + "..." : line;

  const isDisconnect =
    (lower.includes("transport error") &&
      (lower.includes("sse stream disconnected") ||
        lower.includes("typeerror: terminated"))) ||
    lower.includes("sse stream disconnected");
  if (isDisconnect) {
    telemetry.status = "reconnecting";
    telemetry.lastDisconnectAt = now;
    telemetry.lastSignal = preview;
    return;
  }

  if (lower.includes("reconnecting in")) {
    telemetry.status = "reconnecting";
    telemetry.lastReconnectAttemptAt = now;
    telemetry.lastSignal = preview;
    return;
  }

  const isReconnected =
    lower.includes("mcp session reconnected") ||
    lower.includes("connected via streamablehttpclienttransport");
  if (isReconnected) {
    telemetry.status = "stable";
    telemetry.lastReconnectAt = now;
    telemetry.lastSignal = preview;
  }
}

export function getMcpTransportSnapshot(
  proc?: ChildProcess | null,
): McpTransportSnapshot | null {
  if (!proc) return null;
  const telemetry = mcpTransportTelemetry.get(proc);
  if (!telemetry) return null;
  return {
    status: telemetry.status,
    lastDisconnectAt: telemetry.lastDisconnectAt,
    lastReconnectAttemptAt: telemetry.lastReconnectAttemptAt,
    lastReconnectAt: telemetry.lastReconnectAt,
    lastSignal: telemetry.lastSignal,
  };
}

export function isMcpReconnectWindowActive(
  proc?: ChildProcess | null,
  windowMs = 4000,
): boolean {
  if (!proc) return false;
  const telemetry = mcpTransportTelemetry.get(proc);
  if (!telemetry) return false;
  const now = Date.now();
  const hasRecentDisconnect =
    telemetry.lastDisconnectAt !== undefined &&
    now - telemetry.lastDisconnectAt <= windowMs;
  const hasRecentReconnect =
    telemetry.lastReconnectAt !== undefined &&
    now - telemetry.lastReconnectAt <= Math.min(windowMs, 1500);
  return (
    telemetry.status === "reconnecting" ||
    hasRecentDisconnect ||
    hasRecentReconnect
  );
}

// ==================== Types ====================

/** ACP MCP Server types (matching @agentclientprotocol/sdk schema) */
export interface AcpEnvVariable {
  name: string;
  value: string;
}

export interface AcpHttpHeader {
  name: string;
  value: string;
}

export type AcpMcpServer =
  | { name: string; command: string; args: string[]; env: AcpEnvVariable[] }
  | { name: string; url: string; headers: AcpHttpHeader[]; type: "http" }
  | { name: string; url: string; headers: AcpHttpHeader[]; type: "sse" };

/** ACP SDK module shape (loaded dynamically since it's ESM) */
export interface AcpSdkModule {
  ndJsonStream: (
    input: WritableStream,
    output: ReadableStream<Uint8Array>,
  ) => unknown;
  ClientSideConnection: new (
    clientFactory: (agent: unknown) => unknown,
    stream: unknown,
  ) => AcpClientSideConnection;
  PROTOCOL_VERSION: number;
}

/** ClientSideConnection interface */
export interface AcpClientSideConnection {
  initialize(params: {
    protocolVersion: number;
    clientCapabilities?: Record<string, unknown>;
  }): Promise<{
    protocolVersion: number;
    agentInfo?: { name?: string; version?: string };
    agentCapabilities?: Record<string, unknown>;
  }>;

  authenticate?(params: {
    methodId: string;
  }): Promise<{ _meta?: Record<string, unknown> } | void>;

  newSession(params: {
    cwd: string;
    mcpServers: Array<AcpMcpServer>;
    _meta?: { [key: string]: unknown } | null;
  }): Promise<{ sessionId: string }>;

  /** Restores session context without replaying history (chat fallback when loadSession is unavailable). */
  resumeSession?(params: {
    sessionId: string;
    cwd: string;
    mcpServers: Array<AcpMcpServer>;
    _meta?: { [key: string]: unknown } | null;
  }): Promise<{
    modes?: unknown;
    configOptions?: unknown;
  }>;

  /** Loads session and replays history via session/update — chat path uses this with SSE suppression when resume is unavailable. */
  loadSession?(params: {
    sessionId: string;
    cwd: string;
    mcpServers: Array<AcpMcpServer>;
    _meta?: { [key: string]: unknown } | null;
  }): Promise<{
    modes?: unknown;
    configOptions?: unknown;
  }>;

  prompt(params: {
    sessionId: string;
    prompt: Array<{
      type: string;
      text?: string;
      uri?: string;
      mimeType?: string;
    }>;
    _meta?: { [key: string]: unknown } | null;
  }): Promise<{ stopReason: string }>;

  cancel(params: { sessionId: string }): Promise<void>;

  setSessionMode?(params: {
    sessionId: string;
    modeId: string;
  }): Promise<{ _meta?: Record<string, unknown> } | void>;

  /**
   * OpenCode/nuwaxcode currently exposes session model mutation as an unstable ACP
   * extension. Keep it optional so other engines remain unaffected.
   */
  unstable_setSessionModel?(params: {
    sessionId: string;
    modelId: string;
  }): Promise<{ _meta?: Record<string, unknown> } | void>;

  /**
   * Some ACP agents expose model switching through a generic config option API.
   * Keep this optional as a fallback for engines that don't implement the
   * unstable dedicated session model method.
   */
  setSessionConfigOption?(params: {
    sessionId: string;
    configId: string;
    value: string;
  }): Promise<{ _meta?: Record<string, unknown> } | void>;

  closed: Promise<void>;
}

/** ACP Client handler interface (callbacks from agent → client) */
export interface AcpClientHandler {
  sessionUpdate?(params: {
    sessionId: string;
    update: AcpSessionUpdate;
  }): Promise<void>;

  requestPermission?(
    params: AcpPermissionRequest,
  ): Promise<AcpPermissionResponse>;

  readTextFile?(params: {
    sessionId: string;
    uri: string;
  }): Promise<{ content: string }>;

  writeTextFile?(params: {
    sessionId: string;
    uri: string;
    content: string;
  }): Promise<Record<string, never>>;

  // --- ACP Terminal API (terminal/* methods) ---

  createTerminal?(params: {
    sessionId: string;
    command: string;
    args?: string[];
    env?: Array<{ name: string; value: string }>;
    cwd?: string | null;
    outputByteLimit?: number | null;
  }): Promise<{ terminalId: string }>;

  terminalOutput?(params: { sessionId: string; terminalId: string }): Promise<{
    output: string;
    truncated: boolean;
    exitStatus?: {
      exitCode: number | null;
      signal: string | null;
    } | null;
  }>;

  waitForTerminalExit?(params: {
    sessionId: string;
    terminalId: string;
  }): Promise<{ exitCode: number | null; signal: string | null }>;

  killTerminal?(params: {
    sessionId: string;
    terminalId: string;
  }): Promise<Record<string, never>>;

  releaseTerminal?(params: {
    sessionId: string;
    terminalId: string;
  }): Promise<Record<string, never>>;
}

/** ACP session update types */
export type AcpSessionUpdate =
  | AcpAgentMessageChunk
  | AcpAgentThoughtChunk
  | AcpToolCall
  | AcpToolCallUpdate
  | AcpSessionInfoUpdate
  | AcpUsageUpdate
  | { sessionUpdate: string; [key: string]: unknown };

export interface AcpAgentMessageChunk {
  sessionUpdate: "agent_message_chunk";
  content: { type: string; text?: string };
}

export interface AcpAgentThoughtChunk {
  sessionUpdate: "agent_thought_chunk";
  content: { type: string; text?: string };
}

export interface AcpToolCall {
  sessionUpdate: "tool_call";
  toolCallId: string;
  title: string;
  kind?: string;
  status: string;
  rawInput?: unknown;
  content?: Array<{ type: string; [key: string]: unknown }>;
  locations?: unknown[];
}

export interface AcpToolCallUpdate {
  sessionUpdate: "tool_call_update";
  toolCallId: string;
  status: string;
  /** nuwaxcode sends kind/title in update even though spec only requires them in tool_call */
  kind?: string;
  title?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  locations?: Array<{ path?: string; [key: string]: unknown }>;
  content?: Array<{ type: string; [key: string]: unknown }>;
}

export interface AcpSessionInfoUpdate {
  sessionUpdate: "session_info_update";
  title?: string;
  [key: string]: unknown;
}

export interface AcpUsageUpdate {
  sessionUpdate: "usage_update";
  [key: string]: unknown;
}

export type AcpPermissionOptionKind =
  | "allow_once"
  | "allow_always"
  | "reject_once"
  | "reject_always";

export interface AcpPermissionOption {
  optionId: string;
  kind: AcpPermissionOptionKind;
  name: string;
}

export interface AcpPermissionRequest {
  sessionId: string;
  toolCall: {
    toolCallId: string;
    title?: string | null;
    kind?: string | null;
    rawInput?: unknown;
  };
  options: AcpPermissionOption[];
}

export interface AcpPermissionResponse {
  outcome: {
    outcome: "selected" | "cancelled";
    optionId?: string;
  };
}

/** Config for creating an ACP connection */
export interface AcpConnectionConfig {
  /** Binary path to spawn (e.g. claude-code-acp-ts or nuwaxcode) */
  binPath: string;
  /** Binary arguments (e.g. [] for claude-code-acp-ts, ['acp'] for nuwaxcode) */
  binArgs: string[];
  /** Whether the binary is a native executable (not a JS file) */
  isNative?: boolean;
  workspaceDir: string;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  apiProtocol?: string;
  env?: Record<string, string>;
  /** Engine type for process registry tracking */
  engineType?:
    | "claude-code"
    | "nuwaxcode"
    | "codex"
    | "codex-cli"
    | "nuwax-harness";
  /** Purpose of this process (for process registry) */
  purpose?: "engine";
  /** Isolated HOME scope (project / ephemeral) */
  isolatedHomeScope?: IsolatedHomeScope;
}

/** Result of creating an ACP connection */
export interface AcpConnectionResult {
  connection: AcpClientSideConnection;
  process: ChildProcess;
  /** Isolated HOME directory created for this ACP process (for cleanup) */
  isolatedHome: string;
  /**
   * 🔧 FIX: Cleanup function to properly dispose of the ACP process.
   * Removes all event listeners to prevent handle leaks.
   *
   * IMPORTANT: Call this before destroying the process to release Windows handles!
   */
  cleanup: () => void;
}

// ==================== SDK Loader ====================

let _acpSdkPromise: Promise<AcpSdkModule> | null = null;

/**
 * Dynamically load the ACP SDK (@agentclientprotocol/sdk).
 *
 * Uses `new Function('s', 'return import(s)')` to bypass CJS → ESM restriction
 * (tsc compiles import() to require() in CJS mode).
 */
export function loadAcpSdk(): Promise<AcpSdkModule> {
  if (!_acpSdkPromise) {
    const dynamicImport = new Function(
      "specifier",
      "return import(specifier)",
    ) as (specifier: string) => Promise<AcpSdkModule>;

    _acpSdkPromise = dynamicImport("@agentclientprotocol/sdk").catch(
      (error) => {
        log.error("[AcpClient] Failed to load ACP SDK:", error);
        _acpSdkPromise = null;
        throw error;
      },
    );
  }

  return _acpSdkPromise;
}

// ==================== Binary Path ====================

/**
 * Get ACP package directory
 * 优先使用应用内集成的 bundled 路径，回退到 node_modules
 */
function getAcpPackageDir(packageName: string): string | null {
  // claude-code-acp-ts: 优先检查 bundled 目录
  if (packageName === "claude-code-acp-ts") {
    const bundledDir = getClaudeCodeAcpBundledDir();
    if (bundledDir) {
      return bundledDir;
    }
  }

  // 回退到 node_modules
  const nodeModules = path.join(
    app.getPath("home"),
    APP_DATA_DIR_NAME,
    "node_modules",
  );
  const packageDir = path.join(nodeModules, packageName);
  return fs.existsSync(packageDir) ? packageDir : null;
}

function getNuwaxcodePersistentLogDir(): string {
  return path.join(
    app.getPath("home"),
    APP_DATA_DIR_NAME,
    LOGS_DIR_NAME,
    "nuwaxcode",
  );
}

/**
 * Resolve ACP binary path for a given engine type.
 *
 * - claude-code → ~/.nuwaclaw/node_modules/claude-code-acp-ts (JS entry, spawned via node)
 * - nuwaxcode   → native Go binary (spawned directly, not via node)
 *
 * For nuwaxcode, we resolve the platform-specific native binary directly
 * instead of going through the JS wrapper (nuwaxcode/bin/nuwaxcode).
 *
 * Reasons:
 * 1. The JS wrapper uses `spawnSync(binary, args, { stdio: 'inherit' })`
 *    without `windowsHide: true`, causing console popup on Windows.
 * 2. The intermediate Node.js process adds an unnecessary process layer
 *    that can interfere with SIGTERM propagation and stdio piping.
 * 3. Spawning the native binary directly is faster and more reliable.
 *
 * Returns `isNative: true` when the binary should be spawned directly
 * (not via `node`).
 */
export function resolveAcpBinary(
  engine: "claude-code" | "nuwaxcode" | "codex" | "codex-cli" | (string & {}),
): {
  binPath: string;
  binArgs: string[];
  isNative: boolean;
} {
  if (engine === "claude-code") {
    const packageDir = getAcpPackageDir("claude-code-acp-ts");
    const entryPath = packageDir
      ? resolveNpmPackageEntry(packageDir, "claude-code-acp-ts")
      : null;
    return {
      binPath: entryPath || "",
      binArgs: [],
      isNative: false,
    };
  }

  if (engine === "nuwaxcode") {
    // nuwaxcode: resolve platform-specific native binary directly
    const nativePath = resolveNuwaxcodeNativeBinary();
    if (nativePath) {
      log.info(`[AcpClient] nuwaxcode: using native binary: ${nativePath}`);
      return {
        binPath: nativePath,
        binArgs: ["acp"],
        isNative: true,
      };
    }

    // Fallback: use JS wrapper (will have Windows popup issue)
    log.warn(
      "[AcpClient] nuwaxcode: native binary not found, falling back to JS wrapper",
    );
    const packageDir = getAcpPackageDir("nuwaxcode");
    const entryPath = packageDir
      ? resolveNpmPackageEntry(packageDir, "nuwaxcode")
      : null;
    return {
      binPath: entryPath || "",
      binArgs: ["acp"],
      isNative: false,
    };
  }

  // -- codex / codex-cli (backward compat) --

  if (isHarnessEngineId(engine)) {
    // Codex 统一经 harness adapter 启动；支持随包资源和应用内 npm 修复安装。
    const adapterDir =
      getHarnessAcpBundledDir() ||
      getAcpPackageDir("@nuwax-ai/nuwax-harness-acp-ts");
    const entryOverride = adapterDir
      ? path.join(adapterDir, "dist", "index.js")
      : undefined;
    const resolved = resolveHarnessAcp(
      entryOverride ? { entryOverride } : undefined,
    );
    log.info(
      `[AcpClient] codex: using Nuwax Harness adapter: ${resolved.args[0]}`,
    );
    return { binPath: resolved.args[0], binArgs: [], isNative: false };
  }

  // Unknown engine type → try to resolve as custom agent
  log.info(
    `[AcpClient] Unknown engine "${engine}", attempting custom agent resolution`,
  );

  // 服务端常下发 command:"node" + args:[bundle.mjs] 的自定义 ACP Agent。
  // Electron GUI 进程 PATH 通常不含 shell/nvm 的 node，必须用应用内 bundled Node，
  // 否则会回退成裸命令 "node"，再被 createAcpConnection 的 existsSync 误判为缺失。
  if (isNodeInterpreterCommand(engine)) {
    const nodePath = getNodeBinPathWithFallback();
    if (nodePath) {
      log.info(
        `[AcpClient] custom agent: resolving "${engine}" → bundled node: ${nodePath}`,
      );
      return { binPath: nodePath, binArgs: [], isNative: true };
    }
    log.warn(
      `[AcpClient] custom agent: "${engine}" requested but bundled/system node not found`,
    );
  }

  const customBinPath = resolveCustomAgentBinary(engine);
  const candidatePath =
    customBinPath ??
    (looksLikeFilesystemPath(engine) && fs.existsSync(engine) ? engine : null);

  if (candidatePath) {
    const shimResolved = resolveNpmBinShimSpawnTarget(candidatePath);
    if (shimResolved) {
      return {
        binPath: shimResolved.binPath,
        binArgs: [],
        isNative: shimResolved.isNative,
      };
    }
    return { binPath: candidatePath, binArgs: [], isNative: true };
  }

  // Final fallback: assume the command is in PATH
  log.warn(
    `[AcpClient] Custom agent "${engine}" not found, assuming it's in PATH`,
  );
  return { binPath: engine, binArgs: [], isNative: true };
}

/** 判断是否为 Node 解释器命令名（非文件系统路径） */
export function isNodeInterpreterCommand(command: string): boolean {
  return /^node(\.exe)?$/i.test(command.trim());
}

function looksLikeFilesystemPath(command: string): boolean {
  return (
    path.isAbsolute(command) ||
    /^[a-zA-Z]:[\\/]/.test(command) ||
    command.startsWith("\\\\") ||
    command.includes("/") ||
    command.includes("\\")
  );
}

/**
 * Resolve the platform-specific nuwaxcode native binary path.
 *
 * nuwaxcode npm package uses optionalDependencies with platform-specific packages:
 * - nuwaxcode-darwin-arm64/bin/nuwaxcode
 * - nuwaxcode-windows-x64/bin/nuwaxcode.exe
 * - nuwaxcode-linux-x64/bin/nuwaxcode
 * etc.
 *
 * Logic mirrors nuwaxcode/bin/nuwaxcode JS wrapper.
 */
function resolveNuwaxcodeNativeBinary(): string | null {
  // 应用内打包的二进制（唯一来源）
  const bundledPath = getNuwaxcodeBundledBinPath();
  if (bundledPath) {
    log.info("[AcpClient] nuwaxcode: using bundled binary:", bundledPath);
    return bundledPath;
  }

  log.error("[AcpClient] nuwaxcode: bundled binary not found");
  return null;
}

// ==================== Connection Factory ====================

/**
 * Create an ACP connection by spawning an agent binary and establishing
 * a ClientSideConnection over NDJSON stdin/stdout.
 *
 * Works with any ACP-compatible binary:
 * - claude-code-acp-ts (no args)
 * - nuwaxcode acp (args: ['acp'])
 */
export async function createAcpConnection(
  config: AcpConnectionConfig,
  clientHandler: AcpClientHandler,
): Promise<AcpConnectionResult> {
  const { binPath, binArgs } = config;
  let effectiveBinArgs = [...binArgs];

  // 仅对真实路径做存在性检查；裸命令名（如历史回退的 PATH 命令）交给 spawn 解析。
  // node 自定义 agent 应已在 resolveAcpBinary 中解析为 absolute bundled 路径。
  if (looksLikeFilesystemPath(binPath) && !fs.existsSync(binPath)) {
    throw new Error(
      `ACP binary not found at: ${binPath}. Please install it first.`,
    );
  }

  if (config.engineType === "nuwaxcode" && firstTokenTrace.isDeepMode()) {
    if (!effectiveBinArgs.includes("--print-logs")) {
      effectiveBinArgs.push("--print-logs");
    }
    if (!effectiveBinArgs.includes("--log-level")) {
      effectiveBinArgs.push(
        "--log-level",
        process.env.NUWAX_TRACE_NUWAXCODE_LOG_LEVEL || "DEBUG",
      );
    }
    if (!effectiveBinArgs.includes("--log-dir")) {
      // nuwaxcode 1.17.11 不支持 --log-dir（只有 --print-logs / --log-level）；该版本下
      // 深度模式的引擎日志靠上面的 --print-logs 走 stderr 进入主日志。保留此参数供
      // 支持它的引擎版本使用。
      const traceLogDir = firstTokenTrace.getNuwaxcodeLogDir();
      if (traceLogDir) {
        fs.mkdirSync(traceLogDir, { recursive: true });
        effectiveBinArgs.push("--log-dir", traceLogDir);
      }
    }
    firstTokenTrace.trace(
      "acp.conn.nuwaxcode.trace_flags",
      { engine: config.engineType },
      { binPath, args: effectiveBinArgs },
    );
  }

  const setupTimer = perfEmitter.start();

  // Build isolated environment (aligned with rcoder + engineManager pattern)
  // 1. Start with getAppEnv() for complete isolation (node/npm/uv paths, no system PATH)
  // 2. Create isolated HOME/config dir so Claude Code uses empty config (not user's global ~/.claude/)
  // 3. Only inject model vars from ACP-provided config

  // Create isolated HOME directory with empty .claude/ config
  // This prevents Claude Code from reading user's global ~/.claude/settings.json
  // 使用 ~/.nuwaclaw/run/ 而非 os.tmpdir()，避免 Unix socket 路径过长（macOS 限制 104 字符）
  const scope = config.isolatedHomeScope ?? { kind: "ephemeral" as const };
  const { homeDir: isolatedHome, runId } = resolveIsolatedHomePath(scope);
  fs.mkdirSync(path.join(isolatedHome, ".claude"), { recursive: true });
  log.info("[AcpClient] Isolated HOME resolved", {
    isolatedHome,
    runId,
    scopeKind: scope.kind,
    persistent: scope.kind === "project",
  });

  // 获取应用隔离环境变量（包含隔离的 PATH、npm、uv 配置等）
  const appEnv = getAppEnv();

  // Isolated Git Bash login shells on Windows rebuild PATH; inject full bundled dev env
  // (node/pnpm/uv/rg + PNPM_/UV_ exports) — same coverage as ttyd pickTtydBundledEnv.
  writeBundledDevShellProfiles(isolatedHome, appEnv);

  // 构建最终环境变量：以 appEnv 为基础，添加 ACP 特定配置
  const env: Record<string, string> = {
    ...appEnv, // 包含完全隔离的 PATH、NODE_PATH、npm/uv 配置等

    // Isolated HOME — Claude Code won't read user's global config
    HOME: isolatedHome,
    USERPROFILE: isolatedHome, // Windows

    // XDG 目录（Unix/Linux 标准，Windows 上也设置以兼容可能的工具）
    // 配置/数据仍隔离到 project home；包管理器缓存见下方二次覆盖
    XDG_CONFIG_HOME: path.join(isolatedHome, ".config"),
    XDG_DATA_HOME: path.join(isolatedHome, ".local", "share"),
    XDG_CACHE_HOME: path.join(isolatedHome, ".cache"),

    // 引擎配置目录
    CLAUDE_CONFIG_DIR: path.join(isolatedHome, ".claude"),
    NUWAXCODE_CONFIG_DIR: path.join(isolatedHome, ".nuwaxcode"),

    // Disable non-essential traffic (aligned with rcoder ENV_DISABLE_NONESSENTIAL)
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };

  // HOME/XDG 重定向后必须再写回共享缓存路径，避免每项目一份 .cache/pnpm、.npm
  applySharedPackageManagerCacheEnv(env, appEnv);

  // Set TMPDIR to isolatedHome/tmp so that sandboxed engines (e.g. claude-code
  // under macOS seatbelt strict mode) create temp files inside a writable path.
  // Without this, os.tmpdir() resolves to /private/tmp which is NOT in the
  // seatbelt writablePaths, causing EPERM on mkdir for Bash/Glob tools.
  const isolatedTmp = path.join(isolatedHome, "tmp");
  fs.mkdirSync(isolatedTmp, { recursive: true });
  env.TMPDIR = isolatedTmp;
  env.TEMP = isolatedTmp;
  env.TMP = isolatedTmp;

  const isNuwaxcodeEngine = config.engineType === "nuwaxcode";

  // nuwaxcode：共享 @opencode-ai/plugin，避免每个 project home 复制 ~60MB node_modules
  // Windows=junction / Unix=symlink；失败不阻断启动
  if (isNuwaxcodeEngine) {
    try {
      const pluginLink = await prepareOpencodePluginShareForHome(isolatedHome);
      if (pluginLink.ok) {
        log.info("[AcpClient] Opencode plugin share ready", {
          version: pluginLink.version,
          linkType: pluginLink.linkType,
          skipped: pluginLink.skipped,
          linkPath: pluginLink.linkPath,
        });
      } else if (!pluginLink.skipped) {
        log.warn("[AcpClient] Opencode plugin share unavailable", {
          reason: pluginLink.reason,
        });
      }
    } catch (err) {
      log.warn("[AcpClient] Opencode plugin share prepare error:", err);
    }
  }

  // Set model/api vars from ACP config only (never from user's global env)
  if (config.apiKey) {
    env.ANTHROPIC_API_KEY = config.apiKey;
    env.ANTHROPIC_AUTH_TOKEN = config.apiKey;
  }
  if (config.baseUrl) env.ANTHROPIC_BASE_URL = config.baseUrl;
  // config.model 必须由上层设置（ensureEngineForRequest 从 model_provider 或 agent_config env 提取）
  if (config.model) {
    env.ANTHROPIC_MODEL = config.model;
  } else {
    log.warn(
      "[AcpClient] ⚠️ config.model not set, engine will use built-in default model (not recommended)",
    );
  }
  // Per-source route capture BEFORE any merging (2026-11-09 review P1):
  // merging config.env into env first could weld the backend's OPENAI_BASE_URL
  // to the process env's OPENAI_API_KEY, presenting two gateways as one route.
  const processEnvRoute = {
    baseUrl: appEnv.OPENAI_BASE_URL,
    apiKey: appEnv.OPENAI_API_KEY,
  };
  const backendEnvRoute = {
    baseUrl: config.env?.OPENAI_BASE_URL,
    apiKey: config.env?.OPENAI_API_KEY,
  };

  // Fork (2026-12-03) 诊断：平台 agent_config.env 里到底有没有输出上限。
  // 与下面 Spawning 日志里的最终值对照，可区分"平台没下发" / "客户端转换丢了"。
  const incomingMaxOutputTokens =
    config.env?.NUWAX_MAX_OUTPUT_TOKENS ?? config.env?.CODEX_MAX_OUTPUT_TOKENS;

  if (config.env) Object.assign(env, config.env);

  // nuwaxcode runs on opencode and prefers OPENCODE_MODEL.
  // Keep this assignment before OpenAI compatibility injection so model-based
  // detection can use OPENCODE_MODEL when present.
  if (isNuwaxcodeEngine) {
    if (config.model && !env.OPENCODE_MODEL) {
      env.OPENCODE_MODEL = config.model;
    }
  }

  // harness adapter 使用 CODEX_* 配置模型、端点与认证。
  const codexResolvedModel = resolveOpenAICompatModel({
    model: config.model,
    envModel:
      env.OPENCODE_MODEL ||
      env.ANTHROPIC_MODEL ||
      env.NUWAX_MODEL ||
      env.CODEX_MODEL,
  });
  applyOpenAICompatibleEnv(config, env);

  if (isHarnessEngineId(config.engineType)) {
    // 先把 NUWAX_/CODEX_ 两种拼写收敛成一份（NUWAX_ 优先，来自后端 agent_config.env
    // 或进程环境），再按明确优先级写回唯一拼写：适配器遇到"两种拼写、两个取值"
    // 会直接启动失败（2026-11-09 review P1）。
    const backend = {
      model: takeAliasedEnv(env, "MODEL"),
      baseUrl: takeAliasedEnv(env, "BASE_URL"),
      apiKey: takeAliasedEnv(env, "API_KEY"),
      providerId: takeAliasedEnv(env, "PROVIDER_ID"),
      wireApi: takeAliasedEnv(env, "WIRE_API"),
      apiProtocol: takeAliasedEnv(env, "API_PROTOCOL"),
      disableThinking: takeAliasedEnv(env, "DISABLE_THINKING"),
      // 解析顺序:宿主显式 > 平台按模型下发(OPENCODE_MAX_TOKENS) > 平台实验性上限
      // (OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX——deepseek 系下发 384000)。
      // 引擎侧会把超窗的输出预算钳到窗口一半,这里只需如实透传。
      maxOutputTokens:
        takeAliasedEnv(env, "MAX_OUTPUT_TOKENS") ||
        env["MAX_OUTPUT_TOKENS"] ||
        env["OPENCODE_MAX_TOKENS"] ||
        env["OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX"],
      reasoningEffort: takeAliasedEnv(env, "MODEL_REASONING_EFFORT"),
      // 解析顺序:宿主显式指定的 MODEL_CONTEXT_WINDOW 优先;其次平台按模型
      // 下发的 OPENCODE_MAX_CONTEXT_TOKENS(如 deepseek-flash 1M——2026-11-16
      // 之前被漏读,导致引擎用 200000 兜底再打 95 折 = 190k,恢复会话就在
      // 152k 过早触发压缩);都没有才落客户端默认。
      // 平台下发的是中性裸名(与 OPENCODE_* 同模式),不在别名收敛范围内,单独读取
      contextWindow:
        takeAliasedEnv(env, "MODEL_CONTEXT_WINDOW") ||
        env["MODEL_CONTEXT_WINDOW"] ||
        env["OPENCODE_MAX_CONTEXT_TOKENS"],
    };

    const route = resolveCodexRoute({
      configBaseUrl: config.baseUrl,
      configApiKey: config.apiKey,
      envBaseUrl: processEnvRoute.baseUrl,
      envApiKey: processEnvRoute.apiKey,
      backendEnvBaseUrl: backendEnvRoute.baseUrl,
      backendEnvApiKey: backendEnvRoute.apiKey,
      backendBaseUrl: backend.baseUrl,
      backendApiKey: backend.apiKey,
    });
    if (route.apiKey) {
      env.NUWAX_API_KEY = route.apiKey;
    } else {
      // Keyless route: drop every spelling the adapter would borrow from so a
      // credential from another source can never reach this endpoint.
      delete env.NUWAX_API_KEY;
      delete env.CODEX_API_KEY;
      delete env.OPENAI_API_KEY;
    }
    if (config.apiKey && route.apiKey === config.apiKey) {
      env.OPENAI_API_KEY = config.apiKey;
    }
    const model = codexResolvedModel?.providerModel || backend.model;
    if (model) {
      env.NUWAX_MODEL = model;
    }
    // 引擎开关透传:ACP 子进程环境来自 getAppEnv() 白名单,不继承 process.env,
    // 所以宿主(或 `make harness-local`)设置的 NUWAX_* 开关必须在这里显式写进 env,
    // 否则引擎永远看不到。当前只透传待办清单开关;非法值由引擎 fail-fast 报错,
    // 这里不做二次校验,避免客户端与引擎对"什么算合法"有两套说法。
    const updatePlanRaw = process.env.NUWAX_UPDATE_PLAN?.trim();
    if (updatePlanRaw) {
      env.NUWAX_UPDATE_PLAN = updatePlanRaw;
      log.info("[AcpClient] NUWAX_UPDATE_PLAN passthrough from host env", {
        value: updatePlanRaw,
      });
    }
    if (route.baseUrl) {
      // 本地调试开关:NUWAX_MODEL_CAPTURE=<端口> 时把出站 base URL 指向本地抓包
      // 代理(scripts/client/model-capture-proxy.mjs),由它还原上游并把请求/响应
      // 落到 logs/model-capture.log。前缀是 base64url(原始 base URL),代理据此
      // 还原上游,客户端与代理之间无需额外约定;不设置时行为完全不变。
      const captureRaw = process.env.NUWAX_MODEL_CAPTURE?.trim();
      const captureOff =
        !captureRaw || ["0", "no", "off", "false"].includes(captureRaw.toLowerCase());
      const capturePort = captureOff ? undefined : captureRaw;
      if (capturePort) {
        const encoded = Buffer.from(route.baseUrl, 'utf8').toString('base64url');
        env.NUWAX_BASE_URL = `http://127.0.0.1:${capturePort}/${encoded}`;
        log.info(
          `[AcpClient] codex: model capture enabled → 127.0.0.1:${capturePort} (upstream ${route.baseUrl})`,
        );
      } else {
        env.NUWAX_BASE_URL = route.baseUrl;
      }
    }
    // 后端显式下发过 provider id 就尊重它；否则沿用历史默认值。
    env.NUWAX_PROVIDER_ID = backend.providerId || "zhipu-glm-5";
    // 后端 agent_config.env 用 claude-code 的拼写下发「关闭思考」
    // （CLAUDE_CODE_DISABLE_THINKING），而适配器只认 NUWAX_/CODEX_ 前缀
    // （isThinkingDisabled 读 CODEX_DISABLE_THINKING/NUWAX_DISABLE_THINKING）。
    // 不映射的话这个意图直接丢失，适配器按自己的默认力度请求——模型平台
    // 会拒绝不匹配的组合（如「该模型始终思考，不支持关闭思考」）。
    // 后端未要求关闭时不下发，适配器便不 pin none，走模型默认力度。
    const disableThinking =
      backend.disableThinking ?? env.CLAUDE_CODE_DISABLE_THINKING;
    if (disableThinking) {
      env.NUWAX_DISABLE_THINKING = disableThinking;
    }
    if (backend.reasoningEffort) {
      env.NUWAX_MODEL_REASONING_EFFORT = backend.reasoningEffort;
    }
    // OpenAI 族：harness 默认走 Responses，国内平台多只支持 Chat，
    // NUWAX_WIRE_API=chat 强制 Chat→Responses 翻译。
    // Anthropic 族（model_provider.api_protocol=anthropic）：协议族由
    // NUWAX_API_PROTOCOL 选择，且不得携带 WIRE_API（适配器启动即拒绝）。
    const apiProtocol = (config.apiProtocol || "").trim().toLowerCase();
    if (apiProtocol === "anthropic") {
      env.NUWAX_API_PROTOCOL = "anthropic";
      // Fork (2026-11-10)：不再按模型名播种 effort。适配器的 medium 兜底已
      // 结构性移除——无显式档位时身份串走 `[default]` 哨兵、引擎在 wire 上省略
      // 该字段，厂商按自己的默认执行（GLM-5.3 官方默认 max）。按模型名猜档位
      // 是第二策略源，已删除；确需低成本默认时由后端统一下发
      // NUWAX_MODEL_REASONING_EFFORT（单一策略源）。
    } else if (apiProtocol === "responses" && !backend.wireApi && !backend.apiProtocol) {
      // 后端 model_provider.api_protocol=responses：端点本就是 OpenAI
      // Responses 协议（如智谱官方 open.bigmodel.cn/api/v1）。
      // 适配器 1.2.47 起 OpenAI 家族默认是 chat，这里必须显式下发 responses，
      // 不能再靠"省略变量"依赖适配器旧默认，否则会静默走 chat。
      // agent_config.env 显式下发 NUWAX_WIRE_API / NUWAX_API_PROTOCOL 时仍以其为准。
      env.NUWAX_WIRE_API = "responses";
      log.info(
        `[AcpClient] codex: provider api_protocol=responses; NUWAX_WIRE_API=responses`,
      );
    } else {
      env.NUWAX_WIRE_API = backend.wireApi || "chat";
      if (backend.apiProtocol) {
        env.NUWAX_API_PROTOCOL = backend.apiProtocol;
      }
      // Fork (2026-11-10)：同 anthropic 分支——medium 兜底已在适配器侧结构性
      // 移除，此处不再按模型名播种 low。
    }
    // 后端可以通过 agent_config.env 下发 NUWAX_MODEL_CONTEXT_WINDOW（或旧拼写
    // CODEX_MODEL_CONTEXT_WINDOW），这里的默认值不得覆盖它：2026-11-09 事故里
    // 200000 把后端按模型下发的窗口盖掉，压缩阈值随之算错。
    env.NUWAX_MODEL_CONTEXT_WINDOW =
      backend.contextWindow || DEFAULT_NUWAX_MODEL_CONTEXT_WINDOW;
    // 输出上限:平台按模型下发(OPENCODE_MAX_TOKENS)或宿主显式指定,透传给引擎
    if (backend.maxOutputTokens) {
      env.NUWAX_MAX_OUTPUT_TOKENS = backend.maxOutputTokens;
    }
    // 日志统一落在客户端的 logs 目录下，两个子目录各管一端：
    //   nuwax-harness-acp-ts/ 适配器自己的日志（app-server.<日期>.log 等）
    //   nuwax-harness/        引擎日志（适配器经 -c log_dir= 传给引擎的落点）
    // 后半段依赖适配器 ≥ 1.2.59 消费 NUWAX_HARNESS_LOG_DIR；更早的版本会静默忽略它，
    // 引擎日志仍写进每个项目隔离的 CODEX_HOME（启动时会在下方提示一次）。
    const engineLogsRoot = path.join(
      app.getPath("home"),
      APP_DATA_DIR_NAME,
      LOGS_DIR_NAME,
    );
    env.CODEX_LOG_DIR = path.join(engineLogsRoot, "nuwax-harness-acp-ts");
    // 引擎日志落点：宿主机显式设置时以其为准（与 NUWAX_UPDATE_PLAN 的透传口径一致），
    // 否则跟随客户端 logs 目录。适配器只接受绝对路径——相对路径会让它（≥ 1.2.59）在
    // 启动 App Server 时抛错、整个 agent 起不来，所以这里先拦下并回退默认值。
    const harnessLogDir = resolveHarnessLogDir(
      process.env.NUWAX_HARNESS_LOG_DIR,
      path.join(engineLogsRoot, "nuwax-harness"),
    );
    if (harnessLogDir.ignoredHostValue !== undefined) {
      logOnce("warn", "[AcpClient] ignoring a relative NUWAX_HARNESS_LOG_DIR", {
        value: harnessLogDir.ignoredHostValue,
        using: harnessLogDir.dir,
      });
    } else if (harnessLogDir.usedHostValue) {
      logOnce("info", "[AcpClient] NUWAX_HARNESS_LOG_DIR passthrough from host env", {
        dir: harnessLogDir.dir,
      });
    }
    // 目录先建出来：引擎会按需创建，但权限问题只会在写入时以"日志不见了"的形式出现；
    // 这里失败就点名目录告警，把"落点不可写"提前暴露。
    try {
      fs.mkdirSync(harnessLogDir.dir, { recursive: true });
    } catch (error) {
      logOnce("warn", "[AcpClient] cannot create the engine log directory", {
        dir: harnessLogDir.dir,
        error,
      });
    }
    env.NUWAX_HARNESS_LOG_DIR = harnessLogDir.dir;
    // 适配器版本不够时该变量会被忽略：提示一次，避免"配了但没生效"没人发现。
    const adapterVersion = readAdapterPackageVersion();
    if (!adapterSupportsHarnessLogDir(adapterVersion)) {
      logOnce(
        "warn",
        "[AcpClient] bundled nuwax-harness-acp-ts ignores NUWAX_HARNESS_LOG_DIR; engine logs stay in CODEX_HOME",
        {
          adapterVersion: adapterVersion ?? "unknown",
          requiredVersion: HARNESS_LOG_DIR_MIN_ADAPTER_VERSION,
        },
      );
    }
    env.RUST_LOG = "debug";
    // 适配器（nuwax-harness-acp-ts）只认 NUWAX_PATH/CODEX_PATH 定位引擎二进制，
    // 其 homedir() 缓存兜底在下方隔离 HOME 下必然落空，必须显式指向 bundled
    // vendor 或 npm 兜底安装填充的真实 HOME 缓存（见 binaryLocator）。
    const harnessEnginePath = resolveBundledHarnessEnginePath();
    if (harnessEnginePath) {
      env.NUWAX_PATH = harnessEnginePath;
    } else {
      log.warn(
        "[AcpClient] codex: nuwax-harness engine binary not found; adapter app-server spawn will fail",
      );
    }
    // 适配器自身日志目录（文档保证不含 Key 与原始协议内容）
    env.APP_SERVER_LOGS = env.CODEX_LOG_DIR;

    // Windows 上 codex-rs 经 Known Folder API 解析真实 ~/.codex（不吃 HOME/USERPROFILE
    // 重定向），用户本机 .codex 状态（损坏 sqlite 库/并发 WAL 锁）会直接杀掉引擎。
    // CODEX_HOME 整体隔离 + CODEX_SQLITE_HOME 明确 sqlite 库落点，均指
    // isolatedHome/.codex：mac 与现状等价（HOME 重定向已生效），win 补齐隔离语义。
    // codex 不会自建这两个目录（CODEX_HOME 校验存在性、sqlite 建库不建父目录），
    // 必须先 mkdir；backend 显式下发同名 env 时不覆盖。
    // 目录名与旧 `.codex` 的迁移统一由 isolatedHomePaths 负责：迁移失败时它会
    // 回退旧目录，避免新建空目录导致历史会话“消失”。
    const codexHome = resolveEngineHome(isolatedHome);
    if (!env.CODEX_HOME) env.CODEX_HOME = codexHome;
    if (!env.CODEX_SQLITE_HOME) env.CODEX_SQLITE_HOME = codexHome;
  }

  if (isNuwaxcodeEngine) {
    // Compatibility aliases used by opencode paths (nuwaxcode only).
    if (env.OPENAI_API_KEY && !env.OPENCODE_OPENAI_API_KEY) {
      env.OPENCODE_OPENAI_API_KEY = env.OPENAI_API_KEY;
    }
    if (env.OPENAI_BASE_URL && !env.OPENCODE_OPENAI_API_BASE) {
      env.OPENCODE_OPENAI_API_BASE = env.OPENAI_BASE_URL;
    }
  }

  // Ensure nuwaxcode writes detailed logs to persistent app logs directory.
  // Without this, logs default to isolated XDG paths under /tmp and are removed on destroy.
  //
  // 注意：nuwaxcode 1.17.11 并不读取 OPENCODE_LOG_DIR（也不认 --log-dir），它的日志固定
  // 写在 isolated home 的 .local/share/opencode/log/opencode.log。这里的 env 只对读它的
  // 引擎版本有效；读引擎日志请用 opencodeSessionDiagnostics.readEngineLogTail /
  // engineLogCollector.collectEngineLogFiles，不要去 <appData>/logs/nuwaxcode 找。
  if (config.engineType === "nuwaxcode" && !env.OPENCODE_LOG_DIR) {
    const persistentLogDir = getNuwaxcodePersistentLogDir();
    fs.mkdirSync(persistentLogDir, { recursive: true });
    env.OPENCODE_LOG_DIR = persistentLogDir;
  }

  // Set CLAUDE_CODE_ACP_PATH for claude-code-acp-ts (matching Tauri's rcoder pattern)
  if (binPath.includes("claude-code-acp-ts")) {
    env.CLAUDE_CODE_ACP_PATH = binPath;
  }

  const envMs = setupTimer.end("acp.conn.env", {
    engine: config.engineType ?? "unknown",
  });

  // 打印最终生效的模型配置（关键调试信息）
  log.info("[AcpClient] 🚀 Spawning ACP binary", {
    binPath,
    binArgs: effectiveBinArgs,
    cwd: config.workspaceDir,
    isolatedHome,
    ANTHROPIC_MODEL: env.ANTHROPIC_MODEL || "(not set)",
    ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL || "(not set)",
    ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY
      ? env.ANTHROPIC_API_KEY.slice(
          0,
          Math.min(8, Math.floor(env.ANTHROPIC_API_KEY.length / 2)),
        ) + "..."
      : "(not set)",
    OPENCODE_MODEL: env.OPENCODE_MODEL || "(not set)",
    OPENCODE_LOG_DIR: env.OPENCODE_LOG_DIR || "(not set)",
    OPENAI_BASE_URL: env.OPENAI_BASE_URL || "(not set)",
    OPENAI_API_KEY: env.OPENAI_API_KEY
      ? env.OPENAI_API_KEY.slice(
          0,
          Math.min(8, Math.floor(env.OPENAI_API_KEY.length / 2)),
        ) + "..."
      : "(not set)",
    OPENCODE_OPENAI_API_BASE: env.OPENCODE_OPENAI_API_BASE || "(not set)",
    OPENCODE_OPENAI_API_KEY: env.OPENCODE_OPENAI_API_KEY
      ? env.OPENCODE_OPENAI_API_KEY.slice(
          0,
          Math.min(8, Math.floor(env.OPENCODE_OPENAI_API_KEY.length / 2)),
        ) + "..."
      : "(not set)",
    NUWAX_MODEL: env.NUWAX_MODEL || "(not set)",
    NUWAX_BASE_URL: env.NUWAX_BASE_URL || "(not set)",
    NUWAX_PROVIDER_ID: env.NUWAX_PROVIDER_ID || "(not set)",
    NUWAX_WIRE_API: env.NUWAX_WIRE_API || "(not set)",
    NUWAX_MODEL_CONTEXT_WINDOW: env.NUWAX_MODEL_CONTEXT_WINDOW || "(not set)",
    // Fork (2026-12-03) 诊断：输出上限的两段证据——
    // NVMAX_INCOMING 是平台 agent_config.env 的原值，
    // NUWAX_MAX_OUTPUT_TOKENS 是最终交给适配器的值。
    // 前者有值而后者 "(not set)" 就说明客户端转换丢了它。
    NUWAX_MAX_OUTPUT_TOKENS: env.NUWAX_MAX_OUTPUT_TOKENS || "(not set)",
    NVMAX_INCOMING: incomingMaxOutputTokens || "(not set)",
    CODEX_LOG_DIR: env.CODEX_LOG_DIR || "(not set)",
    CODEX_HOME: env.CODEX_HOME || "(not set)",
    CODEX_SQLITE_HOME: env.CODEX_SQLITE_HOME || "(not set)",
    RUST_LOG: env.RUST_LOG || "(not set)",
    NUWAX_API_KEY: env.NUWAX_API_KEY
      ? env.NUWAX_API_KEY.slice(
          0,
          Math.min(8, Math.floor(env.NUWAX_API_KEY.length / 2)),
        ) + "..."
      : "(not set)",
  });

  // 1. Spawn ACP binary
  // On Unix, use detached: true so the child gets its own process group,
  // enabling process.kill(-pid) to kill the entire tree on cleanup.
  const spawnTimer = perfEmitter.start();
  const useDetached = !isWindows;
  const proc = await spawnAcpProcess({
    binPath,
    args: effectiveBinArgs,
    isNative: config.isNative === true,
    cwd: config.workspaceDir,
    env,
    detached: useDetached,
    // 进程起不来时按预算失败，避免 init（以及其后的 chat）永久挂起
    spawnTimeoutMs: getAcpSetupBudgets().spawnHardMs,
  });
  // Unref so the parent process can exit without waiting for the child
  // (we manage cleanup explicitly via killProcessTree)
  if (useDetached) {
    proc.unref();
  }

  const spawnMs = spawnTimer.end("acp.conn.spawn", {
    engine: config.engineType ?? "unknown",
    native: !!config.isNative,
  });

  // Register process in the process registry for orphan detection
  if (proc.pid) {
    processRegistry.register(proc.pid, {
      engineId: runId,
      engineType: config.engineType ?? "claude-code",
      purpose: config.purpose ?? "engine",
    });
  }
  ensureTelemetry(proc);

  // Log stderr — 详细输出所有内容
  proc.stderr?.on("data", (data: Buffer) => {
    const text = data.toString().trim();
    if (!text) return;
    const lower = text.toLowerCase();
    if (
      lower.includes("error") ||
      lower.includes("failed") ||
      lower.includes("enoent") ||
      lower.includes("spawn") ||
      lower.includes("mcp server") ||
      lower.includes("certificate") ||
      lower.includes("models.dev") ||
      lower.includes("providers") ||
      lower.includes("rate limit") ||
      lower.includes("使用上限")
    ) {
      log.error("[AcpClient stderr] 🔴", text);
    } else {
      log.warn("[AcpClient stderr]", text);
    }
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      updateMcpTransportTelemetry(proc, trimmed);
    }
    if (firstTokenTrace.isDeepMode()) {
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const preview =
          trimmed.length > 1000 ? trimmed.substring(0, 1000) + "..." : trimmed;
        firstTokenTrace.trace(
          "acp.stderr.line",
          {
            engine: config.engineType,
            sessionId: extractSessionIdFromLine(trimmed),
          },
          { pid: proc.pid, line: preview },
        );
      }
    }
  });

  proc.on("error", (error) => {
    log.error("[AcpClient] Process error:", error);
  });

  proc.on("exit", (code, signal) => {
    log.info("[AcpClient] Process exited", { code, signal });
  });

  proc.stdin?.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EPIPE") return;
    log.error("[AcpClient] ACP stdin closed while writing", {
      engine: config.engineType,
      pid: proc.pid,
      exitCode: proc.exitCode,
      signal: proc.signalCode,
    });
  });

  /**
   * 使用 Transform 流对 stdout 做“仅打日志并透传”，避免与 SDK 争抢同一 Readable。
   * 若直接对 proc.stdout 同时 on('data') 和 Readable.toWeb(proc.stdout)，
   * Node 会形成两个消费者竞争，session/update 通知可能被 data 监听器消费，
   * SDK 收不到，导致没有 agent_message_chunk / agent_thought_chunk，前端无消息返回。
   * 0.8.1 能正常返回正是因为只有 SDK 一个消费者；新版曾加的 stdout 调试监听器导致回退。
   */
  const stdoutLogTransform = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const text = chunk.toString();
      for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        // 先脱敏再截断：截断会把密钥切成两半，留下无法识别的前半段
        const preview = truncateForLog(redactStringForLog(trimmed));
        // 流式分片通知量大（一轮思考/输出就是上千行），内容降为 debug；
        // 请求、响应、错误仍是 info
        (isStreamingSessionUpdate(trimmed) ? log.debug : log.info)(
          "[AcpClient stdout] 📥",
          preview,
        );
        if (firstTokenTrace.isDeepMode()) {
          firstTokenTrace.trace(
            "acp.stdout.line",
            {
              engine: config.engineType,
              sessionId: extractSessionIdFromLine(trimmed),
            },
            { pid: proc.pid, line: preview },
          );
        }
      }
      this.push(chunk);
      callback();
    },
  });
  proc.stdout!.pipe(stdoutLogTransform);

  // Debug: log raw stdin NDJSON lines sent to ACP process (stdin 只写不读，无多消费者问题)
  const originalStdinWrite = proc.stdin!.write.bind(proc.stdin!);
  proc.stdin!.write = function (chunk: any, ...args: any[]) {
    const text =
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      // stdin 里有完整 prompt 和 MCP 配置（含凭据），落盘前必须脱敏
      const preview = truncateForLog(redactStringForLog(trimmed));
      log.info("[AcpClient stdin] 📤", preview);
      if (firstTokenTrace.isDeepMode()) {
        firstTokenTrace.trace(
          "acp.stdin.line",
          {
            engine: config.engineType,
            sessionId: extractSessionIdFromLine(trimmed),
          },
          { pid: proc.pid, line: preview },
        );
      }
    }
    return originalStdinWrite(chunk, ...args);
  } as any;

  // 2. Convert Node streams → Web streams（仅从 stdoutLogTransform 读，保证唯一消费者）
  // Wrap post-spawn setup in try/catch: if anything fails after spawn,
  // we must kill the process and unregister it to prevent orphans.
  const bridgeTimer = perfEmitter.start();
  let readable: ReadableStream<Uint8Array>;
  let writable: WritableStream;
  let acp: any;
  let stream: any;
  let connection: AcpClientSideConnection;

  try {
    const ioBridgeTimer = perfEmitter.start();
    readable = Readable.toWeb(stdoutLogTransform) as ReadableStream<Uint8Array>;
    writable = Writable.toWeb(proc.stdin!) as WritableStream;
    ioBridgeTimer.end("acp.conn.ioBridge", {
      engine: config.engineType ?? "unknown",
    });

    // 3. Load ACP SDK and create NDJSON stream
    const sdkTimer = perfEmitter.start();
    acp = await loadAcpSdk();
    sdkTimer.end("acp.conn.sdkLoad", {
      engine: config.engineType ?? "unknown",
    });

    const streamTimer = perfEmitter.start();
    stream = acp.ndJsonStream(writable, readable);
    streamTimer.end("acp.conn.ndjson", {
      engine: config.engineType ?? "unknown",
    });

    // 4. Create ClientSideConnection with client handler
    const connTimer = perfEmitter.start();
    connection = new acp.ClientSideConnection(
      (_agent: unknown) => clientHandler,
      stream,
    ) as AcpClientSideConnection;
    connTimer.end("acp.conn.connection", {
      engine: config.engineType ?? "unknown",
    });
  } catch (e) {
    // Post-spawn setup failed — kill the spawned process to prevent orphan
    log.error("[AcpClient] Post-spawn setup failed, killing process:", e);
    if (proc.pid) {
      processRegistry.unregister(proc.pid);
      await killProcessTreeGraceful(proc.pid, 3000).catch(() => {});
    } else {
      proc.kill();
    }
    throw e;
  }

  const bridgeMs = bridgeTimer.end("acp.conn.bridgeTotal", {
    engine: config.engineType ?? "unknown",
  });

  perfEmitter.duration("acp.conn.create.total", envMs + spawnMs + bridgeMs, {
    engine: config.engineType ?? "unknown",
  });

  // 🔧 FIX: Create cleanup function to properly dispose of event listeners
  // This prevents handle leaks by removing all event listeners before process termination
  const cleanup = () => {
    try {
      // Remove stdout listener (prevents handle leak)
      proc.stdout?.removeAllListeners();
      // Remove stderr listener (prevents handle leak)
      proc.stderr?.removeAllListeners();
      // Remove stdin listener (also restores the wrapped write function)
      proc.stdin?.removeAllListeners();
      // Remove process-level listeners (error, exit)
      proc.removeAllListeners();
      mcpTransportTelemetry.delete(proc);
      log.info(
        "[AcpClient] 🧹 Cleaned up event listeners to prevent handle leaks",
      );
    } catch (e) {
      log.warn("[AcpClient] Cleanup error:", e);
    }
  };

  return {
    connection,
    process: proc,
    isolatedHome,
    cleanup,
  };
}
