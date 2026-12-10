import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  nativeImage: { createFromBuffer: () => ({ isEmpty: () => true }) },
}));
import { pickFaviconSource } from "./favicon";

describe("browser favicon source", () => {
  it("accepts the first ordinary http(s) icon the page declares", () => {
    expect(
      pickFaviconSource([
        "https://github.com/fluidicon.png",
        "https://github.com/other.png",
      ]),
    ).toBe("https://github.com/fluidicon.png");
  });
  it("rejects schemes the toolbar must never fetch on a page's behalf", () => {
    for (const icon of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "ftp://example.com/icon.png",
      "https://user:secret@example.com/icon.png",
    ])
      expect(pickFaviconSource([icon])).toBeNull();
  });
  it("only accepts bitmap data URLs", () => {
    expect(pickFaviconSource(["data:image/png;base64,iVBORw0K"])).toBe(
      "data:image/png;base64,iVBORw0K",
    );
    expect(pickFaviconSource(["data:text/html;base64,PHNjcmlwdD4="])).toBeNull();
    expect(
      pickFaviconSource(["data:image/svg+xml;base64,PHN2Zz4="]),
    ).toBeNull();
  });
  it("ignores malformed or oversized declarations", () => {
    expect(pickFaviconSource(undefined)).toBeNull();
    expect(pickFaviconSource([42, null])).toBeNull();
    expect(pickFaviconSource([`https://example.com/${"a".repeat(5000)}`])).toBeNull();
  });
});