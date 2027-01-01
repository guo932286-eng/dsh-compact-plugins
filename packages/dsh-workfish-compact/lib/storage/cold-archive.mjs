import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { normalizeDirPath, normalizeSid } from './config.mjs'
import { atomicWriteUtf8Sync, withFileLockSync } from './file-lock.mjs'
import { isSafeIdentifier } from '../contracts/host-compat.mjs'
import { extractEventText, parseSummaryHeaderRange, redactSensitiveText } from '../core/planner.mjs'

export const ARCHIVE_ID_RE = /^arc-[A-Za-z0-9_-]{4,80}$/
const INDEX_FILE_NAME = 'index.json'
const MAX_READ_CHARS = 12000

export function safeSessionArchiveDirName(sessionId) {
  const norm = normalizeSid(sessionId)
  if (!isSafeIdentifier(norm)) return ''
  const cleaned = norm.replace(/[^A-Za-z0-9._-]/g, '_')
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.includes('..')) {
    return ''
  }
  return cleaned.slice(0, 120)
}

export function isValidArchiveId(archiveId) {
  return typeof archiveId === 'string' && ARCHIVE_ID_RE.test(archiveId.trim())
}

function resolveSafeArchiveFileSync(sessionDir, item) {
  try {
    if (!item || !isValidArchiveId(item.archiveId)) return null
    const fp = path.join(sessionDir, `${item.archiveId.trim()}.md`)
    const st = fs.lstatSync(fp)
    if (!st.isFile() || st.isSymbolicLink()) return null
    const realDir = fs.realpathSync(sessionDir)
    const realFp = fs.realpathSync(fp)
    if (!realFp.startsWith(realDir + path.sep)) return null
    return fp
  } catch {
    return null
  }
}

export function resolveColdArchiveRoot(defaultRootDir, config = {}) {
  const custom = typeof config?.coldArchiveDir === 'string' ? config.coldArchiveDir.trim() : ''
  if (custom) {
    const norm = normalizeDirPath(custom)
    if (norm) return norm
  }
  return defaultRootDir
}

export function resolveSessionArchiveDir(rootDir, sessionId) {
  const dirName = safeSessionArchiveDirName(sessionId)
  if (!rootDir || !dirName) return ''
  const resolvedRoot = path.resolve(rootDir)
  const full = path.resolve(resolvedRoot, dirName)
  if (!full.startsWith(resolvedRoot + path.sep) && full !== resolvedRoot) {
    return ''
  }
  return full
}

function formatDateTagPlus8(ms = Date.now()) {
  const d = new Date(ms + 8 * 3600 * 1000)
  const yyyy = d.getUTCFullYear()
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  return `${yyyy}${mm}${dd}`
}

function formatDateTimePlus8(ms = Date.now()) {
  const d = new Date(ms + 8 * 3600 * 1000)
  const yyyy = d.getUTCFullYear()
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mi = String(d.getUTCMinutes()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd} ${hh}:${mi} (+08:00)`
}

export function generateArchiveId(displayStartSeq, displayEndSeq, nowMs = Date.now()) {
  const dateTag = formatDateTagPlus8(nowMs)
  const s = Number.isFinite(displayStartSeq) ? Math.max(0, Math.floor(displayStartSeq)) : 0
  const e = Number.isFinite(displayEndSeq) ? Math.max(s, Math.floor(displayEndSeq)) : s
  const rand = crypto.randomBytes(2).toString('hex')
  return `arc-${dateTag}-seq${s}-${e}-${rand}`
}

function atomicWriteUtf8(filePath, content) {
  atomicWriteUtf8Sync(filePath, content, { mode: 0o600, fsync: false })
}

function readIndexEntries(sessionDir) {
  if (!sessionDir) return []
  const idxPath = path.join(sessionDir, INDEX_FILE_NAME)
  try {
    if (!fs.existsSync(idxPath)) return []
    const parsed = JSON.parse(fs.readFileSync(idxPath, 'utf8'))
    if (Array.isArray(parsed?.entries)) return parsed.entries
    if (Array.isArray(parsed)) return parsed
  } catch {
    // 索引损坏时回退扫描 .md 文件重建视图
  }
  try {
    if (!fs.existsSync(sessionDir)) return []
    const files = fs
      .readdirSync(sessionDir)
      .filter((f) => f.endsWith('.md') && isValidArchiveId(f.slice(0, -3)))
      .sort()
    return files.map((fileName) => {
      const archiveId = fileName.slice(0, -3)
      const fullPath = path.join(sessionDir, fileName)
      const st = fs.statSync(fullPath)
      return {
        archiveId,
        fileName,
        createdAt: new Date(st.mtimeMs).toISOString(),
        displayStartSeq: null,
        displayEndSeq: null,
        startSeq: null,
        endSeq: null,
        itemCount: 0,
        rawChars: st.size,
        impression: '',
      }
    })
  } catch {
    return []
  }
}

/**
 * 将一批历史摘要原子落盘为可读 Markdown 冷归档，并更新该会话的 index.json。
 * 写盘前统一执行凭据/路径脱敏。
 */
export function writeColdArchiveBatch({
  rootDir,
  sessionId,
  run,
  impressionText,
  archiveId = '',
  nowMs = Date.now(),
} = {}) {
  const sessionDir = resolveSessionArchiveDir(rootDir, sessionId)
  if (!sessionDir) {
    throw new Error('无效的会话冷归档目录')
  }
  const dispStart = run?.displayStartSeq ?? run?.startSeq ?? 0
  const dispEnd = run?.displayEndSeq ?? run?.endSeq ?? dispStart
  const id = isValidArchiveId(archiveId)
    ? archiveId.trim()
    : generateArchiveId(dispStart, dispEnd, nowMs)
  const fileName = `${id}.md`
  const filePath = path.join(sessionDir, fileName)

  const safeImpression = redactSensitiveText(String(impressionText ?? '').trim())
  const events = Array.isArray(run?.events) ? run.events : []
  const sections = events.map((ev, i) => {
    const rawText = redactSensitiveText(extractEventText(ev).trim())
    const [rStart, rEnd] = parseSummaryHeaderRange(rawText, ev.seq, ev.seq)
    return `### [${i + 1}] seq ${rStart}-${rEnd}（节点 seq ${ev.seq}）\n\n${rawText || '（空摘要）'}`
  })

  const md = [
    `# 远期记忆冷归档 · ${id}`,
    '',
    `- 会话 ID：${normalizeSid(sessionId)}`,
    `- 归档时间：${formatDateTimePlus8(nowMs)}`,
    `- 覆盖范围：seq ${dispStart}-${dispEnd}（原 ${events.length} 条历史摘要，共 ${Number(run?.rawChars || 0)} 字）`,
    '',
    '## 留在对话里的短印象',
    '',
    safeImpression || '（无）',
    '',
    '---',
    '',
    '## 外存的历史摘要全文',
    '',
    sections.join('\n\n---\n\n'),
    '',
  ].join('\n')

  atomicWriteUtf8(filePath, md)

  const entry = {
    archiveId: id,
    fileName,
    createdAt: new Date(nowMs).toISOString(),
    createdAtDisplay: formatDateTimePlus8(nowMs),
    displayStartSeq: dispStart,
    displayEndSeq: dispEnd,
    startSeq: run?.startSeq ?? null,
    endSeq: run?.endSeq ?? null,
    itemCount: events.length,
    rawChars: Number(run?.rawChars || 0),
    impression: safeImpression,
    fileChars: md.length,
  }

  const idxPath = path.join(sessionDir, INDEX_FILE_NAME)
  withFileLockSync(idxPath, () => {
    const prev = readIndexEntries(sessionDir).filter((x) => x && x.archiveId !== id)
    const next = [...prev, entry]
    atomicWriteUtf8(
      idxPath,
      JSON.stringify(
        {
          version: 1,
          sessionId: normalizeSid(sessionId),
          updatedAt: new Date(nowMs).toISOString(),
          entries: next,
        },
        null,
        2
      )
    )
  })

  return {
    ...entry,
    sessionDir,
    filePath,
  }
}

export function removeColdArchiveBatch(rootDir, sessionId, archiveId) {
  if (!isValidArchiveId(archiveId)) return false
  const sessionDir = resolveSessionArchiveDir(rootDir, sessionId)
  if (!sessionDir) return false
  try {
    const filePath = path.join(sessionDir, `${archiveId.trim()}.md`)
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
    const idxPath = path.join(sessionDir, INDEX_FILE_NAME)
    if (fs.existsSync(idxPath)) {
      withFileLockSync(idxPath, () => {
        const prev = readIndexEntries(sessionDir).filter((x) => x && x.archiveId !== archiveId.trim())
        atomicWriteUtf8(
          idxPath,
          JSON.stringify(
            {
              version: 1,
              sessionId: normalizeSid(sessionId),
              updatedAt: new Date().toISOString(),
              entries: prev,
            },
            null,
            2
          )
        )
      })
    }
    return true
  } catch {
    return false
  }
}

export function listColdArchives(rootDir, sessionId, { query = '', limit = 50 } = {}) {
  const sessionDir = resolveSessionArchiveDir(rootDir, sessionId)
  if (!sessionDir) {
    return { sessionDir: '', totalCount: 0, totalRawChars: 0, entries: [] }
  }
  const all = readIndexEntries(sessionDir)
  const totalRawChars = all.reduce((sum, x) => sum + Number(x?.rawChars || 0), 0)
  const q = String(query ?? '').trim().toLowerCase()
  let filtered = all
  if (q) {
    filtered = all.filter((item) => {
      const hay = `${item.archiveId || ''} ${item.impression || ''} ${item.displayStartSeq ?? ''}-${item.displayEndSeq ?? ''}`.toLowerCase()
      if (hay.includes(q)) return true
      try {
        const fp = resolveSafeArchiveFileSync(sessionDir, item)
        if (fp) return fs.readFileSync(fp, 'utf8').toLowerCase().includes(q)
      } catch {}
      return false
    })
  }
  const lim = Math.max(1, Math.min(200, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 50))
  const entries = filtered.slice(-lim).reverse()
  return {
    sessionDir,
    totalCount: all.length,
    matchedCount: filtered.length,
    totalRawChars,
    entries,
  }
}

export function readColdArchive(rootDir, sessionId, { archiveId = '', query = '', maxChars = 6000 } = {}) {
  const sessionDir = resolveSessionArchiveDir(rootDir, sessionId)
  if (!sessionDir) {
    return { ok: false, error: '无效的会话 ID，无法读取冷归档。' }
  }
  const cap = Math.max(400, Math.min(MAX_READ_CHARS, Number.isFinite(Number(maxChars)) ? Math.floor(Number(maxChars)) : 6000))
  const cleanId = String(archiveId ?? '').trim()
  const q = String(query ?? '').trim()

  if (cleanId) {
    if (!isValidArchiveId(cleanId)) {
      return { ok: false, error: `非法的 archiveId 格式：${cleanId}` }
    }
    const filePath = resolveSafeArchiveFileSync(sessionDir, { archiveId: cleanId })
    if (!filePath) {
      return { ok: false, error: `未找到当前会话的安全冷归档文件：${cleanId}` }
    }
    const raw = fs.readFileSync(filePath, 'utf8')
    const truncated = raw.length > cap
    const text = truncated ? `${raw.slice(0, cap)}\n\n…（已按 ${cap} 字上限截断，原文共 ${raw.length} 字；可传入关键词 query 精准定位）` : raw
    return {
      ok: true,
      mode: 'by_id',
      archiveId: cleanId,
      totalChars: raw.length,
      truncated,
      text,
    }
  }

  if (q) {
    const listed = listColdArchives(rootDir, sessionId, { query: q, limit: 100 })
    if (listed.entries.length === 0) {
      return {
        ok: true,
        mode: 'search',
        query: q,
        matchedCount: 0,
        truncated: false,
        text: `未在当前会话的冷归档文件夹中找到包含「${q}」的记录（当前共 ${listed.totalCount} 份冷归档）。`,
      }
    }
    const qLower = q.toLowerCase()
    const chunks = []
    let used = 0
    let truncated = false
    for (const item of listed.entries) {
      const fp = resolveSafeArchiveFileSync(sessionDir, item)
      if (!fp) continue
      const content = fs.readFileSync(fp, 'utf8')
      const lines = content.split(/\r?\n/)
      const hits = []
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].toLowerCase().includes(qLower)) {
          const from = Math.max(0, i - 1)
          const to = Math.min(lines.length - 1, i + 2)
          hits.push(lines.slice(from, to + 1).join('\n'))
          if (hits.length >= 4) break
        }
      }
      const block = [
        `### 归档 ${item.archiveId}（seq ${item.displayStartSeq ?? '?'}-${item.displayEndSeq ?? '?'} · ${item.createdAtDisplay || item.createdAt || ''}）`,
        hits.length > 0 ? hits.join('\n---\n') : item.impression || '（命中元数据）',
      ].join('\n')
      if (used + block.length > cap && chunks.length > 0) {
        truncated = true
        break
      }
      chunks.push(block.slice(0, cap - used))
      used += block.length + 2
    }
    return {
      ok: true,
      mode: 'search',
      query: q,
      matchedCount: listed.entries.length,
      truncated,
      text: chunks.join('\n\n'),
    }
  }

  return { ok: false, error: '请提供 archiveId 或搜索关键词 query。' }
}
