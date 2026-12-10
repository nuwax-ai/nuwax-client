import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const testFileDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(testFileDir, "..", "..");
const require = createRequire(import.meta.url);

const {
  resolveNpxBinEntry,
  assertBundledVersion,
  writeLicenseText,
  stageNpmBundle,
} = require(path.join(projectRoot, "scripts", "prepare", "npm-bundle-utils.js")) as {
  resolveNpxBinEntry: (pkg: Record<string, unknown>) => {
    binName: string;
    target: string;
  };
  assertBundledVersion: (label: string, actual: string, expected: string) => void;
  writeLicenseText: (args: {
    licenseDir: string;
    file: string;
    packages: string[];
    fallbackLicenseText?: string;
  }) => void;
  stageNpmBundle: (
    name: string,
    options?: {
      bundlesDir?: string;
      resourcesDir?: string;
      npmCmd?: string;
      stampVersionFrom?: string;
    },
  ) => Promise<string>;
};

const { verifyBundledPlugin } = require(
  path.join(projectRoot, "scripts", "prepare", "prepare-opencode-plugin.js"),
) as { verifyBundledPlugin: (targetDir: string, engineVersion: string) => string };

const { buildManifest } = require(
  path.join(projectRoot, "scripts", "prepare", "prepare-mcp-bundles.js"),
) as {
  buildManifest: (args: {
    bundlePackageJson: { dependencies?: Record<string, string> };
    bundleJson: { launchEnv?: Record<string, Record<string, string>> };
    resolveEntry: (name: string) => { binName: string; target: string };
    readInstalledVersion: (name: string) => string;
  }) => {
    schema: number;
    packages: Record<
      string,
      { version: string; entry: string; env?: Record<string, string> }
    >;
  };
};

const { readPnpmInstallVersion } = require(
  path.join(projectRoot, "scripts", "prepare", "prepare-pnpm.js"),
) as { readPnpmInstallVersion: (source: string) => string };

// 三个随包 MCP 包在 npm 上的真实 bin 字段（2026-12-09），入口规则须与 npx 一致。
const MCP_BIN_FIXTURES: Record<string, { bin: Record<string, string> }> = {
  "@nuwax-ai/chrome-devtools-mcp": {
    // 两个入口指向不同文件：只有名字等于包名去 scope 的那个可用
    bin: {
      "chrome-devtools": "./build/src/bin/chrome-devtools.js",
      "chrome-devtools-mcp": "./build/src/bin/chrome-devtools-mcp.js",
    },
  },
  "@nuwax-ai/openui-mcp": {
    // 两个入口指向同一文件：按 npx 规则取第一个
    bin: {
      "openui-mcp": "dist/server/stdio.js",
      "nuwax-openui-mcp": "dist/server/stdio.js",
    },
  },
  "nuwax-ask-question-mcp": {
    // 只有一个入口
    bin: {
      "nuwax-ask-question-mcp": "dist/index.js",
    },
  },
};

const expectedEntries: Record<string, { binName: string; target: string }> = {
  "@nuwax-ai/chrome-devtools-mcp": {
    binName: "chrome-devtools-mcp",
    target: "./build/src/bin/chrome-devtools-mcp.js",
  },
  "@nuwax-ai/openui-mcp": {
    binName: "openui-mcp",
    target: "dist/server/stdio.js",
  },
  "nuwax-ask-question-mcp": {
    binName: "nuwax-ask-question-mcp",
    target: "dist/index.js",
  },
};

describe("npm-bundle-utils resolveNpxBinEntry", () => {
  it("resolves the real bin entries of the three bundled MCP packages like npx", () => {
    for (const [name, fixture] of Object.entries(MCP_BIN_FIXTURES)) {
      expect(resolveNpxBinEntry({ name, ...fixture })).toEqual(expectedEntries[name]);
    }
  });

  it("fails when bins differ and none matches the unscoped package name", () => {
    expect(() =>
      resolveNpxBinEntry({
        name: "@scope/some-package",
        bin: { toolA: "a.js", toolB: "b.js" },
      }),
    ).toThrowError(/could not determine executable to run/);
  });

  it("falls back to the unscoped package name when bins point to different files", () => {
    expect(
      resolveNpxBinEntry({
        name: "@scope/some-package",
        bin: {
          "other-tool": "other.js",
          "some-package": "main.js",
        },
      }),
    ).toEqual({ binName: "some-package", target: "main.js" });
  });

  it("rejects manifests without a name", () => {
    expect(() => resolveNpxBinEntry({ bin: { tool: "a.js" } })).toThrowError(
      /requires a package manifest with a name/,
    );
  });
});

describe("npm-bundle-utils assertBundledVersion", () => {
  it("throws on mismatch with both versions in the message", () => {
    const throwing = () => assertBundledVersion("opencode plugin", "1.17.11", "1.17.10");
    expect(throwing).toThrowError(/version mismatch/);
    expect(throwing).toThrowError(/1\.17\.11/);
    expect(throwing).toThrowError(/1\.17\.10/);
  });

  it("does not throw when versions are equal", () => {
    expect(() => assertBundledVersion("opencode plugin", "1.17.11", "1.17.11")).not.toThrow();
  });
});

describe("prepare-opencode-plugin verifyBundledPlugin", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  const writePlugin = (version: string) => {
    const targetDir = fs.mkdtempSync(path.join(os.tmpdir(), "prepare-opencode-plugin-"));
    tempDirs.push(targetDir);
    fs.mkdirSync(path.join(targetDir, "node_modules", "@opencode-ai", "plugin"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(targetDir, "node_modules", "@opencode-ai", "plugin", "package.json"),
      JSON.stringify({ name: "@opencode-ai/plugin", version }),
      "utf8",
    );
    return targetDir;
  };

  it("passes when the bundled plugin matches the engine version", () => {
    expect(verifyBundledPlugin(writePlugin("1.17.11"), "1.17.11")).toBe("1.17.11");
  });

  it("fails with both versions when the plugin misses the engine version", () => {
    expect(() => verifyBundledPlugin(writePlugin("1.17.10"), "1.17.11")).toThrowError(
      /1\.17\.11.*1\.17\.10|1\.17\.10.*1\.17\.11/,
    );
  });
});

describe("npm-bundle-utils writeLicenseText", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  it("uses the vendored MIT text for packages without their own license file", () => {
    // @opencode-ai/plugin@1.17.11 的 npm 包不带许可证文本文件；
    // 兜底文本来自 bundles/opencode-plugin/LICENSE（上游 sst/opencode v1.17.11 的 MIT 全文）
    const vendoredLicenseText = fs.readFileSync(
      path.join(projectRoot, "scripts", "bundles", "opencode-plugin", "LICENSE"),
      "utf8",
    );
    expect(vendoredLicenseText).toContain("Copyright (c) 2025 opencode");

    const pkgDir = fs.mkdtempSync(path.join(os.tmpdir(), "write-license-text-"));
    tempDirs.push(pkgDir);
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "@opencode-ai/plugin", version: "1.17.11", license: "MIT" }),
      "utf8",
    );
    const licenseDir = fs.mkdtempSync(path.join(os.tmpdir(), "write-license-text-out-"));
    tempDirs.push(licenseDir);

    writeLicenseText({
      licenseDir,
      file: "opencode-plugin.txt",
      packages: [pkgDir],
      fallbackLicenseText: vendoredLicenseText,
    });

    const written = fs.readFileSync(path.join(licenseDir, "opencode-plugin.txt"), "utf8");
    expect(written).toContain("@opencode-ai/plugin@1.17.11");
    expect(written).toContain("Copyright (c) 2025 opencode");
    expect(written).toContain("Permission is hereby granted, free of charge");
    expect(written).not.toContain("SPDX license expression");
  });
});

describe("prepare-mcp-bundles buildManifest", () => {
  it("builds the manifest for all three packages with launchEnv only where declared", () => {
    const versions: Record<string, string> = {
      "@nuwax-ai/chrome-devtools-mcp": "1.10.2",
      "@nuwax-ai/openui-mcp": "0.3.13",
      "nuwax-ask-question-mcp": "4.0.2",
    };
    const manifest = buildManifest({
      bundlePackageJson: {
        dependencies: {
          "@nuwax-ai/chrome-devtools-mcp": "1.10.2",
          "@nuwax-ai/openui-mcp": "0.3.13",
          "nuwax-ask-question-mcp": "4.0.2",
        },
      },
      bundleJson: {
        launchEnv: {
          "@nuwax-ai/chrome-devtools-mcp": {
            CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1",
          },
        },
      },
      resolveEntry: (name) => expectedEntries[name],
      readInstalledVersion: (name) => versions[name],
    });

    expect(manifest.schema).toBe(1);
    expect(Object.keys(manifest.packages)).toHaveLength(3);
    expect(manifest.packages["@nuwax-ai/chrome-devtools-mcp"]).toEqual({
      version: "1.10.2",
      entry:
        "node_modules/@nuwax-ai/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js",
      env: { CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1" },
    });
    expect(manifest.packages["@nuwax-ai/openui-mcp"]).toEqual({
      version: "0.3.13",
      entry: "node_modules/@nuwax-ai/openui-mcp/dist/server/stdio.js",
    });
    expect(manifest.packages["nuwax-ask-question-mcp"]).toEqual({
      version: "4.0.2",
      entry: "node_modules/nuwax-ask-question-mcp/dist/index.js",
    });
    expect("env" in manifest.packages["@nuwax-ai/openui-mcp"]).toBe(false);
    expect("env" in manifest.packages["nuwax-ask-question-mcp"]).toBe(false);
  });

  it("normalizes bin targets carrying a leading ./ into clean entry paths", () => {
    const manifest = buildManifest({
      bundlePackageJson: { dependencies: { "@nuwax-ai/chrome-devtools-mcp": "1.10.2" } },
      bundleJson: {},
      resolveEntry: () => ({ binName: "chrome-devtools-mcp", target: "./build/src/bin/chrome-devtools-mcp.js" }),
      readInstalledVersion: () => "1.10.2",
    });
    expect(manifest.packages["@nuwax-ai/chrome-devtools-mcp"].entry).toBe(
      "node_modules/@nuwax-ai/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js",
    );
  });
});

describe("npm-bundle-utils stageNpmBundle", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  // 类 Unix 专用：假 npm 用 #!/bin/sh 夹具脚本（Windows 无 shell shebang）
  it.skipIf(process.platform === "win32")(
    "runs npm ci with the offline install flags and copies manifest into the target",
    async () => {
      const bundlesDir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-npm-bundles-"));
      const resourcesDir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-npm-resources-"));
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-npm-out-"));
      tempDirs.push(bundlesDir, resourcesDir, outDir);

      const manifest = {
        name: "nuwax-bundled-demo",
        private: true,
        dependencies: { "demo-dep": "1.2.3" },
      };
      fs.mkdirSync(path.join(bundlesDir, "demo"), { recursive: true });
      fs.writeFileSync(
        path.join(bundlesDir, "demo", "package.json"),
        JSON.stringify(manifest, null, 2),
      );
      fs.writeFileSync(
        path.join(bundlesDir, "demo", "package-lock.json"),
        JSON.stringify({ lockfileVersion: 3, packages: {} }),
      );

      // 假 npm：可执行夹具脚本，把收到的参数逐行记到环境变量指定的文件里
      const argsFile = path.join(outDir, "npm-args.txt");
      const npmCmd = path.join(outDir, "fake-npm.sh");
      fs.writeFileSync(
        npmCmd,
        `#!/bin/sh\nprintf '%s\\n' "$@" > "${argsFile}"\n`,
        "utf8",
      );
      fs.chmodSync(npmCmd, 0o755);

      const targetDir = await stageNpmBundle("demo", {
        bundlesDir,
        resourcesDir,
        npmCmd,
      });

      expect(targetDir).toBe(path.join(resourcesDir, "demo"));
      // npm 收到的参数恰好是六个离线安装 flag
      const args = fs.readFileSync(argsFile, "utf8").trim().split("\n");
      expect(args).toEqual([
        "ci",
        "--omit=dev",
        "--omit=optional",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
      ]);
      // 清单和锁文件被复制进了目标目录
      expect(JSON.parse(fs.readFileSync(path.join(targetDir, "package.json"), "utf8")))
        .toEqual(manifest);
      expect(
        JSON.parse(fs.readFileSync(path.join(targetDir, "package-lock.json"), "utf8")),
      ).toEqual({ lockfileVersion: 3, packages: {} });
    },
  );
});

describe("prepare-pnpm readPnpmInstallVersion", () => {
  // services/system/dependencyChecker.ts 里 pnpm 依赖项的真实片段
  const checkerSource = `export function getSetupRequiredDependencies(): LocalDependencyConfig[] {
  return [
    {
      name: "pnpm",
      displayName: t(I18N_KEYS.Pages.Dependencies.DEP_PNPM),
      type: "npm-local",
      description: t(I18N_KEYS.Pages.Dependencies.DESC_PNPM),
      required: true,
      binName: "pnpm",
      installVersion: "10.30.3",
    },
  ];
}`;

  it("reads 10.30.3 from the dependencyChecker.ts source text", () => {
    expect(readPnpmInstallVersion(checkerSource)).toBe("10.30.3");
  });

  it("throws when the pnpm installVersion is absent", () => {
    expect(() =>
      readPnpmInstallVersion('const pnpm = { name: "pnpm", other: "x" };'),
    ).toThrowError(/installVersion/);
  });
});
