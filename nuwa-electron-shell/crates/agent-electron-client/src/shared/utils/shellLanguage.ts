/** webview 是商业版语言来源；壳缺少词典时仅壳回退简体中文。 */
export const NUWAX_WEBVIEW_LANG_KEY = "nuwax.webview_lang";

export function resolveShellLang(lang: unknown): string {
  const normalized = typeof lang === "string" ? lang.trim().toLowerCase() : "";
  if (/^zh-(?:hant-)?(?:hk|mo)(-|$)/.test(normalized)) return "zh-hk";
  if (/^zh-(?:hant|tw)(-|$)/.test(normalized)) return "zh-tw";
  if (normalized === "zh" || normalized.startsWith("zh-")) return "zh-cn";
  if (normalized === "en" || normalized.startsWith("en-")) return "en-us";
  return "zh-cn";
}
