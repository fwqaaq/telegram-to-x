# Telegram → Buffer → X 转发服务设计文档

日期：2026-07-16  
更新：Buffer GraphQL API + Cloudflare R2 媒体托管 + 多路由 & AI 配文版本

## 背景

使用 [mtcute](https://github.com/mtcute/mtcute) 监视 Telegram 频道/群组的新消息，自动通过 Buffer 发布到 X（Twitter）。服务跑在本地，作为常驻 Node.js 进程；不再直接调用 X API v2。

## 架构

```text
Telegram 频道/群组 ──> mtcute (个人账号 user client)
                          │  onNewMessage 事件 + 每 3 分钟数字 ID 补漏轮询
                          ▼
                      链接清洗（stripLinks 移除 URL 与常见域名）
                          ▼
                      过滤器（消息类型 / 转发开关 / 发送者白名单 / 关键词 / mediaOnly）
                          ▼
                      媒体下载与相册聚合（下载 TG 图片/视频、1.5s groupedId 聚合）
                          ▼
                      可选 AI 图片配文（OpenAI 优先，失败降级 Gemini，替换原文）
                          ▼
                      文本转换（twitter-text 280 权重拆 Thread）
                          ▼
                      媒体上传（Cloudflare R2 public bucket，写入清理队列）
                          ▼
                      Buffer GraphQL API（createPost / metadata.twitter.thread）
                          ▼
                      X/Twitter channel（由 Buffer 发布）
                          ▼
                      状态存储（SQLite WAL：last_processed、月度额度、重试队列、R2 清理队列）
```

## 关键决策

1. **Telegram 登录**：个人用户账号（手机号 + 验证码 + 可选 2FA），session 持久化到 `data/session`，可看到已加入的任意频道/群消息。
2. **多路由与防漏轮询**：支持通过 `config.json` 的 `routes` 配置多条独立路由（按顺序命中第一条匹配路由），各自绑定不同的 Buffer API Key（`bufferApiKeyEnv`）、Channel ID、发布模式（`addToQueue` / `shareNext` / `shareNow`）和 `r2KeyPrefix`；同时保留对旧版顶层 `channels` 数组的兼容。针对数字 `chatId` 频道每 3 分钟主动拉取最近 50 条历史消息补漏，避免实时流脱同步丢消息。
3. **发帖路径**：通过 Buffer GraphQL API 创建 post，不使用 `twitter-api-v2`、X OAuth 或 X v2 media upload。
4. **媒体与 R2 自动清理**：图片和视频先上传到 Cloudflare R2 public bucket，再把稳定 HTTPS URL 作为 Buffer `assets` 传入。
   - 图片：最多取 4 张（单张 <= 5 MB），挂在首条 post/thread item。
   - 视频：一次取 1 个视频（<= 512 MB），挂在首条 post/thread item；与图片混发时优先取首个视频。
   - **自动延迟清理**：上传 R2 时写入 SQLite `r2_cleanup_queue`（默认 24 小时孤儿租期）。发帖后每 60 秒轮询 Buffer post 状态，待队列帖变成 `sent` / `error`（或超过 7 天上限）后自动删除 R2 对象，既兼容队列延迟抓取，又避免桶容量无限增长。
5. **文本清洗与长文拆 Thread**：先通过 `stripLinks` 移除消息中的 URL 与常见后缀域名；继续使用 Twitter 官方权重算法计算字符权重（CJK 字符计 2，URL 统一计 23），超过 280 权重的消息拆为线程，并通过 Buffer `metadata.twitter.thread` 发布。
6. **AI 图片配文（`imageComment`）**：路由开启 `imageComment.enabled` 且消息含图片（不含视频）时，优先调用 OpenAI Chat Completions（支持兼容代理），失败则降级 Gemini（支持原生及 `/v1` 兼容代理），生成的单条评论会替换原正文；若均失败则回退使用原清洗文本。
7. **消息类型与 `mediaOnly` 处理**：贴纸 / 语音 / 圆形视频 / 投票跳过；消息编辑 / 删除不同步。开启 `mediaOnly` 时，普通纯文字消息跳过，但去除链接后仍超过 280 权重的长文本会保留并拆成 Thread 转发。
8. **额度保护**：本地 `monthlyPostBudget` 按 UTC 自然月与最终 X/Twitter post 条数估算；线程按拆分后的条数计数，设为 `null` 表示无限制。
9. **状态持久化与重试**：SQLite 记录每个频道最后处理的消息 ID；可重试发帖失败的消息会复制媒体至 `data/retry-media`（不可写时降级 `data/retry-media-local`）并按指数退避重试（30s / 60s / 5m / 30m / 2h，最多 5 次），首次重试上传 R2 后把 public URL 写回 retry payload，避免后续重试重复上传。

## 项目结构

```text
telegram-to-x/
├── src/
│   ├── index.ts          # 入口：启动 mtcute 客户端，注册消息监听与 3 分钟补漏轮询
│   ├── config.ts         # 加载/校验 config.json（routes / legacy channels）+ .env
│   ├── text-cleaner.ts   # URL 与域名清洗
│   ├── filter.ts         # 过滤链：消息类型、转发开关、白名单、关键词、mediaOnly
│   ├── transform.ts      # 长文拆线程（280 权重计算）、相册聚合
│   ├── media.ts          # Telegram 媒体下载、大小限制与临时文件清理
│   ├── image-comment.ts  # AI 图片配文（OpenAI + Gemini 兜底）
│   ├── r2-client.ts      # Cloudflare R2 S3-compatible 签名上传/校验/删除
│   ├── buffer-client.ts  # Buffer GraphQL request/createPost/getPost/channels 封装
│   ├── poster.ts         # Buffer 发布、R2 媒体上传与清理队列、重试队列驱动
│   └── state.ts          # SQLite：last_processed、月度额度、重试队列、R2 清理队列
├── scripts/
│   ├── buffer-list-channels.ts # 查询各路由 Buffer organizations/channels
│   └── buffer-test-post.ts     # 发送短测试帖验证路由发帖权限
├── config.json           # 路由、过滤规则、imageComment 与预算配置（不进 git）
├── .env                  # TG + Buffer + R2 + AI credentials（不进 git）
├── data/                 # session 文件、SQLite、媒体临时目录、重试媒体目录
└── package.json
```

## 配置示例

```jsonc
{
  "routes": [
    {
      "id": "channel_a",
      "telegram": -1001234567890,
      "bufferApiKeyEnv": "BUFFER_API_KEY_A",
      "bufferChannelId": "YOUR_BUFFER_CHANNEL_ID_A",
      "bufferPostMode": "addToQueue",
      "r2KeyPrefix": "channel-a",
      "filters": {
        "keywords": [],
        "allowedSenders": [],
        "mediaOnly": false,
        "forwardedMessages": true
      }
    }
  ],
  "monthlyPostBudget": null
}
```

`.env` 需要配置 Telegram、Buffer API key，以及 Cloudflare R2 bucket/API token/public URL（开启 `imageComment` 时另需 OpenAI/Gemini Key）。详见 [README.md](../../../README.md) 与 [docs/buffer-r2-setup.md](../../buffer-r2-setup.md)。

## 验证方式

- 运行 `pnpm typecheck`。
- 运行 `pnpm buffer:channels`，确认能列出各路由对应 Buffer 的 X/Twitter channel。
- 可选运行 `pnpm buffer:test-post -- --route <id>`（建议先使用 `addToQueue`）确认发帖权限。
- 首次运行 `pnpm start`，终端交互式登录 Telegram（手机号 + 验证码 + 可选 2FA），之后可经 `pnpm build` 编译并常驻运行。
- 确认队列效果无误后，再按需切换为 `shareNext` 或 `shareNow`。
