/**
 * 单元测试: MirrorSettings — 设置页「镜像源」只读分组。
 *
 * View 是纯展示（renderToStaticMarkup 直接断言）；容器照
 * AutoDownloadUpdateSettings.test.tsx 的钩子夹具（vi.mock("react") 接管
 * useState/useEffect、mock antd）驱动 IPC 边界，不依赖真实窗口。
 */

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MirrorSummary } from "@shared/types/electron";

const h = vi.hoisted(() => ({
  values: [] as unknown[],
  cursor: 0,
  mounted: false,
  effects: [] as Array<() => void | (() => void)>,
  cleanups: [] as Array<() => void>,
  control: null as any,
  get: vi.fn(),
  check: vi.fn(),
  error: vi.fn(),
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
  Button: (props: any) => {
    h.control = props;
    return (
      <button disabled={props.disabled} onClick={props.onClick}>
        {props.children}
      </button>
    );
  },
  message: { error: h.error },
}));
import { MirrorSettings, MirrorSettingsView } from "./MirrorSettings";

const t = (key: string) => key;
const Row = ({ label, desc, control }: any) => (
  <section>
    {label}
    <p>{desc}</p>
    {control}
  </section>
);
const viewStyles = { group: "g", groupTitle: "gt", groupCard: "gc" };

function summary(overrides: Partial<MirrorSummary>): MirrorSummary {
  return {
    npmRegistry: "https://registry.example.com/npm/",
    pypiIndexUrl: "https://pypi.example.com/simple/",
    sources: {},
    problems: [],
    presets: {
      npm: { official: "npm/", taobao: "taobao/", tencent: "tencent/" },
      uv: { official: "pypi/", tuna: "tuna/", aliyun: "aliyun/", tencent: "tencent/" },
    },
    probe: null,
    ...overrides,
  };
}

function renderView(data: MirrorSummary | null, checking = false) {
  return renderToStaticMarkup(
    <MirrorSettingsView
      t={t}
      Row={Row}
      styles={viewStyles}
      data={data}
      checking={checking}
      onCheck={() => {}}
    />,
  );
}

describe("MirrorSettingsView 纯展示", () => {
  it.each([
    ["data 为空", null],
    ["sources 为空对象", summary({})],
  ])("%s 时整组不出现", (_, data) => {
    expect(renderView(data)).toBe("");
  });

  it("旧回包形状没有 sources 键时不抛错，整组不出现", () => {
    const legacy = { ...summary({ sources: { npmRegistry: "file" } }) } as {
      sources?: MirrorSummary["sources"];
    };
    delete legacy.sources;
    // sources 缺失按空对象处理：当作没有任何自定义项
    expect(renderView(legacy as MirrorSummary)).toBe("");
  });

  it("地址带来源标签，检测结果逐行带结论与错误码", () => {
    const html = renderView(
      summary({
        sources: { npmRegistry: "file", pypiIndexUrl: "env" },
        probe: [
          {
            field: "npmRegistry",
            url: "https://registry.example.com/npm/",
            status: "ok",
            detail: "HTTP 200",
            ms: 12,
          },
          {
            field: "pypiIndexUrl",
            url: "https://pypi.example.com/simple/",
            status: "auth_required",
            detail: "HTTP 401",
            ms: 9,
          },
        ],
      }),
    );
    // title 只通过分组标题出现（描述行不再用 title 当 label）
    expect(html.split("Claw.Settings.mirrors.title").length - 1).toBe(1);
    // desc 作为描述行的 label 出现，且只出现一次
    expect(html.split("Claw.Settings.mirrors.desc").length - 1).toBe(1);
    expect(html).toContain("https://registry.example.com/npm/");
    expect(html).toContain("https://pypi.example.com/simple/");
    expect(html).toContain("Claw.Settings.mirrors.sourceFile");
    expect(html).toContain("Claw.Settings.mirrors.sourceEnv");
    expect(html).toContain("Claw.Settings.mirrors.resultOk");
    expect(html).toContain("Claw.Settings.mirrors.resultAuth");
    expect(html).toContain("HTTP 200");
    expect(html).toContain("HTTP 401");
  });

  it("probe 为 null 时显示还没有检测结果", () => {
    const html = renderView(
      summary({ sources: { npmRegistry: "file" } }),
    );
    expect(html).toContain("Claw.Settings.mirrors.notChecked");
  });

  it("只配了 npm 一项时不出解释器镜像行与证书行", () => {
    const html = renderView(summary({ sources: { npmRegistry: "file" } }));
    expect(html).toContain("Claw.Settings.mirrors.npmRegistry");
    expect(html).not.toContain("Claw.Settings.mirrors.pythonInstallMirror");
    expect(html).not.toContain("Claw.Settings.mirrors.certificate");
  });

  it("证书行只在任一证书项配置后出现，列出路径、开关与主机列表", () => {
    const withCert = summary({
      sources: { npmRegistry: "file", caCertFile: "file", nativeTls: "file", insecureHosts: "file" },
      caCertFile: "/opt/certs/root.pem",
      nativeTls: true,
      insecureHosts: ["nexus.example.com:8081"],
    });
    const html = renderView(withCert);
    expect(html).toContain("Claw.Settings.mirrors.certificate");
    expect(html).toContain("/opt/certs/root.pem");
    expect(html).toContain("Claw.Settings.mirrors.nativeTls");
    expect(html).toContain("nexus.example.com:8081");
    const without = renderView(summary({ sources: { npmRegistry: "file" } }));
    expect(without).not.toContain("Claw.Settings.mirrors.certificate");
  });

  it("检测中按钮禁用并显示检测中文案", () => {
    const html = renderView(
      summary({ sources: { npmRegistry: "file" } }),
      true,
    );
    expect(html).toContain("Claw.Settings.mirrors.checking");
    expect(h.control.disabled).toBe(true);
    expect(h.control.children).toBe("Claw.Settings.mirrors.checking");
  });
});

describe("MirrorSettings 容器", () => {
  function render() {
    h.cursor = 0;
    const html = renderToStaticMarkup(<MirrorSettings t={t} Row={Row} />);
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

  beforeEach(() => {
    vi.clearAllMocks();
    h.values = [];
    h.cursor = 0;
    h.mounted = false;
    h.effects = [];
    h.cleanups = [];
    h.get.mockResolvedValue(summary({ sources: { npmRegistry: "file" } }));
    h.check.mockResolvedValue({ success: true, results: [] });
    vi.stubGlobal("window", {
      electronAPI: { mirror: { get: h.get, check: h.check } },
    });
  });
  afterEach(() => {
    h.cleanups.forEach((off) => off());
    vi.unstubAllGlobals();
  });

  it("宿主不带 mirror 接口时整组隐藏，不调用任何接口", () => {
    vi.stubGlobal("window", { electronAPI: {} });
    mount();
    expect(render()).toBe("");
    expect(h.get).not.toHaveBeenCalled();
    expect(h.check).not.toHaveBeenCalled();
    expect(h.error).not.toHaveBeenCalled();
  });

  it("宿主带 get 不带 check 时没有重新检测按钮，检测结果照常显示", async () => {
    // 旧版本 preload 可能只暴露 get：点了不存在的 check 只会提示失败、日志里
    // 什么都没有，所以不渲染按钮；检测过的结果行不受影响
    h.control = null;
    vi.stubGlobal("window", { electronAPI: { mirror: { get: h.get } } });
    mount();
    await vi.waitFor(() =>
      expect(render()).toContain("Claw.Settings.mirrors.title"),
    );
    expect(render()).toContain("Claw.Settings.mirrors.notChecked");
    // Button 从未被渲染（control 不会被赋值），check 不会被调用
    expect(h.control).toBeNull();
    expect(h.check).not.toHaveBeenCalled();
    expect(h.error).not.toHaveBeenCalled();
  });

  it("挂载后读取摘要一次，有自定义项时渲染出分组", async () => {
    mount();
    await vi.waitFor(() =>
      expect(render()).toContain("Claw.Settings.mirrors.title"),
    );
    expect(h.get).toHaveBeenCalledOnce();
    expect(h.check).not.toHaveBeenCalled();
  });

  it("读取返回没有任何自定义项时整组仍不出现", async () => {
    h.get.mockResolvedValue(summary({}));
    mount();
    await vi.waitFor(() => expect(h.get).toHaveBeenCalledOnce());
    expect(h.values[0]).toEqual(summary({}));
    expect(render()).toBe("");
  });

  it("点重新检测：先 check，结束后再 get 一次；进行中按钮禁用并显示检测中文案", async () => {
    mount();
    await vi.waitFor(() =>
      expect(render()).toContain("Claw.Settings.mirrors.title"),
    );
    let finish!: (result: { success: boolean }) => void;
    h.check.mockImplementationOnce(
      () =>
        new Promise<{ success: boolean }>((resolve) => {
          finish = resolve;
        }),
    );
    h.control.onClick();
    expect(h.check).toHaveBeenCalledOnce();
    expect(h.get).toHaveBeenCalledOnce(); // 第二次 get 还没发生
    expect(h.values[1]).toBe(true);
    render();
    expect(h.control.disabled).toBe(true);
    expect(h.control.children).toBe("Claw.Settings.mirrors.checking");
    finish({ success: true });
    await vi.waitFor(() => expect(h.get).toHaveBeenCalledTimes(2));
    expect(h.check.mock.invocationCallOrder[0]).toBeLessThan(
      h.get.mock.invocationCallOrder[1],
    );
    expect(h.values[1]).toBe(false);
    expect(render()).toContain("Claw.Settings.mirrors.title");
  });

  it("读取失败提示 loadFailed，渲染不崩", async () => {
    h.get.mockRejectedValue(new Error("read failed"));
    mount();
    await vi.waitFor(() =>
      expect(h.error).toHaveBeenCalledWith("Claw.Toast.Error.loadFailed"),
    );
    expect(render()).toBe("");
    expect(h.check).not.toHaveBeenCalled();
  });

  it.each([
    ["返回 success:false", () => h.check.mockResolvedValue({ success: false, error: "boom" })],
    ["抛错", () => h.check.mockRejectedValue(new Error("check failed"))],
  ])("检测 %s 提示 checkFailed，不向测试外抛", async (_, setup) => {
    setup();
    mount();
    await vi.waitFor(() =>
      expect(render()).toContain("Claw.Settings.mirrors.title"),
    );
    h.control.onClick();
    await vi.waitFor(() => expect(h.values[1]).toBe(false));
    expect(h.error).toHaveBeenCalledWith("Claw.Settings.mirrors.checkFailed");
    // 失败的检测不重新取数：get 只停留在挂载那一次
    expect(h.get).toHaveBeenCalledOnce();
    expect(render()).toContain("Claw.Settings.mirrors.title");
  });
});
