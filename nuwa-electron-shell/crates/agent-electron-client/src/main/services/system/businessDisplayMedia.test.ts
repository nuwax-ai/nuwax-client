import { EventEmitter } from "node:events";
import type { Session, WebContents } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSources: vi.fn(),
  fromFrame: vi.fn(),
  pick: vi.fn(),
}));
vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: () => undefined },
  desktopCapturer: { getSources: mocks.getSources },
  webContents: { fromFrame: mocks.fromFrame },
  app: {},
}));
vi.mock("electron-log", () => ({ default: { warn: vi.fn(), debug: vi.fn() } }));
vi.mock("./displayMediaPicker", () => ({ pickDisplaySource: mocks.pick }));
vi.mock("../../features/capture/linuxEnvironment", () => ({ usesCapturePortal: () => false }));

import { configureBusinessDisplayMedia } from "./businessDisplayMedia";

const origin = "https://business.example";
const source = { id: "screen:0:0", name: "Screen 1" };

function fixture() {
  const frame = { origin, url: origin + "/instant-message", detached: false };
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
  });
  mocks.fromFrame.mockReturnValue(contents);
  const install = vi.fn<Session["setDisplayMediaRequestHandler"]>();
  const trusted = vi.fn((_contents: WebContents, url: string) => url.startsWith(origin + "/"));
  configureBusinessDisplayMedia({ setDisplayMediaRequestHandler: install } as unknown as Session, trusted);
  const handler = install.mock.calls[0][0]!;
  const request = { frame, securityOrigin: origin + "/", videoRequested: true, audioRequested: true, userGesture: true };
  const send = (overrides: Partial<typeof request> = {}) => {
    const callback = vi.fn();
    handler({ ...request, ...overrides } as typeof request & { frame: Electron.WebFrameMain }, callback);
    return callback;
  };
  return { frame, contents, send };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getSources.mockResolvedValue([source]);
  mocks.pick.mockResolvedValue(source);
});

describe("business display capture", () => {
  it("returns only the selected video source", async () => {
    const { send } = fixture();
    const callback = send();
    await vi.waitFor(() => expect(callback.mock.calls).toEqual([[{ video: source }]]));
    expect(mocks.pick).toHaveBeenCalledTimes(1);
  });

  it("does not enumerate sources without a trusted, current main-frame user gesture", () => {
    const { frame, send } = fixture();
    expect(send({ userGesture: false })).toHaveBeenCalledWith(null);
    expect(send({ securityOrigin: "https://external.example/" })).toHaveBeenCalledWith(null);
    expect(send({ frame: { ...frame } })).toHaveBeenCalledWith(null);
    frame.url = "https://external.example/";
    expect(send()).toHaveBeenCalledWith(null);
    expect(mocks.getSources).not.toHaveBeenCalled();
  });

  it("dismisses the chooser on a new document and discards a stale choice", async () => {
    const { contents, send } = fixture();
    let select!: () => void;
    mocks.pick.mockImplementationOnce(() => new Promise(resolve => { select = () => resolve(source); }));
    const callback = send();
    expect(send().mock.calls).toEqual([[null]]);
    await vi.waitFor(() => expect(mocks.pick).toHaveBeenCalledOnce());
    const signal = mocks.pick.mock.calls[0][2] as AbortSignal;
    contents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    expect(signal.aborted).toBe(true);
    select();
    await vi.waitFor(() => expect(callback.mock.calls).toEqual([[null]]));
    const retry = send();
    await vi.waitFor(() => expect(retry.mock.calls).toEqual([[{ video: source }]]));
  });
});
