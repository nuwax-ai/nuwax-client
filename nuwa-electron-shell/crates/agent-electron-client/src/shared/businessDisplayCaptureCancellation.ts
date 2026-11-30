export const BUSINESS_DISPLAY_CAPTURE_CANCELLED = "nuwax:business-display-capture-cancelled";

/** Electron serializes this function into the page world, so it must be self-contained. */
export function installBusinessDisplayCaptureCancellation(cancelEvent: string): void {
  const devices = navigator.mediaDevices;
  const capture = devices?.getDisplayMedia;
  if (!capture) return;

  let pending = false;
  devices.getDisplayMedia = async function getDisplayMedia(options) {
    if (this !== devices) return capture.call(this, options);
    if (pending) throw new DOMException("A screen capture request is already pending", "AbortError");

    let cancelled = false;
    const onCancel = () => { cancelled = true; };
    window.addEventListener(cancelEvent, onCancel, { once: true });
    pending = true;
    try {
      return await capture.call(this, options);
    } catch (error) {
      if (cancelled && error instanceof DOMException && error.name === "AbortError" &&
          error.message === "Invalid capture constraints") {
        throw new DOMException("Screen sharing cancelled", "NotAllowedError");
      }
      throw error;
    } finally {
      pending = false;
      window.removeEventListener(cancelEvent, onCancel);
    }
  };
}
