import { useEffect, useState } from "react";
import { APP_NAME_IDENTIFIER } from "@shared/constants";
import { localizedAppName } from "@shared/utils/localizedAppName";
import { NUWAX_WEBVIEW_LANG_KEY } from "@shared/utils/shellLanguage";

export function useLocalizedAppName(): string {
  const [lang, setLang] = useState<unknown>(undefined);
  useEffect(() => {
    if (APP_NAME_IDENTIFIER !== "nuwax") return;
    let active = true;
    let changed = false;
    const onLanguage = (payload: unknown) => {
      if (!active || typeof payload !== "object" || payload === null ||
          !("sourceLang" in payload) || typeof payload.sourceLang !== "string") return;
      changed = true;
      setLang(payload.sourceLang);
    };
    window.electronAPI?.on("nuwax:lang-changed", onLanguage);
    void Promise.resolve(window.electronAPI?.settings?.get?.(NUWAX_WEBVIEW_LANG_KEY)).then(value => {
      if (active && !changed) setLang(value);
    }).catch(() => {});
    return () => {
      active = false;
      window.electronAPI?.off("nuwax:lang-changed", onLanguage);
    };
  }, []);
  return localizedAppName(lang);
}
