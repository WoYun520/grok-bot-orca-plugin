#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { createMuseBridge } from '../plugins/muse-browser/src/muse-bridge.mjs'
import { createMcpHandler as createDiskMcpHandler } from '../plugins/disk-cleaner/src/mcp-server.mjs'
import { defaultProxyCaller as callWeixinProxy } from '../plugins/weixin-bot/src/mcp-server.mjs'
import { getMimeType, scanAllArtifacts } from './artifact-scanner.mjs'

const execFileAsync = promisify(execFile)
const CONFIG_DIR = join(homedir(), '.config', 'orca-mira-plugins')
const PID_FILE = join(CONFIG_DIR, 'mirasim-bridge.pid')
const MIRASIM_STATE_FILE = join(homedir(), '.mirasim', 'space-apps', 'state.json')
const MEDIA_CACHE_DIR = join(homedir(), '.config', 'orca-muse-browser', 'media-cache')
const ARTIFACT_TMP_DIR = join(tmpdir(), 'orca-artifact-stage-thumbs')
const CHUNK_RAW_BYTES = 700 * 1024 // 700 KB raw binary (< 1 MB Mirasim files.read cap; returns direct base64)
const MAX_INLINE_VIDEO_BYTES = 12 * 1024 * 1024
const MAX_TRANSCODE_SOURCE_BYTES = 60 * 1024 * 1024

const SAFE_DIRECT_OPEN_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg',
  '.mp4', '.m4v', '.mov', '.webm',
  '.mp3', '.wav', '.m4a',
  '.txt', '.md', '.markdown', '.pdf', '.html', '.htm',
])

function isSafeOpenPath(filePath) {
  return SAFE_DIRECT_OPEN_EXTS.has(extname(String(filePath || '')).toLowerCase())
}

const museBridge = createMuseBridge()
const diskMcp = createDiskMcpHandler({ disableMirasimMirror: true })

async function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null
    return JSON.parse(await readFile(filePath, 'utf8'))
  } catch {
    return null
  }
}

async function writeJsonAtomic(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
  await writeFile(tmpPath, JSON.stringify(data) + '\n', 'utf8')
  await rename(tmpPath, filePath)
}

async function getAppWorkspace(appId) {
  const st = await readJsonSafe(MIRASIM_STATE_FILE)
  const ws = st?.apps?.[appId]?.workspace
  return ws && existsSync(ws) ? ws : null
}

async function patchAppState(appId, patchFn) {
  const ws = await getAppWorkspace(appId)
  if (!ws) return
  const outPath = join(ws, 'app-data', appId, 'state.json')
  const cur = (await readJsonSafe(outPath)) || {}
  const next = {
    ...cur,
    ...patchFn(cur),
    bridgeReady: true,
    bridgePid: process.pid,
    updatedAt: Date.now(),
  }
  await writeJsonAtomic(outPath, next)
}

function hashId(seed) {
  return createHash('sha256').update(String(seed)).digest('hex').slice(0, 16)
}

function safeFileName(name, fallback) {
  const clean = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 96)
  return clean || fallback
}

async function ensurePlayableVideo(srcPath, cacheKey) {
  const ffprobeBin = existsSync('/opt/homebrew/bin/ffprobe') ? '/opt/homebrew/bin/ffprobe' : 'ffprobe'
  const ffmpegBin = existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg'
  const probe = await execFileAsync(
    ffprobeBin,
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt', '-of', 'default=noprint_wrappers=1:nokey=1', srcPath],
    { timeout: 5000 }
  ).catch(() => null)
  const lines = (probe?.stdout || '').trim().split(/\s+/)
  const codec = (lines[0] || '').toLowerCase()
  const pixFmt = (lines[1] || '').toLowerCase()
  if (codec && (codec !== 'h264' || (pixFmt && pixFmt !== 'yuv420p'))) {
    const compatPath = join(MEDIA_CACHE_DIR, `${cacheKey}-h264.mp4`)
    if (!existsSync(compatPath)) {
      await execFileAsync(
        ffmpegBin,
        ['-y', '-i', srcPath, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', compatPath],
        { timeout: 30000 }
      ).catch(() => null)
    }
    if (existsSync(compatPath)) {
      const cst = await stat(compatPath).catch(() => null)
      if (cst && cst.size > 0) return { path: compatPath, size: cst.size, mimeType: 'video/mp4' }
    }
  }
  const st = await stat(srcPath)
  return { path: srcPath, size: st.size, mimeType: 'video/mp4' }
}

async function writePosterForFile(ws, hash, localPath, kind) {
  const mediaDir = join(ws, 'app-data', 'muse-browser', 'media')
  await mkdir(mediaDir, { recursive: true })
  const relPosterPath = `app-data/muse-browser/media/${hash}.poster.jpg`
  const outJpg = join(ws, relPosterPath)
  if (existsSync(outJpg)) return relPosterPath

  const tmpJpg = join(MEDIA_CACHE_DIR, `mira-poster-${hash}.jpg`)
  await mkdir(MEDIA_CACHE_DIR, { recursive: true })
  if (kind === 'video') {
    const ffmpegBin = existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg'
    await execFileAsync(
      ffmpegBin,
      ['-y', '-ss', '0.15', '-i', localPath, '-vframes', '1', '-vf', 'scale=480:-2', '-q:v', '6', tmpJpg],
      { timeout: 10000 }
    ).catch(() => null)
  } else if (process.platform === 'darwin') {
    await execFileAsync(
      'sips',
      ['-Z', '900', '-s', 'format', 'jpeg', '-s', 'formatOptions', '76', localPath, '--out', tmpJpg],
      { timeout: 8000 }
    ).catch(() => null)
  }

  if (existsSync(tmpJpg)) {
    const raw = await readFile(tmpJpg).catch(() => null)
    if (raw && raw.length > 0 && raw.length <= 850 * 1024) {
      await writeFile(outJpg, raw)
      return relPosterPath
    }
  }
  return null
}

async function writeMediaChunks(ws, hash, localPath) {
  const mediaDir = join(ws, 'app-data', 'muse-browser', 'media')
  await mkdir(mediaDir, { recursive: true })
  const buf = await readFile(localPath)
  const totalChunks = Math.max(1, Math.ceil(buf.length / CHUNK_RAW_BYTES))
  for (let i = 0; i < totalChunks; i++) {
    const chunkPath = join(mediaDir, `${hash}.c${i}.bin`)
    const slice = buf.subarray(i * CHUNK_RAW_BYTES, (i + 1) * CHUNK_RAW_BYTES)
    await writeFile(chunkPath, slice)
  }
  return { totalChunks, size: buf.length }
}

async function ensureLocalMedia(req) {
  const sessionId = String(req.sessionId || '')
  const isPrimary = Boolean(req.isPrimary)
  const msgId = String(req.msgId || '')
  const mediaKey = String(req.mediaKey || `${msgId}::0`)
  const kind = req.kind === 'image' ? 'image' : 'video'
  const sandboxPath = req.sandboxPath || req.path || undefined
  const blobUrl = req.blobUrl || undefined
  const mimeType = String(req.mimeType || (kind === 'video' ? 'video/mp4' : 'image/jpeg'))
  const label = String(req.label || (kind === 'video' ? 'Muse 视频' : 'Muse 图片'))

  const cacheKey = hashId(`${sessionId}::${mediaKey}`)
  const ext = kind === 'video' ? '.mp4' : (extname(String(sandboxPath || label || '')).toLowerCase() || '.jpg')
  const destPath = join(MEDIA_CACHE_DIR, `${cacheKey}${ext}`)
  await mkdir(MEDIA_CACHE_DIR, { recursive: true })

  let size = 0
  let resolvedMime = mimeType
  if (existsSync(destPath)) {
    const st = await stat(destPath).catch(() => null)
    if (st && st.size > 0) size = st.size
  }
  if (!size) {
    const ex = await museBridge.extractBlobToFile({
      sessionId,
      isPrimary,
      msgId,
      kind,
      preferredBlobUrl: blobUrl,
      sandboxPath,
      destPath,
    })
    if (!ex.ok) throw new Error(ex.error || '无法从 Muse 拉取该媒体')
    size = ex.size
    if (ex.mimeType) resolvedMime = ex.mimeType
  }

  let playPath = destPath
  if (kind === 'video') {
    const playable = await ensurePlayableVideo(destPath, cacheKey)
    playPath = playable.path
    size = playable.size
    resolvedMime = playable.mimeType
  }

  return { cacheKey, mediaKey, kind, label, mimeType: resolvedMime, size, localPath: playPath, rawPath: destPath }
}

function trimMediaMap(mapObj, maxEntries = 30) {
  const entries = Object.entries(mapObj || {})
  if (entries.length <= maxEntries) return mapObj || {}
  entries.sort((a, b) => Number(b[1]?.readyAt || 0) - Number(a[1]?.readyAt || 0))
  return Object.fromEntries(entries.slice(0, maxEntries))
}

const handledReqIds = new Map() // appId -> last handled reqId
const seenMtimes = new Map() // appId -> last request.json mtimeMs
const processing = new Set()

async function prewarmSessionPosters(ws, sessionId, isPrimary, messages) {
  try {
    const mediaList = []
    for (const m of messages || []) {
      if (!Array.isArray(m.media)) continue
      for (const item of m.media) {
        if (item?.mediaKey) mediaList.push({ msgId: m.id, item })
      }
    }
    const recent = mediaList.slice(-4).reverse()
    const updates = {}
    for (const { msgId, item } of recent) {
      const cacheKey = hashId(`${sessionId}::${item.mediaKey}`)
      const relPosterPath = `app-data/muse-browser/media/${cacheKey}.poster.jpg`
      if (existsSync(join(ws, relPosterPath))) {
        updates[item.mediaKey] = { hash: cacheKey, posterPath: relPosterPath, kind: item.kind || 'video' }
        continue
      }
      // Fast poster only (already cached locally or fast posterBlobUrl in DOM)
      const cachedMp4 = join(MEDIA_CACHE_DIR, `${cacheKey}.mp4`)
      const cachedImg = join(MEDIA_CACHE_DIR, `${cacheKey}.jpg`)
      if (existsSync(cachedMp4)) {
        const p = await writePosterForFile(ws, cacheKey, cachedMp4, 'video')
        if (p) updates[item.mediaKey] = { hash: cacheKey, posterPath: p, kind: 'video' }
        continue
      }
      if (existsSync(cachedImg)) {
        const p = await writePosterForFile(ws, cacheKey, cachedImg, 'image')
        if (p) updates[item.mediaKey] = { hash: cacheKey, posterPath: p, kind: 'image' }
        continue
      }
      const preferred = item.kind === 'video' ? item.posterBlobUrl : item.blobUrl
      if (preferred) {
        const rawImg = join(MEDIA_CACHE_DIR, `poster-raw-${cacheKey}.img`)
        await mkdir(MEDIA_CACHE_DIR, { recursive: true })
        const ex = await museBridge.extractBlobToFile({
          sessionId,
          isPrimary,
          msgId,
          kind: 'image',
          preferredBlobUrl: preferred,
          destPath: rawImg,
          fastOnly: true,
        }).catch(() => ({ ok: false }))
        if (ex.ok && existsSync(rawImg)) {
          const p = await writePosterForFile(ws, cacheKey, rawImg, 'image')
          if (p) updates[item.mediaKey] = { hash: cacheKey, posterPath: p, kind: item.kind || 'video' }
        }
      }
    }
    if (Object.keys(updates).length) {
      await patchAppState('muse-browser', (cur) => {
        const nextReady = { ...(cur.mediaReady || {}) }
        for (const [k, v] of Object.entries(updates)) {
          nextReady[k] = { ...(nextReady[k] || {}), ...v, readyAt: nextReady[k]?.readyAt || Date.now() }
        }
        return { mediaReady: trimMediaMap(nextReady, 40) }
      })
    }
  } catch {}
}

async function handleMuseRequest(req) {
  const reqId = String(req.reqId || Date.now())
  const action = String(req.action || '')
  const ws = await getAppWorkspace('muse-browser')

  try {
    if (action === 'sync_chats') {
      const res = await museBridge.listSessions({ forceLive: Boolean(req.forceLive) })
      if (!res.connected) {
        await patchAppState('muse-browser', () => ({
          connected: false,
          activeEngine: 'none',
          lastReqId: reqId,
          lastError: res.error || 'Muse 未连接（请保持日常 Chrome 打开或登录后台静默版）',
        }))
        return
      }
      await patchAppState('muse-browser', () => ({
        connected: true,
        activeEngine: res.activeEngine || 'chrome',
        sessions: res.sessions.slice(0, 50),
        lastReqId: reqId,
        lastError: null,
        lastNotice: null,
      }))
      return
    }

    if (action === 'read_chat') {
      const sessionId = String(req.sessionId || '')
      const isPrimary = Boolean(req.isPrimary)
      if (!sessionId) throw new Error('缺少 sessionId')
      const res = await museBridge.readHistory({ sessionId, isPrimary, forceLive: Boolean(req.forceLive) })
      const msgs = res.messages.slice(-30)
      await patchAppState('muse-browser', (cur) => ({
        connected: true,
        activeSessionId: res.sessionId,
        messagesBySession: { ...(cur.messagesBySession || {}), [res.sessionId]: msgs },
        lastReqId: reqId,
        lastError: null,
        lastNotice: null,
      }))
      if (ws) void prewarmSessionPosters(ws, res.sessionId, isPrimary, msgs)
      return
    }

    if (action === 'prepare_media') {
      if (!ws) throw new Error('未找到 Mirasim 空间目录')
      const info = await ensureLocalMedia(req)
      const posterPath = await writePosterForFile(ws, info.cacheKey, info.localPath, info.kind)
      const { totalChunks, size } = await writeMediaChunks(ws, info.cacheKey, info.localPath)
      await patchAppState('muse-browser', (cur) => ({
        mediaReady: trimMediaMap({
          ...(cur.mediaReady || {}),
          [info.mediaKey]: {
            hash: info.cacheKey,
            kind: info.kind,
            mimeType: info.mimeType,
            size,
            totalChunks,
            posterPath,
            localPath: info.localPath,
            label: info.label,
            readyAt: Date.now(),
          },
        }),
        lastReqId: reqId,
        lastError: null,
        lastNotice: null,
      }))
      return
    }

    if (action === 'open_media') {
      const info = await ensureLocalMedia(req)
      if (process.platform === 'darwin') {
        const openArgs = isSafeOpenPath(info.localPath) ? [info.localPath] : ['-R', info.localPath]
        await execFileAsync('open', openArgs, { timeout: 10000 })
      }
      await patchAppState('muse-browser', () => ({
        lastReqId: reqId,
        lastError: null,
        lastNotice: `已在系统播放器打开：${info.label}`,
      }))
      return
    }

    if (action === 'save_media') {
      const info = await ensureLocalMedia(req)
      const isVideo = info.kind === 'video'
      const outDir = join(homedir(), 'Downloads', isVideo ? '视频' : 'Muse')
      await mkdir(outDir, { recursive: true })
      const ext = isVideo ? '.mp4' : (extname(info.rawPath) || '.jpg')
      let fname = safeFileName(info.label, `muse-${info.cacheKey}`)
      if (!fname.toLowerCase().endsWith(ext)) fname += ext
      const dest = join(outDir, fname)
      await copyFile(info.rawPath, dest)
      await patchAppState('muse-browser', () => ({
        lastReqId: reqId,
        lastError: null,
        lastNotice: `已保存到 ${isVideo ? 'Downloads/视频/' : 'Downloads/Muse/'}${fname}`,
      }))
      return
    }

    if (action === 'ask') {
      const text = String(req.text || '').trim()
      if (!text) throw new Error('消息不能为空')
      const sessionId = req.sessionId ? String(req.sessionId) : null
      const isPrimary = Boolean(req.isPrimary) || (!sessionId && !req.newChat)
      const newChat = Boolean(req.newChat)
      const res = await museBridge.sendMessage({ sessionId, isPrimary, newChat, text })
      if (!res.ok) throw new Error(res.error || '发送给 Muse 失败')
      const sid = res.sessionId || sessionId || 'primary'
      await patchAppState('muse-browser', (cur) => {
        const nextMsgs = Array.isArray(res.messages) && res.messages.length
          ? res.messages.slice(-30)
          : [
              ...((cur.messagesBySession && cur.messagesBySession[sid]) || []),
              { id: 'u-' + Date.now(), role: 'user', content: text, createdAt: new Date().toISOString() },
              { id: 'a-' + Date.now(), role: 'assistant', content: res.reply || '', createdAt: new Date().toISOString() },
            ]
        return {
          connected: true,
          activeSessionId: sid,
          lastReply: res.reply || '',
          messagesBySession: { ...(cur.messagesBySession || {}), [sid]: nextMsgs },
          lastReqId: reqId,
          lastError: null,
          lastNotice: null,
        }
      })
      return
    }

    if (action === 'read_file') {
      const sandboxPath = String(req.sandboxPath || '').trim()
      if (!sandboxPath) throw new Error('sandboxPath 不能为空')
      const fname = safeFileName(basename(sandboxPath.replace(/^sandbox:\/\//i, '')), 'muse-file')
      const ext = extname(fname).toLowerCase()
      const isVideo = ['.mp4', '.m4v', '.mov', '.webm'].includes(ext)
      const isImage = ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)
      const outDir = join(homedir(), 'Downloads', isVideo ? '视频' : 'Muse')
      await mkdir(outDir, { recursive: true })
      const destPath = join(outDir, fname)
      const res = await museBridge.readSandboxFile({ sandboxPath, destPath, baseDir: outDir })
      if (!res.ok) throw new Error(res.error || '拉取 Muse 文件失败')

      const hash = hashId(`sb::${sandboxPath}`)
      let textPreview = null
      let previewPath = null
      let totalChunks = 0
      let mimeType = 'application/octet-stream'

      if (['.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.csv'].includes(ext) && res.size <= 128 * 1024) {
        textPreview = await readFile(destPath, 'utf8').catch(() => null)
        mimeType = 'text/plain; charset=utf-8'
      } else if (isImage && ws) {
        previewPath = await writePosterForFile(ws, `sb-${hash}`, destPath, 'image')
        mimeType = 'image/jpeg'
      } else if (isVideo && ws) {
        const playable = await ensurePlayableVideo(destPath, `sb-${hash}`)
        previewPath = await writePosterForFile(ws, `sb-${hash}`, playable.path, 'video')
        const ch = await writeMediaChunks(ws, `sb-${hash}`, playable.path)
        totalChunks = ch.totalChunks
        mimeType = playable.mimeType
      }

      if (req.openAfter && process.platform === 'darwin') {
        const openArgs = isSafeOpenPath(destPath) ? [destPath] : ['-R', destPath]
        await execFileAsync('open', openArgs, { timeout: 10000 }).catch(() => null)
      }

      await patchAppState('muse-browser', () => ({
        lastFile: {
          name: fname,
          sandboxPath,
          savedPath: destPath,
          size: res.size,
          kind: isVideo ? 'video' : isImage ? 'image' : textPreview !== null ? 'text' : 'binary',
          mimeType,
          hash: `sb-${hash}`,
          totalChunks,
          previewPath,
          text: textPreview,
          syncedAt: Date.now(),
        },
        lastReqId: reqId,
        lastError: null,
        lastNotice: `已同步 ${fname} 到本地`,
      }))
      return
    }

    await patchAppState('muse-browser', () => ({ lastReqId: reqId, lastError: `未知操作: ${action}` }))
  } catch (err) {
    await patchAppState('muse-browser', () => ({
      lastReqId: reqId,
      lastError: String(err?.message || err || '执行失败'),
    }))
  }
}

async function handleDiskRequest(req) {
  const reqId = String(req.reqId || Date.now())
  const action = String(req.action || '')

  try {
    if (action === 'scan') {
      const res = await diskMcp('disk_scan', { includeLargeFiles: true })
      const data = JSON.parse(res.content[0].text)
      await patchAppState('disk-cleaner', () => ({
        overview: data.overview,
        totals: data.totals,
        items: data.items,
        lastReqId: reqId,
        lastError: null,
      }))
      return
    }

    if (action === 'clean_safe' || action === 'clean_ids') {
      const scanRes = await diskMcp('disk_scan', { includeLargeFiles: true })
      const scanData = JSON.parse(scanRes.content[0].text)
      const ids = action === 'clean_safe'
        ? scanData.items.filter((i) => i.tier === 'safe').map((i) => i.id)
        : (Array.isArray(req.ids) ? req.ids.map(String) : [])

      if (!ids.length) {
        await patchAppState('disk-cleaner', () => ({
          overview: scanData.overview,
          totals: scanData.totals,
          items: scanData.items,
          lastClean: { cleanedCount: 0, freedBytes: 0, freedHuman: '0 B', at: Date.now() },
          lastReqId: reqId,
          lastError: null,
        }))
        return
      }

      const cleanRes = await diskMcp('disk_clean', { ids, permanentSafeOnly: Boolean(req.permanentSafeOnly) })
      const cleanData = JSON.parse(cleanRes.content[0].text)
      const afterScan = await diskMcp('disk_scan', { includeLargeFiles: true })
      const afterData = JSON.parse(afterScan.content[0].text)
      await patchAppState('disk-cleaner', () => ({
        overview: afterData.overview,
        totals: afterData.totals,
        items: afterData.items,
        lastClean: {
          cleanedCount: cleanData.cleanedCount,
          freedBytes: cleanData.freedBytes,
          freedHuman: cleanData.freedHuman,
          at: Date.now(),
        },
        lastReqId: reqId,
        lastError: cleanData.errors?.length ? `有 ${cleanData.errors.length} 项未能清理` : null,
      }))
      return
    }

    if (action === 'reveal') {
      const id = String(req.id || '')
      await diskMcp('disk_reveal', { id })
      await patchAppState('disk-cleaner', () => ({ lastReqId: reqId, lastError: null }))
      return
    }

    if (action === 'empty_trash') {
      if (process.platform === 'darwin') {
        await execFileAsync('osascript', ['-e', 'tell application "Finder" to empty trash'], { timeout: 60000 })
      }
      const ovRes = await diskMcp('disk_overview', {})
      const ov = JSON.parse(ovRes.content[0].text)
      await patchAppState('disk-cleaner', () => ({ overview: ov, lastReqId: reqId, lastError: null }))
      return
    }

    await patchAppState('disk-cleaner', () => ({ lastReqId: reqId, lastError: `未知操作: ${action}` }))
  } catch (err) {
    await patchAppState('disk-cleaner', () => ({
      lastReqId: reqId,
      lastError: String(err?.message || err || '执行失败'),
    }))
  }
}

const artifactRegistry = new Map() // id -> item

async function probeArtifactVideo(fullPath) {
  const ffprobeBin = existsSync('/opt/homebrew/bin/ffprobe') ? '/opt/homebrew/bin/ffprobe' : 'ffprobe'
  try {
    const { stdout } = await execFileAsync(
      ffprobeBin,
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name:format=duration', '-of', 'json', fullPath],
      { timeout: 4500 }
    )
    const parsed = JSON.parse(stdout || '{}')
    const d = Number(parsed?.format?.duration)
    const c = parsed?.streams?.[0]?.codec_name
    return {
      durationSec: Number.isFinite(d) && d > 0 ? Math.round(d * 10) / 10 : null,
      codec: typeof c === 'string' && c.trim() ? c.trim().toLowerCase() : null,
    }
  } catch {
    return { durationSec: null, codec: null }
  }
}

async function generateArtifactThumb(ws, item) {
  const thumbDir = join(ws, 'app-data', 'artifact-stage', 'thumbs')
  await mkdir(thumbDir, { recursive: true })
  await mkdir(ARTIFACT_TMP_DIR, { recursive: true })
  const isSvg = item.ext === '.svg' && item.size <= 32 * 1024
  const relThumbPath = `app-data/artifact-stage/thumbs/${item.id}${isSvg ? '.svg' : '.jpg'}`
  const outFile = join(ws, relThumbPath)
  let durationSec = item.durationSec ?? null

  if (existsSync(outFile)) {
    if (item.kind === 'video' && durationSec === null) {
      const p = await probeArtifactVideo(item.fullPath)
      durationSec = p.durationSec
    }
    return { thumbPath: relThumbPath, durationSec }
  }

  try {
    if (isSvg) {
      await copyFile(item.fullPath, outFile)
      return { thumbPath: relThumbPath, durationSec: null }
    }
    const tmpJpg = join(ARTIFACT_TMP_DIR, `mira-${item.id}-${Math.floor(item.mtimeMs)}.jpg`)
    if (item.kind === 'image') {
      if (process.platform === 'darwin') {
        await execFileAsync('sips', ['-Z', '280', '-s', 'format', 'jpeg', '-s', 'formatOptions', '66', item.fullPath, '--out', tmpJpg], { timeout: 6000 }).catch(() => null)
      }
    } else if (item.kind === 'video') {
      const ffmpegBin = existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg'
      const [probe] = await Promise.all([
        probeArtifactVideo(item.fullPath),
        execFileAsync(ffmpegBin, ['-y', '-ss', '0.4', '-i', item.fullPath, '-vframes', '1', '-vf', 'scale=300:-2', '-q:v', '7', tmpJpg], { timeout: 7000 }).catch(() => null),
      ])
      durationSec = probe.durationSec
    }

    if (existsSync(tmpJpg)) {
      const raw = await readFile(tmpJpg).catch(() => null)
      if (raw && raw.length > 0 && raw.length <= 120 * 1024) {
        await writeFile(outFile, raw)
        return { thumbPath: relThumbPath, durationSec }
      }
    }
  } catch {}
  return { thumbPath: null, durationSec }
}

async function inlineLocalHtmlImages(htmlText, htmlFilePath) {
  const baseDir = dirname(htmlFilePath)
  const re = /(<img\b[^>]*?\bsrc=["'])([^"']+)(["'])/gi
  const matches = Array.from(htmlText.matchAll(re))
  if (!matches.length) return htmlText
  let out = htmlText
  for (const m of matches.slice(0, 24)) {
    const src = m[2]
    if (!src || /^(data:|https?:|blob:|\/\/)/i.test(src)) continue
    const cleanSrc = src.split(/[?#]/)[0]
    const target = resolve(baseDir, cleanSrc)
    if (!existsSync(target)) continue
    try {
      const st = await stat(target)
      if (!st.isFile() || st.size === 0 || st.size > 380 * 1024) continue
      const b64 = (await readFile(target)).toString('base64')
      const dataUrl = `data:${getMimeType(target)};base64,${b64}`
      out = out.replace(m[0], `${m[1]}${dataUrl}${m[3]}`)
    } catch {}
  }
  return out
}

async function prepareArtifactPreview(ws, item) {
  const mediaDir = join(ws, 'app-data', 'artifact-stage', 'media')
  await mkdir(mediaDir, { recursive: true })
  await mkdir(ARTIFACT_TMP_DIR, { recursive: true })

  if (item.kind === 'image') {
    const isSvg = item.ext === '.svg' && item.size <= 850 * 1024
    const relPath = `app-data/artifact-stage/media/${item.id}${isSvg ? '.svg' : '.jpg'}`
    const outFile = join(ws, relPath)
    if (isSvg) {
      await copyFile(item.fullPath, outFile)
      return { id: item.id, kind: 'image', mimeType: 'image/svg+xml', filePath: relPath, size: item.size, optimized: false }
    }
    if (item.size <= 850 * 1024) {
      await copyFile(item.fullPath, outFile)
      return { id: item.id, kind: 'image', mimeType: getMimeType(item.fullPath), filePath: relPath, size: item.size, optimized: false }
    }
    if (process.platform === 'darwin') {
      const tmpJpg = join(ARTIFACT_TMP_DIR, `mira-hd-${item.id}-${Math.floor(item.mtimeMs)}.jpg`)
      await execFileAsync('sips', ['-Z', '1800', '-s', 'format', 'jpeg', '-s', 'formatOptions', '80', item.fullPath, '--out', tmpJpg], { timeout: 9000 }).catch(() => null)
      let raw = existsSync(tmpJpg) ? await readFile(tmpJpg).catch(() => null) : null
      if (raw && raw.length > 880 * 1024) {
        await execFileAsync('sips', ['-Z', '1280', '-s', 'format', 'jpeg', '-s', 'formatOptions', '72', item.fullPath, '--out', tmpJpg], { timeout: 9000 }).catch(() => null)
        raw = existsSync(tmpJpg) ? await readFile(tmpJpg).catch(() => null) : null
      }
      if (raw && raw.length > 0 && raw.length <= 920 * 1024) {
        await writeFile(outFile, raw)
        return { id: item.id, kind: 'image', mimeType: 'image/jpeg', filePath: relPath, size: raw.length, optimized: true }
      }
    }
    return { id: item.id, kind: 'image', tooLarge: true, size: item.size }
  }

  if (item.kind === 'video') {
    const probe = await probeArtifactVideo(item.fullPath)
    let playPath = item.fullPath
    let playMime = getMimeType(item.fullPath)
    let optimized = false
    const nativeCodec = probe.codec === 'h264' || probe.codec === 'vp8' || probe.codec === 'vp9' || probe.codec === 'av1'
    const needsTranscode = (!nativeCodec && probe.codec !== null) || item.ext === '.mov' || item.size > 4 * 1024 * 1024

    if (needsTranscode && item.size <= MAX_TRANSCODE_SOURCE_BYTES) {
      const outMp4 = join(ARTIFACT_TMP_DIR, `mira-web720-${item.id}-${Math.floor(item.mtimeMs)}.mp4`)
      if (!existsSync(outMp4)) {
        const ffmpegBin = existsSync('/opt/homebrew/bin/ffmpeg') ? '/opt/homebrew/bin/ffmpeg' : 'ffmpeg'
        await execFileAsync(
          ffmpegBin,
          ['-y', '-i', item.fullPath, '-vf', "scale='min(960,iw)':-2", '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '25', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', outMp4],
          { timeout: 28000 }
        ).catch(() => null)
      }
      if (existsSync(outMp4)) {
        const cst = await stat(outMp4).catch(() => null)
        if (cst && cst.size > 0 && cst.size <= MAX_INLINE_VIDEO_BYTES) {
          playPath = outMp4
          playMime = 'video/mp4'
          optimized = true
        }
      }
    }

    const pst = await stat(playPath)
    if (pst.size > MAX_INLINE_VIDEO_BYTES) {
      return { id: item.id, kind: 'video', tooLarge: true, size: item.size, durationSec: probe.durationSec }
    }

    const buf = await readFile(playPath)
    const totalChunks = Math.max(1, Math.ceil(buf.length / CHUNK_RAW_BYTES))
    for (let i = 0; i < totalChunks; i++) {
      const slice = buf.subarray(i * CHUNK_RAW_BYTES, (i + 1) * CHUNK_RAW_BYTES)
      await writeFile(join(mediaDir, `${item.id}.c${i}.bin`), slice)
    }
    return {
      id: item.id,
      kind: 'video',
      mimeType: playMime,
      totalChunks,
      size: buf.length,
      durationSec: probe.durationSec,
      optimized,
    }
  }

  if (item.kind === 'html') {
    const rawHtml = await readFile(item.fullPath, 'utf8')
    const inlined = await inlineLocalHtmlImages(rawHtml, item.fullPath)
    const relPath = `app-data/artifact-stage/media/${item.id}.html.txt`
    await writeFile(join(ws, relPath), inlined.slice(0, 880 * 1024), 'utf8')
    return { id: item.id, kind: 'html', filePath: relPath, size: inlined.length }
  }

  if (item.kind === 'markdown') {
    const text = await readFile(item.fullPath, 'utf8')
    const relPath = `app-data/artifact-stage/media/${item.id}.md.txt`
    await writeFile(join(ws, relPath), text.slice(0, 500 * 1024), 'utf8')
    return { id: item.id, kind: 'markdown', filePath: relPath, size: text.length }
  }

  return { id: item.id, kind: item.kind, externalOnly: true, size: item.size }
}

async function prewarmArtifactThumbs(ws, items) {
  try {
    const targets = (items || []).filter((i) => i.kind === 'video' || i.kind === 'image').slice(0, 18)
    const thumbUpdates = {}
    const durUpdates = {}
    for (const item of targets) {
      const r = await generateArtifactThumb(ws, item)
      if (r.thumbPath) thumbUpdates[item.id] = r.thumbPath
      if (r.durationSec !== null) durUpdates[item.id] = r.durationSec
    }
    if (Object.keys(thumbUpdates).length || Object.keys(durUpdates).length) {
      await patchAppState('artifact-stage', (cur) => ({
        thumbsReady: { ...(cur.thumbsReady || {}), ...thumbUpdates },
        items: Array.isArray(cur.items)
          ? cur.items.map((it) => (durUpdates[it.id] !== undefined ? { ...it, durationSec: durUpdates[it.id] } : it))
          : cur.items,
      }))
    }
  } catch {}
}

async function handleArtifactRequest(req) {
  const reqId = String(req.reqId || Date.now())
  const action = String(req.action || '')
  const ws = await getAppWorkspace('artifact-stage')

  try {
    if (action === 'scan') {
      const items = await scanAllArtifacts({ workspacePath: ws, limit: 120 })
      artifactRegistry.clear()
      const counts = { all: items.length, video: 0, image: 0, html: 0, markdown: 0, other: 0 }
      for (const it of items) {
        artifactRegistry.set(it.id, it)
        if (counts[it.kind] !== undefined) counts[it.kind] += 1
        else counts.other += 1
      }
      // Attach any already-generated thumb paths immediately
      const existingThumbs = {}
      if (ws) {
        for (const it of items) {
          const relJpg = `app-data/artifact-stage/thumbs/${it.id}.jpg`
          const relSvg = `app-data/artifact-stage/thumbs/${it.id}.svg`
          if (existsSync(join(ws, relJpg))) existingThumbs[it.id] = relJpg
          else if (existsSync(join(ws, relSvg))) existingThumbs[it.id] = relSvg
        }
      }
      await patchAppState('artifact-stage', (cur) => ({
        items,
        counts,
        thumbsReady: { ...(cur.thumbsReady || {}), ...existingThumbs },
        lastReqId: reqId,
        lastError: null,
        lastNotice: null,
      }))
      if (ws) void prewarmArtifactThumbs(ws, items)
      return
    }

    if (action === 'thumbs') {
      if (!ws) throw new Error('未找到 Mirasim 空间目录')
      const ids = Array.isArray(req.ids) ? req.ids.slice(0, 12).map(String) : []
      const thumbUpdates = {}
      const durUpdates = {}
      for (const id of ids) {
        const it = artifactRegistry.get(id)
        if (!it) continue
        const r = await generateArtifactThumb(ws, it)
        if (r.thumbPath) thumbUpdates[id] = r.thumbPath
        if (r.durationSec !== null) durUpdates[id] = r.durationSec
      }
      await patchAppState('artifact-stage', (cur) => ({
        thumbsReady: { ...(cur.thumbsReady || {}), ...thumbUpdates },
        items: Array.isArray(cur.items)
          ? cur.items.map((it) => (durUpdates[it.id] !== undefined ? { ...it, durationSec: durUpdates[it.id] } : it))
          : cur.items,
        lastReqId: reqId,
        lastError: null,
      }))
      return
    }

    if (action === 'preview') {
      if (!ws) throw new Error('未找到 Mirasim 空间目录')
      const id = String(req.id || '')
      let item = artifactRegistry.get(id)
      if (!item && req.fullPath && existsSync(String(req.fullPath))) {
        const st = await stat(String(req.fullPath))
        item = {
          id,
          name: basename(String(req.fullPath)),
          ext: extname(String(req.fullPath)).toLowerCase(),
          kind: String(req.kind || 'image'),
          fullPath: String(req.fullPath),
          size: st.size,
          mtimeMs: st.mtimeMs,
        }
      }
      if (!item) throw new Error('未找到该产物，请刷新列表重试')
      const preview = await prepareArtifactPreview(ws, item)
      await patchAppState('artifact-stage', (cur) => ({
        previewsReady: trimMediaMap({ ...(cur.previewsReady || {}), [item.id]: { ...preview, readyAt: Date.now() } }, 24),
        lastReqId: reqId,
        lastError: null,
        lastNotice: null,
      }))
      return
    }

    if (action === 'open_system' || action === 'reveal_finder') {
      const id = String(req.id || '')
      const fullPath = artifactRegistry.get(id)?.fullPath || String(req.fullPath || '')
      if (!fullPath || !existsSync(fullPath)) throw new Error('文件不存在或已移动')
      if (process.platform === 'darwin') {
        const args = action === 'reveal_finder' || !isSafeOpenPath(fullPath) ? ['-R', fullPath] : [fullPath]
        await execFileAsync('open', args, { timeout: 10000 })
      }
      await patchAppState('artifact-stage', () => ({
        lastReqId: reqId,
        lastError: null,
        lastNotice: action === 'reveal_finder' ? `已在 Finder 定位：${basename(fullPath)}` : `已用系统应用打开：${basename(fullPath)}`,
      }))
      return
    }

    await patchAppState('artifact-stage', () => ({ lastReqId: reqId, lastError: `未知操作: ${action}` }))
  } catch (err) {
    await patchAppState('artifact-stage', () => ({
      lastReqId: reqId,
      lastError: String(err?.message || err || '执行失败'),
    }))
  }
}

async function handleWeixinRequest(req) {
  const reqId = String(req.reqId || Date.now())
  const action = String(req.action || '')
  try {
    if (action === 'sync') {
      const res = await callWeixinProxy('listMessages', { limit: 60 })
      await patchAppState('weixin-bot', () => ({
        connected: Boolean(res?.connected),
        activePeerId: res?.peerId || null,
        peers: Array.isArray(res?.peers) ? res.peers : [],
        messages: Array.isArray(res?.messages) ? res.messages : [],
        lastReqId: reqId,
        lastError: null,
      }))
      return
    }
    if (action === 'send_text') {
      const text = String(req.text || '').trim()
      if (!text) throw new Error('消息不能为空')
      await callWeixinProxy('sendText', { text, peerId: req.peerId || undefined })
      const res = await callWeixinProxy('listMessages', { limit: 60 })
      await patchAppState('weixin-bot', () => ({
        connected: Boolean(res?.connected),
        activePeerId: res?.peerId || null,
        peers: Array.isArray(res?.peers) ? res.peers : [],
        messages: Array.isArray(res?.messages) ? res.messages : [],
        lastReqId: reqId,
        lastError: null,
      }))
      return
    }
    await patchAppState('weixin-bot', () => ({ lastReqId: reqId, lastError: `未知操作: ${action}` }))
  } catch (err) {
    await patchAppState('weixin-bot', () => ({
      connected: false,
      lastReqId: reqId,
      lastError: String(err?.message || err || '微信 Bot 未连接'),
    }))
  }
}

async function seedHandledReq(appId) {
  const ws = await getAppWorkspace(appId)
  if (!ws) return
  const st = await readJsonSafe(join(ws, 'app-data', appId, 'state.json'))
  if (st?.lastReqId) {
    handledReqIds.set(appId, String(st.lastReqId))
  }
}

async function pollApp(appId, handler) {
  if (processing.has(appId)) return
  const ws = await getAppWorkspace(appId)
  if (!ws) return
  const reqPath = join(ws, 'app-data', appId, 'request.json')
  let st
  try {
    st = await stat(reqPath)
  } catch {
    return
  }
  if (seenMtimes.get(appId) === st.mtimeMs) return
  seenMtimes.set(appId, st.mtimeMs)

  const req = await readJsonSafe(reqPath)
  const reqId = req?.reqId ? String(req.reqId) : ''
  if (!reqId || handledReqIds.get(appId) === reqId) return

  handledReqIds.set(appId, reqId)
  processing.add(appId)
  try {
    await handler(req)
  } finally {
    processing.delete(appId)
  }
}

async function main() {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 })
  const oldPid = Number((await readFile(PID_FILE, 'utf8').catch(() => '')).trim())
  if (oldPid && oldPid !== process.pid) {
    try { process.kill(oldPid, 'SIGTERM') } catch {}
  }
  await writeFile(PID_FILE, String(process.pid) + '\n', 'utf8')

  await seedHandledReq('muse-browser')
  await seedHandledReq('disk-cleaner')
  await seedHandledReq('artifact-stage')
  await seedHandledReq('weixin-bot')

  await patchAppState('muse-browser', () => ({ lastError: null }))
  await patchAppState('disk-cleaner', () => ({ lastError: null }))
  await patchAppState('artifact-stage', () => ({ lastError: null }))
  await patchAppState('weixin-bot', () => ({ lastError: null }))

  // Warm initial artifact-stage scan on startup so videos/images appear immediately
  void handleArtifactRequest({ reqId: `boot-${Date.now()}`, action: 'scan' })

  setInterval(() => {
    void pollApp('muse-browser', handleMuseRequest)
    void pollApp('disk-cleaner', handleDiskRequest)
    void pollApp('artifact-stage', handleArtifactRequest)
    void pollApp('weixin-bot', handleWeixinRequest)
  }, 250)
}

void main()
