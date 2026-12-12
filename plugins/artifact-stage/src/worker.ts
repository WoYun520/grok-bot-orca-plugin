import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, open, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import type {
  ArtifactChunkResult,
  ArtifactItem,
  ArtifactPreviewResult,
  ArtifactScanResult,
  ArtifactScope,
  ArtifactThumbResult,
  ArtifactThumbsBatchResult,
  SendBackTarget,
} from './protocol'
import { getMimeType, scanArtifacts } from './scanner'

const execFileAsync = promisify(execFile)
const PLUGIN_ID_SUFFIX = '.artifact-stage'
const STATUS_BAR_ID = 'artifact-stage-status'
const THUMB_DIR = join(tmpdir(), 'orca-artifact-stage-thumbs')
const DEFAULT_CHUNK_BYTES = 40 * 1024 // 40 KiB raw -> ~53.3 KiB base64 (safely under 64 KiB IPC cap)
const INLINE_MEDIA_CAP_BYTES = 36 * 1024
const BATCH_THUMB_BYTE_BUDGET = 46 * 1024 // keep batched thumbs response safely under 64 KiB
const MAX_INLINE_VIDEO_BYTES = 10 * 1024 * 1024 // ~256 chunks max; larger opens smoothly in QuickTime
const MAX_TRANSCODE_SOURCE_BYTES = 45 * 1024 * 1024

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

function resolveBin(name: string): string {
  const brewBin = `/opt/homebrew/bin/${name}`
  if (existsSync(brewBin)) return brewBin
  const usrLocal = `/usr/local/bin/${name}`
  if (existsSync(usrLocal)) return usrLocal
  return name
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

let activeDebounceTimer: ReturnType<typeof setTimeout> | null = null

export interface WorkerOptions {
  orcaCli?: OrcaCliRunner
  extraSessionRoots?: { path: string; label: string }[]
  extraTranscriptFiles?: string[]
  homeDir?: string
  enableMediaServer?: boolean
}

export function registerWorkerHandlers(orca: OrcaWorkerApi, options: WorkerOptions = {}): void {
  const orcaCli = options.orcaCli || defaultOrcaCliRunner
  const itemRegistry = new Map<string, ArtifactItem>()
  const thumbCache = new Map<string, { mtimeMs: number; dataUrl: string | null; durationSec: number | null }>()
  const videoProbeCache = new Map<string, { mtimeMs: number; durationSec: number | null; codec: string | null }>()
  const previewFileCache = new Map<string, { mtimeMs: number; path: string; size: number; mimeType: string; isOptimized: boolean }>()
  const resolvedHtmlCache = new Map<string, { mtimeMs: number; buf: Buffer }>()
  let cachedSelfPluginKey: string | null = null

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

  async function getFocusedWorkspace(): Promise<{ id: string | null; name: string | null; path: string | null }> {
    const [focused, wsRes] = await Promise.all([
      orca.host.call('workspace.readContext').catch(() => null),
      orca.host.call('workspace.list').catch(() => null),
    ])
    if (!focused?.workspaceId) return { id: null, name: null, path: null }
    const ws = (wsRes?.workspaces || []).find((w: any) => w.id === focused.workspaceId)
    return {
      id: focused.workspaceId,
      name: focused.displayName || ws?.name || null,
      path: ws?.path || null,
    }
  }

  async function probeVideo(item: ArtifactItem): Promise<{ durationSec: number | null; codec: string | null }> {
    const cached = videoProbeCache.get(item.id)
    if (cached && cached.mtimeMs === item.mtimeMs) {
      return { durationSec: cached.durationSec, codec: cached.codec }
    }
    let durationSec: number | null = null
    let codec: string | null = null
    try {
      const ffprobeBin = resolveBin('ffprobe')
      const { stdout } = await execFileAsync(
        ffprobeBin,
        [
          '-v', 'error',
          '-select_streams', 'v:0',
          '-show_entries', 'stream=codec_name:format=duration',
          '-of', 'json',
          item.fullPath,
        ],
        { timeout: 4500 }
      )
      const parsed = JSON.parse(stdout || '{}')
      const d = Number(parsed?.format?.duration)
      if (Number.isFinite(d) && d > 0) durationSec = Math.round(d * 10) / 10
      const c = parsed?.streams?.[0]?.codec_name
      if (typeof c === 'string' && c.trim()) codec = c.trim().toLowerCase()
    } catch {}
    videoProbeCache.set(item.id, { mtimeMs: item.mtimeMs, durationSec, codec })
    return { durationSec, codec }
  }

  async function generateThumbnail(item: ArtifactItem): Promise<{ dataUrl: string | null; durationSec: number | null }> {
    const cached = thumbCache.get(item.id)
    if (cached && cached.mtimeMs === item.mtimeMs) {
      return { dataUrl: cached.dataUrl, durationSec: cached.durationSec }
    }

    let dataUrl: string | null = null
    let durationSec: number | null = null

    try {
      await mkdir(THUMB_DIR, { recursive: true })
      if (item.kind === 'image') {
        if (item.ext === '.svg' && item.size <= 24 * 1024) {
          const raw = await readFile(item.fullPath)
          dataUrl = `data:image/svg+xml;base64,${raw.toString('base64')}`
        } else if (item.size <= 18 * 1024) {
          const raw = await readFile(item.fullPath)
          dataUrl = `data:${getMimeType(item.fullPath)};base64,${raw.toString('base64')}`
        } else if (process.platform === 'darwin') {
          const outJpg = join(THUMB_DIR, `${item.id}-${Math.floor(item.mtimeMs)}-t260.jpg`)
          if (!existsSync(outJpg)) {
            await execFileAsync(
              'sips',
              ['-Z', '260', '-s', 'format', 'jpeg', '-s', 'formatOptions', '62', item.fullPath, '--out', outJpg],
              { timeout: 5000 }
            )
          }
          if (existsSync(outJpg)) {
            const raw = await readFile(outJpg)
            if (raw.length <= 28 * 1024) {
              dataUrl = `data:image/jpeg;base64,${raw.toString('base64')}`
            }
          }
        }
      } else if (item.kind === 'video') {
        const outJpg = join(THUMB_DIR, `${item.id}-${Math.floor(item.mtimeMs)}-v260.jpg`)
        const ffmpegBin = resolveBin('ffmpeg')
        const [probe] = await Promise.all([
          probeVideo(item),
          existsSync(outJpg)
            ? Promise.resolve()
            : execFileAsync(
                ffmpegBin,
                ['-y', '-ss', '0.5', '-i', item.fullPath, '-vframes', '1', '-vf', 'scale=260:-2', '-q:v', '7', outJpg],
                { timeout: 6000 }
              ).catch(() => null),
        ])
        durationSec = probe.durationSec
        if (existsSync(outJpg)) {
          const raw = await readFile(outJpg)
          if (raw.length <= 28 * 1024) {
            dataUrl = `data:image/jpeg;base64,${raw.toString('base64')}`
          }
        }
      }
    } catch {
      // thumbnail generation is best-effort
    }

    thumbCache.set(item.id, { mtimeMs: item.mtimeMs, dataUrl, durationSec })
    return { dataUrl, durationSec }
  }

  async function ensureOptimizedImagePreview(
    item: ArtifactItem,
    stSize: number,
    stMtimeMs: number
  ): Promise<{ path: string; size: number; mimeType: string; isOptimized: boolean } | null> {
    const cached = previewFileCache.get(item.id)
    if (cached && cached.mtimeMs === stMtimeMs && existsSync(cached.path)) {
      return cached
    }
    if (process.platform !== 'darwin' || item.ext === '.svg' || item.ext === '.gif') {
      return null
    }
    try {
      await mkdir(THUMB_DIR, { recursive: true })
      const outJpg = join(THUMB_DIR, `${item.id}-${Math.floor(stMtimeMs)}-p1800.jpg`)
      if (!existsSync(outJpg)) {
        await execFileAsync(
          'sips',
          ['-Z', '1800', '-s', 'format', 'jpeg', '-s', 'formatOptions', '82', item.fullPath, '--out', outJpg],
          { timeout: 8000 }
        )
      }
      if (existsSync(outJpg)) {
        const pst = await stat(outJpg)
        if (pst.size > 0 && pst.size < stSize) {
          const entry = { mtimeMs: stMtimeMs, path: outJpg, size: pst.size, mimeType: 'image/jpeg', isOptimized: true }
          previewFileCache.set(item.id, entry)
          return entry
        }
      }
    } catch {}
    return null
  }

  async function ensureWebVideoPreview(
    item: ArtifactItem,
    stSize: number,
    stMtimeMs: number,
    codec: string | null
  ): Promise<{ path: string; size: number; mimeType: string; isOptimized: boolean } | null> {
    const cached = previewFileCache.get(item.id)
    if (cached && cached.mtimeMs === stMtimeMs && existsSync(cached.path)) {
      return cached
    }
    const chromiumNativeCodec = codec === 'h264' || codec === 'vp8' || codec === 'vp9' || codec === 'av1'
    const needsTranscode = (!chromiumNativeCodec && codec !== null) || item.ext === '.mov' || stSize > 4 * 1024 * 1024
    if (!needsTranscode || stSize > MAX_TRANSCODE_SOURCE_BYTES) return null

    try {
      await mkdir(THUMB_DIR, { recursive: true })
      const outMp4 = join(THUMB_DIR, `${item.id}-${Math.floor(stMtimeMs)}-web720.mp4`)
      if (!existsSync(outMp4)) {
        const ffmpegBin = resolveBin('ffmpeg')
        await execFileAsync(
          ffmpegBin,
          [
            '-y',
            '-i', item.fullPath,
            '-vf', "scale='min(960,iw)':-2",
            '-c:v', 'libx264',
            '-preset', 'ultrafast',
            '-crf', '25',
            '-pix_fmt', 'yuv420p',
            '-c:a', 'aac',
            '-b:a', '96k',
            '-movflags', '+faststart',
            outMp4,
          ],
          { timeout: 25000 }
        )
      }
      if (existsSync(outMp4)) {
        const pst = await stat(outMp4)
        if (pst.size > 0 && pst.size <= MAX_INLINE_VIDEO_BYTES) {
          const entry = { mtimeMs: stMtimeMs, path: outMp4, size: pst.size, mimeType: 'video/mp4', isOptimized: true }
          previewFileCache.set(item.id, entry)
          return entry
        }
      }
    } catch {}
    return null
  }

  function notifyArtifactChanged(reason: string): void {
    if (activeDebounceTimer) clearTimeout(activeDebounceTimer)
    activeDebounceTimer = setTimeout(() => {
      activeDebounceTimer = null
      orca.panels.post('artifact.changed', { reason })
    }, 1200)
    activeDebounceTimer.unref?.()
  }

  // Auto-refresh when workspace switches or an agent finishes work
  orca.events.on('workspace.changed', () => notifyArtifactChanged('workspace.changed'))
  orca.events.on('agent.status.changed', (ev: any) => {
    if (!ev || ev.state === 'done' || ev.state === 'waiting') {
      notifyArtifactChanged('agent.done')
    }
  })

  orca.commands.register('artifact-stage.openPanel', async () => {
    const pluginKey = await resolveSelfPluginKey()
    await orcaCli(['plugin', 'open', pluginKey, '--panel', 'artifact-stage-panel', '--json'], 10000)
    return { opened: true }
  })

  orca.panels.handle('artifact.scan', async (input): Promise<ArtifactScanResult> => {
    const scope: ArtifactScope =
      input?.scope === 'workspace' || input?.scope === 'session' ? input.scope : 'all'
    const limit = Math.min(Math.max(Number(input?.limit) || 140, 10), 200)
    const ws = await getFocusedWorkspace()

    const items = await scanArtifacts({
      workspacePath: ws.path,
      workspaceName: ws.name,
      scope,
      limit,
      extraSessionRoots: options.extraSessionRoots,
      extraTranscriptFiles: options.extraTranscriptFiles,
      homeDir: options.homeDir,
    })

    itemRegistry.clear()
    const counts = { all: items.length, image: 0, video: 0, html: 0, markdown: 0, other: 0 }

    for (const item of items) {
      const cached = thumbCache.get(item.id)
      if (cached && cached.mtimeMs === item.mtimeMs && cached.durationSec !== null) {
        item.durationSec = cached.durationSec
      }
      itemRegistry.set(item.id, item)
      if (item.kind === 'image') counts.image += 1
      else if (item.kind === 'video') counts.video += 1
      else if (item.kind === 'html') counts.html += 1
      else if (item.kind === 'markdown') counts.markdown += 1
      else counts.other += 1
    }

    void orca.host
      .call('statusBar.update', {
        id: STATUS_BAR_ID,
        text: counts.all > 0 ? `产物 · ${counts.all}` : '产物预览台',
        tone: 'neutral',
        tooltip: '打开产物预览台 (Cmd+Option+A)',
      })
      .catch(() => {})

    return {
      workspaceName: ws.name,
      workspacePath: ws.path,
      scope,
      items,
      counts,
    }
  })

  orca.panels.handle('artifact.thumb', async ({ id }): Promise<ArtifactThumbResult> => {
    const item = itemRegistry.get(id)
    if (!item || !existsSync(item.fullPath)) return { id, dataUrl: null, durationSec: null }
    const res = await generateThumbnail(item)
    return { id, dataUrl: res.dataUrl, durationSec: res.durationSec }
  })

  orca.panels.handle('artifact.thumbsBatch', async (input): Promise<ArtifactThumbsBatchResult> => {
    const rawIds = Array.isArray(input?.ids) ? input.ids.slice(0, 8) : []
    const items: ArtifactThumbResult[] = []
    const deferredIds: string[] = []
    let usedBytes = 0

    for (const id of rawIds) {
      const item = itemRegistry.get(id)
      if (!item || !existsSync(item.fullPath)) {
        items.push({ id, dataUrl: null, durationSec: null })
        continue
      }
      const res = await generateThumbnail(item)
      const dataLen = res.dataUrl ? res.dataUrl.length : 0
      if (items.length > 0 && usedBytes + dataLen > BATCH_THUMB_BYTE_BUDGET) {
        deferredIds.push(id)
        continue
      }
      usedBytes += dataLen
      items.push({ id, dataUrl: res.dataUrl, durationSec: res.durationSec })
    }

    return { items, deferredIds }
  })

  async function inlineLocalHtmlImages(html: string, htmlFullPath: string): Promise<string> {
    const baseDir = dirname(htmlFullPath)
    const imgRegex = /(<img\b[^>]*?\bsrc\s*=\s*["'])([^"']+)(["'][^>]*>)/gi
    const matches = [...html.matchAll(imgRegex)]
    if (!matches.length) return html

    const replacements = new Map<string, string>()
    let count = 0
    for (const m of matches) {
      if (count >= 12) break
      const rawSrc = m[2]
      if (!rawSrc || /^(https?:|data:|blob:|\/\/|#)/i.test(rawSrc) || replacements.has(rawSrc)) continue
      const cleanSrc = rawSrc.split(/[?#]/)[0]
      const targetPath = resolve(baseDir, decodeURIComponent(cleanSrc))
      if (!existsSync(targetPath)) continue
      try {
        const st = await stat(targetPath)
        if (!st.isFile() || st.size === 0 || st.size > 20 * 1024 * 1024) continue
        let dataUrl: string | null = null
        if (st.size <= 64 * 1024) {
          const buf = await readFile(targetPath)
          dataUrl = `data:${getMimeType(targetPath)};base64,${buf.toString('base64')}`
        } else if (process.platform === 'darwin') {
          await mkdir(THUMB_DIR, { recursive: true })
          const outJpg = join(THUMB_DIR, `htmlimg-${Buffer.from(targetPath).toString('base64url').slice(-20)}-${Math.floor(st.mtimeMs)}.jpg`)
          if (!existsSync(outJpg)) {
            await execFileAsync('sips', ['-Z', '1280', '-s', 'format', 'jpeg', '-s', 'formatOptions', '80', targetPath, '--out', outJpg], {
              timeout: 5000,
            })
          }
          if (existsSync(outJpg)) {
            const buf = await readFile(outJpg)
            if (buf.length <= 220 * 1024) {
              dataUrl = `data:image/jpeg;base64,${buf.toString('base64')}`
            }
          }
        }
        if (dataUrl) {
          replacements.set(rawSrc, dataUrl)
          count += 1
        }
      } catch {
        // ignore unreadable relative image
      }
    }
    if (!replacements.size) return html
    return html.replace(imgRegex, (full, pre, src, post) => {
      const rep = replacements.get(src)
      return rep ? `${pre}${rep}${post}` : full
    })
  }

  orca.panels.handle('artifact.preview', async ({ id }): Promise<ArtifactPreviewResult> => {
    const item = itemRegistry.get(id)
    if (!item || !existsSync(item.fullPath)) {
      const err: any = new Error('Artifact file not found')
      err.code = 'invalid_params'
      throw err
    }
    const st = await stat(item.fullPath)
    const mimeType = getMimeType(item.fullPath)
    const base: ArtifactPreviewResult = {
      id: item.id,
      kind: item.kind,
      name: item.name,
      fullPath: item.fullPath,
      size: st.size,
      mimeType,
      durationSec: item.durationSec ?? null,
    }

    if (item.kind === 'markdown') {
      if (st.size <= INLINE_MEDIA_CAP_BYTES) {
        base.text = await readFile(item.fullPath, 'utf8')
        return base
      }
      const cappedBytes = Math.min(st.size, 512 * 1024)
      base.chunked = true
      base.chunkBytes = DEFAULT_CHUNK_BYTES
      base.totalChunks = Math.ceil(cappedBytes / DEFAULT_CHUNK_BYTES)
      return base
    }

    if (item.kind === 'html') {
      let cached = resolvedHtmlCache.get(item.id)
      if (!cached || cached.mtimeMs !== st.mtimeMs) {
        const rawHtml = st.size <= 512 * 1024 ? await readFile(item.fullPath, 'utf8') : (await readFile(item.fullPath)).subarray(0, 512 * 1024).toString('utf8')
        const inlined = await inlineLocalHtmlImages(rawHtml, item.fullPath)
        cached = { mtimeMs: st.mtimeMs, buf: Buffer.from(inlined, 'utf8') }
        resolvedHtmlCache.set(item.id, cached)
      }
      if (cached.buf.length <= INLINE_MEDIA_CAP_BYTES) {
        base.text = cached.buf.toString('utf8')
        return base
      }
      base.chunked = true
      base.chunkBytes = DEFAULT_CHUNK_BYTES
      base.totalChunks = Math.ceil(cached.buf.length / DEFAULT_CHUNK_BYTES)
      return base
    }

    if (item.kind === 'image') {
      if (st.size <= INLINE_MEDIA_CAP_BYTES) {
        const raw = await readFile(item.fullPath)
        base.inlineDataUrl = `data:${mimeType};base64,${raw.toString('base64')}`
        return base
      }
      const optimized = await ensureOptimizedImagePreview(item, st.size, st.mtimeMs)
      if (optimized) {
        if (optimized.size <= INLINE_MEDIA_CAP_BYTES) {
          const raw = await readFile(optimized.path)
          base.inlineDataUrl = `data:${optimized.mimeType};base64,${raw.toString('base64')}`
          base.previewMimeType = optimized.mimeType
          base.previewSize = optimized.size
          base.isOptimizedPreview = true
          return base
        }
        base.chunked = true
        base.chunkBytes = DEFAULT_CHUNK_BYTES
        base.totalChunks = Math.ceil(optimized.size / DEFAULT_CHUNK_BYTES)
        base.previewMimeType = optimized.mimeType
        base.previewSize = optimized.size
        base.isOptimizedPreview = true
        return base
      }
      // Fallback for GIF/SVG or non-macOS (cap at 6 MiB so IPC never floods)
      if (st.size <= 6 * 1024 * 1024) {
        base.chunked = true
        base.chunkBytes = DEFAULT_CHUNK_BYTES
        base.totalChunks = Math.ceil(st.size / DEFAULT_CHUNK_BYTES)
      } else {
        base.tooLargeReason = '原图体积较大，请点上方「系统打开」查看无损原图'
      }
      return base
    }

    if (item.kind === 'video') {
      const [th, probe] = await Promise.all([generateThumbnail(item), probeVideo(item)])
      if (th.dataUrl) base.inlineDataUrl = th.dataUrl
      if (probe.durationSec !== null) base.durationSec = probe.durationSec
      else if (th.durationSec !== null) base.durationSec = th.durationSec

      const webPreview = await ensureWebVideoPreview(item, st.size, st.mtimeMs, probe.codec)
      if (webPreview) {
        base.chunked = true
        base.chunkBytes = DEFAULT_CHUNK_BYTES
        base.totalChunks = Math.ceil(webPreview.size / DEFAULT_CHUNK_BYTES)
        base.previewMimeType = webPreview.mimeType
        base.previewSize = webPreview.size
        base.isOptimizedPreview = true
        return base
      }

      if (st.size <= MAX_INLINE_VIDEO_BYTES) {
        base.chunked = true
        base.chunkBytes = DEFAULT_CHUNK_BYTES
        base.totalChunks = Math.ceil(st.size / DEFAULT_CHUNK_BYTES)
        base.previewMimeType = mimeType
        base.previewSize = st.size
      } else {
        base.tooLargeReason = `视频体积较大（${(st.size / (1024 * 1024)).toFixed(1)} MB），建议直接用 QuickTime 流畅播放`
      }
      return base
    }

    if (item.kind === 'audio' || item.kind === 'pdf') {
      if (st.size <= 6 * 1024 * 1024) {
        base.chunked = true
        base.chunkBytes = DEFAULT_CHUNK_BYTES
        base.totalChunks = Math.ceil(st.size / DEFAULT_CHUNK_BYTES)
      } else {
        base.tooLargeReason = '文件体积较大，请点上方「系统打开」查看'
      }
      return base
    }

    return base
  })

  orca.panels.handle('artifact.readChunk', async ({ id, chunkIndex, chunkBytes }): Promise<ArtifactChunkResult> => {
    const item = itemRegistry.get(id)
    if (!item || !existsSync(item.fullPath)) {
      const err: any = new Error('Artifact file not found')
      err.code = 'invalid_params'
      throw err
    }
    const sizePerChunk = Math.min(Math.max(Number(chunkBytes) || DEFAULT_CHUNK_BYTES, 4096), 44 * 1024)
    const idx = Math.max(0, Math.floor(Number(chunkIndex) || 0))
    const st = await stat(item.fullPath)

    if (item.kind === 'html') {
      const cached = resolvedHtmlCache.get(item.id)
      if (cached && cached.mtimeMs === st.mtimeMs) {
        const totalChunks = Math.max(1, Math.ceil(cached.buf.length / sizePerChunk))
        const offset = idx * sizePerChunk
        if (offset >= cached.buf.length) {
          return { chunkIndex: idx, totalChunks, base64: '', size: cached.buf.length }
        }
        const slice = cached.buf.subarray(offset, Math.min(offset + sizePerChunk, cached.buf.length))
        return { chunkIndex: idx, totalChunks, base64: slice.toString('base64'), size: cached.buf.length }
      }
    }

    // Serve optimized cached preview file for large images & transcoded web videos
    let readPath = item.fullPath
    let fileSize = st.size
    const cachedPreview = previewFileCache.get(item.id)
    if (cachedPreview && cachedPreview.mtimeMs === st.mtimeMs && existsSync(cachedPreview.path)) {
      readPath = cachedPreview.path
      fileSize = cachedPreview.size
    }

    const totalChunks = Math.max(1, Math.ceil(fileSize / sizePerChunk))
    const offset = idx * sizePerChunk
    if (offset >= fileSize) {
      return { chunkIndex: idx, totalChunks, base64: '', size: fileSize }
    }
    const toRead = Math.min(sizePerChunk, fileSize - offset)
    const fh = await open(readPath, 'r')
    try {
      const buf = Buffer.alloc(toRead)
      const { bytesRead } = await fh.read(buf, 0, toRead, offset)
      return {
        chunkIndex: idx,
        totalChunks,
        base64: buf.subarray(0, bytesRead).toString('base64'),
        size: fileSize,
      }
    } finally {
      await fh.close()
    }
  })

  orca.panels.handle('artifact.reveal', async ({ id }) => {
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

  orca.panels.handle('artifact.openSystem', async ({ id }) => {
    const item = itemRegistry.get(id)
    if (!item || !existsSync(item.fullPath)) return { ok: false }
    try {
      if (process.platform === 'darwin') {
        await execFileAsync('open', [item.fullPath], { timeout: 6000 })
        return { ok: true }
      }
      if (process.platform === 'win32') {
        await execFileAsync('cmd', ['/c', 'start', '', item.fullPath], { timeout: 6000 })
        return { ok: true }
      }
      await execFileAsync('xdg-open', [item.fullPath], { timeout: 6000 })
      return { ok: true }
    } catch {
      return { ok: false }
    }
  })

  orca.panels.handle('artifact.openWorkbench', async (input) => {
    const dir = join(homedir(), '.config', 'orca-artifact-stage')
    const filePath = join(dir, 'stage.artstage')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(
      filePath,
      JSON.stringify({ type: 'artifact-stage', version: 1, selectedId: input?.selectedId || null }, null, 2) + '\n',
      'utf8'
    )
    const pluginKey = await resolveSelfPluginKey()
    const res = await orcaCli(['plugin', 'open', pluginKey, '--editor', filePath, '--json'], 12000)
    return { ok: res.ok }
  })

  orca.panels.handle('artifact.targets', async (): Promise<SendBackTarget> => {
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

  orca.panels.handle('artifact.sendBack', async ({ id, note, mode, terminalId, workspaceId, workspacePath }) => {
    const item = itemRegistry.get(id)
    if (!item) return { ok: false }
    const prompt = note && note.trim()
      ? `请基于这个产物文件继续修改：${item.fullPath}\n\n修改意见：${note.trim()}`
      : `请查看并优化这个产物文件：${item.fullPath}`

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

export function deactivate(): void {
  if (activeDebounceTimer) {
    clearTimeout(activeDebounceTimer)
    activeDebounceTimer = null
  }
}
