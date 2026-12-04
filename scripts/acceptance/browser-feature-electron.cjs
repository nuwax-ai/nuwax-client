/** Real Electron compatibility check for the adapted upstream WebContentsView. */
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const client = path.resolve(
  __dirname,
  "../../nuwa-electron-shell/crates/agent-electron-client",
);
if (!process.versions.electron) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nuwax-browser-check-"));
  try {
    require(path.join(client, "node_modules/esbuild")).buildSync({
      entryPoints: {
        pageView: path.join(
          client,
          "src/main/features/browser/vendor/pageView.ts",
        ),
        windows: path.join(client, "src/main/features/browser/windows.ts"),
        publicWebUrl: path.join(client, "src/shared/utils/publicWebUrl.ts"),
      },
      outdir: dir,
      outExtension: { ".js": ".cjs" },
      bundle: true,
      platform: "node",
      external: ["electron"],
      alias: { "@shared": path.join(client, "src/shared") },
    });
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    require("node:child_process").execFileSync(
      require(path.join(client, "node_modules/electron")),
      [__filename, dir],
      {
        env,
        stdio: "inherit",
        timeout: process.env.NUWAX_BROWSER_SHOW ? 180000 : 45000,
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
} else {
  const { app, BrowserWindow, session, clipboard, Menu, shell } = require("electron");
  const assert = require("node:assert/strict");
  const http = require("node:http");
  const { once } = require("node:events");
  const dir = process.argv[2];
  process.on("uncaughtException", (error) => {
    console.error(error);
    app.exit(1);
  });
  app.setPath("userData", path.join(dir, "profile"));
  app
    .whenReady()
    .then(async () => {
      const { PageView } = require(path.join(dir, "pageView.cjs"));
      let releaseFirstDocument;
      let firstDocumentHeld = false;
      let firstDocumentRequested;
      let pendingRetryRequests = 0;
      let cacheableResourceRequests = 0;
      let reloadCacheControl;
      const firstRequest = new Promise((resolve) => {
        firstDocumentRequested = resolve;
      });
      const server = http.createServer((req, res) => {
        res.setHeader("content-type", "text/html");
        if (req.url === "/payment-post") {
          let body = "";
          req.on("data", (chunk) => { body += chunk; });
          req.on("end", () => res.end(`<title>Payment POST</title><p id="receipt">${req.method}:${body}</p>`));
          return;
        }
        if (req.url === "/find-fixture") {
          res.end('<title>Find fixture</title><input id="pageInput" value="editable"><p>needle one</p><p>needle two</p><p>needle three</p><iframe src="/find-frame"></iframe>');
          return;
        }
        if (req.url === "/find-frame") {
          res.end('<input id="frameInput" value="nested editable"><p>needle four</p>');
          return;
        }
        if (req.url === "/company/") {
          res.end('<title>Company fixture</title><a id="relative" href="about">About</a>');
          return;
        }
        if (req.url === "/company/about") {
          res.end('<title>About fixture</title><a id="missing" href="missing">Missing page</a>');
          return;
        }
        if (req.url === "/company/missing") {
          res.statusCode = 404;
          res.end('<title>404 fixture</title><p>Missing page fixture</p>');
          return;
        }
        if (req.url === "/pending-retry" && ++pendingRetryRequests === 1)
          return;
        if (req.url === "/pending-close") return;
        if (req.url === "/reload-fixture.js") {
          res.setHeader("content-type", "text/javascript");
          res.setHeader("cache-control", "public, max-age=3600");
          res.end(`window.cacheableResourceVersion = ${++cacheableResourceRequests}`);
          return;
        }
        if (req.url === "/toolbar-next") {
          reloadCacheControl = req.headers["cache-control"];
          res.end('<title>/toolbar-next</title><p>Browser compatibility /toolbar-next</p><script src="/reload-fixture.js"></script>');
          return;
        }
        if (req.url === "/toolbar-page" && !releaseFirstDocument) {
          firstDocumentHeld = true;
          releaseFirstDocument = () => {
            firstDocumentHeld = false;
            res.end(
              `<title>${req.url}</title><p>Browser compatibility ${req.url}</p>`,
            );
          };
          firstDocumentRequested();
          return;
        }
        res.end(
          `<title>${req.url}</title><p>Browser compatibility ${req.url}</p>`,
        );
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const origin = `http://127.0.0.1:${server.address().port}`;
      const win = new BrowserWindow({
        show: false,
        width: 1000,
        height: 720,
        webPreferences: { sandbox: true },
      });
      const page = new PageView(win, {
        webPreferences: {
          session: session.defaultSession,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      try {
        await page.webContents.loadURL(origin + "/first");
        await page.webContents.loadURL(origin + "/second");
        assert.equal(page.webContents.navigationHistory.canGoBack(), true);
        const back = once(page.webContents, "did-finish-load");
        page.webContents.navigationHistory.goBack();
        await back;
        assert.equal(page.webContents.getURL(), origin + "/first");
        const reload = once(page.webContents, "did-finish-load");
        page.webContents.reload();
        await reload;
        let child;
        page.webContents.setWindowOpenHandler(() => ({
          action: "allow",
          createWindow: (options) => {
            child = new PageView(win, {
              webContents: options.webContents,
              webPreferences: options.webPreferences,
            });
            return child.webContents;
          },
        }));
        const loaded = new Promise((resolve) => {
          const timer = setInterval(() => {
            if (
              child &&
              child.webContents.getURL() === origin + "/child" &&
              !child.webContents.isLoading()
            ) {
              clearInterval(timer);
              resolve();
            }
          }, 20);
        });
        await page.webContents.executeJavaScript(
          `window.open(${JSON.stringify(origin + "/child")}); void 0`,
        );
        await loaded;
        assert.equal(child.webContents.opener !== null, true);
        const childGone = once(child.webContents, "destroyed");
        child.destroy();
        await childGone;
        const pageGone = once(page.webContents, "destroyed");
        page.destroy();
        await pageGone;
        const { createBrowserWindows } = require(path.join(dir, "windows.cjs"));
        const { publicWebUrl } = require(path.join(dir, "publicWebUrl.cjs"));
        const { pathToFileURL } = require("node:url");
        const messages = JSON.parse(
          fs.readFileSync(
            path.join(client, "src/shared/locales/zh-CN.json"),
            "utf8",
          ),
        );
        let hostDark = false;
        const controller = createBrowserWindows({
          settings: { read: (key) => key === 'step1_config' ? {serverHost:'https://business.example'} : key === 'nuwax.loopback' ? {origin} : 'light' },
          windows: {
            getMain: () => win,
            isDarkMode: () => hostDark,
            toExternalUrl: (value) => publicWebUrl(value, { businessOrigin: 'https://business.example', gatewayOrigin: origin }),
          },
          translate: (key) => messages[key],
          log: console,
        });
        const openManaged = (extra = {}) =>
          controller.open({
            isolated: true,
            windowOptions: {
              width: 1100,
              height: 740,
              webPreferences: {
                session: session.defaultSession,
                contextIsolation: true,
                sandbox: true,
                nodeIntegration: false,
              },
            },
            toolbarUrl: process.env.NUWAX_BROWSER_DEV_URL ||
              pathToFileURL(path.join(client, "dist/browser.html")).href,
            preloadPath: path.join(client, "dist/preload/browserWindow.js"),
            ...extra,
          });
        const openedAt = performance.now();
        const managed = openManaged();
        let shownAt;
        const nativeShow = managed.window.show.bind(managed.window);
        managed.window.show = () => {
          shownAt ??= performance.now();
          if (process.env.NUWAX_BROWSER_SHOW) nativeShow();
        };
        const waitFor = async (condition, timeoutMs = 5000) => {
          const deadline = Date.now() + timeoutMs;
          while (!(await condition())) {
            assert.ok(Date.now() < deadline, "browser state did not settle");
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        };
        const toolbarReady = once(
          managed.window.webContents,
          "did-finish-load",
        );
        const documentLoaded = managed.contents.loadURL(
          origin + "/toolbar-page",
        );
        await Promise.all([toolbarReady, firstRequest]);
        const toolbarReadyAt = performance.now();
        await waitFor(() => shownAt !== undefined, 1500);
        assert.equal(
          firstDocumentHeld,
          true,
          "window must show before the server sends its first response",
        );
        const pending = await managed.window.webContents.executeJavaScript(
          "window.browserWindow.getState()",
        );
        assert.equal(pending.initialLoading, true);
        assert.equal(
          managed.window.contentView.children
            .find((view) => view.webContents === managed.contents)
            .getVisible(),
          false,
        );
        assert.equal(
          await managed.window.webContents.executeJavaScript(
            "!document.getElementById('loadingState').hidden",
          ),
          true,
        );
        console.log(
          JSON.stringify({
            firstWindowMs: Math.round(shownAt - openedAt),
            toolbarReadyMs: Math.round(toolbarReadyAt - openedAt),
            shownBeforeResponse: true,
          }),
        );
        if (process.env.NUWAX_BROWSER_SHOW)
          await new Promise((resolve) =>
            setTimeout(
              resolve,
              process.env.NUWAX_BROWSER_SHOW === "opening" ? 30000 : 8000,
            ),
          );
        releaseFirstDocument();
        await documentLoaded;
        const command = (cmd) =>
          managed.window.webContents.executeJavaScript(
            `window.browserWindow.command(${JSON.stringify(cmd)})`,
          );
        const getState = () =>
          managed.window.webContents.executeJavaScript(
            "window.browserWindow.getState()",
          );
        const click = async (id) => {
          const point = await managed.window.webContents
            .executeJavaScript(`(() => {
            const el = document.getElementById(${JSON.stringify(id)});
            const rect = el.getBoundingClientRect();
            if (!rect.width || !rect.height) throw new Error('Control is hidden');
            return {x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2)};
          })()`);
          for (const type of ["mouseDown", "mouseUp"])
            managed.window.webContents.sendInputEvent({
              type,
              ...point,
              button: "left",
              clickCount: 1,
            });
        };
        const bounds = () =>
          managed.window.contentView.children
            .find((view) => view.webContents === managed.contents)
            .getBounds();
        assert.equal((await getState()).url, origin + "/toolbar-page");
        assert.equal((await getState()).initialLoading, false);
        assert.equal(
          await managed.window.webContents.executeJavaScript(
            "getComputedStyle(document.getElementById('toolbar')).display",
          ),
          "flex",
          "toolbar CSS must be applied in both Vite dev and packaged builds",
        );
        const toolbarCsp = await managed.window.webContents.executeJavaScript(
          "document.querySelector('meta[http-equiv=\"Content-Security-Policy\"]').content",
        );
        assert.ok(toolbarCsp.includes("script-src 'self';"));
        assert.ok(!toolbarCsp.includes("'unsafe-inline'"));
        assert.equal(
          toolbarCsp.includes("'nonce-"),
          new URL(managed.window.webContents.getURL()).protocol !== "file:",
        );
        const navigation = (target = managed.window) => target.webContents.executeJavaScript(`({
          visible: !document.getElementById('navigation').hidden,
          back: !document.getElementById('back').disabled,
          forward: !document.getElementById('forward').disabled,
        })`);
        assert.deepEqual(await navigation(), { visible: false, back: false, forward: false });
        assert.equal(
          managed.window.contentView.children
            .find((view) => view.webContents === managed.contents)
            .getVisible(),
          true,
        );
        assert.equal(
          await managed.contents.executeJavaScript(
            "typeof window.browserWindow",
          ),
          "undefined",
        );
        // The new early window must support stop/retry and close even before
        // its first document exists. reload() alone would reload about:blank.
        const pendingPage = openManaged();
        pendingPage.window.show = () => {};
        const pendingToolbar = once(
          pendingPage.window.webContents,
          "did-finish-load",
        );
        const pendingLoad = pendingPage.contents
          .loadURL(origin + "/pending-retry")
          .catch(() => {});
        await pendingToolbar;
        await waitFor(() => pendingRetryRequests === 1);
        const pendingCommand = (cmd) =>
          pendingPage.window.webContents.executeJavaScript(
            `window.browserWindow.command(${JSON.stringify(cmd)})`,
          );
        await pendingCommand({ type: "stop" });
        await pendingLoad;
        await waitFor(() => !pendingPage.contents.isLoading());
        await pendingCommand({ type: "reload" });
        await waitFor(
          () =>
            pendingPage.contents.getURL() === origin + "/pending-retry" &&
            !pendingPage.contents.isLoading(),
        );
        assert.equal(pendingRetryRequests, 2);
        pendingPage.window.destroy();
        const closingPage = openManaged();
        closingPage.window.show = () => {};
        const closingToolbar = once(
          closingPage.window.webContents,
          "did-finish-load",
        );
        const closingLoad = closingPage.contents
          .loadURL(origin + "/pending-close")
          .catch(() => {});
        await closingToolbar;
        const closedWhileLoading = once(closingPage.contents, "destroyed");
        closingPage.window.close();
        await closedWhileLoading;
        await closingLoad;
        assert.equal(closingPage.window.isDestroyed(), true);
        // Native page views sit above the local renderer: URL UI must reserve
        // real view bounds instead of opening an obscured modal/backdrop.
        await managed.contents.loadURL(origin + "/toolbar-next");
        await waitFor(async () => (await navigation()).back);
        assert.deepEqual(await navigation(), { visible: true, back: true, forward: false });
        if (process.env.NUWAX_BROWSER_SCREENSHOT)
          fs.writeFileSync(
            process.env.NUWAX_BROWSER_SCREENSHOT.replace(/\.png$/, "-history-navigation.png"),
            (await managed.window.capturePage({x: 0, y: 0, width: 1100, height: 48})).toPNG(),
          );
        await click("location");
        await waitFor(async () => (await getState()).addressOpen);
        assert.equal(bounds().y, 90);
        assert.equal(
          await managed.window.webContents.executeJavaScript(
            "document.querySelector(':modal') === null",
          ),
          true,
        );
        await click("back");
        await waitFor(
          () => managed.contents.getURL() === origin + "/toolbar-page",
        );
        await waitFor(async () => !(await getState()).loading);
        assert.deepEqual(await navigation(), { visible: true, back: false, forward: true });
        await click("forward");
        await waitFor(
          () => managed.contents.getURL() === origin + "/toolbar-next",
        );
        await waitFor(async () => !(await getState()).loading);
        assert.deepEqual(await navigation(), { visible: true, back: true, forward: false });
        // A second page must own its history; another page's available back
        // entry cannot make these controls appear or navigate that other page.
        const isolatedPage = openManaged();
        isolatedPage.window.show = () => {};
        const isolatedToolbar = once(isolatedPage.window.webContents, "did-finish-load");
        await isolatedPage.contents.loadURL(origin + "/isolated-history-a");
        await isolatedToolbar;
        await waitFor(async () => (await isolatedPage.window.webContents.executeJavaScript(
          "window.browserWindow.getState()",
        )).initialLoading === false);
        assert.deepEqual(await navigation(isolatedPage.window), { visible: false, back: false, forward: false });
        await isolatedPage.contents.loadURL(origin + "/isolated-history-b");
        await waitFor(async () => (await navigation(isolatedPage.window)).back);
        await isolatedPage.window.webContents.executeJavaScript(
          "window.browserWindow.command({type: 'back'})",
        );
        await waitFor(() => isolatedPage.contents.getURL() === origin + "/isolated-history-a");
        await waitFor(async () => (await navigation(isolatedPage.window)).forward);
        assert.equal(managed.contents.getURL(), origin + "/toolbar-next");
        assert.deepEqual(await navigation(), { visible: true, back: true, forward: false });
        await isolatedPage.window.webContents.executeJavaScript(
          "window.browserWindow.command({type: 'forward'})",
        );
        await waitFor(() => isolatedPage.contents.getURL() === origin + "/isolated-history-b");
        assert.equal(managed.contents.getURL(), origin + "/toolbar-next");
        isolatedPage.window.destroy();
        console.log("PASS page history: conditional navigation controls and independent back/forward stacks");
        let copied, menu, menuPosition;
        const toastView = () => managed.window.contentView.children
          .find((view) => view.webContents?.getURL().startsWith("data:text/html;charset=utf-8,"));
        const assertCentered = (view) => {
          const [width, height] = managed.window.getContentSize();
          const rect = view.getBounds();
          assert.ok(Math.abs(rect.x + rect.width / 2 - width / 2) <= 0.5);
          assert.ok(Math.abs(rect.y + rect.height / 2 - height / 2) <= 0.5);
          assert.ok(rect.y >= bounds().y);
          assert.equal(managed.window.contentView.children.at(-1), view);
        };
        const expectToast = async (key, success = true) => {
          let view;
          await waitFor(async () => {
            view = toastView();
            return view?.getVisible() && await view.webContents.executeJavaScript(
              "document.querySelector('#toast span').textContent",
            ) === messages[key];
          });
          assertCentered(view);
          assert.equal(await view.webContents.executeJavaScript("!!document.querySelector('#toast svg')"), success);
          const textWidths = await view.webContents.executeJavaScript(`(() => {
            const text = document.querySelector('#toast span');
            return { full: text.scrollWidth, visible: text.clientWidth };
          })()`);
          assert.ok(
            textWidths.full <= textWidths.visible,
            `Toast text needs ${textWidths.full}px but has ${textWidths.visible}px`,
          );
          return view;
        };
        const writeText = clipboard.writeText;
        const buildMenu = Menu.buildFromTemplate;
        try {
          // Exercise real renderer input/IPC without changing the user's clipboard
          // or leaving a blocking native menu in an unattended run.
          clipboard.writeText = (text) => {
            copied = text;
          };
          Menu.buildFromTemplate = (template) => ({
            popup: (position) => {
              menu = template;
              menuPosition = position;
            },
          });
          await click("copyLink");
          await waitFor(() => typeof copied === "string");
          assert.equal(copied, "https://business.example/toolbar-next");
          const firstToast = await expectToast("Claw.Browser.copyDone");
          const originalSize = managed.window.getSize();
          managed.window.setSize(originalSize[0] - 40, originalSize[1] - 20);
          assertCentered(firstToast);
          managed.window.setSize(...originalSize);
          if (process.env.NUWAX_BROWSER_SCREENSHOT)
            fs.writeFileSync(
              process.env.NUWAX_BROWSER_SCREENSHOT.replace(/\.png$/, "-copy-toast.png"),
              (await firstToast.webContents.capturePage()).toPNG(),
            );
          await click("menu");
          await waitFor(() => menu);
          assert.equal(
            menu.some((item) => item.label === messages["Claw.Browser.copy"]),
            true,
          );
          assert.equal(menuPosition.y, 48);
          assert.equal(menuPosition.x, await managed.window.webContents.executeJavaScript(
            "Math.round(document.getElementById('pageIdentity').getBoundingClientRect().x)",
          ));
          const reloadIndex = menu.findIndex((item) => item.label === messages["Claw.Browser.reload"]);
          assert.ok(reloadIndex >= 0);
          const forceReload = menu[reloadIndex + 1];
          assert.equal(forceReload.label, messages["Claw.ContextMenu.forceReload"]);
          const oldVersion = await managed.contents.executeJavaScript("window.cacheableResourceVersion");
          const reloaded = once(managed.contents, "did-finish-load");
          forceReload.click();
          await reloaded;
          assert.equal(managed.contents.getURL(), origin + "/toolbar-next");
          assert.equal(reloadCacheControl, "no-cache");
          assert.ok(await managed.contents.executeJavaScript("window.cacheableResourceVersion") > oldVersion);
          assert.equal((await getState()).canGoBack, true);
          menu.find((item) => item.label === messages["Claw.Browser.copy"]).click();
          assert.ok(!managed.window.contentView.children.includes(firstToast));
          await expectToast("Claw.Browser.copyDone");
          clipboard.writeText = () => { throw new Error("Clipboard unavailable"); };
          await click("copyLink");
          await expectToast("Claw.Browser.copyFailed", false);
          await waitFor(() => !toastView());
          await click("pin");
          await expectToast("Claw.Browser.pinDone");
          assert.equal(managed.window.isAlwaysOnTop(), true);
          menu = undefined;
          await click("menu");
          await waitFor(() => menu);
          menu.find((item) => item.label === messages["Claw.Browser.unpin"]).click();
          await expectToast("Claw.Browser.unpinDone");
          assert.equal(managed.window.isAlwaysOnTop(), false);
        } finally {
          clipboard.writeText = writeText;
          Menu.buildFromTemplate = buildMenu;
        }
        await click("closeAddress");
        await waitFor(async () => !(await getState()).addressOpen);
        assert.equal(bounds().y, 48);
        await click("location");
        await waitFor(async () => (await getState()).addressOpen);
        managed.window.webContents.sendInputEvent({
          type: "keyDown",
          keyCode: "Escape",
        });
        await waitFor(async () => !(await getState()).addressOpen);
        // Check right-hand control layout at the supported minimum width on
        // both non-mac render paths; native OS behavior still needs OS testing.
        const state = await getState();
        managed.window.setSize(800, 600);
        for (const platform of ["win32", "linux"]) {
          managed.window.webContents.send("browser-window:changed", {
            ...state,
            platform,
          });
          await waitFor(() =>
            managed.window.webContents.executeJavaScript(
              `document.body.dataset.platform === ${JSON.stringify(platform)}`,
            ),
          );
          assert.equal(
            await managed.window.webContents.executeJavaScript(`(() => {
            const controls = document.getElementById('windowControls').getBoundingClientRect();
            const actions = document.getElementById('pageActions').getBoundingClientRect();
            const capsule = document.getElementById('pageIdentity').getBoundingClientRect();
            return controls.width === 120 && controls.height === 48 && controls.right === innerWidth && actions.right <= controls.left && capsule.right <= actions.left;
          })()`),
            true,
          );
        }
        managed.window.setSize(1100, 740);
        await getState();
        await command({ type: "zoom-in" });
        assert.equal((await getState()).zoom, 110);
        await command({ type: "zoom-reset" });
        assert.equal((await getState()).zoom, 100);
        await command({ type: "find-open" });
        await command({ type: "address-open" });
        assert.equal(bounds().y, 132);
        await command({ type: "address-close" });
        assert.equal(bounds().y, 90);
        const found = once(managed.contents, "found-in-page");
        await command({ type: "find", text: "Browser" });
        await found;
        assert.equal((await getState()).matches, 1);
        await command({ type: "find-close" });
        assert.equal(bounds().y, 48);
        // Exercise actual Chromium keyboard/input behavior, including iframe
        // focus. IPC-only find commands cannot establish shortcut usability.
        await managed.contents.loadURL(origin + "/find-fixture");
        const shortcut = (contents, keyCode, modifiers = []) => {
          contents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
          contents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
        };
        for (const modifier of ["meta", "control"]) {
          await managed.contents.executeJavaScript("document.querySelector('iframe').contentDocument.getElementById('frameInput').focus()");
          managed.contents.focus();
          shortcut(managed.contents, "f", [modifier]);
          await waitFor(async () => (await getState()).finding);
          await waitFor(() => managed.window.webContents.executeJavaScript("document.hasFocus() && document.activeElement.id === 'query'"));
          await managed.window.webContents.insertText("needle");
          await waitFor(async () => (await getState()).matches === 4);
          const initialMatch = (await getState()).activeMatch;
          assert.ok(initialMatch >= 1 && initialMatch <= 4);
          const nextMatch = initialMatch % 4 + 1;
          await click("next");
          await waitFor(async () => (await getState()).activeMatch === nextMatch);
          await click("previous");
          await waitFor(async () => (await getState()).activeMatch === initialMatch);
          await managed.window.webContents.executeJavaScript("document.getElementById('query').focus()");
          shortcut(managed.window.webContents, "Enter");
          await waitFor(async () => (await getState()).activeMatch === nextMatch);
          shortcut(managed.window.webContents, "Enter", ["shift"]);
          await waitFor(async () => (await getState()).activeMatch === initialMatch);
          await command({ type: "address-open" });
          await waitFor(() => managed.window.webContents.executeJavaScript("document.activeElement.id === 'url'"));
          shortcut(managed.window.webContents, "f", [modifier]);
          await waitFor(() => managed.window.webContents.executeJavaScript("document.activeElement.id === 'query'"));
          assert.equal((await getState()).matches, 4, 'refocusing find must preserve results');
          await command({ type: "address-close" });
          shortcut(managed.window.webContents, "Escape");
          await waitFor(async () => !(await getState()).finding);
          assert.equal((await getState()).matches, 0);
          assert.equal(bounds().y, 48);
          console.log(`PASS ${modifier}+F: iframe input focus, 4 matches, next/previous, Enter/Shift+Enter, repeated shortcut from address input, Esc`);
        }
        await managed.contents.loadURL(origin + "/company/");
        await managed.contents.executeJavaScript("document.getElementById('relative').click()", true);
        await waitFor(() => managed.contents.getURL() === origin + "/company/about" && !managed.contents.isLoading());
        await managed.contents.executeJavaScript("document.getElementById('missing').click()", true);
        await waitFor(() => managed.contents.getTitle() === "404 fixture" && !managed.contents.isLoading());
        assert.equal((await getState()).url, origin + "/company/missing");
        assert.equal((await getState()).canGoBack, true);
        await click("back");
        await waitFor(() => managed.contents.getURL() === origin + "/company/about" && !managed.contents.isLoading());
        await click("back");
        await waitFor(() => managed.contents.getURL() === origin + "/company/" && !managed.contents.isLoading());
        await click("forward");
        await waitFor(() => managed.contents.getURL() === origin + "/company/about" && !managed.contents.isLoading());
        console.log("PASS relative navigation: /company/ → about → missing (HTTP 404) → back twice → forward");
        let handedOff;
        const realOpenExternal = shell.openExternal;
        shell.openExternal = async (url) => { handedOff = url; };
        try {
          assert.equal(await command({type:'external'}), true);
          assert.equal(handedOff, 'https://business.example/company/about');
          console.log('PASS external reader command maps private gateway to business origin without cookies or tokens');
        } finally { shell.openExternal = realOpenExternal; }
        assert.equal(await command({ type: "unknown" }), false);
        if (process.env.NUWAX_BROWSER_SCREENSHOT)
          fs.writeFileSync(
            process.env.NUWAX_BROWSER_SCREENSHOT,
            (await managed.window.capturePage()).toPNG(),
          );
        if (
          process.env.NUWAX_BROWSER_SHOW &&
          process.env.NUWAX_BROWSER_SHOW !== "opening"
        ) {
          managed.window.show();
          managed.window.focus();
          console.log(
            JSON.stringify({
              inspection: true,
              pid: process.pid,
              title: managed.window.getTitle(),
            }),
          );
          await new Promise((resolve) => setTimeout(resolve, 120000));
        }
        await managed.contents.executeJavaScript(
          "window.onbeforeunload = () => false; void 0",
        );
        const prevented = once(managed.contents, "will-prevent-unload");
        await command({ type: "window-close" });
        await prevented;
        assert.equal(managed.window.isDestroyed(), false);
        await managed.contents.executeJavaScript(
          "window.onbeforeunload = null",
        );
        const gone = once(managed.contents, "destroyed");
        await command({ type: "window-close" });
        await gone;

        // Ordinary links share a window while every tab owns its native page,
        // history/find state and close lifecycle. Exercise the rendered strip.
        const firstTab = openManaged({ isolated: false });
        firstTab.window.show = () => {};
        await Promise.all([
          once(firstTab.window.webContents, "did-finish-load"),
          firstTab.contents.loadURL(origin + "/first"),
        ]);
        await firstTab.contents.loadURL(origin + "/find-fixture");
        const tabState = () => firstTab.window.webContents.executeJavaScript("window.browserWindow.getState()");
        const tabCommand = (cmd) => firstTab.window.webContents.executeJavaScript(`window.browserWindow.command(${JSON.stringify(cmd)})`);
        const clickTabControl = async (selector) => {
          const point = await firstTab.window.webContents.executeJavaScript(`(() => {
            const node = document.querySelector(${JSON.stringify(selector)});
            node.scrollIntoView({block: 'nearest', inline: 'nearest'});
            const r = node.getBoundingClientRect();
            return {x: Math.round(${selector.endsWith('.selectTab') ? 'r.right - 8' : 'r.x + r.width / 2'}), y: Math.round(r.y + r.height / 2)};
          })()`);
          firstTab.window.webContents.sendInputEvent({type: "mouseMove", ...point});
          for (const type of ["mouseDown", "mouseUp"])
            firstTab.window.webContents.sendInputEvent({type, ...point, button: "left", clickCount: 1});
        };
        await tabCommand({ type: "find-open" });
        await tabCommand({ type: "find", text: "needle" });
        await waitFor(async () => (await tabState()).matches === 4);
        const secondTab = openManaged({ isolated: false });
        assert.equal(firstTab.window, secondTab.window);
        assert.notEqual(firstTab.contents, secondTab.contents);
        await secondTab.contents.loadURL(origin + "/second");
        await waitFor(async () => (await tabState()).tabs.length === 2);
        assert.equal((await tabState()).activeTabId, secondTab.contents.id);
        assert.equal((await tabState()).finding, false);
        const hoverState = () => firstTab.window.webContents.executeJavaScript(`(() => {
          const tab = document.querySelector('.browserTab');
          const close = tab.querySelector('.closeTab');
          const icon = tab.querySelector('.tabIcon');
          const c = close.getBoundingClientRect(), i = icon.getBoundingClientRect();
          return {close: getComputedStyle(close).opacity, icon: getComputedStyle(icon).opacity,
            background: getComputedStyle(tab).backgroundColor,
            replacesIcon: Math.abs(c.x + c.width / 2 - i.x - i.width / 2) <= 2};
        })()`);
        firstTab.window.webContents.sendInputEvent({type: "mouseMove", x: 5, y: 100});
        await waitFor(async () => (await hoverState()).close === "0");
        assert.equal((await hoverState()).icon, "1");
        const idleTabBackground = (await hoverState()).background;
        assert.equal(await firstTab.window.webContents.executeJavaScript("getComputedStyle(document.getElementById('reload')).opacity"), "0");
        const idleBounds = await firstTab.window.webContents.executeJavaScript(`(() => {
          const rect = node => { const r = node.getBoundingClientRect(); return [r.x, r.width]; };
          return [rect(document.getElementById('pageIdentity')), rect(document.querySelector('.browserTab')),
            rect(document.getElementById('title')), rect(document.getElementById('menu'))];
        })()`);
        const tabHoverPoint = await firstTab.window.webContents.executeJavaScript(`(() => {
          const r = document.querySelector('.browserTab').getBoundingClientRect();
          return {x: Math.round(r.x + 20), y: Math.round(r.y + r.height / 2)};
        })()`);
        firstTab.window.webContents.sendInputEvent({type: "mouseMove", ...tabHoverPoint});
        await waitFor(async () => (await hoverState()).close === "1");
        assert.equal((await hoverState()).icon, "0");
        assert.equal((await hoverState()).replacesIcon, true);
        await waitFor(async () => (await hoverState()).background !== idleTabBackground);
        const activeHoverPoint = await firstTab.window.webContents.executeJavaScript(`(() => {
          const r = document.getElementById('pageIdentity').getBoundingClientRect();
          return {x: Math.round(r.x + 60), y: Math.round(r.y + r.height / 2)};
        })()`);
        firstTab.window.webContents.sendInputEvent({type: "mouseMove", ...activeHoverPoint});
        await waitFor(() => firstTab.window.webContents.executeJavaScript("getComputedStyle(document.getElementById('reload')).opacity === '1'"));
        assert.deepEqual(await firstTab.window.webContents.executeJavaScript(`(() => {
          const rect = node => { const r = node.getBoundingClientRect(); return [r.x, r.width]; };
          return [rect(document.getElementById('pageIdentity')), rect(document.querySelector('.browserTab')),
            rect(document.getElementById('title')), rect(document.getElementById('menu'))];
        })()`), idleBounds, "hover must not move or resize tabs, title, or menu");
        assert.equal(await firstTab.window.webContents.executeJavaScript("getComputedStyle(document.getElementById('pageIcon')).opacity"), "0");
        for (const dark of [true, false]) {
          hostDark = dark;
          controller.refresh();
          await waitFor(() => firstTab.window.webContents.executeJavaScript(`document.body.classList.contains('dark') === ${dark}`));
          assert.equal(await firstTab.window.webContents.executeJavaScript(`getComputedStyle(document.getElementById('pageIdentity')).backgroundColor !== getComputedStyle(document.getElementById('toolbar')).backgroundColor`), true);
        }
        firstTab.window.webContents.sendInputEvent({type: "mouseMove", x: 5, y: 100});
        await waitFor(() => firstTab.window.webContents.executeJavaScript("getComputedStyle(document.getElementById('reload')).opacity === '0'"));
        assert.equal(await firstTab.window.webContents.executeJavaScript(`(() => {
          const inactive = document.querySelector('.browserTab').getBoundingClientRect();
          const active = document.getElementById('pageIdentity').getBoundingClientRect();
          return inactive.width === 200 && active.width === 200;
        })()`), true, "active and inactive tabs keep the same width with long titles");
        assert.deepEqual(await navigation(firstTab.window), {visible: false, back: false, forward: false});
        await firstTab.contents.executeJavaScript("document.title = '<img src=x onerror=alert(1)>'; void 0");
        await waitFor(() => firstTab.window.webContents.executeJavaScript(
          `document.querySelector('[data-tab-id="${firstTab.contents.id}"] .tabTitle')?.textContent === '<img src=x onerror=alert(1)>'`,
        ));
        assert.equal(await firstTab.window.webContents.executeJavaScript("document.querySelector('#tabs img') === null"), true);
        await clickTabControl(`[data-tab-id="${firstTab.contents.id}"] .selectTab`);
        await waitFor(async () => (await tabState()).activeTabId === firstTab.contents.id);
        assert.equal((await tabState()).findText, "needle");
        assert.equal((await tabState()).matches, 4);
        assert.equal(await firstTab.window.webContents.executeJavaScript("document.getElementById('query').value"), "needle");
        assert.equal((await tabState()).canGoBack, true);
        const viewVisible = (tab) => tab.window.contentView.children.find((view) => view.webContents === tab.contents).getVisible();
        assert.equal(viewVisible(firstTab), true);
        assert.equal(viewVisible(secondTab), false);
        await tabCommand({type: "back"});
        await waitFor(() => firstTab.contents.getURL() === origin + "/first" && !firstTab.contents.isLoading());
        assert.equal(secondTab.contents.getURL(), origin + "/second");

        const otherOrigin = http.createServer((_req, res) => res.end("<title>Other origin</title><p>Other origin</p>"));
        otherOrigin.listen(0, "127.0.0.1");
        await once(otherOrigin, "listening");
        try {
          const thirdTab = openManaged({isolated: false});
          assert.equal(thirdTab.window, firstTab.window);
          await thirdTab.contents.loadURL(`http://127.0.0.1:${otherOrigin.address().port}/third`);
          assert.equal((await tabState()).tabs.length, 3);
          const secondGone = once(secondTab.contents, "destroyed");
          await clickTabControl(`[data-tab-id="${secondTab.contents.id}"] .closeTab`);
          await secondGone;
          assert.equal(firstTab.window.isDestroyed(), false);
          assert.equal(firstTab.contents.isDestroyed(), false);
          assert.equal((await tabState()).activeTabId, thirdTab.contents.id);
          thirdTab.hide();
          assert.equal((await tabState()).activeTabId, firstTab.contents.id);
          assert.equal(viewVisible(firstTab), true);
          thirdTab.destroy();
          assert.equal(firstTab.window.isDestroyed(), false);
        } finally {
          otherOrigin.close();
          otherOrigin.closeAllConnections();
        }

        const crowdedTabs = Array.from({length: 9}, () => openManaged({isolated: false}));
        await Promise.all(crowdedTabs.map((tab, i) => tab.contents.loadURL(origin + `/crowded-${i}`)));
        firstTab.window.setSize(800, 600);
        await waitFor(() => firstTab.window.webContents.executeJavaScript(`(() => {
          const tabs = document.querySelectorAll('.browserTab');
          const strip = document.getElementById('tabs').getBoundingClientRect();
          const actions = document.getElementById('pageActions').getBoundingClientRect();
          const container = document.getElementById('tabs');
          return tabs.length === 9 && [...tabs].every(node => node.getBoundingClientRect().width === 200) &&
            container.scrollWidth > container.clientWidth && strip.right <= actions.left;
        })()`));
        assert.equal((await hoverState()).replacesIcon, true, "tab close must still replace its icon");
        for (const tab of crowdedTabs) tab.destroy();
        firstTab.window.setSize(1100, 740);
        assert.equal((await tabState()).tabs.length, 1);

        // Adopt Chromium's form popup rather than recreating a GET navigation:
        // preserve its POST body, shared cookies, opener and payment callback.
        await session.defaultSession.cookies.set({url: origin, name: "fixture", value: "shared"});
        let payment;
        firstTab.contents.setWindowOpenHandler(() => ({action: "allow", createWindow: (options) => {
          payment = openManaged({isolated: true, guest: options.webContents, windowOptions: options});
          payment.window.show = () => {};
          return payment.contents;
        }}));
        await firstTab.contents.executeJavaScript(`(() => {
          window.paymentResult = null;
          window.addEventListener('message', event => { window.paymentResult = event.data; });
          const form = document.createElement('form');
          form.method = 'POST'; form.target = '_blank'; form.rel = 'opener'; form.action = ${JSON.stringify(origin + "/payment-post")};
          const input = document.createElement('input'); input.name = 'order'; input.value = 'fixture'; form.append(input);
          document.body.append(form); form.submit();
        })()`, true);
        await waitFor(() => payment && !payment.contents.isLoading() && payment.contents.getURL() === origin + "/payment-post");
        assert.notEqual(payment.window, firstTab.window);
        assert.equal(payment.contents.session, firstTab.contents.session);
        assert.equal(await payment.contents.executeJavaScript("document.getElementById('receipt').textContent"), "POST:order=fixture");
        assert.equal(await payment.contents.executeJavaScript("document.cookie.includes('fixture=shared')"), true);
        assert.equal(await payment.contents.executeJavaScript("Boolean(window.opener)"), true);
        await waitFor(() => payment.window.webContents.executeJavaScript("Boolean(window.browserWindow)"));
        assert.equal(await tabCommand({type: "tab-activate", id: payment.contents.id}), false);
        assert.equal(await tabCommand({type: "tab-close", id: payment.contents.id}), false);
        const otherPayment = openManaged({isolated: true});
        otherPayment.window.show = () => {};
        assert.notEqual(otherPayment.window, payment.window);
        assert.notEqual(otherPayment.window, firstTab.window);
        otherPayment.destroy();
        await payment.contents.executeJavaScript("opener.postMessage('payment-complete', '*'); void 0");
        await waitFor(() => firstTab.contents.executeJavaScript("window.paymentResult === 'payment-complete'"));
        const paymentGone = once(payment.contents, "destroyed");
        await payment.contents.executeJavaScript("window.close(); void 0").catch(() => {});
        await paymentGone;
        assert.equal(payment.window.isDestroyed(), true);
        assert.equal(firstTab.window.isDestroyed(), false);
        await firstTab.contents.executeJavaScript("window.onbeforeunload = () => false; void 0");
        const tabPrevented = once(firstTab.contents, "will-prevent-unload");
        await tabCommand({type: "tab-close", id: firstTab.contents.id});
        await tabPrevented;
        assert.equal(firstTab.contents.isDestroyed(), false);
        await firstTab.contents.executeJavaScript("window.onbeforeunload = null");
        const lastTabGone = once(firstTab.contents, "destroyed");
        await clickTabControl("#closeTab");
        await lastTabGone;
        assert.equal(firstTab.window.isDestroyed(), true);
        console.log("PASS shared tabs: same/cross-origin reuse, rendered switch/close, safe titles, history/find isolation, page-only download cleanup; payment: separate windows, original POST/cookies/opener/callback/close");
        controller.dispose();
        console.log(
          JSON.stringify({
            passed: true,
            electron: process.versions.electron,
            checks: [
              "load",
              "show toolbar before delayed first response",
              "stop/retry and close before first response",
              "history",
              "navigation visibility and per-page history isolation",
              "reload and menu force reload (main document + cached subresource)",
              "popup guest adoption/opener",
              "dispose",
              "built toolbar/preload IPC",
              "remote page isolation",
              "zoom",
              "native pin and unpin with centered feedback",
              "URL row + mouse navigation/copy/menu + Escape",
              "centered copy toast above the page, resize, repeated copies, failure and automatic dismissal",
              "Windows/Linux toolbar layout at 800px (renderer only)",
              "find",
              "close preserves beforeunload cancellation",
              "close",
              "shared tabs and isolated payment windows with POST/opener/callback",
            ],
          }),
        );
      } finally {
        for (const owned of BrowserWindow.getAllWindows()) owned.destroy();
        server.close();
        server.closeAllConnections();
        app.quit();
      }
    })
    .catch((error) => {
      console.error(error);
      app.exit(1);
    });
}
