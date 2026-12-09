export type CleanTier = 'safe' | 'review' | 'large'

export interface DiskOverview {
  totalBytes: number
  usedBytes: number
  availBytes: number
  usedPct: number
  mountPoint: string
  scannedAt: number
}

export interface CleanItem {
  id: string
  tier: CleanTier
  categoryId: string
  categoryName: string
  name: string
  subtitle: string
  fullPath: string
  sizeBytes: number
  mtimeMs: number
  isDir: boolean
  /** If true, cleaning deletes children inside this directory instead of removing the directory itself */
  cleanContentsOnly: boolean
  /** Only true for pure rebuildable caches where permanent deletion may optionally be offered */
  allowPermanent: boolean
  /** Hint badge such as '纯缓存' | '安装包' | '大模型' | '沉睡依赖' | '视频' */
  tag: string
}

export interface CleanCategorySummary {
  id: string
  tier: CleanTier
  name: string
  description: string
  totalBytes: number
  itemCount: number
}

export interface DiskScanResult {
  overview: DiskOverview
  categories: CleanCategorySummary[]
  items: CleanItem[]
  totals: {
    safeBytes: number
    reviewBytes: number
    largeBytes: number
  }
  totalReclaimedBytes: number
  durationMs: number
}

export interface CleanActionResult {
  ok: boolean
  mode: 'trash' | 'permanent'
  cleanedCount: number
  failedCount: number
  freedBytes: number
  cleanedIds: string[]
  errors: { id: string; name: string; reason: string }[]
  overview: DiskOverview
  totalReclaimedBytes: number
}

declare module 'orca' {
  interface PluginRequests {
    'disk.overview': {
      input?: Record<string, never>
      output: { overview: DiskOverview; totalReclaimedBytes: number }
    }
    'disk.scan': {
      input?: { includeLargeFiles?: boolean }
      output: DiskScanResult
    }
    'disk.clean': {
      input: { ids: string[]; permanentSafeOnly?: boolean }
      output: CleanActionResult
    }
    'disk.emptyTrash': {
      input?: Record<string, never>
      output: { ok: boolean; error?: string; overview: DiskOverview }
    }
    'disk.reveal': {
      input: { id: string }
      output: { ok: boolean }
    }
    'disk.openWorkbench': {
      input?: { tier?: CleanTier }
      output: { ok: boolean }
    }
  }
}
