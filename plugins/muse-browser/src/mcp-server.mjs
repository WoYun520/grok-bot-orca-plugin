import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, join, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { createMuseBridge } from './muse-bridge.mjs'

const SERVER_INFO = { name: 'muse-browser', version: '0.7.0' }
const PROTOCOL_VERSION = '2024-11-05'
const SAFE_MUSE_DOWNLOAD_DIR = join(homedir(), 'Downloads', 'Muse')

export async function resolveSafeMuseDownloadPath(sandboxPath, requestedName, baseDir = SAFE_MUSE_DOWNLOAD_DIR) {
  const rootDir = resolve(baseDir)
  await mkdir(rootDir, { recursive: true })
  const realRoot = await realpath(rootDir)

  const fallbackName = basename(String(sandboxPath || '').replace(/^sandbox:\/\//i, '')) || 'muse-file'
  const rawName = requestedName ? String(requestedName).trim() : fallbackName
  if (!rawName || rawName === '.' || rawName === '..' || rawName.includes('/') || rawName.includes('\\') || rawName.includes('\0')) {
    throw new Error('文件名无效：仅允许保存在 ~/Downloads/Muse 下的安全文件名，禁止包含路径分隔符或 ..')
  }
  const cleanName = rawName.replace(/^\.+/, '').replace(/[<>:"|?*\u0000-\u001f]/g, '_').trim()
  if (!cleanName || cleanName === '.' || cleanName === '..') {
    throw new Error('文件名无效：仅允许保存在 ~/Downloads/Muse 下的安全文件名')
  }
  const destPath = resolve(realRoot, cleanName)
  if (!destPath.startsWith(realRoot + sep)) {
    throw new Error('拒绝写入：目标路径超出 ~/Downloads/Muse 允许目录')
  }
  return { destPath, fileName: cleanName }
}

async function mirrorMirasimMuseState(patchFn) {
  try {
    const stateFile = join(homedir(), '.mirasim', 'space-apps', 'state.json')
    if (!existsSync(stateFile)) return
    const raw = JSON.parse(await readFile(stateFile, 'utf8'))
    const ws = raw?.apps?.['muse-browser']?.workspace
    if (!ws || !existsSync(ws)) return
    const outDir = join(ws, 'app-data', 'muse-browser')
    const outPath = join(outDir, 'state.json')
    await mkdir(outDir, { recursive: true })
    let cur = {}
    if (existsSync(outPath)) {
      try { cur = JSON.parse(await readFile(outPath, 'utf8')) || {} } catch {}
    }
    const next = { ...cur, ...patchFn(cur), updatedAt: Date.now() }
    await writeFile(outPath, JSON.stringify(next, null, 2) + '\n', 'utf8')
  } catch {
    // Best-effort sync to Mirasim space app; never breaks MCP calls
  }
}

export const TOOLS = [
  {
    name: 'muse_status',
    description: '检查本机 Google Chrome 中已登录的 Muse (muse.ai) 网页会话连接状态（不触碰本地 Muse.app）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'muse_list_chats',
    description: '列出浏览器中 Muse 的全部对话（Main chat 与各个侧边线程），包含 sessionId、标题、状态、摘要与更新时间。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '返回最多多少条对话，默认 20' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'muse_read_chat',
    description: '读取浏览器版 Muse 某个对话的最近聊天记录。留空 sessionId 默认读取 Main chat。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '目标对话的 sessionId（可从 muse_list_chats 获取）；不填则读 Main chat' },
        isPrimary: { type: 'boolean', description: '是否读取 Main chat，默认按 sessionId 判断' },
        limit: { type: 'number', description: '返回最近多少条消息，默认 20' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'muse_ask',
    description: '向浏览器版 Muse 发送消息并等待完整回复（复用 Chrome 已登录账号，不触碰本地 Muse.app）。可指定已有 sessionId，或设 newChat=true 新开对话。',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: '要发送给 Muse 的消息内容' },
        sessionId: { type: 'string', description: '可选：继续某个已有线程的 sessionId；不填且 newChat 为 false 时发给 Main chat' },
        newChat: { type: 'boolean', description: '可选：设为 true 时在 Muse 中新开一个独立线程再发送' },
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
  {
    name: 'muse_read_file',
    description: '直接从 Muse 云端工作区同步/读取对话中提到的 sandbox://workspace/... 文件（支持 Markdown、PNG/JPG 图片、MP4 视频等），安全保存到 ~/Downloads/Muse 并返回文本预览。',
    inputSchema: {
      type: 'object',
      properties: {
        sandboxPath: { type: 'string', description: 'Muse 对话中的 sandbox://workspace/... 或 workspace/... 路径' },
        fileName: { type: 'string', description: '可选：保存的文件名（仅限纯文件名，固定存入 ~/Downloads/Muse 目录，禁止路径穿越）' },
      },
      required: ['sandboxPath'],
      additionalProperties: false,
    },
  },
]

export function createMcpHandler(bridge = createMuseBridge(), opts = {}) {
  const mirror = opts.disableMirasimMirror ? async () => {} : mirrorMirasimMuseState
  return async function handleToolCall(name, args = {}) {
    if (name === 'muse_status') {
      const st = await bridge.checkStatus()
      await mirror(() => ({ connected: st.connected, activeEngine: st.activeEngine || 'none', statusError: st.error || null }))
      return { content: [{ type: 'text', text: JSON.stringify(st, null, 2) }], isError: !st.connected }
    }

    if (name === 'muse_list_chats') {
      const limit = Math.min(Math.max(Number(args.limit) || 30, 1), 100)
      const res = await bridge.listSessions()
      if (!res.connected) {
        await mirror(() => ({ connected: false, statusError: res.error || 'Muse 未连接' }))
        return { content: [{ type: 'text', text: res.error || 'Muse 未连接' }], isError: true }
      }
      const sliced = res.sessions.slice(0, limit)
      await mirror(() => ({
        connected: true,
        activeEngine: res.activeEngine || 'chrome',
        statusError: null,
        sessions: sliced,
      }))
      return {
        content: [{ type: 'text', text: JSON.stringify({ count: res.sessions.length, sessions: sliced }, null, 2) }],
      }
    }

    if (name === 'muse_read_chat') {
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 60)
      let sessionId = args.sessionId ? String(args.sessionId) : ''
      let isPrimary = args.isPrimary === true || !sessionId
      if (isPrimary && !sessionId) {
        const list = await bridge.listSessions()
        const primary = list.sessions.find((s) => s.isPrimary)
        sessionId = primary?.sessionId || 'primary'
      }
      const res = await bridge.readHistory({ sessionId, isPrimary })
      const msgs = res.messages.slice(-limit)
      await mirror((cur) => ({
        connected: true,
        activeSessionId: res.sessionId,
        messagesBySession: { ...(cur.messagesBySession || {}), [res.sessionId]: msgs },
      }))
      return {
        content: [{ type: 'text', text: JSON.stringify({ sessionId: res.sessionId, isPrimary: res.isPrimary, messages: msgs }, null, 2) }],
      }
    }

    if (name === 'muse_ask') {
      const text = String(args.message || '').trim()
      if (!text) return { content: [{ type: 'text', text: 'message 不能为空' }], isError: true }
      const newChat = Boolean(args.newChat)
      let sessionId = args.sessionId ? String(args.sessionId) : null
      let isPrimary = !newChat && !sessionId
      if (isPrimary) {
        const list = await bridge.listSessions()
        const primary = list.sessions.find((s) => s.isPrimary)
        if (primary) sessionId = primary.sessionId
      }
      const res = await bridge.sendMessage({ sessionId, isPrimary, newChat, text })
      if (!res.ok) {
        return { content: [{ type: 'text', text: res.error || '发送失败' }], isError: true }
      }
      await mirror((cur) => {
        const sid = res.sessionId || sessionId || 'primary'
        const nextMsgs = Array.isArray(res.messages) && res.messages.length
          ? res.messages.slice(-25)
          : [
              ...((cur.messagesBySession && cur.messagesBySession[sid]) || []),
              { id: 'u-' + Date.now(), role: 'user', content: text, createdAt: new Date().toISOString() },
              { id: 'a-' + Date.now(), role: 'assistant', content: res.reply || '', createdAt: new Date().toISOString() },
            ]
        return {
          connected: true,
          activeSessionId: sid,
          lastReply: res.reply || '',
          messagesBySession: { ...(cur.messagesBySession || {}), [sid]: nextMsgs },
        }
      })
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ sessionId: res.sessionId, reply: res.reply }, null, 2),
        }],
      }
    }

    if (name === 'muse_read_file') {
      const sandboxPath = String(args.sandboxPath || '').trim()
      if (!sandboxPath) return { content: [{ type: 'text', text: 'sandboxPath 不能为空' }], isError: true }
      if (args.savePath !== undefined) {
        return { content: [{ type: 'text', text: '出于安全限制，不再允许指定任意 savePath；请改用纯文件名 fileName（固定保存到 ~/Downloads/Muse）' }], isError: true }
      }
      let safeTarget
      try {
        safeTarget = await resolveSafeMuseDownloadPath(sandboxPath, args.fileName, opts.downloadDir || SAFE_MUSE_DOWNLOAD_DIR)
      } catch (err) {
        return { content: [{ type: 'text', text: String(err?.message || err || '无效文件名') }], isError: true }
      }
      const { destPath, fileName: fname } = safeTarget
      const res = await bridge.readSandboxFile({ sandboxPath, destPath })
      if (!res.ok) {
        return { content: [{ type: 'text', text: res.error || '同步文件失败' }], isError: true }
      }
      const ext = extname(fname).toLowerCase()
      let textPreview
      if (['.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.csv'].includes(ext) && res.size <= 64 * 1024) {
        textPreview = await readFile(destPath, 'utf8').catch(() => undefined)
      }
      await mirror(() => ({
        lastFile: { name: fname, sandboxPath, savedPath: destPath, size: res.size, text: textPreview || null, syncedAt: Date.now() },
      }))
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({ ok: true, savedPath: destPath, size: res.size, text: textPreview }, null, 2),
        }],
      }
    }

    return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true }
  }
}

export function startStdioServer(bridge = createMuseBridge()) {
  const handleToolCall = createMcpHandler(bridge)
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

  function send(msg) {
    process.stdout.write(JSON.stringify(msg) + '\n')
  }

  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let req
    try {
      req = JSON.parse(trimmed)
    } catch {
      return
    }
    const id = req.id
    const method = req.method

    if (method === 'notifications/initialized' || id === undefined) return

    try {
      if (method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        })
        return
      }
      if (method === 'ping') {
        send({ jsonrpc: '2.0', id, result: {} })
        return
      }
      if (method === 'tools/list') {
        send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
        return
      }
      if (method === 'tools/call') {
        const name = req.params?.name
        const args = req.params?.arguments || {}
        const result = await handleToolCall(name, args)
        send({ jsonrpc: '2.0', id, result })
        return
      }
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: String(err?.message || err) }], isError: true },
      })
    }
  })
}

// Allow direct CLI execution for smoke testing
if (import.meta.url === `file://${process.argv[1]}`) {
  startStdioServer()
}
