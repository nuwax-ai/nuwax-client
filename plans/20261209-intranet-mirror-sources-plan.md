# 实施计划：客户端镜像源配置（内网的 npm、PyPI 与 Python 解释器镜像）

- 对应 spec：`specs/intranet-network-dependencies.md` 的第 4 节（第一阶段），已定稿（2026-12-09）。给合作伙伴的对接指南 `docs/intranet-private-registry-guide.md` 已写好，功能上线后发出。
- 状态：已实现（2026-12-09 晚至 12-10 凌晨，在独立工作区分支 `codex/feat-mirror-sources` 上）。执行中偏离原计划的地方见文末「偏离记录」。
- 执行方式：按任务逐个做，步骤用复选框跟踪。提交和推送按你的指示执行；每个任务末尾给了建议的提交点。
- 分支：从 `release/v3.4.0` 切 `codex/feat-mirror-sources`，在独立的 worktree 里做（当前检出上有没提交的其他改动）。动手前用 `gh pr list --state merged --limit 5` 复核当前活跃的 release 线，PR 开到那条线。
- 和随包内置的关系：互不依赖。随包内置有自己的计划 `plans/20261209-intranet-bundled-runtime-plan.md`，两件可以并行。
- 路径约定：下面没有写前缀的路径都相对 `nuwa-electron-shell/crates/agent-electron-client/`。

**目标**：管理员在终端上放一个 `~/.nuwax/mirrors.json`（或设几个环境变量），客户端启动后，它拉起的所有子进程就都从内网的私有仓库取 npm 包、Python 包和 Python 解释器；配错了能在 5 秒左右从日志和设置页看出是哪种错。没有配置的机器行为不变。

**做法**：新增一个 system 层模块读配置文件、环境变量和 SQLite 里的旧值，校验后按字段合并成一份生效配置；`getAppEnv()` 里镜像相关的变量统一由一个函数生成，ACP 终端和网页终端各自接上；再加一个只做诊断的检测模块和设置页上的一个只读分组。全部通过环境变量生效，不改任何包管理器的配置文件。

**技术栈**：Electron 主进程 TypeScript、Node 的 `http`/`https`、React + antd（设置页）、vitest。

## 全局约束

以下各条出自规格，对每个任务都有效：

- **配置项六个**：`npmRegistry`、`pypiIndexUrl`、`pythonInstallMirror`、`caCertFile`、`nativeTls`、`insecureHosts`。对外（文件、环境变量、IPC、界面）用 `pypiIndexUrl`；运行时状态里沿用现有的内部字段名 `uvIndexUrl`。
- **来源与优先级**，从高到低，逐个字段生效：服务端下发（第二阶段，本计划只留入口）> `~/.nuwax/mirrors.json` > 环境变量 `NUWAX_NPM_REGISTRY`、`NUWAX_PYPI_INDEX_URL`、`NUWAX_PYTHON_INSTALL_MIRROR`、`NUWAX_CA_CERT_FILE`、`NUWAX_NATIVE_TLS`、`NUWAX_INSECURE_HOSTS`（逗号分隔）> SQLite `settings` 表的 `mirror_config`（兼容旧字段名 `uvIndexUrl`）> 内置预设。
- **校验**：地址只收 `http://` 或 `https://`；npm 仓库地址一律补上末尾的斜杠（引擎内嵌的 Bun 1.3.13 遇到不带斜杠的地址会把路径丢掉）；`caCertFile` 必须是存在的文件；`insecureHosts` 每项是主机名，可以带端口。不合法的字段被忽略、记一条警告，回落到下一个来源。配置文件不是合法 JSON 时整个忽略。
- **输出的环境变量**：`NPM_CONFIG_REGISTRY`、`UV_DEFAULT_INDEX`（替换现有的 `UV_INDEX_URL`）、`UV_PYTHON_INSTALL_MIRROR`、`NODE_EXTRA_CA_CERTS`、`UV_NATIVE_TLS`、`UV_INSECURE_HOST`；只对自定义源输出的三个：`NPM_CONFIG_FETCH_RETRIES=1`（自定义 npm 源）、`COREPACK_NPM_REGISTRY`（自定义 npm 源）、`PIP_INDEX_URL`（自定义 PyPI 源）。
- **公网用户不变**：没有任何自定义项时，环境变量只有 `UV_INDEX_URL` 改名为 `UV_DEFAULT_INDEX` 这一处变化；启动时不检测、不新增联网；设置页不出现镜像源分组。
- **检测只做诊断**：不通过也不切回公网；单个地址限时 5 秒。
- **不做的事**：不在客户端里写凭据，不写 `~/.nuwax/.npmrc`；设置页不提供编辑；不用全局关闭证书校验的 `strict-ssl=false`。
- **日志和抛出的错误用英文**，检测和生效配置的日志固定前缀 `[Mirrors]`；地址里的账号密码不进日志。界面文案走 `t()`，新增的 key 同步四个 locale 文件和 `I18N_KEYS`。
- **数据目录**用 `getAppDataDir()`，源码里不出现 `.nuwax` 字面量（`npm run check:appdir`）。
- **依赖方向**：`services/system` 不能 import `services/packages` 或 `services/engines`；主进程不能 import renderer 的代码（`npm run check:boundaries`）。
- **Git**：不在 `main`、`release/*` 上直接提交；不自行合并 PR。

## 重点复查

下面五种情况规格里隐含了，但真实使用中最容易出问题。每一种在所属任务里都有对应的测试。

1. 配置文件不是合法 JSON，或某一项不合法（不是 http(s) 地址、证书文件不存在、布尔值写错）：客户端照常启动，这一项回落到下一个来源，日志指明是哪一项、什么原因。（任务 1）
2. 地址里带账号密码：日志、检测结果、设置页里都不出现密码。（任务 1、3、4）
3. 配错了地址（主机不通、证书不对、路径 404、要登录）：5 秒左右给出明确的检测结果，不挂住启动。（任务 3）
4. ACP 终端只多出镜像变量，不多出 `NPM_CONFIG_PREFIX`、缓存目录这些隔离变量；引擎显式传进来的同名变量优先于镜像配置。（任务 2）
5. 公网机器上没有任何自定义项：`getAppEnv()` 的输出和现在只差那一个变量名，检测模块一个请求都不发。（任务 2、3）

## 改动文件清单

| # | 文件 | 动作 | 说明 |
|---|---|---|---|
| 1 | `src/main/services/utils/logRedact.ts` | 改 | 加 `redactUrlCredentials` |
| 2 | `src/main/services/system/appEnv.ts:64-87`、`357-384` | 改 | `MirrorConfig` 补四个字段和「哪些是自定义的」；日志脱敏；新增 `buildMirrorEnv`、`getMirrorEnv`；`getAppEnv()` 改用它 |
| 3 | `src/main/services/system/mirrorConfig.ts` | 增 | 读取、校验、按优先级合并 |
| 4 | `src/main/services/system/mirrorProbe.ts` | 增 | 检测，只做诊断 |
| 5 | `src/main/bootstrap/startup.ts:53-66` | 改 | 用新模块生效配置；有自定义项时后台检测 |
| 6 | `src/main/services/engines/acp/acpTerminalManager.ts:84-90` | 改 | 合并镜像变量 |
| 7 | `src/main/services/system/ttydBundledEnvExport.ts:42-48` | 改 | 导出名单加三个变量 |
| 8 | `src/main/ipc/settingsHandlers.ts:86-106` | 改 | `mirror:get` 返回生效配置、来源和检测结果；新增 `mirror:check`；`mirror:set` 走校验 |
| 9 | `src/preload/index.ts:412-416`、`src/shared/types/electron.d.ts:694-705` | 改 | `MirrorAPI` 加 `check`，返回类型更新 |
| 10 | `src/renderer/components/settings/MirrorSettings.tsx` | 增 | 只读分组加检测按钮 |
| 11 | `src/renderer/components/pages/SettingsPage.tsx:510` | 改 | 挂载新分组 |
| 12 | `src/shared/constants.ts`、`src/shared/locales/{zh-CN,zh-TW,zh-HK,en-US}.json` | 改 | `I18N_KEYS.Mirrors` 和 21 条文案 |
| 13 | 测试 | 增、改 | 见各任务的「测试」 |

## 实施顺序

四个任务是前后依赖的：任务 2、3、4 都用任务 1 的生效配置，任务 4 用任务 3 的检测结果。按 1 → 2 → 3 → 4 做。

### 任务 1：配置的读取、校验与合并

**产出**：`src/main/services/system/mirrorConfig.ts`

```ts
export interface MirrorSettings {
  npmRegistry?: string;
  pypiIndexUrl?: string;
  pythonInstallMirror?: string;
  caCertFile?: string;
  nativeTls?: boolean;
  insecureHosts?: string[];
}

export interface ResolvedMirror {
  settings: MirrorSettings & { npmRegistry: string; pypiIndexUrl: string };  // 两项总有值
  sources: Partial<Record<MirrorField, MirrorSource>>;                      // 没有这一项，就是用内置预设
  problems: string[];
}

export const MIRROR_FILE_NAME = "mirrors.json";
export const MIRROR_ENV_VARS: Record<MirrorField, string>;

export function validateMirrorSettings(
  input: unknown,
  fileExists?: (file: string) => boolean,
): { values: Partial<MirrorSettings>; problems: string[] };
export function readMirrorFile(): { file?: unknown; problems: string[] };
export function resolveMirrorConfig(layers: {
  server?: unknown;
  file?: unknown;
  env?: Record<string, string | undefined>;
  sqlite?: unknown;
}): ResolvedMirror;
export function hasCustomMirror(resolved: ResolvedMirror): boolean;
export function applyMirrorConfig(resolved: ResolvedMirror): ResolvedMirror;  // 调 appEnv 的 setMirrorConfig，记一行日志，并保存为「当前生效配置」
export function getResolvedMirrorConfig(): ResolvedMirror;                   // 任务 3、4 用
export function summarizeMirror(resolved: ResolvedMirror): Omit<MirrorSummary, "presets">;  // 给界面的摘要，地址脱敏；presets 由调用方补
export function redactMirrorUrl(url: string): string;
```

`appEnv.ts` 里对应的变化：

```ts
export interface MirrorConfig {
  npmRegistry: string;
  uvIndexUrl: string;
  pythonInstallMirror?: string;
  caCertFile?: string;
  nativeTls?: boolean;
  insecureHosts?: string[];
  /** 来自自定义配置（文件、环境变量、SQLite、服务端）的字段。决定哪些变量只对自定义源输出。 */
  customFields: readonly MirrorField[];
}
export function ensureTrailingSlash(url: string): string;
export function setMirrorConfig(
  config: Partial<Omit<MirrorConfig, "customFields">>,
  customFields?: readonly MirrorField[],
): void;
```

`MirrorField`、`MirrorSource` 和检测用的三个类型（`MirrorProbeStatus`、`MirrorProbeResult`、`MirrorSummary`，定义见任务 4 第 1 步的代码块）都定义在 `src/shared/types/electron.d.ts`，各处用 `import type { … } from "@shared/types/electron"` 引用，主进程和界面共用一份。这些类型在本任务第 1 步一次加齐，任务 4 只改 `MirrorAPI`。`appEnv.ts` 只从那里取类型，不从 `mirrorConfig.ts` 取任何东西；反过来 `mirrorConfig.ts` import `appEnv.ts` 的 `setMirrorConfig`、`ensureTrailingSlash`、`MIRROR_PRESETS`。方向是单向的，不会有循环依赖。

**校验规则（`validateMirrorSettings` 的唯一实现）**

| 字段 | 合法条件 | 处理 |
|---|---|---|
| `npmRegistry`、`pypiIndexUrl`、`pythonInstallMirror` | 字符串，`new URL()` 能解析，协议是 `http:` 或 `https:` | `npmRegistry` 经 `ensureTrailingSlash`；另两项原样保留。解释器镜像地址末尾带不带斜杠，uv 拼出来的路径相同，不用管 |
| `caCertFile` | 字符串，绝对路径，`fileExists` 返回真 | 原样 |
| `nativeTls` | JSON 里是布尔值；环境变量是 `1`、`true`、`yes`、`on`（真）或 `0`、`false`、`no`、`off`、空串（假），不分大小写 | 转成布尔值；`false` 不输出这一项 |
| `insecureHosts` | JSON 里是字符串数组；环境变量按逗号拆。每项匹配 `/^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/` | 不合法的项丢掉并记一条问题；去重；空数组不输出这一项 |

- 输入不是普通对象：`{ values: {}, problems: ["not an object"] }`。
- 不认识的键忽略。
- 问题行的格式是 `${字段}: ignored (${原因}) from ${来源}`，值一律先过 `redactMirrorUrl`。

`resolveMirrorConfig` 对每个字段按 服务端 → 文件 → 环境变量 → SQLite 的顺序取第一个合法值，并记下来源。每一层先过一遍 `validateMirrorSettings`，不合法的值不会胜出。环境变量层把六个变量各包成单字段输入；空串当没设。SQLite 层接受旧字段名 `uvIndexUrl`，当作 `pypiIndexUrl`。两项默认值：`npmRegistry` 是 `MIRROR_PRESETS.npm.taobao`，`pypiIndexUrl` 是 `MIRROR_PRESETS.uv.aliyun`（和现在一样）。

`readMirrorFile()` 读 `path.join(getAppDataDir(), "mirrors.json")`，UTF-8。文件不存在时 `file` 是 `undefined`；不是合法 JSON 时 `file` 是 `undefined`，并记一条 `mirrors.json: ignored (not valid JSON) from file`。

`redactMirrorUrl` 把地址里 `scheme://用户:密码@主机` 的用户名和密码都换成 `***`；解析不了的字符串原样返回。实现放在 `logRedact.ts`，名字是 `redactUrlCredentials`，`redactMirrorUrl` 只是它的别名导出。

**步骤**

- [x] **第 1 步：共享类型。** `src/shared/types/electron.d.ts` 在 `MirrorPresets` 之后加五个类型，内容照任务 4 第 1 步代码块里 `MirrorAPI` 之前的那一段。这一步不动 `MirrorAPI`，改它要连着 preload 一起改，放在任务 4。
- [x] **第 2 步：`logRedact.ts` 加 `redactUrlCredentials`。** 一个纯函数，正则是 `/^(https?:\/\/)([^@/]+)@/i`，命中就把中间整段换成 `***`。
- [x] **第 3 步：`appEnv.ts` 改 `MirrorConfig` 这一段（64–87 行）。** 补字段和 `ensureTrailingSlash`、`setMirrorConfig` 的第二个参数。`setMirrorConfig` 现有的那行日志会把整个配置对象打出来，改成打脱敏后的地址。`DEFAULT_MIRROR` 补 `customFields: []`。这一步先不动 `getAppEnv()` 的输出，那是任务 2 的事。
- [x] **第 4 步：写 `mirrorConfig.ts`。** 模块里保存「当前生效配置」，供 `getResolvedMirrorConfig` 用；还没生效过时，`getResolvedMirrorConfig` 现读一次再返回。`MIRROR_ENV_VARS` 的六个键就是 `MirrorField` 的全部，类型上写成 `Record<MirrorField, string>`，少一个或写错都过不了编译。
- [x] **第 5 步：`startup.ts` 把 53–66 行「从 SQLite 恢复镜像配置」那一块换成下面的内容，并挪到 `runStartupTasks` 的开头**，保证任何子进程启动之前配置已经生效。

  ```ts
  const { readMirrorFile, resolveMirrorConfig, applyMirrorConfig, hasCustomMirror } =
    await import("../services/system/mirrorConfig");
  const mirror = applyMirrorConfig(
    resolveMirrorConfig({ ...readMirrorFile(), env: process.env, sqlite: readSetting("mirror_config") }),
  );
  ```

  `applyMirrorConfig` 记的日志（英文）：
  - 一行 info：`[Mirrors] effective: npm=<脱敏地址> (file), pypi=<脱敏地址> (preset), python=<脱敏地址或->, ca=<有或无>, nativeTls=<true/false>, insecureHosts=<个数>`。
  - 每条问题一行 warn：`[Mirrors] <问题行>`。

  `hasCustomMirror(mirror)` 的判断和后台检测在任务 3 接上。

- [x] **第 6 步：跑测试。**

  ```bash
  npm run test:run -- src/main/services/system/mirrorConfig.test.ts src/main/services/system/dependencies.test.ts
  ```

**测试**：`src/main/services/system/mirrorConfig.test.ts`（新；`vi.mock("./appPaths")` 指到临时目录，其余都是纯函数）

- `validateMirrorSettings`，逐条对应上面的规则表：
  - `npmRegistry: "http://host:8081/repository/npm-public"` 得到末尾带斜杠的值；已经是 `…/npm-public/` 的不变。
  - `ftp://x/`、`host:8081/x`（没有协议）、数字：这一项不出现在 `values` 里，`problems` 有一条带字段名的记录。
  - `pythonInstallMirror` 末尾带斜杠和不带斜杠，原样保留。
  - `caCertFile`：注入的 `fileExists` 返回假时被忽略；相对路径被忽略。
  - `nativeTls` 在 JSON 里写成字符串 `"true"`：被忽略。
  - `insecureHosts: ["nexus.partner.internal", "nexus.partner.internal", "bad host"]`：得到去重后的一项，`problems` 有一条。
- 环境变量层：`NUWAX_NATIVE_TLS=YES` 得到 `true`，`"0"` 得到 `false`，`"maybe"` 被忽略；`NUWAX_INSECURE_HOSTS="a.host,b.host:8443"` 得到两项。
- 优先级：同一个字段四层都给值，取服务端的；去掉服务端，取文件的；文件里是非法值时取环境变量的（不合法的值不会挡住下一层）。
- 配置文件是 `{ not json`：整个文件被忽略，`sources` 里没有来自 `file` 的项，`problems` 里有一条。
- SQLite 层写的是旧字段名 `{ uvIndexUrl: "https://pypi.org/simple/" }`：`settings.pypiIndexUrl` 是它，`sources.pypiIndexUrl` 是 `"sqlite"`。
- 四层都不给：`settings` 是两个内置预设，`sources` 是空对象，`hasCustomMirror` 是 `false`。
- `redactMirrorUrl("http://user:secret@host:8081/simple")` 得到 `http://***@host:8081/simple`；`problems` 和日志用的字符串里不出现 `secret`。
- `summarizeMirror`：`settings.pypiIndexUrl` 是 `http://user:secret@host/simple` 时，输出的 `pypiIndexUrl` 是 `http://***@host/simple`，`sources` 原样带出；输出对象里没有 `presets` 这个键。

`dependencies.test.ts` 里现有的 `Mirror Config` 四条用例应该原样通过；`setMirrorConfig` 只加了一个可选参数。

建议提交点：`feat(shell): 镜像源配置的读取、校验与按优先级合并`。

### 任务 2：环境变量注入

**依赖**：任务 1 的 `MirrorConfig`（含 `customFields`）和 `ensureTrailingSlash`。

**产出**（都在 `appEnv.ts`）

```ts
export function buildMirrorEnv(mirror: MirrorConfig): Record<string, string>;
export function getMirrorEnv(): Record<string, string>;   // buildMirrorEnv(getMirrorConfig())
```

`buildMirrorEnv` 的输出规则：

| 条件 | 变量 | 值 |
|---|---|---|
| 总是 | `NPM_CONFIG_REGISTRY` | `ensureTrailingSlash(mirror.npmRegistry)` |
| 总是 | `UV_DEFAULT_INDEX` | `mirror.uvIndexUrl` |
| `customFields` 含 `npmRegistry` | `NPM_CONFIG_FETCH_RETRIES` | `"1"` |
| `customFields` 含 `npmRegistry` | `COREPACK_NPM_REGISTRY` | 同 `NPM_CONFIG_REGISTRY` |
| `customFields` 含 `pypiIndexUrl` | `PIP_INDEX_URL` | `mirror.uvIndexUrl` |
| `pythonInstallMirror` 有值 | `UV_PYTHON_INSTALL_MIRROR` | 该值 |
| `caCertFile` 有值 | `NODE_EXTRA_CA_CERTS` | 该值 |
| `nativeTls` 为真 | `UV_NATIVE_TLS` | `"1"` |
| `insecureHosts` 非空 | `UV_INSECURE_HOST` | 各项用空格连接（实施中实测：uv 用空格分隔多值，逗号会让它拒绝启动） |

**步骤**

- [x] **第 1 步：`appEnv.ts` 加这两个函数，`getAppEnv()` 改用它。** 357–384 行的 `env` 对象里，删掉 `NPM_CONFIG_REGISTRY: mirror.npmRegistry` 和 `UV_INDEX_URL: mirror.uvIndexUrl` 两行，换成 `...buildMirrorEnv(mirror)`。`UV_INDEX_URL` 不再输出。
- [x] **第 2 步：`acpTerminalManager.ts` 84–90 行合并镜像变量。**

  ```ts
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...getMirrorEnv(),
    ...(params.env
      ? Object.fromEntries(params.env.map(({ name, value }) => [name, value]))
      : {}),
  };
  ```

  import 路径是 `@main/services/system/appEnv`。只合并 `getMirrorEnv()` 的结果，不合并 `getAppEnv()` 的其他内容，也不动这个终端的 `PATH`。

- [x] **第 3 步：`ttydBundledEnvExport.ts` 的 `BUNDLED_DEV_ENV_EXPLICIT_KEYS` 加 `"NODE_EXTRA_CA_CERTS"`、`"PIP_INDEX_URL"`、`"COREPACK_NPM_REGISTRY"`。**
- [x] **第 4 步：跑测试。**

  ```bash
  npm run test:run -- src/main/services/system src/main/services/engines/acp/acpTerminalManager.spawn.test.ts
  ```

**测试**

`src/main/services/system/appEnv.mirrorEnv.test.ts`（新，只测纯函数 `buildMirrorEnv`）：

- 预设、`customFields` 为空：输出恰好是 `{ NPM_CONFIG_REGISTRY: "https://registry.npmmirror.com/", UV_DEFAULT_INDEX: "https://mirrors.aliyun.com/pypi/simple/" }`，用 `toEqual` 断言，多一个键都不行。
- `customFields` 是 `["npmRegistry", "pypiIndexUrl"]`，另有证书三项和解释器镜像：输出的十个键和值逐项对应上面的表；`npmRegistry` 末尾没斜杠时输出有斜杠。
- `customFields` 只有 `pypiIndexUrl`：有 `PIP_INDEX_URL`，没有 `NPM_CONFIG_FETCH_RETRIES` 和 `COREPACK_NPM_REGISTRY`。
- `customFields` 只有 `npmRegistry`：有那两个 npm 变量，没有 `PIP_INDEX_URL`。
- `nativeTls` 是 `false`、`insecureHosts` 是空数组：没有 `UV_NATIVE_TLS`、`UV_INSECURE_HOST`。

`src/main/services/system/dependencies.test.ts` 改三条，加两条（都在 `getAppEnv` 那个 `describe` 里）：

- 「should set UV_INDEX_URL to mirror config」改名并改断言：`UV_DEFAULT_INDEX` 是阿里云的地址，`UV_INDEX_URL` 是 `undefined`。
- 新增：预设下 `getAppEnv()` 没有 `NPM_CONFIG_FETCH_RETRIES`、`COREPACK_NPM_REGISTRY`、`PIP_INDEX_URL`、`NODE_EXTRA_CA_CERTS`。
- 新增：`setMirrorConfig({ npmRegistry: "http://nexus.partner.internal:8081/repository/npm-public" }, ["npmRegistry"])` 之后，`NPM_CONFIG_REGISTRY` 末尾有斜杠，`NPM_CONFIG_FETCH_RETRIES` 是 `"1"`。

`src/main/services/engines/acp/acpTerminalManager.spawn.test.ts` 加两条（`vi.mock("@main/services/system/appEnv")`，让 `getMirrorEnv` 返回 `{ NPM_CONFIG_REGISTRY: "http://nexus.partner.internal:8081/repository/npm-public/" }`）：

- `createTerminal({ command: "npm", args: ["install"] })`：`spawn` 收到的 `options.env.NPM_CONFIG_REGISTRY` 是上面这个地址。除了这一个键，`options.env` 里没有 `NPM_CONFIG_PREFIX`、`NPM_CONFIG_CACHE`、`UV_DEFAULT_INDEX`、`NODE_PATH`，`PATH` 和 `process.env.PATH` 相同，说明只合并了镜像变量，没有把 `getAppEnv()` 的隔离变量带进来，也没动 `PATH`。
- `createTerminal({ …, env: [{ name: "NPM_CONFIG_REGISTRY", value: "https://example.invalid/" }] })`：`options.env.NPM_CONFIG_REGISTRY` 是 `https://example.invalid/`。

`src/main/services/system/ttydBundledEnvExport.test.ts` 的「picks only ttyd-relevant keys」加三个键的断言：传进去的 `NODE_EXTRA_CA_CERTS`、`PIP_INDEX_URL`、`COREPACK_NPM_REGISTRY` 被选中。

建议提交点：`feat(shell): 镜像源经环境变量注入引擎、MCP 与终端`。

### 任务 3：检测与日志

**依赖**：任务 1 的 `ResolvedMirror`、`getResolvedMirrorConfig`、`redactMirrorUrl`。

**产出**：`src/main/services/system/mirrorProbe.ts`。`MirrorProbeStatus`、`MirrorProbeResult` 从 `@shared/types/electron` 引用，不在这里重复定义。

```ts
export type MirrorProbeField = "npmRegistry" | "pypiIndexUrl" | "pythonInstallMirror";
export type ProbeOutcome =
  | { kind: "response"; status: number }
  | { kind: "tls_error"; code: string }
  | { kind: "unreachable"; code: string };
export type ProbeRequest = (
  url: string,
  options: { ca?: Buffer; timeoutMs: number },
) => Promise<ProbeOutcome>;

export function classifyProbe(field: MirrorProbeField, outcome: ProbeOutcome):
  { status: MirrorProbeStatus; detail?: string };
export async function probeMirrorEndpoints(
  resolved: ResolvedMirror,
  deps: { request: ProbeRequest; now?: () => number },
): Promise<MirrorProbeResult[]>;
export function requestOnce(
  url: string,
  options: { ca?: Buffer; timeoutMs: number },
): Promise<ProbeOutcome>;            // 默认的请求实现，基于 Node 的 http/https
export function getLastMirrorProbe(): MirrorProbeResult[] | null;
export function runMirrorProbe(): Promise<MirrorProbeResult[]>;
```

**规则**

- 只检测 `sources` 里有来源的那几个地址。`npmRegistry`、`pypiIndexUrl` 一定有来源才测；`pythonInstallMirror` 配了才测。
- 每个地址访问什么：

  | 地址 | 请求 |
  |---|---|
  | npm 仓库 | `GET <仓库>/-/ping`。返回 404 再 `GET <仓库>`，取后一次的结果。有的制品库不提供 ping |
  | PyPI 索引 | `GET <索引地址>` |
  | 解释器镜像 | `GET <镜像地址>/` |

- `classifyProbe`（`detail` 是 `HTTP <状态码>` 或错误码）：

  | 结果 | npm 仓库、PyPI 索引 | 解释器镜像 |
  |---|---|---|
  | 2xx、3xx | `ok` | `ok` |
  | 401、403 | `auth_required` | `auth_required` |
  | 404 | `http_error` | `ok`（它只需要能按路径取到文件） |
  | 其他状态码 | `http_error` | `http_error` |
  | 证书错误 | `tls_error` | `tls_error` |
  | 连不上、超时 | `unreachable` | `unreachable` |

- 证书错误按错误码判断：`CERT_`、`DEPTH_ZERO_`、`SELF_SIGNED_`、`UNABLE_TO_VERIFY`、`UNABLE_TO_GET_ISSUER`、`ERR_TLS_`、`EPROTO` 开头都算。其余的连接类错误都算不可达。
- `requestOnce`：用 Node 的 `http`/`https` 的 `request`，拿到响应头就关掉连接，不下载正文。既设 socket 超时，也设一个总的定时器，都是 `timeoutMs`，到点 `destroy` 并按超时处理。`caCertFile` 配了就把文件内容当 `ca` 传进去。地址里带账号密码时 Node 会自己带上 Basic 认证头。检测不读 `~/.nuwax/.npmrc` 里的令牌，所以 npm 仓库要登录时一律报 `auth_required`，界面的措辞要说明这一点。
- `runMirrorProbe()`：取当前生效配置；没有自定义项直接返回空数组，一个请求都不发；有进行中的检测就返回同一个 Promise。结果保存下来供 `getLastMirrorProbe` 用，并逐项记一行日志：
  - `[Mirrors] npm registry <脱敏地址> (source: file): ok (HTTP 200, 120ms)`
  - `[Mirrors] npm registry <脱敏地址> (source: file): needs login (HTTP 401; probe sends no credentials)`
  - `[Mirrors] pypi index <脱敏地址> (source: env): certificate rejected (SELF_SIGNED_CERT_IN_CHAIN)`
  - `[Mirrors] pypi index <脱敏地址> (source: env): unreachable (ETIMEDOUT)`
  - `[Mirrors] npm registry <脱敏地址> (source: file): http error (HTTP 404 on /-/ping and on /; check the URL path)`

  超时的限时是 `5000` 毫秒。

**步骤**

- [x] **第 1 步：写 `mirrorProbe.ts` 和它的测试。**
- [x] **第 2 步：`startup.ts` 接上后台检测。** 放在任务 1 第 5 步那段代码的后面：

  ```ts
  if (hasCustomMirror(mirror)) {
    setImmediate(() => {
      void import("../services/system/mirrorProbe")
        .then((m) => m.runMirrorProbe())
        .catch((err) => log.warn("[Init] Mirror probe failed:", err));
    });
  }
  ```

- [x] **第 3 步：跑测试。**

  ```bash
  npm run test:run -- src/main/services/system/mirrorProbe.test.ts
  ```

**测试**：`src/main/services/system/mirrorProbe.test.ts`（新）

`classifyProbe`，对三个字段 ×（200、302、401、403、404、503、证书错误、连接错误）逐格断言，对应上面的表。

`probeMirrorEndpoints`，注入 `request`（用 `vi.fn()` 按地址返回结果）和固定的 `now`：

- 三项都是自定义、都返回 200：三个结果都是 `ok`，`request` 被调用三次，地址依次是 `…/-/ping`、PyPI 索引地址、`…/`。
- npm 的 `/-/ping` 返回 404、根地址返回 200：结果是 `ok`，`request` 第二次的地址是仓库根地址。
- npm 两次都是 404：`http_error`，`detail` 里有 `404`。
- 解释器镜像返回 404：`ok`。
- PyPI 返回 401：`auth_required`。
- 只有 `npmRegistry` 有来源：`request` 只被调用一次。
- 没有任何来源：返回 `[]`，`request` 没被调用。
- 地址是 `http://user:secret@host/simple`：结果里的 `url` 是 `http://***@host/simple`。

`requestOnce`，在测试里用 Node 的 `http.createServer` 起临时服务：

- 返回 401 的服务：结果 `{ kind: "response", status: 401 }`。
- 一个没人监听的端口：结果 `{ kind: "unreachable" }`，`code` 是 `ECONNREFUSED`。
- 收到请求后不回应的服务（处理函数里什么都不做）：`timeoutMs` 传 200，结果 `{ kind: "unreachable", code: "ETIMEDOUT" }`，并且在 1 秒内返回。这一条对应「配错时不挂住」。

`runMirrorProbe`：`vi.mock("./mirrorConfig")` 让 `getResolvedMirrorConfig` 返回没有来源的配置时，结果是 `[]`，`http.request` 没被调用。

建议提交点：`feat(shell): 镜像源检测，结果写入 [Mirrors] 日志`。

### 任务 4：设置页的只读分组和 IPC

**依赖**：任务 1 的 `getResolvedMirrorConfig`，任务 3 的 `getLastMirrorProbe`、`runMirrorProbe`。

**步骤**

- [x] **第 1 步：共享类型里的 `MirrorAPI`。** 任务 1 已经加好了另外五个类型（代码块里 `MirrorAPI` 之前的那一段）。这一步把 `src/shared/types/electron.d.ts` 的 `MirrorAPI` 改成：

  ```ts
  export type MirrorField = "npmRegistry" | "pypiIndexUrl" | "pythonInstallMirror"
    | "caCertFile" | "nativeTls" | "insecureHosts";
  export type MirrorSource = "server" | "file" | "env" | "sqlite";
  export type MirrorProbeStatus = "ok" | "auth_required" | "tls_error" | "unreachable" | "http_error";
  export interface MirrorProbeResult { field: "npmRegistry" | "pypiIndexUrl" | "pythonInstallMirror";
    url: string; status: MirrorProbeStatus; detail?: string; ms: number }
  export interface MirrorSummary {
    npmRegistry: string; pypiIndexUrl: string;
    pythonInstallMirror?: string; caCertFile?: string; nativeTls?: boolean; insecureHosts?: string[];
    sources: Partial<Record<MirrorField, MirrorSource>>;
    problems: string[];
    presets: MirrorPresets;
    probe: MirrorProbeResult[] | null;
  }
  export interface MirrorAPI {
    get: () => Promise<MirrorSummary>;
    set: (config: Record<string, unknown>) => Promise<{ success: boolean; error?: string }>;
    check: () => Promise<{ success: boolean; results?: MirrorProbeResult[]; error?: string }>;
  }
  ```

- [x] **第 2 步：`settingsHandlers.ts` 86–106 行改三个处理器。**

  | 通道 | 行为 |
  |---|---|
  | `mirror:get` | 取 `getResolvedMirrorConfig()`，返回 `{ ...summarizeMirror(它), presets: MIRROR_PRESETS, probe: getLastMirrorProbe() }` |
  | `mirror:check` | `await runMirrorProbe()`，返回 `{ success: true, results }`；抛错返回 `{ success: false, error }` |
  | `mirror:set` | 入参先过 `validateMirrorSettings`。有合法值就用 `writeSetting("mirror_config", values)` 存进 SQLite（最低优先级的那一层），再按任务 1 第 5 步的写法重新读一遍并生效。返回 `{ success: 问题数是否为 0, error?: 各问题用分号连接 }` |

- [x] **第 3 步：`preload/index.ts` 的 `mirror` 加 `check: () => ipcRenderer.invoke("mirror:check")`，`set` 的参数类型改成 `Record<string, unknown>`。**
- [x] **第 4 步：文案。** `src/shared/constants.ts` 的 `I18N_KEYS` 里加一组 `Mirrors`，值是 `Claw.Settings.mirrors.<key>`；四个 locale 文件各加 21 条同名的键。

  | 键（`Claw.Settings.mirrors.` 之后） | zh-CN |
  |---|---|
  | `title` | 镜像源 |
  | `desc` | 由管理员统一配置，这里只读。 |
  | `npmRegistry` | npm 仓库 |
  | `pypiIndexUrl` | PyPI 索引 |
  | `pythonInstallMirror` | Python 解释器镜像 |
  | `certificate` | 证书 |
  | `caCertFile` | 证书文件 |
  | `nativeTls` | Python 这部分使用系统信任库 |
  | `insecureHosts` | 不校验证书的主机 |
  | `check` | 重新检测 |
  | `checking` | 检测中… |
  | `notChecked` | 还没有检测结果 |
  | `resultOk` | 通过 |
  | `resultAuth` | 需要登录（检测不带凭据） |
  | `resultTls` | 证书校验失败 |
  | `resultUnreachable` | 主机不可达 |
  | `resultHttp` | 仓库返回错误状态，请检查地址的路径 |
  | `sourceFile` | 配置文件 |
  | `sourceEnv` | 环境变量 |
  | `sourceSqlite` | 本机设置 |
  | `sourceServer` | 服务端下发 |

  zh-TW、zh-HK、en-US 各写一份意思相同的。

- [x] **第 5 步：写 `MirrorSettings.tsx`。** 放在 `src/renderer/components/settings/`，写法照同目录的 `AutoDownloadUpdateSettings.tsx`。分两部分：

  ```tsx
  type MirrorRow = React.ComponentType<{
    label: React.ReactNode; desc?: React.ReactNode; descMono?: boolean; control?: React.ReactNode;
  }>;
  export function MirrorSettingsView(props: {
    t: (key: string) => string;
    Row: MirrorRow;
    styles: { group: string; groupTitle: string; groupCard: string };
    data: MirrorSummary | null;
    checking: boolean;
    onCheck: () => void;
  }): JSX.Element | null;
  export function MirrorSettings({ t, Row }: { t: (key: string) => string; Row: MirrorRow }): JSX.Element | null;
  ```

  - `MirrorSettingsView` 是纯展示：`data` 为空，或 `data.sources` 是空对象，返回 `null`。
  - `MirrorSettings` 是容器：挂载后调 `window.electronAPI?.mirror?.get()`；没有这个接口时返回 `null`。点「重新检测」调 `check()`，完成后重新 `get()` 一次。
  - 整个分组（外框、标题、卡片）由这个组件自己渲染，`styles` 直接 import `../pages/SettingsPage.module.css`，不另写样式。这样没有自定义项时整块都不出现。
  - 行的内容：
    1. 描述一行。
    2. npm 仓库、PyPI 索引：地址（等宽字体）加来源标签。
    3. Python 解释器镜像：配了才显示这一行。
    4. 证书：`caCertFile`、`nativeTls`、`insecureHosts` 有任何一项才显示。描述里列出证书文件的路径、「使用系统信任库」是否开启、不校验证书的主机列表。
    5. 检测：控件是「重新检测」按钮，检测中禁用并显示加载。描述里每个检测过的地址一行「名称：结果（错误码）」。`probe` 是 `null` 时显示「还没有检测结果」。

- [x] **第 6 步：`SettingsPage.tsx` 在「系统」分组之后挂载 `<MirrorSettings t={t} Row={SettingsRow} />`**（510 行附近，那个分组的 `</div>` 后面）。
- [x] **第 7 步：跑测试。**

  ```bash
  npm run test:run -- src/renderer/components/settings/MirrorSettings.test.tsx src/renderer/components/pages/SettingsPage.test.tsx src/shared/i18nLocales.test.ts
  ```

**测试**

`src/renderer/components/settings/MirrorSettings.test.tsx`（新，`t` 用 `(key) => key`，`renderToStaticMarkup`）：

- `data` 是 `null`，或 `sources` 是 `{}`：渲染结果是空字符串。
- `sources` 是 `{ npmRegistry: "file", pypiIndexUrl: "env" }`，`probe` 两项分别是 `ok` 和 `auth_required`：渲染结果里有 `Claw.Settings.mirrors.title`、两个地址、`Claw.Settings.mirrors.sourceFile`、`…sourceEnv`、`…resultOk`、`…resultAuth`。
- `probe` 是 `null`：结果里有 `Claw.Settings.mirrors.notChecked`。
- 只配了 npm 一项：结果里有 `Claw.Settings.mirrors.npmRegistry`，没有 `…pythonInstallMirror` 和 `…certificate`。

`SettingsPage.test.tsx` 的第一个用例加一条断言：渲染结果里没有 `Claw.Settings.mirrors.title`（那个用例把 `window` 设成空对象，取不到接口）。

`src/shared/i18nLocales.test.ts` 是现有的检查，四个 locale 的键集合一致、占位符一致，新键自动被它覆盖。

建议提交点：`feat(shell): 设置页的镜像源只读分组与检测按钮`。

### 收尾：整体验证

- [x] **第 1 步：域内测试和静态检查全绿。**

  ```bash
  npm run test:run -- src/main/services/system src/main/services/engines/acp/acpTerminalManager.spawn.test.ts src/renderer/components/settings src/renderer/components/pages/SettingsPage.test.tsx src/shared
  ```

  ```bash
  npm run typecheck:main && npm run check:boundaries && npm run check:appdir
  ```

  在仓库根：

  ```bash
  npm run test:commercial
  ```

- [ ] **第 2 步：本机开发模式联调三轮。** 每轮在 `~/.nuwax/mirrors.json` 放不同的内容，启动后看日志，再在网页终端和 ACP 终端里核对环境变量。做完删掉这个文件。

  | 轮次 | `mirrors.json` | 通过标准 |
  |---|---|---|
  | 不放 | 没有任何 `[Mirrors]` 的检测日志；`[Mirrors] effective:` 那行两项来源都是 `preset`；设置页没有镜像源分组 | 
  | 指向官方源 | `{ "npmRegistry": "https://registry.npmjs.org", "pypiIndexUrl": "https://pypi.org/simple/" }` | 检测两项都 `ok`；网页终端里 `npm config get registry` 是 `https://registry.npmjs.org/`，`echo $COREPACK_NPM_REGISTRY` 有值；ACP 终端里打印 `NPM_CONFIG_REGISTRY` 是同一个地址 |
  | 配错 | `npmRegistry` 改成一个没人监听的端口，另加一项不合法的 `"nativeTls": "yes"` | 5 秒左右出现 `unreachable` 的检测日志；有不合法那一项的警告，它没有生效；启动没有被拖住 |

  自签 HTTPS 的那一类（证书文件、`nativeTls`、`insecureHosts`）留给第 3 步的实机验收，那台机器上有真实的内部 CA。

- [ ] **第 3 步：内网实机验收，由你安排。** 在一台只有内网的 Windows 机器加一套私有仓库上做规格第 8 节的 A1–A7。A3 要覆盖证书文件、`nativeTls`、`insecureHosts` 三种处理。Linux 有内网机器时补一轮手工。

- [ ] **第 4 步：对照实机结果回填对接指南。** `docs/intranet-private-registry-guide.md` 里和实机结果不一致的地方改掉，再发出。

## 证明成立的测试

- 验证方式：各任务列的单测覆盖规格第 8 节要求的那一串（来源合并与优先级、非法值的回退、npm 地址补斜杠、每项配置对应的环境变量、内置预设下不输出只对自定义源生效的变量、ACP 终端只合并镜像变量、网页终端导出名单、检测结果的分类、日志脱敏、设置页没有自定义项时不渲染）。证书在 Windows 和 Linux 上的表现、corepack 和 yarn 的实际取包、和真实制品库（Nexus、Artifactory）的兼容，只有实机能回答，放在收尾第 3 步。
- 回归范围：`npm run test:run -- src/main/services/system src/renderer/components/pages src/shared`；静态检查 `typecheck:main`、`check:boundaries`、`check:appdir`；提测前根 `npm run test:commercial`。和随包内置的计划并行时，两个都合入后再跑一次全量。

## 风险与回退

| 风险 | 缓解 | 回退方式 |
|---|---|---|
| 内网机器上仓库主机不通，npm 自己要等 70 多秒才失败 | 自定义 npm 源时重试降到 1 次；检测在 5 秒内把原因写进日志和设置页。连接阶段的超时改不了，这是操作系统的 | — |
| 第二阶段服务端下发接入前，每台终端都要放配置文件 | 环境变量可以走机器级下发；指南里写了可以在升级前先放文件，老版本客户端不认识它 | 删掉 `mirrors.json` 即回到预设 |
| 引擎内嵌的 Bun 1.3.13 对不带斜杠的 npm 地址会丢路径 | 校验和输出两处都补斜杠，单测覆盖 | — |
| 启动早期启动的子进程拿到的是预设源 | 配置生效挪到 `runStartupTasks` 的开头，排在所有子进程启动之前 | — |
| 检测报「需要登录」让人误以为配置失败（`.npmrc` 里其实有令牌） | 日志和界面都写明检测不带凭据 | — |
| 需要登录的 npm 仓库上，引擎自己发起的安装带不上凭据 | 这是 Bun 1.3.13 的限制，本计划解决不了。自用的包随包后影响面很小，指南建议仓库开放匿名读 | — |

## 偏离记录

实现由子代理逐任务完成，每个任务另有一次评审，整条分支又做了一次整体评审和一轮修复。执行期间没有按任务逐步提交，下面记的偏离不对应单独的提交。

执行前改掉的（预检发现，都是计划文本的问题）：

- 环境变量层校验用的正则里有 `|`，不能原样放进 Markdown 表格，只改排版。
- 环境变量的值是空字符串时按「没有设置」处理。
- 任务 1 的 `toEqual` 测试随新增的 `customFields` 字段一并更新；任务 2 测试清单里「改三条加两条」实际只有一处要改。
- 显式的 `nativeTls: false` 是有效值，能盖住低层的 `true`。
- 脱敏对所有协议生效，不只 http(s)。
- 任务 2 的输出规则表实际是九个键，不是十个。

实现中发现并改掉的（计划或规格本身的错）：

- **`UV_INSECURE_HOST` 的多值分隔符是空格，不是逗号。** 本文件任务 2 的表里原来写「各项用逗号连接」，规格的实验记录里标的是「按 uv 文档，未实测」。整体评审用随包的 uv 0.10.8 实测：逗号连接时 uv 在参数解析阶段就拒绝（`invalid port for --trusted-host`），配两个以上主机时所有 uv 调用都失败。已改为空格连接，任务 2 的表和规格的实验记录一并更正。配置的输入格式不变。
- **检测器的信任库。** `https.request` 的 `ca` 选项会替换默认信任库，而 npm 走的 `NODE_EXTRA_CA_CERTS` 是追加。配了证书文件但镜像的证书链到公共 CA 时，检测会误报证书错误。已改为默认根证书加额外证书。
- **带空白的地址绕过脱敏。** `new URL()` 容忍首尾空白，脱敏正则不容忍，密码会进日志。已改为校验和保存用同一个去掉空白的字符串，脱敏也做了加固。
- **`mirror:set` 重新生效后可选项残留。** 三个证书降级开关在设置页消失后仍然生效。已改为整体替换运行时状态。
- **带 BOM 的配置文件被整份忽略。** PowerShell 5.1 写 UTF-8 默认带 BOM。现在认 BOM；存成 UTF-16 的文件给一条明确的问题行。
- **启动时让配置生效的那一段加了兜底。** 配置出任何意外都不挡窗口出现。
- **任务 4 的 `mirror:set`**：写库出错或 `writeSetting` 返回 `false` 都按失败处理，不重新生效，也不向调用方抛异常。

与计划不同、不算缺陷的：

- 设置页多了第 22 条文案 `Claw.Settings.mirrors.checkFailed`（检测失败时的提示）；其余三种语言的文案由控制器定稿。
- 测试在计划清单之外补了容器的异步行为和三个 IPC 处理器。
- `mirror:set`：合法值为空时不写库；部分合法时存合法值并返回 `success: false`。
- 检测失败后不再重新取数；宿主没有 `mirror.check` 时不显示「重新检测」按钮。
- `setMirrorConfig` 的日志降为 debug，每次生效只留一行 `[Mirrors] effective:`。
- 描述行改成只有一行说明，不再和分组标题重复。

整体评审和目检的结果：

- 整条分支做过一次整体评审（1 条严重、3 条重要、若干小问题），一轮修复之后做了一次范围内复审，全部判为已解决，修复本身没有引入新问题。
- 用应用自带的 Electron 离屏渲染看过设置页的「镜像源」分组：浅色、深色，中文、英文，全部通过、部分失败、还没检测、检测中、检测失败、没有任何自定义项，共 13 个场景。布局正常；没有任何自定义项时整组不出现。没有在真实客户端里看过。
- 两处界面上的小问题留给你定，没有改：检测结果那一行的标签和按钮都是「重新检测」（建议标签改成「检测结果」）；地址很长（约 90 个字符以上）时按设置页既有的规则截断成省略号，跟在地址后面的来源标签也一起被截掉。

PR 评审之后修掉的（开 PR 后自动评审提出的四条，都已复现）：

- **地址脱敏不完整。** 原来的脱敏只吃第一个 `@` 之前的内容，并且要求 `://` 紧挨着出现。密码里带没编码的 `@`（`https://user:prefix@secret@host/simple`）时，密码的后半段留在日志和设置页里；斜杠的个数不是两个（`https:////user:secret@host/simple`、`https:/user:secret@host/simple`、`https:user:secret@host/simple`）时原样输出。校验用的 `new URL()` 认这些写法，所以它们是合法配置。现在按 URL 解析器的规则界定凭据：`scheme:` 后面任意多个斜杠（特殊协议可以没有）之后到第一个 `/`、`\`、`?`、`#` 之间是 authority，里面最后一个 `@` 之前的全部内容换成 `***`。其余字符逐字节不变。测试里加了一组和 URL 解析器对账的用例。
- **大写协议的地址在检测时被当成 HTTP。** `requestOnce` 用 `startsWith("https://")` 判断协议。`HTTPS://host/simple` 能过校验，检测却走 `http.request`，发请求前就报 `ERR_INVALID_PROTOCOL`，合法的镜像永远显示不可达。改为以 `new URL(url).protocol` 为准。地址仍按原样保存，不做规范化。
- **`insecureHosts` 不校验端口范围。** `mirror.internal:99999` 能过校验，注入 `UV_INSECURE_HOST` 后所有 uv 命令在参数解析阶段失败。现在端口超过 65535 的项按不合法处理：记一条问题行、丢弃这一项，同一数组里其他项照常生效。端口 0 仍然算合法，随包的 uv 接受它。
- **配置值误写成数组时，问题行里第二项起的凭据没有脱敏。** 地址字段不是字符串时会被拒掉并生成问题行。写成数组的值原来用 `String()` 拼成一个串，脱敏只覆盖开头那一个地址，第二个地址的账号密码原样留在问题行里；问题行会进日志，也会回给设置页。现在数组逐项脱敏，嵌套的递归，拼接方式和 `String()` 一致，所以单个值的问题行逐字节不变。

没做的验证：

- 收尾第 2 步（开发模式联调三轮）：需要启动客户端并写 `~/.nuwax/mirrors.json`，执行时用户的正式客户端正在运行，留给用户。
- 收尾第 3、4 步（内网实机验收、回填指南）：按计划由用户安排。

已知限制（不在本计划范围，已告知）：检测直连、不走代理；依赖页「检查最新版本」的查询不吃证书文件和代理；地址带查询串时补斜杠和 ping 路径会不对。

## 本计划之外

- **服务端下发**（第二阶段，需要后端）：管理后台的配置项、登录后拉取的接口、切换服务器地址后重新拉取、`npmAuthToken` 和 `caCertPem` 两个凭据字段。接入点是 `resolveMirrorConfig` 的 `server` 层和 `startup.ts` 之外登录成功的链路。
- **解释器文件清单**：每发一个客户端版本，给合作伙伴一份「版本、平台、文件名、上游地址、SHA256」。做法是有外网的机器上跑 `uv python list <版本> --all-platforms --show-urls` 列出地址，下载后算 `sha256`。这是发版时的手工活，不写代码。
- **`nuwax-im` 的 Node 实现**：技能负责的同事做。
- **`~/.nuwax/.npmrc` 里的令牌**：第一阶段由管理员或用户手工维护，客户端不碰这个文件。
