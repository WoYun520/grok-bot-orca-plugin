#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, join, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createMuseBridge } from '../plugins/muse-browser/src/muse-bridge.mjs'
import { createMcpHandler as createDiskMcpHandler } from '../plugins/disk-cleaner/src/mcp-server.mjs'

const execFileAsync = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
const CONFIG_DIR = join(homedir(), '.config', 'orca-mira-plugins')
const PID_FILE = join(CONFIG_DIR, 'mirasim-bridge.pid')
const MIRASIM_STATE_FILE = join(homedir(), '.mirasim', 'space-apps', 'state.json')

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
  await writeFile(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8')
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

const handledReqIds = new Map() // appId -> last handled reqId
const seenMtimes = new Map() // appId -> last request.json mtimeMs
const processing = new Set()

async function handleMuseRequest(req) {
  const reqId = String(req.reqId || Date.now())
  const action = String(req.action || '')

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
      }))
      return
    }

    if (action === 'read_chat') {
      const sessionId = String(req.sessionId || '')
      const isPrimary = Boolean(req.isPrimary)
      if (!sessionId) throw new Error('缺少 sessionId')
      const res = await museBridge.readHistory({ sessionId, isPrimary, forceLive: Boolean(req.forceLive) })
      await patchAppState('muse-browser', (cur) => ({
        connected: true,
        activeSessionId: res.sessionId,
        messagesBySession: { ...(cur.messagesBySession || {}), [res.sessionId]: res.messages.slice(-30) },
        lastReqId: reqId,
        lastError: null,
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
        }
      })
      return
    }

    if (action === 'read_file') {
      const sandboxPath = String(req.sandboxPath || '').trim()
      if (!sandboxPath) throw new Error('sandboxPath 不能为空')
      const fname = basename(sandboxPath.replace(/^sandbox:\/\//i, '')) || 'muse-file'
      const destPath = join(homedir(), 'Downloads', 'Muse', fname)
      const res = await museBridge.readSandboxFile({ sandboxPath, destPath })
      if (!res.ok) throw new Error(res.error || '拉取 Muse 文件失败')
      const ext = extname(fname).toLowerCase()
      let textPreview = null
      if (['.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.csv'].includes(ext) && res.size <= 64 * 1024) {
        textPreview = await readFile(destPath, 'utf8').catch(() => null)
      }
      await patchAppState('muse-browser', () => ({
        lastFile: { name: fname, sandboxPath, savedPath: destPath, size: res.size, text: textPreview, syncedAt: Date.now() },
        lastReqId: reqId,
        lastError: null,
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
      // Ensure registry is fresh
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
  // Cleanly stop any older bridge instance
  const oldPid = Number((await readFile(PID_FILE, 'utf8').catch(() => '')).trim())
  if (oldPid && oldPid !== process.pid) {
    try { process.kill(oldPid, 'SIGTERM') } catch {}
  }
  await writeFile(PID_FILE, String(process.pid) + '\n', 'utf8')

  await seedHandledReq('muse-browser')
  await seedHandledReq('disk-cleaner')

  // Mark bridge ready on startup (preserving existing cached data)
  await patchAppState('muse-browser', () => ({ lastError: null }))
  await patchAppState('disk-cleaner', () => ({ lastError: null }))

  // Fast 250ms request watcher (lightweight stat check, 0% CPU when idle)
  setInterval(() => {
    void pollApp('muse-browser', handleMuseRequest)
    void pollApp('disk-cleaner', handleDiskRequest)
  }, 250)
}

void main()
