export interface GrokAccount {
  id: string
  name: string
  connected: boolean
  checked: boolean
  botCount: number
}

export interface GrokBotItem {
  id: string
  accountId: string
  accountName: string
  sessionId?: string
  name: string
  description: string
  pinned: boolean
  isMain: boolean
  colorHex: string
  shape: string
  isRunning?: boolean
  unreadCount?: number
  lastActivityAtMs?: number
}

export interface GrokReply {
  id: string
  text: string
}

export interface GrokReceipt {
  id: string
  accountId: string
  botId: string
  botName: string
  text: string
  files: string[]
  status: string
  phase: string
  createdAt: number
  sentAt: number | null
  replies: GrokReply[]
  error: string | null
}

export interface BootstrapResult {
  connected: boolean
  engine: 'sdk' | 'gba' | 'none'
  gbaConnected: boolean
  appVersion: string
  accounts: GrokAccount[]
  bots: GrokBotItem[]
  selectedBotId: string | null
  error?: string
}

export interface PromptPreset {
  id: string
  label: string
  prefix: string
}

export interface MultiSendTarget {
  accountId: string
  botId: string
  botName: string
}

export interface MultiSendItem {
  botId: string
  botName: string
  receipt: GrokReceipt | null
  error?: string
}

export interface OrcaLiveAgentTarget {
  terminalId: string
  title: string
  agent: string
  state: string
  workspaceId: string
  workspaceName: string
}

export interface OrcaWorkspaceTarget {
  id: string
  name: string
  project: string
  branch: string
  path: string
  kind: 'worktree' | 'folder'
  isFocused: boolean
}

export interface OrcaBotTarget {
  id: string
  name: string
  agent: string
  specialty: string
  worktreeId: string
  path: string
}

export interface OrcaTargetsResult {
  focusedWorkspaceId: string | null
  focusedWorkspaceName: string | null
  orcaBots: OrcaBotTarget[]
  liveAgents: OrcaLiveAgentTarget[]
  workspaces: OrcaWorkspaceTarget[]
}

export interface ContextSnapshotResult {
  ok: boolean
  markdown: string
  workspaceName?: string
  branch?: string
}

export interface RecentBotContextItem {
  name: string
  lastAsked: string
  lastSaid: string
  preview: string
}

export interface FocusedProjectContextItem {
  workspaceId: string
  name: string
  branch: string
  path: string
  changedFileCount: number
}

export interface ProjectFileContextItem {
  name: string
  relPath: string
  fullPath: string
}

export interface ContextPickerResult {
  recentBots: RecentBotContextItem[]
  focusedProject: FocusedProjectContextItem | null
  recentFiles: ProjectFileContextItem[]
}

export interface ResolvedContextResult {
  ok: boolean
  label: string
  inlineText: string
  attachmentPath?: string
}

declare module 'orca' {
  interface PluginRequests {
    'gba.bootstrap': { output: BootstrapResult }
    'gba.launch': { output: BootstrapResult }
    'gba.history': {
      input: { accountId: string; botId: string; sessionId?: string; limit?: number; beforeSeq?: string }
      output: { receipts: GrokReceipt[]; engine: 'sdk' | 'gba'; oldestSeq?: string | null; hasMore?: boolean }
    }
    'gba.send': {
      input: { accountId: string; botId: string; sessionId?: string; text: string; files?: string[]; compose?: boolean }
      output: { receipt: GrokReceipt; engine: 'sdk' | 'gba' }
    }
    'gba.sendMulti': {
      input: { targets: MultiSendTarget[]; text: string; files?: string[]; compose?: boolean }
      output: { items: MultiSendItem[] }
    }
    'sdk.loginStart': {
      output: { loginUrl: string }
    }
    /** Opens a pending authorization link (from sdk.loginStart) with the OS browser when Orca's own prompt did not work. */
    'sdk.openLoginUrl': {
      input: { url: string }
      output: { ok: boolean; error?: string }
    }
    'orca.openWorkbench': {
      input?: { botId?: string }
      output: { ok: boolean }
    }
    'gba.stageAttachment': {
      input: {
        filename: string
        base64: string
        uploadId?: string
        chunkIndex?: number
        totalChunks?: number
      }
      output: { path: string; size: number; uploadId?: string }
    }
    'gba.stageClipboardImage': {
      output: { ok: boolean; path?: string; size?: number }
    }
    'gba.pollReceipt': {
      input: { receiptId: string }
      output: { receipt: GrokReceipt | null }
    }
    'gba.selectBot': {
      input: { botId: string }
      output: { ok: true }
    }
    'gba.openApp': {
      output: { ok: boolean }
    }
    'gba.prefs.get': {
      output: { presetsByBot: Record<string, PromptPreset[]>; notifyOnReply: boolean }
    }
    'gba.presets.save': {
      input: { botId: string; presets: PromptPreset[] }
      output: { ok: true }
    }
    'gba.notify.set': {
      input: { enabled: boolean }
      output: { ok: true }
    }
    'gba.statusBar.setUnread': {
      input: { count: number }
      output: { ok: true }
    }
    'orca.targets': {
      output: OrcaTargetsResult
    }
    'orca.contextSnapshot': {
      output: ContextSnapshotResult
    }
    'orca.contextPicker': {
      output: ContextPickerResult
    }
    'orca.resolveContext': {
      input:
        | { kind: 'bot'; name: string; lastAsked: string; lastSaid: string }
        | { kind: 'project'; workspaceId: string; name: string; branch: string; path: string }
        | { kind: 'file'; name: string; fullPath: string }
      output: ResolvedContextResult
    }
    'orca.sendToBot': {
      input: { botId: string; worktreeId?: string; path?: string; agent?: string; subject?: string; text: string }
      output: { ok: boolean; terminalId?: string }
    }
    'orca.sendToTerminal': {
      input: { terminalId: string; text: string }
      output: { accepted: boolean }
    }
    'orca.launchAgent': {
      input: { workspaceId: string; workspacePath?: string; agent: string; prompt: string; surface?: 'chat' | 'terminal' }
      output: { terminalId: string; surface?: string }
    }
  }
  interface PluginPanelEvents {
    'gba.receiptUpdated': { receipt: GrokReceipt; timedOut?: boolean }
    'sdk.historySync': { botId: string; receipts: GrokReceipt[]; oldestSeq?: string | null; hasMore?: boolean }
    'sdk.botRunning': { botId: string; isRunning: boolean }
    'sdk.authChanged': { authenticated: boolean; error?: string }
  }
}
