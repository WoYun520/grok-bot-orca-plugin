# Weixin Bot for Orca & Mirasim (Unofficial / 非官方社区插件)

> **Disclaimer / 免责声明**：本插件为独立开发者维护的**非官方**社区插件，与腾讯微信（Weixin / WeChat）官方无任何隶属或背书关系。协议通信基于腾讯 MIT 开源的 `@tencent-weixin/openclaw-weixin` iLink Bot HTTP 接口，不触碰、不注入、不读取本机微信桌面端进程或加密数据库。
>
> This is an **unofficial** community plugin not affiliated with or endorsed by Tencent Weixin / WeChat. It speaks the MIT-licensed iLink Bot HTTP protocol and never touches, hooks, or decrypts the local WeChat desktop app.

---

## 核心功能 / Features

1. **面板内直接扫码登录（零依赖 SVG 二维码）**
   - 按 `Cmd+Option+W` 打开侧栏，点 **「📱 微信扫码登录」**，手机微信扫一扫即可完成绑定（支持安全配对码与 IDC 重定向）。
   - 凭证全程加密保存在 Orca **`secrets:own`** 系统钥匙串中，不向磁盘落明文 Token。
2. **手机微信 ↔ Orca 实时双向收发**
   - 后台静默运行官方 `getupdates` 长轮询，手机微信发来文字、语音转文字、图片、视频或文件，实时推送到 Orca 侧栏并弹桌面通知 + 状态栏未读角标。
   - 在 Orca 侧栏直接回复文字，或按 `Cmd+V` 贴截图（自动 AES-128-ECB 加密走官方 CDN 发回手机微信）。
3. **手机远程指挥 Orca（手动派发 + 可选自动转发）**
   - 每条微信消息下方都有 **「派发给 Orca ▾」**，一键交给任意 Orca Bot 或在指定项目新开 Chat 执行。
   - 顶部可开启 **「🤖 自动转交」**，自动把手机发来的微信消息转给选定的 Orca Bot 并回复确认。
4. **内置 `weixin-bot` MCP Server（4 个工具）**
   - `weixin_status` / `weixin_list_messages` / `weixin_send_text` / `weixin_send_file` — 让 Orca / Mirasim 里的任意 AI 助手把任务完成汇报、截图或文件直接推到你的手机微信。
   - MCP Server 通过带随机会话令牌的本机 `127.0.0.1` 回环代理调用 Worker，OAuth/iLink 令牌绝不落地。

## 安全边界 / Security

- 下载的微信图片与文件严格限定在 `~/Downloads/Weixin` 目录内（校验 `realpath` 拦截路径穿越）。
- macOS 直接打开仅允许安全媒体/文档白名单后缀（图片、视频、`.txt/.md/.pdf`），其余文件一律以 Finder 定位（`open -R`）方式展示。
