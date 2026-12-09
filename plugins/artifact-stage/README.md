# 产物预览台（Artifact Stage for Orca）

一个面向 Orca 的轻量级侧边栏 & 大屏产物预览插件，自动聚合**当前项目工作区**与**最近 AI 对话**生成的图片、视频、HTML 网页和 Markdown 文档，点开即看，也能一键发回对话继续修改。

## 核心功能

- **自动聚合产物**：汇总当前工作区目录与近期 AI 对话产物（`chat-scratch`、`agy-sessions/*/brain/*`、`~/.gemini/antigravity-cli/brain/*`），按修改时间倒序排列并自动去重。
- **全类型直接预览**：
  - **图片**（PNG / JPG / WebP / GIF / SVG）：缩略图画廊、点击看大图与缩放切换。
  - **视频**（MP4 / MOV / WebM）：自动截封面、显示时长、内置播放器直接播放与拖进度条。
  - **HTML 网页**：沙箱实时渲染，支持「桌面 / 手机 / 源码」一键切换。
  - **Markdown 文档**：清晰排版阅读与源码对照。
- **双形态无缝切换**：平时挂在右侧边栏不挡对话（快捷键 `Cmd+Option+A`），点右上角 `⤢` 即可在主工作区打开左右分栏大屏模式（`.artstage`）。
- **一键发回对话改**：预览区直接填修改意见，一键把产物路径和意见发送到正在运行的终端 Agent 或当前项目新对话。
- **文件快捷操作**：支持在 Finder 中定位、系统默认应用打开、以及切换工作区或 Agent 完工后自动刷新。

## 本地开发与校验

```bash
orca plugin types . --json
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```
