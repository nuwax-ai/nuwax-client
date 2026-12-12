import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  values: [] as unknown[],
  cursor: 0,
  mounted: false,
  effects: [] as Array<() => void | (() => void)>,
  cleanups: [] as Array<() => void>,
  control: null as any,
  get: vi.fn(),
  set: vi.fn(),
  error: vi.fn(),
  dispatch: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => {
    const index = h.cursor++;
    if (!(index in h.values))
      h.values[index] = typeof initial === "function" ? initial() : initial;
    return [
      h.values[index],
      (value: unknown) => {
        h.values[index] =
          typeof value === "function" ? value(h.values[index]) : value;
      },
    ];
  },
  useEffect: (effect: () => void | (() => void)) => {
    if (!h.mounted) h.effects.push(effect);
  },
}));
vi.mock("antd", () => ({
  Select: (props: any) => {
    h.control = props;
    return <select value={props.value} onChange={() => {}} />;
  },
  message: { error: h.error },
}));
import { ConversationDisplaySettings } from "./ConversationDisplaySettings";

const t = (key: string) => key;
const Row = ({ label, desc, control }: any) => (
  <section>
    {label}
    <p>{desc}</p>
    {control}
  </section>
);
function render() {
  h.cursor = 0;
  const html = renderToStaticMarkup(<ConversationDisplaySettings t={t} Row={Row} />);
  h.mounted = true;
  return html;
}
function mount() {
  render();
  for (const effect of h.effects.splice(0)) {
    const cleanup = effect();
    if (cleanup) h.cleanups.push(cleanup);
  }
}
const ready = () =>
  vi.waitFor(() => {
    render();
    expect(h.control.disabled).toBe(false);
  });
beforeEach(() => {
  vi.clearAllMocks();
  h.values = [];
  h.cursor = 0;
  h.mounted = false;
  h.effects = [];
  h.cleanups = [];
  h.get.mockResolvedValue(null);
  h.set.mockResolvedValue(true);
  vi.stubGlobal("window", {
    electronAPI: { settings: { get: h.get, set: h.set } },
    dispatchEvent: h.dispatch,
  });
});
afterEach(() => {
  h.cleanups.forEach((off) => off());
  vi.unstubAllGlobals();
});

describe("客户端的会话显示档位", () => {
  it("缺省折叠，加载不写默认值", async () => {
    mount();
    await ready();
    expect(h.get).toHaveBeenCalledWith("nuwax.conversation.display");
    expect(h.control.value).toBe("folded");
    expect(h.set).not.toHaveBeenCalled();
    expect(render()).toContain("Claw.Settings.conversation.desc");
  });

  it("切到标准档写入独立配置并广播重注入事件", async () => {
    mount();
    await ready();
    h.control.onChange("standard");
    await vi.waitFor(() => {
      render();
      expect(h.control.value).toBe("standard");
    });
    expect(h.set).toHaveBeenCalledOnce();
    expect(h.set).toHaveBeenCalledWith(
      "nuwax.conversation.display",
      "standard",
    );
    expect(h.dispatch).toHaveBeenCalledOnce();
  });

  it("非法历史值按折叠展示，不写回", async () => {
    h.get.mockResolvedValue("v2");
    mount();
    await ready();
    expect(h.control.value).toBe("folded");
    expect(h.set).not.toHaveBeenCalled();
  });

  it("保存失败保留原档位并提示", async () => {
    h.set.mockResolvedValue(false);
    mount();
    await ready();
    h.control.onChange("detailed");
    await vi.waitFor(() =>
      expect(h.error).toHaveBeenCalledWith("Claw.Toast.Error.configSaveFailed"),
    );
    render();
    expect(h.control.value).toBe("folded");
    expect(h.control.disabled).toBe(false);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it("读取失败时禁用未知配置", async () => {
    h.get.mockRejectedValue(new Error("read failed"));
    mount();
    await vi.waitFor(() =>
      expect(h.error).toHaveBeenCalledWith("Claw.Toast.Error.loadFailed"),
    );
    render();
    expect(h.control.disabled).toBe(true);
    expect(h.set).not.toHaveBeenCalled();
  });
});