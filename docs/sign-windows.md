# Nuwax 商业版 — stable Windows 人工签名 Runbook（Certum SimplySign）

> 完整工具链安装（SimplySign Desktop、signtool、gh CLI、Git Bash）与排障见
> 本仓客户端目录内 `nuwa-electron-shell/crates/agent-electron-client/docs/windows-signing.md`，
> 本文只记录商业版差异：目标仓库、产物名、数据目录与社区版完全隔离。

## 前置（一次性）

1. Windows 签名机安装并登录 **Certum SimplySign Desktop**（手机 APP 动态 token 2FA）——
   与社区版**共用同一张证书**（SmartScreen 信誉共享）。
2. 设置环境变量（Git Bash，可写入 `~/.bashrc`）：

   ```bash
   export WINDOWS_CERTIFICATE_SHA1="<证书指纹>"           # 必需
   export WINDOWS_TIMESTAMP_URL="http://timestamp.sectigo.com"  # 默认值
   ```

3. `gh auth login` 完成 GitHub CLI 登录（需对 `nuwax-ai/nuwax-client` 有 Release 写权限）。
4. 签名机需要 Git Bash、Node/npm、gh、支持 NSIS 的完整 7-Zip 与签名工具/证书环境。
   7-Zip 可安装到默认路径，或通过 `SIGN_7ZIP` 指向 `7z.exe`；`SIGNTOOL_PATH` 支持目录或 EXE。
   无需 clone 应用仓库；脚本在任务私有目录安装固定版本 electron-builder，只重新封装 CI 原产应用。
   本地开发入口 `npm run sign:win` 仍可在已有开发检出中使用。

## stable 发版流程（每次）

CI 在 nuwax-client 打 `v{v}` tag 后产出**未签名**产物
`Nuwax-Setup-{v}-unsigned.exe`（以及最终名 MSI，不签名）。

```bash
cd <nuwax-client 检出>/nuwa-electron-shell/crates/agent-electron-client

version=3.0.10
tag="v${version}"
SIGN_RELEASE_TAG="$tag" SIGN_RELEASE_REPO=nuwax-ai/nuwax-client \
SIGN_WORK_DIR=/c/tmp/nuwax-sign \
SIGN_WIN_ARTIFACT_PREFIX="Nuwax" \
npm run sign:win -- "$version"
```

等价简写（外层仓库根，`scripts/client/forward.mjs` 自动注入
`SIGN_RELEASE_REPO` 与 `SIGN_WIN_ARTIFACT_PREFIX=Nuwax`，其余参数原样透传）：

```bash
npm run sign:win -- <version>
```

说明：

- **产物前缀必须显式指定 `Nuwax`**：CI 在构建时覆写
  `build.productName=Nuwax`，而本地客户端 package.json 的默认 productName 是
  社区版 `NuwaClaw`——脚本的自动派生在商业场景下取错值，务必带
  `SIGN_WIN_ARTIFACT_PREFIX="Nuwax"`。
- CI 同时生成 `windows-signing-input.json`，其 SHA256 锚定在 Windows 构建清单中，
  记录应用与安装器内嵌文件的原始摘要、安装脚本和固定打包工具版本。
- 脚本流程：核对 CI 输入 → 解包 unsigned EXE → 签主程序及所有内层 PE/PowerShell →
  刷新资源摘要 → 按签后文件生成卸载清单 → 生成并签名卸载器 → 签最终安装包。
  有效第三方签名保留；无效签名直接报错，不用重签掩盖异常。
  NSIS 的模板 stub 保持原样，只签运行时插件及最终生成的卸载器、安装器。
- 上传前重新解包最终 EXE，逐项验证应用、卸载器、插件和脚本的实际签名，核对代码与 CI
  原文一致、卸载清单使用签后哈希。漏签、验签失败或清单不匹配均阻断上传，`--upload-only` 也执行同一检查。
  同时核对安装器、卸载器的原生 stub 和编译后 NSIS 程序；文件重定位绑定到已验签的实际文件，
  仅允许签名引起的强制覆盖文件时间、节大小及经实际应用字节数核对的空间估算变化。
  未支持的 NSIS 布局或长度变化会阻断发布，须复核配方，不得跳过来源检查。
- 签名包和 `windows-signing-verification.json` 都上传成功后，才清理 unsigned EXE。
  同步门禁独立验证内层 PE 签名、CI 来源、文件集合及卸载边界；更新元数据使用最终 EXE 的哈希和大小。
  历史外层签名包保留原来的 PE 来源校验；缺少内层签名输入的旧构建不能使用新签名流程，须先重新构建。
- 排障（Release 资产名对照、gh 找不到等）见客户端 windows-signing.md 同名章节。

## SSH 远程签名

从 Mac 运行 `npm run release`。Windows x64 构建成功后，发布命令核对目标 tag、源码 SHA 和 Windows 构建清单，通过 SSH 把当前发布工具提交中的签名脚本传给 `win-sign`。其他平台可继续构建，正式同步仍需五平台构建成功。

Windows 端只执行以下安装包步骤：

1. 按目标 tag 下载构建清单、签名输入及 unsigned EXE，核对来源 SHA 与每个输入的 CI SHA256。
2. 在私有目录中按上述顺序完成内层签名、NSIS 封装和最终验签；SimplySign 手机认证仍由用户完成。
3. 上传已验签 EXE 和验签记录。CI 原始 unsigned EXE 保留用于同步时的独立来源核验。

内层文件默认分 3 批并行签名，每个文件通过签名和时间戳校验后才替换原文件。时间戳服务短暂失败会自动重试两次。可以用 `SIGN_WINDOWS_JOBS=1` 切为串行，或在 `1–8` 范围内调整并行数。

同 tag、同 SHA 重跑会核对已缓存文件的 CI 来源，并复用有效签名。已经封装的签名安装器会先完整复验，再上传安装器和报告。如果缓存的安装器确实需要重做，可用 `SIGN_WINDOWS_REPACKAGE=1` 续跑。输入、签名进度与报告位于 `/c/tmp/nuwax-sign/<tag>-<source SHA 前12位>/`。

```bash
npm run release -- --version 3.0.10 --stage sign
# 历史 tag 续跑：使用当前已提交工具，目标源码固定在原 tag
npm run release -- --tag v3.0.10 --stage sign
# 完成真实安装包验收后再同步、公开
npm run release -- --tag v3.0.10 --stage sync
```

stable 默认停在签名阶段并保留 Draft。`--stage sync` 缺签名资产时会拒绝；beta 不使用 `--stage sign`。`--channel` 仅作版本/tag 的一致性校验。发布说明使用已提交的 `release-notes/<tag>.md`，历史 tag 续跑不得修改其源码和说明。

签名机需要 GitHub CLI 登录、SimplySign Desktop、Windows SDK SignTool、Node、Git Bash，以及支持 NSIS 的 7-Zip。换签名机时可用 `RELEASE_SIGN_HOST` 和 `RELEASE_SIGN_COMMAND` 指定 SSH 主机及其 Git Bash 启动命令。证书与可选的 `SIGN_7ZIP` 路径可在签名机的 Git Bash 登录环境配置。

现场排查可在已部署的工具目录直接运行（不需要应用源码）：

```bash
SIGN_RELEASE_TAG=v3.0.10 SIGN_RELEASE_REPO=nuwax-ai/nuwax-client \
SIGN_WORK_DIR=/c/tmp/nuwax-sign/v3.0.10-708a46cc3e71 \
SIGN_WIN_ARTIFACT_PREFIX=Nuwax SIGN_SKIP_BLOCKMAP=true \
bash ./sign-release-win-v2.sh 3.0.10
```

只有 unsigned 文件 SHA256 与构建清单一致时才可加 `--skip-download`；自动编排已执行该验证。签名缓存无人自动清理，需要时手动清旧 tag 目录。默认不生成签名版 blockmap，Windows 自动更新走全量下载。

## 同步 OSS（stable 须先完成上面签名）

```bash
cd <nuwax-client 检出>/nuwa-electron-shell/crates/agent-electron-client

SYNC_OSS_REPO=nuwax-ai/nuwax-client \
SYNC_OSS_REF=release/v3.0.x \
npm run sync:oss -- v<version> stable
```

等价简写（外层仓库根，`SYNC_OSS_REPO` 注入、`SYNC_OSS_REF` 默认取当前分支——
须在目标发布线分支上运行）：

```bash
npm run sync:oss -- v<version> stable
```

- `SYNC_OSS_REF` 应填已提交并推送的自动化分支（示例为 `release/v3.1.0`）。同步工具从该 ref 检出，目标 tag 源码另行检出用于来源校验；历史 tag 无需包含新工具。直接运行客户端目录内的低层脚本时不可依赖默认 ref。
- 通道根由**壳仓 workflow 的 RELEASE_ROOT**（`nuwax-electron`）决定——脚本只负责
  dispatch，通道由 tag 推导，显式 channel 只校验一致性。
- beta / v*-beta.* 不需要 Windows 人工签名。推送 tag 后，`release-electron-dev.yml` 的五个平台全部构建成功，才自动调用同步工作流；它以 CI 原产 `Nuwax-Setup-<version>-unsigned.exe` 生成 beta 更新元数据，校验来源/哈希、同步 S3/OSS beta 指针，最后公开 GitHub prerelease。用户可直接下载、安装 beta；已选 stable 的客户端仍只读 stable 指针。未签名 MSI 不进入自动更新元数据。
- stable / vX.Y.Z 的兼容入口 `scripts/release-stable.sh X.Y.Z` 默认停在签名阶段；安装验收后用 `npm run release -- --tag vX.Y.Z --stage sync` 同步，核对 stable 指针并提升较旧 beta 指针。beta 发布仅推进 beta 指针。
- 同步产物落到独立通道 `nuwax-electron/`（stable 指针
  `nuwax-electron/latest/latest.json`、beta 指针 `nuwax-electron/beta/latest.json`），
  与社区版 `nuwaclaw-electron/` 互不影响——客户端经
  `NUWAX_UPDATE_FEED_BASE=.../nuwax-electron`（构建期注入）读取。

同步工作流失败后也可手动重试；它会再次核对 Release 状态、对应 tag 的成功构建、五平台来源、Windows 安装包对应渠道的校验和镜像哈希：

```bash
gh workflow run sync-electron-to-oss.yml --repo nuwax-ai/nuwax-client --ref release/v3.0.x \
  -f tag=v<version> -f channel=stable

# beta 重试：
gh workflow run sync-electron-to-oss.yml --repo nuwax-ai/nuwax-client --ref release/v3.0.x \
  -f tag=v<version>-beta.1 -f channel=beta
```

新规范见 [发布与更新通道](./release-channels.md)。stable 默认签名后保持 Draft，真实安装包验收后显式 `--stage sync`。历史 tag 续跑须传原值给 `SIGN_RELEASE_TAG`，不得改历史标签。
