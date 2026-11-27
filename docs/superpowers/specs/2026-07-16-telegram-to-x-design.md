# Telegram → Buffer → X 转发服务设计文档

日期：2026-07-16  
更新：Buffer GraphQL API + Cloudflare R2 媒体托管版本

## 背景

使用 [mtcute](https://github.com/mtcute/mtcute) 监视 Telegram 频道/群组的新消息，自动通过 Buffer 发布到 X（Twitter）。服务跑在本地，作为常驻 Node.js 进程；不再直接调用 X API v2。

## 架构

```
Telegram 频道 ──> mtcute (个人账号 user client)
                      │  onNewMessage 事件
                      ▼
                  过滤器（关键词 / 发送者白名单 / mediaOnly / 消息类型）
                      ▼
                  转换器（长文拆线程、相册聚合）
                      ▼
                  媒体处理（下载 TG 图片/视频 → 上传 Cloudflare R2 public bucket）
                      ▼
                  Buffer GraphQL API（createPost / metadata.twitter.thread）
                      ▼
                  X/Twitter channel（由 Buffer 发布）
                      ▼
                  状态存储（SQLite：已处理消息 ID、月度额度计数、失败队列）
```

## 关键决策

1. **Telegram 登录**：个人用户账号（手机号 + 验证码），session 持久化到 `data/`，可看到已加入的任意频道/群消息。
2. **发帖路径**：通过 Buffer API 创建 post，不使用 `twitter-api-v2`、X OAuth 或 X v2 media upload。
3. **Buffer channel**：`.env` 中配置 `BUFFER_CHANNEL_ID`，应指向 Buffer 内已连接的 X/Twitter channel。
4. **媒体**：图片和视频都转发，但先上传到 Cloudflare R2 public bucket，再把稳定 HTTPS URL 作为 Buffer `assets` 传入。
   - 图片：最多取 4 张，挂在首条 post/thread item。
   - 视频：一次取 1 个视频，挂在首条 post/thread item。
   - R2 对象保留不删除，因为 Buffer 队列/定时发布可能稍后才抓取媒体。
5. **长文处理**：继续使用 Twitter 官方权重算法计算字符权重（CJK 字符计 2，URL 统一计 23），超过 280 权重的消息拆为线程，并通过 Buffer `metadata.twitter.thread` 发布。
6. **消息类型处理**：贴纸 / 语音 / 圆形视频 / 投票跳过；消息编辑 / 删除不同步。
7. **mediaOnly 配置项**：开启后，纯文字消息（无媒体）不转发，只转发带媒体的消息。
8. **额度保护**：本地 `monthlyPostBudget` 仍按最终 X/Twitter post 数估算；线程按拆分后的条数计数。
9. **状态持久化与重试**：SQLite 记录每个频道最后处理的消息 ID；发帖失败的消息落盘重试。retry 时会保留本地媒体副本，首次重试上传 R2 后把 public URL 写回 retry payload，避免后续重试重复上传。

## 项目结构

```
telegram-to-x/
├── src/
│   ├── index.ts          # 入口：启动 mtcute 客户端，注册消息监听
│   ├── config.ts         # 加载/校验 config.json + .env
│   ├── filter.ts         # 过滤链：白名单、关键词、mediaOnly、消息类型
│   ├── transform.ts      # 长文拆线程（280 权重计算）、相册聚合
│   ├── media.ts          # Telegram 媒体下载、大小限制与临时文件清理
│   ├── r2-client.ts      # Cloudflare R2 S3-compatible PUT 签名上传
│   ├── buffer-client.ts  # Buffer GraphQL request/createPost/channels 封装
│   ├── poster.ts         # Buffer 发布、R2 媒体上传、重试队列驱动
│   └── state.ts          # SQLite：已处理消息 ID、月度额度计数、失败队列
├── scripts/
│   └── buffer-list-channels.ts # 查询 Buffer organizations/channels
├── config.json           # Telegram 频道列表、过滤规则、mediaOnly 等
├── .env                  # TG + Buffer + R2 credentials（不进 git）
├── data/                 # session 文件、SQLite、媒体临时目录
└── package.json
```

## 配置示例

```jsonc
{
  "channels": ["@some_channel", -1001234567890],
  "filters": {
    "keywords": [],
    "allowedSenders": [],
    "mediaOnly": false,
    "forwardedMessages": true
  },
  "monthlyPostBudget": 500
}
```

`.env` 需要配置 Telegram、Buffer API key/channel id，以及 Cloudflare R2 bucket/API token/public URL。详见 `docs/buffer-r2-setup.md`。

## 验证方式

- 运行 `pnpm typecheck`。
- 运行 `pnpm buffer:channels`，确认能列出 Buffer 的 X/Twitter channel。
- 首次运行 `pnpm start`，终端交互式登录 Telegram（手机号 + 验证码），之后常驻运行。
- 建议先用 `BUFFER_POST_MODE=addToQueue`，手动在测试频道发一条文字消息、一条带图消息、一条超长消息，确认 Buffer 队列里出现对应 post/thread，媒体 URL 指向 R2 public bucket。
- 确认无误后如需立即发布，再切换 `BUFFER_POST_MODE=shareNow`。
