import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import { cleanSingleItem, emptyMacTrash } from './cleaner'
import type { CleanActionResult, CleanItem, DiskOverview, DiskScanResult } from './protocol'
import { getDiskOverview, scanLocalStorage, type ScanStorageOptions } from './scanner'

const execFileAsync = promisify(execFile)
const PLUGIN_ID_SUFFIX = '.disk-cleaner'
const STATUS_BAR_ID = 'disk-cleaner-status'

export type OrcaCliRunner = (args: string[], timeoutMs?: number) => Promise<{ ok: boolean; data?: any; code?: string }>

export function resolveOrcaBin(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  execPath: string = process.execPath,
  fileExists: (p: string) => boolean = existsSync,
): string {
  if (env.ORCA_CLI_COMMAND && fileExists(env.ORCA_CLI_COMMAND)) {
    return env.ORCA_CLI_COMMAND
  }
  if (platform === 'win32') {
    const candidates = [
      join(cwd, 'resources', 'bin', 'orca.exe'),
      join(dirname(execPath), 'resources', 'bin', 'orca.exe'),
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe') : '',
      env.ProgramFiles ? join(env.ProgramFiles, 'Orca', 'resources', 'bin', 'orca.exe') : '',
    ].filter(Boolean)
    for (const p of candidates) {
      if (fileExists(p)) return p
    }
    return 'orca.exe'
  }
  const appBin = '/Applications/Orca.app/Contents/Resources/bin/orca'
  if (fileExists(appBin)) return appBin
  return 'orca'
}

export function defaultOrcaCliRunner(args: string[], timeoutMs = 20000): Promise<{ ok: boolean; data?: any; code?: string }> {
  const bin = resolveOrcaBin()
  const childEnv = { ...process.env }
  delete childEnv.ELECTRON_RUN_AS_NODE
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv })
    let stdout = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGTERM')
      resolve({ ok: false, code: 'TIMEOUT' })
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (c) => { stdout += c })
    child.on('error', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, code: 'ORCA_CLI_UNAVAILABLE' })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        const parsed = JSON.parse(stdout.trim())
        if (parsed && parsed.ok) { resolve({ ok: true, data: parsed }); return }
        resolve({ ok: false, data: parsed, code: parsed?.error?.code || 'ORCA_CLI_FAILED' })
      } catch {
        resolve({ ok: code === 0, code: code === 0 ? undefined : 'ORCA_CLI_FAILED' })
      }
    })
  })
}

function formatGbShort(bytes: number): string {
  if (bytes <= 0) return '0 GB'
  const gb = bytes / (1024 * 1024 * 1024)
  if (gb >= 10) return `${gb.toFixed(1)} GB`
  if (gb >= 1) return `${gb.toFixed(2)} GB`
  return `${Math.round(bytes / (1024 * 1024))} MB`
}

export interface WorkerOptions {
  orcaCli?: OrcaCliRunner
  scanOptions?: ScanStorageOptions
  trashDirOverride?: string
  emptyTrashFn?: () => Promise<{ ok: boolean; error?: string }>
  disableInitialStatusPoll?: boolean
  writeMcpPointer?: boolean
}

export function registerWorkerHandlers(orca: OrcaWorkerApi, options: WorkerOptions = {}): void {
  const orcaCli = options.orcaCli || defaultOrcaCliRunner
  const itemRegistry = new Map<string, CleanItem>()
  let cachedSelfPluginKey: string | null = null

  if (options.writeMcpPointer !== false) {
    try {
      const here = dirname(fileURLToPath(import.meta.url))
      const mcpPath = join(here, 'mcp-server.mjs')
      if (existsSync(mcpPath)) {
        const cfgDir = join(homedir(), '.config', 'orca-disk-cleaner')
        void mkdir(cfgDir, { recursive: true, mode: 0o700 })
          .then(() => writeFile(join(cfgDir, 'mcp-entry.json'), JSON.stringify({ path: mcpPath }, null, 2) + '\n', 'utf8'))
          .catch(() => {})
      }
    } catch {}
  }

  async function resolveSelfPluginKey(): Promise<string> {
    if (cachedSelfPluginKey) return cachedSelfPluginKey
    try {
      const res = await orcaCli(['plugin', 'list', '--json'], 6000)
      const plugins = res.ok && Array.isArray(res.data?.result?.plugins) ? res.data.result.plugins : []
      const matches = plugins.filter((p: any) => typeof p?.pluginKey === 'string' && p.pluginKey.endsWith(PLUGIN_ID_SUFFIX))
      const active = matches.find((p: any) => p.status === 'running') || matches[0]
      if (active?.pluginKey) {
        cachedSelfPluginKey = String(active.pluginKey)
        return cachedSelfPluginKey
      }
    } catch {}
    return `local${PLUGIN_ID_SUFFIX}`
  }

  async function getOverview(): Promise<DiskOverview> {
    if (options.scanOptions?.overviewProvider) return options.scanOptions.overviewProvider()
    return getDiskOverview()
  }

  function updateStatusBar(ov: DiskOverview): void {
    const availGb = ov.availBytes / (1024 * 1024 * 1024)
    const tone = ov.availBytes > 0 && availGb < 20 ? 'warning' : 'neutral'
    const text = ov.totalBytes > 0 ? `剩余 ${formatGbShort(ov.availBytes)}` : '空间清理'
    void orca.host
      .call('statusBar.update', {
        id: STATUS_BAR_ID,
        text,
        tone,
        tooltip:
          ov.totalBytes > 0
            ? `本机可用 ${formatGbShort(ov.availBytes)} / 共 ${formatGbShort(ov.totalBytes)}（已用 ${ov.usedPct}%）· 点击打开空间清理台`
            : '打开空间清理台 (Cmd+Option+D)',
      })
      .catch(() => {})
  }

  async function getReclaimedBytes(): Promise<number> {
    const raw = await orca.storage.get('totalReclaimedBytes').catch(() => 0)
    const n = Number(raw || 0)
    return Number.isFinite(n) && n > 0 ? n : 0
  }

  if (!options.disableInitialStatusPoll) {
    void getOverview().then(updateStatusBar).catch(() => {})
  }

  orca.commands.register('disk-cleaner.openPanel', async () => {
    const pluginKey = await resolveSelfPluginKey()
    await orcaCli(['plugin', 'open', pluginKey, '--panel', 'disk-cleaner-panel', '--json'], 10000)
    return { opened: true }
  })

  orca.panels.handle('disk.overview', async () => {
    const [overview, totalReclaimedBytes] = await Promise.all([getOverview(), getReclaimedBytes()])
    updateStatusBar(overview)
    return { overview, totalReclaimedBytes }
  })

  orca.panels.handle('disk.scan', async (input): Promise<DiskScanResult> => {
    const [scan, totalReclaimedBytes] = await Promise.all([
      scanLocalStorage({
        ...(options.scanOptions || {}),
        includeLargeFiles: input?.includeLargeFiles !== false,
      }),
      getReclaimedBytes(),
    ])

    itemRegistry.clear()
    for (const item of scan.items) {
      itemRegistry.set(item.id, item)
    }

    updateStatusBar(scan.overview)

    return {
      overview: scan.overview,
      categories: scan.categories,
      items: scan.items,
      totals: scan.totals,
      totalReclaimedBytes,
      durationMs: scan.durationMs,
    }
  })

  orca.panels.handle('disk.clean', async (input): Promise<CleanActionResult> => {
    const ids = Array.isArray(input?.ids) ? input.ids.map(String) : []
    const permanentSafeOnly = Boolean(input?.permanentSafeOnly)

    let cleanedCount = 0
    let failedCount = 0
    let freedBytes = 0
    const cleanedIds: string[] = []
    const errors: { id: string; name: string; reason: string }[] = []
    let usedPermanent = false

    for (const id of ids) {
      const item = itemRegistry.get(id)
      if (!item) continue
      const res = await cleanSingleItem(item, {
        permanentSafeOnly,
        homeDir: options.scanOptions?.homeDir,
        tmpDir: options.scanOptions?.tmpDir,
        trashDirOverride: options.trashDirOverride,
      })
      if (res.ok) {
        cleanedCount += 1
        freedBytes += item.sizeBytes
        cleanedIds.push(id)
        itemRegistry.delete(id)
        if (res.mode === 'permanent') usedPermanent = true
      } else {
        failedCount += 1
        errors.push({ id, name: item.name, reason: res.error || '清理失败' })
      }
    }

    const prevReclaimed = await getReclaimedBytes()
    const totalReclaimedBytes = prevReclaimed + freedBytes
    if (freedBytes > 0) {
      await orca.storage.set('totalReclaimedBytes', totalReclaimedBytes).catch(() => {})
    }

    const overview = await getOverview()
    updateStatusBar(overview)

    if (cleanedCount > 0) {
      void orca.host
        .call('notifications.show', {
          title: '空间清理完成',
          body: usedPermanent
            ? `已清理 ${cleanedCount} 项，释放约 ${formatGbShort(freedBytes)}`
            : `已将 ${cleanedCount} 项（约 ${formatGbShort(freedBytes)}）移入废纸篓，清空废纸篓即可立即释放空间`,
        })
        .catch(() => {})
    }

    return {
      ok: failedCount === 0,
      mode: usedPermanent ? 'permanent' : 'trash',
      cleanedCount,
      failedCount,
      freedBytes,
      cleanedIds,
      errors,
      overview,
      totalReclaimedBytes,
    }
  })

  orca.panels.handle('disk.emptyTrash', async () => {
    const fn = options.emptyTrashFn || emptyMacTrash
    const res = await fn()
    const overview = await getOverview()
    updateStatusBar(overview)
    const out: { ok: boolean; error?: string; overview: DiskOverview } = {
      ok: res.ok,
      overview,
    }
    if (res.error) out.error = res.error
    return out
  })

  orca.panels.handle('disk.reveal', async ({ id }) => {
    const item = itemRegistry.get(id)
    if (!item || !existsSync(item.fullPath)) return { ok: false }
    try {
      if (process.platform === 'darwin') {
        await execFileAsync('open', ['-R', item.fullPath], { timeout: 6000 })
        return { ok: true }
      }
      if (process.platform === 'win32') {
        await execFileAsync('explorer', ['/select,', item.fullPath], { timeout: 6000 })
        return { ok: true }
      }
      await execFileAsync('xdg-open', [item.fullPath], { timeout: 6000 })
      return { ok: true }
    } catch {
      return { ok: false }
    }
  })

  orca.panels.handle('disk.openWorkbench', async (input) => {
    const dir = join(homedir(), '.config', 'orca-disk-cleaner')
    const filePath = join(dir, 'stage.diskclean')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(
      filePath,
      JSON.stringify({ type: 'disk-cleaner', version: 1, tier: input?.tier || 'safe' }, null, 2) + '\n',
      'utf8'
    )
    const pluginKey = await resolveSelfPluginKey()
    const res = await orcaCli(['plugin', 'open', pluginKey, '--editor', filePath, '--json'], 12000)
    return { ok: res.ok }
  })
}

export default function activate(orca: OrcaWorkerApi): void {
  registerWorkerHandlers(orca)
}
