import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { registerWorkerHandlers, type OrcaCliRunner } from './worker'

function createHarness(opts: {
  workspacePath?: string
  workspaceName?: string
  extraSessionRoots?: { path: string; label: string }[]
  extraTranscriptFiles?: string[]
  homeDir?: string
  orcaCli?: OrcaCliRunner
  results?: Record<string, any>
}) {
  const host = mockHost({
    results: {
      'statusBar.update': { ok: true },
      'workspace.readContext': opts.workspacePath
        ? { workspaceId: 'ws-1', branch: 'main', displayName: opts.workspaceName || 'Demo Project', terminals: [{ id: 'term-2', title: 'Shell' }] }
        : null,
      'workspace.list': {
        workspaces: opts.workspacePath
          ? [{
              id: 'ws-1',
              kind: 'folder',
              name: opts.workspaceName || 'Demo Project',
              path: opts.workspacePath,
              branch: 'main',
              hostId: 'local',
            }]
          : [],
        truncated: false,
      },
      'agents.list': {
        agents: [{
          terminalId: 'term-1',
          title: 'Claude Code',
          agent: 'claude',
          state: 'done',
          stateStartedAt: Date.now(),
        }],
      },
      'terminal.sendText': { accepted: true },
      ...(opts.results || {}),
    },
  })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, {
        orcaCli: opts.orcaCli || (async () => ({ ok: true, data: { ok: true } })),
        extraSessionRoots: opts.extraSessionRoots || [],
        extraTranscriptFiles: opts.extraTranscriptFiles,
        homeDir: opts.homeDir,
        enableMediaServer: false,
      })
    },
  }
  return { host, mod }
}

test('artifact.scan discovers workspace & session artifacts, deduplicates name+size, extracts markdown excerpt', async () => {
  const base = await mkdtemp(join(tmpdir(), 'artifact-stage-test-'))
  try {
    const wsDir = join(base, 'workspace')
    const sessDir = join(base, 'session')
    await mkdir(join(wsDir, 'node_modules'), { recursive: true })
    await mkdir(join(wsDir, 'renders'), { recursive: true })
    await mkdir(sessDir, { recursive: true })

    // Workspace files
    const imgBytes = Buffer.alloc(1024, 0x89)
    await writeFile(join(wsDir, 'renders', 'hero.png'), imgBytes)
    await writeFile(join(wsDir, 'renders', 'demo.mp4'), Buffer.alloc(4096, 0x00))
    await writeFile(join(wsDir, 'renders', 'frame_001.jpg'), Buffer.alloc(1024, 0xff)) // noise, skipped
    await writeFile(join(wsDir, 'node_modules', 'ignored.md'), '# Ignored') // skipped
    await writeFile(join(wsDir, 'report.md'), '---\ntitle: Test\n---\n# 发布总结\n这是一份产物预览测试文档。')

    // Session files (including one exact duplicate name+size of hero.png)
    await writeFile(join(sessDir, 'hero.png'), imgBytes)
    await writeFile(join(sessDir, 'preview.html'), '<!doctype html><html><body><h1>Hi</h1></body></html>')

    const { host, mod } = createHarness({
      workspacePath: wsDir,
      workspaceName: 'My App',
      extraSessionRoots: [{ path: sessDir, label: 'AI 产物' }],
    })
    const worker = await mountWorker(mod, { host })

    const res: any = await worker.request('artifact.scan', { scope: 'all', limit: 50 })
    assert.deepEqual(worker.refusals, [])
    assert.equal(res.workspaceName, 'My App')
    assert.equal(res.counts.all, 4)
    assert.equal(res.counts.image, 1)
    assert.equal(res.counts.video, 1)
    assert.equal(res.counts.html, 1)
    assert.equal(res.counts.markdown, 1)

    const md = res.items.find((i: any) => i.name === 'report.md')
    assert.ok(md)
    assert.ok(md.excerpt.includes('发布总结'))

    // Scope = session only should return session artifacts
    const sessOnly: any = await worker.request('artifact.scan', { scope: 'session', limit: 50 })
    assert.equal(sessOnly.counts.all, 2)
    assert.ok(sessOnly.items.some((i: any) => i.name === 'preview.html'))
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('artifact.preview and artifact.readChunk handle both inline small files and >100KB chunked reconstruction', async () => {
  const base = await mkdtemp(join(tmpdir(), 'artifact-stage-chunk-'))
  try {
    const wsDir = join(base, 'ws')
    await mkdir(wsDir, { recursive: true })

    await writeFile(join(wsDir, 'small.md'), '# Small Note\nHello Orca!')
    const bigText = '<html><body>' + 'A'.repeat(110 * 1024) + '</body></html>'
    const bigBuf = Buffer.from(bigText, 'utf8')
    await writeFile(join(wsDir, 'big.html'), bigBuf)

    const { host, mod } = createHarness({ workspacePath: wsDir })
    const worker = await mountWorker(mod, { host })
    const scan: any = await worker.request('artifact.scan', { scope: 'workspace' })

    const smallItem = scan.items.find((i: any) => i.name === 'small.md')
    const bigItem = scan.items.find((i: any) => i.name === 'big.html')
    assert.ok(smallItem && bigItem)

    const smallPrev: any = await worker.request('artifact.preview', { id: smallItem.id })
    assert.equal(smallPrev.text, '# Small Note\nHello Orca!')
    assert.equal(Boolean(smallPrev.chunked), false)

    const bigPrev: any = await worker.request('artifact.preview', { id: bigItem.id })
    assert.equal(bigPrev.chunked, true)
    assert.ok(bigPrev.totalChunks >= 3)

    const parts: Buffer[] = []
    for (let i = 0; i < bigPrev.totalChunks; i++) {
      const ch: any = await worker.request('artifact.readChunk', {
        id: bigItem.id,
        chunkIndex: i,
        chunkBytes: bigPrev.chunkBytes,
      })
      parts.push(Buffer.from(ch.base64, 'base64'))
    }
    const rebuilt = Buffer.concat(parts)
    assert.equal(rebuilt.length, bigBuf.length)
    assert.equal(rebuilt.toString('utf8'), bigText)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('artifact.openWorkbench resolves dynamic pluginKey and artifact.sendBack routes to terminal or chat', async () => {
  const base = await mkdtemp(join(tmpdir(), 'artifact-stage-send-'))
  try {
    const wsDir = join(base, 'ws')
    await mkdir(wsDir, { recursive: true })
    await writeFile(join(wsDir, 'poster.png'), Buffer.alloc(1200, 0x42))

    const cliCalls: string[][] = []
    const orcaCli: OrcaCliRunner = async (args) => {
      cliCalls.push(args)
      if (args[0] === 'plugin' && args[1] === 'list') {
        return { ok: true, data: { ok: true, result: { plugins: [{ pluginKey: 'local.artifact-stage', status: 'running' }] } } }
      }
      return { ok: true, data: { ok: true } }
    }

    const { host, mod } = createHarness({ workspacePath: wsDir, workspaceName: 'Poster Repo', orcaCli })
    const worker = await mountWorker(mod, { host })

    const scan: any = await worker.request('artifact.scan', { scope: 'workspace' })
    const item = scan.items[0]
    assert.ok(item)

    const openRes: any = await worker.request('artifact.openWorkbench', { selectedId: item.id })
    assert.equal(openRes.ok, true)
    const openCall = cliCalls.find((c) => c[0] === 'plugin' && c[1] === 'open')
    assert.ok(openCall)
    assert.equal(openCall[2], 'local.artifact-stage')
    assert.equal(openCall[3], '--editor')

    const targets: any = await worker.request('artifact.targets', {})
    assert.equal(targets.workspaceId, 'ws-1')
    assert.equal(targets.terminals.length, 2)

    const termRes: any = await worker.request('artifact.sendBack', {
      id: item.id,
      note: '把主标题放大一点',
      mode: 'terminal',
      terminalId: 'term-1',
    })
    assert.equal(termRes.ok, true)

    const chatRes: any = await worker.request('artifact.sendBack', {
      id: item.id,
      note: '换一个更亮眼的配色',
      mode: 'chat',
      workspaceId: 'ws-1',
      workspacePath: wsDir,
    })
    assert.equal(chatRes.ok, true)
    const launchCall = cliCalls.find((c) => c[0] === 'agent' && c[1] === 'launch')
    assert.ok(launchCall)
    assert.ok(launchCall.includes(`path:${wsDir}`))
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('artifact.scan extracts conversation-generated videos from transcripts including Chinese/URL-encoded paths', async () => {
  const base = await mkdtemp(join(tmpdir(), 'artifact-stage-transcript-'))
  try {
    const videoDir = join(base, 'Downloads', '视频')
    await mkdir(videoDir, { recursive: true })
    const mp4Path = join(videoDir, 'KOVA-Engine-v2.mp4')
    await writeFile(mp4Path, Buffer.alloc(8192, 0x11))

    const transcriptPath = join(base, 'transcript.jsonl')
    const encodedUrl = `file://${encodeURI(mp4Path)}`
    await writeFile(
      transcriptPath,
      JSON.stringify({ role: 'assistant', text: `成片已导出到 [视频](${encodedUrl})` }) + '\n',
      'utf8'
    )

    const { host, mod } = createHarness({
      extraSessionRoots: [],
      extraTranscriptFiles: [transcriptPath],
      homeDir: base,
    })
    const worker = await mountWorker(mod, { host })

    const res: any = await worker.request('artifact.scan', { scope: 'session', limit: 100 })
    assert.equal(res.counts.video, 1)
    assert.equal(res.items[0].name, 'KOVA-Engine-v2.mp4')
    assert.equal(res.items[0].sourceLabel, '对话产出')
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('artifact.thumbsBatch packs multiple thumbnails in one RPC and stays within IPC payload budget', async () => {
  const base = await mkdtemp(join(tmpdir(), 'artifact-stage-batch-'))
  try {
    const wsDir = join(base, 'ws')
    await mkdir(wsDir, { recursive: true })
    // 5 small SVG images (~8 KB each, ~11 KB base64 -> ~4 fit inside 46 KiB batch budget, rest deferred)
    const svgBody = '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">' + '<!--' + 'X'.repeat(8000) + '--></svg>'
    for (let i = 1; i <= 5; i++) {
      await writeFile(join(wsDir, `pic-${i}.svg`), svgBody, 'utf8')
    }

    const { host, mod } = createHarness({ workspacePath: wsDir })
    const worker = await mountWorker(mod, { host })
    const scan: any = await worker.request('artifact.scan', { scope: 'workspace' })
    const ids = scan.items.map((i: any) => i.id)
    assert.equal(ids.length, 5)

    const batch1: any = await worker.request('artifact.thumbsBatch', { ids })
    assert.ok(batch1.items.length >= 3)
    assert.equal(batch1.items.length + batch1.deferredIds.length, 5)
    for (const row of batch1.items) {
      assert.ok(typeof row.dataUrl === 'string' && row.dataUrl.startsWith('data:image/svg+xml;base64,'))
    }

    if (batch1.deferredIds.length > 0) {
      const batch2: any = await worker.request('artifact.thumbsBatch', { ids: batch1.deferredIds })
      assert.equal(batch2.items.length, batch1.deferredIds.length)
      assert.equal(batch2.deferredIds.length, 0)
    }
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})
