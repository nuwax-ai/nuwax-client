/**
 * 单元测试: buildMirrorEnv — 镜像源环境变量的输出规则（纯函数，输出表见规格 4.4）。
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(() => "/mock/home"),
  },
}));

vi.mock("electron-log", () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { buildMirrorEnv, type MirrorConfig } from "./appEnv";

const PRESET: MirrorConfig = {
  npmRegistry: "https://registry.npmmirror.com/",
  uvIndexUrl: "https://mirrors.aliyun.com/pypi/simple/",
  customFields: [],
};

describe("buildMirrorEnv", () => {
  it("emits exactly the two preset variables when customFields is empty", () => {
    expect(buildMirrorEnv(PRESET)).toEqual({
      NPM_CONFIG_REGISTRY: "https://registry.npmmirror.com/",
      UV_DEFAULT_INDEX: "https://mirrors.aliyun.com/pypi/simple/",
    });
  });

  it("emits every custom-source variable per the output table", () => {
    const env = buildMirrorEnv({
      // 不带末尾斜杠：内嵌 Bun 会丢路径，输出必须补上
      npmRegistry: "http://nexus.partner.internal:8081/repository/npm-public",
      uvIndexUrl: "http://nexus.partner.internal:8081/repository/pypi/simple",
      pythonInstallMirror:
        "http://nexus.partner.internal:8081/repository/python-standalone/",
      caCertFile: "/mock/certs/partner-ca.txt",
      nativeTls: true,
      insecureHosts: ["nexus.partner.internal:8081", "pypi.partner.internal"],
      customFields: ["npmRegistry", "pypiIndexUrl"],
    });

    expect(env).toEqual({
      NPM_CONFIG_REGISTRY:
        "http://nexus.partner.internal:8081/repository/npm-public/",
      UV_DEFAULT_INDEX:
        "http://nexus.partner.internal:8081/repository/pypi/simple",
      NPM_CONFIG_FETCH_RETRIES: "1",
      COREPACK_NPM_REGISTRY:
        "http://nexus.partner.internal:8081/repository/npm-public/",
      PIP_INDEX_URL:
        "http://nexus.partner.internal:8081/repository/pypi/simple",
      UV_PYTHON_INSTALL_MIRROR:
        "http://nexus.partner.internal:8081/repository/python-standalone/",
      NODE_EXTRA_CA_CERTS: "/mock/certs/partner-ca.txt",
      UV_NATIVE_TLS: "1",
      // uv 用空格分隔多个主机（逗号连接会被 uv 当成端口的一部分而拒绝启动）
      UV_INSECURE_HOST: "nexus.partner.internal:8081 pypi.partner.internal",
    });
  });

  it("emits PIP_INDEX_URL without the npm-only variables when only pypiIndexUrl is custom", () => {
    const env = buildMirrorEnv({
      ...PRESET,
      uvIndexUrl: "http://nexus.partner.internal:8081/repository/pypi/simple",
      customFields: ["pypiIndexUrl"],
    });

    expect(env.PIP_INDEX_URL).toBe(
      "http://nexus.partner.internal:8081/repository/pypi/simple",
    );
    expect(env.NPM_CONFIG_FETCH_RETRIES).toBeUndefined();
    expect(env.COREPACK_NPM_REGISTRY).toBeUndefined();
  });

  it("emits the npm-only variables without PIP_INDEX_URL when only npmRegistry is custom", () => {
    const env = buildMirrorEnv({
      ...PRESET,
      npmRegistry: "http://nexus.partner.internal:8081/repository/npm-public/",
      customFields: ["npmRegistry"],
    });

    expect(env.NPM_CONFIG_FETCH_RETRIES).toBe("1");
    expect(env.COREPACK_NPM_REGISTRY).toBe(
      "http://nexus.partner.internal:8081/repository/npm-public/",
    );
    expect(env.PIP_INDEX_URL).toBeUndefined();
  });

  it("omits UV_NATIVE_TLS and UV_INSECURE_HOST for explicit false and empty hosts", () => {
    const env = buildMirrorEnv({
      ...PRESET,
      nativeTls: false,
      insecureHosts: [],
    });

    expect(env.UV_NATIVE_TLS).toBeUndefined();
    expect(env.UV_INSECURE_HOST).toBeUndefined();
  });

  it("joins two insecure hosts with spaces, not commas", () => {
    // 随包 uv 0.10.8 实测：逗号连接的值在参数解析阶段就被拒
    // （invalid port for --trusted-host），空格分隔正常
    const env = buildMirrorEnv({
      ...PRESET,
      insecureHosts: ["127.0.0.1:18765", "other.partner.internal"],
    });

    expect(env.UV_INSECURE_HOST).toBe("127.0.0.1:18765 other.partner.internal");
    expect(env.UV_INSECURE_HOST).not.toContain(",");
  });
});
