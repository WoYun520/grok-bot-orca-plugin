import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createLogin, GrokBotClient, pollLogin, type Bot, type BotEvent, type TranscriptEntry } from './vendor/grok-bot-sdk/sdk.mjs'
import type { GrokBotItem, GrokReceipt, GrokReply } from './protocol'

export const SDK_SECRET_KEY = 'sdkCredentials'
export const LEGACY_SDK_CREDENTIALS_PATH = join(homedir(), '.config', 'orca-grok-bot-sdk', 'credentials.json')
export const SDK_PROXY_INFO_PATH = join(homedir(), '.config', 'orca-grok-bot-sdk', 'mcp-proxy.json')

export interface SecretStoreLike {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete?(key: string): Promise<void>
}

export interface SdkCredentials {
  accessToken: string
  refreshToken?: string
  selectedTeamId?: number
}

export interface SdkClientLike {
  getMe(): Promise<Record<string, unknown>>
  listBots(): Promise<{ bots: Bot[] }>
  listAgentStatuses(agentIds?: string[]): Promise<{ statuses: any[] }>
  listTranscript(options: { botId: string; sessionId?: string; limit?: number; beforeSeq?: string }): Promise<{
    generation: number
    entries: TranscriptEntry[]
  }>
  sendMessage(options: { botId: string; sessionId?: string; text: string }): Promise<{
    botId: string
    messageId: string
    delivery: string
    dispatched: boolean
  }>
  watchBot(options: {
    botId: string
    sessionId?: string
    cursor?: { generation: number; afterUpdatedSeq: string }
    signal?: AbortSignal
  }): AsyncGenerator<BotEvent, void, unknown>
}

export function extractTextFromBody(body: Record<string, any> | null | undefined): string {
  if (!body || typeof body !== 'object') return ''
  if (body.kind === 'send-message') {
    if (typeof body.message?.content === 'string') return body.message.content
    if (typeof body.message?.text === 'string') return body.message.text
  }
  if (typeof body.content === 'string') return body.content
  if (typeof body.text === 'string') return body.text
  if (typeof body.message?.content === 'string') return body.message.content
  return ''
}

export function isUserTranscriptBody(body: Record<string, any> | null | undefined): boolean {
  if (!body || typeof body !== 'object') return false
  return body.kind === 'message' && body.role === 'user'
}

export function isBotReplyTranscriptBody(body: Record<string, any> | null | undefined): boolean {
  if (!body || typeof body !== 'object') return false
  if (body.kind === 'send-message') return true
  if (body.kind === 'message' && body.role && body.role !== 'user') return true
  return false
}

function toTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && /^\d+$/.test(raw)) return Number(raw)
  return Date.now()
}

/**
 * Converts cloud TranscriptEntry rows (which arrive newest-first from listTranscript)
 * into chronological GrokReceipt turns compatible with the Orca plugin UI.
 */
export function transcriptToReceipts(
  entries: TranscriptEntry[],
  botId: string,
  botName: string
): { receipts: GrokReceipt[]; lastUpdatedSeq: string; oldestSeq: string | null } {
  const sorted = [...entries].sort((a, b) => {
    const sa = BigInt(a.seq || '0')
    const sb = BigInt(b.seq || '0')
    return sa < sb ? -1 : sa > sb ? 1 : 0
  })

  let maxUpdatedSeq = '0'
  let oldestSeq: string | null = null
  for (const e of sorted) {
    if (e.seq && (oldestSeq === null || BigInt(e.seq) < BigInt(oldestSeq))) {
      oldestSeq = String(e.seq)
    }
    const u = BigInt(e.updatedSeq || e.seq || '0')
    if (u > BigInt(maxUpdatedSeq)) maxUpdatedSeq = u.toString()
  }

  const turns: GrokReceipt[] = []
  const byRequestId = new Map<string, GrokReceipt>()

  for (const entry of sorted) {
    const body = entry.body as Record<string, any> | null
    if (!body) continue
    const text = extractTextFromBody(body).trim()
    if (!text) continue

    const ts = toTimestampMs(body.timestampMs ?? body.createdAtMs ?? body.createdAt)
    const reqId = typeof body.requestId === 'string' && body.requestId ? body.requestId : ''
    const eid = entry.entryId || (typeof body.id === 'string' ? body.id : `seq-${entry.seq}`)

    if (isUserTranscriptBody(body)) {
      const turn: GrokReceipt = {
        id: reqId || eid,
        accountId: 'sdk',
        botId,
        botName,
        text,
        files: [],
        status: 'sent',
        phase: 'done',
        createdAt: ts,
        sentAt: ts,
        replies: [],
        error: null,
      }
      turns.push(turn)
      if (reqId) byRequestId.set(reqId, turn)
    } else if (isBotReplyTranscriptBody(body)) {
      const reply: GrokReply = { id: eid, text }
      let target: GrokReceipt | undefined = reqId ? byRequestId.get(reqId) : undefined
      if (!target && turns.length > 0) {
        const last = turns[turns.length - 1]
        // Attach to the immediately preceding user turn if close in time (within 10 minutes)
        if (last.text && ts - last.createdAt >= -5000 && ts - last.createdAt <= 10 * 60 * 1000) {
          target = last
        }
      }
      if (target) {
        const existingIdx = target.replies.findIndex((r) => r.id === reply.id)
        if (existingIdx >= 0) target.replies[existingIdx] = reply
        else target.replies.push(reply)
      } else {
        // Proactive cloud bot message (e.g. scheduled digest with no user prompt)
        const proactive: GrokReceipt = {
          id: eid,
          accountId: 'sdk',
          botId,
          botName,
          text: '',
          files: [],
          status: 'sent',
          phase: 'done',
          createdAt: ts,
          sentAt: ts,
          replies: [reply],
          error: null,
        }
        turns.push(proactive)
        if (reqId) byRequestId.set(reqId, proactive)
      }
    }
  }

  return { receipts: turns, lastUpdatedSeq: maxUpdatedSeq, oldestSeq }
}

export function normalizeSdkBot(
  b: Bot,
  meta: { pinnedSet: Set<string>; mainAgentId: string; statusById: Map<string, any> }
): GrokBotItem {
  const status = meta.statusById.get(b.id)
  const lastActivityMs = status?.client?.lastActivityAtMs ? Number(status.client.lastActivityAtMs) : 0
  return {
    id: b.id,
    accountId: 'sdk',
    accountName: 'Grok Bot SDK',
    sessionId: b.sessionId || '',
    name: b.name || b.id,
    description: (b.description || '').trim(),
    pinned: meta.pinnedSet.has(b.id),
    isMain: b.id === meta.mainAgentId,
    colorHex: /^#[0-9a-fA-F]{3,8}$/.test(String(b.avatar?.character?.baseHex || ''))
      ? String(b.avatar?.character?.baseHex)
      : '#6366F1',
    shape: b.avatarShape || b.avatar?.character?.shape || 'circle',
    isRunning: Boolean(status?.isRunning),
    unreadCount: Number(status?.client?.unreadCount || 0),
    lastActivityAtMs: Number.isFinite(lastActivityMs) ? lastActivityMs : 0,
  }
}

export class SdkSessionManager {
  private secretStore: SecretStoreLike | null
  private legacyCredsPath: string | null
  private cachedClient: SdkClientLike | null = null
  private cachedCredsRaw: string | null = null
  private migratedLegacy = false

  constructor(options: { secretStore?: SecretStoreLike | null; legacyCredsPath?: string | null } = {}) {
    this.secretStore = options.secretStore ?? null
    this.legacyCredsPath = options.legacyCredsPath === undefined ? LEGACY_SDK_CREDENTIALS_PATH : options.legacyCredsPath
  }

  private async readStoredCredentials(): Promise<SdkCredentials | null> {
    if (this.secretStore) {
      const raw = await this.secretStore.get(SDK_SECRET_KEY).catch(() => null)
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as SdkCredentials
          if (parsed && typeof parsed.accessToken === 'string' && parsed.accessToken.trim()) {
            return parsed
          }
        } catch {
          // ignore malformed secret
        }
      }
      // One-time automatic migration from legacy plaintext file into Orca's encrypted secrets:own store
      if (!this.migratedLegacy && this.legacyCredsPath && existsSync(this.legacyCredsPath)) {
        this.migratedLegacy = true
        try {
          const legacy = JSON.parse(await readFile(this.legacyCredsPath, 'utf8')) as SdkCredentials
          if (legacy && typeof legacy.accessToken === 'string' && legacy.accessToken.trim()) {
            const migrated: SdkCredentials = {
              accessToken: legacy.accessToken.trim(),
              ...(typeof legacy.refreshToken === 'string' && legacy.refreshToken ? { refreshToken: legacy.refreshToken } : {}),
              ...(typeof legacy.selectedTeamId === 'number' ? { selectedTeamId: legacy.selectedTeamId } : {}),
            }
            await this.secretStore.set(SDK_SECRET_KEY, JSON.stringify(migrated))
            await unlink(this.legacyCredsPath).catch(() => {})
            return migrated
          }
        } catch {
          // ignore unreadable legacy file
        }
      }
      return null
    }

    // Fallback when instantiated outside Orca worker (e.g., standalone tests)
    if (this.cachedCredsRaw) {
      try {
        return JSON.parse(this.cachedCredsRaw) as SdkCredentials
      } catch {
        return null
      }
    }
    return null
  }

  async getClient(): Promise<SdkClientLike | null> {
    const creds = await this.readStoredCredentials()
    if (!creds || !creds.accessToken?.trim()) {
      this.cachedClient = null
      this.cachedCredsRaw = null
      return null
    }
    const serialized = JSON.stringify(creds)
    if (this.cachedClient && this.cachedCredsRaw === serialized) {
      return this.cachedClient
    }
    const opts: any = { accessToken: creds.accessToken.trim() }
    if (typeof creds.selectedTeamId === 'number') opts.teamId = creds.selectedTeamId
    this.cachedClient = new GrokBotClient(opts)
    this.cachedCredsRaw = serialized
    return this.cachedClient
  }

  invalidate(): void {
    this.cachedClient = null
    this.cachedCredsRaw = null
  }

  async saveCredentials(creds: SdkCredentials): Promise<void> {
    const serialized = JSON.stringify(creds)
    if (this.secretStore) {
      await this.secretStore.set(SDK_SECRET_KEY, serialized)
      // Remove any legacy plaintext file if still present
      if (this.legacyCredsPath && existsSync(this.legacyCredsPath)) {
        await unlink(this.legacyCredsPath).catch(() => {})
      }
    } else {
      this.cachedCredsRaw = serialized
    }
    this.invalidate()
    if (!this.secretStore) this.cachedCredsRaw = serialized
  }

  async clearCredentials(): Promise<void> {
    if (this.secretStore?.delete) {
      await this.secretStore.delete(SDK_SECRET_KEY).catch(() => {})
    }
    this.invalidate()
  }

  startBrowserLogin(onComplete: (ok: boolean, error?: string) => void): { loginUrl: string } {
    const flow = createLogin()
    void (async () => {
      try {
        const result = await pollLogin(flow, { maxAttempts: 120 })
        await this.saveCredentials({
          accessToken: result.accessToken,
          refreshToken: result.refreshToken,
          selectedTeamId: typeof result.selectedTeamId === 'number' ? result.selectedTeamId : undefined,
        })
        onComplete(true)
      } catch (err: any) {
        onComplete(false, err?.code || err?.message || 'LOGIN_FAILED')
      }
    })()
    return { loginUrl: flow.loginUrl }
  }
}

const ALLOWED_PROXY_METHODS = new Set([
  'listBots',
  'listAgentStatuses',
  'listTranscript',
  'sendMessage',
  'listFiles',
  'listSkills',
])

export interface LocalSdkProxyHandle {
  port: number
  token: string
  close(): Promise<void>
}

/**
 * Starts a loopback-only authenticated HTTP RPC bridge so the standalone MCP server
 * can invoke SDK methods through the Orca worker without ever writing OAuth tokens to disk.
 */
export async function startLocalSdkProxy(
  sdkManager: { getClient(): Promise<SdkClientLike | null> },
  proxyInfoPath: string = SDK_PROXY_INFO_PATH
): Promise<LocalSdkProxyHandle> {
  const sessionToken = randomBytes(32).toString('hex')
  const expectedAuth = Buffer.from(`Bearer ${sessionToken}`, 'utf8')

  const server: Server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/rpc') {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }))
        return
      }
      const authHeader = Buffer.from(String(req.headers.authorization || ''), 'utf8')
      if (authHeader.length !== expectedAuth.length || !timingSafeEqual(authHeader, expectedAuth)) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'UNAUTHORIZED' }))
        return
      }

      const chunks: Buffer[] = []
      let total = 0
      for await (const chunk of req) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += b.length
        if (total > 512 * 1024) {
          res.writeHead(413, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: 'PAYLOAD_TOO_LARGE' }))
          return
        }
        chunks.push(b)
      }

      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      const method = String(payload?.method || '')
      if (!ALLOWED_PROXY_METHODS.has(method)) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'METHOD_NOT_ALLOWED' }))
        return
      }

      const client = (await sdkManager.getClient()) as any
      if (!client || typeof client[method] !== 'function') {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: 'SDK_NOT_LOGGED_IN' }))
        return
      }

      const args = Array.isArray(payload.args) ? payload.args : []
      const result = await client[method](...args)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, result }))
    } catch (err: any) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: String(err?.message || err || 'RPC_FAILED') }))
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  server.unref()

  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0

  if (proxyInfoPath) {
    await mkdir(dirname(proxyInfoPath), { recursive: true, mode: 0o700 })
    await writeFile(
      proxyInfoPath,
      JSON.stringify({ port, token: sessionToken, pid: process.pid }) + '\n',
      { mode: 0o600 }
    )
    await chmod(proxyInfoPath, 0o600).catch(() => {})
  }

  return {
    port,
    token: sessionToken,
    async close() {
      if (proxyInfoPath) {
        await rm(proxyInfoPath, { force: true }).catch(() => {})
      }
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
