# 本地电脑服务版本接口

Nuwax 客户端和 NuwaClaw 提供 `GET /version`，供后端识别目标电脑正在运行的客户端版本和系统环境，并在新旧客户端共存时选择相应的业务接口。接口沿用 RCoder 的 `HttpResult` 响应结构。版本协商参考 file-server 的做法，旧服务缺少探测端点时继续走原有业务路径。[RCoder 接口实现](https://github.com/nuwax-ai/rcoder/blob/93eace6957d155becf4e9b306f99fa2e16fbd83e/crates/http-server/src/handler/version_handler.rs) · [file-server 历史实现](https://github.com/nuwax-ai/nuwax-file-server/commit/659047c2cb2c85be9907e377d5e3eec1e64e88fb)

## 设备注册上报

Nuwax 商业版使用 `POST /api/sandbox/config/reg/v2`，NuwaClaw 社区版使用 `POST /api/sandbox/config/reg`。两者均在 `sandboxConfigValue.version` 上报字符串，取值来自 Electron `app.getVersion()`，去掉开头的 `v`，保留完整预发布后缀。后端按设备从注册配置的 `configValue.version` 读取最近上报的版本。旧客户端的注册记录可能缺少该字段，此时可使用 `/version` 即时探测。[商业版注册接口](https://test-nvwa-api.xspaceagi.com/doc.html#/default/%E7%94%A8%E6%88%B7%E6%B2%99%E7%9B%92%E7%9B%B8%E5%85%B3%E6%8E%A5%E5%8F%A3/regV2) · [社区版注册接口](https://test-nvwa-api.xspaceagi.com/doc.html#/default/%E7%94%A8%E6%88%B7%E6%B2%99%E7%9B%92%E7%9B%B8%E5%85%B3%E6%8E%A5%E5%8F%A3/create_18)

| 客户端发布通道 | 版本格式 | 示例 |
| --- | --- | --- |
| Stable | `X.Y.Z` | `3.3.0` |
| Beta | `X.Y.Z-beta.N` | `3.3.0-beta.20` |
| Dev | `X.Y.Z-alpha.N` | `3.3.0-alpha.2` |

后端做兼容判断时按产品分别取门槛，只比较 `X.Y.Z` 三段整数。社区版门槛为 `0.17.0`（含），例如 `0.17.0-beta.1` 按 `0.17.0` 判定。商业版 `3.3.0-beta.20` 按 `3.3.0` 判定。完整上报值可用于排查。

联调时确认注册响应的 `data.configValue.version` 与请求值一致。后端应保留请求中的非空版本值，字段为空时可从 User-Agent 补齐。

## 设计与运行

Electron 主进程启动 Computer HTTP 服务后，`/version` 与 `/computer/chat` 使用同一个监听端口。后端通过当前设备已有的 Lanproxy 转发地址访问。电脑服务收到请求后直接读取 Electron 应用版本和本机系统信息，Agent 初始化前即可查询。请求无需传参或携带客户端内部密钥，原有隧道访问规则仍适用。成功响应带 `Cache-Control: no-store`，便于升级后重新探测。

`data.version` 来自 Electron `app.getVersion()`，保留 `-beta.N` 等完整版本后缀。`data.service` 标识版本所属的产品，因此 Nuwax、NuwaClaw 和 RCoder 的版本门槛可分别管理。

## 后端怎么调用

复用当前设备请求 `/computer/chat` 的服务基址。Java 侧使用该设备的 `sandboxServer.getServerAgentUrl()`，去掉末尾的 `/` 后追加 `/version`。基址已有的路由前缀需要保留。

```text
现有对话接口  POST {serverAgentUrl}/computer/chat
版本探测接口  GET  {serverAgentUrl}/version
```

在客户端电脑上调试时，可以直连实际的 `agentPort`。以下示例使用默认基础端口 `60006`。配置了端口偏移、覆盖或动态分配时，以当前实例监听端口为准。后端联调时将 `COMPUTER_BASE_URL` 换成该设备已登记的服务基址。

```sh
COMPUTER_BASE_URL='http://127.0.0.1:60006'
curl -isS --connect-timeout 2 --max-time 5 \
  -H 'Accept: application/json' \
  "${COMPUTER_BASE_URL%/}/version"
```

## 响应与字段

成功返回 HTTP `200`。下面用示例版本号说明响应结构，部署版本以设备实测返回为准。

```json
{
  "code": "0000",
  "message": "success",
  "data": {
    "service": "nuwax-computer-service",
    "version": "3.3.0-beta.20",
    "system_info": {
      "os": "linux",
      "arch": "arm64",
      "platform": "linux/arm64"
    },
    "os_version": "24.04",
    "os_release": "Ubuntu 24.04 LTS",
    "kernel_version": "6.8.0-45-generic"
  },
  "tid": null,
  "success": true
}
```

| 字段 | 说明 |
| --- | --- |
| `code` | `"0000"` 表示成功。结合 HTTP 状态和 `data` 校验。 |
| `data.service` | Nuwax 为 `nuwax-computer-service`，NuwaClaw 为 `nuwaclaw-computer-service`。 |
| `data.version` | 运行中的客户端完整版本号。 |
| `data.system_info` | `os` 为 `linux`、`darwin` 或 `windows`。`arch` 常见值为 `x86_64`、`arm64`。`platform` 拼接为 `{os}/{arch}`。 |
| `data.os_version`、`data.os_release` | 可选。分别为系统版本和可读名称。Linux 从发行版信息读取，macOS 使用系统产品版本，Windows 使用系统版本和产品名称。 |
| `data.kernel_version` | 可选。Linux 和 macOS 返回内核版本，Windows 返回 NT build 号。 |

## 新旧版本兼容

| 探测结果 | 后端处理 |
| --- | --- |
| `200`、`code="0000"`、产品和版本字段有效 | 按 `data.service` 匹配产品，再比较版本的 `X.Y.Z` 与该业务能力的最低版本。 |
| 已确认请求到达目标电脑服务，`/version` 返回 `404` | 视为未提供版本探测的旧客户端，沿用既有接口。 |
| 超时、连接失败、代理错误或响应结构异常 | 记为版本未知，保留探测错误用于排查。本次不要开启依赖已确认版本的新能力。 |

接口只报告运行中的版本。某项新能力的最低版本以该能力实际发布的客户端构建为准。联调时选一台已安装含此改动的客户端确认 `200`，再选一台旧客户端验证 `404` 和业务回退。通过 `/version` 查到版本后，仍可用现有 `/health` 独立检查 Agent 就绪状态。
