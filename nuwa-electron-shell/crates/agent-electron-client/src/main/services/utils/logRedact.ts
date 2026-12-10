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
 * 地址脱敏：把 `scheme://用户:密码@主机` 里的整段凭据换成 `***`。
 *
 * 与上方其他脱敏不同，这里是纯函数且无条件执行——镜像源规格要求地址里的账号密码
 * 一律不进日志（也不受 LOG_FULL_SECRETS 影响）；不匹配 `scheme://凭据@` 形态的
 * 字符串原样返回。协议部分收任意 scheme（含被校验拒掉的 ftp:// 等），否则非法
 * 地址带出的凭据会顺着问题行进日志。行首可能有空白（问题行里是校验前的原值）：
 * scheme 之前的部分原样保留，锚点不吃掉空白，否则带首部空白的值会漏脱敏。
 * 行首正则匹配不到、但按 URL 解析器同规则清洗（去控制字符）后能匹配的值也脱敏
 * （scheme 内夹 `\t` `\n` `\r` 的值——日志会被打包上传排查，问题行不能带出密码，
 * 即使是对抗性输入）；清洗后仍匹配不到的原样返回入参，普通输入行为逐字节不变。
 */

/** `scheme://凭据@` 的行首匹配（scheme 前允许空白：问题行里是校验前的原值）。 */
const URL_CREDENTIALS_PATTERN =
  /^([\s\u0000-\u001f]*)([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^@/]+)@/;

export function redactUrlCredentials(url: string): string {
  if (typeof url !== "string") return String(url);
  const redacted = url.replace(URL_CREDENTIALS_PATTERN, "$1$2***@");
  if (redacted !== url) return redacted;
  // 兜底：scheme 内部夹控制字符的值（如 "ht\ntp\nz://…"）行首正则匹配不到；
  // 按 URL 解析器同样的规则清洗一份副本（去开头的空白与 C0、去串内 \t \n \r）
  // 再匹配，凭据也换掉
  const cleaned = url.replace(/^[\s\u0000-\u001f]+/, "").replace(/[\t\n\r]/g, "");
  return URL_CREDENTIALS_PATTERN.test(cleaned)
    ? cleaned.replace(URL_CREDENTIALS_PATTERN, "$1$2***@")
    : url;
}
