import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4))

export function sleepSyncMs(ms) {
  const wait = Math.max(1, Math.floor(Number(ms) || 1))
  try {
    Atomics.wait(SLEEP_ARRAY, 0, 0, wait)
  } catch {
    const end = Date.now() + wait
    while (Date.now() < end) {
      // fallback busy wait
    }
  }
}

function isPidDead(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return false
  } catch (err) {
    return err?.code === 'ESRCH'
  }
}

/**
 * 跨模块通用同步文件排他锁：
 * - 基于 O_CREAT|O_EXCL (`wx`) 原子建锁文件，权限 0o600；
 * - 自动清理超过 staleMs 或持有进程已退出的残留锁；
 * - 结束后确保解锁。
 */
export function withFileLockSync(targetPath, fn, options = {}) {
  const absPath = path.resolve(targetPath)
  const lockPath = `${absPath}.lock`
  const maxAttempts = Number.isFinite(options.maxAttempts) ? Math.max(1, options.maxAttempts) : 25
  const staleMs = Number.isFinite(options.staleMs) ? Math.max(500, options.staleMs) : 10000
  const busyCode = typeof options.busyCode === 'string' && options.busyCode ? options.busyCode : 'FILE_LOCK_BUSY'
  const busyMessage =
    typeof options.busyMessage === 'string' && options.busyMessage
      ? options.busyMessage
      : '文件锁繁忙，请稍后重试'

  fs.mkdirSync(path.dirname(lockPath), { recursive: true })

  let acquired = false
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600)
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, time: Date.now() }), 'utf8')
      } catch (writeErr) {
        try {
          fs.closeSync(fd)
        } catch {
          // ignore
        }
        try {
          fs.unlinkSync(lockPath)
        } catch {
          // ignore
        }
        throw writeErr
      }
      fs.closeSync(fd)
      acquired = true
      break
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
      let cleared = false
      try {
        const st = fs.statSync(lockPath)
        let ownerPid = 0
        try {
          const meta = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
          ownerPid = Number(meta?.pid) || 0
        } catch {
          // 忽略锁文件解析失败
        }
        if (
          Date.now() - st.mtimeMs > staleMs ||
          (ownerPid > 0 && ownerPid !== process.pid && isPidDead(ownerPid))
        ) {
          fs.unlinkSync(lockPath)
          cleared = true
        }
      } catch (statErr) {
        if (statErr?.code === 'ENOENT') cleared = true
      }
      if (!cleared) {
        sleepSyncMs(15 * Math.min(attempt, 6))
      }
    }
  }

  if (!acquired) {
    const err = new Error(busyMessage)
    err.code = busyCode
    throw err
  }

  try {
    return fn()
  } finally {
    try {
      fs.unlinkSync(lockPath)
    } catch {
      // 忽略解锁异常
    }
  }
}

export function atomicReplaceFileSync(tmpPath, targetPath) {
  const retryCodes = new Set(['EPERM', 'EBUSY', 'EACCES'])
  let lastErr = null
  try {
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      try {
        fs.renameSync(tmpPath, targetPath)
        return
      } catch (err) {
        lastErr = err
        if (!retryCodes.has(err?.code)) {
          throw err
        }
        sleepSyncMs(15 * attempt)
      }
    }
    if (lastErr) throw lastErr
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // 忽略临时文件清理失败
    }
    throw err
  }
}

/**
 * 原子写入 UTF-8 文件（wx 建临时文件 + fsync + 容错 rename）。
 */
export function atomicWriteUtf8Sync(targetPath, content, options = {}) {
  const absPath = path.resolve(targetPath)
  const mode = Number.isInteger(options.mode) ? options.mode : 0o600
  fs.mkdirSync(path.dirname(absPath), { recursive: true })
  const tmpPath = `${absPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`
  const fd = fs.openSync(tmpPath, 'wx', mode)
  try {
    fs.writeFileSync(fd, String(content ?? ''), 'utf8')
    if (options.fsync !== false) {
      try {
        fs.fsyncSync(fd)
      } catch {
        // 部分虚拟文件系统不支持 fsync
      }
    }
  } catch (writeErr) {
    try {
      fs.closeSync(fd)
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // ignore
    }
    throw writeErr
  }
  fs.closeSync(fd)
  atomicReplaceFileSync(tmpPath, absPath)
}

const SENSITIVE_POSIX_PREFIXES = [
  '/etc',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/bin',
  '/sbin',
  '/usr',
  '/lib',
  '/lib64',
]

const SENSITIVE_WIN_RE = /^[a-z]:[\\/](?:windows|program files|program files \(x86\)|programdata)(?:[\\/]|$)/i

function isSubOrSamePath(target, base) {
  if (!target || !base) return false
  const t = process.platform === 'win32' ? target.toLowerCase() : target
  const b = process.platform === 'win32' ? base.toLowerCase() : base
  if (t === b) return true
  const sep = b.endsWith(path.sep) ? '' : path.sep
  return t.startsWith(`${b}${sep}`)
}

function expandHomeDir(rawDir) {
  const s = String(rawDir ?? '').trim()
  if (s === '~') return os.homedir()
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(os.homedir(), s.slice(2))
  }
  return s
}

function realpathNearestAncestor(absPath) {
  const trailing = []
  let cur = absPath
  while (true) {
    try {
      if (fs.existsSync(cur)) {
        const realCur = fs.realpathSync(cur)
        return trailing.length > 0 ? path.join(realCur, ...trailing.reverse()) : realCur
      }
    } catch {
      return absPath
    }
    const parent = path.dirname(cur)
    if (parent === cur) return absPath
    trailing.push(path.basename(cur))
    cur = parent
  }
}

/**
 * 校验用户通过 WebAPI 指定的 coldArchiveDir 是否安全：
 * - 先展开 `~/` 与 `normalizeDirPath` 保持一致；
 * - 向上回溯至最近存在祖先做 realpathSync，防止未建子目录经符号链接逃逸；
 * - 拒绝文件系统根目录、敏感系统目录及宿主活跃 sessions/ 原档目录。
 */
export function validateSafeArchiveDir(rawDir, { dshHome = '' } = {}) {
  const trimmed = typeof rawDir === 'string' ? rawDir.trim() : ''
  if (!trimmed) return { ok: true, normalized: '' }
  if (trimmed.includes('\0') || trimmed.length > 260) {
    return { ok: false, reason: 'invalid_archive_dir', error: '冷归档目录路径格式无效或过长' }
  }
  const expanded = expandHomeDir(trimmed)
  if (SENSITIVE_WIN_RE.test(expanded)) {
    return { ok: false, reason: 'restricted_archive_dir', error: '禁止将冷归档目录设置为系统敏感目录' }
  }
  const resolved = path.resolve(expanded)
  const parsedRoot = path.parse(resolved).root
  if (resolved === parsedRoot) {
    return { ok: false, reason: 'restricted_archive_dir', error: '禁止将冷归档目录设置为文件系统根目录' }
  }
  const real = realpathNearestAncestor(resolved)
  const realRoot = path.parse(real).root
  if (real === realRoot) {
    return { ok: false, reason: 'restricted_archive_dir', error: '禁止将冷归档目录设置为文件系统根目录' }
  }
  const checkTargets = real === resolved ? [resolved] : [resolved, real]
  const absHomes = []
  if (dshHome) {
    const resolvedHome = path.resolve(expandHomeDir(dshHome))
    absHomes.push(resolvedHome)
    const realHome = realpathNearestAncestor(resolvedHome)
    if (realHome !== resolvedHome) absHomes.push(realHome)
  }
  for (const candidate of checkTargets) {
    const posixNorm = candidate.replace(/\\/g, '/')
    if (SENSITIVE_WIN_RE.test(candidate)) {
      return { ok: false, reason: 'restricted_archive_dir', error: '禁止将冷归档目录设置为系统敏感目录' }
    }
    for (const prefix of SENSITIVE_POSIX_PREFIXES) {
      if (posixNorm === prefix || posixNorm.startsWith(`${prefix}/`)) {
        return { ok: false, reason: 'restricted_archive_dir', error: '禁止将冷归档目录设置为系统敏感目录' }
      }
    }
    for (const absHome of absHomes) {
      const directSessions = path.join(absHome, 'sessions')
      if (isSubOrSamePath(candidate, directSessions)) {
        return {
          ok: false,
          reason: 'host_sessions_dir_forbidden',
          error: '禁止将冷归档目录指向宿主 sessions 原档目录',
        }
      }
      const profilesRoot = path.join(absHome, 'profiles')
      if (isSubOrSamePath(candidate, profilesRoot)) {
        const rel = path.relative(profilesRoot, candidate).split(path.sep)
        if (rel.length >= 2 && rel[1] === 'sessions') {
          return {
            ok: false,
            reason: 'host_sessions_dir_forbidden',
            error: '禁止将冷归档目录指向宿主 profile sessions 原档目录',
          }
        }
      }
    }
  }
  return { ok: true, normalized: resolved }
}
