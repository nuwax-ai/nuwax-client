# 客户端工程边界

## 源码与构建输入

- `nuwax-client` 是客户端源码、产品配置、测试和发布的维护仓库。`nuwa-electron-shell/` 是本仓普通源码目录，包含 Electron 客户端与 agent-kit；壳代码和根工具链随同一提交固定。
- `nuwax/` 是前端源码子模块，`nuwax-dist/` 是前端产物子模块。stable 消费锁定的产物 pin；beta 从锁定源码 pin 构建一次共享前端，再供五平台使用。构建期间不追远端分支。
- 开发、打包、发布由根目录 `scripts/client/cli.mjs` 编排；配置集中于 `client.config.mjs`。壳目录无独立的上游同步、pin 更新、覆写层或发布线。
- 来源清单的 `source.client` 是本仓提交，`source.shell` 是该提交中壳目录的 Git tree 内容标识，`source.frontend` 是前端源码提交。目录 tree 不是另一仓库的 commit。

## 运行边界

- 主进程负责设备注册、登录生命周期、服务启停、域名切换与本地网关。renderer/webview 的宿主调用按来源授权；外部网页不得获得额外宿主权限，也不得维护另一套商业登录事实源。
- 后端签发的 `ticket` cookie 是登录事实源；`savedKey/configKey` 是设备注册结果。域名切换走 `configureServerHost`，不得复用旧域 cookie、代理或业务服务。
- 未登录仅运行页面需要的 loopback gateway；客户端不按端口结束未知进程。数据目录、工作目录、运行端口和更新通道按当前产品身份隔离。

商业版自管 TCP 监听由主进程分配：先复用上次成功端口，再从 24600–24999、20000–29999 顺序寻找可绑定的回环端口。运行时表覆盖 Computer/Admin、文件服务、终端网关、内部 ttyd 和页面网关；远程服务端口、开发服务器及无 TCP 的 MCP/CUA 传输保持各自边界。

注册前预留候选端口，服务实际监听并通过健康检查后，以最终端口代次核对注册结果，再启用隧道。会话或端口代次变化时，迟到注册不得提交。`step1_config` 的旧端口字段不再持久化；读取时为旧 renderer 投影运行时值，写回时剥离端口控制。自动分配记录仅保存在当前产品数据目录的 `nuwax.localPorts.v1`。

根 `dev` 入口在商业产品身份下启用独立开发档案：浏览器存储及单实例锁使用 `Nuwax Dev`，配置和业务数据使用 `~/.nuwax-dev`，设备注册哈希使用开发档案独立命名空间。main/preload 与 renderer 共用构建身份定义，正式构建强制移除开发档案开关。开发版沿用 Cookie 登录及域名切换，不导入安装版数据；Computer Use 清理仅匹配本档案已知端点，不按产品进程名清理其他实例。开发版不注册系统自启动与全局快捷键。

文件服务的回环绑定、真实监听错误与健康实例标识由产品源码补丁固化；开发和 CI 在一次性源码副本中应用补丁并记录摘要。开发者 `sources/` 与工具链源码缓存不接受补丁写入。

## Computer Use 执行引擎

设置中的执行引擎按本机保存在 `computerUsePreferences.v1.computerUseEngine`，缺省为 CUA Driver。活跃或暂停中的任务及配置操作期间拒绝切换。切换会撤销旧连接和观察引用；失败的输入不自动重放，也不自动改选另一引擎。

Linux 暂时只支持 CUA Driver：设置中不可切换执行引擎，旧配置即使保存了 Agent Desktop 也按 CUA Driver 运行，主进程拒绝切换到 Agent Desktop。

Agent Desktop 固定使用 `1.2.0`。macOS/Linux 资源验证 npm 归档 SHA512 与原生文件 SHA256；Windows 从锁定的上游提交编译，应用 `third-party/patches/agent-desktop-windows-no-focus.patch` 关闭 UI Automation 对 Invoke/SetValue 的自动焦点，`source.json` 记录源码归档、补丁、工具链和二进制摘要。仅 Agent Desktop 的准备缓存随这些输入失效，CUA/capture 缓存配方保持独立。它经内部适配器进入现有 `CuaMcpGateway`，共用会话授权、窗口范围、黑名单、敏感操作确认和任务预算；官方完整 MCP 及任意进程启动能力不直接暴露给模型。原生引用仅保留在对应连接的观察记录中，模型继续使用宿主返回的快照和元素编号。

原生调用成功且报告 `delivered_unverified` 时，适配层保留“已送达、须观察效果”的语义，退休本次快照，允许重新读取；不能据此声称业务效果已验证或重放输入。`delivery_uncertain`、缺失投递证明、传输中断和原生错误仍按未知结果暂停。任务清理后的重复撤销会再次确认租约已排空，不重新激活输入。

首版适配无障碍观察与控件操作，暂不提供视觉定位、浏览器专用工具、物理键鼠、模拟光标和实时预览。暂停/停止等待本实例拥有的原生进程树退出，随后清理连接私有的原生快照目录。开发/安装身份使用各自产品数据目录；macOS 权限主体由启动 Agent Desktop 的宿主确定，设置中的授权提示以所选引擎为准。

macOS 原生冒烟验证从根运行 `node scripts/acceptance/agent-desktop-engine.cjs`，只创建和操作临时测试应用；跨平台安装包和完整业务任务另行验收。

## 变更落点与门禁

- 客户端能力直接修改 `nuwa-electron-shell/`；构建和发布编排修改根 `scripts/`、`.github/`；前端业务界面修改 `nuwax/`，完成后更新前端源码/产物双 pin。
- `npm run test:commercial` 检查客户端，`npm run test:scripts` 检查工具链；源码导入、应用目录与特性边界按改动域验证，发布同时运行前端门禁。
- 宿主桥自包含类型事实源保存在前端仓，本仓使用生成快照；`host-bridge:check` 防止双端类型漂移。浏览器和旧宿主按可选能力消费，preload 满足完整契约；类型检查不改变来源授权、ticket 或 IPC 生命周期。
- 自动化通过、安装包签名通过和真实设备/账号验收分别记录。stable 只有在来源、资产、签名和安装验收通过后才显式同步；beta 按发布规范自动同步。

## 文档适用范围

当前开发入口以根 `AGENTS.md`、README、[npm 脚本](./npm-scripts.md)、[发布规范](./release-channels.md)和本文为准。带日期的设计、计划、验收及旧发布记录保留当时事实；其中旧基座和同步命令不适用于当前工作树。
