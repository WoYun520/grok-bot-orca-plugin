import { existsSync } from 'node:fs'
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createLogin, GrokBotClient, pollLogin, type Bot, type BotEvent, type TranscriptEntry } from './vendor/grok-bot-sdk/sdk.mjs'
import type { GrokBotItem, GrokReceipt, GrokReply } from './protocol'

export const SDK_CREDENTIALS_PATH = join(homedir(), '.config', 'orca-grok-bot-sdk', 'credentials.json')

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
  private credsPath: string
  private cachedMtimeMs = 0
  private cachedClient: SdkClientLike | null = null

  constructor(credsPath: string = SDK_CREDENTIALS_PATH) {
    this.credsPath = credsPath
  }

  async getClient(): Promise<SdkClientLike | null> {
    if (!existsSync(this.credsPath)) {
      this.cachedClient = null
      this.cachedMtimeMs = 0
      return null
    }
    try {
      const st = await stat(this.credsPath)
      if (this.cachedClient && st.mtimeMs === this.cachedMtimeMs) {
        return this.cachedClient
      }
      const raw = JSON.parse(await readFile(this.credsPath, 'utf8')) as SdkCredentials
      if (!raw || typeof raw.accessToken !== 'string' || !raw.accessToken.trim()) {
        this.cachedClient = null
        return null
      }
      const opts: any = { accessToken: raw.accessToken.trim() }
      if (typeof raw.selectedTeamId === 'number') opts.teamId = raw.selectedTeamId
      this.cachedClient = new GrokBotClient(opts)
      this.cachedMtimeMs = st.mtimeMs
      return this.cachedClient
    } catch {
      this.cachedClient = null
      return null
    }
  }

  invalidate(): void {
    this.cachedClient = null
    this.cachedMtimeMs = 0
  }

  async saveCredentials(creds: SdkCredentials): Promise<void> {
    await mkdir(dirname(this.credsPath), { recursive: true, mode: 0o700 })
    await writeFile(this.credsPath, JSON.stringify(creds, null, 2) + '\n', { mode: 0o600 })
    await chmod(this.credsPath, 0o600).catch(() => {})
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
