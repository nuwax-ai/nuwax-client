import { BrowserWindow, nativeImage } from "electron";
import { t } from "./i18n";

export interface LinuxAuthDialog {
  result: Promise<string | null>;
  close(): void;
}

/** A local, sandboxed window. The answer is returned in memory, never in a URL or IPC log. */
export function showLinuxAuthDialog(attempt: number, identityPrompt?: string): LinuxAuthDialog {
  const parent = BrowserWindow.getFocusedWindow() ?? undefined;
  const window = new BrowserWindow({
    width: 440, height: identityPrompt ? 400 : 300, resizable: false,
    parent, modal: Boolean(parent), alwaysOnTop: true, show: false,
    title: t("Claw.AutoUpdater.linuxAuthTitle"), autoHideMenuBar: true,
    // A transparent icon keeps the native title bar without a fallback application icon.
    icon: nativeImage.createFromBitmap(Buffer.alloc(4), { width: 1, height: 1 }),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: "nuwax-linux-update-auth" },
  });
  let resolveResult!: (answer: string | null) => void;
  let settled = false;
  const result = new Promise<string | null>((resolve) => { resolveResult = resolve; });
  const finish = (answer: string | null) => {
    if (settled) return;
    settled = true;
    resolveResult(answer);
    if (!window.isDestroyed()) window.destroy();
  };
  window.once("closed", () => finish(null));
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  const html = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>
  :root { color-scheme: light dark; font: 14px system-ui, sans-serif; }
  body { margin: 0; padding: 24px; color: CanvasText; background: Canvas; }
  h1 { font-size: 18px; margin: 0 0 12px; } p { line-height: 1.5; margin: 0 0 14px; }
  label { display: block; margin: 12px 0 6px; font-weight: 600; }
  input { box-sizing: border-box; width: 100%; padding: 9px; border: 1px solid GrayText; border-radius: 6px; background: Canvas; color: CanvasText; }
  pre { max-height: 100px; overflow: auto; white-space: pre-wrap; font: inherit; }
  .error { color: #c83232; } footer { display: flex; justify-content: flex-end; gap: 10px; margin-top: 20px; }
  button { padding: 8px 18px; border-radius: 6px; border: 1px solid GrayText; cursor: pointer; }
  button[type=submit] { background: #1677ff; border-color: #1677ff; color: white; }
</style></head><body><h1 id="title"></h1><p id="description"></p><pre id="system"></pre>
<p class="error" id="error"></p><form><label for="answer" id="label"></label><input id="answer" autocomplete="off" required>
<footer><button id="cancel" type="button"></button><button id="submit" type="submit"></button></footer></form></body></html>`;
  const labels = {
    title: t("Claw.AutoUpdater.linuxAuthTitle"), description: t("Claw.AutoUpdater.linuxAuthDescription"),
    error: attempt > 0 ? t("Claw.AutoUpdater.linuxAuthRetry") : "",
    label: t(identityPrompt ? "Claw.AutoUpdater.linuxAuthIdentity" : "Claw.AutoUpdater.linuxAuthPassword"),
    cancel: t("Claw.Common.cancel"), submit: t("Claw.Common.confirm"), system: identityPrompt ?? "",
    kind: identityPrompt ? "text" : "password",
  };
  void (async () => {
    await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    const answer: Promise<string | null> = window.webContents.executeJavaScript(`new Promise(resolve => {
      const labels = ${JSON.stringify(labels)};
      for (const id of ['title','description','error','label','cancel','submit','system']) document.getElementById(id).textContent = labels[id];
      const input = document.getElementById('answer'); input.type = labels.kind;
      document.getElementById('system').hidden = !labels.system;
      const finish = value => { input.value = ''; resolve(value); };
      document.querySelector('form').addEventListener('submit', event => { event.preventDefault(); finish(input.value); });
      document.getElementById('cancel').addEventListener('click', () => finish(null));
      document.addEventListener('keydown', event => { if (event.key === 'Escape') finish(null); });
      input.focus();
    })`);
    if (!window.isDestroyed()) { window.show(); window.focus(); }
    finish(await answer);
  })().catch(() => finish(null));
  return { result, close: () => finish(null) };
}
