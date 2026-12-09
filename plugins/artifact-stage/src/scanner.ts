import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, join, relative } from 'node:path'
import type { ArtifactItem, ArtifactKind, ArtifactScope } from './protocol'

const EXT_KIND_MAP: Record<string, ArtifactKind> = {
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.webp': 'image',
  '.gif': 'image',
  '.svg': 'image',
  '.mp4': 'video',
  '.mov': 'video',
  '.webm': 'video',
  '.m4v': 'video',
  '.html': 'html',
  '.htm': 'html',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.mp3': 'audio',
  '.wav': 'audio',
  '.m4a': 'audio',
  '.pdf': 'pdf',
}

const MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.m4v': 'video/mp4',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.pdf': 'application/pdf',
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.orca',
  '.next',
  '.nuxt',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  'coverage',
  'vendor',
  'frames',
  'qa_frames',
  'qa_frames_v2',
  '.system_generated',
  '.user_uploaded',
  'blobs',
])

const SKIP_FILES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'CLAUDE.md',
  'AGENTS.md',
  'SOUL.md',
  'MEMORY.md',
  'SKILL.md',
])

export function getArtifactKind(filePath: string): ArtifactKind | null {
  const ext = extname(filePath).toLowerCase()
  return EXT_KIND_MAP[ext] || null
}

export function getMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase()
  return MIME_MAP[ext] || 'application/octet-stream'
}

export function makeArtifactId(fullPath: string): string {
  return createHash('sha256').update(fullPath).digest('hex').slice(0, 16)
}

async function readMarkdownExcerpt(fullPath: string): Promise<string> {
  try {
    const fh = await open(fullPath, 'r')
    try {
      const buf = Buffer.alloc(640)
      const { bytesRead } = await fh.read(buf, 0, 640, 0)
      return buf
        .subarray(0, bytesRead)
        .toString('utf8')
        .replace(/^---[\s\S]*?---\s*/m, '')
        .replace(/[#>*`[\]()_~]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 140)
    } finally {
      await fh.close()
    }
  } catch {
    return ''
  }
}

async function collectDirArtifacts(
  rootPath: string,
  opts: {
    source: 'workspace' | 'session'
    sourceLabel: string
    maxDepth: number
    maxFiles: number
    ignoreNoiseNames?: boolean
  }
): Promise<ArtifactItem[]> {
  if (!rootPath || !existsSync(rootPath)) return []
  const found: ArtifactItem[] = []

  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > opts.maxDepth || found.length >= opts.maxFiles) return
    let entries: any[] = []
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (found.length >= opts.maxFiles) break
      const name = String(ent?.name || '')
      if (!name || name.startsWith('.')) continue
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue
        await walk(join(dir, name), depth + 1)
      } else if (ent.isFile()) {
        if (SKIP_FILES.has(name)) continue
        if (opts.ignoreNoiseNames && /^frame_\d+\.(jpg|png)$/i.test(name)) continue
        if (opts.ignoreNoiseNames && /-inline\.html$/i.test(name)) continue
        const kind = getArtifactKind(name)
        if (!kind) continue
        const fullPath = join(dir, name)
        try {
          const st = await stat(fullPath)
          if (st.size === 0 || st.size > 300 * 1024 * 1024) continue
          // Skip tiny 1-pixel or empty icon files inside workspaces
          if (opts.source === 'workspace' && kind === 'image' && st.size < 400) continue
          found.push({
            id: makeArtifactId(fullPath),
            name,
            ext: extname(name).toLowerCase(),
            kind,
            source: opts.source,
            sourceLabel: opts.sourceLabel,
            relPath: relative(rootPath, fullPath) || name,
            fullPath,
            size: st.size,
            mtimeMs: st.mtimeMs,
          })
        } catch {
          // ignore unreadable files
        }
      }
    }
  }

  await walk(rootPath, 0)
  return found
}

async function getDirActivityMtime(dir: string): Promise<number> {
  let best = 0
  try {
    const st = await stat(dir)
    best = Math.max(best, st.mtimeMs)
  } catch {
    return 0
  }
  const probes = [
    join(dir, 'scratch'),
    join(dir, '.system_generated', 'logs', 'transcript.jsonl'),
  ]
  for (const p of probes) {
    try {
      const st = await stat(p)
      best = Math.max(best, st.mtimeMs)
    } catch {}
  }
  return best
}

async function getNewestSubdirs(parentDir: string, limit: number, deepActivity = false): Promise<{ path: string; mtimeMs: number }[]> {
  if (!parentDir || !existsSync(parentDir)) return []
  try {
    const entries = await readdir(parentDir, { withFileTypes: true })
    const dirs: { path: string; mtimeMs: number }[] = []
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue
      const p = join(parentDir, ent.name)
      const mtimeMs = deepActivity ? await getDirActivityMtime(p) : await stat(p).then((s) => s.mtimeMs).catch(() => 0)
      if (mtimeMs > 0) dirs.push({ path: p, mtimeMs })
    }
    dirs.sort((a, b) => b.mtimeMs - a.mtimeMs)
    return dirs.slice(0, limit)
  } catch {
    return []
  }
}

export async function discoverSessionArtifactRoots(home: string = homedir()): Promise<{ path: string; label: string }[]> {
  const roots: { path: string; label: string }[] = []

  // 1. Orca native chat scratch folders (newest 12)
  const orcaScratchBase = join(home, 'Library', 'Application Support', 'orca', 'chat-scratch')
  for (const dir of await getNewestSubdirs(orcaScratchBase, 12)) {
    roots.push({ path: dir.path, label: '对话产物' })
  }

  // 2. Orca embedded agy-sessions brains: inspect ALL session dirs and rank conversations by real transcript/scratch activity
  const agySessBase = join(home, 'Library', 'Application Support', 'orca', 'agy-sessions')
  const agyBrains: { path: string; mtimeMs: number }[] = []
  for (const sessDir of await getNewestSubdirs(agySessBase, 30)) {
    const convs = await getNewestSubdirs(join(sessDir.path, 'brain'), 8, true)
    agyBrains.push(...convs)
  }
  agyBrains.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const conv of agyBrains.slice(0, 14)) {
    roots.push({ path: conv.path, label: 'AI 产物' })
  }

  // 3. Antigravity CLI & Desktop brain folders
  const cliBrainBase = join(home, '.gemini', 'antigravity-cli', 'brain')
  for (const conv of await getNewestSubdirs(cliBrainBase, 8, true)) {
    roots.push({ path: conv.path, label: 'AI 产物' })
  }
  const desktopBrainBase = join(home, '.gemini', 'antigravity', 'brain')
  for (const conv of await getNewestSubdirs(desktopBrainBase, 8, true)) {
    roots.push({ path: conv.path, label: 'AI 产物' })
  }

  return roots
}

async function discoverRecentTranscriptFiles(home: string = homedir()): Promise<string[]> {
  const found: { path: string; mtimeMs: number }[] = []

  // 1. Orca agy-sessions transcripts
  const agySessBase = join(home, 'Library', 'Application Support', 'orca', 'agy-sessions')
  for (const sessDir of await getNewestSubdirs(agySessBase, 30)) {
    const brainBase = join(sessDir.path, 'brain')
    for (const convDir of await getNewestSubdirs(brainBase, 8, false)) {
      const tp = join(convDir.path, '.system_generated', 'logs', 'transcript.jsonl')
      try {
        const st = await stat(tp)
        found.push({ path: tp, mtimeMs: st.mtimeMs })
      } catch {}
    }
  }

  // 2. Antigravity CLI & Desktop transcripts
  for (const base of [join(home, '.gemini', 'antigravity-cli', 'brain'), join(home, '.gemini', 'antigravity', 'brain')]) {
    for (const convDir of await getNewestSubdirs(base, 8, false)) {
      const tp = join(convDir.path, '.system_generated', 'logs', 'transcript.jsonl')
      try {
        const st = await stat(tp)
        found.push({ path: tp, mtimeMs: st.mtimeMs })
      } catch {}
    }
  }

  // 3. Claude Code JSONL transcripts
  const claudeProjects = join(home, '.claude', 'projects')
  for (const projDir of await getNewestSubdirs(claudeProjects, 8, false)) {
    try {
      const ents = await readdir(projDir.path, { withFileTypes: true })
      for (const ent of ents) {
        if (!ent.isFile() || !ent.name.endsWith('.jsonl')) continue
        const tp = join(projDir.path, ent.name)
        const st = await stat(tp).catch(() => null)
        if (st) found.push({ path: tp, mtimeMs: st.mtimeMs })
      }
    } catch {}
  }

  found.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return found.slice(0, 16).map((f) => f.path)
}

function isNoisyTranscriptPath(filePath: string, home: string): boolean {
  if (!filePath.startsWith(home)) return true
  if (
    filePath.includes('/node_modules/') ||
    filePath.includes('/.git/') ||
    filePath.includes('/.Trash/') ||
    filePath.includes('/Library/Caches/') ||
    filePath.includes('/.system_generated/') ||
    filePath.includes('/.user_uploaded/') ||
    filePath.includes('/.gemini/config/skills/') ||
    filePath.includes('/.agents/skills/') ||
    filePath.includes('/.orca/bots/') ||
    filePath.includes('/frames/') ||
    filePath.includes('/qa_frames')
  ) {
    return true
  }
  const name = basename(filePath)
  if (SKIP_FILES.has(name)) return true
  if (/^frame_\d+\.(jpg|png)$/i.test(name)) return true
  if (/^step_\d+_media_\d+\./i.test(name)) return true
  if (/-inline\.html$/i.test(name)) return true
  return false
}

export async function collectTranscriptArtifacts(transcriptFiles: string[], home: string = homedir()): Promise<ArtifactItem[]> {
  if (!transcriptFiles.length) return []
  const candidates = new Set<string>()
  const escapedHome = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pathRegex = new RegExp(
    `(?:file:\\/\\/)?(${escapedHome}\\/[^\\s"'<>\\\\\\x60)\\]}]+?\\.(?:mp4|mov|webm|m4v|png|jpg|jpeg|webp|gif|svg|html|htm|md|markdown|mp3|wav|m4a|pdf))`,
    'gi'
  )

  await Promise.all(
    transcriptFiles.map(async (tp) => {
      try {
        const st = await stat(tp)
        const maxTail = 180 * 1024
        const readLen = Math.min(st.size, maxTail)
        const start = Math.max(0, st.size - readLen)
        const fh = await open(tp, 'r')
        try {
          const buf = Buffer.alloc(readLen)
          const { bytesRead } = await fh.read(buf, 0, readLen, start)
          const raw = buf
            .subarray(0, bytesRead)
            .toString('utf8')
            .replace(/\\\//g, '/')
            .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))

          for (const m of raw.matchAll(pathRegex)) {
            let p = m[1]
            try {
              p = decodeURIComponent(p)
            } catch {}
            p = p.replace(/[.,;:!?]+$/, '')
            if (!isNoisyTranscriptPath(p, home)) candidates.add(p)
          }
        } finally {
          await fh.close()
        }
      } catch {
        // ignore unreadable transcript
      }
    })
  )

  const items: ArtifactItem[] = []
  await Promise.all(
    Array.from(candidates).map(async (fullPath) => {
      const kind = getArtifactKind(fullPath)
      if (!kind) return
      try {
        const st = await stat(fullPath)
        if (!st.isFile() || st.size === 0 || st.size > 500 * 1024 * 1024) return
        if (kind === 'image' && st.size < 400) return
        const relFromHome = relative(home, fullPath)
        items.push({
          id: makeArtifactId(fullPath),
          name: basename(fullPath),
          ext: extname(fullPath).toLowerCase(),
          kind,
          source: 'session',
          sourceLabel: '对话产出',
          relPath: relFromHome || basename(fullPath),
          fullPath,
          size: st.size,
          mtimeMs: st.mtimeMs,
        })
      } catch {
        // file no longer exists on disk
      }
    })
  )

  return items
}

export async function scanArtifacts(options: {
  workspacePath?: string | null
  workspaceName?: string | null
  scope: ArtifactScope
  limit: number
  extraSessionRoots?: { path: string; label: string }[]
  extraTranscriptFiles?: string[]
  homeDir?: string
}): Promise<ArtifactItem[]> {
  const home = options.homeDir || homedir()
  const allItems: ArtifactItem[] = []
  const wantWorkspace = options.scope === 'all' || options.scope === 'workspace'
  const wantSession = options.scope === 'all' || options.scope === 'session'

  const tasks: Promise<ArtifactItem[]>[] = []

  if (wantWorkspace && options.workspacePath && existsSync(options.workspacePath)) {
    tasks.push(
      collectDirArtifacts(options.workspacePath, {
        source: 'workspace',
        sourceLabel: options.workspaceName || basename(options.workspacePath) || '当前项目',
        maxDepth: 3,
        maxFiles: 120,
        ignoreNoiseNames: true,
      })
    )
  }

  if (wantSession) {
    const sessionRoots = options.extraSessionRoots ?? (await discoverSessionArtifactRoots(home))
    for (const r of sessionRoots) {
      tasks.push(
        collectDirArtifacts(r.path, {
          source: 'session',
          sourceLabel: r.label,
          maxDepth: 3,
          maxFiles: 60,
          ignoreNoiseNames: true,
        })
      )
    }
    const transcriptFiles =
      options.extraTranscriptFiles ??
      (options.extraSessionRoots ? [] : await discoverRecentTranscriptFiles(home))
    if (transcriptFiles.length) {
      tasks.push(collectTranscriptArtifacts(transcriptFiles, home))
    }
  }

  const results = await Promise.all(tasks)
  for (const batch of results) allItems.push(...batch)

  // Deduplicate by fullPath, and also collapse identical name+size duplicates (e.g. copied between brain/scratch and chat-scratch)
  const seenPath = new Set<string>()
  const seenSig = new Set<string>()
  allItems.sort((a, b) => b.mtimeMs - a.mtimeMs)

  const deduped: ArtifactItem[] = []
  for (const item of allItems) {
    if (seenPath.has(item.fullPath)) continue
    seenPath.add(item.fullPath)
    const sig = `${item.name}::${item.size}`
    if (seenSig.has(sig)) continue
    seenSig.add(sig)
    deduped.push(item)
  }

  // Prevent any single type (e.g. dozens of QA PNG screenshots) from starving videos/HTML/Markdown out of the top window
  const chosenIds = new Set<string>()
  const unique: ArtifactItem[] = []
  const perKindFloor: Record<string, number> = { video: 30, html: 25, markdown: 25, image: 40, audio: 10, pdf: 10 }
  const kindCounts: Record<string, number> = {}

  for (const item of deduped) {
    const floor = perKindFloor[item.kind] ?? 10
    const cur = kindCounts[item.kind] || 0
    if (cur < floor) {
      chosenIds.add(item.id)
      unique.push(item)
      kindCounts[item.kind] = cur + 1
    }
  }
  for (const item of deduped) {
    if (unique.length >= options.limit) break
    if (chosenIds.has(item.id)) continue
    chosenIds.add(item.id)
    unique.push(item)
  }
  unique.sort((a, b) => b.mtimeMs - a.mtimeMs)

  // Enrich markdown items with short plain-text excerpts (top 30)
  await Promise.all(
    unique
      .filter((i) => i.kind === 'markdown')
      .slice(0, 30)
      .map(async (item) => {
        item.excerpt = await readMarkdownExcerpt(item.fullPath)
      })
  )

  return unique
}
