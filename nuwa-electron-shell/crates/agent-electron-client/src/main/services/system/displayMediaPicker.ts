import { BrowserWindow } from "electron";
import type { DesktopCapturerSource } from "electron";
import { t } from "../i18n";

const ACTION_ORIGIN = "https://display-picker.invalid";
const PICKER_PAGE = `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>
  :root { color-scheme: light dark; font: 14px system-ui, sans-serif; }
  body { margin: 0; padding: 22px; color: CanvasText; background: Canvas; }
  h1 { margin: 0 0 18px; font-size: 18px; }
  h2 { margin: 18px 0 9px; font-size: 14px; }
  ul { list-style: none; display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 10px; padding: 0; margin: 0; }
  a { color: inherit; text-decoration: none; }
  .source, .cancel { display: block; border: 1px solid color-mix(in srgb, CanvasText 22%, Canvas); border-radius: 8px; padding: 8px; }
  a:hover, a:focus-visible { outline: 2px solid Highlight; outline-offset: 1px; }
  .preview { display: grid; place-items: center; height: 98px; background: color-mix(in srgb, CanvasText 8%, Canvas); border-radius: 4px; }
  img { display: block; max-width: 100%; max-height: 98px; object-fit: contain; }
  .name { display: block; padding-top: 6px; overflow-wrap: anywhere; }
  footer { position: sticky; bottom: 0; display: flex; justify-content: end; background: Canvas; padding: 12px 0 4px; }
</style></head><body></body></html>`;

function escapeHtml(value: string): string {
  const escapes: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
  return value.replace(/[&<>"]/g, (char) => escapes[char]);
}

function pickerContent(sources: readonly DesktopCapturerSource[]): string {
  const screens: string[] = [];
  const windows: string[] = [];
  sources.forEach((source, index) => {
    const name = escapeHtml(source.name);
    const image = source.thumbnail.isEmpty() ? "" : `<img src="${source.thumbnail.toDataURL()}" alt="">`;
    const item = `<li><a class="source" href="${ACTION_ORIGIN}/${index}"><span class="preview">${image}</span><span class="name">${name}</span></a></li>`;
    (source.id.startsWith("screen:") ? screens : windows).push(item);
  });
  const group = (label: string, items: string[]) => items.length ? `<h2>${escapeHtml(t(label))}</h2><ul>${items.join("")}</ul>` : "";
  return `<h1>${escapeHtml(t("Claw.Capture.chooseShareSource"))}</h1>
    ${group("Claw.Capture.screen", screens)}
    ${group("Claw.Capture.window", windows)}
    <footer><a class="cancel" href="${ACTION_ORIGIN}/cancel">${escapeHtml(t("Claw.Common.cancel"))}</a></footer>`;
}

export function pickDisplaySource(
  sources: readonly DesktopCapturerSource[],
  parent: BrowserWindow | undefined,
  signal: AbortSignal,
): Promise<DesktopCapturerSource | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  const picker = new BrowserWindow({
    width: 720,
    height: 560,
    minWidth: 420,
    minHeight: 320,
    parent,
    modal: !!parent,
    alwaysOnTop: true,
    show: false,
    title: t("Claw.Capture.shareScreen"),
    autoHideMenuBar: true,
    webPreferences: { partition: "nuwax-display-picker", sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  return new Promise((resolve, reject) => {
    let selected: DesktopCapturerSource | undefined;
    const close = () => { if (!picker.isDestroyed()) picker.destroy(); };
    signal.addEventListener("abort", close, { once: true });
    picker.once("closed", () => {
      signal.removeEventListener("abort", close);
      resolve(selected);
    });
    const page = picker.webContents;
    page.setWindowOpenHandler(() => ({ action: "deny" }));
    page.on("will-attach-webview", (event) => event.preventDefault());
    page.on("will-navigate", (event) => {
      event.preventDefault();
      const target = new URL(event.url);
      if (target.origin !== ACTION_ORIGIN) return;
      if (target.pathname !== "/cancel") {
        const index = /^\/(0|[1-9]\d*)$/.exec(target.pathname)?.[1];
        if (index === undefined || !sources[Number(index)]) return;
        selected = sources[Number(index)];
      }
      close();
    });
    page.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || input.key !== "Escape") return;
      event.preventDefault();
      close();
    });
    void (async () => {
      // Keep the initial URL small even when the user has many open windows.
      await picker.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PICKER_PAGE)}`);
      await page.executeJavaScript(`document.body.innerHTML = ${JSON.stringify(pickerContent(sources))}; void 0`);
      if (!picker.isDestroyed()) {
        picker.show();
        picker.focus();
      }
    })().catch((error) => {
      if (picker.isDestroyed()) return;
      reject(error);
      close();
    });
  });
}
