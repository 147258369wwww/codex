# Codex OAuth Worker（Cloudflare Workers）

这个项目实现了一个可部署到 Cloudflare Workers 的 **Codex OAuth 代理服务**：

1. 用户通过 OAuth 2.0 授权登录 OpenAI（Codex）。
2. Worker 在 `/auth/callback` 使用授权码换取 access token。
3. Worker 将用户授权信息存储到 Cloudflare KV（会话管理）。
4. Worker 作为 API Gateway，将 `/api/codex/*` 请求转发到 OpenAI API。

## 路由说明

- `GET /health`：健康检查。
- `GET /auth/login`：发起 OAuth 登录，重定向至 OpenAI 授权页。
- `GET /auth/callback`：OAuth 回调，交换 token 并创建会话。
- `GET /session`：查看当前会话状态。
- `POST /auth/logout`：清理会话。
- `ANY /api/codex/*`：代理转发到 `OPENAI_CODEX_API_BASE_URL/*`。

## 1) 准备 KV

```bash
wrangler kv namespace create OAUTH_KV
```

把返回的 namespace id 填到 `wrangler.toml` 中的：

```toml
[[kv_namespaces]]
binding = "OAUTH_KV"
id = "你的 namespace id"
```

## 2) 配置密钥与环境变量

设置以下 secrets：

```bash
wrangler secret put OPENAI_CLIENT_ID
wrangler secret put OPENAI_CLIENT_SECRET
wrangler secret put OPENAI_REDIRECT_URI
wrangler secret put STATE_SIGNING_SECRET
```

可选变量（`wrangler.toml` 已提供默认值）：

- `OPENAI_OAUTH_AUTHORIZE_URL`
- `OPENAI_OAUTH_TOKEN_URL`
- `OPENAI_CODEX_API_BASE_URL`

> `OPENAI_REDIRECT_URI` 必须与 OpenAI OAuth 应用中配置的回调地址一致，例如：
> `https://<your-worker-domain>/auth/callback`

## 3) 本地开发

```bash
npm install
npm run dev
```

## 4) 部署

```bash
npm run deploy
```

## 示例调用

1. 浏览器访问：`https://<worker-domain>/auth/login`
2. 完成授权后，调用：

```bash
curl -i https://<worker-domain>/session
```

3. 代理请求（例如 Responses API）：

```bash
curl -X POST "https://<worker-domain>/api/codex/responses" \
  -H "Content-Type: application/json" \
  --cookie "codex_session=<your-session-cookie>" \
  -d '{
    "model": "gpt-4.1",
    "input": "Hello from Cloudflare worker proxy"
  }'
```

## 安全建议

- 生产环境建议将允许的来源（CORS）限制为你的前端域名。
- 可以增加 refresh token 自动续期逻辑，减少用户重复登录。
- 如果需要多租户/审计能力，建议在 KV 之外接入 D1 或 Durable Objects。
