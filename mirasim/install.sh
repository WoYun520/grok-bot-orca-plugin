#!/usr/bin/env bash
set -euo pipefail

REPO_URL="https://github.com/WoYun520/orca-mira-plugins.git"
DEFAULT_INSTALL_DIR="${ORCA_MIRA_INSTALL_DIR:-${HOME}/.mirasim/extensions/orca-mira-plugins}"

ONLY="all"
WORKSPACE=""
AGENT_NAME="antigravity"
INTERNAL_NET="0"
SKIP_MCP="0"
RUN_LOGIN="0"
IMPORT_EXISTING="0"

usage() {
  cat <<'EOF'
Usage:
  curl -fsSL https://raw.githubusercontent.com/WoYun520/orca-mira-plugins/main/mirasim/install.sh | bash
  ./mirasim/install.sh [options]

Install one or all Mirasim Space Apps & shared global MCP servers from orca-mira-plugins.

Options:
  --only <list>       Comma-separated subset: grok-bot,artifact-stage,muse-browser,disk-cleaner (default: all)
  --agent <name>      Default agent for Space Apps' agents.run: antigravity | claude | codex (default: antigravity)
  --workspace <dir>   Target Mirasim workspace path (optional; defaults to Mirasim's space apps workspace)
  --internal-net      Use internal:api2.cursor.sh for grok-bot (Clash / Mihomo Fake-IP users)
  --skip-mcp          Skip registering global MCP servers
  --login             For grok-bot: launch browser OAuth login immediately after install
  --import-existing   With --login: reuse ~/.config/orca-grok-bot-sdk/credentials.json
  -h, --help          Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --only) ONLY="${2:?--only requires a value}"; shift 2 ;;
    --agent) AGENT_NAME="${2:?--agent requires a value}"; shift 2 ;;
    --workspace) WORKSPACE="${2:?--workspace requires a value}"; shift 2 ;;
    --internal-net) INTERNAL_NET="1"; shift ;;
    --skip-mcp) SKIP_MCP="1"; shift ;;
    --login) RUN_LOGIN="1"; shift ;;
    --import-existing) IMPORT_EXISTING="1"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

SCRIPT_PATH="${BASH_SOURCE[0]:-}"
REPO_DIR=""
if [[ -n "$SCRIPT_PATH" && -f "$SCRIPT_PATH" ]]; then
  CANDIDATE_ROOT="$(cd "$(dirname "$SCRIPT_PATH")/.." && pwd)"
  if [[ -d "${CANDIDATE_ROOT}/plugins/artifact-stage/mirasim" ]]; then
    REPO_DIR="$CANDIDATE_ROOT"
  fi
fi

if [[ -z "$REPO_DIR" ]]; then
  if ! command -v git >/dev/null 2>&1; then
    echo "Error: git is required for remote installation." >&2
    exit 1
  fi
  echo "==> 拉取插件合集仓库到 ${DEFAULT_INSTALL_DIR}"
  mkdir -p "$(dirname "$DEFAULT_INSTALL_DIR")"
  if [[ -d "${DEFAULT_INSTALL_DIR}/.git" ]]; then
    git -C "$DEFAULT_INSTALL_DIR" pull --ff-only
  else
    git clone --depth 1 "$REPO_URL" "$DEFAULT_INSTALL_DIR"
  fi
  REPO_DIR="$DEFAULT_INSTALL_DIR"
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

should_install() {
  local target="$1"
  [[ "$ONLY" == "all" ]] && return 0
  [[ ",${ONLY}," == *",${target},"* ]]
}

register_mcp() {
  local name="$1"
  local entry_js="$2"
  [[ "$SKIP_MCP" == "1" ]] && return 0
  [[ -z "$MIRASIM_BIN" ]] && return 0
  [[ -f "$entry_js" ]] || return 0
  echo "    -> 注册全局 MCP Server: ${name}"
  local port_args=()
  if [[ -z "${MIRASIM_HOST_PORT:-}" ]]; then
    port_args=(--port 4970)
  fi
  "$MIRASIM_BIN" ui-cli "${port_args[@]}" mcp add \
    --name "$name" \
    --command "$NODE_BIN" \
    --arg "$entry_js" \
    --scope global >/dev/null
  "$MIRASIM_BIN" ui-cli "${port_args[@]}" mcp health --name "$name" --scope global || true
}

install_space_app() {
  local slug="$1"
  local title="$2"
  local brief="$3"
  local plugin_dir="${REPO_DIR}/plugins/${slug}"
  local mira_dir="${plugin_dir}/mirasim"

  echo "==> 安装 Mirasim 空间应用：${title} (${slug})"
  local ws="$WORKSPACE"
  if OPEN_JSON="$("$PUBLISH_BIN" app open "$slug" --json 2>/dev/null)"; then
    local detected
    detected="$("$NODE_BIN" -e 'const d = JSON.parse(process.argv[1]); console.log(d.workspace || "");' "$OPEN_JSON")"
    [[ -n "$detected" ]] && ws="$detected"
  else
    local new_args=(app new "$title" --brief "$brief" --id "$slug" --json)
    [[ -n "$ws" ]] && new_args+=(--workspace "$ws")
    local new_json
    new_json="$("$PUBLISH_BIN" "${new_args[@]}")"
    ws="$("$NODE_BIN" -e 'const d = JSON.parse(process.argv[1]); console.log(d.workspace || "");' "$new_json")"
  fi

  if [[ -z "$ws" || ! -d "$ws" ]]; then
    echo "Error: 无法定位 ${slug} 的空间应用工作区。" >&2
    exit 1
  fi

  local target_dir="${ws}/apps/${slug}"
  mkdir -p "$target_dir"
  cp -R "${mira_dir}/app/"* "$target_dir/"

  "$NODE_BIN" - "${ws}/.mirasim/publish.json" "${mira_dir}/manifest.entry.json" "$slug" "$INTERNAL_NET" "$AGENT_NAME" <<'NODE'
const fs = require('node:fs');
const [publishPath, templatePath, appId, internalNet, agentName] = process.argv.slice(2);
const pub = fs.existsSync(publishPath)
  ? JSON.parse(fs.readFileSync(publishPath, 'utf8'))
  : { version: 1, items: [] };
if (!Array.isArray(pub.items)) pub.items = [];
const entry = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
entry.id = appId;
entry.ui = { ...(entry.ui || {}), root: `apps/${appId}` };
if (agentName && Array.isArray(entry.permissions) && entry.permissions.includes('agents:run')) {
  entry.agent = { ...(entry.agent || {}), agent: agentName };
}
if (entry.functions && entry.functions.entry) {
  entry.functions = { ...entry.functions, entry: `apps/${appId}/functions.js` };
  if (appId === 'grok-bot' && Array.isArray(entry.functions.net)) {
    entry.functions.net = [internalNet === '1' ? 'internal:api2.cursor.sh' : 'api2.cursor.sh'];
  }
}
const idx = pub.items.findIndex((item) => item && item.id === appId);
if (idx >= 0) pub.items[idx] = entry;
else pub.items.push(entry);
fs.writeFileSync(publishPath, JSON.stringify(pub, null, 2) + '\n', 'utf8');
NODE

  "$PUBLISH_BIN" app check "$slug"
}

if should_install "grok-bot"; then
  install_space_app "grok-bot" "Grok Bot" "云端 Grok Bot 侧栏与双栏工作台"
  register_mcp "grok-bot" "${REPO_DIR}/plugins/grok-bot/src/mcp-server.mjs"
  if [[ "$RUN_LOGIN" == "1" ]]; then
    LOGIN_ARGS=("${REPO_DIR}/plugins/grok-bot/mirasim/login.mjs" --app-id "grok-bot")
    [[ "$IMPORT_EXISTING" == "1" ]] && LOGIN_ARGS+=(--import-existing)
    "$NODE_BIN" "${LOGIN_ARGS[@]}"
  fi
fi

if should_install "artifact-stage"; then
  install_space_app "artifact-stage" "产物预览台" "实时预览空间里的图片、网页、Markdown 与代码产物"
fi

if should_install "muse-browser"; then
  install_space_app "muse-browser" "Muse 联动台" "对接全局 muse-browser MCP 的 Muse 提问与归档台"
  register_mcp "muse-browser" "${REPO_DIR}/plugins/muse-browser/src/mcp-server.mjs"
fi

if should_install "disk-cleaner"; then
  install_space_app "disk-cleaner" "空间清理台" "对接全局 disk-cleaner 安全 MCP 的本机存储体检台"
  register_mcp "disk-cleaner" "${REPO_DIR}/plugins/disk-cleaner/src/mcp-server.mjs"
fi

cat <<'EOF'

✅ 全部所选 Mirasim 空间应用与全局 MCP Server 已安装并通过校验！
打开 Mirasim 右侧栏「应用」即可预览草稿，确认权限与效果无误后自行点「提交上架」即可使用。
EOF
