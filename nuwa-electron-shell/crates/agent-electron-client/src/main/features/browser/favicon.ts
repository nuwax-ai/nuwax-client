import { nativeImage, type Session } from "electron";

/** Page-declared favicons are untrusted input: only inert image sources pass. */
const ICON_PROTOCOLS = new Set(["http:", "https:", "data:"]);
const MAX_SOURCE_LENGTH = 4096;
const MAX_ICON_BYTES = 256 * 1024;
const ICON_SIZE = 32;
const FETCH_TIMEOUT_MS = 2500;
const CACHE_LIMIT = 64;
const BITMAP_DATA_URL =
  /^data:image\/(?:png|jpe?g|gif|webp|x-icon|vnd\.microsoft\.icon)[;,]/i;

/** Pick the first icon the page may legitimately declare for its own tab. */
export function pickFaviconSource(icons: unknown): string | null {
  if (!Array.isArray(icons)) return null;
  for (const icon of icons) {
    if (typeof icon !== "string" || icon.length > MAX_SOURCE_LENGTH) continue;
    let parsed: URL;
    try {
      parsed = new URL(icon);
    } catch {
      continue;
    }
    if (!ICON_PROTOCOLS.has(parsed.protocol)) continue;
    // Credentials in an icon URL would leak into shell requests.
    if (parsed.username || parsed.password) continue;
    if (parsed.protocol === "data:") {
      // SVG and non-bitmap payloads are rejected: nativeImage cannot decode them
      // and an SVG icon would stay page-controlled markup in the toolbar.
      if (icon.length > MAX_ICON_BYTES) continue;
      if (!BITMAP_DATA_URL.test(icon)) continue;
      return icon;
    }
    return parsed.href;
  }
  return null;
}

const cache = new Map<string, Promise<string | null>>();

/** Resolve an icon to a small data URL with the page's own session, never the toolbar's. */
export function readFavicon(
  session: Session,
  source: string,
): Promise<string | null> {
  const cached = cache.get(source);
  if (cached) return cached;
  const pending = loadFavicon(session, source);
  cache.set(source, pending);
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  void pending.then((icon) => {
    // A transient network failure must not pin the fallback icon forever.
    if (!icon) cache.delete(source);
  });
  return pending;
}

async function loadFavicon(
  session: Session,
  source: string,
): Promise<string | null> {
  try {
    if (source.startsWith("data:")) {
      return toDataUrl(dataUrlBytes(source));
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const response = await session.fetch(source, {
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const type = response.headers.get("content-type") ?? "";
      if (!/^image\//i.test(type)) return null;
      const length = Number(response.headers.get("content-length") ?? 0);
      if (length > MAX_ICON_BYTES) return null;
      return toDataUrl(Buffer.from(await response.arrayBuffer()));
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

function dataUrlBytes(source: string): Buffer | null {
  const comma = source.indexOf(",");
  if (comma < 0) return null;
  if (!/;base64$/i.test(source.slice(0, comma))) return null;
  try {
    return Buffer.from(source.slice(comma + 1), "base64");
  } catch {
    return null;
  }
}

function toDataUrl(buffer: Buffer | null): string | null {
  if (!buffer?.length || buffer.length > MAX_ICON_BYTES) return null;
  const image = nativeImage.createFromBuffer(buffer);
  if (image.isEmpty()) return null;
  const { width, height } = image.getSize();
  if (!width || !height) return null;
  const scale = Math.min(1, ICON_SIZE / Math.max(width, height));
  const resized =
    scale < 1
      ? image.resize({
          width: Math.max(1, Math.round(width * scale)),
          height: Math.max(1, Math.round(height * scale)),
          quality: "best",
        })
      : image;
  const png = resized.toPNG();
  if (!png.length) return null;
  return `data:image/png;base64,${png.toString("base64")}`;
}