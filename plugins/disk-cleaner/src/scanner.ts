import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, extname, join, relative } from 'node:path'
import { promisify } from 'node:util'
import type { CleanCategorySummary, CleanItem, CleanTier, DiskOverview } from './protocol'

const execFileAsync = promisify(execFile)

export function makeCleanId(fullPath: string): string {
  return createHash('sha256').update(fullPath).digest('hex').slice(0, 16)
}

export async function getDiskOverview(targetMount?: string): Promise<DiskOverview> {
  const candidates = targetMount
    ? [targetMount]
    : process.platform === 'darwin'
      ? ['/System/Volumes/Data', '/']
      : ['/']

  for (const mount of candidates) {
    try {
      const { stdout } = await execFileAsync('df', ['-k', mount], { timeout: 4000 })
      const lines = stdout.trim().split('\n')
      if (lines.length < 2) continue
      const cols = lines[lines.length - 1].trim().split(/\s+/)
      // Filesystem 1024-blocks Used Available Capacity ... Mounted on
      const totalKb = Number(cols[1] || 0)
      const usedKb = Number(cols[2] || 0)
      const availKb = Number(cols[3] || 0)
      const capStr = String(cols[4] || '').replace('%', '')
      if (totalKb > 0) {
        const totalBytes = totalKb * 1024
        const availBytes = availKb * 1024
        // On APFS, Used + Avail can be slightly less than Total due to purgeable/VM/other volumes;
        // compute usedPct from (total - avail) / total or df's Capacity for accurate free-space urgency
        const computedPct = Math.min(100, Math.max(0, Math.round(((totalBytes - availBytes) / totalBytes) * 100)))
        const dfPct = Number(capStr)
        const usedPct = Number.isFinite(dfPct) && dfPct > 0 ? dfPct : computedPct
        return {
          totalBytes,
          usedBytes: usedKb * 1024,
          availBytes,
          usedPct,
          mountPoint: mount,
          scannedAt: Date.now(),
        }
      }
    } catch {}
  }

  return {
    totalBytes: 0,
    usedBytes: 0,
    availBytes: 0,
    usedPct: 0,
    mountPoint: '/',
    scannedAt: Date.now(),
  }
}

/**
 * Fast macOS-friendly directory size via `du -sk`.
 * Parses stdout even when `du` exits 1 due to a nested macOS TCC permission error.
 */
export async function measureDirBytes(dirPath: string, timeoutMs = 8000): Promise<number> {
  if (!existsSync(dirPath)) return 0
  return new Promise((resolve) => {
    execFile('du', ['-sk', dirPath], { timeout: timeoutMs }, (_err, stdout) => {
      const m = String(stdout || '').trim().match(/^(\d+)\s+/)
      if (m) {
        resolve(Number(m[1]) * 1024)
        return
      }
      resolve(0)
    })
  })
}

async function runPool<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let nextIdx = 0
  async function worker() {
    while (nextIdx < items.length) {
      const idx = nextIdx++
      results[idx] = await fn(items[idx])
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker())
  await Promise.all(workers)
  return results
}

interface StaticTargetDef {
  categoryId: string
  categoryName: string
  categoryDesc: string
  tier: CleanTier
  name: string
  subtitle: string
  path: string
  cleanContentsOnly: boolean
  allowPermanent: boolean
  tag: string
  minBytes?: number
}

function buildStaticTargets(home: string, tmp: string): StaticTargetDef[] {
  return [
    // 🟢 SAFE: pure caches & temporary files (100% rebuildable)
    {
      categoryId: 'browser-cache',
      categoryName: '浏览器缓存',
      categoryDesc: '网页图片、脚本与视频缓存，清理后不影响登录与书签',
      tier: 'safe',
      name: 'Google Chrome 缓存',
      subtitle: '~/Library/Caches/Google/Chrome',
      path: join(home, 'Library', 'Caches', 'Google', 'Chrome'),
      cleanContentsOnly: true,
      allowPermanent: true,
      tag: '纯缓存',
      minBytes: 5 * 1024 * 1024,
    },
    {
      categoryId: 'browser-cache',
      categoryName: '浏览器缓存',
      categoryDesc: '网页图片、脚本与视频缓存，清理后不影响登录与书签',
      tier: 'safe',
      name: 'Playwright / Puppeteer 缓存',
      subtitle: '~/Library/Caches/ms-playwright',
      path: join(home, 'Library', 'Caches', 'ms-playwright'),
      cleanContentsOnly: true,
      allowPermanent: true,
      tag: '纯缓存',
      minBytes: 10 * 1024 * 1024,
    },
    {
      categoryId: 'dev-cache',
      categoryName: '开发包管理缓存',
      categoryDesc: 'Homebrew / npm / pnpm / pip / uv 下载缓存，下次装包自动恢复',
      tier: 'safe',
      name: 'Homebrew 安装包缓存',
      subtitle: '~/Library/Caches/Homebrew',
      path: join(home, 'Library', 'Caches', 'Homebrew'),
      cleanContentsOnly: true,
      allowPermanent: true,
      tag: '纯缓存',
      minBytes: 5 * 1024 * 1024,
    },
    {
      categoryId: 'dev-cache',
      categoryName: '开发包管理缓存',
      categoryDesc: 'Homebrew / npm / pnpm / pip / uv 下载缓存，下次装包自动恢复',
      tier: 'safe',
      name: 'npm 包缓存',
      subtitle: '~/.npm/_cacache',
      path: join(home, '.npm', '_cacache'),
      cleanContentsOnly: true,
      allowPermanent: true,
      tag: '纯缓存',
      minBytes: 5 * 1024 * 1024,
    },
    {
      categoryId: 'dev-cache',
      categoryName: '开发包管理缓存',
      categoryDesc: 'Homebrew / npm / pnpm / pip / uv 下载缓存，下次装包自动恢复',
      tier: 'safe',
      name: 'pnpm 全局包缓存',
      subtitle: '~/Library/pnpm/store',
      path: join(home, 'Library', 'pnpm', 'store'),
      cleanContentsOnly: true,
      allowPermanent: true,
      tag: '纯缓存',
      minBytes: 5 * 1024 * 1024,
    },
    {
      categoryId: 'dev-cache',
      categoryName: '开发包管理缓存',
      categoryDesc: 'Homebrew / npm / pnpm / pip / uv 下载缓存，下次装包自动恢复',
      tier: 'safe',
      name: 'Bun 安装缓存',
      subtitle: '~/.bun/install/cache',
      path: join(home, '.bun', 'install', 'cache'),
      cleanContentsOnly: true,
      allowPermanent: true,
      tag: '纯缓存',
      minBytes: 5 * 1024 * 1024,
    },
    {
      categoryId: 'dev-cache',
      categoryName: '开发包管理缓存',
      categoryDesc: 'Homebrew / npm / pnpm / pip / uv 下载缓存，下次装包自动恢复',
      tier: 'safe',
      name: 'Python pip 缓存',
      subtitle: '~/Library/Caches/pip',
      path: join(home, 'Library', 'Caches', 'pip'),
      cleanContentsOnly: true,
      allowPermanent: true,
      tag: '纯缓存',
      minBytes: 5 * 1024 * 1024,
    },
    {
      categoryId: 'dev-cache',
      categoryName: '开发包管理缓存',
      categoryDesc: 'Homebrew / npm / pnpm / pip / uv 下载缓存，下次装包自动恢复',
      tier: 'safe',
      name: 'Python uv 缓存',
      subtitle: '~/.cache/uv',
      path: join(home, '.cache', 'uv'),
      cleanContentsOnly: true,
      allowPermanent: true,
      tag: '纯缓存',
      minBytes: 5 * 1024 * 1024,
    },
    {
      categoryId: 'dev-cache',
      categoryName: '开发包管理缓存',
      categoryDesc: 'Homebrew / npm / pnpm / pip / uv 下载缓存，下次装包自动恢复',
      tier: 'safe',
      name: 'Xcode 编译缓存 (DerivedData)',
      subtitle: '~/Library/Developer/Xcode/DerivedData',
      path: join(home, 'Library', 'Developer', 'Xcode', 'DerivedData'),
      cleanContentsOnly: true,
      allowPermanent: true,
      tag: '纯缓存',
      minBytes: 10 * 1024 * 1024,
    },
    {
      categoryId: 'app-tmp',
      categoryName: '应用日志与插件临时缓存',
      categoryDesc: '运行日志与媒体缩略图/转码临时文件，清完自动重新生成',
      tier: 'safe',
      name: '应用运行日志',
      subtitle: '~/Library/Logs',
      path: join(home, 'Library', 'Logs'),
      cleanContentsOnly: true,
      allowPermanent: true,
      tag: '日志',
      minBytes: 2 * 1024 * 1024,
    },
    {
      categoryId: 'app-tmp',
      categoryName: '应用日志与插件临时缓存',
      categoryDesc: '运行日志与媒体缩略图/转码临时文件，清完自动重新生成',
      tier: 'safe',
      name: '产物预览台缩略图缓存',
      subtitle: '临时目录 / orca-artifact-stage-thumbs',
      path: join(tmp, 'orca-artifact-stage-thumbs'),
      cleanContentsOnly: true,
      allowPermanent: true,
      tag: '临时缓存',
      minBytes: 1 * 1024 * 1024,
    },
    {
      categoryId: 'app-tmp',
      categoryName: '应用日志与插件临时缓存',
      categoryDesc: '运行日志与媒体缩略图/转码临时文件，清完自动重新生成',
      tier: 'safe',
      name: 'Muse 插件媒体临时缓存',
      subtitle: '临时目录 / orca-muse-browser-media',
      path: join(tmp, 'orca-muse-browser-media'),
      cleanContentsOnly: true,
      allowPermanent: true,
      tag: '临时缓存',
      minBytes: 1 * 1024 * 1024,
    },
    {
      categoryId: 'app-tmp',
      categoryName: '应用日志与插件临时缓存',
      categoryDesc: '运行日志与媒体缩略图/转码临时文件，清完自动重新生成',
      tier: 'safe',
      name: 'Grok Bot 剪贴板临时截图',
      subtitle: '临时目录 / orca-grok-bot-paste',
      path: join(tmp, 'orca-grok-bot-paste'),
      cleanContentsOnly: true,
      allowPermanent: true,
      tag: '临时缓存',
      minBytes: 512 * 1024,
    },

    // 🟡 REVIEW: big caches/models that are easy to re-download but worth confirming first
    {
      categoryId: 'ai-models',
      categoryName: '本地 AI 模型与权重',
      categoryDesc: 'Ollama / HuggingFace 本地模型文件，常占几十 GB，不用可清理',
      tier: 'review',
      name: 'Ollama 本地大模型库',
      subtitle: '~/.ollama/models（清完后可用 ollama pull 重下）',
      path: join(home, '.ollama', 'models'),
      cleanContentsOnly: true,
      allowPermanent: false,
      tag: '大模型',
      minBytes: 20 * 1024 * 1024,
    },
    {
      categoryId: 'ai-models',
      categoryName: '本地 AI 模型与权重',
      categoryDesc: 'Ollama / HuggingFace 本地模型文件，常占几十 GB，不用可清理',
      tier: 'review',
      name: 'HuggingFace 模型缓存',
      subtitle: '~/.cache/huggingface',
      path: join(home, '.cache', 'huggingface'),
      cleanContentsOnly: true,
      allowPermanent: false,
      tag: '大模型',
      minBytes: 20 * 1024 * 1024,
    },
    {
      categoryId: 'ai-models',
      categoryName: '本地 AI 模型与权重',
      categoryDesc: 'Ollama / HuggingFace 本地模型文件，常占几十 GB，不用可清理',
      tier: 'review',
      name: 'ModelScope / Torch 模型缓存',
      subtitle: '~/.cache/modelscope',
      path: join(home, '.cache', 'modelscope'),
      cleanContentsOnly: true,
      allowPermanent: false,
      tag: '大模型',
      minBytes: 20 * 1024 * 1024,
    },
    {
      categoryId: 'ai-models',
      categoryName: '本地 AI 模型与权重',
      categoryDesc: 'Ollama / HuggingFace 本地模型文件，常占几十 GB，不用可清理',
      tier: 'review',
      name: 'iOS 模拟器缓存',
      subtitle: '~/Library/Developer/CoreSimulator/Caches',
      path: join(home, 'Library', 'Developer', 'CoreSimulator', 'Caches'),
      cleanContentsOnly: true,
      allowPermanent: false,
      tag: '模拟器',
      minBytes: 20 * 1024 * 1024,
    },
  ]
}

async function scanDownloadInstallers(home: string): Promise<CleanItem[]> {
  const dlDir = join(home, 'Downloads')
  if (!existsSync(dlDir)) return []
  const items: CleanItem[] = []
  const installerExts = new Set(['.dmg', '.pkg', '.iso', '.xip'])
  const archiveExts = new Set(['.zip', '.gz', '.tgz', '.tar', '.7z', '.rar'])

  try {
    const ents = await readdir(dlDir, { withFileTypes: true })
    for (const ent of ents) {
      if (!ent.isFile() || ent.name.startsWith('.')) continue
      const ext = extname(ent.name).toLowerCase()
      const isInstaller = installerExts.has(ext)
      const isArchive = archiveExts.has(ext)
      if (!isInstaller && !isArchive) continue
      const fullPath = join(dlDir, ent.name)
      try {
        const st = await stat(fullPath)
        if (isArchive && st.size < 20 * 1024 * 1024) continue
        if (st.size < 1024 * 1024) continue
        items.push({
          id: makeCleanId(fullPath),
          tier: 'review',
          categoryId: 'downloads-junk',
          categoryName: '下载目录安装包与压缩包',
          name: ent.name,
          subtitle: '~/Downloads/' + ent.name,
          fullPath,
          sizeBytes: st.size,
          mtimeMs: st.mtimeMs,
          isDir: false,
          cleanContentsOnly: false,
          allowPermanent: false,
          tag: isInstaller ? '安装包' : '压缩包',
        })
      } catch {}
    }
  } catch {}

  items.sort((a, b) => b.sizeBytes - a.sizeBytes)
  return items.slice(0, 20)
}

async function scanStaleBuildDirs(home: string, staleDays = 14): Promise<CleanItem[]> {
  const roots = [
    join(home, 'Projects'),
    join(home, 'orca', 'workspaces'),
    home,
  ].filter((p) => existsSync(p))

  const targetNames = new Set(['node_modules', '.next', 'dist', 'build', 'target'])
  const skipWalk = new Set(['Library', 'Applications', 'Movies', 'Pictures', 'Music', '.git', '.Trash', '.cache', '.ollama', '.gemini', '.orca', '.npm', '.bun'])
  const foundPaths = new Set<string>()
  const cutoffMs = Date.now() - staleDays * 24 * 60 * 60 * 1000

  async function walk(dir: string, depth: number, maxDepth: number): Promise<void> {
    if (depth > maxDepth || foundPaths.size >= 30) return
    let ents: any[] = []
    try {
      ents = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of ents) {
      if (foundPaths.size >= 30) break
      if (!ent.isDirectory()) continue
      const name = String(ent.name || '')
      if (!name || skipWalk.has(name)) continue
      const full = join(dir, name)
      if (targetNames.has(name)) {
        // Verify parent has a package.json or Cargo.toml so we don't touch random folders named "build"
        const hasManifest =
          existsSync(join(dir, 'package.json')) ||
          existsSync(join(dir, 'Cargo.toml')) ||
          existsSync(join(dir, 'pyproject.toml'))
        if (hasManifest) {
          try {
            const st = await stat(full)
            if (st.mtimeMs <= cutoffMs) foundPaths.add(full)
          } catch {}
        }
        continue
      }
      if (name.startsWith('.')) continue
      await walk(full, depth + 1, maxDepth)
    }
  }

  for (const r of roots) {
    await walk(r, 0, r === home ? 2 : 3)
  }

  const measured = await runPool(Array.from(foundPaths), 3, async (fullPath): Promise<CleanItem | null> => {
    const sizeBytes = await measureDirBytes(fullPath, 6000)
    if (sizeBytes < 20 * 1024 * 1024) return null
    const st = await stat(fullPath).catch(() => null)
    const rel = relative(home, fullPath)
    return {
      id: makeCleanId(fullPath),
      tier: 'review',
      categoryId: 'stale-builds',
      categoryName: '沉睡项目依赖与构建产物',
      name: rel,
      subtitle: `超过 ${staleDays} 天未变动，重跑安装/构建即可恢复`,
      fullPath,
      sizeBytes,
      mtimeMs: st?.mtimeMs || 0,
      isDir: true,
      cleanContentsOnly: false,
      allowPermanent: false,
      tag: basename(fullPath) === 'node_modules' ? '沉睡依赖' : '构建产物',
    }
  })

  return measured
    .filter((x): x is CleanItem => Boolean(x))
    .sort((a, b) => b.sizeBytes - a.sizeBytes)
    .slice(0, 15)
}

function tagForFile(name: string): string {
  const ext = extname(name).toLowerCase()
  if (['.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v'].includes(ext)) return '视频'
  if (['.dmg', '.pkg', '.iso', '.xip', '.app'].includes(ext)) return '安装包'
  if (['.zip', '.tar', '.gz', '.tgz', '.7z', '.rar'].includes(ext)) return '压缩包'
  if (['.gguf', '.safetensors', '.bin', '.ckpt', '.pt', '.pth', '.onnx'].includes(ext)) return '模型'
  if (['.png', '.jpg', '.jpeg', '.psd', '.tif', '.tiff', '.heic'].includes(ext)) return '大图'
  return '大文件'
}

async function scanLargeFiles(home: string, minBytes = 50 * 1024 * 1024): Promise<CleanItem[]> {
  const roots = [
    join(home, 'Downloads'),
    join(home, 'Movies'),
    join(home, 'Desktop'),
    join(home, 'Documents'),
    join(home, 'Projects'),
  ].filter((p) => existsSync(p))

  const skipDirs = new Set([
    'node_modules',
    '.git',
    '.Trash',
    'Library',
    '.venv',
    'venv',
    '__pycache__',
    '.next',
    'dist',
    'build',
  ])
  const found: CleanItem[] = []
  let visited = 0
  const maxVisited = 25000

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 4 || visited >= maxVisited) return
    let ents: any[] = []
    try {
      ents = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of ents) {
      if (visited >= maxVisited) break
      visited += 1
      const name = String(ent.name || '')
      if (!name || name.startsWith('.')) continue
      const fullPath = join(dir, name)
      if (ent.isDirectory()) {
        if (skipDirs.has(name) || name.endsWith('.app') || name.endsWith('.photoslibrary')) continue
        await walk(fullPath, depth + 1)
      } else if (ent.isFile()) {
        try {
          const st = await stat(fullPath)
          if (st.size >= minBytes) {
            const rel = relative(home, fullPath)
            found.push({
              id: makeCleanId(fullPath),
              tier: 'large',
              categoryId: 'large-files',
              categoryName: '本机大文件 Top 40',
              name,
              subtitle: '~/' + rel,
              fullPath,
              sizeBytes: st.size,
              mtimeMs: st.mtimeMs,
              isDir: false,
              cleanContentsOnly: false,
              allowPermanent: false,
              tag: tagForFile(name),
            })
          }
        } catch {}
      }
    }
  }

  for (const r of roots) {
    await walk(r, 0)
  }

  found.sort((a, b) => b.sizeBytes - a.sizeBytes)
  return found.slice(0, 40)
}

export interface ScanStorageOptions {
  homeDir?: string
  tmpDir?: string
  includeLargeFiles?: boolean
  minLargeFileBytes?: number
  staleBuildDays?: number
  minStaticBytesOverride?: number
  overviewProvider?: () => Promise<DiskOverview>
}

export async function scanLocalStorage(options: ScanStorageOptions = {}): Promise<{
  overview: DiskOverview
  categories: CleanCategorySummary[]
  items: CleanItem[]
  totals: { safeBytes: number; reviewBytes: number; largeBytes: number }
  durationMs: number
}> {
  const startedAt = Date.now()
  const home = options.homeDir || homedir()
  const tmp = options.tmpDir || tmpdir()

  const overviewPromise = options.overviewProvider ? options.overviewProvider() : getDiskOverview()

  // 1. Measure static safe + review targets with concurrency 3 so SSD stays responsive
  const staticDefs = buildStaticTargets(home, tmp).filter((t) => existsSync(t.path))
  const staticItemsRaw = await runPool(staticDefs, 3, async (def): Promise<CleanItem | null> => {
    const sizeBytes = await measureDirBytes(def.path, 8000)
    const minBytes = options.minStaticBytesOverride ?? def.minBytes ?? 1024 * 1024
    if (sizeBytes < minBytes) return null
    const st = await stat(def.path).catch(() => null)
    return {
      id: makeCleanId(def.path),
      tier: def.tier,
      categoryId: def.categoryId,
      categoryName: def.categoryName,
      name: def.name,
      subtitle: def.subtitle,
      fullPath: def.path,
      sizeBytes,
      mtimeMs: st?.mtimeMs || Date.now(),
      isDir: true,
      cleanContentsOnly: def.cleanContentsOnly,
      allowPermanent: def.allowPermanent,
      tag: def.tag,
    }
  })

  // 2. Scan downloads installers, stale node_modules/builds, and large files in parallel
  const [overview, dlItems, staleBuildItems, largeItems] = await Promise.all([
    overviewPromise,
    scanDownloadInstallers(home),
    scanStaleBuildDirs(home, options.staleBuildDays ?? 14),
    options.includeLargeFiles === false
      ? Promise.resolve([])
      : scanLargeFiles(home, options.minLargeFileBytes ?? 50 * 1024 * 1024),
  ])

  const allItems: CleanItem[] = [
    ...staticItemsRaw.filter((x): x is CleanItem => Boolean(x)),
    ...dlItems,
    ...staleBuildItems,
    ...largeItems,
  ]

  // Deduplicate by id (prefer review/safe over large if an installer appears in both)
  const seen = new Set<string>()
  const deduped: CleanItem[] = []
  for (const it of allItems) {
    if (seen.has(it.id)) continue
    seen.add(it.id)
    deduped.push(it)
  }

  deduped.sort((a, b) => {
    const tierOrder = { safe: 0, review: 1, large: 2 }
    if (tierOrder[a.tier] !== tierOrder[b.tier]) return tierOrder[a.tier] - tierOrder[b.tier]
    return b.sizeBytes - a.sizeBytes
  })

  const catMeta: Record<string, { tier: CleanTier; name: string; desc: string }> = {
    'browser-cache': { tier: 'safe', name: '浏览器缓存', desc: '网页与脚本缓存，清理后不影响登录与书签' },
    'dev-cache': { tier: 'safe', name: '开发包管理缓存', desc: 'Homebrew / npm / pnpm / pip / uv / Xcode 缓存，随时自动恢复' },
    'app-tmp': { tier: 'safe', name: '应用日志与插件临时缓存', desc: '运行日志与媒体缩略图临时文件' },
    'ai-models': { tier: 'review', name: '本地 AI 模型与模拟器', desc: 'Ollama / HuggingFace 模型等超大体积目录' },
    'downloads-junk': { tier: 'review', name: '下载目录安装包与压缩包', desc: '装完软件后残留的 .dmg / .pkg / 大压缩包' },
    'stale-builds': { tier: 'review', name: '沉睡项目依赖与构建产物', desc: '超过 14 天未变动的 node_modules 与构建目录' },
    'large-files': { tier: 'large', name: '本机大文件 Top 40', desc: '超过 50 MB 的单个大文件，逐个查看后手动决定' },
  }

  const catMap = new Map<string, CleanCategorySummary>()
  const totals = { safeBytes: 0, reviewBytes: 0, largeBytes: 0 }

  for (const item of deduped) {
    if (item.tier === 'safe') totals.safeBytes += item.sizeBytes
    else if (item.tier === 'review') totals.reviewBytes += item.sizeBytes
    else totals.largeBytes += item.sizeBytes

    const existing = catMap.get(item.categoryId)
    if (existing) {
      existing.totalBytes += item.sizeBytes
      existing.itemCount += 1
    } else {
      const m = catMeta[item.categoryId] || { tier: item.tier, name: item.categoryName, desc: '' }
      catMap.set(item.categoryId, {
        id: item.categoryId,
        tier: m.tier,
        name: m.name,
        description: m.desc,
        totalBytes: item.sizeBytes,
        itemCount: 1,
      })
    }
  }

  const categories = Array.from(catMap.values()).sort((a, b) => b.totalBytes - a.totalBytes)

  return {
    overview,
    categories,
    items: deduped,
    totals,
    durationMs: Date.now() - startedAt,
  }
}
