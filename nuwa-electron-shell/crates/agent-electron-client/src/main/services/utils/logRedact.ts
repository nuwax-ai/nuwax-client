/**
 * 日志脱敏：避免将 api_key、token、agent_config.env 等敏感信息写入日志。
 *
 * 使用方式：在 log.info/debug 前对对象调用 redactForLog(obj)，或对字符串调用 redactStringForLog(s).
 *
 * 本地调试需要看完整密钥时（勿用于生产/勿提交日志）：通过 .env.development 配置
 * `NUWAX_AGENT_LOG_FULL_SECRETS=true`，将跳过脱敏。
 */

import { FEATURES } from "@shared/featureFlags";

/**
 * 未设置 LOG_FULL_SECRETS 时默认为 false → 始终脱敏。
 * 为 true 时不脱敏（仅本机调试用）。
 */
const logRedactDisabled: boolean = FEATURES.LOG_FULL_SECRETS;

/** 需要脱敏的键名（小写匹配），值替换为前缀 + "..." */
const SENSITIVE_KEYS_LOWER = new Set([
  "api_key",
  "apikey",
  "anthropic_api_key",
  "anthropic_auth_token",
  "openai_api_key",
  "sandbox_access_key",
  "auth_token",
  "access_key",
  "secret",
  "password",
  "token",
  "amap_maps_api_key",
]);

/** 键名匹配这些模式则脱敏（如 *_API_KEY, *_TOKEN） */
const SENSITIVE_KEY_PATTERNS =
  /_(?:API_KEY|AUTH_TOKEN|ACCESS_KEY|SECRET|PASSWORD|TOKEN)$/i;

/** 脱敏后显示的前缀长度（ak-xxxx 保留前 8 个字符） */
const MASK_PREFIX_LEN = 8;

function maskValue(value: string): string {
  if (logRedactDisabled) return value;
  if (!value || typeof value !== "string") return "***";
  const trimmed = value.trim();
  if (trimmed.length <= MASK_PREFIX_LEN) return "***";
  return (
    trimmed.slice(
      0,
      Math.min(MASK_PREFIX_LEN, Math.floor(trimmed.length / 2)),
    ) + "..."
  );
}

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (SENSITIVE_KEYS_LOWER.has(lower)) return true;
  if (SENSITIVE_KEY_PATTERNS.test(key)) return true;
  return false;
}

/**
 * 深拷贝对象并在拷贝中脱敏敏感字段（不修改原对象）
 */
export function redactForLog(obj: unknown): unknown {
  if (logRedactDisabled) return obj;
  if (obj === null || typeof obj !== "object") {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => redactForLog(item));
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    if (isSensitiveKey(key)) {
      if (value === null) {
        out[key] = null;
      } else if (typeof value === "string") {
        out[key] = maskValue(value);
      } else if (typeof value === "object") {
        // 嵌套对象也脱敏（如 env.api_key）
        out[key] = redactForLog(value);
      } else {
        out[key] = "***";
      }
      continue;
    }
    out[key] = redactForLog(value);
  }
  return out;
}

/**
 * 对 JSON 字符串中的敏感值做正则脱敏（用于已序列化的 agent_config 等）
 * - 匹配 "key": "ak-xxx" / "key": "sk-xxx" 等
 * - 匹配 URL 中的 ak=xxx
 * - 匹配常见 API key 前缀：ak-, sk-, sak-, pk-,Bearer 等
 */
export function redactStringForLog(s: string): string {
  if (typeof s !== "string") return String(s);
  if (logRedactDisabled) return s;
  return (
    s
      .replace(
        /"((?:ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|SANDBOX_ACCESS_KEY|OPENAI_API_KEY|api_key|apiKey|AMAP_MAPS_API_KEY))"\s*:\s*"([^"]+)"/gi,
        (_, k, v) => {
          return `"${k}":"${maskValue(v)}"`;
        },
      )
      .replace(/([?&]ak=)([a-zA-Z0-9_-]+)/g, (_, prefix) => `${prefix}***`)
      .replace(/([?&]ts=)([a-zA-Z0-9_-]+)/g, (_, prefix) => `${prefix}***`)
      // 匹配常见 API key 前缀：ak-, sk-, sak-, pk-,Bearer
      .replace(/(ak-[a-zA-Z0-9]{8})[a-zA-Z0-9_-]+/g, "$1...")
      .replace(/(sk-[a-zA-Z0-9]{8})[a-zA-Z0-9_-]+/g, "$1...")
      .replace(/(sak-[a-zA-Z0-9]{8})[a-zA-Z0-9_-]+/g, "$1...")
      .replace(/(pk-[a-zA-Z0-9]{8})[a-zA-Z0-9_-]+/g, "$1...")
      // Bearer token
      .replace(/(Bearer\s+)([a-zA-Z0-9_-]{8})[a-zA-Z0-9_-]+/gi, "$1$2...")
  );
}

/**
 * 地址脱敏：把 `scheme:<斜杠*><凭据>@主机` 里的整段凭据换成 `***`。
 *
 * 与上方其他脱敏不同，这里是纯函数且无条件执行——镜像源规格要求地址里的账号密码
 * 一律不进日志（也不受 LOG_FULL_SECRETS 影响）；匹配不到该形态的字符串原样返回。
 *
 * 凭据的定位与 URL 解析器一致：scheme 后连续的 `/` 或 `\`（零个或多个）之后是
 * authority，authority 到第一个 `/`、`\`、`?`、`#` 或串尾为止；authority 里
 * 最后一个 `@` 之前的全部内容是凭据（解析器以最后一个 `@` 分隔凭据与主机，
 * 密码里未编码的 `@` 也属于凭据），整段换成 `***`、`@` 本身保留；最后一个
 * `@` 前没有内容（`https://@host/`）就不动：没有可泄露的内容。scheme 之前的
 * 部分（含首部空白：问题行里是校验前的原值）、斜杠的个数与种类和其余字符
 * 逐字节保留。
 *
 * scheme 是否放宽：scheme 后至少有一个 `/` 或 `\` 时分隔符明确、scheme 不限
 * （含被校验拒掉的 ftp:// 等，否则非法地址带出的凭据会顺着问题行进日志）；
 * 一个都没有时，按解析器的规则只有 http、https、ws、wss、ftp 把 `scheme:`
 * 后的内容当 authority；其余协议（如 mailto）的 `@` 不是凭据分隔符，不动。
 *
 * 行首匹配不到、但按 URL 解析器同规则清洗（去首尾的 C0 控制字符与空格、去串内
 * 任何位置的 \t \n \r）后能匹配的值也脱敏（scheme 内夹 `\t` `\n` `\r` 的值——
 * 日志会被打包上传排查，问题行不能带出密码，即使是对抗性输入）；清洗后仍匹配
 * 不到的原样返回入参，普通输入行为逐字节不变。
 */

/** 行首的 scheme 与冒号（scheme 前允许空白：问题行里是校验前的原值）。 */
const SCHEME_START_PATTERN = /^([\s\u0000-\u001f]*)([a-zA-Z][a-zA-Z0-9+.-]*):/;

/**
 * 没有斜杠分隔符时按 authority 处理的协议（不分大小写）。file 按解析器的规则
 * 走的是路径、没有凭据，这里一并列进来：这种写法多脱敏无害，少脱敏不行。
 */
const SPECIAL_SCHEMES = new Set(["http", "https", "ws", "wss", "ftp", "file"]);

/**
 * 在 s 的行首定位凭据段并整段换成 `***`；定位不到返回 null。规则见
 * redactUrlCredentials 的说明。
 */
function redactCredentialedAuthority(s: string): string | null {
  const match = SCHEME_START_PATTERN.exec(s);
  if (!match) return null;
  const authorityStart = match[0].length;
  let start = authorityStart;
  while (start < s.length && (s[start] === "/" || s[start] === "\\")) start += 1;
  const hasSlash = start > authorityStart;
  if (!hasSlash && !SPECIAL_SCHEMES.has(match[2].toLowerCase())) {
    return null;
  }
  let end = s.length;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === "/" || ch === "\\" || ch === "?" || ch === "#") {
      end = i;
      break;
    }
  }
  const at = s.slice(start, end).lastIndexOf("@");
  if (at <= 0) return null; // 没有 @，或最后一个 @ 紧贴 authority 起点（无可泄露内容）
  return `${s.slice(0, start)}***${s.slice(start + at, end)}${s.slice(end)}`;
}

export function redactUrlCredentials(url: string): string {
  if (typeof url !== "string") return String(url);
  const redacted = redactCredentialedAuthority(url);
  if (redacted !== null) return redacted;
  // 兜底：scheme 内夹控制字符的值（如 "ht\ntp\nz://…"）行首匹配不到；按 URL
  // 解析器同样的规则清洗一份副本（去首尾的空白与 C0、去串内 \t \n \r）再匹配，
  // 凭据也换掉；仍匹配不到的原样返回入参
  const cleaned = url
    .replace(/[\t\n\r]/g, "")
    .replace(/^[\u0000- ]+/, "")
    .replace(/[\u0000- ]+$/, "");
  return redactCredentialedAuthority(cleaned) ?? url;
}
