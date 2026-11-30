import { app, BrowserWindow, desktopCapturer, webContents } from "electron";
import type { Session, Streams, WebContents, WebFrameMain } from "electron";
import log from "electron-log";
import { BUSINESS_DISPLAY_CAPTURE_CANCELLED } from "@shared/businessDisplayCaptureCancellation";
import { resolvePortalDisplayStreams } from "../../features";
import { pickDisplaySource } from "./displayMediaPicker";

type IsTrusted = (contents: WebContents, url: string) => boolean;

function isCurrentSource(contents: WebContents, frame: WebFrameMain, origin: string, isTrusted: IsTrusted): boolean {
  if (contents.isDestroyed() || contents.mainFrame !== frame || frame.detached) return false;
  return frame.origin === origin && isTrusted(contents, frame.url);
}

/** The requesting page only receives a stream after the desktop source has been chosen. */
export function configureBusinessDisplayMedia(session: Session, isTrusted: IsTrusted): void {
  let pickerOpen = false;
  session.setDisplayMediaRequestHandler((request, callback) => {
    // Electron's declaration omits the documented null value for cancellation.
    const deny = () => callback(null as unknown as Streams);
    const frame = request.frame;
    const contents = frame && webContents.fromFrame(frame);
    const origin = URL.parse(request.securityOrigin)?.origin;
    if (!request.userGesture || !request.videoRequested || pickerOpen || !frame || !contents || !origin ||
        !isCurrentSource(contents, frame, origin, isTrusted)) {
      deny();
      return;
    }

    // PipeWire opens the system picker when the stream starts.
    const portalStreams = resolvePortalDisplayStreams(app.commandLine);
    if (portalStreams !== undefined) {
      if (portalStreams) callback(portalStreams);
      else deny();
      return;
    }

    pickerOpen = true;
    const abort = new AbortController();
    const cancel = () => abort.abort();
    const onNavigation = ({ isMainFrame, isSameDocument }: Electron.WebContentsDidStartNavigationEventParams) => {
      if (isMainFrame && !isSameDocument) cancel();
    };
    contents.on("did-start-navigation", onNavigation);
    contents.once("render-process-gone", cancel);
    contents.once("destroyed", cancel);

    void (async () => {
      let video: Streams["video"];
      try {
        const sources = await desktopCapturer.getSources({
          types: ["screen", "window"],
          thumbnailSize: { width: 192, height: 108 },
        });
        if (sources.length && !abort.signal.aborted) {
          const owner = BrowserWindow.fromWebContents(contents.hostWebContents ?? contents) ?? undefined;
          const selected = await pickDisplaySource(sources, owner, abort.signal);
          if (!abort.signal.aborted && request.frame === frame &&
              isCurrentSource(contents, frame, origin, isTrusted)) {
            if (selected) {
              video = selected;
            } else {
              // Electron reports callback(null) as an AbortError. Let this page
              // distinguish a dismissed picker from a failed capture first.
              await frame.executeJavaScript(
                `window.dispatchEvent(new Event(${JSON.stringify(BUSINESS_DISPLAY_CAPTURE_CANCELLED)})); void 0`,
              );
            }
          }
        }
      } catch {
        log.warn("[WebviewPolicy] Could not select a display source");
      } finally {
        pickerOpen = false;
        if (!contents.isDestroyed()) {
          contents.removeListener("did-start-navigation", onNavigation);
          contents.removeListener("render-process-gone", cancel);
          contents.removeListener("destroyed", cancel);
        }
      }
      if (video) callback({ video });
      else deny();
    })().catch(() => log.debug("[WebviewPolicy] Display capture request ended"));
  });
}
