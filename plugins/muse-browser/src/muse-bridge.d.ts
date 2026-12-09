import type { MuseActiveEngine, MuseEnginePref, MuseMessage, MuseSession } from './protocol'

export interface PageRunner {
  ensureConnectedPage(): Promise<{ port: number; mode: string; wsUrl: string; url: string; targetId: string }>
  evaluate(expression: string, timeoutMs?: number): Promise<{ value: any; page: { port: number; mode: string; url: string; targetId: string } }>
  startLogin(opts?: { onLoggedIn?: () => void }): Promise<{ ok: boolean; mode: string; port?: number }>
  stopRunningEngine(): Promise<void>
  getMode(): Promise<string>
  isHeadlessReady?: () => Promise<boolean>
}

export interface MuseBridgeOptions {
  chromeBrowser?: PageRunner
  headlessBrowser?: PageRunner
  enginePref?: MuseEnginePref
  pollIntervalMs?: number
  replyTimeoutMs?: number
}

export interface MuseBridge {
  getEnginePref(): MuseEnginePref
  setEnginePref(pref: MuseEnginePref): void
  checkStatus(): Promise<{
    connected: boolean
    needsLogin: boolean
    enginePref: MuseEnginePref
    activeEngine: MuseActiveEngine
    error: string | null
    tabId: string | null
    url: string | null
  }>
  listSessions(opts?: { forceLive?: boolean }): Promise<{
    connected: boolean
    needsLogin: boolean
    enginePref: MuseEnginePref
    activeEngine: MuseActiveEngine
    error: string | null
    sessions: MuseSession[]
  }>
  readHistory(opts: { sessionId: string; isPrimary?: boolean; forceLive?: boolean }): Promise<{
    sessionId: string
    isPrimary: boolean
    messages: MuseMessage[]
    source: 'cache' | 'live'
  }>
  syncSnapshot(opts?: { sessionId?: string | null; isPrimary?: boolean }): Promise<{
    connected: boolean
    needsLogin: boolean
    enginePref: MuseEnginePref
    activeEngine: MuseActiveEngine
    error: string | null
    sessions: MuseSession[]
    sessionId: string | null
    isPrimary: boolean
    messages: MuseMessage[]
    isGenerating: boolean
    transcriptStale: boolean
  }>
  extractBlobToFile(opts: {
    sessionId: string
    isPrimary?: boolean
    msgId: string
    kind: 'video' | 'image'
    preferredBlobUrl?: string
    sandboxPath?: string
    destPath: string
    fastOnly?: boolean
  }): Promise<{ ok: boolean; size: number; mimeType: string; error?: string }>
  readSandboxFile(opts: {
    sandboxPath: string
    destPath: string
    maxBytes?: number
  }): Promise<{ ok: boolean; size: number; resolvedPath?: string; error?: string }>
  sendMessage(opts: {
    sessionId?: string | null
    isPrimary?: boolean
    newChat?: boolean
    text: string
    onProgress?: (ev: { sessionId: string | null; text: string; isStreaming: boolean }) => void
  }): Promise<{
    ok: boolean
    sessionId: string | null
    reply: string | null
    messages: MuseMessage[]
    error?: string
  }>
  startLogin(opts?: { onLoggedIn?: () => void }): Promise<{ ok: boolean; error?: string }>
  stopEngine(): Promise<{ ok: boolean }>
}

export function createMuseBridge(options?: MuseBridgeOptions): MuseBridge
export function cleanMuseText(raw: string): string
