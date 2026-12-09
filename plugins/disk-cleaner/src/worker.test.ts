import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { assertSafeCleanPath } from './cleaner'
import { createMcpHandler } from './mcp-server.mjs'
import { registerWorkerHandlers, type OrcaCliRunner } from './worker'

test('assertSafeCleanPath blocks system roots, personal top-level dirs, and credential/orca folders', () => {
  const fakeHome = '/Users/tester'
  const fakeTmp = '/tmp/tester-tmp'

  const forbidden = [
    '/',
    '/System',
    '/Applications',
    fakeHome,
    join(fakeHome, 'Documents'),
    join(fakeHome, 'Downloads'),
    join(fakeHome, 'Library'),
    join(fakeHome, 'Library', 'Caches'),
    join(fakeHome, '.ssh'),
    join(fakeHome, '.ssh', 'id_ed25519'),
    join(fakeHome, '.orca', 'bots', 'grok-bot', 'MEMORY.md'),
    '/etc/hosts',
  ]
  for (const p of forbidden) {
    assert.throws(() => assertSafeCleanPath(p, { homeDir: fakeHome, tmpDir: fakeTmp }))
  }

  // Allowed specific cache & file paths inside home or tmp
  assertSafeCleanPath(join(fakeHome, 'Library', 'Caches', 'Homebrew'), { homeDir: fakeHome, tmpDir: fakeTmp })
  assertSafeCleanPath(join(fakeHome, 'Downloads', 'old-app.dmg'), { homeDir: fakeHome, tmpDir: fakeTmp })
  assertSafeCleanPath(join(fakeTmp, 'orca-artifact-stage-thumbs'), { homeDir: fakeHome, tmpDir: fakeTmp })
})

test('disk.scan discovers safe caches, review installers/stale builds, and large files; disk.clean moves to Trash by default', async () => {
  const base = await mkdtemp(join(tmpdir(), 'disk-cleaner-test-'))
  try {
    const fakeHome = join(base, 'home')
    const fakeTmp = join(base, 'tmp')
    const fakeTrash = join(base, 'trash')
    await mkdir(join(fakeHome, 'Library', 'Caches', 'Homebrew'), { recursive: true })
    await mkdir(join(fakeHome, 'Downloads'), { recursive: true })
    await mkdir(join(fakeHome, 'Projects', 'old-app', 'node_modules'), { recursive: true })
    await mkdir(join(fakeHome, 'Movies'), { recursive: true })
    await mkdir(fakeTmp, { recursive: true })

    // 1. Safe cache file (2 MB)
    await writeFile(join(fakeHome, 'Library', 'Caches', 'Homebrew', 'pkg.bottle.tar.gz'), Buffer.alloc(2 * 1024 * 1024, 0x11))
    // 2. Review installer (2 MB .dmg in Downloads)
    const dmgPath = join(fakeHome, 'Downloads', 'OldInstaller.dmg')
    await writeFile(dmgPath, Buffer.alloc(2 * 1024 * 1024, 0x22))
    // 3. Stale node_modules (>20 days old)
    await writeFile(join(fakeHome, 'Projects', 'old-app', 'package.json'), '{"name":"old-app"}')
    const nmDir = join(fakeHome, 'Projects', 'old-app', 'node_modules')
    await writeFile(join(nmDir, 'bundle.bin'), Buffer.alloc(21 * 1024 * 1024, 0x33))
    const oldTime = new Date(Date.now() - 25 * 24 * 60 * 60 * 1000)
    await utimes(nmDir, oldTime, oldTime)
    // 4. Large video file (3 MB with test threshold 2.5 MB)
    const bigMovPath = join(fakeHome, 'Movies', 'render-final.mp4')
    await writeFile(bigMovPath, Buffer.alloc(3 * 1024 * 1024, 0x44))

    const host = mockHost({
      results: {
        'statusBar.update': { ok: true },
        'notifications.show': { delivered: true },
      },
    })
    const mod = {
      default(orca: OrcaWorkerApi) {
        registerWorkerHandlers(orca, {
          disableInitialStatusPoll: true,
          writeMcpPointer: false,
          trashDirOverride: fakeTrash,
          scanOptions: {
            homeDir: fakeHome,
            tmpDir: fakeTmp,
            minStaticBytesOverride: 512 * 1024,
            minLargeFileBytes: 2.5 * 1024 * 1024,
            staleBuildDays: 14,
            overviewProvider: async () => ({
              totalBytes: 460 * 1024 ** 3,
              usedBytes: 413 * 1024 ** 3,
              availBytes: 11 * 1024 ** 3,
              usedPct: 98,
              mountPoint: '/System/Volumes/Data',
              scannedAt: Date.now(),
            }),
          },
        })
      },
    }

    const worker = await mountWorker(mod, { host })
    const scan: any = await worker.request('disk.scan', { includeLargeFiles: true })
    assert.deepEqual(worker.refusals, [])
    assert.equal(scan.overview.usedPct, 98)
    assert.ok(scan.items.some((i: any) => i.tier === 'safe' && i.name.includes('Homebrew')))
    assert.ok(scan.items.some((i: any) => i.tier === 'review' && i.name === 'OldInstaller.dmg'))
    assert.ok(scan.items.some((i: any) => i.tier === 'review' && i.tag === '沉睡依赖'))
    assert.ok(scan.items.some((i: any) => i.tier === 'large' && i.name === 'render-final.mp4'))

    // Default clean moves to Trash (reversible!)
    const dmgItem = scan.items.find((i: any) => i.name === 'OldInstaller.dmg')
    const brewItem = scan.items.find((i: any) => i.name.includes('Homebrew'))
    const cleanRes: any = await worker.request('disk.clean', {
      ids: [dmgItem.id, brewItem.id],
      permanentSafeOnly: false,
    })
    assert.equal(cleanRes.ok, true)
    assert.equal(cleanRes.mode, 'trash')
    assert.equal(cleanRes.cleanedCount, 2)
    assert.equal(existsSync(dmgPath), false)
    // Cache directory itself stays intact, only contents moved to Trash
    assert.equal(existsSync(join(fakeHome, 'Library', 'Caches', 'Homebrew')), true)
    const trashed = await readdir(fakeTrash)
    assert.equal(trashed.length, 2)
    assert.ok(cleanRes.totalReclaimedBytes >= 4 * 1024 * 1024)
    assert.equal(host.callsOf('notifications.show').length, 1)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('disk.clean with permanentSafeOnly deletes only safe caches directly and still trashes large files', async () => {
  const base = await mkdtemp(join(tmpdir(), 'disk-cleaner-perm-'))
  try {
    const fakeHome = join(base, 'home')
    const fakeTmp = join(base, 'tmp')
    const fakeTrash = join(base, 'trash')
    await mkdir(join(fakeTmp, 'orca-artifact-stage-thumbs'), { recursive: true })
    await mkdir(join(fakeHome, 'Movies'), { recursive: true })

    await writeFile(join(fakeTmp, 'orca-artifact-stage-thumbs', 'thumb1.jpg'), Buffer.alloc(1500 * 1024, 0xaa))
    const moviePath = join(fakeHome, 'Movies', 'clip.mp4')
    await writeFile(moviePath, Buffer.alloc(3 * 1024 * 1024, 0xbb))

    const host = mockHost({
      results: { 'statusBar.update': { ok: true }, 'notifications.show': { delivered: true } },
    })
    const mod = {
      default(orca: OrcaWorkerApi) {
        registerWorkerHandlers(orca, {
          disableInitialStatusPoll: true,
          writeMcpPointer: false,
          trashDirOverride: fakeTrash,
          scanOptions: {
            homeDir: fakeHome,
            tmpDir: fakeTmp,
            minStaticBytesOverride: 512 * 1024,
            minLargeFileBytes: 2 * 1024 * 1024,
            overviewProvider: async () => ({
              totalBytes: 460 * 1024 ** 3,
              usedBytes: 400 * 1024 ** 3,
              availBytes: 60 * 1024 ** 3,
              usedPct: 87,
              mountPoint: '/',
              scannedAt: Date.now(),
            }),
          },
        })
      },
    }
    const worker = await mountWorker(mod, { host })
    const scan: any = await worker.request('disk.scan', { includeLargeFiles: true })
    const safeItem = scan.items.find((i: any) => i.tier === 'safe')
    const largeItem = scan.items.find((i: any) => i.tier === 'large')
    assert.ok(safeItem && largeItem)

    const res: any = await worker.request('disk.clean', {
      ids: [safeItem.id, largeItem.id],
      permanentSafeOnly: true,
    })
    assert.equal(res.ok, true)
    assert.equal(res.cleanedCount, 2)
    // Safe cache was permanently removed (not in trash), while large video was STILL safely moved to trash!
    const trashed = await readdir(fakeTrash)
    assert.equal(trashed.length, 1)
    assert.ok(trashed[0].endsWith('clip.mp4'))
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('disk.openWorkbench resolves dynamic pluginKey and disk.emptyTrash updates status bar', async () => {
  const cliCalls: string[][] = []
  const orcaCli: OrcaCliRunner = async (args) => {
    cliCalls.push(args)
    if (args[0] === 'plugin' && args[1] === 'list') {
      return { ok: true, data: { ok: true, result: { plugins: [{ pluginKey: 'local.disk-cleaner', status: 'running' }] } } }
    }
    return { ok: true, data: { ok: true } }
  }
  let emptied = false
  const host = mockHost({ results: { 'statusBar.update': { ok: true } } })
  const mod = {
    default(orca: OrcaWorkerApi) {
      registerWorkerHandlers(orca, {
        disableInitialStatusPoll: true,
        orcaCli,
        emptyTrashFn: async () => { emptied = true; return { ok: true } },
        scanOptions: {
          overviewProvider: async () => ({
            totalBytes: 460 * 1024 ** 3,
            usedBytes: 380 * 1024 ** 3,
            availBytes: 80 * 1024 ** 3,
            usedPct: 83,
            mountPoint: '/',
            scannedAt: Date.now(),
          }),
        },
      })
    },
  }
  const worker = await mountWorker(mod, { host })

  const wb: any = await worker.request('disk.openWorkbench', { tier: 'review' })
  assert.equal(wb.ok, true)
  assert.ok(cliCalls.some((c) => c[0] === 'plugin' && c[2] === 'local.disk-cleaner' && c[3] === '--editor'))

  const tr: any = await worker.request('disk.emptyTrash', {})
  assert.equal(tr.ok, true)
  assert.equal(emptied, true)
  assert.ok(host.callsOf('statusBar.update').length >= 1)
})

test('disk-cleaner MCP handler scans safely and moves selected cache items to Trash', async () => {
  const base = await mkdtemp(join(tmpdir(), 'disk-cleaner-mcp-'))
  try {
    const fakeHome = join(base, 'home')
    const fakeTmp = join(base, 'tmp')
    const fakeTrash = join(base, 'trash')
    await mkdir(join(fakeHome, 'Library', 'Caches', 'Homebrew'), { recursive: true })
    await mkdir(fakeTmp, { recursive: true })
    await writeFile(join(fakeHome, 'Library', 'Caches', 'Homebrew', 'cache.tar.gz'), Buffer.alloc(1200 * 1024, 0x77))

    const handle = createMcpHandler({
      homeDir: fakeHome,
      tmpDir: fakeTmp,
      trashDirOverride: fakeTrash,
      minStaticBytesOverride: 512 * 1024,
    })

    const ov: any = await handle('disk_overview', {})
    assert.equal(ov.isError, false)

    const scanRes: any = await handle('disk_scan', { includeLargeFiles: false })
    assert.equal(scanRes.isError, false)
    const scanData = JSON.parse(scanRes.content[0].text)
    assert.equal(scanData.items.length, 1)

    const cleanRes: any = await handle('disk_clean', { ids: [scanData.items[0].id] })
    assert.equal(cleanRes.isError, false)
    const cleanData = JSON.parse(cleanRes.content[0].text)
    assert.equal(cleanData.cleanedCount, 1)
    const trashed = await readdir(fakeTrash)
    assert.equal(trashed.length, 1)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})
