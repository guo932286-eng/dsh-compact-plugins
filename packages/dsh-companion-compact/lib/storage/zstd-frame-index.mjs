/**
 * zstd-frame-index.mjs —— RFC 8878 `.zstd` 帧偏移增量索引与按 seq 二分定点解压
 *
 * 解决超长会话（数万事件 / 数十 MB `.zstd`）单次全量解压阻塞问题：
 * 1. 按帧记录 `{ start, end, minSeq, maxSeq, cleanBoundary }`，失效键包含
 *    `{ ino, fileSize, mtimeMs, headerHash64 }`（覆盖原子替换、截断与同 inode 原地覆写）；
 * 2. 增量追加时仅扫描 `[parsedBytes, fileSize)` 新帧，LRU 最多 8 个会话、单会话最多 8,192 帧元数据；
 * 3. 单帧解压直接走 Node 标准 `zlib.zstdDecompressSync`（零私有 `_handle` 依赖，内置防炸弹上限）；
 * 4. `recall(startSeq, endSeq)` 二分命中 1–3 帧定点解压（目标 `< 20ms`）。
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import zlib from 'node:zlib'
import {
  MAX_ZSTD_BOMB_RATIO,
  MAX_ZSTD_COMPRESSED_BYTES,
  ZSTD_BOMB_MIN_OUTPUT_BYTES,
  ZSTD_MAGIC,
} from './zstd.mjs'

export const MAX_INDEXED_FILES = 8
export const MAX_INDEXED_FRAMES = 8192
const MAX_FRAME_OUTPUT_BYTES = 64 * 1024 * 1024
const SCAN_WINDOW_BYTES = 64 * 1024
const HEADER_HASH_BYTES = 64

const frameIndexCache = new Map()

export function clearZstdFrameIndexCache() {
  frameIndexCache.clear()
}

function readHeaderHash64Sync(fd, fileSize) {
  const len = Math.min(HEADER_HASH_BYTES, Math.max(0, fileSize))
  if (len <= 0) return ''
  const buf = Buffer.allocUnsafe(len)
  const n = fs.readSync(fd, buf, 0, len, 0)
  return crypto.createHash('sha256').update(buf.subarray(0, Math.max(0, n))).digest('hex')
}

function scanFramesFromOffsetSync(fd, fileSize, startOffset = 0) {
  if (!Number.isFinite(fileSize) || fileSize - startOffset < 4) {
    return { frames: [], nextOffset: startOffset }
  }
  const cache = Buffer.allocUnsafe(SCAN_WINDOW_BYTES)
  let cacheStart = 0
  let cacheLen = 0

  const ensure = (pos, needLen) => {
    if (pos >= cacheStart && pos + needLen <= cacheStart + cacheLen) {
      return pos - cacheStart
    }
    cacheStart = pos
    cacheLen = fs.readSync(fd, cache, 0, Math.min(cache.length, fileSize - pos), pos)
    if (cacheLen < needLen) {
      throw new Error('unexpected EOF while scanning zstd frames')
    }
    return 0
  }

  const frames = []
  let offset = startOffset

  try {
    while (offset + 4 <= fileSize) {
      const start = offset
      const magic = cache.readUInt32LE(ensure(offset, 4))

      // RFC 8878 Skippable frame: 0x184D2A50..0x184D2A5F
      if ((magic >>> 4) === 0x0184d2a5) {
        if (offset + 8 > fileSize) break
        const frameSize = cache.readUInt32LE(ensure(offset + 4, 4))
        if (frameSize > fileSize - offset - 8) break
        offset += 8 + frameSize
        continue
      }

      if (magic !== ZSTD_MAGIC) break
      if (offset + 5 > fileSize) break

      const descriptor = cache.readUInt8(ensure(offset + 4, 1))
      if ((descriptor & 0x18) !== 0) break

      const contentSizeFlag = descriptor >>> 6
      const singleSegment = (descriptor & 0x20) !== 0
      const checksum = (descriptor & 0x04) !== 0
      const dictFlag = descriptor & 0x03
      const dictBytes = dictFlag === 3 ? 4 : dictFlag
      const fcsBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
      const hdrBytes = 5 + (singleSegment ? 0 : 1) + dictBytes + fcsBytes
      if (hdrBytes > fileSize - offset) break

      let pos = offset + hdrBytes
      let ok = true
      for (;;) {
        if (pos + 3 > fileSize) {
          ok = false
          break
        }
        const blockHeader = cache.readUIntLE(ensure(pos, 3), 3)
        pos += 3
        const lastBlock = (blockHeader & 1) !== 0
        const blockType = (blockHeader >>> 1) & 3
        const blockSize = blockHeader >>> 3
        if (blockType === 3) {
          ok = false
          break
        }
        const payloadBytes = blockType === 1 ? 1 : blockSize
        if (payloadBytes > fileSize - pos) {
          ok = false
          break
        }
        pos += payloadBytes
        if (lastBlock) break
      }
      if (!ok) break

      if (checksum) {
        if (4 > fileSize - pos) break
        pos += 4
      }

      frames.push({ start, end: pos })
      offset = pos
    }
  } catch {
    // 截断尾部安全止步
  }

  return {
    frames,
    nextOffset: frames.length > 0 ? frames[frames.length - 1].end : startOffset,
  }
}

function decompressSingleFrameSync(fd, start, end, maxOutputBytes = MAX_FRAME_OUTPUT_BYTES) {
  const len = end - start
  if (len <= 0) return Buffer.alloc(0)
  const raw = Buffer.allocUnsafe(len)
  let off = 0
  while (off < len) {
    const n = fs.readSync(fd, raw, off, len - off, start + off)
    if (n <= 0) throw new Error('unexpected EOF reading zstd frame')
    off += n
  }
  const out = zlib.zstdDecompressSync(raw, { maxOutputLength: maxOutputBytes })
  if (
    out.length > ZSTD_BOMB_MIN_OUTPUT_BYTES &&
    out.length / Math.max(len, 1) > MAX_ZSTD_BOMB_RATIO
  ) {
    throw new Error('zstd frame bomb ratio exceeded')
  }
  return out
}

const MAX_LEFTOVER_CHARS = 8 * 1024 * 1024

function extractFrameSeqBounds(text, prevLeftover = '') {
  let minSeq = Infinity
  let maxSeq = -1
  // 0 字节空帧不改变跨帧边界状态，避免撕裂被空帧隔开的跨帧折行
  const cleanBoundary =
    text.length === 0 ? prevLeftover.length === 0 : text.charCodeAt(text.length - 1) === 10
  const combined = prevLeftover ? prevLeftover + text : text
  let lineStart = 0
  let lastLineStart = 0
  const len = combined.length
  while (lineStart < len) {
    lastLineStart = lineStart
    let nl = combined.indexOf('\n', lineStart)
    const isUnterminatedTail = nl === -1
    if (isUnterminatedTail) nl = len
    if (nl > lineStart) {
      const rawLine = combined.slice(lineStart, nl)
      const trimmedLine = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      // 未闭合尾行仅当尾字符像完整 JSON 对象时才解析，避免对数 MB 半截行反复 JSON.parse 抛错
      if (!isUnterminatedTail || trimmedLine.trimEnd().endsWith('}')) {
        try {
          const parsed = JSON.parse(trimmedLine)
          const s = parsed && parsed.type !== 'session' && typeof parsed.seq === 'number' ? parsed.seq : NaN
          if (Number.isSafeInteger(s)) {
            if (s < minSeq) minSeq = s
            if (s > maxSeq) maxSeq = s
          }
        } catch {
          // 非完整 JSON 行（坏行或跨行残留）不参与 seq 边界估算
        }
      }
    }
    lineStart = nl + 1
  }
  const nextLeftover = cleanBoundary ? '' : combined.slice(lastLineStart)
  const overflowed = nextLeftover.length > MAX_LEFTOVER_CHARS
  return {
    minSeq: Number.isFinite(minSeq) ? minSeq : -1,
    maxSeq,
    cleanBoundary,
    nextLeftover: overflowed ? '' : nextLeftover,
    overflowed,
  }
}

function touchCacheEntry(filePath, entry) {
  frameIndexCache.delete(filePath)
  if (frameIndexCache.size >= MAX_INDEXED_FILES) {
    const oldest = frameIndexCache.keys().next().value
    if (oldest !== undefined) frameIndexCache.delete(oldest)
  }
  frameIndexCache.set(filePath, entry)
}

/**
 * 获取或增量更新指定 `.zstd` 文件的帧偏移索引。
 */
export function getOrUpdateZstdFrameIndexSync(filePath, options = {}) {
  if (!filePath || typeof zlib.zstdDecompressSync !== 'function') return null
  let stat
  try {
    stat = fs.statSync(filePath, { bigint: true })
  } catch {
    frameIndexCache.delete(filePath)
    return null
  }
  const fileSize = Number(stat.size || 0n)
  const maxCompressed = Number.isFinite(options?.maxCompressedBytes)
    ? options.maxCompressedBytes
    : MAX_ZSTD_COMPRESSED_BYTES
  if (fileSize <= 0 || fileSize > maxCompressed) return null

  const existing = frameIndexCache.get(filePath)
  const ageMs = Date.now() - Number(stat.mtimeMs)
  if (
    existing &&
    ageMs >= 25 &&
    existing.ino === stat.ino &&
    existing.fileSize === fileSize &&
    existing.mtimeNs === stat.mtimeNs &&
    existing.ctimeNs === stat.ctimeNs
  ) {
    touchCacheEntry(filePath, existing)
    return existing
  }

  const fd = fs.openSync(filePath, 'r')
  try {
    const headerHash64 = readHeaderHash64Sync(fd, fileSize)

    const canIncremental = Boolean(
      existing &&
        existing.ino === stat.ino &&
        existing.headerHash64 === headerHash64 &&
        fileSize > existing.parsedBytes &&
        existing.parsedBytes > 0
    )

    const frames = canIncremental ? existing.frames.slice() : []
    const scanFrom = canIncremental ? existing.parsedBytes : 0
    const maxFrames = Number.isFinite(options?.maxFrames)
      ? Math.max(16, Math.floor(options.maxFrames))
      : MAX_INDEXED_FRAMES

    let runningMaxSeq =
      frames.length > 0 ? frames[frames.length - 1].prefixMaxSeq : -1
    let indexLeftover = canIncremental ? (existing.tailLeftover || '') : ''
    let frameDecoder = new StringDecoder('utf8')

    const scanned = scanFramesFromOffsetSync(fd, fileSize, scanFrom)
    for (const f of scanned.frames) {
      if (frames.length >= maxFrames) {
        frameIndexCache.delete(filePath)
        return null
      }
      try {
        const out = decompressSingleFrameSync(fd, f.start, f.end)
        const text = frameDecoder.write(out)
        const bounds = extractFrameSeqBounds(text, indexLeftover)
        if (bounds.overflowed) {
          frameIndexCache.delete(filePath)
          return null
        }
        indexLeftover = bounds.nextLeftover
        if (bounds.maxSeq > runningMaxSeq) runningMaxSeq = bounds.maxSeq
        frames.push({
          start: f.start,
          end: f.end,
          minSeq: bounds.minSeq,
          maxSeq: bounds.maxSeq,
          prefixMaxSeq: runningMaxSeq,
          cleanBoundary: bounds.cleanBoundary,
          corrupt: false,
        })
      } catch {
        indexLeftover = ''
        frameDecoder = new StringDecoder('utf8')
        // 损坏帧显式记录为断界占位（cleanBoundary=true, corrupt=true），防止前帧半截 leftover 污染后续合法帧
        frames.push({
          start: f.start,
          end: f.end,
          minSeq: -1,
          maxSeq: -1,
          prefixMaxSeq: runningMaxSeq,
          cleanBoundary: true,
          corrupt: true,
        })
      }
    }
    const entry = {
      ino: stat.ino,
      fileSize,
      mtimeMs: Number(stat.mtimeMs),
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
      headerHash64,
      parsedBytes: scanned.nextOffset,
      tailLeftover: indexLeftover,
      frames,
    }
    touchCacheEntry(filePath, entry)
    return entry
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * 使用帧偏移索引按 [startSeq, endSeq] 二分定点只解压命中帧，返回原始事件列表。
 */
export function readZstdSeqRangeSync(filePath, startSeq, endSeq, options = {}) {
  if (!Number.isFinite(startSeq) || !Number.isFinite(endSeq)) return null
  const lo = Math.min(Math.floor(startSeq), Math.floor(endSeq))
  const hi = Math.max(Math.floor(startSeq), Math.floor(endSeq))
  const index = getOrUpdateZstdFrameIndexSync(filePath, options)
  if (!index || index.frames.length === 0) return null

  const { frames } = index
  // 基于单调非降的 prefixMaxSeq 做二分查找，彻底免疫中间无 seq 帧或跨帧折行
  let firstIdx = -1
  let left = 0
  let right = frames.length - 1
  while (left <= right) {
    const mid = (left + right) >>> 1
    if (frames[mid].prefixMaxSeq >= lo) {
      firstIdx = mid
      right = mid - 1
    } else {
      left = mid + 1
    }
  }
  if (firstIdx === -1) return []

  // 若前一帧非干净换行结尾（且非损坏断界），向前扩帧避免跨帧折行丢失
  while (firstIdx > 0 && frames[firstIdx - 1].cleanBoundary === false && !frames[firstIdx - 1].corrupt) {
    firstIdx -= 1
  }

  let lastIdx = firstIdx
  for (let i = firstIdx; i < frames.length; i += 1) {
    const f = frames[i]
    if (f.minSeq !== -1 && f.minSeq > hi) break
    lastIdx = i
  }
  while (lastIdx + 1 < frames.length && frames[lastIdx].cleanBoundary === false && !frames[lastIdx].corrupt) {
    lastIdx += 1
  }

  const fd = fs.openSync(filePath, 'r')
  const events = []
  let leftover = ''
  let decoder = new StringDecoder('utf8')
  try {
    for (let i = firstIdx; i <= lastIdx; i += 1) {
      const f = frames[i]
      if (f.corrupt) {
        leftover = ''
        decoder = new StringDecoder('utf8')
        continue
      }
      let out
      try {
        out = decompressSingleFrameSync(fd, f.start, f.end)
      } catch {
        leftover = ''
        decoder = new StringDecoder('utf8')
        continue
      }
      const text = leftover + decoder.write(out)
      const lines = text.split('\n')
      leftover = f.cleanBoundary ? '' : (lines.pop() || '')
      for (const rawLine of lines) {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        if (!line || !line.trim()) continue
        try {
          const parsed = JSON.parse(line)
          if (!parsed || typeof parsed !== 'object' || parsed.type === 'session') continue
          if (typeof parsed.seq === 'number' && parsed.seq >= lo && parsed.seq <= hi) {
            events.push(parsed)
          }
        } catch {
          // 跳过坏行
        }
      }
    }
    if (leftover && leftover.trim()) {
      try {
        const parsed = JSON.parse(leftover)
        if (
          parsed &&
          typeof parsed === 'object' &&
          typeof parsed.seq === 'number' &&
          parsed.seq >= lo &&
          parsed.seq <= hi
        ) {
          events.push(parsed)
        }
      } catch {
        // 忽略截断尾行
      }
    }
  } finally {
    fs.closeSync(fd)
  }

  return events
}
