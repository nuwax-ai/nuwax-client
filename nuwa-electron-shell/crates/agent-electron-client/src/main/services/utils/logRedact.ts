/**
 * 日志脱敏入口（已停用）。
 *
 * 日志只落在用户自己的机器上、由用户自己查看，打码反而让人无法排障：
 * 排查网关问题时看不到真实 api_key / 域名，定位失败时看不到触发拒绝的原始值。
 * 因此这里保留函数签名与调用点，行为改为原样返回；调用方无需改动。
 *
 * 需要恢复脱敏时，把下面的实现改回按字段/正则遮盖即可。
 */

/** 保留导出以兼容既有调用点。 */
export function redactForLog(obj: unknown): unknown {
  return obj;
}

/** 保留导出以兼容既有调用点。 */
export function redactStringForLog(s: string): string {
  return typeof s === "string" ? s : String(s);
}
