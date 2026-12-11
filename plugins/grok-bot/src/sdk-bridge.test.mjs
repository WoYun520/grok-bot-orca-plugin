import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, existsSync, symlinkSync, writeFileSync } from 'node:fs'
const readFileSyncUtf8 = (p) => readFileSync(p, 'utf8')
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { assert, test } from 'orca/testing'
import { createMcpHandler, defaultSdkLoader } from './mcp-server.mjs'
import {
  BRIDGE_HANDLE_NAME,
  createBridgeRequestHandler,
  createSdkBridgeClient,
  helloProof,
  isLoopbackAddress,
  readBridgeHandle,
  startSdkBridge,
} from './sdk-bridge.mjs'

// A stand-in listener for client tests: answers /hello with the right proof
// (unless told to lie) and hands every other request to `handler`.
function standInServer(token, handler, { lie = false } = {}) {
  const seenAuth = []
  const server = http.createServer(async (req, res) => {
    seenAuth.push(req.headers.authorization || null)
    if (req.url === '/hello') {
      let raw = ''
      for await (const c of req) raw += c
      const { nonce } = JSON.parse(raw)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, result: { protocol: 1, proof: lie ? 'f'.repeat(64) : helloProof(token, nonce) } }))
      return
    }
    handler(req, res)
  })
  return { server, seenAuth, listen: () => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port))) }
}

function tempDir() {
  return mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'grok-bridge-'))
}

function fakeSdkClient() {
  const calls = []
  return {
    calls,
    async getMe() {
      calls.push(['getMe'])
      return { authId: 'auth-1', email: 'x@example.test' }
    },
    async listBots(args) {
      calls.push(['listBots', args])
      return { bots: [{ id: 'bot-1', name: 'Alpha Bot', description: 'main', sessionId: '' }] }
    },
    async listAgentStatuses(ids) {
      calls.push(['listAgentStatuses', ids])
      return { statuses: ids.map((agentId) => ({ agentId, isRunning: false })) }
    },
    async listTranscript(args) {
      calls.push(['listTranscript', args])
      return { generation: 1, entries: [{ seq: '3', entryId: 'e3', body: { kind: 'send-message', message: { type: 'text', content: 'hi' } } }] }
    },
    async sendMessage(args) {
      calls.push(['sendMessage', args])
      if (args.text === 'boom') {
        throw Object.assign(new Error('RPC_FAILED'), { code: 'RPC_FAILED', httpStatus: 503 })
      }
      return { botId: args.botId, messageId: 'm1', delivery: 'accepted-box', dispatched: true }
    },
    async listAgentFiles(args) {
      calls.push(['listAgentFiles', args])
      return { files: [{ name: 'a.md' }], nextPageToken: '' }
    },
    async listAgentSkills(botId) {
      calls.push(['listAgentSkills', botId])
      return { skills: [{ id: 's1', name: 'Review', botId }] }
    },
    async *watchBot({ botId, signal }) {
      calls.push(['watchBot', botId])
      yield { type: 'connected', id: 'c0', data: {} }
      yield { type: 'message', id: 'm-1', data: { replay: false, text: 'hello from bot', entryId: 'e9' } }
      // Stay open until the client goes away, so abort propagation is observable.
      await new Promise((resolve) => {
        if (signal?.aborted) return resolve()
        signal?.addEventListener('abort', resolve, { once: true })
        setTimeout(resolve, 3000)
      })
      calls.push(['watchBot.ended', Boolean(signal?.aborted)])
    },
  }
}

// Drives the handler with a hand-made request/response pair, which is the only
// way to present a non-loopback remote address to a server bound to 127.0.0.1.
function fakeRequest({ remoteAddress, authorization, method = 'POST', url = '/call', body = '{}' }) {
  const req = Readable.from([Buffer.from(body)])
  req.method = method
  req.url = url
  req.headers = authorization ? { authorization } : {}
  req.socket = { remoteAddress }
  req.destroy = () => {}
  const res = {
    statusCode: 0,
    headers: null,
    body: '',
    headersSent: false,
    writableEnded: false,
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = headers
      this.headersSent = true
    },
    write(chunk) {
      this.body += chunk
      return true
    },
    end(chunk) {
      if (chunk) this.body += chunk
      this.writableEnded = true
    },
    on() {},
    once() {},
  }
  return { req, res }
}

test('bridge handler: loopback-only, token-only, whitelist-only', async () => {
  const token = 'tok_' + 'a'.repeat(40)
  const client = fakeSdkClient()
  const handle = createBridgeRequestHandler({ token, getClient: async () => client })
  const call = async (opts) => {
    const { req, res } = fakeRequest(opts)
    await handle(req, res)
    return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null }
  }
  const auth = `Bearer ${token}`
  const goodBody = JSON.stringify({ method: 'listBots', args: {} })

  const lan = await call({ remoteAddress: '10.0.0.5', authorization: auth, body: goodBody })
  assert.equal(lan.status, 403, 'a non-loopback peer is refused before the token is even looked at')
  const v6 = await call({ remoteAddress: 'fe80::1', authorization: auth, body: goodBody })
  assert.equal(v6.status, 403)

  const noToken = await call({ remoteAddress: '127.0.0.1', body: goodBody })
  assert.equal(noToken.status, 401)
  const wrongToken = await call({ remoteAddress: '127.0.0.1', authorization: 'Bearer ' + 'b'.repeat(44), body: goodBody })
  assert.equal(wrongToken.status, 401)
  const prefixToken = await call({ remoteAddress: '127.0.0.1', authorization: auth.slice(0, -1), body: goodBody })
  assert.equal(prefixToken.status, 401)
  assert.equal(client.calls.length, 0, 'no SDK call without a valid token')

  const ok = await call({ remoteAddress: '::ffff:127.0.0.1', authorization: auth, body: goodBody })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.ok, true)
  assert.equal(ok.json.result.bots[0].id, 'bot-1')

  const unknown = await call({ remoteAddress: '127.0.0.1', authorization: auth, body: JSON.stringify({ method: 'deleteBot', args: { botId: 'bot-1' } }) })
  assert.equal(unknown.status, 400)
  assert.equal(unknown.json.code, 'UNKNOWN_METHOD')
  const proto = await call({ remoteAddress: '127.0.0.1', authorization: auth, body: JSON.stringify({ method: 'constructor', args: {} }) })
  assert.equal(proto.status, 400, 'prototype names are not SDK methods')
  const badJson = await call({ remoteAddress: '127.0.0.1', authorization: auth, body: '{not json' })
  assert.equal(badJson.status, 400)
  const wrongVerb = await call({ remoteAddress: '127.0.0.1', authorization: auth, method: 'GET', url: '/call', body: '' })
  assert.equal(wrongVerb.status, 404)
  const wrongPath = await call({ remoteAddress: '127.0.0.1', authorization: auth, url: '/admin', body: goodBody })
  assert.equal(wrongPath.status, 404)

  const sdkErr = await call({ remoteAddress: '127.0.0.1', authorization: auth, body: JSON.stringify({ method: 'sendMessage', args: { botId: 'bot-1', text: 'boom' } }) })
  assert.equal(sdkErr.status, 200)
  assert.equal(sdkErr.json.ok, false)
  assert.equal(sdkErr.json.code, 'RPC_FAILED')
  assert.equal(sdkErr.json.httpStatus, 503)

  const loggedOut = createBridgeRequestHandler({ token, getClient: async () => null })
  const { req, res } = fakeRequest({ remoteAddress: '127.0.0.1', authorization: auth, body: goodBody })
  await loggedOut(req, res)
  assert.equal(JSON.parse(res.body).code, 'SDK_NOT_LOGGED_IN')
  const { req: sreq, res: sres } = fakeRequest({ remoteAddress: '127.0.0.1', authorization: auth, body: JSON.stringify({ method: 'status' }) })
  await loggedOut(sreq, sres)
  assert.deepEqual(JSON.parse(sres.body), { ok: true, result: { protocol: 1, loggedIn: false } })

  for (const a of ['127.0.0.1', '127.3.2.1', '::1', '::ffff:127.0.0.1']) assert.equal(isLoopbackAddress(a), true, a)
  for (const a of ['', '0.0.0.0', '192.168.1.2', '::ffff:10.0.0.1', '1270.0.0.1', undefined]) assert.equal(isLoopbackAddress(a), false, String(a))
})

test('bridge server + client: handle file 0600, SDK calls and watch stream proxied, bad token refused, close removes the handle', async () => {
  const dir = tempDir()
  const client = fakeSdkClient()
  const logs = []
  const bridge = await startSdkBridge({ handleDir: dir, getClient: async () => client, log: (m) => logs.push(m) })
  try {
    const handlePath = join(dir, BRIDGE_HANDLE_NAME)
    assert.equal(bridge.handlePath, handlePath)
    const mode = statSync(handlePath).mode & 0o777
    if (process.platform !== 'win32') assert.equal(mode, 0o600, 'handle file is private to the user')
    const handle = await readBridgeHandle(dir)
    assert.equal(handle.port, bridge.port)
    assert.equal(handle.token, bridge.token)
    assert.equal(handle.pid, process.pid)
    assert.equal(JSON.stringify(handle).includes('accessToken'), false, 'the handle never carries OAuth material')

    const remote = createSdkBridgeClient(handle)
    assert.deepEqual(await remote.status(), { protocol: 1, loggedIn: true })
    const bots = await remote.listBots()
    assert.equal(bots.bots[0].name, 'Alpha Bot')
    const statuses = await remote.listAgentStatuses(['bot-1'])
    assert.equal(statuses.statuses[0].agentId, 'bot-1')
    const tr = await remote.listTranscript({ botId: 'bot-1', sessionId: '', limit: 1 })
    assert.equal(tr.entries[0].seq, '3')
    const sent = await remote.sendMessage({ botId: 'bot-1', sessionId: '', text: 'hi' })
    assert.equal(sent.messageId, 'm1')
    const skills = await remote.listAgentSkills('bot-1')
    assert.equal(skills.skills[0].botId, 'bot-1')
    const files = await remote.listAgentFiles({ botId: 'bot-1' })
    assert.equal(files.files[0].name, 'a.md')
    await assert.rejects(() => remote.sendMessage({ botId: 'bot-1', text: 'boom' }), (err) => err.code === 'RPC_FAILED' && err.httpStatus === 503)

    // Streaming: events arrive one by one, and aborting the client aborts the worker-side watch.
    const ac = new AbortController()
    const seen = []
    for await (const ev of remote.watchBot({ botId: 'bot-1', sessionId: '', signal: ac.signal })) {
      seen.push(ev.type)
      if (ev.type === 'message') {
        assert.equal(ev.data.text, 'hello from bot')
        ac.abort()
      }
    }
    assert.deepEqual(seen, ['connected', 'message'])
    for (let i = 0; i < 50 && !client.calls.some((c) => c[0] === 'watchBot.ended'); i++) await new Promise((r) => setTimeout(r, 20))
    const ended = client.calls.find((c) => c[0] === 'watchBot.ended')
    assert.deepEqual(ended, ['watchBot.ended', true], 'the worker-side generator saw the abort')

    // A client with a stale or forged token: the server's proof does not
    // verify against it, so the client stops before sending it; no SDK call.
    const before = client.calls.length
    const forged = createSdkBridgeClient({ ...handle, token: 'z'.repeat(43) })
    await assert.rejects(() => forged.listBots(), (err) => err.code === 'BRIDGE_UNVERIFIED')
    assert.equal(client.calls.length, before)
    forged.close()

    // Raw HTTP without any header is refused too.
    const raw = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: bridge.port, method: 'POST', path: '/call' }, (res) => resolve(res.statusCode))
      req.end('{"method":"listBots","args":{}}')
    })
    assert.equal(raw, 401)
    remote.close()
  } finally {
    await bridge.close()
  }
  assert.equal(existsSync(join(dir, BRIDGE_HANDLE_NAME)), false, 'close() removes the handle')
  assert.equal(await readBridgeHandle(dir), null)
  const gone = createSdkBridgeClient({ port: bridge.port, token: bridge.token })
  await assert.rejects(() => gone.listBots(), (err) => err.code === 'BRIDGE_UNAVAILABLE')
  gone.close()
  rmSync(dir, { recursive: true, force: true })
})

test('readBridgeHandle ignores malformed handles and ones left by a dead process', async () => {
  const dir = tempDir()
  try {
    assert.equal(await readBridgeHandle(dir), null)
    writeFileSync(join(dir, BRIDGE_HANDLE_NAME), 'not json', { mode: 0o600 })
    assert.equal(await readBridgeHandle(dir), null)
    writeFileSync(join(dir, BRIDGE_HANDLE_NAME), JSON.stringify({ protocol: 1, port: 1, token: 'short', pid: process.pid }), { mode: 0o600 })
    assert.equal(await readBridgeHandle(dir), null, 'a short token is refused')
    writeFileSync(join(dir, BRIDGE_HANDLE_NAME), JSON.stringify({ protocol: 1, port: 70000, token: 'x'.repeat(43), pid: process.pid }), { mode: 0o600 })
    assert.equal(await readBridgeHandle(dir), null, 'an impossible port is refused')
    writeFileSync(join(dir, BRIDGE_HANDLE_NAME), JSON.stringify({ protocol: 1, port: 4321, token: 'x'.repeat(43), pid: 2147483647 }), { mode: 0o600 })
    assert.equal(await readBridgeHandle(dir), null, 'a handle whose worker is gone is stale')
    writeFileSync(join(dir, BRIDGE_HANDLE_NAME), JSON.stringify({ protocol: 1, port: 4321, token: 'x'.repeat(43), pid: process.pid }), { mode: 0o600 })
    const ok = await readBridgeHandle(dir)
    assert.equal(ok.port, 4321)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MCP server reaches the worker SDK session through the bridge and falls back when it is gone', async () => {
  const dir = tempDir()
  const client = fakeSdkClient()
  const bridge = await startSdkBridge({ handleDir: dir, getClient: async () => client })
  const offline = async () => ({ ok: false, code: 'APP_NOT_RUNNING' })
  try {
    const loader = () => defaultSdkLoader({ handleDir: dir, recheckMs: 0 })
    const handle = createMcpHandler(offline, { pollMs: 10 }, loader, { cliAvailable: () => false })
    const call = async (name, args) => JSON.parse((await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).result.content[0].text)
    const list = await call('list_grok_bots', {})
    assert.equal(list.engine, 'sdk')
    assert.equal(list.bots[0].id, 'bot-1')
    const ask = await call('ask_grok_bot', { bot: 'Alpha Bot', message: 'hi', timeoutSec: 5 })
    assert.equal(ask.ok, true)
    assert.equal(ask.replyText, 'hello from bot')
    assert.equal(client.calls.some((c) => c[0] === 'sendMessage'), true, 'the SDK call ran inside the "worker"')
    const skills = await call('list_grok_bot_skills', { bot: 'Alpha Bot' })
    assert.equal(skills.skills[0].name, 'Review')
  } finally {
    await bridge.close()
  }
  // Worker gone: the loader sees no handle and the server reports the login hint instead of a token.
  const loader2 = () => defaultSdkLoader({ handleDir: dir, recheckMs: 0 })
  const handle2 = createMcpHandler(offline, { pollMs: 10 }, loader2, { cliAvailable: () => false })
  const res = await handle2({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_grok_bots', arguments: { refresh: true } } })
  assert.equal(res.result.isError, true)
  assert.ok(/GBA unavailable/.test(res.result.content[0].text))

  // A roster cached while the bridge was up is dropped, not reused, once the loader says the session is gone.
  const client3 = fakeSdkClient()
  const bridge3 = await startSdkBridge({ handleDir: dir, getClient: async () => client3 })
  const handle3 = createMcpHandler(offline, { pollMs: 10 }, () => defaultSdkLoader({ handleDir: dir, recheckMs: 0 }), { cliAvailable: () => false })
  const ok3 = await handle3({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_grok_bots', arguments: {} } })
  assert.equal(JSON.parse(ok3.result.content[0].text).engine, 'sdk')
  await bridge3.close()
  const gone3 = await handle3({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'ask_grok_bot', arguments: { bot: 'Alpha Bot', message: 'hi' } } })
  assert.equal(gone3.result.isError, true, 'no call goes to the old port with the old token')
  assert.equal(client3.calls.some((c) => c[0] === 'sendMessage'), false)
  rmSync(dir, { recursive: true, force: true })
})

test('handle file: a planted symlink or stale file at the handle path is replaced, never followed; a readable handle is ignored by the reader', async () => {
  const dir = tempDir()
  const victim = join(dir, 'victim.txt')
  writeFileSync(victim, 'untouched')
  symlinkSync(victim, join(dir, BRIDGE_HANDLE_NAME))
  const bridge = await startSdkBridge({ handleDir: dir, getClient: async () => fakeSdkClient() })
  try {
    assert.equal(lstatSync(join(dir, BRIDGE_HANDLE_NAME)).isSymbolicLink(), false, 'the symlink was replaced by a real file')
    assert.equal(readFileSyncUtf8(victim), 'untouched', 'the symlink target was not written through')
    if (process.platform !== 'win32') {
      assert.equal(statSync(join(dir, BRIDGE_HANDLE_NAME)).mode & 0o777, 0o600)
      assert.equal(statSync(dir).mode & 0o077, 0, 'the handle directory is private')
      chmodSync(join(dir, BRIDGE_HANDLE_NAME), 0o644)
      assert.equal(await readBridgeHandle(dir), null, 'a handle readable by others is not trusted')
      chmodSync(join(dir, BRIDGE_HANDLE_NAME), 0o600)
      assert.ok(await readBridgeHandle(dir))
    }
  } finally {
    await bridge.close()
  }
  // A handle without a pid is not accepted.
  writeFileSync(join(dir, BRIDGE_HANDLE_NAME), JSON.stringify({ protocol: 1, port: 4321, token: 'x'.repeat(43) }), { mode: 0o600 })
  assert.equal(await readBridgeHandle(dir), null)
  rmSync(dir, { recursive: true, force: true })
})

test('handle directory readable by others: the bridge tightens it to 0700 or refuses to start', async () => {
  if (process.platform === 'win32') return
  const dir = tempDir()
  chmodSync(dir, 0o755)
  const bridge = await startSdkBridge({ handleDir: dir, getClient: async () => fakeSdkClient() })
  try {
    assert.equal(statSync(dir).mode & 0o077, 0, 'tightened to 0700 before publishing the token')
  } finally {
    await bridge.close()
  }
  rmSync(dir, { recursive: true, force: true })
})

test('watch stream: multi-byte characters split across TCP chunks survive, and a JSON refusal on /watch surfaces as an error', async () => {
  // A stand-in bridge server that writes one event split in the middle of a 3-byte UTF-8 sequence.
  const text = '中文回复 ✓'
  const line = Buffer.from(JSON.stringify({ type: 'message', id: 'm', data: { replay: false, text } }) + '\n')
  const cut = line.indexOf(Buffer.from('文')) + 1 // inside the bytes of 文
  const token = 'x'.repeat(43)
  // The second event has no trailing newline: the tail at EOF must still be delivered.
  const tail = Buffer.from(JSON.stringify({ type: 'message', id: 'm2', data: { replay: false, text: '尾行' } }))
  const stand = standInServer(token, (req, res) => {
    if (req.url === '/watch') {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' })
      res.write(line.subarray(0, cut))
      setTimeout(() => {
        res.write(line.subarray(cut))
        res.write(tail)
        res.end()
      }, 30)
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, code: 'SDK_NOT_LOGGED_IN', message: 'nope' }))
  })
  const port = await stand.listen()
  try {
    const client = createSdkBridgeClient({ port, token, pid: process.pid })
    const seen = []
    for await (const ev of client.watchBot({ botId: 'b' })) seen.push(ev)
    assert.equal(seen.length, 2)
    assert.equal(seen[0].data.text, text)
    assert.equal(seen[1].data.text, '尾行')
    client.close()
  } finally {
    stand.server.close()
  }
  const refusing = standInServer(token, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, code: 'SDK_NOT_LOGGED_IN', message: 'nope' }))
  })
  const port2 = await refusing.listen()
  try {
    const client = createSdkBridgeClient({ port: port2, token, pid: process.pid })
    await assert.rejects(async () => {
      for await (const _ of client.watchBot({ botId: 'b' })) void _
    }, (err) => err.code === 'SDK_NOT_LOGGED_IN')
    client.close()
  } finally {
    refusing.server.close()
  }
})

test('the client sends the token only to a listener that proves it knows it; an impostor on the port never sees the bearer', async () => {
  const token = 'x'.repeat(43)
  const impostor = standInServer(token, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, result: { bots: [] } }))
  }, { lie: true })
  const port = await impostor.listen()
  try {
    const client = createSdkBridgeClient({ port, token, pid: process.pid })
    await assert.rejects(() => client.listBots(), (err) => err.code === 'BRIDGE_UNVERIFIED')
    await assert.rejects(async () => {
      for await (const _ of client.watchBot({ botId: 'b' })) void _
    }, (err) => err.code === 'BRIDGE_UNVERIFIED')
    assert.deepEqual(impostor.seenAuth, [null, null], 'only unauthenticated /hello requests reached the impostor')
    client.close()
  } finally {
    impostor.server.close()
  }
  // The real handler answers /hello with the proof and refuses malformed nonces; loopback-only still applies.
  const handle = createBridgeRequestHandler({ token, getClient: async () => fakeSdkClient() })
  const nonce = 'ab'.repeat(32)
  const { req, res } = fakeRequest({ remoteAddress: '127.0.0.1', url: '/hello', body: JSON.stringify({ nonce }) })
  await handle(req, res)
  assert.equal(res.statusCode, 200)
  assert.equal(JSON.parse(res.body).result.proof, helloProof(token, nonce))
  const bad = fakeRequest({ remoteAddress: '127.0.0.1', url: '/hello', body: JSON.stringify({ nonce: 'short' }) })
  await handle(bad.req, bad.res)
  assert.equal(bad.res.statusCode, 400)
  const lan = fakeRequest({ remoteAddress: '10.1.1.1', url: '/hello', body: JSON.stringify({ nonce }) })
  await handle(lan.req, lan.res)
  assert.equal(lan.res.statusCode, 403)
})

test('watch streams are capped per bridge; a refused extra watch is a JSON envelope the client surfaces', async () => {
  const dir = tempDir()
  const client = fakeSdkClient()
  const bridge = await startSdkBridge({ handleDir: dir, getClient: async () => client, maxWatches: 1 })
  try {
    const remote = createSdkBridgeClient(await readBridgeHandle(dir))
    const ac = new AbortController()
    const first = remote.watchBot({ botId: 'bot-1', sessionId: '', signal: ac.signal })
    const ev = await first.next() // stream open and one event received
    assert.equal(ev.value.type, 'connected')
    await assert.rejects(async () => {
      for await (const _ of remote.watchBot({ botId: 'bot-1', sessionId: '' })) void _
    }, (err) => err.code === 'TOO_MANY_WATCHES')
    ac.abort()
    await first.return()
    remote.close()
  } finally {
    await bridge.close()
  }
  rmSync(dir, { recursive: true, force: true })
})

