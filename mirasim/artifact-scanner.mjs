import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, join, relative } from 'node:path'

const EXT_KIND_MAP = {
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

const MIME_MAP = {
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
  'node_modules', '.git', '.orca', '.mirasim', '.next', '.nuxt', '.cache',
  '.venv', 'venv', '__pycache__', 'dist', 'build', 'coverage', 'vendor',
  'frames', 'qa_frames', 'qa_frames_v2', '.system_generated', '.user_uploaded', 'blobs',
  'app-data', 'apps',
])

const SKIP_FILES = new Set([
  'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock',
  'CLAUDE.md', 'AGENTS.md', 'SOUL.md', 'MEMORY.md', 'SKILL.md',
])

export function getArtifactKind(filePath) {
  return EXT_KIND_MAP[extname(filePath).toLowerCase()] || null
}

export function getMimeType(filePath) {
  return MIME_MAP[extname(filePath).toLowerCase()] || 'application/octet-stream'
}

export function makeArtifactId(fullPath) {
  return createHash('sha256').update(fullPath).digest('hex').slice(0, 16)
}

async function readMarkdownExcerpt(fullPath) {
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

async function collectDirArtifacts(rootPath, opts) {
  if (!rootPath || !existsSync(rootPath)) return []
  const found = []

  async function walk(dir, depth) {
    if (depth > opts.maxDepth || found.length >= opts.maxFiles) return
    let entries = []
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
          if (kind === 'image' && st.size < 400) continue
          found.push({
            id: makeArtifactId(fullPath),
            name,
            ext: extname(name).toLowerCase(),
            kind,
            source: opts.source,
            sourceLabel: opts.sourceLabel,
            relPath: relative(opts.baseHome || rootPath, fullPath) || name,
            fullPath,
            size: st.size,
            mtimeMs: st.mtimeMs,
          })
        } catch {}
      }
    }
  }

  await walk(rootPath, 0)
  return found
}

async function getDirActivityMtime(dir) {
  let best = 0
  try {
    const st = await stat(dir)
    best = Math.max(best, st.mtimeMs)
  } catch {
    return 0
  }
  for (const p of [join(dir, 'scratch'), join(dir, '.system_generated', 'logs', 'transcript.jsonl')]) {
    try {
      const st = await stat(p)
      best = Math.max(best, st.mtimeMs)
    } catch {}
  }
  return best
}

async function getNewestSubdirs(parentDir, limit, deepActivity = false) {
  if (!parentDir || !existsSync(parentDir)) return []
  try {
    const entries = await readdir(parentDir, { withFileTypes: true })
    const dirs = []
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

async function discoverSessionArtifactRoots(home) {
  const roots = []

  const orcaScratchBase = join(home, 'Library', 'Application Support', 'orca', 'chat-scratch')
  for (const dir of await getNewestSubdirs(orcaScratchBase, 12)) {
    roots.push({ path: dir.path, label: '对话产物' })
  }

  const agySessBase = join(home, 'Library', 'Application Support', 'orca', 'agy-sessions')
  const agyBrains = []
  for (const sessDir of await getNewestSubdirs(agySessBase, 30)) {
    const convs = await getNewestSubdirs(join(sessDir.path, 'brain'), 8, true)
    agyBrains.push(...convs)
  }
  agyBrains.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const conv of agyBrains.slice(0, 14)) {
    roots.push({ path: conv.path, label: 'AI 产物' })
  }

  for (const base of [join(home, '.gemini', 'antigravity-cli', 'brain'), join(home, '.gemini', 'antigravity', 'brain')]) {
    for (const conv of await getNewestSubdirs(base, 8, true)) {
      roots.push({ path: conv.path, label: 'AI 产物' })
    }
  }

  // Common local export dirs (videos / Muse downloads)
  const dlVideo = join(home, 'Downloads', '视频')
  if (existsSync(dlVideo)) roots.push({ path: dlVideo, label: '视频导出' })
  const dlMuse = join(home, 'Downloads', 'Muse')
  if (existsSync(dlMuse)) roots.push({ path: dlMuse, label: 'Muse 文件' })

  return roots
}

async function discoverRecentTranscriptFiles(home) {
  const found = []

  const agySessBase = join(home, 'Library', 'Application Support', 'orca', 'agy-sessions')
  for (const sessDir of await getNewestSubdirs(agySessBase, 30)) {
    const brainBase = join(sessDir.path, 'brain')
    for (const convDir of await getNewestSubdirs(brainBase, 8, false)) {
      const tp = join(convDir.path, '.system_generated', 'logs', 'transcript.jsonl')
      const st = await stat(tp).catch(() => null)
      if (st) found.push({ path: tp, mtimeMs: st.mtimeMs })
    }
  }

  for (const base of [join(home, '.gemini', 'antigravity-cli', 'brain'), join(home, '.gemini', 'antigravity', 'brain')]) {
    for (const convDir of await getNewestSubdirs(base, 8, false)) {
      const tp = join(convDir.path, '.system_generated', 'logs', 'transcript.jsonl')
      const st = await stat(tp).catch(() => null)
      if (st) found.push({ path: tp, mtimeMs: st.mtimeMs })
    }
  }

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

function isNoisyTranscriptPath(filePath, home) {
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
    filePath.includes('/qa_frames') ||
    filePath.includes('/app-data/')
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

async function collectTranscriptArtifacts(transcriptFiles, home) {
  if (!transcriptFiles.length) return []
  const candidates = new Set()
  const escapedHome = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pathRegex = new RegExp(
    `(?:file:\\/\\/)?(${escapedHome}\\/[^\\s"'<>\\\\\\x60)\\]}]+?\\.(?:mp4|mov|webm|m4v|png|jpg|jpeg|webp|gif|svg|html|htm|md|markdown|mp3|wav|m4a|pdf))`,
    'gi'
  )

  await Promise.all(
    transcriptFiles.map(async (tp) => {
      try {
        const st = await stat(tp)
        const readLen = Math.min(st.size, 180 * 1024)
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
            try { p = decodeURIComponent(p) } catch {}
            p = p.replace(/[.,;:!?]+$/, '')
            if (!isNoisyTranscriptPath(p, home)) candidates.add(p)
          }
        } finally {
          await fh.close()
        }
      } catch {}
    })
  )

  const items = []
  await Promise.all(
    Array.from(candidates).map(async (fullPath) => {
      const kind = getArtifactKind(fullPath)
      if (!kind) return
      try {
        const st = await stat(fullPath)
        if (!st.isFile() || st.size === 0 || st.size > 500 * 1024 * 1024) return
        if (kind === 'image' && st.size < 400) return
        items.push({
          id: makeArtifactId(fullPath),
          name: basename(fullPath),
          ext: extname(fullPath).toLowerCase(),
          kind,
          source: 'session',
          sourceLabel: '对话产出',
          relPath: relative(home, fullPath) || basename(fullPath),
          fullPath,
          size: st.size,
          mtimeMs: st.mtimeMs,
        })
      } catch {}
    })
  )
  return items
}

export async function scanAllArtifacts({ workspacePath = null, limit = 120, homeDir = homedir() } = {}) {
  const tasks = []

  if (workspacePath && existsSync(workspacePath)) {
    tasks.push(
      collectDirArtifacts(workspacePath, {
        source: 'workspace',
        sourceLabel: '空间产物',
        maxDepth: 3,
        maxFiles: 80,
        ignoreNoiseNames: true,
        baseHome: workspacePath,
      })
    )
  }

  const sessionRoots = await discoverSessionArtifactRoots(homeDir)
  for (const r of sessionRoots) {
    tasks.push(
      collectDirArtifacts(r.path, {
        source: 'session',
        sourceLabel: r.label,
        maxDepth: 3,
        maxFiles: 50,
        ignoreNoiseNames: true,
        baseHome: homeDir,
      })
    )
  }

  const transcripts = await discoverRecentTranscriptFiles(homeDir)
  if (transcripts.length) {
    tasks.push(collectTranscriptArtifacts(transcripts, homeDir))
  }

  const results = await Promise.all(tasks)
  const allItems = results.flat()
  allItems.sort((a, b) => b.mtimeMs - a.mtimeMs)

  const seenPath = new Set()
  const seenSig = new Set()
  const deduped = []
  for (const item of allItems) {
    if (seenPath.has(item.fullPath)) continue
    seenPath.add(item.fullPath)
    const sig = `${item.name}::${item.size}`
    if (seenSig.has(sig)) continue
    seenSig.add(sig)
    deduped.push(item)
  }

  const chosenIds = new Set()
  const unique = []
  const perKindFloor = { video: 30, html: 25, markdown: 25, image: 40, audio: 8, pdf: 8 }
  const kindCounts = {}
  for (const item of deduped) {
    const floor = perKindFloor[item.kind] ?? 8
    const cur = kindCounts[item.kind] || 0
    if (cur < floor) {
      chosenIds.add(item.id)
      unique.push(item)
      kindCounts[item.kind] = cur + 1
    }
  }
  for (const item of deduped) {
    if (unique.length >= limit) break
    if (chosenIds.has(item.id)) continue
    chosenIds.add(item.id)
    unique.push(item)
  }
  unique.sort((a, b) => b.mtimeMs - a.mtimeMs)

  await Promise.all(
    unique
      .filter((i) => i.kind === 'markdown')
      .slice(0, 25)
      .map(async (item) => {
        item.excerpt = await readMarkdownExcerpt(item.fullPath)
      })
  )

  return unique
}
