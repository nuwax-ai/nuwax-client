import { APP_DISPLAY_NAME, APP_NAME_IDENTIFIER, IS_DEV_PROFILE } from "@shared/constants";

/** Display name only; product and installation identities remain unchanged. */
export function localizedAppName(lang: unknown, product = APP_NAME_IDENTIFIER): string {
  if (product !== "nuwax") return APP_DISPLAY_NAME;
  const value = typeof lang === "string" ? lang.trim().toLowerCase().replaceAll("_", "-") : "";
  const name = !value || value === "zh" || /^(zh-cn|zh-sg|zh-hans)(-|$)/.test(value)
    ? "女娲伙伴"
    : /^(zh-tw|zh-hk|zh-mo|zh-hant)(-|$)/.test(value) ? "女媧夥伴" : "Nuwax";
  return name + (IS_DEV_PROFILE ? " Dev" : "");
}
