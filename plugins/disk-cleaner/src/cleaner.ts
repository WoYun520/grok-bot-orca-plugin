import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { CleanItem } from './protocol'

const execFileAsync = promisify(execFile)

/**
 * Hard safety guard: prevents ever touching system roots, user top-level personal dirs,
 * credentials, SSH keys, or Orca bot configs.
 */
export function assertSafeCleanPath(targetPath: string, opts?: { homeDir?: string; tmpDir?: string }): void {
  const home = resolve(opts?.homeDir || homedir())
  const tmp = resolve(opts?.tmpDir || tmpdir())
  const p = resolve(targetPath)

  const forbiddenExact = new Set([
    '/',
    '/System',
    '/Applications',
    '/Library',
    '/Users',
    '/usr',
    '/bin',
    '/sbin',
    '/etc',
    '/var',
    home,
    tmp,
    join(home, 'Desktop'),
    join(home, 'Documents'),
    join(home, 'Downloads'),
    join(home, 'Movies'),
    join(home, 'Pictures'),
    join(home, 'Music'),
    join(home, 'Library'),
    join(home, 'Library', 'Application Support'),
    join(home, 'Library', 'Caches'),
    join(home, '.ssh'),
    join(home, '.gnupg'),
    join(home, '.config'),
    join(home, '.orca'),
  ])

  if (forbiddenExact.has(p)) {
    throw new Error(`安全拦截：禁止直接清理受保护路径 (${p})`)
  }

  const forbiddenPrefixes = [
    join(home, '.ssh') + '/',
    join(home, '.gnupg') + '/',
    join(home, '.orca') + '/',
  ]
  for (const pre of forbiddenPrefixes) {
    if (p.startsWith(pre)) {
      throw new Error(`安全拦截：禁止清理核心配置目录 (${p})`)
    }
  }

  const insideHome = p.startsWith(home + '/')
  const insideTmp = p.startsWith(tmp + '/')
  if (!insideHome && !insideTmp) {
    throw new Error(`安全拦截：路径不在当前用户目录或临时目录内 (${p})`)
  }
}

export async function movePathToTrash(
  targetPath: string,
  opts?: { homeDir?: string; tmpDir?: string; trashDirOverride?: string }
): Promise<void> {
  assertSafeCleanPath(targetPath, opts)
  if (!existsSync(targetPath)) return

  // In unit tests or non-macOS environments, move to a sandbox trash folder cleanly
  if (opts?.trashDirOverride || process.platform !== 'darwin') {
    const trashDir = opts?.trashDirOverride || join(opts?.homeDir || homedir(), '.Trash')
    await mkdir(trashDir, { recursive: true })
    const dest = join(trashDir, `${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${basename(targetPath)}`)
    await rename(targetPath, dest)
    return
  }

  // On macOS, Finder's `delete POSIX file` moves items into native Trash with full Put Back support & TCC handling
  const script = `on run argv\n  set targetPath to item 1 of argv\n  tell application "Finder" to delete (POSIX file targetPath as alias)\nend run`
  try {
    await execFileAsync('osascript', ['-e', script, '--', targetPath], { timeout: 20000 })
    return
  } catch {
    // Fallback if Finder alias fails (e.g. hidden dotfolder or symlink): rename into ~/.Trash directly
    const trashDir = join(opts?.homeDir || homedir(), '.Trash')
    await mkdir(trashDir, { recursive: true })
    const dest = join(trashDir, `${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${basename(targetPath)}`)
    await rename(targetPath, dest)
  }
}

export async function cleanSingleItem(
  item: CleanItem,
  opts: {
    permanentSafeOnly?: boolean
    homeDir?: string
    tmpDir?: string
    trashDirOverride?: string
  } = {}
): Promise<{ ok: boolean; mode: 'trash' | 'permanent'; error?: string }> {
  try {
    assertSafeCleanPath(item.fullPath, opts)
    if (!existsSync(item.fullPath)) return { ok: true, mode: 'trash' }

    const allowDirectRm = Boolean(opts.permanentSafeOnly && item.tier === 'safe' && item.allowPermanent)

    if (item.cleanContentsOnly && item.isDir) {
      const ents = await readdir(item.fullPath).catch(() => [])
      for (const name of ents) {
        const child = join(item.fullPath, name)
        assertSafeCleanPath(child, opts)
        const lst = await lstat(child).catch(() => null)
        if (!lst) continue
        if (allowDirectRm) {
          await rm(child, { recursive: true, force: true })
        } else {
          await movePathToTrash(child, opts)
        }
      }
      return { ok: true, mode: allowDirectRm ? 'permanent' : 'trash' }
    }

    // For files or whole removable dirs (e.g. stale node_modules, .dmg installers, large files):
    // ALWAYS move to Trash (never rm -rf directly!)
    await movePathToTrash(item.fullPath, opts)
    return { ok: true, mode: 'trash' }
  } catch (err: any) {
    return { ok: false, mode: 'trash', error: String(err?.message || err || '清理失败') }
  }
}

export async function emptyMacTrash(): Promise<{ ok: boolean; error?: string }> {
  if (process.platform !== 'darwin') {
    return { ok: false, error: '当前系统不支持一键清空 Finder 废纸篓' }
  }
  try {
    await execFileAsync('osascript', ['-e', 'tell application "Finder" to empty trash'], { timeout: 60000 })
    return { ok: true }
  } catch (err: any) {
    return { ok: false, error: String(err?.stderr || err?.message || '清空废纸篓失败，可手动在访达中清空') }
  }
}
