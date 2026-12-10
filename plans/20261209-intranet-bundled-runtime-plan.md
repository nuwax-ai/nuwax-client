# 实施计划：内网离线运行依赖随包内置（插件、三个 MCP 包、pnpm）

- 对应 spec：`specs/intranet-offline-runtime-bundles.md`（已定稿，2026-12-09）
- 状态：已实现（2026-12-09 晚至 12-10 凌晨，在独立工作区分支 `codex/feat-bundled-runtime` 上）。整条分支做过一次整体评审和一轮修复。任务 0 没有执行，收尾第 2、3 步用别的方式替代或留给用户，见文末「偏离记录」。
- 执行方式：按任务逐个做，步骤用复选框跟踪。提交和推送按你的指示执行；每个任务末尾给了建议的提交点。
- 分支：从 `release/v3.4.0` 切 `codex/feat-bundled-runtime`，在独立的 worktree 里做。当前检出在 `release/v3.4.0` 上，还有没提交的其他改动，不要在它上面切分支。动手前用 `gh pr list --state merged --limit 5` 复核当前活跃的 release 线，PR 开到那条线。
- 路径约定：下面没有写前缀的路径都相对 `nuwa-electron-shell/crates/agent-electron-client/`；标了「根」的相对仓库根。

**目标**：没有公网的机器装上客户端就能正常用。新会话不再等插件安装和 MCP 拉包，三个内置 MCP 可用，pnpm 在内网也能就位。

**做法**：三个纯 JS 的 npm 包树在构建期用 `npm ci` 装进 `resources/`，随安装包分发。运行时，插件和 pnpm 用「先复制到同级临时目录，再整体换入」落到用户目录；MCP 在 `resolveServersConfig` 这一个改写点把 `npx -y <包>` 换成「内置 Node + 入口脚本」。随包目录缺失或版本对不上时走原来的 npx 和 npm 路径。

**技术栈**：Electron 主进程 TypeScript（Node 的 `fs.promises.cp`）、Node 脚本（prepare）、vitest、electron-builder 的 `extraResources`。

## 全局约束

以下各条出自规格，对每个任务都有效：

- **不改 `third-party/manifest.json`**。它在 capture 缓存配方里，改一下就是五个平台冷编。第三方组件登记在 `third-party/source-components.json`。
- **不入库的东西**：`resources/` 下的生成物、打包输出。`scripts/resources/` 被 git 忽略，所以清单和锁文件放 `scripts/bundles/`。
- **日志和抛出的错误用英文**。数据目录用 `getAppDataDir()`，源码里不出现 `.nuwax` 字面量（`npm run check:appdir` 会查）。
- **依赖方向**：`services/system` 不能 import `services/packages` 或 `services/engines`，只能反过来。
- **版本**：插件版本等于 `resources/nuwaxcode/.version`（现在是 1.17.11）；pnpm 等于 `dependencyChecker.ts` 里 pnpm 的 `installVersion`（现在是 10.30.3）；三个 MCP 包取 npm 上的 latest，写成精确版本。2026-12-09 查到的是 `@nuwax-ai/chrome-devtools-mcp` 1.10.2、`@nuwax-ai/openui-mcp` 0.3.13、`nuwax-ask-question-mcp` 4.0.2。
- **打包过滤**：插件和 MCP 两个目录去掉 `*.d.ts`、`*.map`、`node_modules/.bin/**`；pnpm 目录不过滤，它的 `.bin` 垫片要进包。
- **排查开关**：`NUWAX_DISABLE_BUNDLED_RUNTIME=1` 关闭插件和 pnpm 的复制、MCP 的改写，回到旧行为。
- **Git**：不在 `main`、`release/*` 上直接提交；不自行合并 PR。

## 重点复查

下面五种情况规格里隐含了，但真实使用中最容易出问题。每一种在所属任务里都有对应的测试。

1. `npx -y 包@latest --flag=value` 这种写法，包名后面的参数一个都不能丢；`--yes` 和 `-y` 等同。（任务 2）
2. 随包目录在，但清单里没有这个包，或者入口文件不在（安装包不完整）：保持 npx，不能崩。（任务 2）
3. 启动时的后台预复制还没完成，第一个会话就来了：两个调用等同一次复制，谁都不去跑 npm。（任务 3）
4. 换入新目录时失败（Windows 上目录被占用）：原目录保持可用，临时目录清掉，回落到 npm。（任务 3、4）
5. `~/.nuwax/package.json` 里已经有别的依赖项和字段：写入 pnpm 的依赖项后，其他内容原样保留。（任务 4）

## 改动文件清单

| # | 文件 | 动作 | 说明 |
|---|---|---|---|
| 1 | `scripts/bundles/opencode-plugin/package.json`、`package-lock.json` | 增 | 插件的清单和锁文件，精确版本 |
| 2 | `scripts/bundles/mcp/package.json`、`package-lock.json`、`bundle.json` | 增 | 三个 MCP 包的清单和锁文件；`bundle.json` 放随包启动时要加的环境变量 |
| 3 | `scripts/bundles/pnpm/package.json`、`package-lock.json` | 增 | pnpm 的清单和锁文件 |
| 4 | `scripts/prepare/npm-bundle-utils.js` | 增 | 三个准备脚本共用的部分 |
| 5 | `scripts/prepare/prepare-opencode-plugin.js`、`prepare-mcp-bundles.js`、`prepare-pnpm.js` | 增 | 三个准备脚本 |
| 6 | `scripts/prepare/prepare-all.js` | 改 | mcp、pnpm 进 Phase 2；插件排在所有 Phase 2 之后 |
| 7 | `package.json`（crate） | 改 | 三个 `prepare:*` 脚本；三条 `extraResources` |
| 8 | `scripts/dev/ensure-resources.js` | 改 | 三个目录列为可选资源 |
| 9 | `nuwa-electron-shell/.gitignore`（壳根） | 改 | 忽略三个生成的资源目录 |
| 10 | `scripts/client/prepare.mjs`（根） | 改 | `resourceSpecs` 加三项，插件排在 nuwaxcode 之后 |
| 11 | `third-party/source-components.json`、`third-party/licenses/opencode-plugin.txt`、`nuwax-mcp.txt`、`pnpm.txt`（根） | 改、增 | 第三方组件声明和许可证全文 |
| 12 | `src/main/services/system/bundledRuntime.ts` | 增 | 随包目录的查找、npx 改写规则 |
| 13 | `src/main/services/packages/mcp.ts:444-470` | 改 | `resolveServersConfig` 接上改写 |
| 14 | `src/main/services/system/mcpCacheWarmup.ts:261-304` | 改 | 预热跳过已随包的包 |
| 15 | `src/main/services/utils/atomicDirCopy.ts` | 增 | 先复制到临时目录再整体换入 |
| 16 | `src/main/services/engines/acp/opencodePluginShare.ts:178-211` | 改 | 随包插件优先；并发共用一次复制；后台预复制 |
| 17 | `src/main/bootstrap/startup.ts` | 改 | 启动后在后台预复制插件 |
| 18 | `src/main/services/system/dependencyInstaller.ts:107-177` | 改 | pnpm 先从随包目录复制 |
| 19 | `src/main/services/system/dependencies.ts:455-491` | 改 | 同步失败不记状态 |
| 20 | 测试 | 增、改 | 见各任务的「测试」 |

## 实施顺序

四个任务前后依赖：任务 2、3、4 的运行时代码都读任务 1 产出的目录布局，所以任务 1 先定下布局（文件和清单格式），之后任务 2、3、4 可以并行，它们改的文件互不重叠。

### 任务 0：动手前在 Windows 验收机上验证一次

pnpm 的入口垫片在 Windows 上是 npm 生成的三个普通文件。按 npm 源码推断，复制到别的目录后能直接用，但没在 Windows 上试过。先验证，不行就改方案，免得做完再返工。

- [ ] **第 1 步：在 Windows 验收机上复制一份 pnpm 并运行**。PowerShell 脚本写成文件传过去再执行（那台机器的 ssh 默认是 Git Bash）。用完删掉临时目录。

  ```powershell
  $src = "$env:USERPROFILE\.nuwax\node_modules"
  $dst = "$env:TEMP\nuwax-pnpm-shim-probe\node_modules"
  New-Item -ItemType Directory -Force "$dst\.bin" | Out-Null
  Copy-Item -Recurse "$src\pnpm" "$dst\pnpm"
  Copy-Item "$src\.bin\pnpm*" "$dst\.bin\"
  Select-String -Path "$dst\.bin\pnpm.cmd" -Pattern "pnpm.cjs"
  & "$dst\.bin\pnpm.cmd" --version
  Remove-Item -Recurse -Force "$env:TEMP\nuwax-pnpm-shim-probe"
  ```

  通过标准：`pnpm.cmd` 里引用目标是按垫片自身位置写的（`%dp0%\..\pnpm\bin\pnpm.cjs` 这类），`--version` 打印 10.30.3。机器上没装客户端、没有这份目录的话，在任意目录 `npm install pnpm@10.30.3` 得到同样的结构再测。

  不通过：停下来，把任务 4 的 pnpm 部分改成运行时自己生成垫片，并在本文「偏离记录」里写明原因。

### 任务 1：构建侧——清单、准备脚本和登记

**产出（后面三个任务要用）**

- `resources/opencode-plugin/`：`.version`（引擎版本）、`package.json`（带 `version` 字段，值是插件版本）、`node_modules/`。
- `resources/mcp/manifest.json`，格式如下；`entry` 相对这个目录，用正斜杠：

  ```json
  {
    "schema": 1,
    "packages": {
      "@nuwax-ai/chrome-devtools-mcp": {
        "version": "1.10.2",
        "entry": "node_modules/@nuwax-ai/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js",
        "env": { "CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS": "1" }
      }
    }
  }
  ```

- `resources/pnpm/`：`package.json`（带 `version` 字段，值是 pnpm 版本）、`package-lock.json`、`node_modules/pnpm/`、`node_modules/.bin/`（`pnpm`、`pnpx` 两个入口；Windows 上各有 `.cmd`、`.ps1`）。
- `scripts/prepare/npm-bundle-utils.js` 导出：

  | 函数 | 作用 |
  |---|---|
  | `stageNpmBundle(name, { bundlesDir, resourcesDir, npmCmd, stampVersionFrom })` | 把 `scripts/bundles/<name>/` 的 `package.json` 和锁文件复制进 `resources/<name>/`（先清空），就地执行 `npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund`。`stampVersionFrom` 给了包名时，把那个包装出来的版本写进目标 `package.json` 的 `version`。异步，返回目标目录 |
  | `resolveNpxBinEntry(pkg)` | npm 选入口的规则，返回 `{ binName, target }`，选不出来抛错 |
  | `readEngineVersion(resourcesDir)` | 读 `resources/nuwaxcode/.version`，去掉首尾空白 |
  | `assertBundledVersion(label, actual, expected)` | 两个版本不相等就抛错，错误信息写明两者 |
  | `mcpInitializeHandshake({ node, entry, args, env, timeoutMs })` | 用 `node` 启动入口，发一个 `initialize` 请求，等到 `id` 为 1 的应答就关掉进程并返回 `serverInfo`；超时或进程先退出则拒绝 |
  | `writeLicenseText({ licenseDir, file, packages })` | 把几个包的许可证全文合并写入 `licenseDir/file`，内容没变就不写 |

- 三个准备脚本都以 `if (require.main === module) main();` 结尾，并导出自己的校验函数，供测试加载。

**步骤**

- [x] **第 1 步：建三份清单，生成锁文件。**

  `scripts/bundles/opencode-plugin/package.json`：

  ```json
  { "name": "nuwax-bundled-opencode-plugin", "private": true,
    "dependencies": { "@opencode-ai/plugin": "1.17.11" } }
  ```

  `scripts/bundles/mcp/package.json` 的 `dependencies` 是三个 MCP 包的精确版本，写法相同。`scripts/bundles/mcp/bundle.json`：

  ```json
  { "schema": 1,
    "launchEnv": { "@nuwax-ai/chrome-devtools-mcp": { "CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS": "1" } } }
  ```

  `scripts/bundles/pnpm/package.json` 的 `dependencies` 是 `"pnpm": "10.30.3"`。三个目录里各跑一次：

  ```bash
  npm install --package-lock-only --ignore-scripts --registry=https://registry.npmjs.org
  ```

  对官方源生成，是为了让锁文件里的下载地址指向 `registry.npmjs.org`；npm 在构建时会把它换成当前配置的源，写别的域名就不会被换。通过标准：三份锁文件里的包数分别是 23、106、1，`git status` 里只多出这几份清单和锁文件，没有 `node_modules`。

- [x] **第 2 步：写 `npm-bundle-utils.js`。**

  `resolveNpxBinEntry` 照搬随包 npm 11.9.0 的 `libnpmexec/lib/get-bin-from-manifest.js`：所有 `bin` 指向同一个文件（或只有一个）时取第一个；否则取名字等于包名去掉 scope 的那个；都没有就抛 `could not determine executable to run`。

- [x] **第 3 步：写三个准备脚本。**

  | 脚本 | 步骤 |
  |---|---|
  | `prepare-opencode-plugin.js` | `stageNpmBundle("opencode-plugin", { stampVersionFrom: "@opencode-ai/plugin" })` → 断言 `node_modules/@opencode-ai/plugin/package.json` 的版本等于 `readEngineVersion()` → 写 `.version` → `writeLicenseText` 写 `opencode-plugin.txt` |
  | `prepare-mcp-bundles.js` | `stageNpmBundle("mcp")` → 对清单里的每个包：读 `package.json`，`resolveNpxBinEntry`，确认入口文件存在，用 `process.execPath` 做一次 `mcpInitializeHandshake`（限时 15 秒）→ 写 `manifest.json`（版本、入口、`bundle.json` 里对应的 `launchEnv`）→ `writeLicenseText` 写 `nuwax-mcp.txt`（三个包） |
  | `prepare-pnpm.js` | `stageNpmBundle("pnpm", { stampVersionFrom: "pnpm" })` → 用正则 `/\{\s*name:\s*"pnpm",[^}]*installVersion:\s*"([^"]+)"/` 从 `src/main/services/system/dependencyChecker.ts` 读出 `installVersion`，断言和装出来的版本相等 → 确认 `node_modules/.bin/` 下有 `pnpm` 和 `pnpx`（Windows 上是 `.cmd`）→ `writeLicenseText` 写 `pnpm.txt` |

  三个脚本的许可证文件写到仓库根的 `third-party/licenses/`（从 `projectRoot` 往上三级）。

- [x] **第 4 步：直接跑三个脚本，确认产物。** 脚本登记到 `package.json` 是下一步的事，这一步先用 `node` 直接跑。

  ```bash
  node scripts/prepare/prepare-opencode-plugin.js && node scripts/prepare/prepare-mcp-bundles.js && node scripts/prepare/prepare-pnpm.js
  ```

  通过标准：三个目录的产物和上面「产出」一致；`resources/mcp/manifest.json` 的三个入口是 `build/src/bin/chrome-devtools-mcp.js`、`dist/server/stdio.js`、`dist/index.js`；握手全部通过。

- [x] **第 5 步：登记。**

  | 位置 | 改动 |
  |---|---|
  | `package.json`（crate）的 `scripts` | `prepare:opencode-plugin`、`prepare:mcp`、`prepare:pnpm`，分别指向三个脚本 |
  | `package.json`（crate）的 `build.extraResources` | `resources/opencode-plugin` → `opencode-plugin` 和 `resources/mcp` → `mcp`，过滤 `["**/*", "!**/*.d.ts", "!**/*.map", "!**/node_modules/.bin/**"]`；`resources/pnpm` → `pnpm`，过滤 `["**/*"]` |
  | `scripts/prepare/prepare-all.js` | Phase 2 的数组加 `prepare:mcp`、`prepare:pnpm`；Phase 2 的 `runParallel` 之后加一段 `runSequential(["prepare:opencode-plugin"])`，失败就退出。插件要读 nuwaxcode 的版本，不能和它并行 |
  | `scripts/dev/ensure-resources.js` 的 `RESOURCES` | 三项，`required: false`。判据文件分别是 `.version`、`manifest.json`、`node_modules/pnpm/package.json` |
  | `nuwa-electron-shell/.gitignore` | 加 `crates/agent-electron-client/resources/opencode-plugin/`、`…/resources/mcp/`、`…/resources/pnpm/`，各带一行注释说明由哪个脚本生成 |
  | `scripts/client/prepare.mjs`（根）的 `resourceSpecs` | `nuwaxcode` 之后加 `opencode-plugin`（判据文件 `opencode-plugin/.version`），末尾加 `mcp`（`mcp/manifest.json`）和 `pnpm`（`pnpm/node_modules/pnpm/package.json`） |
  | `third-party/source-components.json`（根） | `components` 里加三项，写法照 `agent-desktop`：`resourceDirectory` 等于键名，`checkIntegrity: true`，`modified: false`。`opencode-plugin` 和 `pnpm` 的 `version` 写 `"auto"`；`mcp` 不写 `version`。`license` 依次是 `MIT`、`(Apache-2.0 AND MIT)`、`MIT`；`licenseFile` 依次指向三个许可证文件；`sourceUrl` 取各包 `package.json` 的 `repository.url` |

- [x] **第 6 步：跑登记后的全链路和静态检查。**

  ```bash
  npm run prepare:all
  ```

  ```bash
  npm run test:scripts
  ```

  ```bash
  npm run check:boundaries && npm run check:appdir
  ```

  第三方组件声明在仓库根跑，输出指到仓库外，免得弄脏工作区：

  ```bash
  node scripts/generate-third-party-notices.mjs --strict --out /tmp/nuwax-third-party-out
  ```

  通过标准：`prepare:all` 三个新脚本都执行并成功；严格模式退出码为 0。本机 `resources/` 下如果有旧沙箱残留目录（`sandbox-helper` 等），严格模式会报它们未登记，和本改动无关，换一个干净的检出跑。

**测试**：`tests/scripts/prepare-bundled-runtime.test.ts`（新，用 `createRequire` 加载脚本，写法照 `prepare-claude-code-acp-ts.test.ts`）；`scripts/client-prepare.test.mjs`（根）加一条。

- `resolveNpxBinEntry`：三个包的 `bin` 夹具分别得到 `chrome-devtools-mcp`、`openui-mcp`、`nuwax-ask-question-mcp`；两个不同的入口且都不等于包名时抛错。
- `assertBundledVersion`：`1.17.11` 对 `1.17.10` 抛错，信息里同时出现两个版本；相等时不抛。
- `prepare-pnpm.js` 导出的 `readPnpmInstallVersion(source)`：对 `dependencyChecker.ts` 的一段原文返回 `10.30.3`；找不到时抛错。
- `prepare-mcp-bundles.js` 导出的 `buildManifest({ bundlePackageJson, bundleJson, resolveEntry, readInstalledVersion })`：给定清单和 `bundle.json`，输出的 `packages` 里有三项，chrome-devtools 那项带 `env`，另外两项不带。
- 根 `client-prepare.test.mjs`：`resourceSpecs(client, "darwin", "arm64")` 的名字里有 `opencode-plugin`、`mcp`、`pnpm`，且 `opencode-plugin` 紧跟在 `nuwaxcode` 后面。

建议提交点：`build(shell): 内置插件、MCP 包与 pnpm 的随包清单和准备脚本`。

### 任务 2：运行时——MCP 按随包入口启动

**依赖**：任务 1 的 `resources/mcp/manifest.json` 格式。

**产出**：`src/main/services/system/bundledRuntime.ts`

```ts
export interface BundledPackage { name: string; version: string }
export interface BundledOpencodePlugin extends BundledPackage { dir: string }
export interface BundledMcpPackage extends BundledPackage {
  entry: string;                 // 入口脚本的绝对路径
  env?: Record<string, string>;  // 随包启动时要加的环境变量
}
export interface BundledPnpm extends BundledPackage { packageDir: string; binDir: string }

export function isBundledRuntimeEnabled(): boolean;
export function getBundledOpencodePlugin(): BundledOpencodePlugin | null;
export function getBundledMcpPackage(name: string): BundledMcpPackage | null;
export function getBundledPnpm(): BundledPnpm | null;
export function parseNpxPackageSpec(spec: string): { name: string; range: string | null } | null;
export function resolveBundledMcpLaunch(
  command: string,
  args: readonly string[],
  lookup?: (name: string) => BundledMcpPackage | null,
  nodeBin?: string | null,
): { command: string; args: string[]; package: BundledMcpPackage } | null;
```

- 四个 `get…` 和 `isBundledRuntimeEnabled`：开关打开时都返回 `null` 或 `false`。读文件出任何错（目录不在、清单损坏、入口文件不在）都返回 `null`，不抛。资源路径用 `getResourcesPath()`，三个目录名是 `opencode-plugin`、`mcp`、`pnpm`。
- `getBundledMcpPackage(name)`：读 `mcp/manifest.json`（读成功后在模块里缓存）。清单里的 `entry` 按正斜杠拆开，用 `path.join` 拼到目录后面，三个平台通用。清单里没有这个包、`schema` 不是 1、入口文件不在，都返回 `null`。
- `getBundledOpencodePlugin`：`.version` 非空且 `package.json` 在才算有；`version` 取 `.version`。
- `getBundledPnpm`：版本取 `node_modules/pnpm/package.json`；`node_modules/.bin/pnpm`（Windows 上是 `pnpm.cmd`）在才算有。
- `parseNpxPackageSpec`：`@scope/pkg@latest` 得 `{ name: "@scope/pkg", range: "latest" }`；不带版本时 `range` 是 `null`。以 `-` 开头、含路径分隔符但不是 scope 的（`user/repo`、`./x`、`file:…`）返回 `null`。
- `resolveBundledMcpLaunch` 的规则，按顺序：
  1. 命令的 basename 去掉 `.cmd`、`.exe`、`.bat` 后缀后不是 `npx`，返回 `null`。
  2. 开头连续的 `-y`、`--yes`、`-q`、`--quiet` 跳过；遇到别的以 `-` 开头的项（比如 `-p`）返回 `null`。
  3. 第一个不以 `-` 开头的项是包。解析不了、`lookup` 找不到，返回 `null`。
  4. `range` 是 `null`、`latest` 或恰好等于随包版本才改写，否则返回 `null`。
  5. `nodeBin` 是 `null` 返回 `null`。否则返回 `{ command: nodeBin, args: [entry, ...包名后面的其余参数], package }`。
- `nodeBin` 的默认值取 `binaryLocator.ts` 的 `getNodeBinPathWithFallback()`，不要从 `dependencies.ts` 拿，会形成循环依赖。

**步骤**

- [x] **第 1 步：写 `bundledRuntime.ts` 和它的测试。**
- [x] **第 2 步：`mcp.ts` 的 `resolveServersConfig` 接上改写。** 在 `resolveNpmCliCommand` 之前插入：

  ```ts
  const bundledLaunch = resolveBundledMcpLaunch(resolvedUv.command, resolvedUv.args);
  if (bundledLaunch) {
    result[name] = {
      command: bundledLaunch.command,
      args: bundledLaunch.args,
      env: { ...appEnv, ...(bundledLaunch.package.env ?? {}), ...(entry.env || {}) },
      // persistent / allowTools / denyTools 三个字段照原样带过去
    };
    continue;
  }
  ```

  日志记一行 `[McpProxy] Using bundled <包名>@<版本> for "<name>"`。同一个 `name` 只记第一次 `info`，之后记 `debug`，因为这个函数每个会话都会调用。

- [x] **第 3 步：预热跳过已随包的包。** `mcpCacheWarmup.ts` 的 `warmupMcpNpxCache` 里，`specs` 改成先过滤：

  ```ts
  const specs = [...MCP_WARMUP_SPECS].filter(
    (spec) => !resolveBundledMcpLaunch("npx", ["-y", spec]),
  );
  if (specs.length === 0) return empty("all bundled");
  ```

  放在 `resolveWarmupNpxCommand()` 之前。后面的幂等判断和状态文件都用过滤后的 `specs`。

- [x] **第 4 步：跑测试。**

  ```bash
  npm run test:run -- src/main/services/system/bundledRuntime.test.ts src/main/services/packages/mcp.test.ts src/main/services/system/mcpCacheWarmup.test.ts
  ```

**测试**

`src/main/services/system/bundledRuntime.test.ts`（新，用真实临时目录，`vi.mock("./appPaths")` 和 `vi.mock("./binaryLocator")`）：

- `parseNpxPackageSpec`：`pkg`、`pkg@latest`、`pkg@1.2.3`、`@scope/pkg`、`@scope/pkg@^1.0.0`、`user/repo`、`./local`、`-y` 八个输入的输出。
- `resolveBundledMcpLaunch` 用注入的 `lookup`，覆盖规格第 9 节的八种输入：

  | 输入 | 期望 |
  |---|---|
  | `["-y", "pkg"]` | 改写 |
  | `["-y", "pkg@latest"]` | 改写 |
  | `["-y", "pkg@1.0.0"]`（随包就是 1.0.0） | 改写 |
  | `["-y", "pkg@1.0.1"]` | `null` |
  | `["-y", "pkg@^1.0.0"]` | `null` |
  | `["-y", "other-pkg"]` | `null` |
  | `lookup` 返回 `null` | `null` |
  | `NUWAX_DISABLE_BUNDLED_RUNTIME=1` | `null` |

- 参数转发：`["-y", "pkg@latest", "--maxTabs=10", "--no-usage-statistics"]` 的 `args` 是 `["/entry.js", "--maxTabs=10", "--no-usage-statistics"]`；`--yes` 和 `-q -y` 结果相同；`["-p", "a", "-y", "pkg"]` 返回 `null`；`["npx.cmd", "-y", "pkg"]` 在 basename 判断上算 `npx`。
- 清单读取，用临时目录搭夹具：正常返回；入口文件删掉后返回 `null`；清单里没有这个包返回 `null`；清单不是合法 JSON 返回 `null`。
- `getBundledPnpm`：`.bin/pnpm` 删掉后返回 `null`。

`src/main/services/packages/mcp.test.ts` 加一个 `describe`（文件顶部加 `vi.mock("../system/bundledRuntime", () => ({ resolveBundledMcpLaunch: vi.fn(() => null) }))`，默认返回 `null`，现有用例的行为不变）：

- 改写生效时，`resolveServersConfig` 的输出是 `{ command: "/node", args: ["/entry.js", "--maxTabs=10"], persistent: true, env: { PATH: "/x", CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1", CUSTOM: "1" } }`，对应输入 `{ command: "npx", args: ["-y", "@nuwax-ai/chrome-devtools-mcp@latest", "--maxTabs=10"], persistent: true, env: { CUSTOM: "1" } }`。条目自己写的同名环境变量优先于随包的。
- 改写返回 `null` 时，非 Windows 上命令还是 `npx`。

`src/main/services/system/mcpCacheWarmup.test.ts` 加两条（`vi.mock("./bundledRuntime")`，让 `resolveBundledMcpLaunch` 对 `nuwax-ask-question-mcp@latest` 返回一个对象）：

- 三个包里一个已随包：`spawnNpx` 只被另外两个调用。
- 三个包全部随包：`spawnNpx` 没被调用，结果是 `{ skipped: true, reason: "all bundled" }`，没写状态文件。

建议提交点：`feat(shell): 内置 MCP 按随包入口启动，不再走 npx`。

### 任务 3：运行时——插件从随包目录复制

**依赖**：任务 1 的 `resources/opencode-plugin/` 布局，任务 2 的 `getBundledOpencodePlugin`。

**产出**：`src/main/services/utils/atomicDirCopy.ts`

```ts
export async function copyDirReplacing(
  src: string,
  dest: string,
  options?: { rename?: typeof fs.promises.rename },
): Promise<void>;
```

做法：在 `dest` 的同级建 `.<名字>.new-<8 位随机>`，用 `fs.promises.cp(src, staging, { recursive: true, verbatimSymlinks: true })` 异步复制（`verbatimSymlinks` 必须是 `true`，否则相对符号链接会变成指向来源的绝对链接）。`dest` 存在就先改名成 `.<名字>.old-<随机>` 让位，再把临时目录改名成 `dest`，最后删掉旧目录。任何一步失败：删掉临时目录；旧目录已经让位的，改回 `dest`；然后抛出。`options.rename` 只是给测试注入失败用的。

**步骤**

- [x] **第 1 步：写 `atomicDirCopy.ts` 和它的测试。**
- [x] **第 2 步：改 `opencodePluginShare.ts`。**

  | 改动 | 内容 |
  |---|---|
  | `ensureSharedOpencodePlugin(version)` | 共享目录已就绪照旧直接返回。否则进入一个模块级的进行中任务：已有任务就返回同一个 Promise，没有就新建，结束后清掉。对应规格 P6 |
  | 新增内部函数 `copyBundledPlugin(bundled, sharedDir)` | 调 `copyDirReplacing`，成功记一行 info，带耗时 |
  | 进行中任务的内容 | `getBundledOpencodePlugin()` 有且版本等于 `version`：`copyBundledPlugin`，成功返回 `{ ok: true, sharedDir }`，失败记 warn 后往下走。往下的内容就是现有的 npm 安装路径，原样保留（规格 P3、P4） |
  | 新增导出 `warmSharedOpencodePlugin(): Promise<boolean>` | 引擎版本、随包插件都有且版本相等，并且共享目录未就绪时，调 `copyBundledPlugin`。只复制，复制失败不回落 npm（后台不该自己跑安装）。返回是否就绪 |

- [x] **第 3 步：`startup.ts` 在 MCP 代理配置初始化之后加后台预复制。**

  ```ts
  setImmediate(() => {
    void import("../services/engines/acp/opencodePluginShare")
      .then((m) => m.warmSharedOpencodePlugin())
      .catch((err) => log.warn("[Init] Bundled plugin warm-up failed:", err));
  });
  ```

- [x] **第 4 步：跑测试。**

  ```bash
  npm run test:run -- src/main/services/utils/atomicDirCopy.test.ts src/main/services/engines/acp/opencodePluginShare.test.ts
  ```

**测试**

`src/main/services/utils/atomicDirCopy.test.ts`（新，真实临时目录）：

- 复制嵌套目录，并替换掉已有的 `dest`：旧文件不在，新文件在。
- `src` 里有一个相对符号链接（`link -> ../target.txt`）：复制后它还是符号链接，目标字符串不变。
- `src` 不存在：拒绝；原有的 `dest` 内容不变；同级没有 `.xxx.new-*` 或 `.xxx.old-*` 残留。
- 注入的 `rename` 第二次调用抛错（旧目录已让位、新目录换入失败）：拒绝；旧目录回到了 `dest`，内容不变；没有残留。

`src/main/services/engines/acp/opencodePluginShare.test.ts` 加五条。文件顶部加 `vi.mock("child_process", () => ({ spawn: vi.fn(), execFile: vi.fn() }))`，`spawn` 用来断言有没有跑 npm。走 npm 的用例里，`spawn` 返回一个假的子进程：`EventEmitter`，带 `stderr` 和 `stdin`，下一次事件循环以退出码 1 触发 `close`；这种用例同时断言结果是 `ok: false`。随包夹具放在 `mockResources/opencode-plugin/`：`.version` 写 `1.17.5`，`node_modules/@opencode-ai/plugin/index.js` 随便写点内容。

- 随包命中：`ensureSharedOpencodePlugin("1.17.5")` 返回 `ok: true`，共享目录里有那个 `index.js`，`spawn` 没被调用。
- 随包 `.version` 是 `1.17.4`：`spawn` 被调用，结果是 `ok: false`。
- `vi.mock` 掉 `atomicDirCopy` 让它拒绝（这个 mock 工厂里默认用 `vi.importActual` 给出真实实现，只有本条用例把它覆盖成拒绝）：回落到 npm（`spawn` 被调用，结果是 `ok: false`），共享目录的父目录下没有 `.1.17.5.new-*` 残留。
- 并发：让 `copyDirReplacing` 慢 50 毫秒，同时发两次 `ensureSharedOpencodePlugin("1.17.5")`：它只被调用一次，两个结果都是 `ok: true`。
- `warmSharedOpencodePlugin`：随包命中时返回 `true` 且共享目录就绪，`spawn` 没被调用；随包目录不存在时返回 `false`。

建议提交点：`feat(shell): 引擎插件从随包目录复制，不再 npm install`。

### 任务 4：运行时——pnpm 从随包目录复制，安装失败不记状态

**依赖**：任务 1 的 `resources/pnpm/` 布局，任务 2 的 `getBundledPnpm`，任务 3 的 `copyDirReplacing`。

**步骤**

- [x] **第 1 步：`dependencyInstaller.ts` 的 `_installNpmPackageImpl` 里，在确认 `package.json` 存在之后、`runNpmInstall` 之前插入随包分支。**

  条件：包名是 `pnpm`、调用方给了版本、`getBundledPnpm()` 有且版本等于调用方给的版本（去掉开头的 `v`）。满足时调新函数：

  ```ts
  async function installPnpmFromBundle(
    bundled: BundledPnpm,
    appDataDir: string,
  ): Promise<{ success: boolean; version?: string; binPath?: string; error?: string }>
  ```

  1. `copyDirReplacing(bundled.packageDir, <appDataDir>/node_modules/pnpm)`。
  2. 把 `bundled.binDir` 下的每一项原样复制到 `<appDataDir>/node_modules/.bin/`：目标已存在先 `rm`（只删链接本身），再 `fs.promises.cp(from, to, { verbatimSymlinks: true })`。
  3. 把 `"pnpm": "^<版本>"` 写进 `<appDataDir>/package.json` 的 `dependencies`，其他字段和其他依赖项不动。
  4. 用 `detectNpmPackage("pnpm", "pnpm")` 复核：已安装、版本相等、`binPath` 有，才算成功。

  随包分支成功就直接返回；不满足条件或复制失败，照旧走 npm（规格 Q1–Q3）。

- [x] **第 2 步：`dependencies.ts` 的 `syncInitDependencies` 改成全部成功才记状态。** 循环里记一个 `allOk`；有安装失败就 `allOk = false` 并记 warn。`setInitDepsState` 只在 `allOk` 时调用，否则记一行说明下次启动会重试（规格 Q4）。

- [x] **第 3 步：跑测试。**

  ```bash
  npm run test:run -- src/main/services/system/dependencyInstaller.bundle.test.ts src/main/services/system/dependencies.sync.test.ts
  ```

**测试**

`src/main/services/system/dependencyInstaller.bundle.test.ts`（新，真实临时目录；`vi.mock` 掉 `electron`、`electron-log`、`child_process`、`./appPaths`（含 `getResourcesPath`）、`./appEnv`、`./shellEnv`）。随包夹具：`resources/pnpm/node_modules/pnpm/package.json`（`version: 10.30.3`）、`bin/pnpm.cjs`，`.bin/pnpm` 是指向 `../pnpm/bin/pnpm.cjs` 的相对符号链接。

- 命中：`installNpmPackage("pnpm", { version: "10.30.3" })` 返回 `{ success: true, version: "10.30.3" }`，`spawn` 没被调用；数据目录的 `node_modules/.bin/pnpm` 还是符号链接，`readlinkSync` 的结果仍是 `../pnpm/bin/pnpm.cjs`；`package.json` 的 `dependencies.pnpm` 是 `"^10.30.3"`。
- 数据目录的 `package.json` 原本是 `{ "name": "nuwax", "private": true, "dependencies": { "other": "^1.0.0" } }`：写入后 `name`、`private`、`other` 都还在。
- 要装的版本是 `10.30.4`：`spawn` 被调用。
- 随包目录不存在：`spawn` 被调用。
- `NUWAX_DISABLE_BUNDLED_RUNTIME=1`：`spawn` 被调用。
- `vi.mock` 掉 `atomicDirCopy` 让它拒绝（写法同任务 3，默认仍是真实实现）：`spawn` 被调用，数据目录下没有 `.pnpm.new-*` 残留。

`src/main/services/system/dependencies.sync.test.ts`（新；`vi.mock("./dependencyInstaller")` 提供 `installNpmPackage`，`vi.mock("./appPaths")` 提供 `setInitDepsState`，`vi.mock("electron")` 让 `app.getVersion()` 返回 `9.9.9`）：

- `installNpmPackage` 返回 `{ success: false }`：`setInitDepsState` 没被调用。
- 返回 `{ success: true }`：`setInitDepsState` 被调用，参数是 `{ appVersion: "9.9.9", packages: { pnpm: "10.30.3" } }`。

建议提交点：`fix(shell): pnpm 从随包目录复制，安装失败不再记为已同步`。

### 收尾：整体验证

- [x] **第 1 步：域内测试和静态检查全绿。**

  ```bash
  npm run test:run -- src/main/services/system src/main/services/packages/mcp.test.ts src/main/services/engines/acp/opencodePluginShare.test.ts src/main/services/utils/atomicDirCopy.test.ts
  ```

  ```bash
  npm run test:scripts && npm run check:boundaries && npm run check:appdir && npm run typecheck:main
  ```

  在仓库根：

  ```bash
  npm run test:scripts
  ```

  ```bash
  npm run test:commercial
  ```

- [ ] **第 2 步：本机打一个 macOS 包，核对三个目录进了包。**

  ```bash
  npm run pack
  ```

  通过标准：`Nuwax.app/Contents/Resources/` 下有 `opencode-plugin/`、`mcp/`、`pnpm/`；前两个里搜不到 `.d.ts`、`.map` 和 `node_modules/.bin`；`mcp/manifest.json` 的三个入口文件都在；`pnpm/node_modules/.bin/` 里是 `pnpm`、`pnpx` 两个相对符号链接。

- [ ] **第 3 步：开发模式跑一轮，看日志。** 前提是本机已经跑过 `npm run prepare:all`（`npm run dev` 只自动补必需资源，这三个是可选的）。删掉 `~/.nuwax/shared/opencode-plugin/` 后启动：日志有 `Copied bundled plugin`；新建会话：没有 `OpencodePluginShare` 的 40 秒安装；`[McpProxy] Using bundled` 三行都在；`[McpWarmup] done` 不再出现这三个包；依赖页显示 pnpm 已安装。

- [ ] **第 4 步：打包验证和真机验收，由你安排。** `package-validation` 用两次（Windows x64、macOS arm64）。真机做规格第 6 节的 N1–N10：Windows 联网、断网各一轮，断网那轮同时确认路径长度（N8）。

## 证明成立的测试

- 验证方式：各任务列的单测覆盖四条行为契约（规格第 5 节的 P1–P6、M1–M4、Q1–Q5）里能自动验证的部分。随包插件被 nuwaxcode（Bun）正常加载、Windows 上复制的耗时和杀毒软件影响、Windows 路径长度这三件只有真机能回答，放在收尾第 4 步。
- 回归范围：客户端 `npm run test:scripts`（构建脚本）、`check:boundaries`、`check:appdir`、`typecheck:main`；根 `npm run test:scripts`（`resourceSpecs` 和第三方声明）；提测前根 `npm run test:commercial`。

## 风险与回退

| 风险 | 缓解 | 回退方式 |
|---|---|---|
| 随包插件被引擎加载时出问题（Node 测过，引擎是 Bun） | 真机断网一轮确认会话正常 | `NUWAX_DISABLE_BUNDLED_RUNTIME=1` 回到 npm 安装；或 revert |
| Windows 上换入共享目录失败（junction 指着它，目录被占用） | 复制失败回落 npm，单测覆盖 | 同上 |
| 安装失败不再记状态后，同步一直失败的机器每次启动都重试，最长等 120 秒超时 | 只发生在随包复制也失败时（磁盘满、权限）；正常路径复制约一秒就成功 | revert `dependencies.ts` 的那处改动 |
| Windows 路径长度贴着 260 | 目录取短名，就地安装 | 依赖树变化导致超限时再调整目录名或暂存方式 |
| 联网用户的 MCP 包不再静默跟随 npm 上的 latest | 已定接受；升级靠人工提 PR 改 `scripts/bundles/mcp/package.json` 并重新生成锁文件 | 后端写精确版本可让单个包走回 npx |

## 偏离记录

实现由子代理逐任务完成，每个任务另有一次评审，整条分支又做了一次整体评审和一轮修复。执行期间没有按任务逐步提交，下面记的偏离不对应单独的提交。

执行前改掉的（预检发现，都是计划文本的问题）：

- 分支基于 `origin/release/v3.4.0` 的 `6defb001`，不是本地落后两个提交的那份 `release/v3.4.0`。
- 任务 3 的测试夹具要带 `package.json`：任务 2 的 getter 要求它在，任务 3 的测试清单漏列了。
- 锁文件的「包数」按实装（非 optional）的口径核对，期望 23、106、1。插件锁里另有 9 条 optional 的平台二进制条目，`npm ci --omit=optional` 不装。
- `third-party/source-components.json` 的 `mcp` 条目只能有一个 `sourceUrl`，取 chrome-devtools-mcp 的仓库地址，另外两个包的地址写进 `notes`。
- 根 `resourceSpecs` 里新增的三项不是可选项：规格说它供 `npm run setup` 和 doctor 用，三个目录要准备齐。
- 许可证全文只收顶层组件（三个 MCP 包、插件、pnpm），传递依赖不展开，和现有随包资源的做法一致。

实现中发现并改掉的（计划本身的错）：

- **后台预热必须和会话里的安装共用同一个进行中的任务。** 规格第 5 节的 P6 要求复用同一次进行中的任务，计划却让启动时的预热直接复制：预热进行中来了会话，两边各复制一份，失败的一边回落 npm。现在两边以共享目录为键共用一个任务，是否允许回落 npm 由先到的调用方决定。
- **复制完成后删旧目录失败不算复制失败。** 新内容已经就位，旧目录删不掉只记一条警告；回滚也失败时才抛错，错误信息里带 `.old` 目录的路径。按计划的写法，一次成功的复制会被当成失败去回落 npm，在内网里就是再等 40 秒超时。
- **`@opencode-ai/plugin` 的 npm 包不带许可证文本。** 准备脚本生成的声明里只有 SPDX 标注。上游仓库同一个 tag 的 LICENSE 和仓库里已有的 `third-party/licenses/nuwaxcode.txt` 逐字节相同，入库一份 `scripts/bundles/opencode-plugin/LICENSE` 作为兜底。

实现偏差，评审前已纠正（计划不变）：

- `getBundledPnpm().packageDir` 被任务 2 实现成随包根目录 `resources/pnpm`，计划的本意是 pnpm 包自己的目录。任务 4 要把它复制到 `<数据目录>/node_modules/pnpm`，照原样会多套一层。任务 4 改成 `resources/pnpm/node_modules/pnpm`，测试的断言和夹具一并更正。

与计划不同、不算缺陷的：

- 复制成功的判据是 `sharedNodeModulesReady`，不以它为准的「没抛错」视同失败。
- 任务 4 先读并检查数据目录的 `package.json`，再开始复制：失败时数据目录没有任何改动，也不必先复制 21 MB 才发现装不进去。
- pnpm 的 `.bin` 垫片逐个复制，不带 `recursive`。出现目录项时随包分支失败并回落 npm，不会留下「看起来就绪」的半成品。
- 真实随包目录的冒烟在数据目录之外的工作目录里执行：pnpm 10 的 `--version` 输出的是最近祖先 `package.json` 里 `packageManager` 钉住的版本，在仓库目录里跑会看到 9.15.5。

整体评审之后修掉的（整条分支评审一次，修复一轮，复审一次）：

- **pnpm 复制中途失败，会留下「看起来已安装」的状态。** 复制分四步，包目录换入之后失败会回落 npm；内网里 npm 也失败，而下一次启动只看包目录在不在，就判成已安装、记为已同步，不再重试，依赖页也不再给安装入口。现在两层防护：依赖声明了启动器却找不到时按「没装」处理；换入之后失败就把刚换入的目录删掉，再回落 npm。
- 只改随包清单或锁文件时，开发机和本机打包会复用旧的随包产物。这三个目录的清单、锁文件和 `bundle.json` 现在算进复用键，CI 发版不受影响。
- 第三方声明里随包插件和 pnpm 的版本原来是空的，现在从随包目录的 `package.json` 读出来。
- 复制中途退出留下的临时目录（插件 34 MB、pnpm 21 MB），以及删不掉的旧目录，会在下一次复制时清掉。换入没成功时不动旧目录，那是原内容唯一的一份。
- 启动时的后台预热由自己保证不跑 npm，不再只靠调用前的检查。
- 随包目录里的入口文件必须是普通文件；开发态判断 pnpm 是否准备好时，一并看启动器在不在。
- `docs/maintenance.md` 加了一条：这几个包每月查新版本，以及怎么升级。
- 补了几处测试：npm 安装参数（`--ignore-scripts` 等）、共享目录已就绪时不重复复制、改写 MCP 启动方式后工具的白名单和黑名单保留、回滚也失败时的报错。
- 12 个新文件补上了末尾换行。

没做的验证与口径：

- **任务 0**（在 Windows 验收机上复制一份 pnpm 并运行）：执行时验收机连不上（ssh 被关闭，直连地址超时）。按原方案（带 npm 生成的垫片）继续。这是合并前必须补的一项。
- **收尾第 1 步的一处口径**：根目录的 `npm run test:scripts` 有 5 条失败，都是本机 makensis 编译 NSIS 脚本的环境性失败（改动之前同样失败，主检出里也一样），其余全部通过。根目录的 `npm run test:commercial` 全部通过。
- **收尾第 2 步**（本机 `npm run pack`）：这个工作区没有 6.2 GB 的工具链缓存，真打包要先做一次 Rust 编译。改用 electron-builder 自己的匹配和复制逻辑，算了三个目录会打进哪些文件，并和本机正式版 3.4.0 的资源目录对照。真实安装包要等 CI 的打包验证或你本机打包。
- **收尾第 3 步**（开发模式跑一轮看日志）：要启动客户端并删 `~/.nuwax/shared/opencode-plugin/`，执行时你的正式客户端正在运行，没有做。
- **收尾第 4 步**（打包验证和真机验收）：按计划由你安排。实机验收时多看两处：
  - 日志里的 `Copied bundled plugin`、`Copied bundled pnpm` 和三行 `[McpProxy] Using bundled`。复制失败会静默回落到原来的 npm 安装，看起来就像功能没生效。
  - 把共享目录换入的那一步只试一次。杀毒软件占着刚写入的文件时可能失败，实测出现再给这一步加重试。全新安装和从上一版升级各测一轮，升级时共享目录已就绪，应当完全不动。

已知限制（已告知）：

- pnpm 条目的打包过滤是 `**/*`（计划原文），会把 322 个 `.d.ts`、`.map`（3.7 MB）一起打进包。可以收紧，不是必须。
- 几个测试文件会建真实的符号链接，只能在类 Unix 平台上跑。仓库里已有 6 个测试文件是同样的做法，CI 的全量单测跑在 Linux 上。
- 项目自己的 `package.json` 里用 `packageManager` 钉了别的 pnpm 版本时，pnpm 会联网去取那个版本，内网里会失败。这是 pnpm 自身的行为，和它怎么装上无关。做 N9 验收时选一个不带这种设定的项目。
