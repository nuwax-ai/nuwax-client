/**
 * 镜像源配置：读取（mirrors.json / 环境变量 / SQLite）、校验与按优先级合并。
 *
 * 优先级逐字段从高到低：服务端下发（二期入口，本模块只留口子）> mirrors.json >
 * NUWAX_* 环境变量 > SQLite settings 表 mirror_config > 内置预设。
 * 对外字段名是 pypiIndexUrl；运行时状态沿用 appEnv 的 uvIndexUrl（旧名兼容见 SQLite 层）。
 * 不合法的值不挡住下一层：忽略、记一条问题行，问题行和日志的地址一律脱敏。
 */

import * as fs from "fs";
import * as path from "path";
import log from "electron-log";
import type {
  MirrorField,
  MirrorSource,
  MirrorSummary,
} from "@shared/types/electron";
import { getAppDataDir } from "./appPaths";
import {
  MIRROR_PRESETS,
  ensureTrailingSlash,
  resetMirrorConfig,
  setMirrorConfig,
} from "./appEnv";
import { redactUrlCredentials } from "../utils/logRedact";

export interface MirrorSettings {
  npmRegistry?: string;
  pypiIndexUrl?: string;
  pythonInstallMirror?: string;
  caCertFile?: string;
  nativeTls?: boolean;
  insecureHosts?: string[];
}

export interface ResolvedMirror {
  settings: MirrorSettings & { npmRegistry: string; pypiIndexUrl: string }; // 两项总有值
  sources: Partial<Record<MirrorField, MirrorSource>>; // 没有这一项，就是用内置预设
  problems: string[];
}

export const MIRROR_FILE_NAME = "mirrors.json";

/** 环境变量层六个变量与字段一一对应；Record<MirrorField, string> 保证不缺不错。 */
export const MIRROR_ENV_VARS: Record<MirrorField, string> = {
  npmRegistry: "NUWAX_NPM_REGISTRY",
  pypiIndexUrl: "NUWAX_PYPI_INDEX_URL",
  pythonInstallMirror: "NUWAX_PYTHON_INSTALL_MIRROR",
  caCertFile: "NUWAX_CA_CERT_FILE",
  nativeTls: "NUWAX_NATIVE_TLS",
  insecureHosts: "NUWAX_INSECURE_HOSTS",
};

/** 全部配置字段（固定顺序，也用于逐层逐字段合并）。 */
const MIRROR_FIELDS: readonly MirrorField[] = [
  "npmRegistry",
  "pypiIndexUrl",
  "pythonInstallMirror",
  "caCertFile",
  "nativeTls",
  "insecureHosts",
];

/**
 * 主机名（可带端口）或 IPv6 字面量；端口形态为 1-5 位数字，数值上限（≤65535）
 * 由 isValidInsecureHost 另行核对：随包 uv 在参数解析阶段就拒掉越界端口
 * （invalid value … for '--allow-insecure-host': invalid port for --trusted-host），
 * insecureHosts 里一个笔误会让所有 uv 命令起不来、阻断 Python 包管理。
 */
const HOST_PATTERN =
  /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

/**
 * insecureHosts 单项的完整校验：HOST_PATTERN 定形态之外，端口的数值不能超过
 * 65535（来由见 HOST_PATTERN 的说明）；端口 0 随包 uv 接受，合法。
 */
function isValidInsecureHost(host: string): boolean {
  if (!HOST_PATTERN.test(host)) return false;
  const port = /:(\d{1,5})$/.exec(host)?.[1];
  return port === undefined || Number(port) <= 65535;
}

/** 环境变量布尔值（不分大小写）。空串在进到这里之前已按「未设置」跳过。 */
const ENV_TRUE = new Set(["1", "true", "yes", "on"]);
const ENV_FALSE = new Set(["0", "false", "no", "off", ""]);

function parseEnvBool(raw: string): boolean | undefined {
  const value = raw.trim().toLowerCase();
  if (ENV_TRUE.has(value)) return true;
  if (ENV_FALSE.has(value)) return false;
  return undefined;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * 问题行的值部分：先脱敏再拼。数组逐项处理——字符串项过地址脱敏（redactMirrorUrl
 * 的别名就是 redactUrlCredentials），嵌套数组递归，逗号拼接（null/undefined 项按
 * Array.prototype.join 的规则当空串），与 String(数组) 的结果同形：否则整个数组
 * 拼成一个串后，锚在行首的脱敏只覆盖第一项，第二项起的凭据会原样进日志和设置页。
 * 其余非字符串值按 String()（普通对象得到 [object Object]，带不出内容）；单个值
 * 与非数组值的问题行逐字节不变。
 */
function redactProblemValue(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map((item) => redactProblemValue(item ?? "")).join(",");
  }
  return typeof value === "string" ? redactUrlCredentials(value) : String(value);
}

/** 一条问题行：`field: ignored (<脱敏后的原值>)`；值部分统一从这里出。 */
function problemLine(field: string, value: unknown): string {
  return `${field}: ignored (${redactProblemValue(value)})`;
}

/**
 * 去掉 URL 解析器会忽略的空白：首尾的 C0 控制字符与空格、串内任何位置的
 * \t \n \r。只去这一类空白，不做完整 URL 规范化（大小写、端口、编码保持
 * 用户写的原样）：普通地址必须逐字节不变，只消除「校验的」与「存下的」
 * 不是同一个字符串的那种差异——带空白的地址能过 new URL 校验，却让
 * 锚定在行首的脱敏正则匹配不上（redactUrlCredentials 同侧兜底）。
 */
function stripUrlWhitespace(raw: string): string {
  return raw
    .replace(/[\t\n\r]/g, "")
    // C0 控制字符加空格（URL 解析器会忽略的首尾空白）
    .replace(/^[\u0000- ]+/, "")
    .replace(/[\u0000- ]+$/, "");
}

/**
 * 默认的文件检查：必须是已存在的普通文件（目录不算——目录路径读不出
 * PEM 证书内容）。保留可注入的检查钩子供测试替身。
 */
const defaultIsExistingFile = (file: string): boolean => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

// ==================== 校验 ====================

/**
 * 校验一层配置输入（JSON 形态：文件、服务端、SQLite，以及环境变量层包好的单字段输入）。
 * 不认识的键忽略；不合法的字段丢掉并记一条问题，问题行由调用方补 `from ${来源}`。
 */
export function validateMirrorSettings(
  input: unknown,
  /** 可注入的文件检查：必须是已存在的普通文件（目录不算）。 */
  isExistingFile: (file: string) => boolean = defaultIsExistingFile,
): { values: Partial<MirrorSettings>; problems: string[] } {
  if (!isPlainObject(input)) {
    return { values: {}, problems: ["not an object"] };
  }
  const values: Partial<MirrorSettings> = {};
  const problems: string[] = [];

  for (const field of ["npmRegistry", "pypiIndexUrl", "pythonInstallMirror"] as const) {
    const raw = input[field];
    if (raw === undefined) continue;
    if (typeof raw !== "string") {
      problems.push(problemLine(field, raw));
      continue;
    }
    // URL 解析器会先忽略这类空白再解析：先按同一规则去掉，校验和存储用同
    // 一个字符串。只去空白，不做完整 URL 规范化（见 stripUrlWhitespace）。
    const stripped = stripUrlWhitespace(raw);
    // new URL() 能解析、协议是 http/https；解析得了但协议不是 http/https 的
    // （如 host:8081/x、ftp://x/）在这里被拦下
    if (!isValidHttpUrl(stripped)) {
      problems.push(problemLine(field, raw));
      continue;
    }
    // npm 仓库地址一律补末尾斜杠；另两项原样保留（uv 拼路径不差这一杠）
    values[field] =
      field === "npmRegistry" ? ensureTrailingSlash(stripped) : stripped;
  }

  const caCertFile = input.caCertFile;
  if (caCertFile !== undefined) {
    if (
      typeof caCertFile !== "string" ||
      !path.isAbsolute(caCertFile) ||
      !isExistingFile(caCertFile)
    ) {
      problems.push(problemLine("caCertFile", caCertFile));
    } else {
      values.caCertFile = caCertFile;
    }
  }

  const nativeTls = input.nativeTls;
  if (nativeTls !== undefined) {
    // JSON 形态必须是布尔值；字符串（环境变量的文本）在环境变量层先转好，认不出的原样传进来记问题
    if (typeof nativeTls !== "boolean") {
      problems.push(problemLine("nativeTls", nativeTls));
    } else {
      // 显式 false 也是有效值（保留，高优先层的显式关闭要盖过低层的 true）
      values.nativeTls = nativeTls;
    }
  }

  const insecureHosts = input.insecureHosts;
  if (insecureHosts !== undefined) {
    if (
      !Array.isArray(insecureHosts) ||
      insecureHosts.some((host) => typeof host !== "string")
    ) {
      problems.push(problemLine("insecureHosts", insecureHosts));
    } else {
      const seen = new Set<string>();
      const hosts: string[] = [];
      for (const host of insecureHosts) {
        if (!isValidInsecureHost(host)) {
          problems.push(problemLine("insecureHosts", host));
          continue;
        }
        if (seen.has(host)) continue;
        seen.add(host);
        hosts.push(host);
      }
      // 空数组不输出这一项
      if (hosts.length > 0) values.insecureHosts = hosts;
    }
  }

  return { values, problems };
}

function isValidHttpUrl(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  return parsed.protocol === "http:" || parsed.protocol === "https:";
}

// ==================== 配置文件 ====================

/** 读 `<数据目录>/mirrors.json`（UTF-8）。不存在时 file 为 undefined；不是合法 JSON 时整个忽略并记问题。 */
export function readMirrorFile(): { file?: unknown; problems: string[] } {
  const filePath = path.join(getAppDataDir(), MIRROR_FILE_NAME);
  let raw: string;
  try {
    // 按字节读：区分 UTF-8 BOM（去 BOM 后照常解析）和 UTF-16 BOM（给明确问题行）
    const bytes = fs.readFileSync(filePath);
    // UTF-16 的 BOM（FF FE / FE FF）按 UTF-8 解不出 JSON：给一条明确的问题行，
    // 提示另存为 UTF-8。PowerShell 5.1 的 `>` 和 Out-File 默认写 UTF-16，
    // 这是目标平台上最可能出现的写法。
    if (
      (bytes[0] === 0xff && bytes[1] === 0xfe) ||
      (bytes[0] === 0xfe && bytes[1] === 0xff)
    ) {
      return {
        problems: [
          `${MIRROR_FILE_NAME}: ignored (UTF-16 encoded; save it as UTF-8) from file`,
        ],
      };
    }
    // UTF-8 的 BOM（EF BB BF，PowerShell 5.1 的 Set-Content -Encoding UTF8 默认
    // 带）：JSON.parse 不认开头的 U+FEFF，去掉后再解析
    raw = bytes.toString("utf-8");
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return { problems: [] };
    return {
      problems: [`${MIRROR_FILE_NAME}: ignored (unreadable: ${code ?? "unknown"}) from file`],
    };
  }
  try {
    return { file: JSON.parse(raw), problems: [] };
  } catch {
    return { problems: [`${MIRROR_FILE_NAME}: ignored (not valid JSON) from file`] };
  }
}

// ==================== 分层与合并 ====================

interface MirrorLayer {
  source: MirrorSource;
  values: Partial<MirrorSettings>;
  problems: string[];
}

/** JSON 形态的层（服务端下发、配置文件）。null/undefined 表示没有这一层。 */
function buildJsonLayer(source: MirrorSource, input: unknown): MirrorLayer {
  if (input === undefined || input === null) {
    return { source, values: {}, problems: [] };
  }
  const { values, problems } = validateMirrorSettings(input);
  return {
    source,
    values,
    problems: problems.map((problem) => `${problem} from ${source}`),
  };
}

/** 环境变量层：六个变量各包成单字段输入，空串当没设。 */
function buildEnvLayer(env: Record<string, string | undefined> | undefined): MirrorLayer {
  if (env === undefined) {
    return { source: "env", values: {}, problems: [] };
  }
  const input: Record<string, unknown> = {};
  for (const field of MIRROR_FIELDS) {
    const raw = env[MIRROR_ENV_VARS[field]];
    if (raw === undefined || raw === "") continue; // 空串当没设
    if (field === "nativeTls") {
      // 认得出的转布尔值；认不出的原样传给校验，记一条「ignored」问题
      const parsed = parseEnvBool(raw);
      input.nativeTls = parsed === undefined ? raw : parsed;
    } else if (field === "insecureHosts") {
      // 逗号拆分；校验（正则、去重）在 validateMirrorSettings 里做
      input.insecureHosts = raw.split(",").map((s) => s.trim()).filter((s) => s !== "");
    } else {
      input[field] = raw;
    }
  }
  const { values, problems } = validateMirrorSettings(input);
  return { source: "env", values, problems: problems.map((p) => `${p} from env`) };
}

/** SQLite 层：settings 表的 mirror_config 兼容旧字段名 uvIndexUrl，当作 pypiIndexUrl。 */
function buildSqliteLayer(input: unknown): MirrorLayer {
  if (input === undefined || input === null) {
    return { source: "sqlite", values: {}, problems: [] };
  }
  const remapped =
    isPlainObject(input) &&
    input.pypiIndexUrl === undefined &&
    input.uvIndexUrl !== undefined
      ? { ...input, pypiIndexUrl: input.uvIndexUrl }
      : input;
  const { values, problems } = validateMirrorSettings(remapped);
  return {
    source: "sqlite",
    values,
    problems: problems.map((p) => `${p} from sqlite`),
  };
}

/**
 * 按优先级合并四层配置，逐字段取第一个合法值并记来源。
 * 层外已有的问题行（readMirrorFile 的返回值随展开一并传入）原样带上。
 */
export function resolveMirrorConfig(layers: {
  server?: unknown;
  file?: unknown;
  env?: Record<string, string | undefined>;
  sqlite?: unknown;
  /** 由 readMirrorFile 等带入的问题行（startup 处 `{...readMirrorFile()}` 时随展开流入）。 */
  problems?: string[];
}): ResolvedMirror {
  const layerResults: MirrorLayer[] = [
    buildJsonLayer("server", layers.server),
    buildJsonLayer("file", layers.file),
    buildEnvLayer(layers.env),
    buildSqliteLayer(layers.sqlite),
  ];

  const settings: MirrorSettings & { npmRegistry: string; pypiIndexUrl: string } = {
    // 两项默认值和现在一样：npm 淘宝、PyPI 阿里云
    npmRegistry: MIRROR_PRESETS.npm.taobao,
    pypiIndexUrl: MIRROR_PRESETS.uv.aliyun,
  };
  const sources: Partial<Record<MirrorField, MirrorSource>> = {};

  for (const field of MIRROR_FIELDS) {
    for (const layer of layerResults) {
      const value = layer.values[field];
      if (value === undefined) continue;
      // TS 对 union 键的赋值会推出 never，这里用索引写法收窄
      (settings as unknown as Record<string, unknown>)[field] = value;
      sources[field] = layer.source;
      break;
    }
  }

  const problems: string[] = [...(layers.problems ?? [])];
  for (const layer of layerResults) {
    problems.push(...layer.problems);
  }

  return { settings, sources, problems };
}

/** 有任何一项来自自定义来源（非内置预设）就是 true。 */
export function hasCustomMirror(resolved: ResolvedMirror): boolean {
  return Object.keys(resolved.sources).length > 0;
}

// ==================== 生效与摘要 ====================

/** 当前生效配置（applyMirrorConfig 之后可供检测、设置页使用）。 */
let _effectiveMirror: ResolvedMirror | null = null;

/**
 * 把 resolved 配置写进 appEnv 的运行时状态，记一行日志，并保存为「当前生效配置」。
 * 整体替换：先重置回预设、再设置本次的值——重新生效（mirror:set 等）时，上一次
 * 生效的字段这次没有就是清掉（npm/PyPI 回预设、可选项回未设置），不能残留在
 * 子进程环境里继续起作用（界面上消失的证书开关继续生效会削弱证书校验）。
 */
export function applyMirrorConfig(resolved: ResolvedMirror): ResolvedMirror {
  _effectiveMirror = resolved;
  const { settings, sources } = resolved;

  resetMirrorConfig();
  setMirrorConfig(
    {
      npmRegistry: settings.npmRegistry,
      // 对外 pypiIndexUrl，运行时状态沿用 uvIndexUrl
      uvIndexUrl: settings.pypiIndexUrl,
      pythonInstallMirror: settings.pythonInstallMirror,
      caCertFile: settings.caCertFile,
      nativeTls: settings.nativeTls,
      insecureHosts: settings.insecureHosts,
    },
    Object.keys(sources) as MirrorField[],
  );

  const npmSource = sources.npmRegistry ?? "preset";
  const pypiSource = sources.pypiIndexUrl ?? "preset";
  log.info(
    `[Mirrors] effective: npm=${redactMirrorUrl(settings.npmRegistry)} (${npmSource}), ` +
      `pypi=${redactMirrorUrl(settings.pypiIndexUrl)} (${pypiSource}), ` +
      `python=${settings.pythonInstallMirror ? redactMirrorUrl(settings.pythonInstallMirror) : "-"}, ` +
      `ca=${settings.caCertFile ?? "-"}, ` +
      `nativeTls=${settings.nativeTls ?? false}, ` +
      `insecureHosts=${settings.insecureHosts?.length ?? 0}`,
  );
  for (const problem of resolved.problems) {
    log.warn(`[Mirrors] ${problem}`);
  }
  return resolved;
}

/** 当前生效配置；还没生效过时现读一次（文件与环境变量）再返回。 */
export function getResolvedMirrorConfig(): ResolvedMirror {
  if (_effectiveMirror) return _effectiveMirror;
  return resolveMirrorConfig({ ...readMirrorFile(), env: process.env });
}

/** 给界面的摘要：地址脱敏；presets、probe 由调用方补。 */
export function summarizeMirror(
  resolved: ResolvedMirror,
): Omit<MirrorSummary, "presets"> {
  const { settings, sources, problems } = resolved;
  return {
    npmRegistry: redactMirrorUrl(settings.npmRegistry),
    pypiIndexUrl: redactMirrorUrl(settings.pypiIndexUrl),
    ...(settings.pythonInstallMirror !== undefined
      ? { pythonInstallMirror: redactMirrorUrl(settings.pythonInstallMirror) }
      : {}),
    ...(settings.caCertFile !== undefined ? { caCertFile: settings.caCertFile } : {}),
    ...(settings.nativeTls !== undefined ? { nativeTls: settings.nativeTls } : {}),
    ...(settings.insecureHosts !== undefined
      ? { insecureHosts: [...settings.insecureHosts] }
      : {}),
    sources: { ...sources },
    problems: [...problems],
    probe: null,
  };
}

// 实现在 logRedact.ts；这里只做别名导出（mirrorConfig 的调用方统一用这个名字）
export const redactMirrorUrl: (url: string) => string = redactUrlCredentials;
