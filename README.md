# mad.kalts.it — MAD方舟日常托管 官方下载镜像与反馈站

基于 **Cloudflare Workers + Cloudflare R2** 的零运维单页站点，为开源 Windows 桌面软件 [MAD方舟日常托管（MaaAutomatesDailies）](https://github.com/JohnSmith-dink/MaaAutomatesDailies) 提供：

- 官方下载落地页与 1:1 桌面客户端三态预览
- 国内直连 R2 镜像下载（`/manifest.json`、`/download`、`/dl/*`，支持 `HEAD` 与 HTTP `Range` 断点续传）
- 免登录诊断包反馈台（`/api/feedback`，5 MB + ZIP 魔数校验 + 脱敏 IP 哈希限流）
- 维护者反馈拉取接口（`/api/admin/feedback` 与 `/api/admin/feedback/<id>/diag.zip`）

## 目录结构

```text
mad-site/
├── wrangler.toml        # Worker、R2 绑定（MAD_BUCKET）与自定义域名配置
├── package.json
├── src/
│   ├── index.js         # 主路由与安全响应头
│   ├── page.js          # 落地页 SSR HTML（明日方舟主页构图 D）
│   ├── manifest.js      # 读取并短缓存 public/manifest.json（支持回退 GitHub）
│   ├── download.js      # /dl/* 路径防穿越与 Range/HEAD 流式分发
│   ├── feedback.js      # 反馈接收、限流与管理员 Bearer 鉴权接口
│   └── favicon.js       # 方案 1 矢量图标（/favicon.svg & /favicon.ico）
└── tests/
    └── worker.test.js   # 全链路本地单元测试（Mock R2）
```

## R2 存储桶目录规划

单一 R2 存储桶 `mad-kalts-it`（绑定名 `MAD_BUCKET`），公开区与私密区严格隔离：

- `public/manifest.json`：签名版本清单
- `public/dl/mad/v<version>/MaaAutomatesDailies-windows-x64.exe`（及便携 `.zip`）
- `public/dl/maa/<tag>/MAA-<tag>-win-x64.zip`
- `public/dl/maa-resource/<commit>/MaaResource-<commit>.zip`
- `private/feedback/<YYYY-MM-DD>/<UTC时间戳>-<随机8位>/meta.json` 与 `diag.zip`（**禁止被 `/dl/*` 访问**）
- `private/ratelimit/<YYYY-MM-DDTHH>/<ipHash>.json`（仅存每日加盐截断哈希，绝不存明文 IP）

## 本地开发与测试

```bash
# 运行全部单元测试（使用 Bun）
bun test

# 本地启动 Worker 开发服务器
bunx wrangler dev
```

## 部署到 Cloudflare（绑定 mad.kalts.it）

### 1. 登录 Wrangler

```bash
bunx wrangler login
```

### 2. 创建 R2 存储桶

```bash
bunx wrangler r2 bucket create mad-kalts-it
```

> 请确保 Cloudflare 账号已开通 R2，且 `wrangler.toml` 中的 `bucket_name = "mad-kalts-it"` 与创建的桶名一致。

### 3. 设置必需的 Worker Secrets

```bash
# 管理员拉取反馈与诊断包的 Bearer Token（请使用高强度随机字符串）
bunx wrangler secret put ADMIN_TOKEN

# 每日 IP 哈希限流的随机盐值
bunx wrangler secret put RATE_LIMIT_SALT
```

### 4. 绑定自定义域名 `mad.kalts.it` 并部署

前提：域名 `kalts.it` 已托管在当前 Cloudflare 账号的 DNS 下。`wrangler.toml` 已声明：

```toml
routes = [
  { pattern = "mad.kalts.it", custom_domain = true }
]
```

直接执行部署，Cloudflare 会自动签发 HTTPS 证书并创建 `mad.kalts.it` 的自定义域名绑定：

```bash
bunx wrangler deploy
```

> 在尚未向 R2 上传 `public/manifest.json` 前，访问 `https://mad.kalts.it/` 和 `/download` 会自动优雅回退到 GitHub Releases 最新版。

## 管理员查看反馈与下载诊断包

```bash
# 1. 获取最近反馈列表
curl -H "Authorization: Bearer <ADMIN_TOKEN>" https://mad.kalts.it/api/admin/feedback

# 2. 下载某条反馈的诊断包（<id> 格式如 2026-12-06/20261206T001000Z-a1b2c3d4）
curl -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -o diag.zip \
  "https://mad.kalts.it/api/admin/feedback/<id>/diag.zip"
```
