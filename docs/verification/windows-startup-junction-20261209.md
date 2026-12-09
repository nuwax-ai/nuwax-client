# Windows 自启动目录别名验证（2026-12-09）

## 复现

在 `win10-dbg` 的 Windows 10 交互式会话中运行女娲 Nuwax `3.3.0-beta.31`（托盘显示版本；EXE 文件版本是 `3.3.0.0`）。开机自启动设置为关闭。创建一个指向该安装目录的临时 junction，并将当前用户 `Run` 项 `Nuwax` 指向别名路径下的 `Nuwax.exe --hidden`。目标文件存在，但重新打开设置页仍显示关闭；重启客户端后该启动项仍然存在。

## 修复后验证

在同一机器使用产品内置 Node 执行从本次变更的 `windowsAutoLaunch.ts` 编译出的实际清理代码（Electron API 使用测试替身，调用真实 Windows 注册表与文件系统）：

- 枚举到的别名目标解析为当前安装目录的 `Nuwax.exe`，所有权判断为 true；调用清理后测试 Run 项消失。
- 测试用 Run 项和 junction 已删除，原有失效的旧测试注册表值已恢复。未删除其他用户或软件的启动项。
- 本地 `npm run test:run -- src/main/window/windowsAutoLaunch.test.ts src/main/window/autoLaunchManager.test.ts`：36 项通过，覆盖别名识别、目标变更时不删除和非本产品保护。

该测试不是完整安装包验收，也未重启 Windows。它仅验证指向同一真实可执行文件的 junction 别名；其他安装目录的独立可执行文件不会仅凭名称删除。截图中的 CMD 窗口及其他可能的自启来源需要各自复现，不能由本次测试判定已修复。
