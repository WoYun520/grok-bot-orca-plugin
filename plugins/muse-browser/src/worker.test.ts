import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { cleanMuseText, type MuseBridge } from './muse-bridge.mjs'
import { createMcpHandler } from './mcp-server.mjs'
import { isSafeDirectOpenExtension, registerWorkerHandlers, type OrcaCliRunner } from './worker'

function createFakeBridge(): MuseBridge {
  const sessions = [
    {
      sessionId: 'sess-main',
      title: 'Main chat',
      isPrimary: true,
      pinned: false,
      archived: false,
      status: 'completed',
      snippet: '欢迎来到主对话',
      unreadCount: 0,
      createdAt: 1700000000000,
      updatedAt: 1700000100000,
      canSendMessages: true,
    },
    {
      sessionId: 'sess-video',
      title: 'Replicate viral videos with Meta Muse',
      isPrimary: false,
      pinned: false,
      archived: false,
      status: 'completed',
      snippet: '视频复刻质检结果',
      unreadCount: 0,
      createdAt: 1700000050000,
      updatedAt: 1700000200000,
      canSendMessages: true,
    },
  ]
  const historyMap: Record<string, any[]> = {
    'sess-main': [
      { id: 'u1', role: 'user', content: '你好 Muse', createdAt: '2026-12-08T00:00:00Z', isStreaming: false },
      { id: 'a1', role: 'assistant', content: '你好！有什么可以帮你？', createdAt: '2026-12-08T00:00:05Z', isStreaming: false },
    ],
    'sess-video': [
      { id: 'u2', role: 'user', content: '复刻视频', createdAt: '2026-12-08T00:01:00Z', isStreaming: false },
      { id: 'a2', role: 'assistant', content: '已完成首帧与质检。', createdAt: '2026-12-08T00:01:10Z', isStreaming: false },
    ],
  }
  let pref: 'auto' | 'chrome' | 'headless' = 'auto'
  return {
    getEnginePref() { return pref },
    setEnginePref(next) { pref = next },
    async checkStatus() {
      return { connected: true, needsLogin: false, enginePref: pref, activeEngine: pref === 'headless' ? 'headless' : 'chrome', error: null, tabId: 'TAB-1', url: 'https://muse.ai/' }
    },
    async listSessions() {
      return { connected: true, needsLogin: false, enginePref: pref, activeEngine: pref === 'headless' ? 'headless' : 'chrome', error: null, sessions }
    },
    async readHistory({ sessionId, isPrimary }) {
      return {
        sessionId,
        isPrimary: Boolean(isPrimary),
        messages: historyMap[sessionId] || [],
        source: 'cache',
      }
    },
    async syncSnapshot(opts) {
      const sid = opts?.sessionId || 'sess-main'
      return {
        connected: true,
        needsLogin: false,
        enginePref: pref,
        activeEngine: pref === 'headless' ? 'headless' : 'chrome',
        error: null,
        sessions,
        sessionId: sid,
        isPrimary: Boolean(opts?.isPrimary),
        messages: historyMap[sid] || [],
        isGenerating: false,
        transcriptStale: false,
      }
    },
    async extractBlobToFile({ destPath }) {
      const sample = Buffer.alloc(90 * 1024, 0x55)
      await writeFile(destPath, sample)
      return { ok: true, size: sample.length, mimeType: 'video/mp4' }
    },
    async readSandboxFile({ sandboxPath, destPath }) {
      const body = `# Prompt for ${sandboxPath}\n详细提示词正文`
      await writeFile(destPath, body, 'utf8')
      return { ok: true, size: Buffer.byteLength(body, 'utf8'), resolvedPath: sandboxPath }
    },
    async sendMessage({ sessionId, newChat, text, onProgress }) {
      const targetId = newChat ? 'sess-new-1' : (sessionId || 'sess-main')
      onProgress?.({ sessionId: targetId, text: '正在思考…', isStreaming: true })
      const reply = `Muse 收到：${text}`
      onProgress?.({ sessionId: targetId, text: reply, isStreaming: false })
      const msgs = [
        ...(historyMap[targetId] || []),
        { id: 'u-new', role: 'user' as const, content: text, createdAt: '2026-12-08T00:05:00Z', isStreaming: false },
        { id: 'a-new', role: 'assistant' as const, content: reply, createdAt: '2026-12-08T00:05:03Z', isStreaming: false },
      ]
      historyMap[targetId] = msgs
      return { ok: true, sessionId: targetId, reply, messages: msgs }
    },
    async startLogin(opts) {
      opts?.onLoggedIn?.()
      return { ok: true }
    },
    async stopEngine() {
      return { ok: true }
    },
  }
}

test('cleanMuseText replaces hatch widget tags cleanly', () => {
  const cleaned = cleanMuseText('正文内容\n\n[[hatch_widget:widget-123]]\n\n结尾')
  assert.ok(cleaned.includes('[Muse 交互卡片]'))
  assert.ok(!cleaned.includes('[[hatch_widget'))
})

test('muse.bootstrap restores selected session, muse.send streams progress and notifies', async () => {
  const host = mockHost({
    storage: { selectedSessionId: 'sess-video' },
    results: {
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true },
    },
  })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, { bridge: createFakeBridge(), writeMcpPointer: false })
    },
  }
  const worker = await mountWorker(mod, { host })

  const boot: any = await worker.request('muse.bootstrap', {})
  assert.deepEqual(worker.refusals, [])
  assert.equal(boot.connected, true)
  assert.equal(boot.enginePref, 'auto')
  assert.equal(boot.activeEngine, 'chrome')
  assert.equal(boot.selectedSessionId, 'sess-video')
  assert.equal(boot.messages.length, 2)

  const sw: any = await worker.request('muse.setEngine', { enginePref: 'headless' })
  assert.equal(sw.ok, true)
  assert.equal(sw.enginePref, 'headless')

  const sendRes: any = await worker.request('muse.send', {
    sessionId: 'sess-video',
    isPrimary: false,
    text: '把镜头放慢一点',
  })
  assert.equal(sendRes.ok, true)
  assert.equal(sendRes.reply, 'Muse 收到：把镜头放慢一点')
  assert.ok(worker.posts.some((p) => p.event === 'muse.stream' && (p.payload as any)?.done === true))
  assert.equal(host.callsOf('notifications.show').length, 1)
})

test('muse.startLogin triggers loginComplete panel event and notification after silent handoff', async () => {
  const host = mockHost({
    results: {
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true },
    },
  })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, { bridge: createFakeBridge(), writeMcpPointer: false })
    },
  }
  const worker = await mountWorker(mod, { host })
  const res: any = await worker.request('muse.startLogin', {})
  assert.equal(res.ok, true)
  assert.ok(worker.posts.some((p) => p.event === 'muse.loginComplete' && (p.payload as any)?.ok === true))
  assert.equal(host.callsOf('notifications.show').length, 1)
})

test('muse.openWorkbench and muse.dispatch route to terminal or new Orca chat', async () => {
  const cliCalls: string[][] = []
  const orcaCli: OrcaCliRunner = async (args) => {
    cliCalls.push(args)
    if (args[0] === 'plugin' && args[1] === 'list') {
      return { ok: true, data: { ok: true, result: { plugins: [{ pluginKey: 'local.muse-browser', status: 'running' }] } } }
    }
    return { ok: true, data: { ok: true } }
  }
  const host = mockHost({
    results: {
      'statusBar.update': { ok: true },
      'workspace.readContext': { workspaceId: 'ws-1', branch: 'main', displayName: 'Demo', terminals: [{ id: 't-2', title: 'Shell' }] },
      'workspace.list': { workspaces: [{ id: 'ws-1', kind: 'folder', name: 'Demo', path: '/tmp/demo', branch: 'main', hostId: 'local' }], truncated: false },
      'agents.list': { agents: [{ terminalId: 't-1', title: 'Antigravity', agent: 'antigravity', state: 'done', stateStartedAt: Date.now() }] },
      'terminal.sendText': { accepted: true },
    },
  })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, { bridge: createFakeBridge(), orcaCli, writeMcpPointer: false })
    },
  }
  const worker = await mountWorker(mod, { host })

  const wb: any = await worker.request('muse.openWorkbench', { sessionId: 'sess-video' })
  assert.equal(wb.ok, true)
  assert.ok(cliCalls.some((c) => c[0] === 'plugin' && c[2] === 'local.muse-browser' && c[3] === '--editor'))

  const targets: any = await worker.request('muse.targets', {})
  assert.equal(targets.workspaceId, 'ws-1')
  assert.equal(targets.terminals.length, 2)

  const termRes: any = await worker.request('muse.dispatch', { text: '方案 A', mode: 'terminal', terminalId: 't-1' })
  assert.equal(termRes.ok, true)

  const chatRes: any = await worker.request('muse.dispatch', { text: '方案 B', note: '按这个实现', mode: 'chat', workspacePath: '/tmp/demo' })
  assert.equal(chatRes.ok, true)
  assert.ok(cliCalls.some((c) => c[0] === 'agent' && c[1] === 'launch' && c.includes('path:/tmp/demo')))
})

test('MCP handler exposes muse_status, muse_list_chats, muse_read_chat, and muse_ask cleanly', async () => {
  const handle = createMcpHandler(createFakeBridge(), { disableMirasimMirror: true })

  const st: any = await handle('muse_status', {})
  assert.equal(st.isError, false)
  assert.equal(JSON.parse(st.content[0].text).connected, true)

  const list: any = await handle('muse_list_chats', { limit: 10 })
  assert.equal(JSON.parse(list.content[0].text).count, 2)

  const read: any = await handle('muse_read_chat', {})
  assert.equal(JSON.parse(read.content[0].text).sessionId, 'sess-main')

  const ask: any = await handle('muse_ask', { message: '测试联动提问', newChat: true })
  const askData = JSON.parse(ask.content[0].text)
  assert.equal(askData.sessionId, 'sess-new-1')
  assert.equal(askData.reply, 'Muse 收到：测试联动提问')
})

test('muse.prepareMedia and muse.readMediaChunk stream cached video in 36KB chunks without non-JSON fields', async () => {
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, { bridge: createFakeBridge(), writeMcpPointer: false })
    },
  }
  const worker = await mountWorker(mod, { host })

  const prep: any = await worker.request('muse.prepareMedia', {
    sessionId: 'sess-video',
    isPrimary: false,
    msgId: 'm-vid-1',
    mediaKey: 'm-vid-1::0',
    kind: 'video',
    label: 'demo.mp4',
    mimeType: 'video/mp4',
  })
  assert.equal(prep.ok, true)
  assert.ok(prep.cacheKey)
  assert.equal(prep.totalChunks, 3)

  let totalBytes = 0
  for (let i = 0; i < prep.totalChunks; i++) {
    const ch: any = await worker.request('muse.readMediaChunk', {
      cacheKey: prep.cacheKey,
      chunkIndex: i,
      chunkBytes: prep.chunkBytes,
    })
    totalBytes += Buffer.from(ch.base64, 'base64').length
  }
  assert.equal(totalBytes, 90 * 1024)
})

test('muse.readSandboxFile syncs Markdown and image files cleanly from Muse CVM', async () => {
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, { bridge: createFakeBridge(), writeMcpPointer: false })
    },
  }
  const worker = await mountWorker(mod, { host })

  const md: any = await worker.request('muse.readSandboxFile', {
    sandboxPath: 'sandbox://workspace/your_files/demo/prompt.md',
    label: '详细提示词',
  })
  assert.equal(md.ok, true)
  assert.equal(md.kind, 'markdown')
  assert.ok(md.text.includes('详细提示词正文'))
})

test('muse.sync returns lightweight live sessions and current messages for auto-sync without navigation', async () => {
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, { bridge: createFakeBridge(), writeMcpPointer: false })
    },
  }
  const worker = await mountWorker(mod, { host })

  const syncRes: any = await worker.request('muse.sync', { sessionId: 'sess-video', isPrimary: false })
  assert.deepEqual(worker.refusals, [])
  assert.equal(syncRes.connected, true)
  assert.equal(syncRes.activeEngine, 'chrome')
  assert.equal(syncRes.sessions.length, 2)
  assert.equal(syncRes.messages.length, 2)
  assert.equal(syncRes.isGenerating, false)
  assert.equal(syncRes.transcriptStale, false)
})

test('v0.7.0: muse_read_file confines downloads to dedicated directory and blocks arbitrary savePath/traversal; open allowlist blocks scripts', async () => {
  const dlDir = await mkdtemp(join(tmpdir(), 'muse-dl-test-'))
  try {
    const handle = createMcpHandler(createFakeBridge() as any, { disableMirasimMirror: true, downloadDir: dlDir })

    const blockedSavePath: any = await handle('muse_read_file', {
      sandboxPath: 'sandbox://workspace/demo/prompt.md',
      savePath: '/tmp/evil.sh',
    })
    assert.equal(blockedSavePath.isError, true)

    const blockedTraversal: any = await handle('muse_read_file', {
      sandboxPath: 'sandbox://workspace/demo/prompt.md',
      fileName: '../.zshrc',
    })
    assert.equal(blockedTraversal.isError, true)

    const okFile: any = await handle('muse_read_file', {
      sandboxPath: 'sandbox://workspace/demo/prompt.md',
      fileName: 'clean-prompt.md',
    })
    assert.equal(Boolean(okFile.isError), false)
    const parsed = JSON.parse(okFile.content[0].text)
    assert.equal(parsed.ok, true)
    assert.ok(parsed.savedPath.endsWith('/clean-prompt.md'))
    assert.ok(parsed.text.includes('详细提示词正文'))

    // Safe open extension allowlist
    assert.equal(isSafeDirectOpenExtension('/tmp/clip.mp4'), true)
    assert.equal(isSafeDirectOpenExtension('/tmp/shot.png'), true)
    assert.equal(isSafeDirectOpenExtension('/tmp/note.md'), true)
    assert.equal(isSafeDirectOpenExtension('/tmp/doc.pdf'), true)
    assert.equal(isSafeDirectOpenExtension('/tmp/run.command'), false)
    assert.equal(isSafeDirectOpenExtension('/tmp/run.sh'), false)
    assert.equal(isSafeDirectOpenExtension('/tmp/link.webloc'), false)
    assert.equal(isSafeDirectOpenExtension('/tmp/shell.terminal'), false)
  } finally {
    await rm(dlDir, { recursive: true, force: true })
  }
})
