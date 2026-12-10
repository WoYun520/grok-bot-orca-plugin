#!/usr/bin/env node
// Unofficial Weixin Bot MCP Server (not affiliated with Tencent Weixin).
// Communicates with the running Orca Weixin Bot worker over a loopback-only authenticated RPC proxy
// so OAuth/iLink tokens remain encrypted inside Orca's secrets:own OS keyring.

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const SERVER_INFO = { name: 'weixin-bot', version: '0.1.0' }
const PROTOCOL_VERSION = '2024-11-05'
const DEFAULT_PROXY_INFO_PATH = join(homedir(), '.config', 'orca-weixin-bot', 'mcp-proxy.json')

export const TOOLS = [
  {
    name: 'weixin_status',
    description: '查看非官方微信 Bot (iLink) 的登录连接状态、联系人列表与消息数量。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'weixin_list_messages',
    description: '读取最近在手机微信与 Orca 之间收发的微信消息记录。',
    inputSchema: {
      type: 'object',
      properties: {
        peerId: { type: 'string', description: '可选：指定联系人 peerId，不填返回当前活跃会话' },
        limit: { type: 'number', description: '返回最近多少条消息，默认 30' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'weixin_send_text',
    description: '通过已扫码连接的微信 Bot 向主人手机微信发送文本消息或任务进度通知。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要发送到微信的文本内容' },
        peerId: { type: 'string', description: '可选：目标联系人 peerId，不填默认发给当前活跃微信会话' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'weixin_send_file',
    description: '把本机图片、视频或文档文件加密上传并发送到主人手机微信。',
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: '要发送的本机文件绝对路径' },
        caption: { type: 'string', description: '可选：附带说明文字' },
        peerId: { type: 'string', description: '可选：目标联系人 peerId，不填默认发给当前活跃微信会话' },
      },
      required: ['filePath'],
      additionalProperties: false,
    },
  },
]

export async function defaultProxyCaller(method, args = {}, proxyInfoPath = DEFAULT_PROXY_INFO_PATH) {
  if (!existsSync(proxyInfoPath)) {
    throw new Error('微信 Bot 插件未运行：请先在 Orca 中打开「Weixin Bot (Unofficial)」面板并扫码登录')
  }
  const info = JSON.parse(await readFile(proxyInfoPath, 'utf8'))
  if (!info || typeof info.port !== 'number' || !info.token) {
    throw new Error('微信 Bot 本地代理信息无效，请在 Orca 中重新打开面板')
  }
  const res = await fetch(`http://127.0.0.1:${info.port}/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${info.token}`,
    },
    body: JSON.stringify({ method, args }),
    signal: AbortSignal.timeout(30000),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || `微信 Bot 代理调用失败 (HTTP ${res.status})`)
  }
  return data.result
}

export function createMcpHandler(proxyCall = defaultProxyCaller) {
  return async function handleToolCall(name, args = {}) {
    try {
      if (name === 'weixin_status') {
        const result = await proxyCall('status', {})
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: !result?.connected }
      }
      if (name === 'weixin_list_messages') {
        const result = await proxyCall('listMessages', { peerId: args.peerId, limit: args.limit })
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
      }
      if (name === 'weixin_send_text') {
        const text = String(args.text || '').trim()
        if (!text) return { content: [{ type: 'text', text: 'text 不能为空' }], isError: true }
        const result = await proxyCall('sendText', { text, peerId: args.peerId })
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...result }, null, 2) }] }
      }
      if (name === 'weixin_send_file') {
        const filePath = String(args.filePath || '').trim()
        if (!filePath) return { content: [{ type: 'text', text: 'filePath 不能为空' }], isError: true }
        const result = await proxyCall('sendFile', { filePath, caption: args.caption, peerId: args.peerId })
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...result }, null, 2) }] }
      }
      return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true }
    } catch (err) {
      return { content: [{ type: 'text', text: String(err?.message || err || '执行失败') }], isError: true }
    }
  }
}

export function startStdioServer(proxyCall = defaultProxyCaller) {
  const handleToolCall = createMcpHandler(proxyCall)
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

  function send(msg) {
    process.stdout.write(JSON.stringify(msg) + '\n')
  }

  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let req
    try { req = JSON.parse(trimmed) } catch { return }
    const id = req.id
    const method = req.method
    if (method === 'notifications/initialized' || id === undefined) return

    try {
      if (method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id,
          result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO },
        })
        return
      }
      if (method === 'tools/list') {
        send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
        return
      }
      if (method === 'tools/call') {
        const res = await handleToolCall(req.params?.name, req.params?.arguments || {})
        send({ jsonrpc: '2.0', id, result: res })
        return
      }
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
    } catch (err) {
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(err?.message || err) } })
    }
  })
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'))) {
  startStdioServer()
}
