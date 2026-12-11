// What "open with the system" may do with a file the plugin downloaded from
// Muse. Only plain media and documents are handed to the default app
// (`open <file>`); everything else is shown in Finder (`open -R <file>`)
// instead of being executed. A target must be a regular file: no symlinks,
// no `.app` bundles or other folders.
export const SAFE_OPEN_EXTENSIONS = Object.freeze(
  new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif', '.mp4', '.mov', '.m4v', '.webm', '.mp3', '.wav', '.m4a', '.txt', '.md', '.pdf'])
)

function extensionOf(path) {
  const name = String(path || '').split(/[\\/]/).pop() || ''
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot).toLowerCase() : ''
}

/**
 * Decides how a downloaded file may be opened.
 *   { action: 'open' }                      a safe media/document type, regular file
 *   { action: 'reveal', reason }            anything else that exists: show in Finder only
 *   { action: 'refuse', reason }            missing, a symlink, a folder or not a regular file
 * `stat` is the lstat result ({ isFile(), isDirectory(), isSymbolicLink() }) or null when missing.
 */
export function decideOpenAction(path, stat) {
  if (!stat) return { action: 'refuse', reason: '文件不存在' }
  if (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) return { action: 'refuse', reason: '不打开符号链接' }
  if (typeof stat.isDirectory === 'function' && stat.isDirectory()) return { action: 'refuse', reason: '目标是文件夹或 .app 包，不会打开' }
  if (typeof stat.isFile !== 'function' || !stat.isFile()) return { action: 'refuse', reason: '目标不是普通文件' }
  const ext = extensionOf(path)
  if (SAFE_OPEN_EXTENSIONS.has(ext)) return { action: 'open' }
  return {
    action: 'reveal',
    reason: `${ext || '无扩展名'} 不在可直接打开的媒体/文档白名单内，已改为在 Finder 中显示（不会执行）`,
  }
}
