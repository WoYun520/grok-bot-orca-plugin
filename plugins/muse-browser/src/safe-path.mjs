// Where `muse_read_file` may write on this machine: only inside the dedicated
// download folder (<downloadDir>/Muse). A caller may pick a file name or a
// sub-path under it, nothing else. Every check runs on resolved paths and on
// the real (symlink-free) location, so neither `..`, an absolute path, a NUL
// byte, nor a symlink planted inside the folder can steer the write outside.
//
// Writes are atomic: the bytes go to an exclusively created temp file in the
// verified folder (O_EXCL | O_NOFOLLOW, mode 0600) and are then renamed over
// the target, so an existing hard link, FIFO or device at the target path is
// never opened or truncated. The ancestors are re-checked right before the
// write; a race between that check and the rename is the residual window.
import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'

const MAX_SAVE_PATH_CHARS = 512
// Names that are devices, alternate data streams or ambiguous on Windows, and
// characters no download file name needs. Applied on every platform so the
// rules are the same everywhere.
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(\..*)?$/i
const BAD_NAME_CHARS = /[<>:"|?*\u0000-\u001f\u007f]/
const BAD_NAME_CHARS_ALL = /[<>:"|?*\u0000-\u001f\u007f]/g

function refuse(code, message) {
  return Object.assign(new Error(message), { code })
}

function isInside(base, target) {
  const rel = relative(base, target)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/** A safe file name from an untrusted one: no separators, no NUL, no `..`, never empty. */
export function sanitizeFileName(raw, fallback = 'muse-file') {
  let name = basename(String(raw || '').replace(/\0/g, '')).replace(BAD_NAME_CHARS_ALL, '').replace(/[. ]+$/, '')
  if (!name || name === '.' || name === '..' || RESERVED_NAME.test(name)) return fallback
  return name
}

function checkComponent(part) {
  if (!part || part === '.' || part === '..') throw refuse('PATH_TRAVERSAL', 'savePath must not contain "." or ".." segments')
  if (BAD_NAME_CHARS.test(part)) throw refuse('BAD_NAME', `path segment "${part}" contains a character that is not allowed`)
  if (/[. ]$/.test(part)) throw refuse('BAD_NAME', `path segment "${part}" must not end with a dot or a space`)
  if (RESERVED_NAME.test(part)) throw refuse('BAD_NAME', `"${part}" is a reserved device name`)
}

/**
 * Walks every existing component of `target` below `baseDir`: each must be a
 * real directory (no symlink), and must resolve inside the real base. The
 * last component may not exist yet; if it does it must be a regular file.
 * Returns the target expressed under the real base.
 */
async function verifyInside(baseDir, target) {
  const lexicalBase = resolve(baseDir)
  // The Muse folder itself must be a real directory. Its parent (the configured
  // download folder) may legitimately be a symlink, e.g. to an external disk.
  const baseSt = await lstat(lexicalBase)
  if (baseSt.isSymbolicLink()) throw refuse('SYMLINK', `${lexicalBase} is a symbolic link`)
  if (!baseSt.isDirectory()) throw refuse('NOT_A_DIRECTORY', `${lexicalBase} is not a directory`)
  const realBase = resolve(await realpath(dirname(lexicalBase)), basename(lexicalBase))
  // The target may be expressed under either spelling of the base (a first
  // check returns the real one); the walk uses the spelling it came in with.
  const base = isInside(lexicalBase, target) ? lexicalBase : isInside(realBase, target) ? realBase : null
  if (!base) throw refuse('OUTSIDE_SAVE_DIR', `savePath must stay inside ${baseDir}`)
  const parts = relative(base, target).split(sep)
  // Every component is checked by name first, including ones that do not exist yet.
  for (const part of parts) checkComponent(part)
  let walk = base
  for (let i = 0; i < parts.length; i++) {
    walk = resolve(walk, parts[i])
    let st
    try {
      st = await lstat(walk)
    } catch (err) {
      if (err?.code === 'ENOENT') break // the rest does not exist yet; mkdir creates it
      throw err
    }
    if (st.isSymbolicLink()) throw refuse('SYMLINK', `${walk} is a symbolic link`)
    if (i < parts.length - 1) {
      if (!st.isDirectory()) throw refuse('NOT_A_DIRECTORY', `${walk} is not a directory`)
      const real = await realpath(walk)
      if (!isInside(realBase, real)) throw refuse('OUTSIDE_SAVE_DIR', `${walk} resolves outside ${baseDir}`)
    } else if (st.isDirectory()) {
      throw refuse('IS_DIRECTORY', `${walk} is a directory`)
    } else if (!st.isFile()) {
      throw refuse('NOT_A_FILE', `${walk} exists and is not a regular file`)
    }
  }
  return resolve(realBase, relative(base, target))
}

/**
 * Resolves the file `muse_read_file` writes. `requested` is the caller's
 * savePath (optional); `defaultName` is used when it is absent. Returns the
 * absolute path under `baseDir`. Throws { code } on anything else:
 *   NUL_BYTE, TOO_LONG, PATH_TRAVERSAL, BAD_NAME, OUTSIDE_SAVE_DIR, SYMLINK,
 *   IS_DIRECTORY, NOT_A_DIRECTORY, NOT_A_FILE.
 */
export async function resolveSafeSavePath({ baseDir, requested, defaultName }) {
  if (!baseDir || !isAbsolute(baseDir)) throw refuse('BAD_BASE', 'save folder must be absolute')
  const raw = requested === undefined || requested === null ? '' : String(requested)
  if (raw.includes('\0')) throw refuse('NUL_BYTE', 'savePath contains a NUL byte')
  if (raw.length > MAX_SAVE_PATH_CHARS) throw refuse('TOO_LONG', 'savePath is too long')

  let target
  if (!raw.trim()) {
    target = resolve(baseDir, sanitizeFileName(defaultName))
  } else {
    const trimmed = raw.trim()
    if (trimmed.replace(/\\/g, '/').split('/').some((part) => part === '..')) {
      throw refuse('PATH_TRAVERSAL', 'savePath must not contain ".." segments')
    }
    target = isAbsolute(trimmed) ? resolve(trimmed) : resolve(baseDir, trimmed)
  }
  if (!isInside(resolve(baseDir), target)) throw refuse('OUTSIDE_SAVE_DIR', `savePath must stay inside ${baseDir}`)
  await mkdir(baseDir, { recursive: true })
  return verifyInside(baseDir, target)
}

/**
 * Writes `data` to `filePath` atomically and without ever opening the target
 * path itself: an exclusively created temp file (0600, O_NOFOLLOW) next to it
 * is renamed into place. With `baseDir`, the ancestors are verified again
 * (as resolveSafeSavePath does) immediately before the write. The parent
 * folder is created when missing.
 */
export async function writeFileAtomically(filePath, data, { baseDir } = {}) {
  let target = resolve(filePath)
  if (baseDir) target = await verifyInside(baseDir, target)
  const dir = dirname(target)
  await mkdir(dir, { recursive: true })
  const existing = await lstat(target).catch(() => null)
  if (existing) {
    if (existing.isSymbolicLink()) throw refuse('SYMLINK', `${target} is a symbolic link`)
    if (!existing.isFile()) throw refuse('NOT_A_FILE', `${target} exists and is not a regular file`)
  }
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
  const tmp = resolve(dir, `.${basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}.part`)
  let fh = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600)
  // Whatever fails after the temp file exists (disk full, close, rename), the
  // partial file is removed.
  try {
    await fh.writeFile(data)
    await fh.close()
    fh = null
    await rename(tmp, target)
  } catch (err) {
    if (fh) await fh.close().catch(() => {})
    await rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}
