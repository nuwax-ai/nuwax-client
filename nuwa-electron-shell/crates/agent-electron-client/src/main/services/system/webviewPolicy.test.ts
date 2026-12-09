import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const findViews: Array<{
    options: unknown;
    webContents: ReturnType<typeof fakeContents> & { loadURL: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
    setBounds: ReturnType<typeof vi.fn>;
    setVisible: ReturnType<typeof vi.fn>;
  }> = [];
  const popupWindows: Array<{
    options: unknown;
    loadURL: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    show: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    isDestroyed: () => boolean;
    webContents: { session: unknown; getURL: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn>; once: ReturnType<typeof vi.fn>; removeListener: ReturnType<typeof vi.fn> };
  }> = [];
  const defaultSession = {
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setDisplayMediaRequestHandler: vi.fn(),
    setSpellCheckerEnabled: vi.fn(),
    on: vi.fn(),
  };
  const partitionSessions = new Map<string, {
    setPermissionRequestHandler: ReturnType<typeof vi.fn>;
    setPermissionCheckHandler: ReturnType<typeof vi.fn>;
    setSpellCheckerEnabled: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
  }>();
  const fromPartition = vi.fn((partition: string) => {
    const ses = {
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      setSpellCheckerEnabled: vi.fn(),
      on: vi.fn(),
    };
    partitionSessions.set(partition, ses);
    return ses;
  });
  return { findViews, focused: null as unknown, owner: null as unknown,
    browserAvailable: true, createBrowserPage: vi.fn(), notifyAgentBrowserNewWindow: vi.fn(), isAgentOwnedPage: vi.fn(() => false), openExternal: vi.fn(async () => undefined), appOn: vi.fn(), showMessageBoxSync: vi.fn(), defaultSession, partitionSessions, fromPartition, popupWindows,
    attachHostActivityBusinessWindow: vi.fn(), trustInitialBusinessNavigation: vi.fn(),
    askForMediaAccess: vi.fn(async (_device: string) => true) };
});
const settings = new Map<string, unknown>();
vi.mock("../../features", () => ({ isDesktopBrowserAvailable: () => mocks.browserAvailable, createDesktopBrowserPage: mocks.createBrowserPage, notifyAgentBrowserNewWindow: mocks.notifyAgentBrowserNewWindow, isAgentOwnedBrowserPage: mocks.isAgentOwnedPage }));

vi.mock("electron", () => ({
  app: { on: mocks.appOn },
  systemPreferences: { askForMediaAccess: mocks.askForMediaAccess },
  shell: { openExternal: mocks.openExternal },
  dialog: { showMessageBoxSync: mocks.showMessageBoxSync },
  session: { defaultSession: mocks.defaultSession, fromPartition: mocks.fromPartition },
  webContents: { getFocusedWebContents: () => mocks.focused },
  desktopCapturer: { getSources: vi.fn() },
  WebContentsView: class {
    webContents = {
      ...fakeContents("window", "about:blank"),
      loadURL: vi.fn(async (url: string) => { this.webContents.getURL.mockReturnValue(url); this.webContents.mainFrame.url = url; }),
      close: vi.fn(),
    };
    setBounds = vi.fn();
    setVisible = vi.fn();
    constructor(public options: unknown) { mocks.findViews.push(this); }
  },
  BrowserWindow: class {
    static fromWebContents = () => mocks.owner;
    loadURL = vi.fn(async () => undefined);
    focus = vi.fn();
    show = vi.fn();
    on = vi.fn();
    destroyed = false;
    destroy = vi.fn(() => { this.destroyed = true; });
    isDestroyed = () => this.destroyed;
    webContents = { session: undefined as unknown, isDestroyed: () => false, getURL: vi.fn(() => ""), on: vi.fn(), once: vi.fn(), removeListener: vi.fn() };
    hide = vi.fn();
    removeListener = vi.fn();
    constructor(public options: unknown) {
      const configured = options as { webPreferences?: { session?: unknown; partition?: string }; webContents?: typeof this.webContents };
      if (configured.webContents) this.webContents = configured.webContents;
      else this.webContents.session = configured.webPreferences?.session ??
        mocks.partitionSessions.get(configured.webPreferences?.partition ?? "") ?? mocks.defaultSession;
      mocks.popupWindows.push(this);
    }
  },
}));
vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../db", () => ({
  readSetting: (key: string) => settings.get(key) ?? null,
}));
vi.mock("../hostActivity", () => ({
  attachHostActivityBusinessWindow: mocks.attachHostActivityBusinessWindow,
}));
vi.mock("../sessionAuthInjection", () => ({
  trustInitialBusinessNavigation: mocks.trustInitialBusinessNavigation,
}));

vi.mock("../i18n", () => ({ t: (key: string) => key }));

const business = "https://business.example";
const external = "https://external.example";
const originalProduct = process.env.NUWAX_APP_IDENTIFIER;

function fakeContents(type: "window" | "webview", url: string, session: unknown = mocks.defaultSession) {
  return {
    getType: () => type,
    getURL: vi.fn(() => url),
    mainFrame: { url, framesInSubtree: [{ origin: new URL(url || "about:blank").origin }] },
    session,
    isDestroyed: vi.fn(() => false),
    on: vi.fn(),
    once: vi.fn(),
    removeListener: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    send: vi.fn(),
    openDevTools: vi.fn(),
    findInPage: vi.fn(() => 1),
    stopFindInPage: vi.fn(),
    focus: vi.fn(function (this: unknown) { mocks.focused = this; }),
  };
}

function popup(target: string, referrer: string) {
  return {
    url: target,
    features: "width=500,height=300",
    referrer: { url: referrer, policy: "strict-origin-when-cross-origin" },
  } as never;
}

async function setup(product = "nuwax") {
  process.env.NUWAX_APP_IDENTIFIER = product;
  vi.resetModules();
  const { initWebviewPolicy } = await import("./webviewPolicy");
  initWebviewPolicy(() => null);
  const created = mocks.appOn.mock.calls.find(([name]) => name === "web-contents-created")?.[1];
  expect(created).toBeTypeOf("function");
  return created as (_event: unknown, contents: ReturnType<typeof fakeContents>) => void;
}

function attachedWebview(created: Awaited<ReturnType<typeof setup>>, source: string) {
  const host = fakeContents("window", "file:///app/index.html");
  const guest = fakeContents("webview", source);
  created({}, host);
  const attach = host.on.mock.calls.find(([name]) => name === "did-attach-webview")?.[1];
  expect(attach).toBeTypeOf("function");
  attach({}, guest);
  return guest;
}

function webviewPopupHandler(created: Awaited<ReturnType<typeof setup>>, source: string) {
  const guest = attachedWebview(created, source);
  return guest.setWindowOpenHandler.mock.lastCall?.[0] as (details: unknown) => {
    action: string;
    overrideBrowserWindowOptions?: { webPreferences: Record<string, unknown>; width: number; height: number };
  };
}

describe("meeting windows", () => {
  const pip = { url: "about:blank", frameName: "", disposition: "other", features: "", referrer: { url: business } };
  const named = { ...pip, frameName: "nuwax-im-meeting-window", disposition: "new-window", features: "popup=yes" };

  it("keeps the browser-owned document for meeting picture-in-picture and the named fallback", async () => {
    const handler = webviewPopupHandler(await setup(), business);
    expect(handler(pip)).toEqual({ action: "allow" });
    expect(handler(named)).toEqual({ action: "allow" });
    expect(mocks.createBrowserPage).not.toHaveBeenCalled();
  });

  it("denies unrelated blank popups and requests from untrusted sources or agent pages", async () => {
    const created = await setup();
    const handler = webviewPopupHandler(created, business);
    expect(handler({ ...named, frameName: "other-window" })).toEqual({ action: "deny" });
    expect(handler({ ...pip, referrer: { url: external } })).toEqual({ action: "deny" });
    expect(handler({ ...pip, referrer: { url: "" } })).toEqual({ action: "deny" });
    expect(webviewPopupHandler(created, external)(pip)).toEqual({ action: "deny" });
    mocks.isAgentOwnedPage.mockReturnValue(true);
    expect(handler(pip)).toEqual({ action: "deny" });
  });
});

beforeEach(async () => {
  mocks.findViews.length = 0;
  mocks.focused = null;
  mocks.owner = null;
  mocks.browserAvailable = true;
  mocks.createBrowserPage.mockReset();
  mocks.openExternal.mockClear();
  const { BrowserWindow } = await import("electron");
  mocks.createBrowserPage.mockImplementation(({ windowOptions }) => {
    const window = new BrowserWindow(windowOptions);
    return { window, contents: window.webContents, destroy: () => window.destroy(), hide: () => window.hide() };
  });
  settings.clear();
  settings.set("step1_config", { serverHost: business });
  mocks.appOn.mockClear();
  mocks.showMessageBoxSync.mockReset();
  mocks.defaultSession.on.mockClear();
  mocks.fromPartition.mockClear();
  mocks.partitionSessions.clear();
  mocks.popupWindows.length = 0;
  mocks.attachHostActivityBusinessWindow.mockClear();
  mocks.trustInitialBusinessNavigation.mockClear();
  mocks.notifyAgentBrowserNewWindow.mockClear();
  mocks.isAgentOwnedPage.mockReset().mockReturnValue(false);
});
afterEach(() => {
  vi.useRealTimers();
  if (originalProduct === undefined) delete process.env.NUWAX_APP_IDENTIFIER;
  else process.env.NUWAX_APP_IDENTIFIER = originalProduct;
});

describe("standalone page unload confirmation", () => {
  async function unloadWindow(url = `${external}/cashier`, mainWindow = false) {
    process.env.NUWAX_APP_IDENTIFIER = "nuwax";
    vi.resetModules();
    const contents = fakeContents("window", url);
    const win = { webContents: contents, isDestroyed: () => false };
    const { initWebviewPolicy } = await import("./webviewPolicy");
    initWebviewPolicy(() => mainWindow ? win as never : null);
    const created = mocks.appOn.mock.calls.find(([name]) => name === "browser-window-created")![1];
    created({}, win);
    const handler = contents.on.mock.calls.find(([name]) => name === "will-prevent-unload")![1];
    const event = { preventDefault: vi.fn() };
    return { win, event, unload: () => handler(event) };
  }

  it("lets a pending cashier close when the user chooses to leave", async () => {
    const { win, event, unload } = await unloadWindow();
    mocks.showMessageBoxSync.mockReturnValue(0);
    unload();
    expect(mocks.showMessageBoxSync).toHaveBeenCalledWith(win, expect.objectContaining({
      type: "question",
      buttons: ["Claw.Webview.leave", "Claw.Webview.stay"],
      defaultId: 1,
      cancelId: 1,
    }));
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  it("keeps the pending cashier open when the user stays or dismisses the dialog", async () => {
    const { event, unload } = await unloadWindow();
    mocks.showMessageBoxSync.mockReturnValue(1);
    unload();
    expect(mocks.showMessageBoxSync).toHaveBeenCalledOnce();
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it("also confirms unsaved work in a standalone business page", async () => {
    const { event, unload } = await unloadWindow(`${business}/editor`);
    mocks.showMessageBoxSync.mockReturnValue(1);
    unload();
    expect(mocks.showMessageBoxSync).toHaveBeenCalledOnce();
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it("preserves the main window close-to-tray policy", async () => {
    const { event, unload } = await unloadWindow(`${business}/home`, true);
    unload();
    expect(mocks.showMessageBoxSync).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it("does not take over shell or blank-page unload", async () => {
    for (const url of ["file:///app/index.html", "about:blank"]) {
      const { event, unload } = await unloadWindow(url);
      unload();
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
    expect(mocks.showMessageBoxSync).not.toHaveBeenCalled();
  });

  it("preserves the page if a native dialog cannot be shown", async () => {
    const { event, unload } = await unloadWindow();
    mocks.showMessageBoxSync.mockImplementation(() => { throw new Error("dialog unavailable"); });
    expect(unload).not.toThrow();
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it("keeps the community window lifecycle unchanged", async () => {
    await setup("nuwaclaw");
    expect(mocks.appOn.mock.calls.some(([name]) => name === "browser-window-created")).toBe(false);
  });
});

describe("window.open session boundary", () => {
  it.each(['/home', '/instant-message', '/agent/example'])("same-origin IM links use the custom tabbed browser without a referrer: %s", async (route) => {
    const handler = webviewPopupHandler(await setup(), `${business}/instant-message`) as (details: unknown) => import('electron').WindowOpenHandlerResponse;
    const result = handler(popup(`${business}${route}`, ''));
    result.createWindow!(result.overrideBrowserWindowOptions!);
    expect(mocks.createBrowserPage).toHaveBeenCalledWith(expect.objectContaining({initialUrl: `${business}${route}`, isolated: false}));
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it.each(['/repo/doc/saved-fixture', '/repo/share/saved-fixture'])("ordinary library popups retain their business session: %s", async (route) => {
    const handler = webviewPopupHandler(await setup(), `${business}/home`) as (details: unknown) => import('electron').WindowOpenHandlerResponse;
    const result = handler(popup(`${business}${route}`, ''));
    expect(result.action).toBe('allow');
    const contents = result.createWindow!(result.overrideBrowserWindowOptions!);
    expect(mocks.createBrowserPage).toHaveBeenCalledWith(expect.objectContaining({ initialUrl: `${business}${route}` }));
    expect(contents.session).toBe(mocks.defaultSession);
    expect(mocks.trustInitialBusinessNavigation).toHaveBeenCalledWith(contents, `${business}${route}`);
  });

  it.each(['available', 'disabled', 'failed'])('raw library GET uses a reader or authenticated fallback when %s', async (mode) => {
    const handler = webviewPopupHandler(await setup(), `${business}/home`) as (details: unknown) => import('electron').WindowOpenHandlerResponse;
    settings.set('nuwax.linkOpenMode', 'system');
    if (mode === 'disabled') mocks.createBrowserPage.mockReturnValueOnce(null);
    if (mode === 'failed') mocks.createBrowserPage.mockImplementationOnce(() => { throw new Error('fixture'); });
    const result = handler(popup(`${business}/repo/doc/raw`, business));
    const guest = fakeContents('window', 'about:blank');
    const contents = result.createWindow!({ ...result.overrideBrowserWindowOptions!, webContents: guest } as never);
    expect(mocks.createBrowserPage).toHaveBeenCalledWith(expect.objectContaining({ guest, initialUrl: `${business}/repo/doc/raw` }));
    expect(contents).toBe(guest);
    expect(contents.session).toBe(mocks.defaultSession);
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it('library GET and POST stay inside the client with system-browser preference', async () => {
    const handler = webviewPopupHandler(await setup(), `${business}/home`) as (details: unknown) => import('electron').WindowOpenHandlerResponse;
    settings.set('nuwax.linkOpenMode', 'system');
    const target = `${business}/repo/doc/saved-fixture`;
    expect(handler(popup(target, business)).action).toBe('allow');
    await Promise.resolve();
    expect(mocks.openExternal).not.toHaveBeenCalled();
    const post = handler({ ...(popup(target, business) as object), postBody: { data: [], contentType: 'application/x-www-form-urlencoded' } });
    expect(post.action).toBe('allow');
    post.createWindow!(post.overrideBrowserWindowOptions!);
    expect(mocks.createBrowserPage).toHaveBeenCalledWith(expect.objectContaining({ initialUrl: target, isolated: false }));
  });
  it.each(['available', 'disabled', 'failed'])('explicit business readers stay readable when browser is %s', async (mode) => {
    await setup();
    settings.set('nuwax.linkOpenMode', 'system');
    if (mode === 'disabled') mocks.createBrowserPage.mockReturnValueOnce(null);
    if (mode === 'failed') mocks.createBrowserPage.mockImplementationOnce(() => { throw new Error('fixture'); });
    const { createBusinessReadingPage } = await import('./webviewPolicy');
    const result = createBusinessReadingPage({ webPreferences: { session: mocks.defaultSession as never } }, `${business}/repo/doc/fixture`);
    expect(result.contents.session).toBe(mocks.defaultSession);
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it.each(['system', 'disabled'])("ordinary external links use the system browser when %s", async (mode) => {
    const handler = webviewPopupHandler(await setup(), `${business}/home`);
    if (mode === 'disabled') mocks.browserAvailable = false;
    else settings.set('nuwax.linkOpenMode', 'system');
    expect(handler(popup(`${external}/docs`, `${business}/home`)).action).toBe('deny');
    await Promise.resolve();
    expect(mocks.openExternal).toHaveBeenCalledWith(`${external}/docs`);
    expect(mocks.createBrowserPage).not.toHaveBeenCalled();
  });

  it('rejects credentials and non-web protocols before handing a URL to the OS', async () => {
    const handler = webviewPopupHandler(await setup(), `${business}/home`);
    settings.set('nuwax.linkOpenMode', 'system');
    for (const url of ['https://user:password@external.example/', 'file:///tmp/private', 'javascript:alert(1)']) expect(handler(popup(url, business)).action).toBe('deny');
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it('falls back without leaving a visible window when browser construction fails after the popup decision', async () => {
    const handler = webviewPopupHandler(await setup(), `${business}/home`) as (details: unknown) => import('electron').WindowOpenHandlerResponse;
    mocks.createBrowserPage.mockImplementationOnce(() => { throw new Error('view unavailable'); });
    const result = handler(popup(`${external}/docs`, business));
    expect(() => result.createWindow!(result.overrideBrowserWindowOptions!)).not.toThrow();
    await Promise.resolve();
    expect(mocks.openExternal).toHaveBeenCalledWith(`${external}/docs`);
    expect(mocks.popupWindows.at(-1)!.isDestroyed()).toBe(true);
    expect(mocks.popupWindows.at(-1)!.show).not.toHaveBeenCalled();
  });

  it('isolates payment descendants while ordinary POST pages use tabs, even with system-browser preference', async () => {
    const created = await setup();
    settings.set('nuwax.linkOpenMode', 'system');
    const opener = fakeContents('window', `${external}/cashier`);
    const { markDedicatedPage } = await import('./webviewPolicy');
    markDedicatedPage(opener as never); created({}, opener);
    const handler = opener.setWindowOpenHandler.mock.lastCall![0];
    for (const url of [`${external}/payment`, `${business}/repo/doc/payment-result`]) {
      const result = handler(popup(url, external));
      expect(result.action).toBe('allow');
      const child = result.createWindow(result.overrideBrowserWindowOptions);
      expect(mocks.createBrowserPage).toHaveBeenLastCalledWith(expect.objectContaining({initialUrl: url, isolated: true}));
      const {isDedicatedPage} = await import('./webviewPolicy');
      expect(isDedicatedPage(child)).toBe(true);
    }
    const ordinary = webviewPopupHandler(created, `${business}/home`);
    const post = ordinary({ ...(popup(`${external}/post`, business) as object), postBody: { data: [], contentType: 'application/x-www-form-urlencoded' } }) as import('electron').WindowOpenHandlerResponse;
    expect(post.action).toBe('allow');
    post.createWindow!(post.overrideBrowserWindowOptions!);
    expect(mocks.createBrowserPage).toHaveBeenLastCalledWith(expect.objectContaining({isolated: false}));
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it.each([false, true])('opener cleanup is page-scoped and only payment follows its opener (payment: %s)', async (payment) => {
    await setup();
    const {trackPopupWindow} = await import('./webviewPolicy');
    const {BrowserWindow} = await import('electron');
    const win = new BrowserWindow({});
    const contents = fakeContents('window', 'about:blank');
    const opener = fakeContents('window', `${business}/home`);
    const page = {destroy: vi.fn(), hide: vi.fn()};
    trackPopupWindow(win, opener as never, contents as never, {page, closeWithOpener: payment});
    const close = opener.once.mock.calls.find(([name]) => name === 'destroyed')?.[1];
    expect(Boolean(close)).toBe(payment);
    close?.();
    expect(page.destroy).toHaveBeenCalledTimes(payment ? 1 : 0);
    expect(win.destroy).not.toHaveBeenCalled();
  });

  it.each(['completed', 'cancelled', 'interrupted'])('an empty download cleans only its tab after %s', async (state) => {
    await setup();
    const {trackPopupWindow} = await import('./webviewPolicy');
    const {BrowserWindow} = await import('electron');
    const win = new BrowserWindow({});
    const contents = fakeContents('window', 'about:blank');
    const page = {destroy: vi.fn(), hide: vi.fn()};
    trackPopupWindow(win, undefined, contents as never, {page});
    const download = {getFilename: () => 'fixture.zip', getTotalBytes: () => 42, getSavePath: () => '/tmp/fixture.zip', on: vi.fn(), once: vi.fn()};
    const listener = mocks.defaultSession.on.mock.calls.find(([name]) => name === 'will-download')![1];
    listener({}, download, contents);
    expect(page.hide).toHaveBeenCalledOnce();
    download.once.mock.calls.find(([name]) => name === 'done')![1]({}, state);
    expect(page.destroy).toHaveBeenCalledOnce();
    expect(win.destroy).not.toHaveBeenCalled();
    expect(win.hide).not.toHaveBeenCalled();
  });
  it.each([
    ["webview", business],
    ["webview", external],
    ["window", business],
    ["window", external],
  ] as const)("%s popup to %s keeps native close controls even when the page requests no frame", async (type, target) => {
    const created = await setup();
    const opener = type === "webview"
      ? attachedWebview(created, `${business}/home`)
      : fakeContents("window", `${business}/home`);
    if (type === "window") created({}, opener);
    const handler = opener.setWindowOpenHandler.mock.lastCall![0];
    const result = handler({
      ...(popup(`${target}/cashier`, `${business}/home`) as object),
      features: "width=500,height=300,frame=no",
    });
    expect(result.overrideBrowserWindowOptions).toMatchObject({
      frame: true,
      titleBarStyle: "default",
      titleBarOverlay: false,
      closable: true,
    });
  });

  it.each([false, true])("only the window owner displays and focuses a loaded popup (browser toolbar: %s)", async (withToolbar) => {
    await setup();
    const { trackPopupWindow } = await import("./webviewPolicy");
    const contents = fakeContents("window", `${external}/slow`);
    const win = {
      webContents: withToolbar ? fakeContents("window", "file:///app/browser.html") : contents,
      isDestroyed: () => false,
      show: vi.fn(), focus: vi.fn(), destroy: vi.fn(), on: vi.fn(),
    };
    trackPopupWindow(win as never, undefined, contents as never);
    for (const event of ["did-navigate", "dom-ready", "did-finish-load"]) {
      for (const [name, listener] of contents.on.mock.calls)
        if (name === event) listener({}, `${external}/slow`);
    }
    expect(win.show).toHaveBeenCalledTimes(withToolbar ? 0 : 1);
    expect(win.focus).toHaveBeenCalledTimes(withToolbar ? 0 : 1);
  });

  it.each([business, external])("registers shared-session popup lifecycle for later business navigation: %s", async (target) => {
    const created = await setup();
    const opener = attachedWebview(created, `${business}/home`);
    const handler = opener.setWindowOpenHandler.mock.lastCall![0];
    const result = handler(popup(`${target}/agent`, `${business}/home`));
    const contents = result.createWindow(result.overrideBrowserWindowOptions);
    expect(contents.session).toBe(mocks.defaultSession);
    expect(mocks.attachHostActivityBusinessWindow).toHaveBeenCalledWith(mocks.popupWindows.at(-1));
  });

  it("trusted business webview opens trusted target with business session and bridge", async () => {
    const handler = webviewPopupHandler(await setup(), `${business}/home`);
    const result = handler(popup(`${business}/agent`, `${business}/home`));
    const options = result.overrideBrowserWindowOptions!;
    expect(result.action).toBe("allow");
    expect(options.width).toBe(1000);
    expect(options.height).toBe(600);
    expect(options.webPreferences.session).toBe(mocks.defaultSession);
    expect(options.webPreferences.partition).toBeUndefined();
    expect(options.webPreferences.preload).toMatch(/webviewPerfBridge\.js$/);
    expect(options.webPreferences.additionalArguments).toEqual(expect.arrayContaining([
      "--nuwax-host-product=nuwax",
    ]));
  });

  it("destroys trusted window.open popups when the business domain changes", async () => {
    const created = await setup();
    const guest = fakeContents("webview", `${business}/home`);
    created({}, guest);
    const didCreate = guest.on.mock.calls.find(([name]) => name === "did-create-window")?.[1] as
      ((win: unknown) => void) | undefined;
    expect(didCreate).toBeTypeOf("function");
    const businessDestroy = vi.fn();
    const externalDestroy = vi.fn();
    const fakeWindow = (session: unknown, destroy: ReturnType<typeof vi.fn>) => ({
      webContents: { session }, isDestroyed: () => false, destroy, on: vi.fn(),
    });
    didCreate!(fakeWindow(mocks.defaultSession, businessDestroy));
    didCreate!(fakeWindow({ isolated: true }, externalDestroy));

    const { destroyTrustedBusinessPopups } = await import("./webviewPolicy");
    destroyTrustedBusinessPopups();
    expect(businessDestroy).toHaveBeenCalledTimes(1);
    expect(externalDestroy).not.toHaveBeenCalled();
    expect(mocks.attachHostActivityBusinessWindow).toHaveBeenCalledOnce();
  });

  it.each([
    { source: business, referrer: business, target: external },
    { source: external, referrer: external, target: business },
    { source: business, referrer: external, target: business },
  ])("all HTTP popups share browser storage, with runtime document gating: $source -> $target", async ({ source, referrer, target }) => {
    const handler = webviewPopupHandler(await setup(), `${source}/home`);
    const result = handler(popup(`${target}/docs`, `${referrer}/home`));
    expect(result.action).toBe("allow");
    expect(result.overrideBrowserWindowOptions!.webPreferences).toMatchObject({
      session: mocks.defaultSession, contextIsolation: true, nodeIntegration: false, sandbox: true,
    });
    expect(result.overrideBrowserWindowOptions!.webPreferences.partition).toBeUndefined();
    expect(result.overrideBrowserWindowOptions!.webPreferences.preload).toMatch(/webviewPerfBridge\.js$/);
    expect(mocks.fromPartition).not.toHaveBeenCalled();
  });

  it.each([
    ["webview", "direct", "/"],
    ["window", "direct", "/repo/doc/fixture"],
    ["webview", "gateway", "/repo/doc/fixture"],
    ["window", "gateway", "/"],
  ] as const)("%s noreferrer business link keeps the logged-in session in %s mode: %s", async (type, mode, route) => {
    const created = await setup();
    const gateway = "http://127.0.0.1:46800";
    if (mode === "gateway") settings.set("nuwax.loopback", { enabled: true, origin: gateway });
    const source = mode === "gateway" ? gateway : business;
    const opener = type === "webview"
      ? attachedWebview(created, `${source}/instant-message`)
      : fakeContents(type, `${source}/instant-message`);
    if (type === "window") created({}, opener);
    const handler = opener.setWindowOpenHandler.mock.lastCall![0] as
      (details: unknown) => import("electron").WindowOpenHandlerResponse;
    const url = `${business}${route}`;
    const result = handler(popup(url, ""));
    expect(result.action).toBe("allow");
    expect(result.overrideBrowserWindowOptions?.webPreferences?.session).toBe(mocks.defaultSession);
    expect(result.overrideBrowserWindowOptions?.webPreferences?.partition).toBeUndefined();
    expect(result.overrideBrowserWindowOptions?.webPreferences?.preload).toMatch(/webviewPerfBridge\.js$/);
    const contents = result.createWindow!(result.overrideBrowserWindowOptions!);
    expect(mocks.trustInitialBusinessNavigation).toHaveBeenCalledWith(contents, url);
    const win = mocks.popupWindows.at(-1)!;
    expect(mocks.trustInitialBusinessNavigation.mock.invocationCallOrder[0])
      .toBeLessThan(win.loadURL.mock.invocationCallOrder[0]);
    expect(mocks.attachHostActivityBusinessWindow).toHaveBeenCalledWith(win);
  });

  it.each([external, "null"])("noreferrer business GET survives unrelated iframe origin %s", async (origin) => {
    const opener = attachedWebview(await setup(), `${business}/instant-message`);
    opener.mainFrame.framesInSubtree.push({ origin });
    const handler = opener.setWindowOpenHandler.mock.lastCall![0];
    const url = `${business}/repo/doc/fixture`;
    const result = handler(popup(url, ""));
    expect(result.action).toBe("allow");
    const contents = result.createWindow(result.overrideBrowserWindowOptions);
    expect(contents.session).toBe(mocks.defaultSession);
    expect(mocks.trustInitialBusinessNavigation).toHaveBeenCalledWith(contents, url);
  });

  it("admits trusted mirror iframe popup without requiring its origin to equal the top origin", async () => {
    const gateway = "http://127.0.0.1:46800";
    settings.set("nuwax.loopback", { enabled: true, origin: gateway });
    const handler = webviewPopupHandler(await setup(), `${gateway}/home`) as any;
    const result = handler(popup(`${business}/api/f/s3/fixture.zip`, `${business}/embed`));
    const contents = result.createWindow(result.overrideBrowserWindowOptions);
    expect(mocks.trustInitialBusinessNavigation).toHaveBeenCalledWith(contents, `${business}/api/f/s3/fixture.zip`);
  });

  it("allows noreferrer POST navigation without borrowing business authentication", async () => {
    const handler = webviewPopupHandler(await setup(), `${business}/home`) as any;
    const result = handler({
      ...popup(`${business}/repo/doc/fixture`, ""),
      postBody: { contentType: "application/x-www-form-urlencoded", data: [{ type: "rawData", bytes: Buffer.from("value=fixture") }] },
    });
    expect(result.action).toBe("allow");
    result.createWindow(result.overrideBrowserWindowOptions);
    expect(mocks.popupWindows.at(-1)!.webContents.session).toBe(mocks.defaultSession);
    expect(mocks.trustInitialBusinessNavigation).not.toHaveBeenCalled();
  });

  it("trusted standalone business window keeps bridge for trusted child", async () => {
    const created = await setup();
    const businessWindow = fakeContents("window", `${business}/home`);
    created({}, businessWindow);
    const handler = businessWindow.setWindowOpenHandler.mock.lastCall?.[0] as (details: unknown) => {
      overrideBrowserWindowOptions: { webPreferences: Record<string, unknown> };
    };
    const child = handler(popup(`${business}/agent`, `${business}/home`));
    expect(child.overrideBrowserWindowOptions.webPreferences.session).toBe(mocks.defaultSession);
    expect(child.overrideBrowserWindowOptions.webPreferences.preload).toMatch(/webviewPerfBridge\.js$/);
  });

  it("denies about:blank and preserves the community popup defaults", async () => {
    const created = await setup("nuwaclaw");
    const handler = webviewPopupHandler(created, `${external}/home`);
    expect(handler(popup("about:blank", `${external}/home`))).toEqual({ action: "deny" });
    const result = handler(popup(`${business}/agent`, `${external}/home`));
    expect(result.overrideBrowserWindowOptions?.webPreferences.partition).toBeUndefined();
    expect(result.overrideBrowserWindowOptions?.webPreferences.preload).toBeUndefined();
    const contents = fakeContents("window", `${external}/home`);
    created({}, contents);
    const didCreate = contents.on.mock.calls.find(([name]) => name === "did-create-window")?.[1];
    didCreate({ webContents: { session: mocks.defaultSession }, on: vi.fn() });
    expect(mocks.attachHostActivityBusinessWindow).not.toHaveBeenCalled();
  });
});

describe("ordinary web navigation", () => {
  it.each(["will-frame-navigate", "will-redirect"])("keeps arbitrary HTTP destinations in the original window for %s", async (eventName) => {
    const guest = attachedWebview(await setup(), `${business}/home`);
    const navigate = guest.on.mock.calls.find(([name]) => name === eventName)![1];
    for (const url of [`${external}/docs`, `${business}/agent`, "http://other.example/path"]) {
      const event = { url, isMainFrame: true, preventDefault: vi.fn() };
      navigate(event);
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
    expect(mocks.popupWindows).toHaveLength(0);
    const blocked = { url: "file:///tmp/local.html", isMainFrame: true, preventDefault: vi.fn() };
    navigate(blocked);
    expect(blocked.preventDefault).toHaveBeenCalledOnce();
  });

  it.each([business, external])("configures initial %s webviews with the shared session and a gated lightweight preload", async (origin) => {
    process.env.NUWAX_APP_IDENTIFIER = "nuwax";
    vi.resetModules();
    const { configureSharedWebview } = await import("./webviewPolicy");
    const preferences = { preload: "/sensitive/index.js", partition: "temporary" } as any;
    const params = { src: `${origin}/docs`, partition: "temporary" };
    expect(configureSharedWebview(preferences, params)).toBe(true);
    expect(preferences.session).toBe(mocks.defaultSession);
    expect(preferences.preload).toMatch(/webviewPerfBridge\.js$/);
    expect(preferences.partition).toBeUndefined();
    expect(params.partition).toBeUndefined();
    expect(preferences.additionalArguments).toContain("--nuwax-host-product=nuwax");
    expect(configureSharedWebview({}, { src: "file:///tmp/local.html" })).toBe(false);
    expect(mocks.fromPartition).not.toHaveBeenCalled();
  });
});

describe("download popup lifecycle", () => {
  function fire(contents: { on: ReturnType<typeof vi.fn> }, name: string, ...args: unknown[]) {
    const handler = contents.on.mock.calls.find(([event]) => event === name)?.[1];
    expect(handler).toBeTypeOf("function");
    handler(...args);
  }

  async function createPopup(target = business) {
    const handler = webviewPopupHandler(await setup(), `${business}/home`) as
      (details: unknown) => import("electron").WindowOpenHandlerResponse;
    const result = handler(popup(`${target}/file`, `${business}/home`));
    const contents = result.createWindow!(result.overrideBrowserWindowOptions!);
    return { result, contents, win: mocks.popupWindows.at(-1)! };
  }

  it("denies popups from agent-owned pages instead of mixing them into shared windows", async () => {
    const created = await setup();
    const guest = attachedWebview(created, `${business}/home`);
    mocks.isAgentOwnedPage.mockReturnValue(true);
    const handler = guest.setWindowOpenHandler.mock.lastCall?.[0] as (
      details: unknown,
    ) => import("electron").WindowOpenHandlerResponse;
    expect(handler(popup(`${business}/file`, `${business}/home`))).toEqual({
      action: "deny",
    });
    expect(mocks.createBrowserPage).not.toHaveBeenCalled();
    expect(mocks.notifyAgentBrowserNewWindow).not.toHaveBeenCalled();
  });

  it("revokes agent control when the authorized page creates a new in-app page", async () => {
    const created = await setup();
    const guest = attachedWebview(created, `${business}/home`);
    const handler = guest.setWindowOpenHandler.mock.lastCall?.[0] as (
      details: unknown,
    ) => import("electron").WindowOpenHandlerResponse;
    handler(popup(`${business}/file`, `${business}/home`));
    expect(mocks.notifyAgentBrowserNewWindow).toHaveBeenCalledWith(guest);
  });

  it("registers initial business authentication before loading a hidden popup", async () => {
    const { result, contents, win } = await createPopup();
    expect(result.overrideBrowserWindowOptions?.show).toBe(false);
    expect(mocks.trustInitialBusinessNavigation).toHaveBeenCalledWith(contents, `${business}/file`);
    expect(mocks.trustInitialBusinessNavigation.mock.invocationCallOrder[0])
      .toBeLessThan(win.loadURL.mock.invocationCallOrder[0]);
    expect(win.loadURL).toHaveBeenCalledWith(`${business}/file`, expect.objectContaining({
      httpReferrer: { url: `${business}/home`, policy: "strict-origin-when-cross-origin" },
    }));
    expect(mocks.attachHostActivityBusinessWindow).toHaveBeenCalledWith(win);
    expect(win.show).not.toHaveBeenCalled();
  });

  it("authenticates an admitted noreferrer business download", async () => {
    const handler = webviewPopupHandler(await setup(), `${business}/home`) as
      (details: unknown) => import("electron").WindowOpenHandlerResponse;
    const url = `${business}/api/f/s3/default/fixture.zip`;
    const result = handler(popup(url, ""));
    expect(result.action).toBe("allow");
    expect(result.overrideBrowserWindowOptions?.webPreferences?.session).toBe(mocks.defaultSession);
    expect(result.overrideBrowserWindowOptions?.webPreferences?.preload).toMatch(/webviewPerfBridge\.js$/);
    const contents = result.createWindow!(result.overrideBrowserWindowOptions!);
    expect(mocks.trustInitialBusinessNavigation).toHaveBeenCalledWith(contents, url);
  });

  it("keeps external noreferrer navigation in the shared session without an authentication marker", async () => {
    const handler = webviewPopupHandler(await setup(), `${business}/home`) as any;
    const result = handler(popup(`${external}/file.zip`, ""));
    expect(result.action).toBe("allow");
    result.createWindow(result.overrideBrowserWindowOptions);
    expect(mocks.popupWindows.at(-1)!.webContents.session).toBe(mocks.defaultSession);
    expect(mocks.trustInitialBusinessNavigation).not.toHaveBeenCalled();
  });

  it.each([external, "null"])("does not lend noreferrer file authentication with an iframe origin of %s", async (origin) => {
    const guest = attachedWebview(await setup(), `${business}/home`);
    guest.mainFrame.framesInSubtree.push({ origin });
    const handler = guest.setWindowOpenHandler.mock.lastCall![0];
    const result = handler(popup(`${business}/api/f/s3/fixture.zip`, ""));
    expect(result.action).toBe("allow");
    result.createWindow(result.overrideBrowserWindowOptions);
    expect(mocks.trustInitialBusinessNavigation).not.toHaveBeenCalled();
    expect(mocks.popupWindows.at(-1)!.webContents.session).toBe(mocks.defaultSession);
  });

  it.each([
    { opener: external, referrer: "", url: `${business}/api/f/s3/fixture.zip` },
    { opener: business, referrer: external, url: `${business}/api/f/s3/fixture.zip` },
    { opener: business, referrer: "", url: `${business}/api/other` },
    { opener: business, referrer: "", url: `${business}/api` },
  ])("does not lend download authentication outside its allowed source and path: $url", async (input) => {
    const handler = webviewPopupHandler(await setup(), `${input.opener}/home`) as
      (details: unknown) => import("electron").WindowOpenHandlerResponse;
    const result = handler(popup(input.url, input.referrer));
    if (result.createWindow) result.createWindow(result.overrideBrowserWindowOptions!);
    expect(mocks.trustInitialBusinessNavigation).not.toHaveBeenCalled();
    expect(mocks.popupWindows.at(-1)!.webContents.session).toBe(mocks.defaultSession);
  });

  it("preserves an existing Chromium guest without loading its URL twice", async () => {
    const { result } = await createPopup();
    const existing = { session: mocks.defaultSession, getURL: vi.fn(() => ""), on: vi.fn(), once: vi.fn(), removeListener: vi.fn() };
    const options = { ...result.overrideBrowserWindowOptions, webContents: existing };
    expect(result.createWindow!(options)).toBe(existing);
    expect(mocks.popupWindows.at(-1)!.loadURL).not.toHaveBeenCalled();
  });

  it.each([
    { contentType: "application/x-www-form-urlencoded", boundary: undefined },
    { contentType: "multipart/form-data", boundary: "fixture-boundary" },
  ])("preserves POST form headers for $contentType popup navigation", async (format) => {
    const handler = webviewPopupHandler(await setup(), `${business}/home`) as
      (details: unknown) => import("electron").WindowOpenHandlerResponse;
    const data = [{ type: "rawData", bytes: Buffer.from("fixture=value") }];
    const result = handler({
      ...popup(`${business}/file`, `${business}/home`),
      postBody: { ...format, data },
    });
    result.createWindow!(result.overrideBrowserWindowOptions!);
    expect(mocks.popupWindows.at(-1)!.loadURL).toHaveBeenCalledWith(`${business}/file`, {
      httpReferrer: { url: `${business}/home`, policy: "strict-origin-when-cross-origin" },
      postData: data,
      extraHeaders: `content-type: ${format.contentType}${
        format.boundary ? `; boundary=${format.boundary}` : ""
      }`,
    });
  });

  it.each(["completed", "cancelled", "interrupted"])("closes a download-only shared-session popup after %s", async (state) => {
    const { win } = await createPopup(external);
    expect(mocks.trustInitialBusinessNavigation).not.toHaveBeenCalled();
    const ses = win.webContents.session as { on: ReturnType<typeof vi.fn> };
    const item = { getFilename: () => "fixture.zip", getTotalBytes: () => 42, getSavePath: () => "/tmp/fixture.zip", on: vi.fn(), once: vi.fn() };
    fire(ses, "will-download", {}, item, win.webContents);
    fire(win.webContents, "did-fail-load", {}, -3, "ERR_ABORTED", `${external}/file`, true);
    expect(win.destroy).not.toHaveBeenCalled();
    item.once.mock.calls.find(([event]) => event === "done")![1]({}, state);
    expect(win.destroy).toHaveBeenCalledOnce();
    expect(win.show).not.toHaveBeenCalled();
  });

  it("shows committed HTML and retains it when a later download finishes", async () => {
    const { win } = await createPopup(external);
    win.webContents.getURL.mockReturnValue(`${external}/docs`);
    fire(win.webContents, "did-finish-load");
    expect(win.show).toHaveBeenCalledOnce();
    const item = { getFilename: () => "fixture.zip", getTotalBytes: () => 42, getSavePath: () => "/tmp/fixture.zip", on: vi.fn(), once: vi.fn() };
    fire(win.webContents.session as { on: ReturnType<typeof vi.fn> }, "will-download", {}, item, win.webContents);
    item.once.mock.calls.find(([event]) => event === "done")![1]({}, "completed");
    expect(win.destroy).not.toHaveBeenCalled();
  });

  it("retains committed HTML when its download finishes before slow subresources load", async () => {
    const { win } = await createPopup(external);
    fire(win.webContents, "dom-ready");
    expect(win.show).not.toHaveBeenCalled();
    win.webContents.getURL.mockReturnValue(`${external}/docs`);
    fire(win.webContents, "did-navigate", {}, `${external}/docs`);
    fire(win.webContents, "dom-ready");
    expect(win.show).toHaveBeenCalledOnce();
    const item = { getFilename: () => "fixture.zip", getTotalBytes: () => 42, getSavePath: () => "/tmp/fixture.zip", on: vi.fn(), once: vi.fn() };
    fire(win.webContents.session as { on: ReturnType<typeof vi.fn> }, "will-download", {}, item, win.webContents);
    item.once.mock.calls.find(([event]) => event === "done")![1]({}, "completed");
    expect(win.destroy).not.toHaveBeenCalled();
    fire(win.webContents, "did-finish-load");
    expect(win.show).toHaveBeenCalledOnce();
  });

  it("closes an empty failed page without creating a download", async () => {
    const { win } = await createPopup(external);
    fire(win.webContents, "did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", `${external}/file`, true);
    expect(win.destroy).toHaveBeenCalledOnce();
    expect(win.show).not.toHaveBeenCalled();
  });
});

describe("defaultSession permission origin boundary", () => {
  it("requires the top document and actual requesting frame to be current business origins", async () => {
    await setup();
    const request = mocks.defaultSession.setPermissionRequestHandler.mock.lastCall?.[0] as (
      contents: unknown, permission: string, callback: (allowed: boolean) => void,
      details: { requestingUrl: string },
    ) => void;
    const check = mocks.defaultSession.setPermissionCheckHandler.mock.lastCall?.[0] as (
      contents: unknown, permission: string, requestingOrigin: string,
      details: { isMainFrame: boolean; requestingUrl?: string; embeddingOrigin?: string },
    ) => boolean;
    const top = fakeContents("webview", `${business}/home`);
    const answer = vi.fn();
    request(top, "notifications", answer, { requestingUrl: `${business}/camera` });
    expect(answer).toHaveBeenLastCalledWith(true);
    request(top, "media", answer, { requestingUrl: `${external}/iframe` });
    expect(answer).toHaveBeenLastCalledWith(false);
    expect(check(top, "clipboard-read", business,
      { isMainFrame: true, requestingUrl: `${business}/home` })).toBe(true);
    expect(check(top, "clipboard-read", external,
      { isMainFrame: false, embeddingOrigin: business })).toBe(false);
    expect(check(top, "notifications", business,
      { isMainFrame: false, embeddingOrigin: external })).toBe(false);
    expect(check(fakeContents("webview", `${external}/docs`), "media", business,
      { isMainFrame: true })).toBe(false);
    expect(check(null, "media", business, { isMainFrame: true })).toBe(false);
    settings.set("step1_config", { serverHost: "https://new-business.example" });
    expect(check(top, "media", business, { isMainFrame: true })).toBe(false);
  });
});

describe("macOS business media authorization", () => {
  beforeEach(() => { vi.stubGlobal("process", Object.defineProperty(Object.create(process), "platform", { value: "darwin" })); mocks.askForMediaAccess.mockReset().mockResolvedValue(true); });
  afterEach(() => vi.unstubAllGlobals());

  it("requests only the selected devices and rejects a denied OS permission", async () => {
    await setup();
    const request = mocks.defaultSession.setPermissionRequestHandler.mock.lastCall![0];
    const top = fakeContents("webview", `${business}/home`);
    const answer = vi.fn();
    request(top, "media", answer, { requestingUrl: `${business}/home`, mediaTypes: ["audio"] });
    await vi.waitFor(() => expect(answer).toHaveBeenCalledWith(true));
    expect(mocks.askForMediaAccess).toHaveBeenCalledTimes(1);
    expect(mocks.askForMediaAccess).toHaveBeenCalledWith("microphone");
    mocks.askForMediaAccess.mockResolvedValueOnce(false);
    request(top, "media", answer, { requestingUrl: `${business}/home`, mediaTypes: ["video"] });
    await vi.waitFor(() => expect(answer).toHaveBeenLastCalledWith(false));
    expect(mocks.askForMediaAccess).toHaveBeenLastCalledWith("camera");
    request(top, "media", answer, { requestingUrl: `${external}/frame`, mediaTypes: ["audio"] });
    expect(mocks.askForMediaAccess).toHaveBeenCalledTimes(2);
    expect(answer).toHaveBeenLastCalledWith(false);
  });

  it("denies a request if the document navigates while the system dialog is open", async () => {
    await setup();
    let resolve!: (allowed: boolean) => void;
    mocks.askForMediaAccess.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const request = mocks.defaultSession.setPermissionRequestHandler.mock.lastCall![0];
    const top = fakeContents("webview", `${business}/home`);
    const answer = vi.fn();
    request(top, "media", answer, { requestingUrl: `${business}/home`, mediaTypes: ["video"] });
    top.getURL.mockReturnValue(`${external}/home`);
    resolve(true);
    await vi.waitFor(() => expect(answer).toHaveBeenCalledWith(false));
  });
});

describe("new task keyboard availability", () => {
  const input = (overrides: Record<string, unknown> = {}) => ({
    type: "keyDown", key: "n", control: true, meta: false, shift: false, alt: false,
    ...overrides,
  });
  const keyboard = (guest: ReturnType<typeof fakeContents>) =>
    guest.on.mock.calls.find(([name]) => name === "before-input-event")?.[1] as
      (event: { preventDefault: ReturnType<typeof vi.fn> }, input: unknown) => void;

  it.each([
    { control: true, meta: false, key: "n" },
    { control: false, meta: true, key: "N" },
  ])("reserves Ctrl/Cmd+N and forwards only when the guest menu is available", async (modifiers) => {
    const guest = attachedWebview(await setup(), `${business}/home`);
    const onInput = keyboard(guest);
    const event = { preventDefault: vi.fn() };
    onInput(event, input(modifiers));
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(guest.send).not.toHaveBeenCalled();
    const { setGuestNewTaskAvailable } = await import("../newTaskAvailability");
    setGuestNewTaskAvailable(guest as never, true);
    onInput(event, input(modifiers));
    expect(guest.send).toHaveBeenCalledWith("nuwax:host-command", { type: "new-task" });
    setGuestNewTaskAvailable(guest as never, false);
    onInput(event, input(modifiers));
    expect(guest.send).toHaveBeenCalledOnce();
    expect(event.preventDefault).toHaveBeenCalledTimes(3);
  });

  it("preserves modifier filtering and DevTools shortcuts", async () => {
    const guest = attachedWebview(await setup(), `${business}/home`);
    const onInput = keyboard(guest);
    const { setGuestNewTaskAvailable } = await import("../newTaskAvailability");
    setGuestNewTaskAvailable(guest as never, true);
    const event = { preventDefault: vi.fn() };
    for (const overrides of [
      { type: "keyUp" }, { shift: true }, { alt: true },
      { control: false }, { key: "m" },
    ]) onInput(event, input(overrides));
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(guest.send).not.toHaveBeenCalled();
    setGuestNewTaskAvailable(guest as never, false);
    onInput(event, input({ key: "I", shift: true }));
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(guest.openDevTools).toHaveBeenCalledOnce();
    expect(guest.send).not.toHaveBeenCalled();
  });

  it("keeps the community shortcut enabled by default", async () => {
    const guest = attachedWebview(await setup("nuwaclaw"), `${business}/home`);
    const event = { preventDefault: vi.fn() };
    keyboard(guest)(event, input());
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(guest.send).toHaveBeenCalledWith("nuwax:host-command", { type: "new-task" });
  });
});

describe("embedded webview find", () => {
  const input = (overrides: Record<string, unknown> = {}) => ({
    type: "keyDown", key: "f", control: true, meta: false, shift: false, alt: false,
    ...overrides,
  });
  const emit = (contents: { on: ReturnType<typeof vi.fn> }, name: string, ...args: unknown[]) => {
    for (const [, callback] of contents.on.mock.calls.filter(([event]) => event === name)) callback(...args);
  };
  const press = (contents: ReturnType<typeof fakeContents>, overrides: Record<string, unknown> = {}) => {
    const event = { preventDefault: vi.fn() };
    emit(contents, "before-input-event", event, input(overrides));
    return event;
  };
  async function fixture(open = true) {
    const created = await setup();
    const host = fakeContents("window", "file:///app/index.html");
    const guest = fakeContents("webview", `${external}/long-document`);
    const owner = {
      isDestroyed: vi.fn(() => false), isFocused: vi.fn(() => true), focus: vi.fn(),
      getContentSize: vi.fn(() => [1024, 768]),
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
      on: vi.fn(), removeListener: vi.fn(),
    };
    mocks.owner = owner;
    mocks.focused = guest;
    created({}, host);
    const attach = (target: ReturnType<typeof fakeContents>) => emit(host, "did-attach-webview", {}, target);
    attach(guest);
    if (open) { press(guest); await Promise.resolve(); }
    const bar = () => mocks.findViews.at(-1)!.webContents;
    const command = (type: string, text = "needle", event: unknown = { sender: bar(), senderFrame: bar().mainFrame }) => {
      emit(bar(), "ipc-message", event, "webview-find:command", { type, text });
    };
    return { guest, host, owner, attach, bar, command };
  }

  it.each([
    [{}, true], [{ key: "F", control: false, meta: true }, true],
    [{ shift: true }, false], [{ alt: true }, false],
    [{ control: false }, false], [{ type: "keyUp" }, false],
  ])("filters find shortcut modifiers %j", async (overrides, intercepted) => {
    const { guest } = await fixture(false);
    const event = press(guest, overrides);
    expect(event.preventDefault).toHaveBeenCalledTimes(intercepted ? 1 : 0);
    expect(mocks.findViews).toHaveLength(intercepted ? 1 : 0);
    expect(guest.send).not.toHaveBeenCalled();
    expect(guest.openDevTools).not.toHaveBeenCalled();
  });

  it("contains the sandboxed local UI in the owner window and refocuses/selects on repeat F", async () => {
    const { guest, owner, bar } = await fixture();
    expect(mocks.findViews[0].options).toMatchObject({ webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      preload: expect.stringContaining("preload/webviewFind.js"),
    } });
    expect(bar().getURL()).toMatch(/^data:text\/html/);
    expect(owner.contentView.addChildView).toHaveBeenCalledWith(mocks.findViews[0]);
    expect(mocks.findViews[0].setBounds).toHaveBeenCalledWith({ x: 612, y: 48, width: 400, height: 44 });
    expect(bar().focus).toHaveBeenCalledOnce();
    expect(bar().send).toHaveBeenCalledWith("webview-find:focus");
    press(guest);
    press(bar(), { control: false, meta: true, key: "F" });
    expect(mocks.findViews).toHaveLength(1);
    expect(bar().focus).toHaveBeenCalledTimes(3);
    expect(owner.focus).not.toHaveBeenCalled();
  });

  it("preserves the existing DevTools modifier policy without opening find", async () => {
    const { guest } = await fixture(false);
    expect(press(guest, { key: "I", shift: true, alt: true }).preventDefault).toHaveBeenCalledOnce();
    expect(guest.openDevTools).toHaveBeenCalledOnce();
    expect(press(guest, { key: "i" }).preventDefault).not.toHaveBeenCalled();
    expect(press(guest, { key: "I", shift: true, type: "keyUp" }).preventDefault).not.toHaveBeenCalled();
    expect(mocks.findViews).toHaveLength(0);
  });

  it("debounces input within 150ms and passes Electron's new-session/continuation and direction flags", async () => {
    vi.useFakeTimers();
    const { guest, command } = await fixture();
    command("input", "nee");
    vi.advanceTimersByTime(70);
    command("input");
    vi.advanceTimersByTime(99);
    expect(guest.findInPage).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(guest.findInPage).toHaveBeenLastCalledWith("needle", { findNext: true, forward: true });
    command("next");
    expect(guest.findInPage).toHaveBeenLastCalledWith("needle", { findNext: false, forward: true });
    command("previous");
    expect(guest.findInPage).toHaveBeenLastCalledWith("needle", { findNext: false, forward: false });
    command("input", "changed");
    command("previous", "changed");
    expect(guest.findInPage).toHaveBeenLastCalledWith("changed", { findNext: true, forward: false });
    vi.runOnlyPendingTimers();
    expect(guest.findInPage).toHaveBeenCalledTimes(4);
  });

  it("updates only matching request counts and clears on empty input", async () => {
    vi.useFakeTimers();
    const { guest, bar, command } = await fixture();
    guest.findInPage.mockReturnValue(23);
    command("next");
    emit(guest, "found-in-page", {}, { requestId: 23, matches: 4, activeMatchOrdinal: 2 });
    expect(bar().send).toHaveBeenLastCalledWith("webview-find:count", { matches: 4, activeMatchOrdinal: 2 });
    bar().send.mockClear();
    emit(guest, "found-in-page", {}, { requestId: 22, matches: 9, activeMatchOrdinal: 1 });
    expect(bar().send).not.toHaveBeenCalled();
    command("input", "");
    bar().send.mockClear();
    emit(guest, "found-in-page", {}, { requestId: 23, matches: 4, activeMatchOrdinal: 3 });
    expect(bar().send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(guest.stopFindInPage).toHaveBeenCalledWith("clearSelection");
    expect(bar().send).toHaveBeenLastCalledWith("webview-find:count", { matches: 0, activeMatchOrdinal: 0 });
  });

  it.each(["bar", "guest", "button"])("closes and clears highlights via %s, cancelling pending input", async (source) => {
    vi.useFakeTimers();
    const { guest, bar, owner, command } = await fixture();
    command("input");
    if (source === "button") command("close");
    else expect(press(source === "bar" ? bar() : guest, { key: "Escape", control: false }).preventDefault).toHaveBeenCalledOnce();
    expect(guest.stopFindInPage).toHaveBeenCalledOnce();
    expect(guest.stopFindInPage).toHaveBeenCalledWith("clearSelection");
    expect(owner.contentView.removeChildView).toHaveBeenCalledWith(mocks.findViews[0]);
    expect(bar().close).toHaveBeenCalledOnce();
    expect(guest.focus).toHaveBeenCalledOnce();
    expect(guest.removeListener).toHaveBeenCalledWith("found-in-page", expect.any(Function));
    vi.runOnlyPendingTimers();
    expect(guest.findInPage).not.toHaveBeenCalled();
  });

  it("rebinds the bar to the shortcut source when two webviews share a host", async () => {
    const { guest, attach, command, bar } = await fixture();
    const oldBar = bar();
    command("next");
    const second = fakeContents("webview", `${business}/other-document`);
    attach(second);
    mocks.focused = second;
    press(second);
    await Promise.resolve();
    expect(oldBar.close).toHaveBeenCalledOnce();
    expect(guest.stopFindInPage).toHaveBeenCalledWith("clearSelection");
    command("next", "second");
    expect(second.findInPage).toHaveBeenCalledWith("second", { findNext: true, forward: true });
    expect(guest.findInPage).toHaveBeenCalledTimes(1);
  });

  it("keeps focus transitions between bar and target, and dismisses when focus reaches the host", async () => {
    vi.useFakeTimers();
    const { guest, host, bar } = await fixture();
    emit(guest, "blur"); // focus was transferred into our bar
    vi.runOnlyPendingTimers();
    expect(bar().close).not.toHaveBeenCalled();
    mocks.focused = guest;
    emit(bar(), "blur");
    vi.runOnlyPendingTimers();
    expect(bar().close).not.toHaveBeenCalled();
    mocks.focused = host;
    emit(host, "focus");
    vi.runOnlyPendingTimers();
    expect(bar().close).toHaveBeenCalledOnce();
    expect(guest.focus).not.toHaveBeenCalled();
  });

  it("cleans up after target destruction without calling destroyed webContents", async () => {
    vi.useFakeTimers();
    const { guest, bar, command } = await fixture();
    command("input");
    guest.isDestroyed.mockReturnValue(true);
    emit(guest, "destroyed");
    vi.runOnlyPendingTimers();
    expect(bar().close).toHaveBeenCalledOnce();
    expect(guest.stopFindInPage).not.toHaveBeenCalled();
    expect(guest.findInPage).not.toHaveBeenCalled();
    expect(guest.focus).not.toHaveBeenCalled();
  });

  it.each(["blur", "hide", "closed"])("cleans up on owner %s without bringing it forward", async (event) => {
    const { guest, owner, bar } = await fixture();
    emit(owner, event);
    expect(bar().close).toHaveBeenCalledOnce();
    expect(guest.stopFindInPage).toHaveBeenCalledWith("clearSelection");
    expect(guest.focus).not.toHaveBeenCalled();
    expect(owner.focus).not.toHaveBeenCalled();
  });

  it("rejects other frames, remote contents and invalid commands", async () => {
    const { guest, bar, command } = await fixture();
    command("next", "needle", { sender: guest, senderFrame: guest.mainFrame });
    command("next", "needle", { sender: bar(), senderFrame: { url: bar().getURL() } });
    command("next", "x".repeat(4097));
    command("unknown");
    expect(guest.findInPage).not.toHaveBeenCalled();
    command("next");
    expect(guest.findInPage).toHaveBeenCalledOnce();
  });
});
