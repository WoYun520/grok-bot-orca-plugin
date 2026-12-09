# 空间清理台 (`local.disk-cleaner`)

安全、直观的 Orca 本机存储空间扫描与清理插件（快捷键 `Cmd+Option+D`）。

## 特性
- **三档安全分级**：
  - 🟢 **放心清**：Chrome、Homebrew、npm/pnpm/Bun、pip/uv、Xcode DerivedData、应用日志及插件临时缓存
  - 🟡 **建议确认**：Ollama / HuggingFace 本地大模型、下载目录旧安装包/大压缩包、沉睡 14 天以上的 `node_modules` / 构建产物
  - 🔴 **大文件 Top 40**：全盘 50 MB 以上单个大文件，逐个查看、Finder 定位后手动决定
- **默认移入废纸篓**：绝不直接删除用户文件，清理前二次确认，支持一键「清空废纸篓」立即释放空间。
- **底部状态栏监控**：实时显示本机剩余空间（低于 20 GB 橙色提醒）。
