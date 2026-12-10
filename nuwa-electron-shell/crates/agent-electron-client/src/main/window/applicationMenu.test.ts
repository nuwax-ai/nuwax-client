import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MenuItemConstructorOptions } from "electron";

vi.mock("electron", () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getLocale: () => "en-US",
  },
}));
vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: vi.fn() },
}));

import { initI18n, onMainLangChanged, setMainLang, t } from "../services/i18n";
import { bindCaptureMenuShortcuts, buildMacApplicationMenu, type ApplicationMenuActions } from "./applicationMenu";

function makeActions(): ApplicationMenuActions {
  return {
    about: vi.fn(), checkUpdate: vi.fn(), settings: vi.fn(),
    newTask: vi.fn(), search: vi.fn(), modifyWorkspace: vi.fn(),
    openWorkspace: vi.fn(), edit: vi.fn(), reload: vi.fn(),
    back: vi.fn(), forward: vi.fn(), close: vi.fn(), openLogs: vi.fn(),
  };
}

function children(item: MenuItemConstructorOptions): MenuItemConstructorOptions[] {
  return item.submenu as MenuItemConstructorOptions[];
}

function labels(template: MenuItemConstructorOptions[]): string[] {
  return template.flatMap((item) => [
    ...(item.label ? [item.label] : []),
    ...children(item).flatMap((child) => child.label ? [child.label] : []),
  ]);
}

describe("macOS 原生菜单语言与动作", () => {
  const unsubscribers: Array<() => void> = [];

  beforeEach(() => {
    initI18n();
    setMainLang("zh-cn");
  });
  afterEach(() => {
    unsubscribers.splice(0).forEach((unsubscribe) => unsubscribe());
  });

  it.each([
    ["en-US", ["Nuwax", "File", "Edit", "View", "Window", "Help"], "About Nuwax", "Quit Nuwax"],
    ["zh-CN", ["Nuwax", "文件", "编辑", "视图", "窗口", "帮助"], "关于 Nuwax", "退出 Nuwax"],
    ["zh-TW", ["Nuwax", "檔案", "編輯", "顯示方式", "視窗", "輔助說明"], "關於 Nuwax", "結束 Nuwax"],
    ["zh-HK", ["Nuwax", "檔案", "編輯", "檢視", "視窗", "說明"], "關於 Nuwax", "結束 Nuwax"],
  ])("%s 使用原生菜单文案", (lang, titles, about, quit) => {
    setMainLang(lang as string);
    const template = buildMacApplicationMenu(t, "Nuwax", makeActions());
    expect(template.map((item) => item.label)).toEqual(titles);
    expect(children(template[0])[0].label).toBe(about);
    expect(children(template[0]).at(-1)?.label).toBe(quit);
    expect(labels(template)).toHaveLength(34);
    expect(labels(template).some((label) => /Claw\.|\([AFEWH]\)/.test(label))).toBe(false);
  });

  it("英文菜单所有入口都有英文文案", () => {
    setMainLang("en-US");
    expect(labels(buildMacApplicationMenu(t, "Nuwax", makeActions()))).toEqual([
      "Nuwax", "About Nuwax", "Check for Updates…", "Settings…", "Services",
      "Hide Nuwax", "Hide Others", "Show All", "Quit Nuwax", "File", "New Task",
      "Search", "Change Workspace Directory…", "Open Workspace Directory", "Edit",
      "Undo", "Redo", "Cut", "Copy", "Paste", "Select All", "View", "Reload Page",
      "Enter Full Screen", "Toggle Developer Tools", "Window", "Back", "Forward",
      "Minimize", "Zoom", "Close Window", "Bring All to Front", "Help", "Open Logs Directory",
    ]);
  });

  it.each([undefined, true])("新建任务可用状态 %s 保留菜单和快捷键", (newTaskAvailable) => {
    const actions = makeActions();
    const template = buildMacApplicationMenu(t, "Nuwax", actions, { newTaskAvailable });
    const newTask = children(template[1])[0];
    expect(newTask.label).toBe("新建任务");
    expect(newTask.accelerator).toBe("CmdOrCtrl+N");
    newTask.click?.({} as never, {} as never, {} as never);
    expect(actions.newTask).toHaveBeenCalledOnce();
  });

  it("新建任务隐藏时移除菜单及 accelerator，其他菜单和动作不变", () => {
    const actions = makeActions();
    const visible = buildMacApplicationMenu(t, "Nuwax", actions, { newTaskAvailable: true });
    const hidden = buildMacApplicationMenu(t, "Nuwax", actions, { newTaskAvailable: false });
    const file = children(hidden[1]);
    expect(file).toEqual(children(visible[1]).slice(1));
    expect(labels(hidden)).not.toContain("新建任务");
    expect(hidden.flatMap(children).some((item) => item.accelerator === "CmdOrCtrl+N")).toBe(false);
    for (const index of [0, 2, 3, 4, 5]) {
      expect(JSON.parse(JSON.stringify(hidden[index])))
        .toEqual(JSON.parse(JSON.stringify(visible[index])));
    }
    file.filter((item) => item.type !== "separator")
      .forEach((item) => item.click?.({} as never, {} as never, {} as never));
    expect(actions.search).toHaveBeenCalledOnce();
    expect(actions.modifyWorkspace).toHaveBeenCalledOnce();
    expect(actions.openWorkspace).toHaveBeenCalledOnce();
    expect(actions.newTask).not.toHaveBeenCalled();
  });

  it("语言切换即时重建菜单，同语种同步不重建、不调用动作", () => {
    const actions = makeActions();
    const rendered: MenuItemConstructorOptions[][] = [];
    const renderMenu = () => rendered.push(buildMacApplicationMenu(t, "Nuwax", actions));
    renderMenu();
    unsubscribers.push(onMainLangChanged(renderMenu));
    for (const lang of ["en-US", "en-us", "zh-TW", "zh-HK", "zh-CN"]) {
      setMainLang(lang);
    }
    expect(rendered.map((menu) => menu[1].label)).toEqual(["文件", "File", "檔案", "檔案", "文件"]);
    expect(rendered.map((menu) => menu[5].label)).toEqual(["帮助", "Help", "輔助說明", "說明", "帮助"]);
    Object.values(actions).forEach((action) => expect(action).not.toHaveBeenCalled());
  });

  it("保留窗口 roles、编辑路由和各菜单动作", () => {
    const actions = makeActions();
    const template = buildMacApplicationMenu(t, "Nuwax", actions);
    const click = (item: MenuItemConstructorOptions) => item.click?.({} as never, {} as never, {} as never);
    const appMenu = children(template[0]);
    const file = children(template[1]);
    const edit = children(template[2]);
    const view = children(template[3]);
    const window = children(template[4]);
    expect(appMenu.filter((item) => item.role).map((item) => item.role))
      .toEqual(["services", "hide", "hideOthers", "unhide", "quit"]);
    expect(view.filter((item) => item.role).map((item) => item.role))
      .toEqual(["togglefullscreen", "toggleDevTools"]);
    expect(window.filter((item) => item.role).map((item) => item.role))
      .toEqual(["minimize", "zoom", "front"]);
    // Cmd+W 不能再用原生 close role：浏览器窗口要按页签关闭。
    expect(window[5]).toMatchObject({ label: "关闭窗口", accelerator: "CmdOrCtrl+W" });
    expect(window[5].role).toBeUndefined();
    expect(edit.filter((item) => item.type !== "separator").map((item) => item.accelerator))
      .toEqual(["CmdOrCtrl+Z", "Shift+CmdOrCtrl+Z", "CmdOrCtrl+X", "CmdOrCtrl+C", "CmdOrCtrl+V", "CmdOrCtrl+A"]);
    expect(edit.some((item) => item.role)).toBe(false);
    edit.filter((item) => item.type !== "separator").forEach(click);
    expect(vi.mocked(actions.edit).mock.calls.map(([action]) => action))
      .toEqual(["undo", "redo", "cut", "copy", "paste", "selectAll"]);
    expect([appMenu[3], file[0], file[1], view[0], window[0], window[1]].map((item) => item.accelerator))
      .toEqual(["CmdOrCtrl+,", "CmdOrCtrl+N", "CmdOrCtrl+K", "CmdOrCtrl+R", "CmdOrCtrl+[", "CmdOrCtrl+]"]);
    [appMenu[0], appMenu[1], appMenu[3], file[0], file[1], file[3], file[4], view[0], window[0], window[1], window[5], children(template[5])[0]].forEach(click);
    Object.entries(actions).filter(([name]) => name !== "edit")
      .forEach(([, action]) => expect(action).toHaveBeenCalledOnce());
  });

  it.each([
    ["zh-CN", "截图与录屏", "截图", "开始录制"],
    ["en-US", "Screenshot and recording", "Screenshot", "Record"],
    ["zh-TW", "截圖與錄屏", "截圖", "開始錄製"],
    ["zh-HK", "截圖與錄屏", "截圖", "開始錄製"],
  ])("%s 原生捕获菜单使用对应语言并送入统一动作", (lang, title, screenshot, record) => {
    setMainLang(lang);
    const capture = vi.fn();
    const template = buildMacApplicationMenu(t, "Nuwax", { ...makeActions(), capture }, { captureAvailable: true });
    const menu = template.find((item) => item.label === title)!;
    expect(menu).toBeDefined();
    const commands = children(menu).filter((item) => item.type !== "separator");
    expect(commands.map((item) => item.label)).toEqual([screenshot, `${record} · MP4`, `${record} · GIF`]);
    commands.forEach((item) => item.click?.({} as never, {} as never, {} as never));
    expect(capture.mock.calls).toEqual([["screenshot", "menu"], ["mp4", "menu"], ["gif", "menu"]]);
    expect(commands.map((item) => item.accelerator)).toEqual(["CmdOrCtrl+Shift+A", "CmdOrCtrl+Shift+R", undefined]);
    const accelerators = template.flatMap(children).map((item) => item.accelerator).filter(Boolean);
    expect(new Set(accelerators).size).toBe(accelerators.length);
  });

  it("应用菜单展示捕获入口及当前配置的 macOS 快捷键", () => {
    const capture = vi.fn();
    const template = buildMacApplicationMenu(t, "Nuwax", { ...makeActions(), capture }, { captureAvailable: true });
    const menu = template.find((item) => item.label === "截图与录屏")!;
    expect(menu.visible).toBe(true);
    expect(template.filter((item) => item.visible !== false).map((item) => item.label)).toContain("截图与录屏");
    const commands = children(menu).filter((item) => item.type !== "separator");
    expect(commands.filter((item) => item.accelerator)).toHaveLength(2);
    commands.forEach((item) => item.click?.({} as never, {} as never, {} as never));
    expect(capture.mock.calls).toEqual([["screenshot", "menu"], ["mp4", "menu"], ["gif", "menu"]]);
  });

  it("特性关闭或动作缺失时移除捕获菜单及其 accelerator", () => {
    const without = buildMacApplicationMenu(t, "Nuwax", makeActions());
    expect(buildMacApplicationMenu(t, "Nuwax", { ...makeActions(), capture: vi.fn() }, { captureAvailable: false })
      .map((item) => item.label)).toEqual(without.map((item) => item.label));
    expect(buildMacApplicationMenu(t, "Nuwax", makeActions(), { captureAvailable: true })
      .map((item) => item.label)).toEqual(without.map((item) => item.label));
  });
});

describe("Win/Linux 捕获菜单应用内快捷键", () => {
  it("宿主和 guest 焦点按键都通过同一个 dispatch，释放时移除监听", () => {
    const target = { on: vi.fn(), removeListener: vi.fn() };
    const dispatch = vi.fn();
    const off = bindCaptureMenuShortcuts(target as never, dispatch);
    const [channel, handler] = target.on.mock.calls[0];
    expect(channel).toBe("before-input-event");
    const preventDefault = vi.fn();
    for (const key of ["A", "r"]) handler({ preventDefault }, { key, type: "keyDown", control: true, shift: true });
    expect(dispatch.mock.calls).toEqual([["screenshot"], ["mp4"]]);
    expect(preventDefault).toHaveBeenCalledTimes(2);
    off();
    expect(target.removeListener).toHaveBeenCalledWith(channel, handler);
  });

  it.each([
    ["linux", "r", true, "stop", null, true],
    ["linux", "r", false, "stop", null, false],
    ["linux", "p", true, "pause", null, true],
    ["linux", "p", false, "pause", null, false],
    ["linux", "s", true, null, null, false],
    ["win32", "r", true, null, null, false],
    ["win32", "p", true, null, null, false],
  ] as const)("%s Ctrl+Alt+%s active=%s 路由当前录制或开始动作", (platform, key, active, control, action, consumed) => {
    const target = { on: vi.fn(), removeListener: vi.fn() };
    const dispatch = vi.fn();
    const controlRecording = vi.fn(() => active);
    bindCaptureMenuShortcuts(target as never, dispatch, { platform, controlRecording });
    const handler = target.on.mock.calls[0][1];
    const event = { preventDefault: vi.fn() };
    handler(event, { key, type: "keyDown", control: true, alt: true });
    expect(controlRecording.mock.calls).toEqual(control ? [[control]] : []);
    expect(dispatch.mock.calls).toEqual(action ? [[action]] : []);
    expect(event.preventDefault).toHaveBeenCalledTimes(consumed ? 1 : 0);
  });

  it.each([
    { control: false }, { alt: false }, { meta: true }, { shift: true },
    { type: "keyUp" }, { isAutoRepeat: true }, { key: "z" },
  ])("不消费其它组合和重复按键：%o", (over) => {
    const target = { on: vi.fn(), removeListener: vi.fn() };
    const dispatch = vi.fn();
    bindCaptureMenuShortcuts(target as never, dispatch);
    const handler = target.on.mock.calls[0][1];
    const event = { preventDefault: vi.fn() };
    handler(event, { key: "s", type: "keyDown", control: true, alt: true, ...over });
    expect(dispatch).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
  });
});


it('shortcut edits update native accelerators and already attached guest input handlers', () => {
  const target = { on: vi.fn(), removeListener: vi.fn() };
  let shortcut = 'CmdOrCtrl+Shift+A';
  const dispatch = vi.fn();
  bindCaptureMenuShortcuts(target as never, dispatch, { getScreenshotShortcut: () => shortcut });
  const handler = target.on.mock.calls[0][1]; const event = { preventDefault: vi.fn() };
  handler(event, { key: 'a', type: 'keyDown', control: true, shift: true });
  shortcut = 'CmdOrCtrl+Alt+G';
  handler(event, { key: 'a', type: 'keyDown', control: true, shift: true });
  handler(event, { key: 'g', type: 'keyDown', control: true, alt: true });
  expect(dispatch.mock.calls).toEqual([['screenshot'], ['screenshot']]);
  const menu = buildMacApplicationMenu(key => key, 'Nuwax', { ...makeActions(), capture: vi.fn() }, { captureAvailable: true, captureShortcut: shortcut, recordShortcut: 'CmdOrCtrl+Shift+V' });
  const commands = menu.flatMap(children).filter(item => item.label?.startsWith('Claw.Capture.'));
  expect(commands.map(item => item.accelerator)).toEqual([shortcut, 'CmdOrCtrl+Shift+V', undefined]);
});
