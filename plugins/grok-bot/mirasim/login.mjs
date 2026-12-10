#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createLogin, pollLogin } from '../src/vendor/grok-bot-sdk/sdk.mjs';

const CREDENTIALS_PATH = join(homedir(), '.config', 'orca-grok-bot-sdk', 'credentials.json');
const DEFAULT_PUBLISH_BIN = join(homedir(), '.mirasim', 'bin', 'mirasim-publish');

function parseArgs(argv) {
  const opts = {
    appId: 'grok-bot',
    importExisting: false,
    writeMcpCreds: false,
    writeMirasimSecret: true,
    openBrowser: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--import-existing') opts.importExisting = true;
    else if (arg === '--write-mcp-creds') opts.writeMcpCreds = true;
    else if (arg === '--no-mcp-creds') opts.writeMcpCreds = false;
    else if (arg === '--no-mirasim-secret') opts.writeMirasimSecret = false;
    else if (arg === '--no-browser') opts.openBrowser = false;
    else if (arg === '--app-id' && argv[i + 1]) opts.appId = argv[++i];
    else if (arg === '-h' || arg === '--help') {
      console.log(`Usage: node mirasim/login.mjs [options]

Authorize cloud Grok Bot (Unofficial community plugin) via browser OAuth:
  - Pipes token via stdin into Mirasim encrypted space app secret GROK_BOT_ACCESS_TOKEN
  - Plaintext ~/.config/orca-grok-bot-sdk/credentials.json is NOT written unless --write-mcp-creds is explicitly passed

Options:
  --import-existing      Reuse existing ~/.config/orca-grok-bot-sdk/credentials.json without browser login
  --app-id <id>          Mirasim space app id (default: grok-bot)
  --no-browser           Print login URL instead of opening the browser automatically
  --write-mcp-creds      Explicitly write local ~/.config/orca-grok-bot-sdk/credentials.json (0600) for standalone MCP use
  --no-mirasim-secret    Skip writing Mirasim space app secret
  -h, --help             Show this help message`);
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return opts;
}

function validateLoginUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (/[\u0000-\u001f\u007f\s"'`$&|;<>]/.test(parsed.href)) return null;
  return parsed.href;
}

function openUrlInBrowser(url) {
  const safeUrl = validateLoginUrl(url);
  if (!safeUrl) return;
  try {
    if (process.platform === 'darwin') {
      spawn('open', [safeUrl], { stdio: 'ignore', detached: true }).unref();
    } else if (process.platform === 'win32') {
      // Avoid cmd.exe shell parsing; invoke Windows URL handler directly
      spawn('rundll32.exe', ['url.dll,FileProtocolHandler', safeUrl], {
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
      }).unref();
    } else {
      spawn('xdg-open', [safeUrl], { stdio: 'ignore', detached: true }).unref();
    }
  } catch {
    // Non-fatal: the URL is always printed to stdout
  }
}

function resolvePublishBin() {
  if (existsSync(DEFAULT_PUBLISH_BIN)) return DEFAULT_PUBLISH_BIN;
  return 'mirasim-publish';
}

function setMirasimSecret(appId, secretPayload) {
  const bin = resolvePublishBin();
  const res = spawnSync(bin, ['app', 'secret', appId, 'GROK_BOT_ACCESS_TOKEN'], {
    input: secretPayload,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (res.error) {
    throw new Error(`无法执行 ${bin}：${res.error.message}（请先确认 Mirasim 桌面端正在运行）`);
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    throw new Error(`写入 Mirasim 密钥失败（exit ${res.status}）：${detail || '未知错误'}`);
  }
}

async function saveLocalCredentials(payload) {
  await mkdir(dirname(CREDENTIALS_PATH), { recursive: true, mode: 0o700 });
  await writeFile(CREDENTIALS_PATH, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
  await chmod(CREDENTIALS_PATH, 0o600);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let creds;

  if (opts.importExisting) {
    if (!existsSync(CREDENTIALS_PATH)) {
      console.error(`未找到已有凭证文件：${CREDENTIALS_PATH}`);
      console.error('请直接运行 `node mirasim/login.mjs` 完成一次浏览器授权登录。');
      process.exit(1);
    }
    const raw = JSON.parse(await readFile(CREDENTIALS_PATH, 'utf8'));
    if (!raw || typeof raw.accessToken !== 'string' || !raw.accessToken.trim()) {
      console.error(`凭证文件缺少有效的 accessToken：${CREDENTIALS_PATH}`);
      process.exit(1);
    }
    creds = {
      accessToken: raw.accessToken.trim(),
      ...(typeof raw.refreshToken === 'string' && raw.refreshToken ? { refreshToken: raw.refreshToken } : {}),
      ...(typeof raw.selectedTeamId === 'number' ? { selectedTeamId: raw.selectedTeamId } : {}),
    };
    console.log('已读取本机已有 SDK 凭证（不会打印令牌内容）。');
  } else {
    const flow = createLogin();
    console.log('请在浏览器中完成 Grok Bot 云端授权登录：');
    console.log(flow.loginUrl);
    if (opts.openBrowser) openUrlInBrowser(flow.loginUrl);
    process.stdout.write('等待浏览器授权完成');
    const auth = await pollLogin(flow, {
      onPending: () => process.stdout.write('.'),
    });
    process.stdout.write('\n');
    creds = {
      accessToken: auth.accessToken,
      ...(typeof auth.refreshToken === 'string' && auth.refreshToken ? { refreshToken: auth.refreshToken } : {}),
      ...(typeof auth.selectedTeamId === 'number' ? { selectedTeamId: auth.selectedTeamId } : {}),
    };
    console.log('浏览器授权成功！');
  }

  if (opts.writeMcpCreds && !opts.importExisting) {
    await saveLocalCredentials(creds);
    console.log(`已保存本机 MCP 凭证（权限 0600）：${CREDENTIALS_PATH}`);
  }

  if (opts.writeMirasimSecret) {
    const secretPayload = JSON.stringify({
      accessToken: creds.accessToken,
      ...(typeof creds.selectedTeamId === 'number' ? { selectedTeamId: creds.selectedTeamId } : {}),
    });
    setMirasimSecret(opts.appId, secretPayload);
    console.log(`已安全写入 Mirasim 空间应用「${opts.appId}」的密钥 GROK_BOT_ACCESS_TOKEN。`);
  }

  console.log('\n下一步：');
  console.log(`  1. 在 Mirasim 右侧栏「应用 › Grok Bot」打开草稿，即可看到你的全部云端 Bot。`);
  console.log(`  2. 也可在终端运行 ~/.mirasim/bin/mirasim-publish app use ${opts.appId} status --draft 验证连通性。`);
}

main().catch((err) => {
  console.error(`\n登录或写入失败：${err?.message || err}`);
  process.exit(1);
});
