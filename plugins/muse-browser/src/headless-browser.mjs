import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const MUSE_ORIGIN = 'https://muse.ai'
const DEFAULT_DATA_DIR = join(homedir(), '.config', 'orca-muse-browser')
const CLEAN_MAC_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

export function resolveChromeBinary() {
  const envBin = process.env.MUSE_CHROME_BIN || process.env.CHROME_BIN
  if (envBin && existsSync(envBin)) return envBin
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
          '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        ]
      : process.platform === 'win32'
        ? [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
          ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return null
}

async function fetchJson(url, timeoutMs = 3000) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: ac.signal })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

function cdpCall(wsUrl, method, params = {}, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { ws.close() } catch {}
      reject(new Error(`CDP timeout: ${method}`))
    }, timeoutMs)

    ws.onopen = () => {
      ws.send(JSON.stringify({ id: 1, method, params }))
    }
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data))
        if (msg.id !== 1) return
        if (settled) return
        settled = true
        clearTimeout(timer)
        try { ws.close() } catch {}
        if (msg.error) {
          reject(new Error(msg.error.message || JSON.stringify(msg.error)))
        } else {
          resolve(msg.result)
        }
      } catch {}
    }
    ws.onerror = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { ws.close() } catch {}
      reject(new Error(`CDP WebSocket error: ${method}`))
    }
    ws.onclose = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error(`CDP WebSocket closed before reply: ${method}`))
    }
  })
}

export function createHeadlessBrowser(options = {}) {
  const dataDir = options.dataDir || DEFAULT_DATA_DIR
  const profileDir = join(dataDir, 'chrome-profile')
  const stateFile = join(dataDir, 'engine.json')
  const readyFile = join(dataDir, 'headless-ready.json')
  let loginWatcherRunning = false

  async function isHeadlessReady() {
    try {
      const txt = await readFile(readyFile, 'utf8')
      const parsed = JSON.parse(txt)
      return Boolean(parsed?.loggedIn)
    } catch {
      return false
    }
  }

  async function setHeadlessReady(loggedIn) {
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    if (loggedIn) {
      await writeFile(readyFile, JSON.stringify({ loggedIn: true, updatedAt: Date.now() }, null, 2) + '\n', 'utf8')
    } else {
      await rm(readyFile, { force: true }).catch(() => {})
    }
  }

  async function readState() {
    try {
      const txt = await readFile(stateFile, 'utf8')
      const parsed = JSON.parse(txt)
      if (parsed && typeof parsed.port === 'number') return parsed
    } catch {}
    return null
  }

  async function writeState(st) {
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    await writeFile(stateFile, JSON.stringify({ ...st, updatedAt: Date.now() }, null, 2) + '\n', 'utf8')
  }

  async function clearState() {
    await rm(stateFile, { force: true }).catch(() => {})
  }

  async function listTargets(port) {
    const arr = await fetchJson(`http://127.0.0.1:${port}/json/list`, 2500)
    return Array.isArray(arr) ? arr : null
  }

  async function getBrowserVersion(port) {
    return fetchJson(`http://127.0.0.1:${port}/json/version`, 2500)
  }

  async function isOwnChromePid(pid) {
    const num = Number(pid)
    if (!Number.isInteger(num) || num <= 1) return false
    if (process.platform === 'win32') return false
    try {
      const { stdout } = await execFileAsync('ps', ['-p', String(num), '-o', 'command='], { timeout: 2500 })
      const cmd = String(stdout || '')
      return cmd.includes(`--user-data-dir=${profileDir}`)
    } catch {
      return false
    }
  }

  async function stopRunningEngine() {
    const st = await readState()
    if (!st) return
    // Try graceful Browser.close over CDP first so cookies & IndexedDB flush cleanly
    const ver = await getBrowserVersion(st.port)
    let stillAliveAfterClose = false
    if (ver?.webSocketDebuggerUrl) {
      await cdpCall(ver.webSocketDebuggerUrl, 'Browser.close', {}, 4000).catch(() => {})
      stillAliveAfterClose = true
      for (let i = 0; i < 15; i++) {
        const alive = await getBrowserVersion(st.port)
        if (!alive) {
          stillAliveAfterClose = false
          break
        }
        await sleep(150)
      }
    }
    // Only signal st.pid if the isolated Chrome process is confirmed still running with our --user-data-dir
    if (st.pid && (stillAliveAfterClose || (await isOwnChromePid(st.pid)))) {
      if (await isOwnChromePid(st.pid)) {
        try { process.kill(st.pid, 'SIGTERM') } catch {}
        await sleep(300)
      }
    }
    await clearState()
  }

  async function spawnChrome({ headless }) {
    const chromeBin = resolveChromeBinary()
    if (!chromeBin) {
      throw new Error('未找到 Google Chrome / Chromium，请先安装 Google Chrome')
    }
    await mkdir(profileDir, { recursive: true, mode: 0o700 })
    const port = await getFreePort()
    const args = [
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${port}`,
      '--remote-debugging-address=127.0.0.1',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--disable-blink-features=AutomationControlled',
      `--user-agent=${CLEAN_MAC_UA}`,
    ]
    if (headless) {
      args.push('--headless=new', '--window-size=1280,820', `${MUSE_ORIGIN}/`)
    } else {
      args.push('--window-size=1100,780', `--app=${MUSE_ORIGIN}/`)
    }

    const child = spawn(chromeBin, args, {
      stdio: 'ignore',
      detached: true,
    })
    child.unref()

    // Wait until CDP endpoint responds with at least one page target
    let targets = null
    for (let i = 0; i < 50; i++) {
      targets = await listTargets(port)
      if (targets && targets.some((t) => t.type === 'page' && t.webSocketDebuggerUrl)) break
      await sleep(150)
    }
    if (!targets || !targets.length) {
      try { process.kill(child.pid, 'SIGTERM') } catch {}
      throw new Error('后台静默浏览器启动超时，请重试')
    }

    await writeState({ pid: child.pid, port, mode: headless ? 'headless' : 'login' })
    return { pid: child.pid, port, mode: headless ? 'headless' : 'login' }
  }

  async function ensureConnectedPage() {
    let st = await readState()
    let targets = st ? await listTargets(st.port) : null
    if (!targets) {
      st = await spawnChrome({ headless: true })
      targets = await listTargets(st.port)
      // Give initial muse.ai page a brief moment to boot IndexedDB/React
      await sleep(1400)
    }

    const pages = (targets || []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
    let target = pages.find((t) => typeof t.url === 'string' && t.url.startsWith(MUSE_ORIGIN)) || pages[0]
    if (!target) {
      throw new Error('未找到可用的 Muse 后台页面')
    }

    if (!String(target.url || '').startsWith(MUSE_ORIGIN)) {
      await cdpCall(target.webSocketDebuggerUrl, 'Page.navigate', { url: `${MUSE_ORIGIN}/` }, 15000)
      await sleep(1800)
      const fresh = await listTargets(st.port)
      const updated = (fresh || []).find((t) => t.id === target.id && t.webSocketDebuggerUrl)
      if (updated) target = updated
    }

    return {
      port: st.port,
      mode: st.mode || 'headless',
      wsUrl: target.webSocketDebuggerUrl,
      url: target.url || `${MUSE_ORIGIN}/`,
      targetId: target.id,
    }
  }

  async function evaluate(expression, timeoutMs = 20000) {
    const page = await ensureConnectedPage()
    const res = await cdpCall(
      page.wsUrl,
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
      },
      timeoutMs
    )
    if (res?.exceptionDetails) {
      const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Page evaluation failed'
      throw new Error(msg)
    }
    return { value: res?.result?.value, page }
  }

  async function startLogin({ onLoggedIn } = {}) {
    await stopRunningEngine()
    const st = await spawnChrome({ headless: false })

    if (!loginWatcherRunning) {
      loginWatcherRunning = true
      void (async () => {
        try {
          const deadline = Date.now() + 5 * 60 * 1000
          while (Date.now() < deadline) {
            await sleep(1400)
            const cur = await readState()
            if (!cur || cur.port !== st.port || cur.mode !== 'login') break
            const targets = await listTargets(st.port)
            if (!targets) break // user closed the login window
            const p = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && String(t.url || '').startsWith(MUSE_ORIGIN))
            if (!p) continue
            const chk = await cdpCall(
              p.webSocketDebuggerUrl,
              'Runtime.evaluate',
              {
                expression: `Boolean(document.querySelector('[data-testid="hatch-dock-rail"], [data-testid="hatch-thread-row"], textarea[placeholder="Message"], textarea[placeholder="消息"], form textarea:not([disabled])'))`,
                returnByValue: true,
              },
              5000
            ).catch(() => null)
            if (chk?.result?.value === true) {
              // Wait briefly for Muse CVM credentials & IndexedDB cache to flush cleanly
              await sleep(2800)
              await setHeadlessReady(true)
              await stopRunningEngine()
              await spawnChrome({ headless: true })
              await sleep(1600)
              if (typeof onLoggedIn === 'function') onLoggedIn()
              break
            }
          }
        } catch {
          // ignore background login watcher error
        } finally {
          loginWatcherRunning = false
        }
      })()
    }

    return { ok: true, mode: 'login', port: st.port }
  }

  return {
    ensureConnectedPage,
    evaluate,
    startLogin,
    stopRunningEngine,
    isHeadlessReady,
    setHeadlessReady,
    getMode: async () => (await readState())?.mode || 'stopped',
  }
}
