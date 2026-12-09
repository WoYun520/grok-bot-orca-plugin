# Muse for Orca（后台静默无头联动版）

自带独立配置目录（`~/.config/orca-muse-browser/chrome-profile`）的 **Chrome `--headless=new` 后台静默引擎**，完全不触碰本机 `Muse.app`，也无需常开日常 Chrome 或 OpenCLI 扩展：

- **一次弹窗登录，之后全程后台静默**：首次在面板点 **「🔐 弹窗登录 Muse」** 完成登录，系统会自动关掉登录窗口并切换为后台无头模式，之后彻底关掉日常 Google Chrome 也能继续使用。
- **右侧边栏直聊（`Cmd+Shift+M`）+ 主区双栏大屏（`⤢` `.musechat`）**：完整同步 Main chat 与全部历史线程、新建对话、实时流式回复。
- **对话内嵌高清视频 & 图片**：自动拉取视频封面、点击即可在面板内直接播放，也支持一键系统打开或保存到 `Downloads/视频`。
- **一键派发给 Orca + 内置 MCP 服务器（`muse-browser`）**：为 Orca 里的其他 Bot 暴露 `muse_status`、`muse_list_chats`、`muse_read_chat`、`muse_ask`，与主面板共用同一个后台无头引擎。
