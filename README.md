# Orca & Mirasim Plugin Suite (`orca-mira-plugins`)

> **一套仓库，双平台通用**：面向 [Orca](https://orca.stably.ai)（自带官方 `orca-catalog.json` v2 目录）与 [Mirasim](https://mirasim.ai)（原生空间应用 + 全局 MCP Server 一键安装）的 4 款实用 AI 工作台插件合集。
>
> **One monorepo, dual-platform**: 4 practical AI workbench plugins for **Orca** (ships with an official `orca-catalog.json` v2 plugin catalog) and **Mirasim** (native Space Apps + shared global MCP Servers).

---

## 插件一览 / Plugins Included

| 插件 / Plugin | Orca ID | 核心功能 / Highlights | Orca 支持 | Mirasim 支持 |
|---|---|---|---|---|
| **Grok Bot** (`v0.5.4`) | `woyun520.grok-bot-direct` | SDK 直连 + GBA 双引擎、全端云历史、SSE 实时推送、剪贴板零 IPC 贴图、一键派发、6 工具 MCP | 侧栏 + `.grokchat` 大屏 + MCP | 原生空间应用 + 全局 MCP |
| **产物预览台** (`v0.3.0`) | `woyun520.artifact-stage` | 自动扫描项目与 AI 对话产物、打包懒加载防限流、大图 `sips` 高清快览、视频 `Blob URL` + H.264 转码、HTML Shadow DOM 安全渲染、一键发回对话改 | 侧栏 + `.artstage` 大屏 | 原生空间应用（`files:read` + `agents:run`） |
| **Muse 双引擎版** (`v0.6.0`) | `woyun520.muse-browser` | 自动 / 日常 Chrome（免重登）/ 后台静默无头 Chrome 双引擎、不动本机 `Muse.app`、3.5s 实时自动同步、内嵌视频播放、CVM `fs.read` 直拉 `sandbox://` 文件、5 工具 MCP | 侧栏 + `.musechat` 大屏 + MCP | 空间应用联动台 + 全局 MCP（5 工具） |
| **空间清理台** (`v0.2.0`) | `woyun520.disk-cleaner` | 🟢 放心清（纯缓存）/ 🟡 建议确认（本地大模型、旧安装包、沉睡 `node_modules`）/ 🔴 大文件 Top 40 三档分级；默认移入废纸篓防误删 + 硬路径保护 + 4 工具 MCP | 侧栏 + `.diskclean` 大屏 + 状态栏 + MCP | 空间应用体检台 + 全局 MCP（4 安全工具） |

---

## 快速安装：Orca 版

本仓库根目录自带标准 **`orca-catalog.json`（v2）**，添加一次目录后即可按需安装任意插件，并支持 `orca plugin update` 一键更新：

```bash
# 1. 添加合集插件源（按提示用 --approve 确认一次）
orca plugin catalog add WoYun520/orca-mira-plugins

# 2. 按需安装想要的插件
orca plugin install woyun520.grok-bot-direct
orca plugin install woyun520.artifact-stage
orca plugin install woyun520.muse-browser
orca plugin install woyun520.disk-cleaner
```

默认快捷键：
- **Grok Bot**：`Cmd+Shift+G`
- **Muse**：`Cmd+Shift+M`
- **产物预览台**：`Cmd+Option+A`
- **空间清理台**：`Cmd+Option+D`

---

## 快速安装：Mirasim（Mira）版

需要已启动 **Mirasim 桌面端** 与 **Node.js `>= 20`**。

### 一句话安装全部 4 款（空间应用 + 全局 MCP）

```bash
curl -fsSL https://raw.githubusercontent.com/WoYun520/orca-mira-plugins/main/mirasim/install.sh | bash
```

### 按需只装指定插件

```bash
# 只装 产物预览台 + 空间清理台
curl -fsSL https://raw.githubusercontent.com/WoYun520/orca-mira-plugins/main/mirasim/install.sh | bash -s -- --only artifact-stage,disk-cleaner

# 只装 Grok Bot 并立即复用本机凭证登录
curl -fsSL https://raw.githubusercontent.com/WoYun520/orca-mira-plugins/main/mirasim/install.sh | bash -s -- --only grok-bot --login --import-existing
```

> **说明**：Mirasim 空间应用运行在无本机文件/无本地回环网络的沙箱中：
> - **Grok Bot** 与 **产物预览台** 在 Mirasim 侧栏里直接运行完整交互 UI；
> - **Muse** 与 **空间清理台** 通过安装脚本自动注册本机全局 MCP Server（`muse-browser` / `disk-cleaner`），再配合空间应用面板一键唤起智能体执行并归档结果，兼顾安全沙箱与完整本地能力。

---

## 目录结构 / Repository Layout

```text
orca-mira-plugins/
├── orca-catalog.json             # Orca Catalog v2 清单（支持子目录独立安装与更新）
├── mirasim/
│   └── install.sh                # Mirasim 统一一键安装脚本（支持 --only）
└── plugins/
    ├── grok-bot/                 # Grok Bot（Orca + Mirasim + MCP）
    ├── artifact-stage/           # 产物预览台（Orca + Mirasim）
    ├── muse-browser/             # Muse 双引擎联动版（Orca + Mirasim + MCP）
    └── disk-cleaner/             # 空间清理台（Orca + Mirasim + MCP）
```

---

## 本地校验与测试 / Local Verification

```bash
# 校验全部 4 个 Orca 插件清单与单测
for p in grok-bot artifact-stage muse-browser disk-cleaner; do
  (cd "plugins/$p" && orca plugin test && orca plugin check)
done

# 校验根目录 Orca Catalog 清单
orca plugin validate orca-catalog.json
```

## License

MIT — see [LICENSE](./LICENSE).
