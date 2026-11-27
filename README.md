<div align="center">

# 📡 Telegram to X

**基于 `mtcute` + Buffer GraphQL API + Cloudflare R2 的 Telegram 频道自动同步与 AI 配文服务**

<p>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D20-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js" />
  <img src="https://img.shields.io/badge/TypeScript-7.x-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/pnpm-workspace-F69220?style=flat-square&logo=pnpm&logoColor=white" alt="pnpm" />
  <img src="https://img.shields.io/badge/Telegram-mtcute-26A5E4?style=flat-square&logo=telegram&logoColor=white" alt="Telegram mtcute" />
  <img src="https://img.shields.io/badge/Publish-Buffer%20GraphQL-168EEA?style=flat-square&logo=buffer&logoColor=white" alt="Buffer GraphQL" />
  <img src="https://img.shields.io/badge/Storage-Cloudflare%20R2-F38020?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare R2" />
  <img src="https://img.shields.io/badge/State-SQLite%20WAL-003B57?style=flat-square&logo=sqlite&logoColor=white" alt="SQLite" />
</p>

<p>
  <a href="#features">✨ 核心特性</a> ·
  <a href="#architecture">🧭 架构流程</a> ·
  <a href="#credentials">🔑 凭证准备</a> ·
  <a href="#quickstart">🚀 快速搭建</a> ·
  <a href="#configuration">⚙️ 配置详解</a> ·
  <a href="#deployment">🖥️ 后台部署</a> ·
  <a href="#troubleshooting">🛟 踩坑与排错</a>
</p>

</div>

---

**Telegram to X** 是一个轻量、常驻运行的 Node.js 自动化转发服务。它使用个人 Telegram 账号（通过 MTProto 客户端 [`mtcute`](https://github.com/mtcute/mtcute)）实时监听指定频道或群组的新消息，经过链接清洗、规则过滤、相册聚合、长文拆 Thread 与可选的 AI 图片配文后，将媒体托管到 **Cloudflare R2**，再经由 **Buffer GraphQL API** 自动发布到对应的 X（Twitter）账号。

> 💡 **为什么选择 Buffer + Cloudflare R2？**
> 无需申请昂贵或限制严格的 X 官方付费 API（v2 Media Upload / OAuth），同时支持**多条路由各自绑定不同 Buffer 账号**，发帖完成后自动清理 R2 临时文件以节省存储费用。

---

<a id="features"></a>

## ✨ 核心特性

- **👤 个人账号全量监听 + 断线补漏**：使用 Telegram 个人账号登录并持久化 `data/session`，可监听已加入的任意公开/私密频道与群组；同时每 **3 分钟** 主动拉取数字 ID 频道的最近 50 条历史消息，防止实时流脱同步漏消息。
- **🔀 多路由多账号分发**：通过 `config.json` 中的 `routes` 数组，让不同的 Telegram 频道绑定独立的 Buffer API Key（`bufferApiKeyEnv`）、X 频道、R2 存储前缀、过滤规则和 AI Prompt。
- **🖼️ 相册聚合与自动媒体中转**：1.5 秒窗口聚合同组 `groupedId` 相册消息；支持最多 **4 张图片**或 **1 个视频**，上传 Cloudflare R2 公网桶后由 Buffer 拉取发布，并在发布完成/失效后自动删除 R2 对象。
- **✂️ 链接剥离与官方权重拆 Thread**：过滤前自动清洗 URL 与域名；使用 `twitter-text` 官方权重算法（CJK 字符计 2、URL 计 23），超过 280 权重的长文本自动在段落/句末/词边界拆分为带 `1/n` 后缀的 Thread。
- **🤖 可选 AI 看图配文**：开启 `imageComment` 后，可对纯图片消息调用多模态大模型生成有梗短评并替换原消息文案（**OpenAI 优先，失败自动降级 Gemini**，均支持自定义兼容代理地址）。
- **🛡️ SQLite 持久化与容错重试**：使用 `better-sqlite3`（WAL 模式）记录各频道处理水位线、UTC 月度发帖预算、5 级指数退避失败重试队列与 R2 异步清理队列。

---

<a id="architecture"></a>

## 🧭 架构与处理流程

```mermaid
flowchart TD
    A["Telegram 频道 / 群组"] -->|"mtcute onNewMessage 实时监听\n+ 每 3 分钟数字 ID 历史补漏"| B["路由匹配 findRuntime\n(按顺序取首个命中路由)"]
    B --> C["链接清洗 stripLinks\n(移除 URL 与常见域名)"]
    C --> D{"过滤器 shouldForward\n贴纸/语音/圆视频/投票/转发/白名单/关键词/mediaOnly"}
    D -- 跳过 --> Z["更新 last_processed 并结束"]
    D -- 通过 --> E["媒体下载 (图 <= 5MB / 视频 <= 512MB)\n+ 1.5s 相册聚合 aggregateAlbums"]
    E --> F{"开启 imageComment\n且不含视频?"}
    F -- 是 --> G["OpenAI 识图配文\n(失败降级 Gemini，均失败回退原文)"]
    F -- 否 --> H["保留清洗后正文"]
    G --> I["280 权重检测与 Thread 拆分"]
    H --> I
    I --> J{"检查月度发帖预算\nmonthlyPostBudget"}
    J -- 超限 --> Z
    J -- 充足 --> K["上传媒体至 Cloudflare R2\n写入 r2_cleanup_queue"]
    K --> L["Buffer GraphQL createPost\n(addToQueue / shareNext / shareNow)"]
    L -- 成功 --> M["清理本地临时媒体\nBuffer sent/error 后自动删除 R2"]
    L -- 可重试失败 --> N["备份媒体至 data/retry-media\n写入 SQLite 指数退避重试"]
```

---

<a id="credentials"></a>

## 🔑 第一步：准备第三方凭证

在启动项目之前，请先准备好以下外部服务凭证（除 AI 图片配文外，其余三项均为必填）：

<details open>
<summary><b>1. Telegram API 凭证（必填）</b></summary>

1. 访问 [https://my.telegram.org](https://my.telegram.org) 并使用你的 Telegram 手机号登录。
2. 进入 **API development tools**，创建一个应用（App title / Short name 可随意填写）。
3. 记录生成的 **`App api_id`**（纯数字，填入 `TG_API_ID`）和 **`App api_hash`**（填入 `TG_API_HASH`）。
4. **确认要监听的频道/群组 ID**：
   - 强烈推荐使用 **`-100` 开头的数字 `chatId`**（例如 `-1001234567890`），只有数字 ID 才能触发 3 分钟一次的断线防漏轮询。
   - 获取方式：在 Telegram Web 打开频道观察地址栏（如 `#-1234567890` 补上 `-100` 前缀），或将消息转发给 `@JsonDumpBot` / `@username_to_id_bot` 查看 `forward_from_chat.id`。
   - 你的个人账号必须**已加入**目标频道/群组。

</details>

<details open>
<summary><b>2. Buffer API Key 与 X 频道（必填）</b></summary>

1. 登录 [Buffer](https://publish.buffer.com/)，确保需要发布的 X（Twitter）账号已连接且状态正常（非断开或锁定状态）。
2. 前往 [Buffer API 设置页](https://publish.buffer.com/account/api) 创建或复制你的 API Key。
3. 若需要把不同 Telegram 频道发到**不同的 Buffer 账号**，分别生成对应的 API Key，在 `.env` 中使用不同变量名保存（如 `BUFFER_API_KEY_A`、`BUFFER_API_KEY_B`）。
4. 具体的 `bufferChannelId` 无需手动去网页里找，配置好 `.env` 后可直接运行 `pnpm buffer:channels` 一键列出。

</details>

<details open>
<summary><b>3. Cloudflare R2 公网存储桶（必填）</b></summary>

1. 登录 Cloudflare 控制台，进入 **R2 Object Storage**，创建一个新的 Bucket（例如 `telegram-to-x-media`）。
2. 在 R2 概览页进入 **Manage R2 API Tokens** → 点击 **Create API Token**：
   - 权限选择 **Object Read & Write**（必须同时具备读写与删除权限）。
   - 建议将 **Specify bucket(s)** 限定为你刚创建的 Bucket。
   - 创建后保存 **Access Key ID**（`R2_ACCESS_KEY_ID`）与 **Secret Access Key**（`R2_SECRET_ACCESS_KEY`），并在 R2 页面记录你的 **Account ID**（`R2_ACCOUNT_ID`）。
3. 为该 Bucket 开启公网只读访问（Buffer 需通过 `https://` 公网链接抓取媒体）：
   - **生产推荐**：在 Bucket 的 **Settings → Public Access → Custom Domains** 绑定自定义域名（如 `https://assets.example.com`）。
   - **测试/开发**：开启 **R2.dev Subdomain**（如 `https://pub-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx.r2.dev`）。
   - 将上述地址填入 `R2_PUBLIC_BASE_URL`（必须以 `https://` 开头，末尾不要加 `/`）。
4. **特殊辖区（可选）**：若 Bucket 位于 EU 或 FedRAMP 辖区，需显式填写 `R2_ENDPOINT`（例如 `https://<R2_ACCOUNT_ID>.eu.r2.cloudflarestorage.com`）。

</details>

<details>
<summary><b>4. AI 图片配文凭证（仅开启 <code>imageComment</code> 时需要）</b></summary>

当你为某条路由开启了 `"imageComment": { "enabled": true }` 时，需要至少配置 **OpenAI** 或 **Gemini** 之一：

- **主通道（OpenAI 或兼容接口）**：
  - `OPENAI_API_KEY`：API 密钥
  - `OPENAI_MODEL`：可选，默认 `gpt-4o-mini`
  - `OPENAI_BASE_URL`：可选，默认 `https://api.openai.com/v1`（支持本地或第三方 OpenAI 兼容代理）
- **兜底通道（Gemini 原生或兼容接口）**：
  - 当未设置 `OPENAI_API_KEY` 或 OpenAI 调用失败时自动触发
  - `GEMINI_API_KEY`：API 密钥
  - `GEMINI_MODEL`：可选，默认 `gemini-3.1-pro`（若官方/代理不支持该模型名，请手动覆盖为可用视觉模型如 `gemini-2.5-flash` 等）
  - `GOOGLE_GEMINI_BASE_URL`：可选，默认 `https://generativelanguage.googleapis.com`。若填写的代理地址以 `/v1` 或 `/v1/chat/completions` 结尾，程序会自动切换为 OpenAI Chat Completions 格式请求。

</details>

---

<a id="quickstart"></a>

## 🚀 第二步：安装、配置与验证

### 1. 环境要求

- **Node.js**：推荐 `v20+`（当前环境实测 `v24.16.0`）
- **包管理器**：`pnpm`（核心依赖 `better-sqlite3` 为原生 C++ 插件，Linux/macOS 需确保系统已安装 `python3`、`make`、`g++` 等构建工具）

### 2. 安装依赖与初始化配置

```bash
# 1. 克隆仓库并进入目录
git clone <your-repo-url>
cd telegram-to-x

# 2. 安装依赖（如遇 pnpm 拦截原生构建脚本，运行 pnpm approve-builds 放行 better-sqlite3）
pnpm install

# 3. 复制环境变量模板与路由配置模板
cp .env.example .env
cp config.example.json config.json
```

> 📌 **提示**：[`.gitignore`](.gitignore) 已忽略 `.env`、`config.json`、`data/`、`dist/` 和 `pnpm-lock.yaml`，不必担心敏感凭证被误提交。

### 3. 编辑 `.env` 与 `config.json`

先在 `.env` 填入上一步准备的 Telegram、Buffer、R2（及可选的 AI）密钥；然后在 `config.json` 填写路由骨架（详细字段见下方[配置详解](#configuration)）。

### 4. 类型检查与 Buffer 频道探测

```bash
# 1. 运行 TypeScript 静态类型检查
pnpm typecheck

# 2. 列出每个路由所对应 Buffer API Key 下的全部组织与频道 ID
pnpm buffer:channels
# 如果需要手动指定 Buffer 组织 ID：
# BUFFER_ORGANIZATION_ID=<org_id> pnpm buffer:channels
```

从输出中找到 `twitter` / `x` 类型的频道 ID（同时确认 `disconnected=false` 且 `locked=false`），将其填入 `config.json` 对应路由的 `bufferChannelId`。

### 5. 发送测试帖验证权限（推荐）

建议先将 `config.json` 中目标路由的 `"bufferPostMode"` 设为 `"addToQueue"`，然后执行：

```bash
# 测试单个路由（注意 pnpm 传参需加 --）
pnpm buffer:test-post -- --route channel_a

# 或一次性测试全部路由
pnpm buffer:test-post -- --all
```

登录 Buffer 队列后台确认测试帖已成功进入队列，然后手动删除测试帖即可。确认无误后，再按需将 `bufferPostMode` 改为 `"shareNow"` 或 `"shareNext"`。

### 6. 首次前台启动并登录 Telegram

```bash
pnpm start
```

首次运行没有 `data/session` 文件，终端会交互式提示你输入：
1. `Enter your phone number:`（带国际区号，如 `+8613800138000`）
2. `Enter the code you received:`（Telegram 客户端收到的登录验证码）
3. `Enter your 2FA password:`（若开启了两步验证）

看到类似如下日志即代表服务已启动并就绪：

```text
[poster] Buffer channel access verified: routeId=channel_a ...
[poster] R2 bucket access verified
[index] Telegram client started, listening for messages on 2 route(s)...
```

---

<a id="configuration"></a>

## ⚙️ 配置详解

### 环境变量表（`.env`）

| 变量名 | 必填 | 默认值 | 说明 |
| :--- | :---: | :--- | :--- |
| `TG_API_ID` | ✅ | - | Telegram 应用数字 ID |
| `TG_API_HASH` | ✅ | - | Telegram 应用 Hash |
| `BUFFER_API_KEY_A` / `...` | ✅* | - | 多路由模式下，由 `config.json` 的 `bufferApiKeyEnv` 指定变量名 |
| `BUFFER_API_KEY` | 兼容 | - | 仅在旧版 `channels` 模式下必填 |
| `BUFFER_CHANNEL_ID` | 兼容 | - | 仅在旧版 `channels` 模式下必填 |
| `BUFFER_POST_MODE` | 兼容 | `addToQueue` | 仅旧版模式使用，可选 `addToQueue` / `shareNext` / `shareNow` |
| `R2_ACCOUNT_ID` | ✅ | - | Cloudflare 账户 ID |
| `R2_BUCKET_NAME` | ✅ | - | R2 Bucket 名称 |
| `R2_ACCESS_KEY_ID` | ✅ | - | R2 S3 API Access Key ID |
| `R2_SECRET_ACCESS_KEY` | ✅ | - | R2 S3 API Secret Access Key |
| `R2_PUBLIC_BASE_URL` | ✅ | - | 公网访问根 URL（**必须为 `https://`**，无末尾斜杠） |
| `R2_ENDPOINT` | ❌ | `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com` | 仅 EU/FedRAMP 辖区自定义 S3 Endpoint（必须 `https://`） |
| `R2_KEY_PREFIX` | ❌ | `telegram-to-x` | 默认 R2 对象键前缀（可被路由级 `r2KeyPrefix` 覆盖） |
| `OPENAI_API_KEY` | 可选* | - | 开启 `imageComment` 时至少需配置 OpenAI 或 Gemini 之一 |
| `OPENAI_MODEL` | ❌ | `gpt-4o-mini` | OpenAI 视觉模型名称 |
| `OPENAI_BASE_URL` | ❌ | `https://api.openai.com/v1` | OpenAI 或兼容代理地址 |
| `GEMINI_API_KEY` | 可选* | - | Gemini 兜底 API Key |
| `GEMINI_MODEL` | ❌ | `gemini-3.1-pro` | Gemini 视觉模型名称 |
| `GOOGLE_GEMINI_BASE_URL` | ❌ | `https://generativelanguage.googleapis.com` | Gemini 原生地址或 `/v1` 兼容代理地址 |

### 路由与规则表（`config.json`）

#### 顶层字段

| 字段 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `routes` | `RouteConfig[]` | - | **推荐**：多路由配置数组；配置非空 `routes` 后将忽略顶层 `channels` |
| `channels` | `(string \| number)[]` | - | **旧版兼容**：仅在未配置 `routes` 时生效，配合 `.env` 的 `BUFFER_API_KEY` 使用 |
| `filters` | `FilterConfig` | 见下表 | 全局默认过滤规则，未单独定义 `filters` 的路由会继承该配置 |
| `imageComment` | `ImageCommentConfig` | 见下表 | 全局默认 AI 图片配文配置，未单独定义时继承 |
| `monthlyPostBudget` | `number \| null` | `500` | UTC 自然月推文额度上限（Thread 按拆分条数计）；设为 `null` 表示不限制 |

#### 单条路由 `routes[i]` 字段

| 字段 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `id` | `string` | ✅ | - | 路由唯一标识（用于日志、重试归属与 `buffer:test-post -- --route <id>`） |
| `telegram` | `string \| number \| array` | ✅ | - | 监听源，支持 `-100...` 数字 ID、`"@username"` 或它们的数组 |
| `bufferApiKeyEnv` | `string` | ✅ | - | 指向 `.env` 中存放该路由 Buffer API Key 的**环境变量名** |
| `bufferChannelId` | `string` | ✅ | - | Buffer 中目标 X/Twitter 频道 ID |
| `bufferPostMode` | `string` | ❌ | `"addToQueue"` | 发帖模式：`addToQueue`（入队列）/ `shareNext`（下一条优先）/ `shareNow`（立即发） |
| `r2KeyPrefix` | `string` | ❌ | `env.R2_KEY_PREFIX` | 该路由媒体上传到 R2 时使用的子目录前缀 |
| `filters` | `FilterConfig` | ❌ | 继承顶层 | 路由独立过滤规则（`keywords`、`allowedSenders`、`mediaOnly`、`forwardedMessages`） |
| `imageComment` | `ImageCommentConfig` | ❌ | 继承顶层 | 路由独立 AI 图片配文开关 `enabled` 与提示词 `prompt` |

<details>
<summary><b>📄 展开查看：新版多路由 <code>config.json</code> 示例</b></summary>

```json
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
    },
    {
      "id": "channel_b",
      "telegram": "@example_channel",
      "bufferApiKeyEnv": "BUFFER_API_KEY_B",
      "bufferChannelId": "YOUR_BUFFER_CHANNEL_ID_B",
      "bufferPostMode": "addToQueue",
      "r2KeyPrefix": "channel-b",
      "filters": {
        "keywords": [],
        "allowedSenders": [],
        "mediaOnly": true,
        "forwardedMessages": true
      },
      "imageComment": {
        "enabled": true,
        "prompt": "You are a witty social-media commenter. Look at this image and write one short, punchy comment about it (max 50 words)."
      }
    }
  ],
  "filters": {
    "keywords": [],
    "allowedSenders": [],
    "mediaOnly": false,
    "forwardedMessages": true
  },
  "imageComment": {
    "enabled": false,
    "prompt": "Write one short, punchy comment about this image."
  },
  "monthlyPostBudget": null
}
```

</details>

<details>
<summary><b>📄 展开查看：旧版单路由兼容 <code>config.json</code> 示例</b></summary>

若只需要将频道全部发往同一个 Buffer 账号，可省略 `routes`，并在 `.env` 配置 `BUFFER_API_KEY`、`BUFFER_CHANNEL_ID`、`BUFFER_POST_MODE`：

```json
{
  "channels": [
    -1001234567890,
    "@example_channel"
  ],
  "filters": {
    "keywords": [],
    "allowedSenders": [],
    "mediaOnly": true,
    "forwardedMessages": true
  },
  "monthlyPostBudget": 500
}
```

</details>

---

<a id="deployment"></a>

## 🖥️ 第三步：生产环境后台部署（systemd）

> [!IMPORTANT]
> **切勿跳过前台登录步骤**：在配置 `systemd` 后台运行之前，务必先在终端前台执行过 `pnpm start` 并完成 Telegram 手机号/验证码登录，确保 `data/session` 已生成。

### 1. 编译 TypeScript 产物

```bash
pnpm build
```

编译后的入口文件位于 `dist/index.js`，可先用 `node dist/index.js` 验证运行无误后按 `Ctrl+C` 退出。

### 2. 创建 systemd 服务单元

新建 `/etc/systemd/system/telegram-to-x.service`（注意替换 `User`、路径和 `node` 二进制路径，可通过 `which node` 查看）：

```ini
[Unit]
Description=Telegram to X (Buffer + R2) Forwarder
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/home/ubuntu/telegram-to-x
ExecStart=/usr/bin/node /home/ubuntu/telegram-to-x/dist/index.js
Restart=always
RestartSec=10
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

### 3. 启动与日志运维

```bash
# 重载配置并设置开机自启 + 立即启动
sudo systemctl daemon-reload
sudo systemctl enable --now telegram-to-x

# 查看运行状态
sudo systemctl status telegram-to-x

# 实时查看日志输出
sudo journalctl -u telegram-to-x -f
```

---

<a id="troubleshooting"></a>

## 🛟 运行机制与常见踩坑

| 问题现象 / 机制 | 实际代码行为与排查建议 |
| :--- | :--- |
| **同一 TG 频道想发给多个 X 账号？** | `findRuntime()` 按 `routes` 顺序返回**第一条**匹配的路由，暂不支持单源一对多扇出；如需一对多需自行拆分实例或改造分发逻辑。 |
| **用 `@username` 配置频道偶尔漏消息？** | 每 3 分钟一次的补漏轮询 `reconcileRuntime()` **仅对数字 `chatId`（如 `-100...`）生效**，`@username` 来源会被跳过。建议始终填写数字 `chatId`。 |
| **原消息里的网址链接怎么没了？** | `stripLinks()` 会在关键词过滤和发帖前自动移除 `http(s)://`、`www.` 及常见后缀的裸域名。若某条无图消息去掉链接后为空，会被直接跳过。 |
| **开启 `mediaOnly: true` 却还是转发了纯文字？** | 当消息没有可下载媒体，但去除链接后的正文超过 **280 权重**（可拆为 Thread）时，代码会刻意放行并作为长文线程转发。 |
| **开启 `imageComment` 后原文字没了？** | 符合预期。对**含图片且无视频**的消息，AI 生成的评论会**直接替换**原消息正文；含视频的消息自动跳过 AI 配文。 |
| **AI 接口报错或返回了冗余解释文本？** | 代码会自动追加严格单字段 JSON 输出约束（`{"comment": "..."}`）。若默认模型 `gemini-3.1-pro` 或 `gpt-4o-mini` 在你的代理上不可用，请在 `.env` 显式修改 `OPENAI_MODEL` / `GEMINI_MODEL`。 |
| **我只转文字，为什么还报错缺少 R2 配置？** | 启动时 `loadEnvConfig()` 会强校验全部 R2 必填环境变量（且 `R2_PUBLIC_BASE_URL` 必须为 `https://`），请完整配置 R2 Bucket。 |
| **哪些消息类型会被自动忽略？** | 贴纸（Sticker）、语音（Voice）、圆形视频（Round Video）、投票（Poll）直接跳过；消息编辑与删除事件不会同步。 |
| **单条消息最多能发多少图片/视频？** | 照片最多 **4 张**（单张 <= **5 MB**），视频最多 **1 个**（<= **512 MB**）；若同一条/相册混发视频和图片，按 X 限制**仅取第一个视频**。 |
| **发帖失败和 R2 文件如何清理？** | 可重试错误会把本地媒体拷贝至 `data/retry-media`（不可写时降级 `data/retry-media-local`），按 `30s → 1m → 5m → 30m → 2h` 退避重试最多 5 次；已上传的 R2 对象每 60 秒检查一次 Buffer 状态，在状态变为 `sent`/`error` 或超 7 天后自动删除。 |

---

## 📁 项目结构与相关文档

```text
telegram-to-x/
├── src/
│   ├── index.ts              # 入口：mtcute 登录、消息监听、3 分钟补漏轮询、批处理流水线
│   ├── config.ts             # 加载并校验 .env 与 config.json（支持 routes 与旧版 channels）
│   ├── text-cleaner.ts       # URL / 域名清洗（过滤与发帖前执行）
│   ├── filter.ts             # 过滤链：媒体类型、转发开关、发送者白名单、关键词、mediaOnly
│   ├── transform.ts          # groupedId 相册聚合、Twitter 280 权重计算与 Thread 拆分
│   ├── media.ts              # Telegram 图片/视频下载、体积校验与临时文件清理
│   ├── image-comment.ts      # AI 看图配文（OpenAI Chat Completions + Gemini 原生/代理兜底）
│   ├── r2-client.ts          # Cloudflare R2 AWSv4 签名上传、校验与删除
│   ├── buffer-client.ts      # Buffer GraphQL API 客户端（createPost / getPost / channels）
│   ├── poster.ts             # 发帖编排、月度预算、R2 上传/清理队列与退避重试驱动
│   └── state.ts              # SQLite 状态库（last_processed / monthly_budget / retry / r2_cleanup）
├── scripts/
│   ├── buffer-list-channels.ts  # 探测各路由 Buffer API Key 可访问的组织与频道 ID
│   └── buffer-test-post.ts      # 向指定或全部路由发送测试帖校验发帖权限
├── docs/
│   ├── buffer-r2-setup.md       # 英文版 Buffer + Cloudflare R2 快速搭建说明
│   └── superpowers/specs/       # 架构设计文档
├── data/                     # 运行时自动生成：session、state.sqlite、media-tmp、retry-media
├── .env.example              # 环境变量模板
├── config.example.json       # 多路由配置模板
└── package.json
```

- 📘 英文参考文档：[docs/buffer-r2-setup.md](docs/buffer-r2-setup.md)
- 🏗️ 架构设计文档：[docs/superpowers/specs/2026-07-16-telegram-to-x-design.md](docs/superpowers/specs/2026-07-16-telegram-to-x-design.md)
