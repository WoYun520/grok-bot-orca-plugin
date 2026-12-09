import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, extname, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const SERVER_INFO = { name: 'disk-cleaner', version: '0.2.0' }
const PROTOCOL_VERSION = '2024-11-05'

async function mirrorMirasimDiskState(patchFn) {
  try {
    const stateFile = join(homedir(), '.mirasim', 'space-apps', 'state.json')
    if (!existsSync(stateFile)) return
    const raw = JSON.parse(await readFile(stateFile, 'utf8'))
    const ws = raw?.apps?.['disk-cleaner']?.workspace
    if (!ws || !existsSync(ws)) return
    const outDir = join(ws, 'app-data', 'disk-cleaner')
    const outPath = join(outDir, 'state.json')
    await mkdir(outDir, { recursive: true })
    let cur = {}
    if (existsSync(outPath)) {
      try { cur = JSON.parse(await readFile(outPath, 'utf8')) || {} } catch {}
    }
    const next = { ...cur, ...patchFn(cur), updatedAt: Date.now() }
    await writeFile(outPath, JSON.stringify(next, null, 2) + '\n', 'utf8')
  } catch {}
}

function makeId(fullPath) {
  return createHash('sha256').update(fullPath).digest('hex').slice(0, 16)
}

function formatGb(bytes) {
  const n = Number(bytes || 0)
  if (n <= 0) return '0 B'
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`
  if (n < 1024 ** 3) return `${(n / (1024 * 1024)).toFixed(1)} MB`
  return `${(n / 1024 ** 3).toFixed(2)} GB`
}

export function assertSafePath(targetPath, opts = {}) {
  const home = resolve(opts.homeDir || homedir())
  const tmp = resolve(opts.tmpDir || tmpdir())
  const p = resolve(targetPath)
  const forbiddenExact = new Set([
    '/', '/System', '/Applications', '/Library', '/Users', '/usr', '/bin', '/sbin', '/etc', '/var',
    home, tmp,
    join(home, 'Desktop'), join(home, 'Documents'), join(home, 'Downloads'),
    join(home, 'Movies'), join(home, 'Pictures'), join(home, 'Music'),
    join(home, 'Library'), join(home, 'Library', 'Application Support'), join(home, 'Library', 'Caches'),
    join(home, '.ssh'), join(home, '.gnupg'), join(home, '.config'), join(home, '.orca'), join(home, '.mirasim'),
  ])
  if (forbiddenExact.has(p)) throw new Error(`安全拦截：禁止清理受保护路径 (${p})`)
  for (const pre of [join(home, '.ssh') + '/', join(home, '.gnupg') + '/', join(home, '.orca') + '/', join(home, '.mirasim') + '/']) {
    if (p.startsWith(pre)) throw new Error(`安全拦截：禁止清理核心配置目录 (${p})`)
  }
  if (!p.startsWith(home + '/') && !p.startsWith(tmp + '/')) {
    throw new Error(`安全拦截：路径不在当前用户目录或临时目录内 (${p})`)
  }
}

async function getDiskOverview() {
  const candidates = process.platform === 'darwin' ? ['/System/Volumes/Data', '/'] : ['/']
  for (const mount of candidates) {
    try {
      const { stdout } = await execFileAsync('df', ['-k', mount], { timeout: 4000 })
      const lines = stdout.trim().split('\n')
      if (lines.length < 2) continue
      const cols = lines[lines.length - 1].trim().split(/\s+/)
      const totalKb = Number(cols[1] || 0)
      const usedKb = Number(cols[2] || 0)
      const availKb = Number(cols[3] || 0)
      const dfPct = Number(String(cols[4] || '').replace('%', ''))
      if (totalKb > 0) {
        const totalBytes = totalKb * 1024
        const availBytes = availKb * 1024
        const usedPct = Number.isFinite(dfPct) && dfPct > 0 ? dfPct : Math.round(((totalBytes - availBytes) / totalBytes) * 100)
        return {
          totalBytes,
          usedBytes: usedKb * 1024,
          availBytes,
          usedPct,
          totalHuman: formatGb(totalBytes),
          availHuman: formatGb(availBytes),
          mountPoint: mount,
          scannedAt: Date.now(),
        }
      }
    } catch {}
  }
  return { totalBytes: 0, usedBytes: 0, availBytes: 0, usedPct: 0, totalHuman: '0 B', availHuman: '0 B', mountPoint: '/', scannedAt: Date.now() }
}

function measureDirBytes(dirPath, timeoutMs = 8000) {
  if (!existsSync(dirPath)) return Promise.resolve(0)
  return new Promise((res) => {
    execFile('du', ['-sk', dirPath], { timeout: timeoutMs }, (_err, stdout) => {
      const m = String(stdout || '').trim().match(/^(\d+)\s+/)
      res(m ? Number(m[1]) * 1024 : 0)
    })
  })
}

async function runPool(list, concurrency, fn) {
  const out = new Array(list.length)
  let i = 0
  async function worker() {
    while (i < list.length) {
      const idx = i++
      out[idx] = await fn(list[idx])
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, () => worker()))
  return out
}

async function scanStorage(opts = {}) {
  const home = opts.homeDir || homedir()
  const tmp = opts.tmpDir || tmpdir()
  const includeLarge = opts.includeLargeFiles !== false
  const minStatic = opts.minStaticBytesOverride ?? 2 * 1024 * 1024

  const staticTargets = [
    { tier: 'safe', cat: 'browser-cache', name: 'Google Chrome 缓存', path: join(home, 'Library', 'Caches', 'Google', 'Chrome'), cleanContentsOnly: true, allowPermanent: true },
    { tier: 'safe', cat: 'browser-cache', name: 'Playwright 缓存', path: join(home, 'Library', 'Caches', 'ms-playwright'), cleanContentsOnly: true, allowPermanent: true },
    { tier: 'safe', cat: 'dev-cache', name: 'Homebrew 缓存', path: join(home, 'Library', 'Caches', 'Homebrew'), cleanContentsOnly: true, allowPermanent: true },
    { tier: 'safe', cat: 'dev-cache', name: 'npm 包缓存', path: join(home, '.npm', '_cacache'), cleanContentsOnly: true, allowPermanent: true },
    { tier: 'safe', cat: 'dev-cache', name: 'pnpm 全局缓存', path: join(home, 'Library', 'pnpm', 'store'), cleanContentsOnly: true, allowPermanent: true },
    { tier: 'safe', cat: 'dev-cache', name: 'Bun 缓存', path: join(home, '.bun', 'install', 'cache'), cleanContentsOnly: true, allowPermanent: true },
    { tier: 'safe', cat: 'dev-cache', name: 'Python pip 缓存', path: join(home, 'Library', 'Caches', 'pip'), cleanContentsOnly: true, allowPermanent: true },
    { tier: 'safe', cat: 'dev-cache', name: 'Python uv 缓存', path: join(home, '.cache', 'uv'), cleanContentsOnly: true, allowPermanent: true },
    { tier: 'safe', cat: 'dev-cache', name: 'Xcode 编译缓存', path: join(home, 'Library', 'Developer', 'Xcode', 'DerivedData'), cleanContentsOnly: true, allowPermanent: true },
    { tier: 'safe', cat: 'app-tmp', name: '应用运行日志', path: join(home, 'Library', 'Logs'), cleanContentsOnly: true, allowPermanent: true },
    { tier: 'safe', cat: 'app-tmp', name: '插件临时缩略图缓存', path: join(tmp, 'orca-artifact-stage-thumbs'), cleanContentsOnly: true, allowPermanent: true },
    { tier: 'safe', cat: 'app-tmp', name: 'Muse 插件临时缓存', path: join(tmp, 'orca-muse-browser-media'), cleanContentsOnly: true, allowPermanent: true },
    { tier: 'review', cat: 'ai-models', name: 'Ollama 本地大模型库', path: join(home, '.ollama', 'models'), cleanContentsOnly: true, allowPermanent: false },
    { tier: 'review', cat: 'ai-models', name: 'HuggingFace 模型缓存', path: join(home, '.cache', 'huggingface'), cleanContentsOnly: true, allowPermanent: false },
    { tier: 'review', cat: 'ai-models', name: 'iOS 模拟器缓存', path: join(home, 'Library', 'Developer', 'CoreSimulator', 'Caches'), cleanContentsOnly: true, allowPermanent: false },
  ].filter((t) => existsSync(t.path))

  const [overview, measuredStatic] = await Promise.all([
    getDiskOverview(),
    runPool(staticTargets, 3, async (t) => {
      const sizeBytes = await measureDirBytes(t.path, 8000)
      if (sizeBytes < minStatic) return null
      return {
        id: makeId(t.path),
        tier: t.tier,
        category: t.cat,
        name: t.name,
        fullPath: t.path,
        sizeBytes,
        sizeHuman: formatGb(sizeBytes),
        isDir: true,
        cleanContentsOnly: t.cleanContentsOnly,
        allowPermanent: t.allowPermanent,
      }
    }),
  ])

  const items = measuredStatic.filter(Boolean)

  // Downloads installers (.dmg/.pkg/.iso)
  const dlDir = join(home, 'Downloads')
  if (existsSync(dlDir)) {
    const ents = await readdir(dlDir, { withFileTypes: true }).catch(() => [])
    for (const ent of ents) {
      if (!ent.isFile() || ent.name.startsWith('.')) continue
      const ext = extname(ent.name).toLowerCase()
      if (!['.dmg', '.pkg', '.iso', '.xip'].includes(ext)) continue
      const fullPath = join(dlDir, ent.name)
      const st = await stat(fullPath).catch(() => null)
      if (!st || st.size < 1024 * 1024) continue
      items.push({
        id: makeId(fullPath),
        tier: 'review',
        category: 'downloads-junk',
        name: ent.name,
        fullPath,
        sizeBytes: st.size,
        sizeHuman: formatGb(st.size),
        isDir: false,
        cleanContentsOnly: false,
        allowPermanent: false,
      })
    }
  }

  // Optional large files (>= 50 MB)
  if (includeLarge) {
    const minLarge = opts.minLargeFileBytes ?? 50 * 1024 * 1024
    const roots = [join(home, 'Downloads'), join(home, 'Movies'), join(home, 'Desktop')].filter((p) => existsSync(p))
    const largeFound = []
    let visited = 0
    async function walk(dir, depth) {
      if (depth > 3 || visited > 15000) return
      const ents = await readdir(dir, { withFileTypes: true }).catch(() => [])
      for (const ent of ents) {
        if (++visited > 15000) break
        if (!ent.name || ent.name.startsWith('.')) continue
        const p = join(dir, ent.name)
        if (ent.isDirectory()) {
          if (['node_modules', '.git', 'Library'].includes(ent.name) || ent.name.endsWith('.app')) continue
          await walk(p, depth + 1)
        } else if (ent.isFile()) {
          const st = await stat(p).catch(() => null)
          if (st && st.size >= minLarge) {
            largeFound.push({
              id: makeId(p),
              tier: 'large',
              category: 'large-files',
              name: ent.name,
              fullPath: p,
              relPath: relative(home, p),
              sizeBytes: st.size,
              sizeHuman: formatGb(st.size),
              isDir: false,
              cleanContentsOnly: false,
              allowPermanent: false,
            })
          }
        }
      }
    }
    for (const r of roots) await walk(r, 0)
    largeFound.sort((a, b) => b.sizeBytes - a.sizeBytes)
    const seen = new Set(items.map((x) => x.id))
    for (const lf of largeFound.slice(0, 25)) {
      if (!seen.has(lf.id)) items.push(lf)
    }
  }

  items.sort((a, b) => b.sizeBytes - a.sizeBytes)
  const totals = { safeBytes: 0, reviewBytes: 0, largeBytes: 0 }
  for (const it of items) {
    if (it.tier === 'safe') totals.safeBytes += it.sizeBytes
    else if (it.tier === 'review') totals.reviewBytes += it.sizeBytes
    else totals.largeBytes += it.sizeBytes
  }
  return {
    overview,
    totals: {
      safeHuman: formatGb(totals.safeBytes),
      reviewHuman: formatGb(totals.reviewBytes),
      largeHuman: formatGb(totals.largeBytes),
      ...totals,
    },
    items,
  }
}

async function moveToTrash(targetPath, opts = {}) {
  assertSafePath(targetPath, opts)
  if (!existsSync(targetPath)) return
  if (opts.trashDirOverride || process.platform !== 'darwin') {
    const trashDir = opts.trashDirOverride || join(opts.homeDir || homedir(), '.Trash')
    await mkdir(trashDir, { recursive: true })
    await rename(targetPath, join(trashDir, `${Date.now()}-${basename(targetPath)}`))
    return
  }
  const script = `on run argv\n  set targetPath to item 1 of argv\n  tell application "Finder" to delete (POSIX file targetPath as alias)\nend run`
  try {
    await execFileAsync('osascript', ['-e', script, '--', targetPath], { timeout: 20000 })
  } catch {
    const trashDir = join(opts.homeDir || homedir(), '.Trash')
    await mkdir(trashDir, { recursive: true })
    await rename(targetPath, join(trashDir, `${Date.now()}-${basename(targetPath)}`))
  }
}

export const TOOLS = [
  {
    name: 'disk_overview',
    description: '读取本机磁盘总容量、已用空间、剩余可用空间与使用率百分比（纯只读）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'disk_scan',
    description: '按三档安全级别（safe 纯缓存 / review 建议确认 / large 大文件）扫描本机可清理项并返回每项 ID 与体积（纯只读，不会删除任何文件）。',
    inputSchema: {
      type: 'object',
      properties: {
        includeLargeFiles: { type: 'boolean', description: '是否同时扫描 >= 50MB 的大文件，默认 true' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'disk_clean',
    description: '安全清理指定 ID 的扫描项（必须先调 disk_scan 获取 ID）。默认将项目移入 macOS 废纸篓（随时可还原）；仅当用户明确同意且仅针对 safe 纯缓存项时，才可设 permanentSafeOnly=true 直接释放。',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: '要清理的项目 ID 列表（来自 disk_scan）' },
        permanentSafeOnly: { type: 'boolean', description: '可选：仅对 safe 纯缓存直接清理（跳过废纸篓），默认 false' },
      },
      required: ['ids'],
      additionalProperties: false,
    },
  },
  {
    name: 'disk_reveal',
    description: '在 Finder 中定位并高亮显示某个已扫描到的文件或目录（纯只读）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '项目 ID（来自 disk_scan）' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
]

export function createMcpHandler(opts = {}) {
  const registry = new Map()
  const mirror = opts.disableMirasimMirror || opts.homeDir ? async () => {} : mirrorMirasimDiskState

  return async function handleToolCall(name, args = {}) {
    if (name === 'disk_overview') {
      const ov = await getDiskOverview()
      await mirror(() => ({ overview: ov }))
      return { content: [{ type: 'text', text: JSON.stringify(ov, null, 2) }], isError: false }
    }

    if (name === 'disk_scan') {
      const res = await scanStorage({ ...opts, includeLargeFiles: args.includeLargeFiles !== false })
      registry.clear()
      for (const it of res.items) registry.set(it.id, it)
      await mirror(() => ({ overview: res.overview, totals: res.totals, items: res.items }))
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], isError: false }
    }

    if (name === 'disk_clean') {
      const ids = Array.isArray(args.ids) ? args.ids.map(String) : []
      if (!ids.length) {
        return { content: [{ type: 'text', text: 'ids 不能为空，请先调用 disk_scan 获取可清理项 ID' }], isError: true }
      }
      const permanentSafeOnly = Boolean(args.permanentSafeOnly)
      let cleanedCount = 0
      let freedBytes = 0
      const cleanedIds = []
      const errors = []

      for (const id of ids) {
        const item = registry.get(id)
        if (!item) {
          errors.push({ id, reason: '未在本次扫描列表中找到该 ID（请先调 disk_scan）' })
          continue
        }
        try {
          assertSafePath(item.fullPath, opts)
          const directRm = permanentSafeOnly && item.tier === 'safe' && item.allowPermanent
          if (item.cleanContentsOnly && item.isDir && existsSync(item.fullPath)) {
            const ents = await readdir(item.fullPath).catch(() => [])
            for (const childName of ents) {
              const child = join(item.fullPath, childName)
              assertSafePath(child, opts)
              const lst = await lstat(child).catch(() => null)
              if (!lst) continue
              if (directRm) await rm(child, { recursive: true, force: true })
              else await moveToTrash(child, opts)
            }
          } else if (existsSync(item.fullPath)) {
            await moveToTrash(item.fullPath, opts)
          }
          cleanedCount += 1
          freedBytes += item.sizeBytes
          cleanedIds.push(id)
          registry.delete(id)
        } catch (err) {
          errors.push({ id, name: item.name, reason: String(err?.message || err) })
        }
      }

      const overview = await getDiskOverview()
      await mirror((cur) => {
        const rmSet = new Set(cleanedIds)
        const nextItems = Array.isArray(cur.items) ? cur.items.filter((x) => !rmSet.has(x.id)) : []
        const t = { safeBytes: 0, reviewBytes: 0, largeBytes: 0 }
        for (const it of nextItems) {
          if (it.tier === 'safe') t.safeBytes += it.sizeBytes
          else if (it.tier === 'review') t.reviewBytes += it.sizeBytes
          else t.largeBytes += it.sizeBytes
        }
        return {
          overview,
          items: nextItems,
          totals: { ...t, safeHuman: formatGb(t.safeBytes), reviewHuman: formatGb(t.reviewBytes), largeHuman: formatGb(t.largeBytes) },
          lastClean: { cleanedCount, freedBytes, freedHuman: formatGb(freedBytes), at: Date.now() },
        }
      })
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: errors.length === 0,
            cleanedCount,
            freedBytes,
            freedHuman: formatGb(freedBytes),
            errors,
            overview,
          }, null, 2),
        }],
        isError: errors.length > 0 && cleanedCount === 0,
      }
    }

    if (name === 'disk_reveal') {
      const item = registry.get(String(args.id || ''))
      if (!item || !existsSync(item.fullPath)) {
        return { content: [{ type: 'text', text: '未找到该文件，请先调用 disk_scan' }], isError: true }
      }
      if (process.platform === 'darwin') {
        await execFileAsync('open', ['-R', item.fullPath], { timeout: 6000 })
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, path: item.fullPath }) }], isError: false }
    }

    return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true }
  }
}

export function startStdioServer(opts = {}) {
  const handleToolCall = createMcpHandler(opts)
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n')

  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try { msg = JSON.parse(trimmed) } catch { return }
    const id = msg?.id
    const method = msg?.method
    if (method === 'initialize') {
      send({ jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO } })
      return
    }
    if (method === 'notifications/initialized' || id === undefined) return
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
      return
    }
    if (method === 'tools/call') {
      try {
        const res = await handleToolCall(msg.params?.name, msg.params?.arguments || {})
        send({ jsonrpc: '2.0', id, result: res })
      } catch (err) {
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: String(err?.message || err) }], isError: true } })
      }
      return
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
  })
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startStdioServer()
}
