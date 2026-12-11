#!/usr/bin/env node
// Closes the headless engine if nobody has used it for <idleMs>.
// Usage: node reaper.mjs <engine.json> <idleMs>
// Launched by headless-browser.mjs through a detached `sh -c 'sleep N; exec node …'`
// when a process that used the engine exits, so the idle window is honoured
// even though the in-process timer died with that process. It is a no-op if
// the state file changed (a newer process is using the engine) or is gone.
//
// Nothing is closed or signalled on the strength of the state file alone:
// Browser.close goes only to the browser instance recorded at spawn (or, for
// a 0.7.0 record without an id, one whose pid still runs our profile), and
// SIGTERM only to a pid whose command line carries one of the plugin's own
// profile folders (derived from the data dir, never read from the record).
// A pid whose identity cannot be read keeps its record for a later pass.
import { readFile, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { browserInstanceId, engineProfileDirs, identifyPid, processCommandLine } from './process-identity.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * One reap pass. Returns what it did: { skipped, closedViaCdp, signalled, cleared, identity }.
 * Dependencies are injectable for tests; defaults are the real ones.
 */
export async function reapEngine({
  stateFile,
  idleMs,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  kill = (pid, signal) => process.kill(pid, signal),
  readCommandLine = processCommandLine,
  now = () => Date.now(),
} = {}) {
  const result = { skipped: false, closedViaCdp: false, signalled: false, cleared: false, identity: 'gone' }
  if (!stateFile || !(idleMs > 0)) return { ...result, skipped: true }
  let state
  let raw
  let mtimeMs
  try {
    const st = await stat(stateFile)
    if (now() - st.mtimeMs < idleMs - 1000) return { ...result, skipped: true }
    mtimeMs = st.mtimeMs
    raw = await readFile(stateFile, 'utf8')
    state = JSON.parse(raw)
  } catch {
    return { ...result, skipped: true }
  }
  if (!state || typeof state.port !== 'number') return { ...result, skipped: true }

  const profiles = engineProfileDirs(dirname(stateFile))
  let identity = state.pid ? await identifyPid(state.pid, profiles, { readCommandLine }) : 'gone'
  result.identity = identity
  if (identity === 'unknown') return { ...result, skipped: true }

  let ver = null
  try {
    const r = await fetchImpl(`http://127.0.0.1:${state.port}/json/version`, { signal: AbortSignal.timeout(2000) })
    ver = r.ok ? await r.json() : null
  } catch {}
  const recorded = Boolean(ver?.webSocketDebuggerUrl) && (state.browserId ? browserInstanceId(ver.webSocketDebuggerUrl) === state.browserId : identity === 'ours')
  if (recorded && WebSocketImpl) {
    await new Promise((resolve) => {
      const ws = new WebSocketImpl(ver.webSocketDebuggerUrl)
      const done = () => {
        try {
          ws.close()
        } catch {}
        resolve()
      }
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Browser.close', params: {} }))
      ws.onmessage = done
      ws.onerror = done
      ws.onclose = resolve
      setTimeout(done, 4000)
    })
    result.closedViaCdp = true
    for (let i = 0; i < 15; i++) {
      try {
        const r = await fetchImpl(`http://127.0.0.1:${state.port}/json/version`, { signal: AbortSignal.timeout(500) })
        if (!r.ok) break
      } catch {
        break
      }
      await sleep(150)
    }
  }
  if (identity === 'ours') {
    if (result.closedViaCdp) {
      // The browser may have exited during the wait and its pid been reused.
      identity = await identifyPid(state.pid, profiles, { readCommandLine })
      result.identity = identity
    }
    if (identity === 'ours') {
      try {
        kill(state.pid, 'SIGTERM')
        result.signalled = true
      } catch {}
    }
  }
  // Remove the record only if it is still the one we acted on and nobody has
  // touched it (a touch means the engine came back into use).
  try {
    const again = await stat(stateFile)
    if (again.mtimeMs === mtimeMs && (await readFile(stateFile, 'utf8')) === raw) {
      await rm(stateFile, { force: true })
      result.cleared = true
    }
  } catch {}
  return result
}

const isMain = process.argv[1] && /reaper\.mjs$/.test(process.argv[1])
if (isMain) {
  const [, , stateFile, idleRaw] = process.argv
  try {
    await reapEngine({ stateFile, idleMs: Number(idleRaw || 0) })
  } catch {}
  process.exit(0)
}
