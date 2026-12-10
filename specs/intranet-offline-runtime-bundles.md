# 规格：内网离线运行依赖随包内置

- 日期：2026-12-09；来源：同日一台内网 Windows 机器的日志诊断。
- 状态：已实现（2026-12-09 晚至 12-10 凌晨，分支 `codex/feat-bundled-runtime`）。整条分支做过一次整体评审和一轮修复，实现与本文的不同之处见实施计划文末的「偏离记录」。第 3 节「没有核实的部分」里，Windows 上复制 pnpm 的验证、真实安装包、引擎加载随包插件这几项仍然没有做，留到合并前的验收。
- 实施计划：`plans/20261209-intranet-bundled-runtime-plan.md`。和镜像源配置的实施计划互不依赖，可以并行。

## 1. 现状与原因

客户端运行时有两处要访问公网 npm 源。内网机器上这两处都拉不到：

| 位置 | 现在的做法 | 内网下的表现 |
|---|---|---|
| `@opencode-ai/plugin`（nuwaxcode 引擎的插件） | 每次拉起引擎前 `npm install` 到 `~/.nuwax/shared/opencode-plugin/<引擎版本>`，上限 40 秒，失败不留记录 | 每个新会话先等满 40 秒 |
| chrome-devtools、nuwax-openui、ask-question 三个 MCP | 用 `npx -y <包>` 启动（持久桥和每会话 stdio 都是） | 持久桥每次 60 秒超时；每个会话建立再等约 33 秒，这三个工具不可用 |
| pnpm（包管理器，10.30.3） | 首次启动或升级后、登录之前 `npm install --save pnpm@10.30.3` 到 `~/.nuwax/node_modules` | 装不上。失败也记为已同步，同一版本内不再重试；文件服务的项目构建不可用（见第 12 节） |

实测结果：内网新会话的首条消息 76–105 秒后模型才开始处理。

根因是这几个包不在安装包里。随包资源已经有 Node、uv、Git、ripgrep、nuwaxcode、mcp-proxy-ts 等，但没有 `@opencode-ai/plugin`、这三个 MCP 包和 pnpm；镜像源预设也只有公网源。

## 2. 目标与范围

目标：没有公网的机器装上客户端就能正常使用。新会话首条消息不再被「拉包」卡住，三个 MCP 工具可用，联网机器的行为不回退。

本期做：

1. `@opencode-ai/plugin` 随包，运行时不再 `npm install`。
2. 三个自研 MCP 包随包，运行时按路径启动，不再走 npx。
3. pnpm 随包，启动时从随包目录复制，不再走 npm 安装。同时把「安装失败也记为已同步」改成失败不记（第 12 节）。
4. 构建期校验、第三方组件声明、测试与文档。

本期不做（见第 11 节）：

- 镜像源支持自定义内网地址。已单独定稿，见 `specs/intranet-network-dependencies.md`；本文是它的一个组成部分。
- 没有 Python 时 `im.py` 跑不起来，只出方案。
- 其他第三方 npx/uvx MCP（后端或用户自行配置的）。
- 退出时的 `detachMain` 未捕获异常，与本需求无关。

## 3. 已核实的事实（2026-12-09 本机实测）

| 事项 | 结果 |
|---|---|
| 插件依赖树 | 23 个包，3,619 个文件，55.5 MB（不装可选依赖）；全是纯 JS。用随包的 Node 24.14.0 能正常 `import`，去掉类型声明和 map 之后也能 |
| 三个 MCP 包依赖树 | 103 个包，4,579 个文件，36.9 MB；全是纯 JS，没有原生二进制，也不依赖 npx 提供的 `.bin` |
| 去掉 `.d.ts` 与 `.map` 后 | 插件 34 MB / 1,977 个文件；MCP 约 26 MB / 约 2,600 个文件 |
| 压缩后增量（gzip 估算） | 原样 +17.7 MB；去掉类型声明和 map 后 +12.7 MB |
| 现有安装包体积 | Windows 818 MB，macOS 705–748 MB，Linux 501–541 MB（v3.3.0-beta.7） |
| 许可证 | 用仓库 `scripts/client/third-party-notices.mjs` 的分类函数预检：126 个包里 0 个无法归类，0 个 copyleft |
| 按路径启动 | 用随包 Node 直接运行三个入口：chrome-devtools 0.44 秒、openui 0.06 秒打印版本号；ask-question 不支持 `--version`，但 2 秒内完成 MCP initialize 握手 |
| npx 选入口的规则 | 随包 npm 11.9.0 的 `get-bin-from-manifest.js`：多个入口指向同一文件时取第一个，否则取与包名（去 scope）同名的，否则报错。三个包的入口因此是确定的：`chrome-devtools-mcp` → `build/src/bin/chrome-devtools-mcp.js`，`openui-mcp` → `dist/server/stdio.js`，`nuwax-ask-question-mcp` → `dist/index.js` |
| 锁文件加 `npm ci` | 可行。MCP 锁里有 106 个包，插件锁里 23 个；本机热缓存下 `npm ci` 各约 1 秒，冷缓存 15–17 秒 |
| 这几个包的发版频率 | npm 上三个 MCP 包近 90 天都没有新版本：chrome-devtools-mcp 一共发过 2 个版本（最近 2026-10-02），openui-mcp 最近一次是 2026-08-11，ask-question-mcp 是 2026-07-27 |
| chrome-devtools 的启动行为 | 启动时会检查更新，每 24 小时派生一个后台进程去 registry 查最新版本；环境变量 `CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS` 可以关掉 |
| 首次复制耗时 | 本机（macOS，固态盘）用 `fs.cpSync` 复制插件目录 0.4–0.7 秒；Windows 未测 |
| Windows 路径长度 | MCP 依赖里最长相对路径 145 字符（chrome-devtools-mcp 自带的说明文档）。按 GitHub Windows runner 的默认工作区估算，仓库内到 `resources\mcp-bundles\node_modules\` 的前缀约 113 字符，合计 259，贴着 260 的上限；目录改名为 `mcp` 后约 251 |
| CI 缓存 | 现有发版流程已经执行 `npm run prepare:all`（`release-electron.yml:292`、`release-electron-dev.yml:456`），工作流不用改。新增的准备脚本和要改的文件都不在缓存配方里，原生件缓存和随包下载缓存都不失效，不需要 bump `RESOURCE_STAGING_CONTRACT`。唯一的例外是 `third-party/manifest.json`，见 4.1 |
| 随包下载缓存的上限 | 缓存只收归档文件（zip、tar.gz 等），有 2 GB 和 2 万个文件的上限（`build-resource-artifacts.mjs:161`）。新增的三个目录是安装出来的文件，不进这个缓存 |
| 三个 MCP 入口按路径握手 | 复测（2026-12-09）：用随包 Node 24.14.0 直接启动入口脚本，三个包都完成 `initialize` 并返回工具列表。chrome-devtools 361 毫秒、30 个工具；openui 155 毫秒、3 个；ask-question 52 毫秒、1 个 |
| pnpm 的包 | `pnpm@10.30.3` 的 npm 包不区分平台：没有 `os`、`cpu`、可选依赖，也没有依赖。装好后 21 MB，只有 `bin`、`dist`、`pnpm`、`pnpx`、`LICENSE`、`README.md`、`package.json` |
| npm 生成的入口垫片 | 随包 npm 11.9.0 的 `bin-links`：Windows 上写三个垫片文件（`pnpm`、`pnpm.cmd`、`pnpm.ps1`），内容按垫片自己所在的目录定位目标；其他平台上建相对符号链接（`pnpm -> ../pnpm/bin/pnpm.cjs`） |
| 复制出来的 pnpm 能不能运行 | macOS 实测：把包目录和 `.bin` 垫片复制到另一个目录，`pnpm --version` 输出 10.30.3。复制符号链接必须带 `verbatimSymlinks: true`，否则链接会变成指向安装目录的绝对链接 |
| `~/.nuwax` 里的 npm 状态 | `npm install --save` 除了放文件，还把 `pnpm` 写进 `~/.nuwax/package.json` 的 `dependencies`，并生成 `package-lock.json`。只复制文件、不写 `package.json` 的话，之后在这个目录里跑任何 `npm install`，pnpm 都会被当成多余的包删掉 |
| 按计划的做法生成 pnpm 随包目录 | macOS 实测（2026-12-09）：`npm install --package-lock-only --registry=https://registry.npmjs.org` 生成的锁文件里只有 pnpm 一项，下载地址指向官方源；复制进 `resources/pnpm/` 后 `npm ci --omit=dev --omit=optional --ignore-scripts` 不到 1 秒装完，`.bin` 下 `pnpm`、`pnpx` 两个相对符号链接照常生成，共 1,090 个文件、21 MB，按路径运行输出 10.30.3 |

没有核实的部分：

- 随包插件能不能被 nuwaxcode 正常加载。上面的 `import` 测试用的是 Node，引擎是 Bun，要等出了包在真机上确认。
- Windows 上复制出来的 pnpm 能不能用。按 npm 源码推断可以（垫片是按自身位置定位的普通文件），实施的第一步先在 Windows 验收机上验证。
- Windows 上首次复制的耗时，以及杀毒软件对两千多个小文件的影响。
- Windows 构建上的实际路径长度，需要跑一次 Windows 打包。

## 4. 方案设计

### 4.1 构建侧

新增三个随包目录。内容都是纯 JS：

- `resources/opencode-plugin/`：`@opencode-ai/plugin@<nuwaxcode 版本>` 及其生产依赖，带 `.version` 标记。
- `resources/mcp/`：三个 MCP 包及其依赖，带 `manifest.json`（包名、版本、入口脚本、随包启动时要加的环境变量）。目录名特意取短，给 Windows 的 260 字符路径上限留余量。
- `resources/pnpm/`：`pnpm@10.30.3` 这个包本身，连同 npm 生成的入口垫片（第 12 节）。pnpm 的入口垫片各平台不同，其余内容各平台相同。

版本来源：仓库里跟踪的 `package.json` 和 `package-lock.json`，全部精确版本，评审时能看到依赖变化。放在客户端的 `scripts/bundles/` 下（现有的 `scripts/resources/` 被 git 忽略，不能放）。chrome-devtools 关闭更新检查用的环境变量写在同目录的 `bundle.json` 里，不写进代码。

准备脚本：`prepare-opencode-plugin.js`、`prepare-mcp-bundles.js`、`prepare-pnpm.js`。共用的部分（复制清单、就地安装、入口规则、许可证全文）放在 `scripts/prepare/npm-bundle-utils.js`。做法是把清单和锁文件复制进目标目录后就地 `npm ci --omit=dev --omit=optional --ignore-scripts`，不经过更深的暂存目录。构建期校验四件事：

1. 随包插件版本等于 `resources/nuwaxcode/.version`。引擎升级而插件没跟上时直接失败，不允许出包。
2. 每个 MCP 包能按 npx 的规则确定唯一入口。
3. 每个入口在限定时间内完成一次 MCP initialize 握手。
4. 随包 pnpm 的版本等于 `dependencyChecker.ts` 里 pnpm 的 `installVersion`。

需要登记的位置：

- `scripts/prepare/prepare-all.js`：三个脚本进 Phase 2，插件准备排在 nuwaxcode 之后。
- 客户端 `package.json`：脚本和 `extraResources`。插件和 MCP 两个目录过滤掉 `*.d.ts`、`*.map`、`node_modules/.bin`；pnpm 目录不过滤，它的 `.bin` 垫片要进包。
- `nuwa-electron-shell/.gitignore`，以及开发启动时的 `scripts/dev/ensure-resources.js`（列为可选资源）。
- 根 `scripts/client/prepare.mjs` 的 `resourceSpecs`（`npm run setup` 和 doctor 用它）。
- **第三方组件声明登记在 `third-party/source-components.json`，不能登记到 `third-party/manifest.json`**。后者在 capture 缓存配方里，改一下就会让五个平台的 capture 缓存失效。传递依赖沿用现有资源的做法，`nuwax-file-server` 等也只登记顶层组件。许可证全文由准备脚本从包里取出来，写成 `third-party/licenses/` 下的三个文件（和 capture 资源的做法一样），升级版本时许可证的变化会出现在评审的 diff 里。声明生成器（`scripts/generate-third-party-notices.mjs --strict`）目前是人工运行、不在打包流程里，实施时手动跑一次确认通过。

升级这几个包的版本：改 `scripts/bundles/` 下的清单并重新生成锁文件，走普通评审流程，发版清单里加一条「看一下有没有新版本」。不做自动升级，也不在发版前强制检查是否落后于 npm。

### 4.2 运行时

**插件**（`services/engines/acp/opencodePluginShare.ts`）：

- 共享目录已就绪：行为不变。
- 未就绪，且随包目录存在、`.version` 与引擎版本一致：把随包目录复制到共享目录，先写临时目录，成功后整体改名，不再执行 `npm install`。
- 随包目录不存在或版本不一致（比如本地调试换了引擎版本）：走现有的 `npm install`，行为不变。
- 应用启动后在后台先复制一份，首个会话不用等；会话启动时复用同一次进行中的任务。
- 复制先落到同级的临时目录，成功后再整体换入，中途失败不会留下「看起来就绪」的半成品。用异步复制，不卡住主进程的界面。

**MCP**（`services/packages/mcp.ts` 的 `resolveServersConfig`，它是所有 stdio 入口的统一改写点）：

- 命令是 `npx -y <包>`，且 `<包>` 不带版本、带 `@latest`、或恰好等于随包版本：改写为「内置 Node + 随包入口脚本 + 其余参数」，环境变量照常注入，不再访问 registry。
- 其他写法（精确版本与随包不同、版本范围）或不认识的包：保持 npx，行为不变。
- 随包目录缺失（开发环境没准备资源）：保持 npx。
- 这条规则覆盖持久桥的 chrome-devtools、后端下发的动态 MCP、本地 MCP 设置里的同包条目。
- 随包启动 chrome-devtools 时注入 `CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1`。版本已经随客户端走，这个检查只会派生一个白跑联网的后台进程。
- 日志里记一行用的是随包的哪个包、哪个版本，方便排查。
- 启动时的 npx 预热跳过已随包的包，启动期不再为它们联网。

**pnpm**（`services/system/dependencyInstaller.ts` 的 `installNpmPackage`。启动时的依赖同步、依赖页的「安装缺失」和手动安装都走它，所以改这一处就够了）：

- 随包目录存在，且要装的版本等于随包版本：把包目录和 `.bin` 垫片复制到 `~/.nuwax/node_modules`，并把 `pnpm: ^<版本>` 写进 `~/.nuwax/package.json` 的 `dependencies`（文件里别的字段不动）。不执行 npm。写 `dependencies` 是必须的，原因见第 3 节。
- 随包目录缺失（开发环境没准备资源），或版本和要装的版本不同：走现有的 npm 安装。
- 复制失败：清掉临时目录，回落到 npm 安装。
- 复制的做法和插件一样：先落到同级临时目录，成功后整体换入；异步复制。垫片是符号链接时要原样复制（`verbatimSymlinks: true`）。
- `syncInitDependencies` 改成安装全部成功才把状态记为已同步。失败不记，下次启动重试。这一条不随包也生效。

**代码落点**：清单读取和改写规则放 `services/system/bundledRuntime.ts`（新模块），供 `packages/` 和 `engines/` 使用，保持 system ← packages/engines 的依赖方向。

**排查开关**：`NUWAX_DISABLE_BUNDLED_RUNTIME=1` 关闭插件和 pnpm 的复制、MCP 的改写，回到旧行为。

### 4.3 更新模型

- 插件本来就跟随引擎版本，没有变化。
- 三个 MCP 包从「每次启动跟随 npm 上的 latest」变成「跟随客户端发版」。从第 3 节的发版频率看，这条静默更新通道近三个月没有被用到。
- 后端下发的两个包（nuwax-openui、ask-question）需要紧急换版本时，后端在 `context_servers` 里写精确版本（如 `nuwax-ask-question-mcp@4.0.3`），客户端对「随包没有的版本」照旧走 npx。私有化后端保持不写版本，就用随包版本。
- chrome-devtools 是客户端内置的默认项，不是后端下发的，所以没有上面这条通道，只能跟随客户端发版。应急手段是后端下发同名条目整体覆盖：合并规则是后发的整条替换，所以后端必须带上全部启动参数和 `persistent` 标记。不建议当常规更新方式。

## 5. 行为契约

**插件**

| 编号 | 条件 | 行为 |
|---|---|---|
| P1 | 共享目录已就绪 | 不变 |
| P2 | 未就绪，随包目录存在且版本一致 | 复制到共享目录，不执行 `npm install` |
| P3 | 随包目录缺失或版本不一致 | 现有 `npm install` 路径 |
| P4 | 复制失败（磁盘满、权限） | 回退到 `npm install`，不阻断引擎启动 |
| P5 | 构建期随包插件版本 ≠ nuwaxcode 版本 | 准备失败 |
| P6 | 启动时的后台预复制还没完成，第一个会话就来了 | 会话等待同一次复制，不各复制一份 |

**MCP**

| 编号 | 条件 | 行为 |
|---|---|---|
| M1 | `npx -y <包>`，包不带版本、`@latest` 或等于随包版本 | 改写为内置 Node + 随包入口，其余参数和环境变量保留 |
| M2 | 其他版本写法或不认识的包 | 保持 npx |
| M3 | 随包目录缺失 | 保持 npx |
| M4 | 开关打开 | P2、M1、Q1 关闭，回到旧行为 |

**pnpm**

| 编号 | 条件 | 行为 |
|---|---|---|
| Q1 | 随包目录存在，要装的版本等于随包版本 | 复制包目录和 `.bin` 垫片，写 `~/.nuwax/package.json` 的依赖项；不执行 npm |
| Q2 | 随包目录缺失，或版本和要装的版本不同 | 现有 npm 安装路径 |
| Q3 | 复制失败 | 清掉临时目录，回落到 npm 安装 |
| Q4 | 安装失败（任何路径） | 不记为已同步，下次启动重试 |
| Q5 | 构建期随包 pnpm 版本 ≠ `dependencyChecker.ts` 的 `installVersion` | 准备失败 |

## 6. 验收场景

| 编号 | 场景 | 预期 |
|---|---|---|
| N1 | 无公网机器全新安装，发首条消息 | 不出现 40 秒插件等待和 33 秒 MCP 等待；预计十秒以内模型开始（待实机确认） |
| N2 | 无公网机器启动 | chrome-devtools 桥数秒内就绪，不再 60 秒超时 |
| N3 | 无公网机器的会话 | chrome-devtools、nuwax-openui、ask-question 三个 MCP 的工具可用 |
| N4 | 联网机器 | 功能不回退；首次使用不再下载这几个包 |
| N5 | 后端把 nuwax-openui 或 ask-question 钉到随包没有的版本 | 该包走 npx，其余包仍用随包 |
| N6 | 引擎升级后随包插件没跟上 | 构建期报错 |
| N7 | 旧版本客户端 | 不受影响，后端配置不用改 |
| N8 | Windows 默认路径下打包和安装 | 不因路径长度失败 |
| N9 | 无公网机器全新安装后，用文件服务做一次项目构建 | 成功。`~/.nuwax/node_modules/.bin` 下有 pnpm 的入口垫片，依赖页显示 pnpm 已安装 |
| N10 | 无公网机器上，在随包版本之后升级客户端 | pnpm 和插件走随包复制，日志里没有 npm 安装超时 |

## 7. 异常与风险

| 风险 | 缓解 |
|---|---|
| 按路径启动与 npx 行为有差异（入口选择、参数转发、PATH） | 入口规则取自随包 npm 源码；构建期对每个入口做 MCP 握手；实机逐个确认三个 MCP 返回工具列表 |
| 联网用户失去 MCP 包的静默更新 | 近三个月没有新版本；已定接受（第 8 节第 1 项） |
| chrome-devtools 只能跟随客户端发版 | 见 4.3 的应急手段；已定不做专门的热修通道（第 8 节第 2 项） |
| Windows 上路径贴着 260 上限 | MCP 目录取短名 `mcp`，就地安装不加深暂存层级；Windows 打包实测 |
| Windows 首次复制慢或被杀毒软件拦截 | 启动后在后台异步复制；真机上量一次耗时 |
| Windows 上复制出来的 pnpm 入口垫片不能用 | 按 npm 源码推断可以；实施的第一步先在 Windows 验收机上验证，不行再改成运行时自己生成垫片 |
| 只复制 pnpm 的文件、不写 `package.json`，之后 `npm install` 把它删掉 | 复制时一并写 `dependencies`（Q1），单测覆盖 |
| 复制符号链接时变成指向安装目录的绝对链接 | 复制时带 `verbatimSymlinks: true`，单测断言复制后链接目标仍是相对路径 |
| 误改 `third-party/manifest.json` 导致五平台冷编 | 登记走 `source-components.json`；评审时对照缓存配方成员清单 |
| CI 每个平台多三次 `npm ci` | 冷缓存各约 15 秒且并行；嫌慢再接入现有的跨 run 缓存 |
| 准备脚本依赖 registry 可达 | 与现有的 `pnpm install` 同一前提 |
| 新增 8,000 多个文件 | 与现有 `nuwax-file-server`（约 13,700 个文件、89.5 MB）同一量级 |

## 8. 已确定的取舍（2026-12-09）

1. **更新策略：A，随包优先。** 所有机器都用随包副本，npx 只用于「随包没有的版本」。启动不依赖 npm，联网用户首跑也更快，还少了一条「运行时执行 npm 上最新代码」的供应链风险；代价是 MCP 包的更新改为跟随客户端发版。B（仅离线时用随包）不采用：启动仍依赖 npm，要加一次 registry 探测来判断是否离线，随包路径在联网环境里日常跑不到。
2. **chrome-devtools 不做专门的远程热修通道。** 它只发过 2 个版本，近三个月没有更新；真有急事用 4.3 节的应急手段。
3. **镜像源自定义分开做。** 见 `specs/intranet-network-dependencies.md`：本文负责客户端自用的包，镜像源负责按需安装的 npm 包和 Python。两件事互不依赖，可以并行实施。
4. **Python 问题由技能侧提供 Node 实现。** 见第 11 节。
5. **pnpm 一并随包。** 见第 12 节。它在登录之前安装，镜像源方案第二阶段靠登录后下发的配置帮不到它；需要登录的仓库上，也不受引擎带不上凭据的影响。

已定的默认取舍：

- 打包时去掉 `.d.ts` 和 `.map`。
- 插件不装可选依赖，避免带进平台相关的原生文件。
- 插件、MCP、pnpm 分成三个资源目录，MCP 目录名取 `mcp`。
- 保留 `NUWAX_DISABLE_BUNDLED_RUNTIME=1` 作为排查开关。
- 应用启动后在后台先复制插件。
- 随包启动 chrome-devtools 时关掉它的更新检查；这个环境变量写在清单里，不写进代码。
- 版本升级靠人工提 PR，不做自动化，也不在发版前强制检查。

## 9. 测试计划

单测，只补现有测试没覆盖的行为：

- 插件共享：随包复制成功后不再调用 npm；版本不一致时回退；复制中断不会留下「看起来就绪」的半成品；预复制进行中时会话等的是同一次复制。
- MCP 改写：`不带版本`、`@latest`、`等于随包版本`、`其他精确版本`、`范围`、`未知包`、`随包缺失`、`开关打开` 八种输入的输出；其余参数和环境变量保留；chrome-devtools 拿到关闭更新检查的环境变量；`resolveServersConfig` 确实接上了改写；预热不再为已随包的包启动 npx。
- pnpm：随包命中时不调用 npm、包目录和垫片到位、`package.json` 多出依赖项而别的字段不变；版本不一致时回退；复制失败后回落到 npm 且不留临时目录；复制后符号链接仍是相对链接；同步失败不记状态。
- 准备脚本：版本一致性校验失败时报错（插件、pnpm 各一）；入口规则与 npx 一致。
- 根工具链：`resourceSpecs` 多出的三项；严格模式的第三方组件声明生成通过。

质量门：`npm run test:commercial` 和 `npm run test:scripts`。

打包验证分两层：

- 本机打当前平台（macOS）的包，核对三个目录确实进了 `Resources`，运行日志显示走了随包路径。
- 真机：Windows 联网、断网各一轮，由你安排，同时确认路径长度。`package-validation` 对同一问题最多启动 4 次，计划只用 2 次（Windows x64、macOS arm64）。

## 10. 已否决的备选方案

- **B 仅离线时用随包**：见第 8 节，作为备选保留。
- **随包优先 + 宿主后台在线更新**（在用户目录维护一份可更新的包仓库）：能同时保住静默更新，但相当于在客户端里再写一个小型包管理器，失败面大；这几个包近三个月没有新版本，不值得。
- **不内置，只让 npm 快速失败或写 `.npmrc`**：包体积零增长，但从未联网过的机器永远拿不到这些包，解决不了内网全新安装，只适合当现场缓解。
- **把插件的 node_modules 直接软链到安装目录，不复制**：引擎可能往这个目录写东西，等于改应用安装目录，macOS 上会破坏签名。
- **用 esbuild 把插件打成单文件**：体积能从 55 MB 降到几 MB，但等于二次加工第三方包，等随包方案跑稳后再考虑。
- **把新资源登记进 `third-party/manifest.json`**：它在 capture 缓存配方里，改了会让五个平台冷编。
- **运行时自己生成 pnpm 的入口垫片，不带 npm 生成的**：要在三个平台各写一份垫片模板，还要处理路径里的空格和中文用户名。npm 生成的垫片本来就按自身位置定位目标，原样带上最省事。

## 11. 本期不做的两件事

**没有 Python 时 IM 回复发不出去。** `nuwax-im` 技能用 `im.py` 发消息，而客户端不带 Python，内网机器上 `uv` 也下载不了 Python。两个方向：

- 技能侧增加一份 Node 实现（如 `im.mjs`），`SKILL.md` 写明优先用它。客户端已经带 Node，体积零增长，改的是技能库，需要技能/平台负责的同事做。已定先走这条。
- 客户端随包带 Python。每个平台多 30 MB 以上的二进制，涉及签名、Linux glibc 2.28 门槛和原生件冷编。只有更多技能依赖 Python 时才值得。

**镜像源支持自定义内网地址。** 这几个包随包之后，从这份日志看，私有化后端下发的 MCP 里已经没有需要 registry 的了。仍然要联网的是：后端或用户另配的 npx/uvx MCP、智能体任务里的 `npm install`、uv 工具、技能自己的依赖安装。这些靠内网制品库加客户端的镜像源配置解决，方案见 `specs/intranet-network-dependencies.md`，给合作伙伴的对接指南见 `docs/intranet-private-registry-guide.md`。

## 12. pnpm 的设计

做镜像源方案时发现，第 1 节的清单漏了 pnpm。

现状：

- 它不随包。客户端在首次启动或升级后、登录之前，执行 `npm install --save pnpm@10.30.3` 装进 `~/.nuwax/node_modules`（`services/system/dependencyInstaller.ts`、`bootstrap/startup.ts:128-199`），版本写死在 `services/system/dependencyChecker.ts`。
- 内网首次启动时装不上。装不上也把状态记为已同步，同一个客户端版本内不再重试，除非用户去依赖页手动安装。
- 用到它的功能：随包的文件服务用 `pnpm install --prefer-offline` 做项目构建。没有 pnpm，这项功能在内网不可用。
- 它是单个包：装好后 21 MB，只有 `bin`、`dist` 等自己的文件，没有独立的依赖目录。

设计（已定，随本文一起实施）：

- 新增随包目录 `resources/pnpm/`，布局就是一个最小的 npm 项目：`package.json`（只声明 `pnpm` 一个依赖，精确版本）、`package-lock.json`、`node_modules/pnpm/`、`node_modules/.bin/`（npm 生成的 `pnpm`、`pnpx` 两个入口）。在哪个平台构建，垫片就是哪个平台的形态。
- 版本和 `dependencyChecker.ts` 里的 `installVersion` 一致，构建期校验两者相等（Q5）。
- 运行时在 `installNpmPackage` 里先查随包：命中就复制（Q1），不执行 npm。启动同步、依赖页的「安装缺失」和手动安装都经过这个函数，改一处就覆盖了。
- 复制的内容有两样：`node_modules/pnpm` 和 `node_modules/.bin` 里的垫片。垫片在类 Unix 上是相对符号链接，在 Windows 上是三个普通文件（`pnpm`、`pnpm.cmd`、`pnpm.ps1`）。都要原样复制。
- 复制之外还要写 `~/.nuwax/package.json`：把 `pnpm: ^<版本>` 写进 `dependencies`，别的字段不动。原因：`~/.nuwax` 是 npm 管理的目录，`package.json` 里没有声明的包，下次在这个目录里跑 `npm install` 时会被当成多余的包删掉。`package-lock.json` 不动：缺了条目时 npm 下次安装会自己补上，为此做锁文件合并不值得。
- 复制完成后 `detectNpmPackage` 读的就是 `node_modules/pnpm/package.json` 里的版本，依赖页照常显示已安装，不用改。
- 不管是否随包，都把「失败也记为已同步」改成失败不记，下次启动重试（Q4）。

已经核实的部分见第 3 节（pnpm 的包不区分平台、npm 生成的垫片形态、macOS 上复制后能运行）。还没核实的：Windows 上复制出来的垫片能不能用，按 npm 源码推断可以，实施的第一步先在 Windows 验收机上验证。
