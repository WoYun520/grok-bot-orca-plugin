export type ArtifactKind = 'image' | 'video' | 'html' | 'markdown' | 'audio' | 'pdf'
export type ArtifactScope = 'all' | 'workspace' | 'session'

export interface ArtifactItem {
  id: string
  name: string
  ext: string
  kind: ArtifactKind
  source: 'workspace' | 'session'
  sourceLabel: string
  relPath: string
  fullPath: string
  size: number
  mtimeMs: number
  excerpt?: string
  durationSec?: number | null
  mediaUrl?: string
}

export interface ArtifactScanResult {
  workspaceName: string | null
  workspacePath: string | null
  scope: ArtifactScope
  items: ArtifactItem[]
  counts: {
    all: number
    image: number
    video: number
    html: number
    markdown: number
    other: number
  }
}

export interface ArtifactPreviewResult {
  id: string
  kind: ArtifactKind
  name: string
  fullPath: string
  size: number
  mimeType: string
  /** MIME type of the inline/chunked preview payload when optimized (e.g. image/jpeg or video/mp4) */
  previewMimeType?: string
  /** Byte size of the chunked preview stream (may be smaller than original size) */
  previewSize?: number
  /** True when serving a lightweight web preview (original remains available via 系统打开) */
  isOptimizedPreview?: boolean
  /** Human-readable reason when inline chunk streaming is skipped */
  tooLargeReason?: string
  /** Inline text for markdown/html (when <= 36 KiB, else chunked) */
  text?: string
  /** True when caller should pull binary/text via artifact.readChunk */
  chunked?: boolean
  totalChunks?: number
  chunkBytes?: number
  /** Small JPEG/PNG data URL thumbnail or inline preview when <= 36 KiB */
  inlineDataUrl?: string
  durationSec?: number | null
}

export interface ArtifactThumbResult {
  id: string
  dataUrl: string | null
  durationSec?: number | null
}

export interface ArtifactThumbsBatchResult {
  items: ArtifactThumbResult[]
  deferredIds: string[]
}

export interface ArtifactChunkResult {
  chunkIndex: number
  totalChunks: number
  base64: string
  size: number
}

export interface SendBackTarget {
  workspaceId: string | null
  workspaceName: string | null
  workspacePath: string | null
  terminals: { id: string; title: string; agent: string }[]
}

declare module 'orca' {
  interface PluginRequests {
    'artifact.scan': {
      input?: { scope?: ArtifactScope; limit?: number }
      output: ArtifactScanResult
    }
    'artifact.thumb': {
      input: { id: string }
      output: ArtifactThumbResult
    }
    'artifact.thumbsBatch': {
      input: { ids: string[] }
      output: ArtifactThumbsBatchResult
    }
    'artifact.preview': {
      input: { id: string }
      output: ArtifactPreviewResult
    }
    'artifact.readChunk': {
      input: { id: string; chunkIndex: number; chunkBytes?: number }
      output: ArtifactChunkResult
    }
    'artifact.reveal': {
      input: { id: string }
      output: { ok: boolean }
    }
    'artifact.openSystem': {
      input: { id: string }
      output: { ok: boolean }
    }
    'artifact.openWorkbench': {
      input?: { selectedId?: string }
      output: { ok: boolean }
    }
    'artifact.targets': {
      output: SendBackTarget
    }
    'artifact.sendBack': {
      input: {
        id: string
        note?: string
        mode: 'terminal' | 'chat'
        terminalId?: string
        workspaceId?: string
        workspacePath?: string
      }
      output: { ok: boolean }
    }
  }
  interface PluginPanelEvents {
    'artifact.changed': { reason: string }
  }
}
