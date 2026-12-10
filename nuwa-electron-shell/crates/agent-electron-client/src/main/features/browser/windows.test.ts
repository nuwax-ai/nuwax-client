import { describe, expect, it, vi } from "vitest";
vi.mock("electron", () => ({}));
import {
  browserChromeHeight,
  BROWSER_AUXILIARY_BAR_HEIGHT,
  BROWSER_CHROME_HANDLE_HEIGHT,
  BROWSER_TOOLBAR_HEIGHT,
} from "@shared/features/browser/contract";
import {
  browserWindowChrome,
  isAgentEligiblePage,
  isBrowserToolbar,
} from "./windows";
describe("browser chrome height", () => {
  it("gives the page everything but the hover handle while collapsed", () => {
    expect(browserChromeHeight(false)).toBe(BROWSER_CHROME_HANDLE_HEIGHT);
    expect(browserChromeHeight(true)).toBe(BROWSER_TOOLBAR_HEIGHT);
  });
  it("adds each auxiliary bar below the revealed toolbar", () => {
    expect(browserChromeHeight(true, 2)).toBe(
      BROWSER_TOOLBAR_HEIGHT + BROWSER_AUXILIARY_BAR_HEIGHT * 2,
    );
    expect(browserChromeHeight(false, 1)).toBe(
      BROWSER_CHROME_HANDLE_HEIGHT + BROWSER_AUXILIARY_BAR_HEIGHT,
    );
  });
});
describe("browser window chrome", () => {
  it("keeps only native traffic lights on macOS, inside the toolbar", () => {
    expect(browserWindowChrome("darwin")).toMatchObject({
      frame: true,
      titleBarStyle: "hidden",
      titleBarOverlay: false,
      trafficLightPosition: { x: 16, y: 17 },
    });
  });
  it.each(["win32", "linux"] as const)(
    "removes the native title bar on %s so the toolbar owns the right-hand controls",
    (platform) => {
      expect(browserWindowChrome(platform)).toMatchObject({
        frame: false,
        titleBarStyle: "default",
        titleBarOverlay: false,
      });
      expect(browserWindowChrome(platform)).not.toHaveProperty(
        "trafficLightPosition",
      );
    },
  );
});
describe("agent browser page eligibility", () => {
  it("accepts ordinary HTTP(S) tabs and rejects dedicated, local and credential URLs", () => {
    expect(
      isAgentEligiblePage({ isolated: false, url: "https://example.com/a" }),
    ).toBe(true);
    expect(
      isAgentEligiblePage({ isolated: true, url: "https://example.com/a" }),
    ).toBe(false);
    expect(
      isAgentEligiblePage({ isolated: false, url: "file:///etc/passwd" }),
    ).toBe(false);
    expect(
      isAgentEligiblePage({ isolated: false, url: "about:blank" }),
    ).toBe(false);
    expect(
      isAgentEligiblePage({
        isolated: false,
        url: "https://user:pass@example.com/",
      }),
    ).toBe(false);
  });
});
describe("browser toolbar ownership", () => {
  it("only accepts the owned local main frame, rejecting pages, subframes and navigated toolbars", () => {
    const url = "file:///app/browser.html";
    const mainFrame = { url };
    const toolbar = {
      mainFrame,
      getURL: () => mainFrame.url,
      isDestroyed: () => false,
    };
    const entry = {
      window: { webContents: toolbar, isDestroyed: () => false },
      toolbarUrl: url,
    } as never;
    expect(
      isBrowserToolbar(
        { sender: toolbar, senderFrame: mainFrame } as never,
        entry,
      ),
    ).toBe(true);
    expect(
      isBrowserToolbar(
        { sender: toolbar, senderFrame: { url } } as never,
        entry,
      ),
    ).toBe(false);
    expect(
      isBrowserToolbar(
        { sender: { ...toolbar }, senderFrame: mainFrame } as never,
        entry,
      ),
    ).toBe(false);
    mainFrame.url = "https://external.example/";
    expect(
      isBrowserToolbar(
        { sender: toolbar, senderFrame: mainFrame } as never,
        entry,
      ),
    ).toBe(false);
  });
});
