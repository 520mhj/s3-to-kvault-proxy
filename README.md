# 七牛 Kodo → K‑Vault 上传代理

本补丁只改 `s3-to-kvault-proxy`，不改博客和 K‑Vault。它使用你自己的桥接凭证验证七牛 UploadToken，不调用真实七牛，也不需要真实七牛桶。Worker 只把图片转给 K‑Vault 的 `POST /api/v1/upload`，使用它返回的 `links.download`。博客仍使用自己拼出的 `https://图片域名/文件key`；Worker 查表后返回 302，访问图片时不会把 K‑Vault Token 发给浏览器。

## 先确认上传地址这个前提

博客后端的七牛 SDK **必须把上传数据发到该 Worker**。博客配置里的 `domain` 在 X File Storage 公开实现中是图片访问前缀，不是 SDK 上传地址。该实现调用 `Region.autoRegion()`；如果部署只有域名、AK、SK、桶名且没有上传地址覆盖，单独部署 Worker 不能改变 SDK 的目的地。只有实际可用的自定义上传地址或获授权、可控的出站路由能满足此条件；本项目不配置或接管任何第三方域名，也不要求关闭 TLS 校验。博客上传没到 Worker，代码改得再完整也无法消除这一类 502。

## 配置

1. 代理只需要 `KVAULT_API_ENDPOINT`（K‑Vault HTTPS 根地址）和 `KVAULT_TOKEN`（有 `upload` 权限的 Worker Secret）。上传使用 K‑Vault 对未指定存储的处理规则。
2. **不使用 R2。** 分片和图片映射使用本 Worker 的 SQLite Durable Object，部署时由仓库配置声明，无需手工建桶。首次发布带新迁移的版本，请在 Cloudflare 的生产 Deploy command 使用 `npx wrangler deploy`（也可使用 `npm run deploy`），不要用仅上传版本的 `wrangler versions upload`。不需要重新创建 Worker。
3. 博客仍选七牛：AK 填 `kvault-bridge`；桶名可填 `blog`，代理从签名策略读取，不需另设环境变量；SK 填下方在本地从图库 Token 派生的**专用密钥**。不要把图库 Token 用作博客 SK，也不要把 Token 或派生密钥提交到 Git 或发到聊天。图库 Token 轮换后须重新生成博客 SK。若多个桶共用同一图片访问域名，请保持文件 key 不重复，因为博客图片 URL 不带桶名。
4. 博客「域名」填 Worker 的图片访问前缀（以 `/` 结尾）；自定义上传地址如果可设，填同一个 Worker 根地址。部署后打开 `/_bridge/health`，`configured: true` 只证明配置已加载，不表示博客已经连到代理。

### 本地派生博客 SecretKey（PowerShell 7）

```powershell
$token = Read-Host '输入 K-Vault Token（不回显）' -MaskInput
$hmac = [System.Security.Cryptography.HMACSHA256]::new([Text.Encoding]::UTF8.GetBytes($token))
try { [Convert]::ToHexString($hmac.ComputeHash([Text.Encoding]::UTF8.GetBytes('s3-to-kvault-proxy/kodo-signing/v1'))).ToLowerInvariant() }
finally { $hmac.Dispose(); Remove-Variable token }
```

输出的 64 位十六进制字符串是博客 SecretKey。七牛请求会发送 AccessKey、上传策略和签名，不会发送 SecretKey；因此代理不能从收到的请求中恢复 SecretKey。

## 兼容范围

- 七牛直传表单：`POST /`，要求明确的非空 `key`、`token`、`file`，返回 `key/hash` JSON 和 `X-Reqid`。校验签名、有效期、桶、键、大小限制和表单中的 CRC32（若传入）。
- 七牛 V2：初始化、上传分片、完成；要求有明确的对象 key，单个文件最多 16 MiB、16 个分片，会话最长一小时。不支持 V1、跨客户端断点恢复、列举分片、主动取消、回调和省略 key。未完成的会话由 Durable Object 的定时清理回收。仅允许这里支持的栅格图片 MIME 类型或扩展名，不提供内容审查。
- Worker 成功响应前先提交图片映射，可在新请求读取；不同系统间不构成事务。若 K‑Vault 已储存但映射写入失败，Worker 会返回错误，图库可能保留该图片。重试时会发送相同的幂等键，同键相同内容且映射已存在时不会再调用图库。
- `Location` 只接受与 K‑Vault API 同源的 HTTPS `/file/…`。确认该链接对你的博客访客可读；本项目不把私有图片转成公开图片。若迁移图库域名，需要同步处理原映射。
- 默认不接受未经鉴权的旧 S3 请求。旧版实验行为仅在设置 `ENABLE_LEGACY_S3=true` 和 `LEGACY_S3_TOKEN`，并由调用方发送匹配的 Bearer 时开放；该模式不是完整 S3 服务，与博客 Kodo 模式无关。

## 测试

Node.js 22：`npm test`。安装 Wrangler 后可用 `npx wrangler deploy --dry-run` 检查打包，不会上线。支持的请求必须使用你的桥接凭证；不要在 URL、日志或 Git 中粘贴 Secret。
