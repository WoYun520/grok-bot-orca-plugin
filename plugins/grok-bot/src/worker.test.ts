import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { registerWorkerHandlers, type CliRunner, type OrcaCliRunner, type SdkManagerLike, type WorkerTiming } from './worker'
import { SdkSessionManager, startLocalSdkProxy, transcriptToReceipts, type SdkClientLike } from './sdk-adapter'

const FAST_TIMING: WorkerTiming = {
  waitTimeoutMs: 400,
  followupWatchMs: 40,
  fastPollMs: 10,
  mediumPollMs: 15,
  slowPollMs: 20,
}

const NO_SDK: SdkManagerLike = {
  async getClient() { return null },
  invalidate() {},
  startBrowserLogin() { return { loginUrl: 'https://example.test/login' } },
}

function createMockWorker(
  runner: CliRunner,
  opts: {
    storage?: Record<string, any>
    results?: Record<string, any>
    orcaCli?: OrcaCliRunner
    sdk?: SdkManagerLike
    launcher?: () => Promise<void>
  } = {}
) {
  const host = mockHost({
    storage: opts.storage || {},
    results: {
      'statusBar.update': { ok: true },
      'notifications.show': { delivered: true },
      ...(opts.results || {}),
    },
  })
  const defaultMockOrca: OrcaCliRunner = async () => ({ ok: false, code: 'MOCK_UNSET' })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(
        orca,
        runner,
        opts.launcher || (async () => {}),
        FAST_TIMING,
        opts.orcaCli || defaultMockOrca,
        opts.sdk || NO_SDK
      )
    },
  }
  return { host, mod }
}

test('bootstrap sorts main and pinned bots first and restores selection', async () => {
  const runner: CliRunner = async (args) => {
    if (args[0] === 'status') {
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            version: '0.1.5',
            connected: true,
            accounts: [
              {
                account: { id: 'acct-1', name: 'owner@test.com' },
                connected: true,
                checked: true,
                runtime: {
                  mainAgentId: 'bot-main',
                  pinnedAgentIds: ['bot-pin', 'bot-main'],
                  statuses: [{ agentId: 'bot-a' }, { agentId: 'bot-pin' }, { agentId: 'bot-main' }],
                },
              },
            ],
          },
        },
      }
    }
    if (args[0] === 'bots') {
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            bots: [
              { id: 'bot-a', name: 'Design Assistant', description: 'Design', accountId: 'acct-1', avatar: { character: { baseHex: '#9159FE' } } },
              { id: 'bot-pin', name: 'Web Ops', description: 'Maintenance', accountId: 'acct-1', avatar: { character: { baseHex: '#FF6700' } } },
              { id: 'bot-main', name: 'Alpha Bot', description: 'Main Bot', accountId: 'acct-1', avatar: { character: { baseHex: '#111111' } } },
            ],
          },
        },
      }
    }
    return { ok: false, code: 'UNEXPECTED' }
  }

  const { host, mod } = createMockWorker(runner, { storage: { selectedBotId: 'bot-pin' } })
  const worker = await mountWorker(mod, { host })
  const res = await worker.request('gba.bootstrap')

  assert.equal(res.connected, true)
  assert.deepEqual(
    res.bots.map((b: any) => b.id),
    ['bot-main', 'bot-pin', 'bot-a']
  )
  assert.equal(res.selectedBotId, 'bot-pin')

  await worker.request('gba.selectBot', { botId: 'bot-a' })
  assert.equal(host.data().storage.selectedBotId, 'bot-a')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('sendMulti sends in parallel, pushes replies, and fires desktop notification', async () => {
  let polls = 0
  const runner: CliRunner = async (args) => {
    if (args[0] === 'status') return { ok: true, data: { ok: true, result: { connected: true, accounts: [] } } }
    if (args[0] === 'send') {
      const botId = args[args.indexOf('--bot') + 1]
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            receipt: {
              id: `rcpt-${botId}`,
              accountId: 'acct-1',
              botId,
              botName: botId === 'b1' ? 'Alpha Bot' : 'Design Assistant',
              text: '对比测试',
              status: 'sent',
              phase: 'done',
              createdAt: 1000,
              replies: [],
            },
          },
        },
      }
    }
    if (args[0] === 'inbox' && args[1] === 'get') {
      polls += 1
      const rid = args[2]
      const botId = rid.replace('rcpt-', '')
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            receipt: {
              id: rid,
              accountId: 'acct-1',
              botId,
              botName: botId === 'b1' ? 'Alpha Bot' : 'Design Assistant',
              text: '对比测试',
              status: 'sent',
              phase: 'done',
              createdAt: 1000,
              replies: polls >= 2 ? [{ id: `rep-${botId}`, text: `${botId} 的回复` }] : [],
            },
          },
        },
      }
    }
    return { ok: false, code: 'UNEXPECTED' }
  }

  const { host, mod } = createMockWorker(runner)
  const worker = await mountWorker(mod, { host })
  const res = await worker.request('gba.sendMulti', {
    targets: [
      { accountId: 'acct-1', botId: 'b1', botName: 'Alpha Bot' },
      { accountId: 'acct-1', botId: 'b2', botName: 'Design Assistant' },
    ],
    text: '对比测试',
  })

  assert.equal(res.items.length, 2)
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(worker.posts.length >= 2, true)
  const notifCalls = host.calls.filter((c: any) => c.method === 'notifications.show')
  assert.equal(notifCalls.length >= 1, true)
  await worker.deactivate()
})

test('stageAttachment writes temp file cleanly and presets/notify persist in storage', async () => {
  const noop: CliRunner = async () => ({ ok: false, code: 'APP_NOT_RUNNING' })
  const { host, mod } = createMockWorker(noop)
  const worker = await mountWorker(mod, { host })

  const staged = await worker.request('gba.stageAttachment', {
    filename: 'shot.png',
    base64: Buffer.from('hello-image').toString('base64'),
  })
  assert.equal(staged.size, 11)
  assert.equal(existsSync(staged.path), true)
  unlinkSync(staged.path)

  // Multi-chunk upload (e.g. large Retina screenshot > 256 KiB IPC cap)
  const bigBuf = Buffer.alloc(300 * 1024)
  for (let i = 0; i < bigBuf.length; i++) bigBuf[i] = i & 0xff
  const CHUNK = 96 * 1024
  const totalChunks = Math.ceil(bigBuf.length / CHUNK)
  let uploadId: string | undefined
  let finalStaged: any = null
  for (let i = 0; i < totalChunks; i++) {
    const slice = bigBuf.subarray(i * CHUNK, Math.min(bigBuf.length, (i + 1) * CHUNK))
    finalStaged = await worker.request('gba.stageAttachment', {
      filename: 'retina-shot.png',
      base64: slice.toString('base64'),
      chunkIndex: i,
      totalChunks,
      ...(uploadId ? { uploadId } : {}),
    })
    if (finalStaged.uploadId) uploadId = finalStaged.uploadId
  }
  assert.equal(finalStaged.size, bigBuf.length)
  assert.equal(Buffer.compare(readFileSync(finalStaged.path), bigBuf), 0)
  unlinkSync(finalStaged.path)

  await worker.request('gba.presets.save', {
    botId: 'bot-1',
    presets: [{ id: 'p1', label: '润色', prefix: '帮我润色：\n' }],
  })
  await worker.request('gba.notify.set', { enabled: false })

  const prefs = await worker.request('gba.prefs.get')
  assert.equal(prefs.notifyOnReply, false)
  assert.equal(prefs.presetsByBot['bot-1'][0].label, '润色')
  await worker.deactivate()
})

test('orca.targets filters out proxy-shell bots and supports sendToBot & contextSnapshot', async () => {
  const noopRunner: CliRunner = async () => ({ ok: false, code: 'APP_NOT_RUNNING' })
  const orcaCalls: { args: string[]; input?: string }[] = []
  const mockOrcaCli: OrcaCliRunner = async (args, options) => {
    orcaCalls.push({ args, input: options?.input })
    if (args[0] === 'bot' && args[1] === 'list') {
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            bots: [
              { id: 'bot-atlas', name: 'Atlas', agent: 'claude', paused: false, specialty: 'Project lead' },
              { id: 'bot-proxy', name: 'Alpha Bot', agent: 'claude', paused: false, specialty: '云端 Grok Bot「Alpha Bot」的极速侧边栏代理。' },
            ],
          },
        },
      }
    }
    if (args[0] === 'worktree' && args[1] === 'ps') {
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            worktrees: [
              { botHome: true, bot: 'Atlas', worktreeId: 'folder:atlas-1', path: '/tmp/bots/atlas' },
              { botHome: true, bot: 'Alpha Bot', worktreeId: 'folder:proxy-1', path: '/tmp/bots/bot-14' },
            ],
          },
        },
      }
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      return { ok: true, data: { ok: true, result: { terminalId: 'chat-tab-1' } } }
    }
    return { ok: false, code: 'UNEXPECTED' }
  }

  const { host, mod } = createMockWorker(noopRunner, {
    orcaCli: mockOrcaCli,
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-1',
        branch: 'main',
        displayName: 'Demo Workspace',
        terminals: [],
      },
      'workspace.list': {
        workspaces: [
          { id: 'ws-1', kind: 'worktree', name: 'Demo Workspace', project: 'Demo Workspace', branch: 'main', path: '/tmp/demo', hostId: 'local' },
        ],
        truncated: false,
      },
      'agents.list': { agents: [] },
    },
  })

  const worker = await mountWorker(mod, { host })
  const targets = await worker.request('orca.targets')
  assert.equal(targets.orcaBots.length, 1)
  assert.equal(targets.orcaBots[0].name, 'Atlas')

  const snap = await worker.request('orca.contextSnapshot')
  assert.equal(snap.ok, true)
  assert.equal(snap.markdown.includes('Demo Workspace'), true)

  const botRes = await worker.request('orca.sendToBot', {
    botId: 'bot-atlas',
    worktreeId: 'folder:atlas-1',
    agent: 'claude',
    text: '执行测试',
  })
  assert.equal(botRes.ok, true)

  const resolvedShort = await worker.request('orca.resolveContext', {
    kind: 'bot',
    name: 'UI',
    lastAsked: '改一下按钮',
    lastSaid: '已把主按钮改成圆角石墨黑。',
  })
  assert.equal(resolvedShort.ok, true)
  assert.equal(resolvedShort.label, '💬 UI 刚才的回复')
  assert.equal(resolvedShort.attachmentPath, undefined)

  const resolvedLong = await worker.request('orca.resolveContext', {
    kind: 'bot',
    name: 'UI',
    lastAsked: '长方案',
    lastSaid: '很长的回复内容。'.repeat(300),
  })
  assert.equal(resolvedLong.ok, true)
  assert.equal(Boolean(resolvedLong.attachmentPath && existsSync(resolvedLong.attachmentPath)), true)
  if (resolvedLong.attachmentPath) unlinkSync(resolvedLong.attachmentPath)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('SDK direct engine loads full cloud transcript, handles proactive bot messages, and pushes SSE updates', async () => {
  const parsed = transcriptToReceipts(
    [
      {
        seq: '12',
        updatedSeq: '12',
        entryId: 'e-reply',
        entryKind: 'send-message',
        bodyOmitted: false,
        blobHash: null,
        body: { kind: 'send-message', requestId: 'req-1', timestampMs: 2000, message: { type: 'text', content: 'SDK 直连回复' } },
      },
      {
        seq: '11',
        updatedSeq: '11',
        entryId: 'e-user',
        entryKind: 'message',
        bodyOmitted: false,
        blobHash: null,
        body: { kind: 'message', role: 'user', requestId: 'req-1', timestampMs: 1000, content: '手机端发的消息' },
      },
      {
        seq: '10',
        updatedSeq: '10',
        entryId: 'e-proactive',
        entryKind: 'send-message',
        bodyOmitted: false,
        blobHash: null,
        body: { kind: 'send-message', timestampMs: 500, message: { type: 'text', content: '早报主动推送' } },
      },
    ],
    'bot-1',
    'Alpha Bot'
  )

  assert.equal(parsed.receipts.length, 2)
  assert.equal(parsed.receipts[0].text, '')
  assert.equal(parsed.receipts[0].replies[0].text, '早报主动推送')
  assert.equal(parsed.receipts[1].text, '手机端发的消息')
  assert.equal(parsed.receipts[1].replies[0].text, 'SDK 直连回复')

  const sdkSent: string[] = []
  const mockSdkClient: SdkClientLike = {
    async getMe() { return {} },
    async listBots() {
      return {
        bots: [
          {
            id: 'bot-1',
            name: 'Alpha Bot',
            description: '主 Bot',
            sessionId: '',
            avatarShape: 'circle',
            avatarColor: 'pink',
            avatar: { character: { baseHex: '#FF309B', shape: 'circle', color: 'pink' } } as any,
          } as any,
        ],
      }
    },
    async listAgentStatuses() { return { statuses: [{ agentId: 'bot-1', isRunning: false, client: { unreadCount: 0, lastActivityAtMs: '2000' } }] } },
    async listTranscript() {
      return {
        generation: 0,
        entries: [
          {
            seq: '12',
            updatedSeq: '12',
            entryId: 'e-reply',
            entryKind: 'send-message',
            bodyOmitted: false,
            blobHash: null,
            body: { kind: 'send-message', requestId: 'req-1', timestampMs: 2000, message: { type: 'text', content: 'SDK 直连回复' } },
          },
          {
            seq: '11',
            updatedSeq: '11',
            entryId: 'e-user',
            entryKind: 'message',
            bodyOmitted: false,
            blobHash: null,
            body: { kind: 'message', role: 'user', requestId: 'req-1', timestampMs: 1000, content: '手机端发的消息' },
          },
        ],
      }
    },
    async sendMessage({ text }) {
      sdkSent.push(text)
      return { botId: 'bot-1', messageId: 'sdk-msg-1', delivery: 'accepted-temporal', dispatched: true }
    },
    async *watchBot() {
      yield {
        type: 'message',
        id: 'cur-1',
        data: {
          botId: 'bot-1',
          sessionId: '',
          generation: 0,
          seq: '13',
          updatedSeq: '13',
          entryId: 'e-live-1',
          replay: false,
          operation: 'upsert',
          text: '实时 SSE 推送回复',
        },
      }
    },
  }

  const sdkMgr: SdkManagerLike = {
    async getClient() { return mockSdkClient },
    invalidate() {},
    startBrowserLogin() { return { loginUrl: 'https://example.test/login' } },
  }

  // GBA completely offline -> SDK still works 100%!
  const offlineGba: CliRunner = async () => ({ ok: false, code: 'APP_NOT_RUNNING' })
  const { host, mod } = createMockWorker(offlineGba, { sdk: sdkMgr })
  const worker = await mountWorker(mod, { host })

  const boot = await worker.request('gba.bootstrap')
  assert.equal(boot.connected, true)
  assert.equal(boot.engine, 'sdk')
  assert.equal(boot.bots[0].name, 'Alpha Bot')

  const hist = await worker.request('gba.history', { accountId: 'sdk', botId: 'bot-1' })
  assert.equal(hist.engine, 'sdk')
  assert.equal(hist.receipts.length, 1)

  const sent = await worker.request('gba.send', { accountId: 'sdk', botId: 'bot-1', text: '无 GBA 发送' })
  assert.equal(sent.engine, 'sdk')
  assert.deepEqual(sdkSent, ['无 GBA 发送'])

  await new Promise((r) => setTimeout(r, 40))
  assert.equal(worker.posts.some((p: any) => p.event === 'sdk.historySync'), true)
  await worker.deactivate()
})

test('v0.5.0: openWorkbench, history beforeSeq pagination, agent.state sdk.botRunning, and file auto-launch GBA', async () => {
  const orcaCalls: string[][] = []
  const mockOrcaCli: OrcaCliRunner = async (args) => {
    orcaCalls.push(args)
    if (args[0] === 'plugin' && args[1] === 'list') {
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            plugins: [{ pluginKey: 'woyun520.grok-bot-direct', status: 'running' }],
          },
        },
      }
    }
    if (args[0] === 'plugin' && args[1] === 'open') {
      return { ok: true, data: { ok: true } }
    }
    return { ok: false, code: 'UNEXPECTED' }
  }

  let gbaLaunched = false
  const runner: CliRunner = async (args) => {
    if (args[0] === 'status') {
      return gbaLaunched
        ? { ok: true, data: { ok: true, result: { connected: true, accounts: [] } } }
        : { ok: false, code: 'APP_NOT_RUNNING' }
    }
    if (args[0] === 'send') {
      if (!gbaLaunched) return { ok: false, code: 'APP_NOT_RUNNING' }
      return {
        ok: true,
        data: {
          ok: true,
          result: {
            receipt: {
              id: 'rcpt-file-1',
              accountId: 'acct-1',
              botId: 'bot-1',
              botName: 'Alpha Bot',
              text: '看这张图',
              files: ['/tmp/demo.png'],
              status: 'sent',
              phase: 'done',
              createdAt: 3000,
              replies: [{ id: 'rep-1', text: '收到图片' }],
            },
          },
        },
      }
    }
    return { ok: false, code: 'UNEXPECTED' }
  }

  const seenBeforeSeqs: Array<string | undefined> = []
  const mockSdkClient: SdkClientLike = {
    async getMe() { return {} },
    async listBots() { return { bots: [{ id: 'bot-1', name: 'Alpha Bot', description: 'Main Bot', sessionId: '' } as any] } },
    async listAgentStatuses() { return { statuses: [{ agentId: 'bot-1', isRunning: true, client: { unreadCount: 0 } }] } },
    async listTranscript({ beforeSeq }) {
      seenBeforeSeqs.push(beforeSeq)
      if (beforeSeq === '10') {
        return {
          generation: 0,
          entries: [
            {
              seq: '9',
              updatedSeq: '9',
              entryId: 'e-old-reply',
              entryKind: 'send-message',
              bodyOmitted: false,
              blobHash: null,
              body: { kind: 'send-message', requestId: 'req-0', timestampMs: 200, message: { type: 'text', content: '更早的回复' } },
            },
            {
              seq: '8',
              updatedSeq: '8',
              entryId: 'e-old-user',
              entryKind: 'message',
              bodyOmitted: false,
              blobHash: null,
              body: { kind: 'message', role: 'user', requestId: 'req-0', timestampMs: 100, content: '更早的问题' },
            },
          ],
        }
      }
      return {
        generation: 0,
        entries: [
          {
            seq: '11',
            updatedSeq: '11',
            entryId: 'e-reply',
            entryKind: 'send-message',
            bodyOmitted: false,
            blobHash: null,
            body: { kind: 'send-message', requestId: 'req-1', timestampMs: 2000, message: { type: 'text', content: '新回复' } },
          },
          {
            seq: '10',
            updatedSeq: '10',
            entryId: 'e-user',
            entryKind: 'message',
            bodyOmitted: false,
            blobHash: null,
            body: { kind: 'message', role: 'user', requestId: 'req-1', timestampMs: 1000, content: '新问题' },
          },
        ],
      }
    },
    async sendMessage() {
      return { botId: 'bot-1', messageId: 'm1', delivery: 'accepted', dispatched: true }
    },
    async *watchBot() {
      yield {
        type: 'agent.state',
        id: 'st-1',
        data: { botId: 'bot-1', live: [{ isRunning: true, isComposingMessage: false }] },
      }
      yield {
        type: 'message',
        id: 'm-1',
        data: {
          botId: 'bot-1',
          sessionId: '',
          generation: 0,
          seq: '12',
          updatedSeq: '12',
          entryId: 'e-live-done',
          replay: false,
          operation: 'upsert',
          text: '回答已完成',
        },
      }
    },
  }

  const sdkMgr: SdkManagerLike = {
    async getClient() { return mockSdkClient },
    invalidate() {},
    startBrowserLogin() { return { loginUrl: 'https://example.test/login' } },
  }

  const { host, mod } = createMockWorker(runner, {
    orcaCli: mockOrcaCli,
    sdk: sdkMgr,
    launcher: async () => { gbaLaunched = true },
  })
  const worker = await mountWorker(mod, { host })

  // 1. orca.openWorkbench resolves dynamic GitHub publisher pluginKey
  const wb = await worker.request('orca.openWorkbench', { botId: 'bot-1' })
  assert.equal(wb.ok, true)
  const openCall = orcaCalls.find((a) => a[0] === 'plugin' && a[1] === 'open')
  assert.equal(Boolean(openCall && openCall[2] === 'woyun520.grok-bot-direct' && openCall.includes('--editor')), true)
  const editorPath = openCall![openCall!.indexOf('--editor') + 1]
  assert.equal(existsSync(editorPath), true)

  // 2. gba.history pagination (limit=2 -> hasMore true, oldestSeq '10') + SSE sdk.botRunning
  const page1 = await worker.request('gba.history', { accountId: 'sdk', botId: 'bot-1', limit: 2 })
  assert.equal(page1.oldestSeq, '10')
  assert.equal(page1.hasMore, true)

  const page2 = await worker.request('gba.history', { accountId: 'sdk', botId: 'bot-1', limit: 2, beforeSeq: '10' })
  assert.equal(page2.oldestSeq, '8')
  assert.equal(page2.receipts[0].text, '更早的问题')
  assert.equal(seenBeforeSeqs.includes('10'), true)

  await new Promise((r) => setTimeout(r, 40))
  const runningPosts = worker.posts.filter((p: any) => p.event === 'sdk.botRunning' && p.payload.botId === 'bot-1')
  assert.equal(runningPosts.some((p: any) => p.payload.isRunning === true), true)
  assert.equal(runningPosts[runningPosts.length - 1].payload.isRunning, false)

  // 3. gba.send with local file auto-launches GBA when APP_NOT_RUNNING
  const fileRes = await worker.request('gba.send', {
    accountId: 'sdk',
    botId: 'bot-1',
    text: '看这张图',
    files: ['/tmp/demo.png'],
  })
  assert.equal(gbaLaunched, true)
  assert.equal(fileRes.engine, 'gba')
  assert.equal(fileRes.receipt.id, 'rcpt-file-1')

  await worker.deactivate()
})

test('v0.6.0: SdkSessionManager stores credentials in secrets:own, migrates & deletes legacy file, and local proxy enforces bearer auth', async () => {
  const tmpDir = join(tmpdir(), `grok-bot-sec-test-${Date.now()}`)
  mkdirSync(tmpDir, { recursive: true })
  const legacyPath = join(tmpDir, 'legacy-credentials.json')
  const proxyInfoPath = join(tmpDir, 'mcp-proxy.json')

  try {
    // 1. Legacy plaintext file is migrated into encrypted secretStore and removed from disk
    writeFileSync(legacyPath, JSON.stringify({ accessToken: 'tok-legacy-123', selectedTeamId: 42 }), 'utf8')
    const memSecrets = new Map<string, string>()
    const secretStore = {
      async get(key: string) { return memSecrets.get(key) ?? null },
      async set(key: string, value: string) { memSecrets.set(key, value) },
      async delete(key: string) { memSecrets.delete(key) },
    }
    const mgr = new SdkSessionManager({ secretStore, legacyCredsPath: legacyPath })
    const client = await mgr.getClient()
    assert.equal(Boolean(client), true)
    assert.equal(existsSync(legacyPath), false)
    assert.equal(JSON.parse(memSecrets.get('sdkCredentials') || '{}').accessToken, 'tok-legacy-123')

    // 2. Saving new credentials writes only to secretStore, never creates plaintext file
    await mgr.saveCredentials({ accessToken: 'tok-new-456', refreshToken: 'ref-789' })
    assert.equal(existsSync(legacyPath), false)
    assert.equal(JSON.parse(memSecrets.get('sdkCredentials') || '{}').accessToken, 'tok-new-456')

    // 3. Authenticated local proxy rejects unauthorized/disallowed requests and proxies valid ones
    const mockProxySdk = {
      async getClient() {
        return {
          async listBots() { return { bots: [{ id: 'b1', name: 'ProxyBot' }] } },
        } as any
      },
    }
    const proxy = await startLocalSdkProxy(mockProxySdk, proxyInfoPath)
    try {
      assert.equal(existsSync(proxyInfoPath), true)
      const proxyMeta = JSON.parse(readFileSync(proxyInfoPath, 'utf8'))
      assert.equal(proxyMeta.port, proxy.port)
      assert.equal(typeof proxyMeta.token, 'string')
      assert.equal(proxyMeta.accessToken, undefined)

      const unauth = await fetch(`http://127.0.0.1:${proxy.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'listBots', args: [] }),
      })
      assert.equal(unauth.status, 401)

      const badMethod = await fetch(`http://127.0.0.1:${proxy.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${proxy.token}` },
        body: JSON.stringify({ method: 'getMe', args: [] }),
      })
      assert.equal(badMethod.status, 400)

      const okRes = await fetch(`http://127.0.0.1:${proxy.port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${proxy.token}` },
        body: JSON.stringify({ method: 'listBots', args: [] }),
      })
      assert.equal(okRes.status, 200)
      const body = await okRes.json()
      assert.equal(body.ok, true)
      assert.equal(body.result.bots[0].name, 'ProxyBot')
    } finally {
      await proxy.close()
    }
    assert.equal(existsSync(proxyInfoPath), false)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
