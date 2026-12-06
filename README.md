# 七牛 Kodo → K‑Vault 上传代理

本补丁只改 `s3-to-kvault-proxy`，不改博客和 K‑Vault。它使用你自己的桥接凭证验证七牛 UploadToken，不调用真实七牛，也不需要真实七牛桶。Worker 只把图片转给 K‑Vault 的 `POST /api/v1/upload`，使用它返回的 `links.download`。博客仍使用自己拼出的 `https://图片域名/文件key`；Worker 查表后返回 302，访问图片时不会把 K‑Vault Token 发给浏览器。

## 先确认上传地址这个前提

博客后端的七牛 SDK **必须把上传数据发到该 Worker**。博客配置里的 `domain` 在 X File Storage 公开实现中是图片访问前缀，不是 SDK 上传地址。该实现调用 `Region.autoRegion()`；如果部署只有域名、AK、SK、桶名且没有上传地址覆盖，单独部署 Worker 不能改变 SDK 的目的地。只有实际可用的自定义上传地址或获授权、可控的出站路由能满足此条件；本项目不配置或接管任何第三方域名，也不要求关闭 TLS 校验。博客上传没到 Worker，代码改得再完整也无法消除这一类 502。

## 配置

1. 为 Worker 准备一个私有 R2 桶，独立于 K‑Vault 的存储，在 `wrangler.toml` 中绑定为 `BRIDGE_STATE`。`images/` 下是长期图片映射，不要设过期；给 `uploads/` 临时前缀设置生命周期，例如一天后删除，回收超时会话和未使用的分片。不要启用这个 R2 桶的公开访问。
2. Worker 中配置 `QINIU_ACCESS_KEY`、`QINIU_SECRET_KEY`、`QINIU_BUCKET`，与博客后台的 AK、SK、空间名一一对应。这些是你的**桥接专用值**，不要复用真实七牛密钥，不要提交 Secret。博客「域名」填 Worker 的图片访问前缀（以 `/` 结尾）。自定义上传地址如果可设，填同一个 Worker 的根地址。
3. `KVAULT_API_ENDPOINT` 填你的 K‑Vault HTTPS 根地址，`KVAULT_TOKEN` 以 Worker Secret 设置，权限至少有 `upload`。`KVAULT_STORAGE` 可选，仅用来选择 K‑Vault 已配置的内部存储；这里只允许由 Worker 管理员设置，不从上传客户端接受。
4. 部署后，通过浏览器访问 Worker 的 `/_bridge/health`（不会上传），应该看到 `service: kodo-to-kvault` 和 `configured: true`。这只证明 Worker 已加载配置，不代表博客已经连到它。再上传一张小图，确认博客能显示，且 K‑Vault 里可以找到该图。

## 兼容范围

- 七牛直传表单：`POST /`，要求明确的非空 `key`、`token`、`file`，返回 `key/hash` JSON 和 `X-Reqid`。校验签名、有效期、桶、键、大小限制和表单中的 CRC32（若传入）。
- 七牛 V2：初始化、上传分片、完成；要求有明确的对象 key，单个文件最多 16 MiB、16 个分片，会话最长一小时。不支持 V1、跨客户端断点恢复、列举分片、主动取消、回调和省略 key。未完成会话由 R2 生命周期规则回收。仅允许这里支持的栅格图片 MIME 类型或扩展名，不提供内容审查。
- Worker 成功响应前先提交图片映射，可在新请求读取；不同系统间不构成事务。若 K‑Vault 已储存但 R2 映射写入失败，Worker 会返回错误，图库可能保留该图片。重试时会发送相同的幂等键，同键相同内容且映射已存在时不会再调用图库。
- `Location` 只接受与 K‑Vault API 同源的 HTTPS `/file/…`。确认该链接对你的博客访客可读；本项目不把私有图片转成公开图片。若迁移图库域名，需要同步处理原映射。
- 默认不接受未经鉴权的旧 S3 请求。旧版实验行为仅在设置 `ENABLE_LEGACY_S3=true` 和 `LEGACY_S3_TOKEN`，并由调用方发送匹配的 Bearer 时开放；该模式不是完整 S3 服务，与博客 Kodo 模式无关。

## 测试

Node.js 22：`npm test`。安装 Wrangler 后可用 `npx wrangler deploy --dry-run` 检查打包，不会上线。支持的请求必须使用你的桥接凭证；不要在 URL、日志或 Git 中粘贴 Secret。
