// fetch() replacement backed by node:http(s) with a long keep-alive agent.
//
// Node's built-in fetch closes idle sockets after ~4 s, so two MCP tool calls
// a few seconds apart each pay a fresh TCP + TLS handshake to api2.cursor.sh.
// This agent keeps a couple of sockets warm for minutes; free sockets are
// unref'd by Node, so they never keep the MCP process alive after stdin closes.
//
// Only the surface the vendored SDK uses is implemented: ok, status, headers.get,
// text(), json(), body (a web ReadableStream for Connect streams), redirect:'error',
// AbortSignal support.
import http from 'node:http'
import https from 'node:https'
import { Readable } from 'node:stream'

const IDLE_MS = Number(process.env.GROK_BOT_KEEPALIVE_MS || 180000)
// Room for the panel's watch streams (at most 4) plus the bridge's (at most 6)
// without ever starving a plain send or roster call.
const agentOptions = { keepAlive: true, keepAliveMsecs: 15000, maxSockets: 16, maxFreeSockets: 2, timeout: IDLE_MS, scheduling: 'lifo' }
const agents = { 'http:': new http.Agent(agentOptions), 'https:': new https.Agent(agentOptions) }

function headersToObject(h) {
  if (!h) return {}
  if (typeof h.entries === 'function' && !(Symbol.iterator in Object(h) && Array.isArray(h))) {
    const o = {}
    for (const [k, v] of h.entries()) o[k] = v
    return o
  }
  return { ...h }
}

export function keepAliveFetch(input, init = {}) {
  const url = new URL(typeof input === 'string' ? input : input.url)
  const mod = url.protocol === 'https:' ? https : http
  const agent = agents[url.protocol]
  if (!agent) return fetch(input, init)
  return new Promise((resolve, reject) => {
    const req = mod.request(url, { method: init.method || 'GET', headers: headersToObject(init.headers), agent }, (res) => {
      const status = res.statusCode || 0
      if (status >= 300 && status < 400 && init.redirect === 'error') {
        res.resume()
        req.destroy()
        reject(new TypeError('fetch: unexpected redirect'))
        return
      }
      let textPromise = null
      const text = () => {
        if (!textPromise) {
          textPromise = new Promise((res2, rej2) => {
            const chunks = []
            res.on('data', (c) => chunks.push(c))
            res.on('end', () => res2(Buffer.concat(chunks).toString('utf8')))
            res.on('error', rej2)
          })
        }
        return textPromise
      }
      resolve({
        ok: status >= 200 && status < 300,
        status,
        headers: {
          get(name) {
            const v = res.headers[String(name).toLowerCase()]
            return Array.isArray(v) ? v.join(', ') : v ?? null
          },
        },
        get body() {
          return Readable.toWeb(res)
        },
        text,
        json: async () => JSON.parse(await text()),
      })
    })
    const signal = init.signal
    if (signal) {
      const onAbort = () => req.destroy(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
      req.on('close', () => signal.removeEventListener('abort', onAbort))
    }
    req.on('error', reject)
    if (init.body !== undefined && init.body !== null) req.write(init.body)
    req.end()
  })
}

export function destroyKeepAliveAgents() {
  for (const a of Object.values(agents)) a.destroy()
}
