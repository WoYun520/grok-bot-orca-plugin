#!/usr/bin/env bash
set -euo pipefail

REPO_URL="https://github.com/WoYun520/grok-bot-orca-plugin.git"
DEFAULT_INSTALL_DIR="${GROK_BOT_INSTALL_DIR:-${HOME}/.mirasim/extensions/grok-bot}"

APP_ID="grok-bot"
WORKSPACE=""
INTERNAL_NET="0"
SKIP_MCP="0"
RUN_LOGIN="0"
IMPORT_EXISTING="0"

usage() {
  cat <<'EOF'
Usage:
  curl -fsSL https://raw.githubusercontent.com/WoYun520/grok-bot-orca-plugin/main/mirasim/install.sh | bash
  ./mirasim/install.sh [options]

Install the Grok Bot native Mirasim Space App and register the shared global grok-bot MCP server.

Options:
  --id <id>           Space app id (default: grok-bot)
  --workspace <dir>   Target Mirasim workspace path (optional; defaults to Mirasim's space apps workspace)
  --internal-net      Use internal:api2.cursor.sh in functions.net (for Clash / Mihomo Fake-IP proxy users)
  --skip-mcp          Skip registering the global grok-bot MCP server
  --login             Launch browser OAuth login immediately after install
  --import-existing   With --login, reuse ~/.config/orca-grok-bot-sdk/credentials.json without browser login
  -h, --help          Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --id)
      APP_ID="${2:?--id requires a value}"
      shift 2
      ;;
    --workspace)
      WORKSPACE="${2:?--workspace requires a value}"
      shift 2
      ;;
    --internal-net)
      INTERNAL_NET="1"
      shift
      ;;
    --skip-mcp)
      SKIP_MCP="1"
      shift
      ;;
    --login)
      RUN_LOGIN="1"
      shift
      ;;
    --import-existing)
      IMPORT_EXISTING="1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

SCRIPT_PATH="${BASH_SOURCE[0]:-}"
SCRIPT_DIR=""
REPO_DIR=""

if [[ -n "$SCRIPT_PATH" && -f "$SCRIPT_PATH" ]]; then
  CANDIDATE_DIR="$(cd "$(dirname "$SCRIPT_PATH")" && pwd)"
  if [[ -f "${CANDIDATE_DIR}/app/index.html" && -f "${CANDIDATE_DIR}/manifest.entry.json" ]]; then
    SCRIPT_DIR="$CANDIDATE_DIR"
    REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
  fi
fi

if [[ -z "$REPO_DIR" ]]; then
  if ! command -v git >/dev/null 2>&1; then
    echo "Error: git is required for remote installation." >&2
    exit 1
  fi
  echo "==> 0. 拉取仓库到 ${DEFAULT_INSTALL_DIR}"
  mkdir -p "$(dirname "$DEFAULT_INSTALL_DIR")"
  if [[ -d "${DEFAULT_INSTALL_DIR}/.git" ]]; then
    git -C "$DEFAULT_INSTALL_DIR" pull --ff-only
  else
    git clone --depth 1 "$REPO_URL" "$DEFAULT_INSTALL_DIR"
  fi
  REPO_DIR="$DEFAULT_INSTALL_DIR"
  SCRIPT_DIR="${REPO_DIR}/mirasim"
fi

MIRASIM_BIN="${HOME}/.mirasim/bin/mirasim"
PUBLISH_BIN="${HOME}/.mirasim/bin/mirasim-publish"
[[ -x "$MIRASIM_BIN" ]] || MIRASIM_BIN="$(command -v mirasim || true)"
[[ -x "$PUBLISH_BIN" ]] || PUBLISH_BIN="$(command -v mirasim-publish || true)"
NODE_BIN="$(command -v node || true)"

if [[ -z "$NODE_BIN" ]]; then
  echo "Error: Node.js (>= 20) is required." >&2
  exit 1
fi
if [[ -z "$PUBLISH_BIN" ]]; then
  echo "Error: mirasim-publish not found. Please start Mirasim Desktop first." >&2
  exit 1
fi

echo "==> 1. 准备 Mirasim 空间应用草稿（id: ${APP_ID}）"
if OPEN_JSON="$("$PUBLISH_BIN" app open "$APP_ID" --json 2>/dev/null)"; then
  DETECTED_WS="$("$NODE_BIN" -e 'const d = JSON.parse(process.argv[1]); console.log(d.workspace || "");' "$OPEN_JSON")"
  if [[ -n "$DETECTED_WS" ]]; then
    WORKSPACE="$DETECTED_WS"
  fi
  echo "    已存在应用 ${APP_ID}，将同步更新工作区：${WORKSPACE}"
else
  NEW_ARGS=(app new "Grok Bot" --brief "云端 Grok Bot 侧栏与双栏工作台" --id "$APP_ID" --json)
  if [[ -n "$WORKSPACE" ]]; then
    NEW_ARGS+=(--workspace "$WORKSPACE")
  fi
  NEW_JSON="$("$PUBLISH_BIN" "${NEW_ARGS[@]}")"
  WORKSPACE="$("$NODE_BIN" -e 'const d = JSON.parse(process.argv[1]); console.log(d.workspace || "");' "$NEW_JSON")"
  echo "    已新建草稿，工作区：${WORKSPACE}"
fi

if [[ -z "$WORKSPACE" || ! -d "$WORKSPACE" ]]; then
  echo "Error: 无法定位空间应用工作区目录。" >&2
  exit 1
fi

TARGET_APP_DIR="${WORKSPACE}/apps/${APP_ID}"
mkdir -p "$TARGET_APP_DIR"

echo "==> 2. 拷贝空间应用文件到 ${TARGET_APP_DIR}"
cp "${SCRIPT_DIR}/app/index.html" \
   "${SCRIPT_DIR}/app/app.css" \
   "${SCRIPT_DIR}/app/app.js" \
   "${SCRIPT_DIR}/app/functions.js" \
   "$TARGET_APP_DIR/"

echo "==> 3. 合并清单配置到 ${WORKSPACE}/.mirasim/publish.json"
"$NODE_BIN" - "${WORKSPACE}/.mirasim/publish.json" "${SCRIPT_DIR}/manifest.entry.json" "$APP_ID" "$INTERNAL_NET" <<'NODE'
const fs = require('node:fs');
const [publishPath, templatePath, appId, internalNet] = process.argv.slice(2);
const pub = fs.existsSync(publishPath)
  ? JSON.parse(fs.readFileSync(publishPath, 'utf8'))
  : { version: 1, items: [] };
if (!Array.isArray(pub.items)) pub.items = [];

const entry = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
entry.id = appId;
entry.ui = { ...(entry.ui || {}), root: `apps/${appId}` };
entry.functions = {
  ...(entry.functions || {}),
  entry: `apps/${appId}/functions.js`,
  net: [internalNet === '1' ? 'internal:api2.cursor.sh' : 'api2.cursor.sh'],
};

const idx = pub.items.findIndex((item) => item && item.id === appId);
if (idx >= 0) pub.items[idx] = entry;
else pub.items.push(entry);

fs.writeFileSync(publishPath, JSON.stringify(pub, null, 2) + '\n', 'utf8');
NODE

echo "==> 4. 校验空间应用（app check）"
"$PUBLISH_BIN" app check "$APP_ID"

if [[ "$SKIP_MCP" == "0" ]]; then
  if [[ -n "$MIRASIM_BIN" ]]; then
    echo "==> 5. 注册全局 grok-bot MCP Server"
    PORT_ARGS=()
    if [[ -z "${MIRASIM_HOST_PORT:-}" ]]; then
      PORT_ARGS=(--port 4970)
    fi
    "$MIRASIM_BIN" ui-cli "${PORT_ARGS[@]}" mcp add \
      --name grok-bot \
      --command "$NODE_BIN" \
      --arg "${REPO_DIR}/src/mcp-server.mjs" \
      --scope global >/dev/null
    "$MIRASIM_BIN" ui-cli "${PORT_ARGS[@]}" mcp health --name grok-bot --scope global || true
  else
    echo "Warning: 未找到 mirasim CLI，跳过全局 MCP 注册。" >&2
  fi
fi

if [[ "$RUN_LOGIN" == "1" ]]; then
  echo "==> 6. 启动 Grok Bot 云端授权"
  LOGIN_ARGS=("${SCRIPT_DIR}/login.mjs" --app-id "$APP_ID")
  if [[ "$IMPORT_EXISTING" == "1" ]]; then
    LOGIN_ARGS+=(--import-existing)
  fi
  "$NODE_BIN" "${LOGIN_ARGS[@]}"
  exit 0
fi

cat <<EOF

安装完成！接下来只需两步即可开始使用：

1. 授权并写入云端密钥（任选其一，凭证绝不经过聊天或项目文件）：
   - 首次登录（浏览器授权）：
     node "${SCRIPT_DIR}/login.mjs" --app-id "${APP_ID}"
   - 本机已登录过 Orca 插件（直接复用已有凭证）：
     node "${SCRIPT_DIR}/login.mjs" --app-id "${APP_ID}" --import-existing

2. 在 Mirasim 右侧栏打开「应用 › Grok Bot（草稿）」预览真实数据；
   确认权限与效果无误后，自行点击「提交上架」即可在空间与手机端使用。

提示：如果你使用 Clash / Mihomo 的 Fake-IP 模式遇到 net_not_allowed，
      请把 api2.cursor.sh 加入代理的 fake-ip-filter，或使用 --internal-net 重新运行本脚本。
EOF
