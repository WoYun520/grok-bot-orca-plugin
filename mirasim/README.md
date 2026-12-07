# Grok Bot for Mirasim

> 把你云端所有的 **Grok Bot** 直接做成 [Mirasim](https://mirasim.ai) 原生「空间应用（`kind: "app"`）」+ 全局 MCP Server —— 零中转、支持右侧栏常驻与一键双栏宽屏、跨端同步、任意会话 `@应用[Grok Bot]` 调用，以及一键派发给 Mirasim 智能体会话执行。
>
> Bring your cloud **Grok Bots** natively into **Mirasim** as a Space App (`kind: "app"`) paired with the shared `grok-bot` MCP Server: sidebar panel + expandable two-column workbench, full cloud transcript history, adaptive polling, multi-bot comparison, `@应用` conversation tools, and one-click dispatch to Mirasim agent sessions.

---

## 核心功能 / Features

1. **Mirasim 原生侧栏 + 一键双栏宽屏**
   - 常驻 Mirasim **右侧栏 › 应用 › Grok Bot**，支持 `⌘K` 命令面板快速唤起与未读数角标（`space.ui.setBadge`）。
   - 点击右上角展开按钮（`space.ui.expand()`）一键切换为双栏宽屏工作台；适配客户端明暗主题变量，手机 App / 网页版空间同样可用。
2. **云端直连完整历史 & 智能自适应轮询**
   - `functions.js` 零依赖直连云端 Grok Bot RPC（`api2.cursor.sh`），同步手机端、网页端、Orca 与 Mirasim 全端聊天历史，支持顶部「加载更早记录」向前翻页。
   - 针对空间应用无长连接沙箱特性，采用两档自适应轮询（Bot 思考或刚发送后 3.5 秒 / 空闲 15 秒），页面隐藏（`space.ui.onVisible(false)`）时自动停表。
3. **单聊工具与 Mirasim 双向联动**
   - 顶栏一键查看 Bot 的 **云端沙盒文件** 与 **云端技能**。
   - 输入区支持 **带事项资料**（从空间事项挑选上下文附带提问，不弄脏输入框）与 **每 Bot 独立快捷指令胶囊**。
   - 每条云端回复下方提供一键操作：**复制**、**存为 MD**（写入 `app-data/grok-bot/`）、**转成事项**（`space.items.create`）与 **派发给 Mirasim**（`space.agents.run` + 一键跳转新会话）。
4. **多 Bot 并行对比（`多发`）**
   - 勾选最多 6 个云端 Bot 并行发送同一问题，同屏卡片对比回复。
5. **双通道给 Agent 调用：`@应用` 工具（8 个）+ 全局 MCP Server（6 个）**
   - **空间应用 `@应用[Grok Bot]`（8 个工具）**：`status`、`listBots`、`getHistory`、`sendMessage`、`askBot`、`broadcast`、`listFiles`、`listSkills`。
   - **全局 `grok-bot` MCP Server（6 个工具，复用 [`../src/mcp-server.mjs`](../src/mcp-server.mjs)）**：`list_grok_bots`、`ask_grok_bot`、`draft_grok_bot`、`get_grok_bot_history`、`list_grok_bot_files`、`list_grok_bot_skills`（支持 SDK 直连 + 本机 Grok Bot Anywhere 发附件/草稿兜底）。

---

## 快速安装 / Quick Start

需要 **Mirasim 桌面端（已启动）** 与 **Node.js `>= 20`**。

### 一句话极速安装（推荐）

自动拉取仓库到 `~/.mirasim/extensions/grok-bot`、安装空间应用、注册全局 `grok-bot` MCP，并打开浏览器完成一次授权写入密钥：

```bash
curl -fsSL https://raw.githubusercontent.com/WoYun520/grok-bot-orca-plugin/main/mirasim/install.sh | bash -s -- --login
```

如果这台电脑已经登录过 Orca 版插件，直接复用已有凭证即可（免重新登录）：

```bash
curl -fsSL https://raw.githubusercontent.com/WoYun520/grok-bot-orca-plugin/main/mirasim/install.sh | bash -s -- --login --import-existing
```

### 手动分步安装（或本地二次开发）

```bash
git clone https://github.com/WoYun520/grok-bot-orca-plugin.git
cd grok-bot-orca-plugin

# 1. 安装空间应用草稿、校验打包并注册全局 grok-bot MCP Server
./mirasim/install.sh

# 2. 浏览器授权写入密钥（已登录过 Orca 版可加 --import-existing）
node mirasim/login.mjs
```

> 可选参数（通过 `bash -s -- <参数>` 或 `./mirasim/install.sh <参数>` 传入）：
> - `--id <id>`：自定义空间应用 ID（默认 `grok-bot`）
> - `--workspace <目录>`：指定已有 Mirasim 工作区（默认由 Mirasim 分配到空间应用工作区）
> - `--internal-net`：使用 `internal:api2.cursor.sh`（给开启了 Clash / Mihomo Fake-IP 代理的用户，见下方排障）
> - `--skip-mcp`：仅安装空间应用，不注册全局 MCP Server
> - `--login` / `--import-existing`：装完后立即执行授权或导入已有凭证

### 最后一步：打开预览并自行上架

1. 在 Mirasim **右侧栏 › 应用 › Grok Bot（草稿）** 打开，即可看到你的全部云端 Bot 和历史记录。
2. 确认界面、连通性与权限清单无误后，在应用管理中自行点击 **「提交上架」**（空间管理员批准一次即可在空间与手机端使用，不经平台公网审核）。

---

## 权限清单 / Permissions Audit

所有权限均在 [`manifest.entry.json`](./manifest.entry.json) 中公开声明，遵循最小权限原则：

| 类别 | 声明项 | 用途 |
|---|---|---|
| 网络白名单 | `api2.cursor.sh` | 仅用于 `functions.js` 直连云端 Grok Bot RPC |
| 密钥 | `GROK_BOT_ACCESS_TOKEN` | 存放云端访问令牌（支持纯 Token 或 `credentials.json` 原文） |
| 读取权限 | `items:read` | 提问时「带事项资料」读取空间事项 |
| 写入权限 | `items:write`、`files:write` | 回复下方「转成事项」与「存为 MD」 |
| 高危权限 | `agents:run` | 回复下方「派发给 Mirasim」开启智能体会话 |

---

## 常见问题 / Troubleshooting

### 1. 报错 `net_not_allowed: api2.cursor.sh resolves to an address inside this machine's network`

**原因**：本机代理（如 Clash / Mihomo 的 Fake-IP 模式）会把 `api2.cursor.sh` 解析到 `198.18.x.x` 保留网段，Mirasim 空间应用沙箱出于 SSRF 防护会拦截解析到私有/保留网段的请求。

**两种解法（任选其一）**：
- **推荐（保持最小权限）**：在你的代理配置里把 `api2.cursor.sh` 加入 `fake-ip-filter`，让其返回真实公网 IP。
- **快捷（无需改代理）**：使用 `--internal-net` 重跑安装脚本，把 `functions.net` 切换为 `["internal:api2.cursor.sh"]`（审批页会注明「访问内网」，但仍只放行这一个精确域名）：
  ```bash
  ./mirasim/install.sh --internal-net
  ```

### 2. 为什么空间应用里不支持直接粘贴截图 / 发本地文件？

Mirasim 空间应用运行在无本地文件访问、无回环网络的沙箱里，无法调用本机 `gba`（Grok Bot Anywhere）CLI。如果你需要向云端 Bot 发送本地图片/文件或创建草稿，可以在任意 Mirasim 对话里直接让智能体调用已安装的 **`grok-bot` MCP Server**（`ask_grok_bot` / `draft_grok_bot` 支持传本地文件路径并自动走本机 GBA 通道）。

### 3. 卸载 / 撤销

```bash
# 移除空间应用（源码目录保留）
~/.mirasim/bin/mirasim-publish app remove grok-bot

# 移除全局 MCP Server
~/.mirasim/bin/mirasim ui-cli mcp remove --name grok-bot --scope global
```
