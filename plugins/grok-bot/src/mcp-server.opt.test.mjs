import http from 'node:http'
import { assert, test } from 'orca/testing'
import { createMcpHandler } from './mcp-server.mjs'
import { keepAliveFetch } from './keepalive-fetch.mjs'

function mockSdkFactory() {
  const calls = { listBots: 0, listTranscript: 0, sendMessage: 0, watchBot: 0 }
  const sdk = {
    calls,
    async listBots() {
      calls.listBots++
      return { bots: [{ id: 'bot-a', name: 'Alpha', description: 'x'.repeat(200), sessionId: '' }, { id: 'bot-b', name: 'Beta', description: '', sessionId: '' }] }
    },
    async listTranscript({ limit }) {
      calls.listTranscript++
      const entries = []
      for (let i = 12; i >= 1 && entries.length < limit; i--) {
        entries.push({ seq: String(i), entryId: `e${i}`, body: i % 2 ? { kind: 'send-message', message: { type: 'text', content: `reply ${i} ` + 'y'.repeat(50) } } : { kind: 'message', role: 'user', content: `ask ${i}` } })
      }
      return { generation: 1, entries }
    },
    async sendMessage() {
      calls.sendMessage++
      return { messageId: 'm1', delivery: 'accepted-box', dispatched: true }
    },
    async *watchBot() {
      calls.watchBot++
      yield { type: 'connected', data: {} }
      yield { type: 'message', id: 'c1', data: { replay: false, text: 'hello from bot', entryId: 'e99' } }
    },
  }
  return sdk
}

test('roster is cached across calls and refreshed once on an unknown name', async () => {
  const sdk = mockSdkFactory()
  let statusCalls = 0
  const runner = async (args) => {
    if (args[0] === 'status') {
      statusCalls++
      return { ok: true, data: { ok: true, result: { connected: true, accounts: [{ account: { id: 'acct' }, runtime: { mainAgentId: 'bot-a', pinnedAgentIds: [] } }] } } }
    }
    return { ok: false, code: 'UNEXPECTED' }
  }
  const handle = createMcpHandler(runner, { pollMs: 10 }, async () => sdk)
  const call = (name, args) => handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  await call('list_grok_bots', {})
  await call('ask_grok_bot', { bot: 'Alpha', message: 'hi' })
  await call('ask_grok_bot', { bot: 'bot-b', message: 'hi' })
  await call('get_grok_bot_history', { bot: 'Beta', limit: 5 })
  assert.equal(sdk.calls.listBots, 1, 'one roster RPC for four tool calls')
  assert.equal(statusCalls, 1, 'one GBA status spawn for four tool calls')
  const miss = await call('ask_grok_bot', { bot: 'Nope', message: 'hi' })
  assert.equal(miss.result.isError, true)
  assert.equal(sdk.calls.listBots, 2, 'unknown name forces exactly one refresh')
  await call('list_grok_bots', { refresh: true })
  assert.equal(sdk.calls.listBots, 3)
})

test('compact output by default, verbose on request, afterSeq and maxChars honoured', async () => {
  const sdk = mockSdkFactory()
  const handle = createMcpHandler(async () => ({ ok: false, code: 'APP_NOT_RUNNING' }), { pollMs: 10 }, async () => sdk)
  const call = async (name, args) => JSON.parse((await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).result.content[0].text)
  const list = await call('list_grok_bots', {})
  assert.equal(list.bots[0].desc.length <= 95, true, 'descriptions clipped to ~80 chars')
  assert.equal('pinned' in list.bots[1], false, 'false flags omitted')
  const listV = await call('list_grok_bots', { verbose: true })
  assert.equal(listV.bots[0].description.length, 200)
  assert.equal(typeof listV.bots[0].accountId, 'string')

  const ask = await call('ask_grok_bot', { bot: 'Alpha', message: 'hi' })
  assert.deepEqual(Object.keys(ask).sort(), ['bot', 'ok', 'replyText'])
  assert.equal(ask.replyText, 'hello from bot')
  const askV = await call('ask_grok_bot', { bot: 'Alpha', message: 'hi', verbose: true })
  assert.equal(askV.engine, 'sdk')
  assert.equal(askV.replies.length, 1)

  const hist = await call('get_grok_bot_history', { bot: 'Alpha', limit: 10, maxChars: 20 })
  assert.equal(hist.lastSeq, '12')
  assert.equal(hist.messages.length, 10)
  assert.ok(hist.messages.every((m) => !('entryId' in m) && !('timestampMs' in m)))
  assert.ok(hist.messages.some((m) => m.text.includes('…[+')), 'long texts clipped with a marker')
  const inc = await call('get_grok_bot_history', { bot: 'Alpha', limit: 10, afterSeq: '12' })
  assert.equal(inc.messages.length, 0, 'nothing newer than lastSeq')
  const inc2 = await call('get_grok_bot_history', { bot: 'Alpha', limit: 10, afterSeq: '10' })
  assert.deepEqual(inc2.messages.map((m) => m.seq), ['11', '12'])
})

test('GBA path: no CLI on the machine never spawns, polls back off after the fast window', async () => {
  const spawned = []
  const runner = async (args) => {
    spawned.push(args[0] + ' ' + (args[1] || ''))
    if (args[0] === 'status') return { ok: true, data: { ok: true, result: { connected: true, accounts: [{ account: { id: 'acct' }, runtime: {} }] } } }
    if (args[0] === 'bots') return { ok: true, data: { ok: true, result: { bots: [{ id: 'b1', name: 'One', accountId: 'acct' }] } } }
    if (args[0] === 'send') return { ok: true, data: { ok: true, result: { receipt: { id: 'r1', status: 'sent', replies: [] } } } }
    if (args[0] === 'inbox') return { ok: true, data: { ok: true, result: { receipt: { id: 'r1', status: 'sent', replies: spawned.filter((s) => s.startsWith('inbox')).length >= 6 ? [{ id: 'x', text: 'done' }] : [] } } } }
    return { ok: false }
  }
  const handle = createMcpHandler(runner, { pollMs: 10, fastWindowMs: 30, maxPollMs: 40 }, async () => null)
  const t0 = Date.now()
  const res = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask_grok_bot', arguments: { bot: 'One', message: 'x', timeoutSec: 5 } } })
  const parsed = JSON.parse(res.result.content[0].text)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.replyText, 'done')
  assert.equal(spawned.filter((s) => s.startsWith('inbox')).length, 6)
  assert.ok(Date.now() - t0 < 2000)

  const noCli = createMcpHandler(runner, { pollMs: 10 }, async () => null, { cliAvailable: () => false })
  const before = spawned.length
  const r2 = await noCli({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_grok_bots', arguments: {} } })
  assert.equal(r2.result.isError, true)
  assert.equal(spawned.length, before, 'no spawn attempted when the CLI is known to be absent')
})

test('keepAliveFetch reuses one TCP connection across spaced requests and streams bodies', async () => {
  let connections = 0
  const server = http.createServer((req, res) => {
    if (req.url === '/stream') {
      res.setHeader('content-type', 'application/connect+json')
      res.write('a')
      setTimeout(() => res.end('b'), 30)
      return
    }
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ echo: body, method: req.method }))
    })
  })
  server.keepAliveTimeout = 10000
  server.on('connection', () => connections++)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    for (let i = 0; i < 3; i++) {
      const r = await keepAliveFetch(`${base}/rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ i }), redirect: 'error', signal: AbortSignal.timeout(2000) })
      assert.equal(r.ok, true)
      assert.equal(r.status, 200)
      assert.equal(r.headers.get('content-type'), 'application/json')
      assert.deepEqual(JSON.parse(await r.text()), { echo: JSON.stringify({ i }), method: 'POST' })
      await new Promise((r2) => setTimeout(r2, 120))
    }
    assert.equal(connections, 1, 'three spaced requests share one socket')
    const s = await keepAliveFetch(`${base}/stream`, { method: 'POST', body: '' })
    const reader = s.body.getReader()
    let got = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      got += Buffer.from(value).toString()
    }
    assert.equal(got, 'ab')
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
})
