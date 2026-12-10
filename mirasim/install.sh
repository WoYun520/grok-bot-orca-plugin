#!/usr/bin/env bash
set -euo pipefail

REPO_URL="https://github.com/WoYun520/orca-mira-plugins.git"
DEFAULT_INSTALL_DIR="${ORCA_MIRA_INSTALL_DIR:-${HOME}/.mirasim/extensions/orca-mira-plugins}"

ONLY="all"
WORKSPACE=""
AGENT_NAME=""
INTERNAL_NET="0"
SKIP_MCP="0"
NO_BRIDGE="0"
RUN_LOGIN="0"
IMPORT_EXISTING="0"

usage() {
  cat <<'EOF'
Usage:
  curl -fsSL https://raw.githubusercontent.com/WoYun520/orca-mira-plugins/main/mirasim/install.sh | bash
  ./mirasim/install.sh [options]

Install one or all Mirasim Space Apps & shared global MCP servers from orca-mira-plugins.

Options:
  --only <list>       Comma-separated subset: grok-bot,artifact-stage,muse-browser,disk-cleaner,weixin-bot (default: all)
  --agent <name>      Optional Space App agents.run engine: claude | codex (defaults to Mirasim host default)
  --workspace <dir>   Target Mirasim workspace path (optional; defaults to Mirasim's space apps workspace)
  --internal-net      Use internal:api2.cursor.sh for grok-bot (Clash / Mihomo Fake-IP users)
  --skip-mcp          Skip registering global MCP servers
  --no-bridge         Skip starting the 0-token local bridge daemon (muse-browser / disk-cleaner)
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
    --no-bridge) NO_BRIDGE="1"; shift ;;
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
  install_space_app "artifact-stage" "产物预览台" "0 Token 实时预览本机与 AI 对话的视频、图片、网页与 Markdown 产物"
fi

if should_install "muse-browser"; then
  install_space_app "muse-browser" "Muse 联动台" "对接全局 muse-browser MCP 的 Muse 提问与归档台"
  register_mcp "muse-browser" "${REPO_DIR}/plugins/muse-browser/src/mcp-server.mjs"
fi

if should_install "disk-cleaner"; then
  install_space_app "disk-cleaner" "空间清理台" "对接本地零 Token 桥接与安全 MCP 的本机存储体检台"
  register_mcp "disk-cleaner" "${REPO_DIR}/plugins/disk-cleaner/src/mcp-server.mjs"
fi

if should_install "weixin-bot"; then
  install_space_app "weixin-bot" "微信 Bot (非官方)" "非官方微信 iLink Bot 侧栏收发台与全局 MCP"
  register_mcp "weixin-bot" "${REPO_DIR}/plugins/weixin-bot/src/mcp-server.mjs"
fi

if [[ "$NO_BRIDGE" != "1" ]] && { should_install "artifact-stage" || should_install "muse-browser" || should_install "disk-cleaner" || should_install "weixin-bot"; }; then
  BRIDGE_SCRIPT="${REPO_DIR}/mirasim/local-bridge.mjs"
  if [[ -f "$BRIDGE_SCRIPT" ]]; then
    BRIDGE_DIR="${HOME}/.config/orca-mira-plugins"
    BRIDGE_LOG="${BRIDGE_DIR}/mirasim-bridge.log"
    mkdir -p "$BRIDGE_DIR"
    echo "==> 启动本地零 Token 桥接服务（产物预览台 / Muse 联动台 / 空间清理台直连，免消耗大模型额度）"
    if [[ "$(uname -s)" == "Darwin" ]] && command -v launchctl >/dev/null 2>&1; then
      PLIST_LABEL="com.woyun520.orca-mira-bridge"
      PLIST_PATH="${HOME}/Library/LaunchAgents/${PLIST_LABEL}.plist"
      NODE_DIR="$(dirname "$NODE_BIN")"
      mkdir -p "${HOME}/Library/LaunchAgents"
      cat >"$PLIST_PATH" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${PLIST_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${BRIDGE_SCRIPT}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${HOME}</string>
    <key>PATH</key>
    <string>${NODE_DIR}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${BRIDGE_LOG}</string>
  <key>StandardErrorPath</key>
  <string>${BRIDGE_LOG}</string>
</dict>
</plist>
PLIST
      USER_UID="$(id -u)"
      launchctl bootout "gui/${USER_UID}/${PLIST_LABEL}" >/dev/null 2>&1 || true
      launchctl bootstrap "gui/${USER_UID}" "$PLIST_PATH" >/dev/null 2>&1 || launchctl load -w "$PLIST_PATH" >/dev/null 2>&1 || true
      launchctl kickstart -k "gui/${USER_UID}/${PLIST_LABEL}" >/dev/null 2>&1 || true
      sleep 0.6
      BRIDGE_PID="$(cat "${BRIDGE_DIR}/mirasim-bridge.pid" 2>/dev/null || true)"
      if [[ -n "$BRIDGE_PID" ]] && kill -0 "$BRIDGE_PID" 2>/dev/null; then
        echo "    -> 本地桥接服务已托管运行 (launchd PID ${BRIDGE_PID})，日志: ${BRIDGE_LOG}"
      else
        echo "    -> ⚠️ 本地桥接服务启动异常，请查看日志: ${BRIDGE_LOG}" >&2
      fi
    else
      "$NODE_BIN" -e '
        const fs = require("node:fs");
        const { spawn } = require("node:child_process");
        const out = fs.openSync(process.argv[2], "a");
        const child = spawn(process.execPath, [process.argv[1]], { detached: true, stdio: ["ignore", out, out] });
        child.unref();
      ' "$BRIDGE_SCRIPT" "$BRIDGE_LOG"
      sleep 0.6
      BRIDGE_PID="$(cat "${BRIDGE_DIR}/mirasim-bridge.pid" 2>/dev/null || true)"
      if [[ -n "$BRIDGE_PID" ]] && kill -0 "$BRIDGE_PID" 2>/dev/null; then
        echo "    -> 本地桥接服务已运行 (PID ${BRIDGE_PID})，日志: ${BRIDGE_LOG}"
      else
        echo "    -> ⚠️ 本地桥接服务启动异常，请查看日志: ${BRIDGE_LOG}" >&2
      fi
    fi
  fi
fi

cat <<'EOF'

✅ 全部所选 Mirasim 空间应用与全局 MCP Server 已安装并通过校验！
打开 Mirasim 右侧栏「应用」即可预览草稿（Muse 联动台与空间清理台已直连本地 0 Token 桥接，无需消耗平台大模型额度），确认无误后可自行点「提交上架」。
EOF
