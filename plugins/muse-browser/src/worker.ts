import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, open, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import { createMuseBridge, type MuseBridge } from './muse-bridge.mjs'
import type { MuseBootstrapResult, MuseEnginePref, MuseHistoryResult, MuseSendResult, MuseSyncResult, OrcaDispatchTargets } from './protocol'

const execFileAsync = promisify(execFile)
const PLUGIN_ID_SUFFIX = '.muse-browser'
const STATUS_BAR_ID = 'muse-browser-status'
const CONFIG_DIR = join(homedir(), '.config', 'orca-muse-browser')
const MEDIA_CACHE_DIR = join(tmpdir(), 'orca-muse-browser-media')
const DEFAULT_CHUNK_BYTES = 36 * 1024 // 36 KiB raw -> 48 KiB base64 (safely under 64 KiB IPC cap)
const SAFE_DIRECT_OPEN_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif',
  '.mp4', '.m4v', '.mov', '.webm',
  '.txt', '.md', '.markdown', '.pdf',
])

export function isSafeDirectOpenExtension(filePath: string): boolean {
  return SAFE_DIRECT_OPEN_EXTS.has(extname(String(filePath || '')).toLowerCase())
}

export type OrcaCliRunner = (args: string[], timeoutMs?: number) => Promise<{ ok: boolean; data?: any; code?: string }>

function resolveOrcaBin(): string {
  if (process.env.ORCA_CLI_COMMAND && existsSync(process.env.ORCA_CLI_COMMAND)) {
    return process.env.ORCA_CLI_COMMAND
  }
  const appBin = '/Applications/Orca.app/Contents/Resources/bin/orca'
  if (existsSync(appBin)) return appBin
  return 'orca'
}

export function defaultOrcaCliRunner(args: string[], timeoutMs = 20000): Promise<{ ok: boolean; data?: any; code?: string }> {
  const bin = resolveOrcaBin()
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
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

export interface WorkerOptions {
  bridge?: MuseBridge
  orcaCli?: OrcaCliRunner
  writeMcpPointer?: boolean
}

export function registerWorkerHandlers(orca: OrcaWorkerApi, options: WorkerOptions = {}): void {
  const bridge = options.bridge || createMuseBridge()
  const orcaCli = options.orcaCli || defaultOrcaCliRunner
  let cachedSelfPluginKey: string | null = null
  let activeRunningSessionId: string | null = null
  const mediaFiles = new Map<string, { path: string; mimeType: string; size: number; label: string }>()
  const posterCache = new Map<string, string | null>()

  if (options.writeMcpPointer !== false) {
    try {
      const here = dirname(fileURLToPath(import.meta.url))
      const mcpPath = join(here, 'mcp-server.mjs')
      if (existsSync(mcpPath)) {
        void mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 })
          .then(() => writeFile(join(CONFIG_DIR, 'mcp-entry.json'), JSON.stringify({ path: mcpPath }, null, 2) + '\n', 'utf8'))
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

  function updateStatusBar(connected: boolean, count: number, needsLogin = false, activeEngine = 'none'): void {
    const tag = activeEngine === 'headless' ? '静默' : activeEngine === 'chrome' ? 'Chrome' : ''
    void orca.host
      .call('statusBar.update', {
        id: STATUS_BAR_ID,
        text: connected ? `Muse${tag ? ' · ' + tag : ''} (${count})` : needsLogin ? 'Muse · 需登录' : 'Muse · 未连接',
        tone: connected ? 'neutral' : 'warning',
        tooltip: '打开 Muse 面板 (Cmd+Shift+M)',
      })
      .catch(() => {})
  }

  async function syncStoredEnginePref(override?: MuseEnginePref): Promise<MuseEnginePref> {
    if (override === 'auto' || override === 'chrome' || override === 'headless') {
      bridge.setEnginePref(override)
      await orca.storage.set('enginePref', override).catch(() => {})
      return override
    }
    const saved = await orca.storage.get('enginePref').catch(() => null)
    const pref: MuseEnginePref = saved === 'chrome' || saved === 'headless' ? saved : 'auto'
    bridge.setEnginePref(pref)
    return pref
  }

  orca.commands.register('muse-browser.openPanel', async () => {
    const pluginKey = await resolveSelfPluginKey()
    await orcaCli(['plugin', 'open', pluginKey, '--panel', 'muse-browser-chat', '--json'], 10000)
    return { opened: true }
  })

  orca.panels.handle('muse.setEngine', async ({ enginePref }) => {
    const pref = await syncStoredEnginePref(enginePref)
    if (pref === 'chrome') {
      // Stop idle headless process when user explicitly switches to daily Chrome to save memory
      void bridge.stopEngine().catch(() => {})
    }
    return { ok: true, enginePref: pref }
  })

  orca.panels.handle('muse.bootstrap', async (input): Promise<MuseBootstrapResult> => {
    await syncStoredEnginePref(input?.enginePref)
    const sessRes = await bridge.listSessions({ forceLive: Boolean(input?.forceLive) })
    updateStatusBar(sessRes.connected, sessRes.sessions.length, sessRes.needsLogin, sessRes.activeEngine)
    if (!sessRes.connected) {
      return {
        connected: false,
        needsLogin: sessRes.needsLogin,
        enginePref: sessRes.enginePref,
        activeEngine: sessRes.activeEngine,
        bridgeError: sessRes.error,
        sessions: [],
        selectedSessionId: null,
        messages: [],
        activeRunningSessionId,
      }
    }

    const stored = await orca.storage.get('selectedSessionId').catch(() => null)
    const savedId = typeof stored === 'string' ? stored : null
    const chosen =
      (savedId && sessRes.sessions.find((s) => s.sessionId === savedId)) ||
      sessRes.sessions.find((s) => s.isPrimary) ||
      sessRes.sessions[0] ||
      null

    let messages = [] as MuseBootstrapResult['messages']
    if (chosen) {
      try {
        const hist = await bridge.readHistory({
          sessionId: chosen.sessionId,
          isPrimary: chosen.isPrimary,
          forceLive: Boolean(input?.forceLive),
        })
        messages = hist.messages
      } catch {
        messages = []
      }
    }

    return {
      connected: true,
      needsLogin: false,
      enginePref: sessRes.enginePref,
      activeEngine: sessRes.activeEngine,
      bridgeError: null,
      sessions: sessRes.sessions,
      selectedSessionId: chosen?.sessionId || null,
      messages,
      activeRunningSessionId,
    }
  })

  orca.panels.handle('muse.sessions', async (input) => {
    await syncStoredEnginePref()
    const sessRes = await bridge.listSessions({ forceLive: Boolean(input?.forceLive) })
    updateStatusBar(sessRes.connected, sessRes.sessions.length, sessRes.needsLogin, sessRes.activeEngine)
    return {
      connected: sessRes.connected,
      needsLogin: sessRes.needsLogin,
      enginePref: sessRes.enginePref,
      activeEngine: sessRes.activeEngine,
      bridgeError: sessRes.error,
      sessions: sessRes.sessions,
    }
  })

  orca.panels.handle('muse.startLogin', async () => {
    return bridge.startLogin({
      onLoggedIn() {
        orca.panels.post('muse.loginComplete', { ok: true })
        void orca.host
          .call('notifications.show', {
            title: 'Muse 登录成功',
            body: '已自动切回后台静默模式，关掉日常 Chrome 也能继续用',
          })
          .catch(() => {})
      },
    })
  })

  orca.panels.handle('muse.stopEngine', async () => {
    const res = await bridge.stopEngine()
    updateStatusBar(false, 0, false)
    return res
  })

  orca.panels.handle('muse.history', async ({ sessionId, isPrimary, forceLive }): Promise<MuseHistoryResult> => {
    if (sessionId) {
      void orca.storage.set('selectedSessionId', sessionId).catch(() => {})
    }
    return bridge.readHistory({ sessionId, isPrimary, forceLive })
  })

  orca.panels.handle('muse.sync', async (input): Promise<MuseSyncResult> => {
    await syncStoredEnginePref()
    const res = await bridge.syncSnapshot({
      sessionId: input?.sessionId || null,
      isPrimary: Boolean(input?.isPrimary),
    })
    updateStatusBar(res.connected, res.sessions.length, res.needsLogin, res.activeEngine)
    return {
      connected: res.connected,
      needsLogin: res.needsLogin,
      enginePref: res.enginePref,
      activeEngine: res.activeEngine,
      bridgeError: res.error,
      sessions: res.sessions,
      sessionId: res.sessionId,
      isPrimary: res.isPrimary,
      messages: res.messages,
      isGenerating: res.isGenerating,
      transcriptStale: res.transcriptStale,
    }
  })

  orca.panels.handle('muse.mediaPoster', async ({ sessionId, isPrimary, msgId, kind, posterBlobUrl, blobUrl }) => {
    const cacheId = `${sessionId}::${msgId}::${kind}`
    if (posterCache.has(cacheId)) {
      return { dataUrl: posterCache.get(cacheId) ?? null }
    }
    try {
      await mkdir(MEDIA_CACHE_DIR, { recursive: true })
      const hash = createHash('sha256').update(cacheId).digest('hex').slice(0, 14)
      const rawImgPath = join(MEDIA_CACHE_DIR, `poster-raw-${hash}.img`)
      const outJpg = join(MEDIA_CACHE_DIR, `poster-${hash}.jpg`)

      if (!existsSync(outJpg)) {
        const preferred = kind === 'video' ? posterBlobUrl : blobUrl
        const ex = await bridge.extractBlobToFile({
          sessionId,
          isPrimary,
          msgId,
          kind: 'image',
          preferredBlobUrl: preferred,
          destPath: rawImgPath,
          fastOnly: true,
        })
        if (ex.ok && existsSync(rawImgPath)) {
          if (process.platform === 'darwin') {
            await execFileAsync('sips', ['-Z', '420', '-s', 'format', 'jpeg', '-s', 'formatOptions', '66', rawImgPath, '--out', outJpg], {
              timeout: 5000,
            }).catch(() => {})
          }
        }
      }

      if (existsSync(outJpg)) {
        const raw = await readFile(outJpg)
        if (raw.length > 0 && raw.length <= 44 * 1024) {
          const dataUrl = `data:image/jpeg;base64,${raw.toString('base64')}`
          posterCache.set(cacheId, dataUrl)
          return { dataUrl }
        }
      }
    } catch {}
    return { dataUrl: null }
  })

  function classifySandboxFile(filePath: string): { kind: 'markdown' | 'image' | 'video' | 'text' | 'binary'; mimeType: string; ext: string } {
    const ext = extname(filePath).toLowerCase()
    if (ext === '.md' || ext === '.markdown') return { kind: 'markdown', mimeType: 'text/markdown; charset=utf-8', ext }
    if (ext === '.png') return { kind: 'image', mimeType: 'image/png', ext }
    if (ext === '.jpg' || ext === '.jpeg') return { kind: 'image', mimeType: 'image/jpeg', ext }
    if (ext === '.webp') return { kind: 'image', mimeType: 'image/webp', ext }
    if (ext === '.gif') return { kind: 'image', mimeType: 'image/gif', ext }
    if (ext === '.svg') return { kind: 'image', mimeType: 'image/svg+xml', ext }
    if (ext === '.mp4' || ext === '.m4v') return { kind: 'video', mimeType: 'video/mp4', ext }
    if (ext === '.mov') return { kind: 'video', mimeType: 'video/quicktime', ext }
    if (ext === '.webm') return { kind: 'video', mimeType: 'video/webm', ext }
    if (ext === '.pdf') return { kind: 'binary', mimeType: 'application/pdf', ext: '.pdf' }
    if (ext === '.txt' || ext === '.json' || ext === '.yaml' || ext === '.yml' || ext === '.csv' || ext === '.html' || ext === '.py' || ext === '.js' || ext === '.ts' || ext === '.css') {
      return { kind: 'text', mimeType: 'text/plain; charset=utf-8', ext }
    }
    return { kind: 'binary', mimeType: 'application/octet-stream', ext: '.bin' }
  }

  orca.panels.handle('muse.prepareMedia', async ({ sessionId, isPrimary, msgId, mediaKey, kind, label, mimeType, blobUrl, path: sandboxPath }) => {
    const cacheKey = createHash('sha256').update(`${sessionId}::${mediaKey}`).digest('hex').slice(0, 16)
    const ext = kind === 'video' ? '.mp4' : '.jpg'
    const destPath = join(MEDIA_CACHE_DIR, `${cacheKey}${ext}`)

    try {
      await mkdir(MEDIA_CACHE_DIR, { recursive: true })
      let size = 0
      let resolvedMime = mimeType || (kind === 'video' ? 'video/mp4' : 'image/jpeg')

      if (existsSync(destPath)) {
        const st = await stat(destPath)
        if (st.size > 0) size = st.size
      }
      if (!size) {
        const ex = await bridge.extractBlobToFile({
          sessionId,
          isPrimary,
          msgId,
          kind,
          preferredBlobUrl: blobUrl,
          sandboxPath,
          destPath,
        })
        if (!ex.ok) {
          return {
            ok: false,
            cacheKey: null,
            size: 0,
            mimeType: resolvedMime,
            totalChunks: 0,
            chunkBytes: DEFAULT_CHUNK_BYTES,
            error: ex.error || '无法读取媒体文件',
          }
        }
        size = ex.size
        if (ex.mimeType) resolvedMime = ex.mimeType
      }

      let playPath = destPath
      if (kind === 'video' && existsSync(destPath)) {
        // Ensure web-playable H.264/yuv420p + faststart if source is HEVC/hvc1 or incompatible codec
        const ffprobeBin = existsSync('/opt/homebrew/bin/ffprobe') ? '/opt/homebrew/bin/ffprobe' : 'ffprobe'
        const ffmpegBin = existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg'
        const probe = await execFileAsync(
          ffprobeBin,
          ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt', '-of', 'default=noprint_wrappers=1:nokey=1', destPath],
          { timeout: 4000 }
        ).catch(() => null)
        const lines = (probe?.stdout || '').trim().split(/\s+/)
        const codec = (lines[0] || '').toLowerCase()
        const pixFmt = (lines[1] || '').toLowerCase()
        if (codec && (codec !== 'h264' || (pixFmt && pixFmt !== 'yuv420p'))) {
          const compatPath = join(MEDIA_CACHE_DIR, `${cacheKey}-h264.mp4`)
          if (!existsSync(compatPath)) {
            await execFileAsync(
              ffmpegBin,
              ['-y', '-i', destPath, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', compatPath],
              { timeout: 25000 }
            ).catch(() => null)
          }
          if (existsSync(compatPath)) {
            const cst = await stat(compatPath).catch(() => null)
            if (cst && cst.size > 0) {
              playPath = compatPath
              size = cst.size
              resolvedMime = 'video/mp4'
            }
          }
        }
      }

      mediaFiles.set(cacheKey, { path: playPath, mimeType: resolvedMime, size, label: label || `${cacheKey}${ext}` })
      return {
        ok: true,
        cacheKey,
        size,
        mimeType: resolvedMime,
        totalChunks: Math.max(1, Math.ceil(size / DEFAULT_CHUNK_BYTES)),
        chunkBytes: DEFAULT_CHUNK_BYTES,
      }
    } catch (err: any) {
      return {
        ok: false,
        cacheKey: null,
        size: 0,
        mimeType: mimeType || 'video/mp4',
        totalChunks: 0,
        chunkBytes: DEFAULT_CHUNK_BYTES,
        error: String(err?.message || err || '读取失败'),
      }
    }
  })

  orca.panels.handle('muse.readSandboxFile', async ({ sandboxPath, label }) => {
    const clean = String(sandboxPath || '').trim()
    const info = classifySandboxFile(clean)
    const fileName = basename(clean.replace(/^sandbox:\/\//i, '')) || label || 'muse-file'
    const cacheKey = createHash('sha256').update(`sandbox::${clean}`).digest('hex').slice(0, 16)
    const destPath = join(MEDIA_CACHE_DIR, `sb-${cacheKey}${info.ext}`)

    try {
      await mkdir(MEDIA_CACHE_DIR, { recursive: true })
      let size = 0
      if (existsSync(destPath)) {
        const st = await stat(destPath)
        if (st.size > 0) size = st.size
      }
      if (!size) {
        const res = await bridge.readSandboxFile({ sandboxPath: clean, destPath })
        if (!res.ok) {
          return {
            ok: false,
            cacheKey: null,
            name: fileName,
            kind: info.kind,
            mimeType: info.mimeType,
            size: 0,
            error: res.error || '无法从 Muse 拉取该文件',
          }
        }
        size = res.size
      }

      mediaFiles.set(cacheKey, { path: destPath, mimeType: info.mimeType, size, label: fileName })

      if (info.kind === 'markdown' || info.kind === 'text') {
        if (size <= 36 * 1024) {
          const text = await readFile(destPath, 'utf8')
          return {
            ok: true,
            cacheKey,
            name: fileName,
            kind: info.kind,
            mimeType: info.mimeType,
            size,
            text,
          }
        }
        return {
          ok: true,
          cacheKey,
          name: fileName,
          kind: info.kind,
          mimeType: info.mimeType,
          size,
          chunked: true,
          totalChunks: Math.max(1, Math.ceil(Math.min(size, 512 * 1024) / DEFAULT_CHUNK_BYTES)),
          chunkBytes: DEFAULT_CHUNK_BYTES,
        }
      }

      return {
        ok: true,
        cacheKey,
        name: fileName,
        kind: info.kind,
        mimeType: info.mimeType,
        size,
        chunked: true,
        totalChunks: Math.max(1, Math.ceil(size / DEFAULT_CHUNK_BYTES)),
        chunkBytes: DEFAULT_CHUNK_BYTES,
      }
    } catch (err: any) {
      return {
        ok: false,
        cacheKey: null,
        name: fileName,
        kind: info.kind,
        mimeType: info.mimeType,
        size: 0,
        error: String(err?.message || err || '同步文件失败'),
      }
    }
  })

  orca.panels.handle('muse.readMediaChunk', async ({ cacheKey, chunkIndex, chunkBytes }) => {
    const entry = mediaFiles.get(cacheKey)
    if (!entry || !existsSync(entry.path)) {
      const err: any = new Error('Cached media not found')
      err.code = 'invalid_params'
      throw err
    }
    const perChunk = Math.min(Math.max(Number(chunkBytes) || DEFAULT_CHUNK_BYTES, 4096), 42 * 1024)
    const idx = Math.max(0, Math.floor(Number(chunkIndex) || 0))
    const st = await stat(entry.path)
    const totalChunks = Math.max(1, Math.ceil(st.size / perChunk))
    const offset = idx * perChunk
    if (offset >= st.size) {
      return { chunkIndex: idx, totalChunks, base64: '', size: st.size }
    }
    const toRead = Math.min(perChunk, st.size - offset)
    const fh = await open(entry.path, 'r')
    try {
      const buf = Buffer.alloc(toRead)
      const { bytesRead } = await fh.read(buf, 0, toRead, offset)
      return {
        chunkIndex: idx,
        totalChunks,
        base64: buf.subarray(0, bytesRead).toString('base64'),
        size: st.size,
      }
    } finally {
      await fh.close()
    }
  })

  orca.panels.handle('muse.openMediaSystem', async ({ cacheKey, saveToDownloads, label }) => {
    const entry = mediaFiles.get(cacheKey)
    if (!entry || !existsSync(entry.path)) return { ok: false }
    try {
      if (saveToDownloads) {
        const isVideo = entry.mimeType.includes('video')
        const destDir = join(homedir(), 'Downloads', isVideo ? '视频' : 'Muse')
        await mkdir(destDir, { recursive: true })
        const origExt = extname(entry.path) || (isVideo ? '.mp4' : '')
        const safeBase = String(label || entry.label || cacheKey)
          .replace(/[\/\\:*?"<>|]/g, '_')
          .slice(0, 80)
        const finalName = extname(safeBase) ? safeBase : `${safeBase}${origExt}`
        const savedPath = join(destDir, finalName)
        await copyFile(entry.path, savedPath)
        if (process.platform === 'darwin') {
          await execFileAsync('open', ['-R', savedPath], { timeout: 6000 }).catch(() => {})
        }
        return { ok: true, savedPath }
      }
      if (process.platform === 'darwin') {
        // Only open safe media/document extensions directly; reveal any other/script/binary file in Finder
        if (isSafeDirectOpenExtension(entry.path)) {
          await execFileAsync('open', [entry.path], { timeout: 6000 })
        } else {
          await execFileAsync('open', ['-R', entry.path], { timeout: 6000 })
        }
        return { ok: true }
      }
      return { ok: false }
    } catch {
      return { ok: false }
    }
  })

  orca.panels.handle('muse.send', async ({ sessionId, isPrimary, newChat, text }): Promise<MuseSendResult> => {
    activeRunningSessionId = newChat ? '__new__' : (sessionId || '__primary__')
    orca.panels.post('muse.stream', {
      sessionId: sessionId || null,
      text: '',
      isStreaming: true,
    })

    try {
      const res = await bridge.sendMessage({
        sessionId,
        isPrimary,
        newChat,
        text,
        onProgress(ev) {
          orca.panels.post('muse.stream', {
            sessionId: ev.sessionId,
            text: ev.text,
            isStreaming: ev.isStreaming,
          })
        },
      })
      activeRunningSessionId = null
      if (res.sessionId) {
        void orca.storage.set('selectedSessionId', res.sessionId).catch(() => {})
      }
      const doneEvent: any = {
        sessionId: res.sessionId,
        text: res.reply || '',
        isStreaming: false,
        done: true,
      }
      if (res.error) doneEvent.error = res.error
      orca.panels.post('muse.stream', doneEvent)
      if (res.ok && res.reply) {
        void orca.host
          .call('notifications.show', {
            title: 'Muse 已回复',
            body: res.reply.replace(/\s+/g, ' ').slice(0, 90),
          })
          .catch(() => {})
      }
      return res
    } catch (err: any) {
      activeRunningSessionId = null
      const msg = String(err?.message || err || '发送失败')
      orca.panels.post('muse.stream', {
        sessionId: sessionId || null,
        text: '',
        isStreaming: false,
        done: true,
        error: msg,
      })
      return { ok: false, sessionId: sessionId || null, reply: null, messages: [], error: msg }
    }
  })

  orca.panels.handle('muse.openWorkbench', async (input) => {
    const filePath = join(CONFIG_DIR, 'workbench.musechat')
    await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 })
    await writeFile(
      filePath,
      JSON.stringify({ type: 'muse-browser', version: 1, sessionId: input?.sessionId || null }, null, 2) + '\n',
      'utf8'
    )
    const pluginKey = await resolveSelfPluginKey()
    const res = await orcaCli(['plugin', 'open', pluginKey, '--editor', filePath, '--json'], 12000)
    return { ok: res.ok }
  })

  orca.panels.handle('muse.openInChrome', async (input) => {
    const url = input?.sessionId && !input?.isPrimary
      ? `https://muse.ai/thread/${encodeURIComponent(input.sessionId)}`
      : 'https://muse.ai/'
    try {
      if (process.platform === 'darwin') {
        await execFileAsync('open', ['-a', 'Google Chrome', url], { timeout: 6000 })
        return { ok: true }
      }
      return { ok: false }
    } catch {
      return { ok: false }
    }
  })

  orca.panels.handle('muse.targets', async (): Promise<OrcaDispatchTargets> => {
    const [focused, wsRes, agentsRes] = await Promise.all([
      orca.host.call('workspace.readContext').catch(() => null),
      orca.host.call('workspace.list').catch(() => null),
      orca.host.call('agents.list').catch(() => null),
    ])
    const ws = focused?.workspaceId ? (wsRes?.workspaces || []).find((w: any) => w.id === focused.workspaceId) : null
    const terminals: { id: string; title: string; agent: string }[] = []
    const seen = new Set<string>()
    for (const a of agentsRes?.agents || []) {
      if (!a?.terminalId || seen.has(a.terminalId)) continue
      seen.add(a.terminalId)
      terminals.push({ id: a.terminalId, title: String(a.title || a.agent || 'Agent'), agent: String(a.agent || 'agent') })
    }
    for (const t of focused?.terminals || []) {
      if (!t?.id || seen.has(t.id)) continue
      seen.add(t.id)
      terminals.push({ id: t.id, title: String(t.title || 'Terminal'), agent: 'terminal' })
    }
    return {
      workspaceId: focused?.workspaceId || null,
      workspaceName: focused?.displayName || ws?.name || null,
      workspacePath: ws?.path || null,
      terminals,
    }
  })

  orca.panels.handle('muse.dispatch', async ({ text, note, mode, terminalId, workspaceId, workspacePath }) => {
    const cleanReply = String(text || '').trim()
    if (!cleanReply) return { ok: false }
    const prompt = note && note.trim()
      ? `${note.trim()}\n\n--- 来自浏览器版 Muse 的参考内容 ---\n${cleanReply}`
      : `请基于以下来自 Muse 的方案/内容继续执行：\n\n${cleanReply}`

    if (mode === 'terminal' && terminalId) {
      const res = await orca.host.call('terminal.sendText', { terminalId, text: prompt, enter: true })
      return { ok: Boolean(res?.accepted) }
    }
    if (mode === 'chat' && (workspaceId || workspacePath)) {
      const selector = workspacePath ? `path:${workspacePath}` : String(workspaceId)
      const res = await orcaCli(
        ['agent', 'launch', '--agent', 'antigravity', '--worktree', selector, '--surface', 'chat', '--prompt', prompt, '--focus', '--json'],
        20000
      )
      return { ok: res.ok }
    }
    return { ok: false }
  })
}

export default function activate(orca: OrcaWorkerApi): void {
  registerWorkerHandlers(orca)
}
