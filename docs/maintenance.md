# 工程维护约定

## 依赖与源码来源

- 每月检查外层 GitHub Actions、基座 pnpm 依赖、前端 pnpm 依赖及打包下载的 Node/Git/uv/nuwaxcode 等运行资源；先在各自源码仓升级、跑对应门禁，再更新外层 gitlink。
- 随安装包分发的 npm 包树（`@opencode-ai/plugin`、chrome-devtools/openui/ask-question 三个 MCP 包、pnpm）钉在 `nuwa-electron-shell/crates/agent-electron-client/scripts/bundles/` 各自的清单与锁文件里，每月一并检查 npm 上有无新版本。升级时改清单里的版本，在清单目录用 `npm install --package-lock-only --registry=https://registry.npmjs.org` 重新生成锁文件（现有三份锁文件即此来源），跑 `npm run prepare:all` 让构建期校验通过后走普通评审；插件版本必须等于随包引擎（nuwaxcode）的版本，升级引擎时一起改。
- 基座使用 pnpm 9.15.5，前端与外层声明 pnpm 10.27.0；不要用外层版本覆写基座锁文件。依赖安全告警按影响产品、可利用面和可升级版本记录处理结果。
- 发布 tag 的 gitlink 是源码事实源。`release-provenance.json` 和五平台 `build-manifest-*.json` 是安装包来源证据；源码提交、构建、同步、安装验收分别记录。

## 本地诊断

在故障机器上的本仓检出运行 `npm run diagnostics:export -- --output ./nuwax-diagnostics.json`。脚本读取 `~/.nuwax/logs` 最近三份按日日志的尾部样本，输出级别、白名单组件、系统错误码计数和白名单服务的运行时端口；不复制日志正文，也不读取数据库、cookie 或配置。优先探测日志记录的自动端口；旧日志没有运行时记录时才回退历史固定端口。端口可连接不能证明进程归属或健康，日志中的端口也可能已过期。输出文件在 POSIX 系统上按 `0600` 创建，由维护人员按工单需要主动提供。

## 发布与回退

- beta 和 stable 指针只有在五平台来源及版本目录上传校验通过后推进；beta Windows EXE 必须与 CI 未签名包哈希一致，stable Windows EXE 另须通过签名和来源校验。指针发布步骤失败会尝试恢复先前对象，并以红灯报告。跨存储服务无法保证原子更新，失败后仍须分别核对 S3 与 OSS 的当前版本。Windows MSI 当前未签名，不写入自动更新指针。
- 已发布版本回退时，先确认目标 tag 资产仍在版本目录且通过所属通道的来源/签名校验，再通过独立同步 workflow 指向目标 tag，并记录变更前后指针及真实旧客户端更新行为。不要重写既有 tag 或用新内容覆盖同名安装包。
