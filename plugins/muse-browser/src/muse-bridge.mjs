import { mkdir, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { createChromeOpenCliBrowser } from './chrome-opencli-browser.mjs'
import { createHeadlessBrowser } from './headless-browser.mjs'

const MUSE_ORIGIN = 'https://muse.ai'

export function cleanMuseText(raw) {
  if (!raw) return ''
  return String(raw)
    .replace(/\[\[hatch_widget:[^\]]+\]\]/g, '\n[Muse 交互卡片]\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function extractMessageMedia(m, msgId, domMediaEntry) {
  const items = []
  const seenKeys = new Set()
  const domVideos = Array.isArray(domMediaEntry?.videos) ? domMediaEntry.videos : []
  const domImgs = Array.isArray(domMediaEntry?.imgs) ? domMediaEntry.imgs : []
  let vidIdx = 0
  let imgIdx = 0

  function pushItem(item) {
    const dedup = `${item.kind}::${item.path || item.label}`
    if (seenKeys.has(dedup)) return
    seenKeys.add(dedup)
    const entry = {
      mediaKey: `${msgId}::${items.length}`,
      kind: item.kind,
      label: String(item.label || (item.kind === 'video' ? '视频' : '图片')),
      mimeType: String(item.mimeType || (item.kind === 'video' ? 'video/mp4' : 'image/png')),
      msgId,
    }
    if (typeof item.size === 'number' && Number.isFinite(item.size) && item.size > 0) entry.size = item.size
    if (item.path) entry.path = String(item.path)
    if (item.kind === 'video') {
      const b = domVideos[vidIdx] || domVideos[0]
      const p = domImgs[vidIdx] || domImgs[0]
      vidIdx += 1
      if (b) entry.blobUrl = b
      if (p) entry.posterBlobUrl = p
    } else if (item.kind === 'image') {
      const b = domImgs[imgIdx] || domImgs[0]
      imgIdx += 1
      if (b) entry.blobUrl = b
    }
    items.push(entry)
  }

  if (Array.isArray(m.presentations)) {
    for (const pres of m.presentations) {
      if (!pres || typeof pres !== 'object') continue
      const vids = pres.data?.videos
      if (Array.isArray(vids)) {
        for (const v of vids) {
          if (!v || v.missing) continue
          pushItem({
            kind: 'video',
            label: v.label || pres.displayText || (v.path ? basename(v.path) : '视频'),
            mimeType: v.mime || 'video/mp4',
            size: v.byteLen,
            path: v.path,
          })
        }
      }
      const imgs = pres.data?.images
      if (Array.isArray(imgs)) {
        for (const im of imgs) {
          if (!im || im.missing) continue
          pushItem({
            kind: 'image',
            label: im.label || pres.displayText || (im.path ? basename(im.path) : '图片'),
            mimeType: im.mime || 'image/png',
            size: im.byteLen,
            path: im.path,
          })
        }
      }
    }
  }

  if (Array.isArray(m.files)) {
    for (const f of m.files) {
      if (!f || typeof f !== 'object') continue
      const mime = String(f.mimeType || f.media?.mime_type || '')
      const cat = String(f.category || f.media?.kind || '').toLowerCase()
      const fname = String(f.filename || f.name || (f.path ? basename(f.path) : '文件'))
      if (cat === 'video' || mime.startsWith('video/') || /\.(mp4|mov|webm|m4v)$/i.test(fname)) {
        pushItem({ kind: 'video', label: fname, mimeType: mime || 'video/mp4', path: f.path })
      } else if (cat === 'image' || mime.startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(fname)) {
        pushItem({ kind: 'image', label: fname, mimeType: mime || 'image/png', path: f.path })
      }
    }
  }

  if (Array.isArray(m.images)) {
    for (const im of m.images) {
      if (!im) continue
      const name = typeof im === 'string' ? basename(im) : String(im.label || im.filename || im.name || '图片')
      pushItem({
        kind: 'image',
        label: name,
        mimeType: (typeof im === 'object' && (im.mimeType || im.mime)) || 'image/png',
        size: typeof im === 'object' ? im.byteLen || im.size : undefined,
        path: typeof im === 'object' ? im.path : undefined,
      })
    }
  }

  return items
}

function normalizeMessage(m, domMediaMap) {
  if (!m || typeof m !== 'object') return null
  const msgId = String(m.id || m.messageId || `msg-${Math.random().toString(36).slice(2, 10)}`)
  const role = m.role === 'user' ? 'user' : 'assistant'
  const content = cleanMuseText(m.content || m.text || '')
  const media = extractMessageMedia(m, msgId, domMediaMap?.[msgId])

  const files = Array.isArray(m.files)
    ? m.files.map((f) => {
        const entry = { name: String(f?.name || f?.filename || f?.path || '文件') }
        if (f?.path) entry.path = String(f.path)
        return entry
      })
    : []
  const imagesCount = Array.isArray(m.images) ? m.images.length : 0

  if (!content && !media.length && !files.length && !imagesCount && !m.isTextStreaming) return null

  const out = {
    id: msgId,
    role,
    content,
    createdAt: m.createdAt ? String(m.createdAt) : null,
    isStreaming: Boolean(m.isTextStreaming || m.generationStatus === 'streaming' || m.generationStatus === 'running'),
  }
  if (media.length) out.media = media
  if (files.length) out.files = files
  if (imagesCount > 0) out.imagesCount = imagesCount
  return out
}

function formatSessions(rawSessions) {
  const list = (Array.isArray(rawSessions) ? rawSessions : [])
    .filter((s) => s && s.session_id && !s.archived)
    .map((s) => ({
      sessionId: String(s.session_id),
      title: s.is_primary ? 'Main chat' : String(s.title || '未命名对话'),
      isPrimary: Boolean(s.is_primary),
      pinned: Boolean(s.pinned),
      archived: Boolean(s.archived),
      status: String(s.status || 'completed'),
      snippet: cleanMuseText(s.snippet || '').slice(0, 140),
      unreadCount: Number(s.unread_count || 0),
      createdAt: Number(s.created_at || 0),
      updatedAt: Number(s.updated_at || 0),
      canSendMessages: s.can_send_messages !== false,
    }))

  list.sort((a, b) => {
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    return b.updatedAt - a.updatedAt
  })
  return list
}

export function createMuseBridge(options = {}) {
  const chromeBrowser = options.chromeBrowser || createChromeOpenCliBrowser()
  const headlessBrowser = options.headlessBrowser || createHeadlessBrowser()
  let enginePref = options.enginePref === 'chrome' || options.enginePref === 'headless' ? options.enginePref : 'auto'
  let activeEngine = 'none'
  const pollIntervalMs = Number(options.pollIntervalMs) || 850
  const replyTimeoutMs = Number(options.replyTimeoutMs) || 180000

  const highQueue = []
  const normalQueue = []
  let queueBusy = false
  function enqueue(fn, priority = false) {
    return new Promise((resolve, reject) => {
      const job = { fn, resolve, reject }
      if (priority) highQueue.push(job)
      else normalQueue.push(job)
      if (!queueBusy) void drainQueue()
    })
  }
  async function drainQueue() {
    queueBusy = true
    try {
      while (highQueue.length || normalQueue.length) {
        const job = highQueue.length ? highQueue.shift() : normalQueue.shift()
        try {
          job.resolve(await job.fn())
        } catch (err) {
          job.reject(err)
        }
      }
    } finally {
      queueBusy = false
    }
  }

const FIND_COMPOSER_JS = `(() => {
        const direct = document.querySelector('textarea[placeholder="Message"], textarea[placeholder="消息"]');
        if (direct && !direct.disabled) return direct;
        const candidates = [...document.querySelectorAll('textarea')].filter((el) => {
          if (el.disabled || el.readOnly) return false;
          const r = el.getBoundingClientRect();
          if (r.width < 80 || r.height < 18) return false;
          const cs = getComputedStyle(el);
          return cs.display !== 'none' && cs.visibility !== 'hidden';
        });
        if (!candidates.length) return null;
        const inForm = candidates.filter((el) => el.closest('form'));
        const pool = inForm.length ? inForm : candidates;
        pool.sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
        return pool[0] || null;
      })()`

  function snapshotScript(targetSessionId, isPrimary) {
    return `(async () => {
      const targetId = ${JSON.stringify(targetSessionId || '')};
      const wantPrimary = ${JSON.stringify(Boolean(isPrimary))};
      const composerTa = ${FIND_COMPOSER_JS};
      const isLoggedIn = Boolean(composerTa || document.querySelector('[data-testid="hatch-dock-rail"], [data-testid="hatch-thread-row"]'));
      const openDb = () => new Promise((resolve, reject) => {
        const req = indexedDB.open("hatch-chat-cache");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const getAll = (db, name) => new Promise((resolve) => {
        if (!db.objectStoreNames.contains(name)) return resolve([]);
        const tx = db.transaction(name, "readonly");
        const q = tx.objectStore(name).getAll();
        q.onsuccess = () => resolve(q.result || []);
        q.onerror = () => resolve([]);
      });
      let sessions = [];
      let transcript = null;
      try {
        const db = await openDb();
        const sideLists = await getAll(db, "side-chat-lists");
        if (sideLists.length) {
          sideLists.sort((a, b) => (b.cachedAtMs || 0) - (a.cachedAtMs || 0));
          sessions = sideLists[0]?.sessions || [];
        }
        if (wantPrimary) {
          const mains = await getAll(db, "main-transcripts");
          mains.sort((a, b) => (b.cachedAtMs || 0) - (a.cachedAtMs || 0));
          transcript = mains[0] || null;
        } else if (targetId) {
          const sides = await getAll(db, "side-transcripts");
          transcript = sides.find((r) => r.sessionId === targetId) || null;
        }
        db.close();
      } catch (e) {}

      const stopBtn = document.querySelector('button[aria-label*="Stop" i], button[data-testid*="stop" i]');
      const domMsgs = [...document.querySelectorAll('[data-message-id]')].slice(-12).map((el) => ({
        id: el.getAttribute('data-message-id') || '',
        text: (el.innerText || '').trim(),
      }));

      const domMedia = {};
      for (const el of document.querySelectorAll('[data-message-id]')) {
        const mid = el.getAttribute('data-message-id');
        if (!mid) continue;
        const vids = [...el.querySelectorAll('video')].map((v) => v.currentSrc || v.getAttribute('src') || '').filter((u) => u.startsWith('blob:'));
        const imgs = [...el.querySelectorAll('img')].map((i) => i.getAttribute('src') || '').filter((u) => u.startsWith('blob:'));
        if (vids.length || imgs.length) domMedia[mid] = { videos: vids, imgs };
      }

      let rawMessages = [];
      if (transcript && Array.isArray(transcript.messageIds) && transcript.messagesById) {
        rawMessages = transcript.messageIds.slice(-60).map((id) => transcript.messagesById[id]).filter(Boolean);
      }

      return {
        isLoggedIn,
        url: location.href,
        activePath: location.pathname,
        hasStopButton: Boolean(stopBtn),
        sessions,
        hasTranscript: Boolean(transcript),
        transcriptCachedAtMs: Number(transcript?.cachedAtMs || 0),
        rawMessages,
        domMsgs,
        domMedia,
      };
    })()`
  }

  async function evalWith(runner, js, timeoutMs = 18000) {
    try {
      const { value, page } = await runner.evaluate(js, timeoutMs)
      return { ok: true, data: value, page, error: null }
    } catch (err) {
      return { ok: false, data: null, page: null, error: String(err?.message || err || 'EVAL_FAILED') }
    }
  }

  async function resolveRunner() {
    if (enginePref === 'chrome') {
      activeEngine = 'chrome'
      return { runner: chromeBrowser, kind: 'chrome' }
    }
    if (enginePref === 'headless') {
      activeEngine = 'headless'
      return { runner: headlessBrowser, kind: 'headless' }
    }
    // Auto mode: prefer headless ONLY if it has already logged in; otherwise use daily Chrome immediately (zero wasted RAM!)
    const headlessReady = headlessBrowser.isHeadlessReady ? await headlessBrowser.isHeadlessReady() : false
    if (headlessReady) {
      const probe = await evalWith(headlessBrowser, snapshotScript('', true), 12000)
      if (probe.ok && probe.data?.isLoggedIn) {
        activeEngine = 'headless'
        return { runner: headlessBrowser, kind: 'headless', initialSnap: probe }
      }
    }
    // Try daily Chrome (OpenCLI)
    const chromeProbe = await evalWith(chromeBrowser, snapshotScript('', true), 12000)
    if (chromeProbe.ok && chromeProbe.data?.isLoggedIn) {
      activeEngine = 'chrome'
      return { runner: chromeBrowser, kind: 'chrome', initialSnap: chromeProbe }
    }
    // Neither is currently logged in / connected
    activeEngine = 'none'
    return {
      runner: headlessReady ? headlessBrowser : chromeBrowser,
      kind: headlessReady ? 'headless' : 'chrome',
      initialSnap: chromeProbe,
      autoFallbackFailed: true,
    }
  }

  async function getActiveRunner() {
    if (enginePref === 'chrome') return chromeBrowser
    if (enginePref === 'headless') return headlessBrowser
    if (activeEngine === 'headless') return headlessBrowser
    if (activeEngine === 'chrome') return chromeBrowser
    const resolved = await resolveRunner()
    return resolved.runner
  }

  async function navigateToSession(runner, { sessionId, isPrimary, newChat }) {
    if (newChat) {
      await evalWith(runner, `(() => {
        const btn = document.querySelector('[data-testid="hatch-chat-compose"]');
        if (btn) btn.click();
        return { clicked: Boolean(btn) };
      })()`)
      await sleep(700)
      return
    }
    const desiredPath = isPrimary ? '/' : `/thread/${sessionId}`
    const navRes = await evalWith(runner, `(() => {
      const target = ${JSON.stringify(desiredPath)};
      if (location.pathname === target) return { already: true };
      if (target === '/') {
        const rows = [...document.querySelectorAll('[data-testid="hatch-thread-row"]')];
        const mainRow = rows.find((r) => (r.innerText || '').trim().toLowerCase() === 'main chat');
        if (mainRow) { mainRow.click(); return { clicked: true }; }
      }
      location.assign(${JSON.stringify(MUSE_ORIGIN)} + target);
      return { assigned: true };
    })()`)
    if (!navRes.data?.already) {
      await sleep(1600)
    }
  }

  function normalizeSandboxPath(raw) {
    const s = String(raw || '').trim()
    if (!s) return ''
    return s.replace(/^sandbox:\/\//i, '').replace(/^\/+/, '')
  }

  async function readSandboxWithRunner(runner, sandboxPath, destPath, maxBytes = 40 * 1024 * 1024) {
    const cleanPath = normalizeSandboxPath(sandboxPath)
    if (!cleanPath) return { ok: false, size: 0, error: '无效的文件路径' }

    const findGatewayHelper = `
      function findSendRequest() {
        const start = document.querySelector('[data-testid="hatch-dock-rail"]') || document.body.firstElementChild;
        const fk = start && Object.keys(start).find((k) => k.startsWith('__reactFiber$'));
        let top = fk ? start[fk] : null;
        while (top && top.return) top = top.return;
        const q = top ? [top] : [];
        const seen = new Set();
        let visited = 0;
        while (q.length && visited < 2400) {
          const f = q.shift();
          if (!f || seen.has(f)) continue;
          seen.add(f);
          visited++;
          const v = f.memoizedProps?.value;
          if (v && typeof v === 'object' && typeof v.sendRequest === 'function') return v.sendRequest;
          if (f.child) q.push(f.child);
          if (f.sibling) q.push(f.sibling);
        }
        return null;
      }
    `

    const statRes = await evalWith(runner, `(async () => {
      ${findGatewayHelper}
      const sendReq = findSendRequest();
      if (!sendReq) return { ok: false, error: 'NO_GATEWAY' };
      try {
        const st = await sendReq('fs.stat', { path: ${JSON.stringify(cleanPath)} });
        return { ok: true, size: Number(st?.size || 0), path: st?.path || ${JSON.stringify(cleanPath)} };
      } catch (e) {
        return { ok: false, error: String(e?.message || e) };
      }
    })()`, 15000)

    if (!statRes.ok || !statRes.data?.ok) {
      return { ok: false, size: 0, error: statRes.data?.error || statRes.error || '无法访问 Muse 云端文件' }
    }
    const totalSize = Number(statRes.data.size || 0)
    if (totalSize > maxBytes) {
      return { ok: false, size: totalSize, error: '文件超过 40 MB，建议点右上角 ↗ 在浏览器查看或下载' }
    }

    const chunkLen = 512 * 1024
    const parts = []
    let offset = 0
    let eof = false
    let guard = 0
    while (!eof && guard < 100) {
      guard += 1
      const readRes = await evalWith(runner, `(async () => {
        ${findGatewayHelper}
        const sendReq = findSendRequest();
        if (!sendReq) return { ok: false, error: 'NO_GATEWAY' };
        try {
          const r = await sendReq('fs.read', { path: ${JSON.stringify(cleanPath)}, offset: ${offset}, len: ${chunkLen} });
          return { ok: true, b64: String(r?.data_base64 || ''), len: Number(r?.len || 0), eof: Boolean(r?.eof) };
        } catch (e) {
          return { ok: false, error: String(e?.message || e) };
        }
      })()`, 25000)

      if (!readRes.ok || !readRes.data?.ok) {
        return { ok: false, size: 0, error: readRes.data?.error || readRes.error || '读取 Muse 文件分片失败' }
      }
      if (readRes.data.b64) {
        const buf = Buffer.from(readRes.data.b64, 'base64')
        parts.push(buf)
        offset += buf.length
      }
      eof = Boolean(readRes.data.eof) || readRes.data.len === 0 || (totalSize > 0 && offset >= totalSize)
    }

    const merged = Buffer.concat(parts)
    await mkdir(dirname(destPath), { recursive: true })
    await writeFile(destPath, merged)
    return { ok: true, size: merged.length, resolvedPath: String(statRes.data.path || cleanPath) }
  }

  return {
    getEnginePref() {
      return enginePref
    },

    setEnginePref(pref) {
      enginePref = pref === 'chrome' || pref === 'headless' ? pref : 'auto'
      if (enginePref !== 'auto') activeEngine = enginePref
    },

    async checkStatus() {
      return enqueue(async () => {
        const resolved = await resolveRunner()
        const snap = resolved.initialSnap || (await evalWith(resolved.runner, snapshotScript('', true), 15000))
        if (!snap.ok) {
          return {
            connected: false,
            needsLogin: enginePref !== 'chrome',
            enginePref,
            activeEngine: 'none',
            error:
              enginePref === 'chrome'
                ? snap.error
                : '日常 Chrome 未连上且后台静默版尚未登录：可以打开日常 Chrome，或点「弹窗登录静默版」登一次',
            tabId: null,
            url: null,
          }
        }
        if (!snap.data?.isLoggedIn) {
          return {
            connected: false,
            needsLogin: true,
            enginePref,
            activeEngine: 'none',
            error:
              resolved.kind === 'headless'
                ? '后台静默浏览器尚未登录 muse.ai，请点「弹窗登录 Muse」登一次，或切到「日常 Chrome」免登复用'
                : '日常 Chrome 中的 muse.ai 尚未登录，请先在 Chrome 登录，或切到「后台静默」登录一次',
            tabId: snap.page?.targetId || null,
            url: snap.data?.url || null,
          }
        }
        activeEngine = resolved.kind
        return {
          connected: true,
          needsLogin: false,
          enginePref,
          activeEngine,
          error: null,
          tabId: snap.page?.targetId || null,
          url: snap.data?.url || null,
        }
      })
    },

    async listSessions() {
      return enqueue(async () => {
        const resolved = await resolveRunner()
        let snap = resolved.initialSnap || (await evalWith(resolved.runner, snapshotScript('', true), 15000))
        if (!snap.ok) {
          return {
            connected: false,
            needsLogin: enginePref !== 'chrome',
            enginePref,
            activeEngine: 'none',
            error:
              enginePref === 'chrome'
                ? snap.error
                : '日常 Chrome 未连上且后台静默版尚未登录：可以打开日常 Chrome，或点「弹窗登录静默版」登一次',
            sessions: [],
          }
        }
        if (!snap.data?.isLoggedIn) {
          return {
            connected: false,
            needsLogin: true,
            enginePref,
            activeEngine: 'none',
            error:
              resolved.kind === 'headless'
                ? '后台静默浏览器尚未登录 muse.ai，请点下方「弹窗登录 Muse」登一次，或直接切到「日常 Chrome」免登使用'
                : '日常 Chrome 中的 muse.ai 尚未登录，请先在 Chrome 登录一次',
            sessions: [],
          }
        }
        activeEngine = resolved.kind
        if (!(snap.data.sessions?.length > 0)) {
          for (let i = 0; i < 4; i++) {
            await sleep(700)
            snap = await evalWith(resolved.runner, snapshotScript('', true), 15000)
            if (snap.ok && (snap.data?.sessions?.length || 0) > 0) break
          }
        }
        return {
          connected: true,
          needsLogin: false,
          enginePref,
          activeEngine,
          error: null,
          sessions: formatSessions(snap.data?.sessions),
        }
      })
    },

    async readHistory({ sessionId, isPrimary, forceLive }) {
      return enqueue(async () => {
        const runner = await getActiveRunner()
        let snap = await evalWith(runner, snapshotScript(sessionId, isPrimary), 15000)
        if (!snap.ok) throw new Error(snap.error || 'Muse 引擎不可用')

        const desiredPath = isPrimary ? '/' : `/thread/${sessionId}`
        const currentPath = (() => {
          try { return new URL(snap.data?.url || MUSE_ORIGIN).pathname } catch { return '' }
        })()
        const hasMediaInCache = (snap.data?.rawMessages || []).some(
          (m) => (Array.isArray(m?.presentations) && m.presentations.length > 0) || (Array.isArray(m?.files) && m.files.length > 0)
        )
        const matchingSession = (snap.data?.sessions || []).find(
          (s) => s && (s.session_id === sessionId || (isPrimary && s.is_primary))
        )
        const sessionUpdatedAt = Number(matchingSession?.updated_at || 0)
        const transcriptCachedAtMs = Number(snap.data?.transcriptCachedAtMs || 0)
        const isStale = Boolean(sessionUpdatedAt > 0 && sessionUpdatedAt > transcriptCachedAtMs + 1500)

        let source = 'cache'
        // Navigate if transcript isn't cached yet, OR cache is older than session updatedAt, OR it has media while tab is on a different thread
        if (forceLive || !snap.data?.hasTranscript || isStale || (hasMediaInCache && currentPath !== desiredPath)) {
          await navigateToSession(runner, { sessionId, isPrimary, newChat: false })
          source = 'live'
          for (let i = 0; i < 6; i++) {
            snap = await evalWith(runner, snapshotScript(sessionId, isPrimary), 15000)
            const domCount = Object.keys(snap.data?.domMedia || {}).length
            const freshCached = Number(snap.data?.transcriptCachedAtMs || 0) >= sessionUpdatedAt - 500
            if (snap.ok && snap.data?.hasTranscript && (snap.data.rawMessages?.length || 0) > 0 && (!isStale || freshCached) && (!hasMediaInCache || domCount > 0)) break
            await sleep(650)
          }
        }

        const domMedia = snap.data?.domMedia || {}
        const messages = (snap.data?.rawMessages || []).map((m) => normalizeMessage(m, domMedia)).filter(Boolean)
        return { sessionId, isPrimary: Boolean(isPrimary), messages, source }
      }, true)
    },

    async syncSnapshot(opts = {}) {
      const targetId = opts?.sessionId || ''
      const wantPrimary = Boolean(opts?.isPrimary)
      // Normal priority: never delays user-triggered clicks, sends, or video playback
      return enqueue(async () => {
        let runner
        let kind
        let snap
        if (activeEngine === 'none') {
          const resolved = await resolveRunner()
          runner = resolved.runner
          kind = resolved.kind
          snap = resolved.initialSnap || (await evalWith(runner, snapshotScript(targetId, wantPrimary), 12000))
          // If resolveRunner probed with empty targetId and we need a specific thread, read that thread in one pass
          if (snap.ok && snap.data?.isLoggedIn && targetId && !wantPrimary) {
            snap = await evalWith(runner, snapshotScript(targetId, wantPrimary), 12000)
          }
        } else {
          runner = await getActiveRunner()
          kind = enginePref === 'auto' ? activeEngine : enginePref
          snap = await evalWith(runner, snapshotScript(targetId, wantPrimary), 12000)
          if (!snap.ok && enginePref === 'auto') {
            activeEngine = 'none'
            const resolved = await resolveRunner()
            runner = resolved.runner
            kind = resolved.kind
            snap = resolved.initialSnap || (await evalWith(runner, snapshotScript(targetId, wantPrimary), 12000))
          }
        }

        if (!snap.ok) {
          activeEngine = 'none'
          return {
            connected: false,
            needsLogin: enginePref !== 'chrome',
            enginePref,
            activeEngine: 'none',
            error:
              enginePref === 'chrome'
                ? snap.error
                : '日常 Chrome 未连上且后台静默版尚未登录：可以打开日常 Chrome，或点「弹窗登录静默版」登一次',
            sessions: [],
            sessionId: targetId || null,
            isPrimary: wantPrimary,
            messages: [],
            isGenerating: false,
            transcriptStale: false,
          }
        }

        if (!snap.data?.isLoggedIn) {
          activeEngine = 'none'
          return {
            connected: false,
            needsLogin: true,
            enginePref,
            activeEngine: 'none',
            error:
              kind === 'headless'
                ? '后台静默浏览器尚未登录 muse.ai，请点「弹窗登录 Muse」登一次，或切到「日常 Chrome」免登复用'
                : '日常 Chrome 中的 muse.ai 尚未登录，请先在 Chrome 登录一次',
            sessions: [],
            sessionId: targetId || null,
            isPrimary: wantPrimary,
            messages: [],
            isGenerating: false,
            transcriptStale: false,
          }
        }

        activeEngine = kind
        const sessions = formatSessions(snap.data?.sessions)
        const domMedia = snap.data?.domMedia || {}
        const messages = (snap.data?.rawMessages || []).map((m) => normalizeMessage(m, domMedia)).filter(Boolean)
        const matchingSession = sessions.find((s) => (targetId ? s.sessionId === targetId : wantPrimary && s.isPrimary))
        const desiredPath = wantPrimary ? '/' : (targetId ? `/thread/${targetId}` : '')
        const activePath = String(snap.data?.activePath || '')
        const transcriptCachedAtMs = Number(snap.data?.transcriptCachedAtMs || 0)
        const transcriptStale = Boolean(
          matchingSession &&
          (
            (!snap.data?.hasTranscript && Boolean(targetId || wantPrimary)) ||
            (matchingSession.updatedAt > 0 && matchingSession.updatedAt > transcriptCachedAtMs + 1500)
          ) &&
          desiredPath &&
          activePath !== desiredPath
        )
        const isGenerating = Boolean(snap.data?.hasStopButton || messages.some((m) => m.isStreaming))

        return {
          connected: true,
          needsLogin: false,
          enginePref,
          activeEngine,
          error: null,
          sessions,
          sessionId: targetId || matchingSession?.sessionId || null,
          isPrimary: wantPrimary,
          messages,
          isGenerating,
          transcriptStale,
        }
      }, false)
    },

    async extractBlobToFile({ sessionId, isPrimary, msgId, kind, preferredBlobUrl, sandboxPath, destPath, fastOnly }) {
      // User-triggered Play/Save runs at HIGH priority so background poster loads NEVER block video playback!
      return enqueue(async () => {
        const runner = await getActiveRunner()
        async function probeBlob() {
          const res = await evalWith(runner, `(async () => {
            const pref = ${JSON.stringify(preferredBlobUrl || '')};
            const mid = ${JSON.stringify(msgId || '')};
            const wantKind = ${JSON.stringify(kind)};
            let url = '';
            if (pref && pref.startsWith('blob:')) {
              try {
                const test = await fetch(pref);
                if (test.ok) url = pref;
              } catch {}
            }
            if (!url && mid) {
              const host = document.querySelector('[data-message-id="' + CSS.escape(mid) + '"]');
              if (host) {
                host.scrollIntoView({ block: 'center' });
                if (wantKind === 'video') {
                  const v = host.querySelector('video');
                  if (v && (v.currentSrc || v.getAttribute('src') || '').startsWith('blob:')) {
                    url = v.currentSrc || v.getAttribute('src');
                  }
                } else {
                  const im = [...host.querySelectorAll('img')].find((x) => (x.getAttribute('src') || '').startsWith('blob:'));
                  if (im) url = im.getAttribute('src');
                }
              }
            }
            if (!url) return { found: false };
            const blob = await fetch(url).then((r) => r.blob());
            return { found: true, url, size: blob.size, mimeType: blob.type || (wantKind === 'video' ? 'video/mp4' : 'image/jpeg') };
          })()`, 15000)
          return res.ok ? res.data : null
        }

        let probe = await probeBlob()
        if (!probe?.found && !fastOnly && sandboxPath) {
          const fsRes = await readSandboxWithRunner(runner, sandboxPath, destPath)
          if (fsRes.ok) {
            return {
              ok: true,
              size: fsRes.size,
              mimeType: kind === 'video' ? 'video/mp4' : 'image/png',
            }
          }
        }
        if (!probe?.found && !fastOnly) {
          await navigateToSession(runner, { sessionId, isPrimary, newChat: false })
          for (let i = 0; i < 6; i++) {
            probe = await probeBlob()
            if (probe?.found) break
            await sleep(700)
          }
        }
        if (!probe?.found || !probe.url || !probe.size) {
          return { ok: false, size: 0, mimeType: '', error: '未能从 Muse 页面读取该媒体，请稍后重试或点右上角 ↗ 在浏览器查看' }
        }
        if (probe.size > 40 * 1024 * 1024) {
          return { ok: false, size: probe.size, mimeType: probe.mimeType, error: '视频超过 40 MB，建议点右上角 ↗ 在浏览器查看或下载' }
        }

        const sliceSize = 2 * 1024 * 1024
        const chunks = []
        for (let offset = 0; offset < probe.size; offset += sliceSize) {
          const end = Math.min(offset + sliceSize, probe.size)
          const r = await evalWith(runner, `(async () => {
            const blob = await fetch(${JSON.stringify(probe.url)}).then((res) => res.blob());
            const part = blob.slice(${offset}, ${end});
            const b64 = await new Promise((resolve, reject) => {
              const fr = new FileReader();
              fr.onload = () => {
                const s = String(fr.result || '');
                const i = s.indexOf(',');
                resolve(i >= 0 ? s.slice(i + 1) : '');
              };
              fr.onerror = () => reject(fr.error);
              fr.readAsDataURL(part);
            });
            return { b64 };
          })()`, 25000)
          if (!r.ok || !r.data?.b64) {
            return { ok: false, size: 0, mimeType: '', error: r.error || '读取媒体分片失败' }
          }
          chunks.push(Buffer.from(r.data.b64, 'base64'))
        }

        const merged = Buffer.concat(chunks)
        await mkdir(dirname(destPath), { recursive: true })
        await writeFile(destPath, merged)
        return { ok: true, size: merged.length, mimeType: probe.mimeType || 'video/mp4' }
      }, !fastOnly)
    },

    async readSandboxFile({ sandboxPath, destPath, maxBytes }) {
      return enqueue(async () => {
        const runner = await getActiveRunner()
        return readSandboxWithRunner(runner, sandboxPath, destPath, maxBytes)
      }, true)
    },

    async sendMessage({ sessionId, isPrimary, newChat, text, onProgress }) {
      const cleanInput = String(text || '').trim()
      if (!cleanInput) return { ok: false, sessionId: sessionId || null, reply: null, messages: [], error: '消息不能为空' }

      return enqueue(async () => {
        const runner = await getActiveRunner()
        await navigateToSession(runner, { sessionId, isPrimary, newChat })

        let ready = false
        for (let i = 0; i < 8; i++) {
          const chk = await evalWith(runner, `({ ready: Boolean(${FIND_COMPOSER_JS}), url: location.href })`)
          if (chk.ok && chk.data?.ready) {
            ready = true
            break
          }
          await sleep(500)
        }
        if (!ready) {
          return { ok: false, sessionId: sessionId || null, reply: null, messages: [], error: '未找到 Muse 输入框，请确认当前引擎已登录 muse.ai' }
        }

        const beforeSnap = await evalWith(runner, snapshotScript(newChat ? '' : (sessionId || ''), Boolean(isPrimary && !newChat)), 15000)
        const beforeAssistantIds = new Set(
          (beforeSnap.data?.rawMessages || [])
            .filter((m) => m && m.role !== 'user')
            .map((m) => String(m.id || m.messageId || ''))
        )
        const beforeDomAssistant = (beforeSnap.data?.domMsgs || []).filter((m) => m.id.startsWith('assistant-msg-'))
        const beforeLastDomId = beforeDomAssistant.length ? beforeDomAssistant[beforeDomAssistant.length - 1].id : ''

        const sendRes = await evalWith(runner, `(async () => {
          const ta = ${FIND_COMPOSER_JS};
          if (!ta) return { ok: false, error: 'NO_TEXTAREA' };
          ta.focus();
          const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
          if (setter) setter.call(ta, ${JSON.stringify(cleanInput)});
          else ta.value = ${JSON.stringify(cleanInput)};
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          await new Promise((r) => setTimeout(r, 150));

          const form = ta.closest('form') || ta.parentElement?.parentElement?.parentElement;
          const btns = form ? [...form.querySelectorAll('button')] : [];
          const sendBtn =
            btns.find((b) => !b.disabled && /send|发送/i.test(b.getAttribute('aria-label') || b.textContent || '')) ||
            btns.find((b) => !b.disabled && b.getAttribute('type') === 'submit') ||
            btns.reverse().find((b) => !b.disabled && !/attach|dictate|voice|mic|附件|语音|麦克风/i.test(b.getAttribute('aria-label') || ''));
          if (sendBtn) {
            sendBtn.click();
            return { ok: true, method: 'button', url: location.href };
          }
          ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
          return { ok: true, method: 'enter', url: location.href };
        })()`)

        if (!sendRes.ok || !sendRes.data?.ok) {
          return { ok: false, sessionId: sessionId || null, reply: null, messages: [], error: sendRes.error || '发送失败' }
        }

        const started = Date.now()
        let activeSessionId = newChat ? null : (sessionId || null)
        let activePrimary = Boolean(isPrimary && !newChat)
        let latestText = ''
        let stableTicks = 0

        while (Date.now() - started < replyTimeoutMs) {
          await sleep(pollIntervalMs)
          const urlRes = await evalWith(runner, `({ pathname: location.pathname })`)
          const pathname = urlRes.data?.pathname || ''
          const threadMatch = pathname.match(/^\/thread\/([a-zA-Z0-9-]+)/)
          if (threadMatch) {
            activeSessionId = threadMatch[1]
            activePrimary = false
          }

          const snap = await evalWith(runner, snapshotScript(activeSessionId || '', activePrimary), 15000)
          if (!snap.ok || !snap.data) continue

          const domMedia = snap.data.domMedia || {}
          const msgs = (snap.data.rawMessages || []).map((m) => normalizeMessage(m, domMedia)).filter(Boolean)
          const newAssistant = [...msgs].reverse().find((m) => m.role === 'assistant' && !beforeAssistantIds.has(m.id))

          const domAssistant = [...(snap.data.domMsgs || [])]
            .reverse()
            .find((d) => d.id.startsWith('assistant-msg-') && d.id !== beforeLastDomId && d.text.length > 0)

          const candidateText = newAssistant?.content || cleanMuseText(domAssistant?.text || '')
          const stillStreaming = Boolean(newAssistant?.isStreaming || snap.data.hasStopButton)

          if (candidateText && candidateText !== latestText) {
            latestText = candidateText
            stableTicks = 0
            if (typeof onProgress === 'function') {
              onProgress({ sessionId: activeSessionId, text: latestText, isStreaming: true })
            }
          } else if (candidateText && !stillStreaming) {
            stableTicks += 1
            if (stableTicks >= 2) {
              if (typeof onProgress === 'function') {
                onProgress({ sessionId: activeSessionId, text: latestText, isStreaming: false })
              }
              return {
                ok: true,
                sessionId: activeSessionId,
                reply: latestText,
                messages: msgs,
              }
            }
          }
        }

        const finalSnap = await evalWith(runner, snapshotScript(activeSessionId || '', activePrimary), 15000)
        const finalDomMedia = finalSnap.data?.domMedia || {}
        const finalMsgs = (finalSnap.data?.rawMessages || []).map((m) => normalizeMessage(m, finalDomMedia)).filter(Boolean)
        const out = {
          ok: Boolean(latestText),
          sessionId: activeSessionId,
          reply: latestText || null,
          messages: finalMsgs,
        }
        if (!latestText) out.error = '等待 Muse 回复超时（已发送，请稍后刷新查看）'
        return out
      })
    },

    async startLogin(opts) {
      return enqueue(async () => {
        try {
          await headlessBrowser.startLogin({
            onLoggedIn() {
              activeEngine = 'headless'
              opts?.onLoggedIn?.()
            },
          })
          return { ok: true }
        } catch (err) {
          return { ok: false, error: String(err?.message || err || '无法打开登录窗口') }
        }
      })
    },

    async stopEngine() {
      return enqueue(async () => {
        await headlessBrowser.stopRunningEngine()
        if (activeEngine === 'headless') activeEngine = 'none'
        return { ok: true }
      })
    },
  }
}
