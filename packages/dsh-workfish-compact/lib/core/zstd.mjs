import fs from 'node:fs'
import zlib from 'node:zlib'

export const ZSTD_MAGIC = 0xfd2fb528
export const MAX_ZSTD_COMPRESSED_BYTES = 32 * 1024 * 1024
export const MAX_ZSTD_OUTPUT_BYTES = 64 * 1024 * 1024

export function scanCompleteZstdFrames(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return []
  const frames = []
  let offset = 0

  while (offset + 4 <= buf.length) {
    const start = offset
    const magic = buf.readUInt32LE(offset)

    // RFC 8878 Skippable frame: 0x184D2A50..0x184D2A5F
    if ((magic >>> 4) === 0x0184d2a5) {
      if (offset + 8 > buf.length) break
      const frameSize = buf.readUInt32LE(offset + 4)
      if (offset + 8 + frameSize > buf.length) break
      offset += 8 + frameSize
      continue
    }

    if (magic !== ZSTD_MAGIC) break
    if (offset + 5 > buf.length) break

    const descriptor = buf.readUInt8(offset + 4)
    if ((descriptor & 0x18) !== 0) break

    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictFlag = descriptor & 0x03
    const dictBytes = dictFlag === 3 ? 4 : dictFlag
    const fcsBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const hdrBytes = 5 + (singleSegment ? 0 : 1) + dictBytes + fcsBytes
    if (offset + hdrBytes > buf.length) break

    let pos = offset + hdrBytes
    let ok = true
    for (;;) {
      if (pos + 3 > buf.length) {
        ok = false
        break
      }
      const blockHeader = buf.readUIntLE(pos, 3)
      pos += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) {
        ok = false
        break
      }
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (pos + payloadBytes > buf.length) {
        ok = false
        break
      }
      pos += payloadBytes
      if (lastBlock) break
    }
    if (!ok) break

    if (checksum) {
      if (pos + 4 > buf.length) break
      pos += 4
    }

    frames.push({ start, end: pos })
    offset = pos
  }

  return frames
}

function isMaxOutputLimitError(err) {
  return Boolean(
    err?.code === 'ERR_BUFFER_TOO_LARGE' ||
      /maxOutputLength|output length/i.test(String(err?.message ?? err))
  )
}

export function decompressZstdBufferDetailed(buf, options = {}) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return {
      text: '',
      totalFrames: 0,
      decodedFrames: 0,
      skippedFrames: 0,
      trailingBytes: 0,
      limitExceeded: false,
    }
  }

  const maxOutputBytes =
    Number.isFinite(options?.maxOutputBytes) && options.maxOutputBytes > 0
      ? Math.floor(options.maxOutputBytes)
      : MAX_ZSTD_OUTPUT_BYTES
  const onWarning = typeof options?.onWarning === 'function' ? options.onWarning : null

  // 一律先按 RFC 8878 拆帧逐帧解压：既能跳过尾部半截未落盘帧，也能规避 Node 22 下
  // zlib.zstdDecompressSync 对多帧拼接文件只解第一帧就提前返回的静默截断行为。
  const frames = scanCompleteZstdFrames(buf)
  const trailingBytes = frames.length > 0 ? buf.length - frames[frames.length - 1].end : 0

  if (frames.length > 0) {
    const parts = []
    let totalBytes = 0
    let skippedFrames = 0
    let limitExceeded = false

    for (const frame of frames) {
      const rem = maxOutputBytes - totalBytes
      if (rem <= 0) {
        limitExceeded = true
        break
      }
      try {
        const out = zlib.zstdDecompressSync(buf.subarray(frame.start, frame.end), {
          maxOutputLength: rem,
        })
        parts.push(out)
        totalBytes += out.length
      } catch (err) {
        if (isMaxOutputLimitError(err)) {
          limitExceeded = true
          break
        }
        skippedFrames += 1
      }
    }

    if (onWarning && (skippedFrames > 0 || limitExceeded)) {
      const reasons = []
      if (skippedFrames > 0) {
        reasons.push(`跳过 ${skippedFrames}/${frames.length} 个损坏 zstd 帧`)
      }
      if (limitExceeded) {
        reasons.push(`解压输出超过 ${maxOutputBytes}B 上限已截断`)
      }
      onWarning(reasons.join('；'))
    }

    return {
      text: parts.length > 0 ? Buffer.concat(parts).toString('utf8') : '',
      totalFrames: frames.length,
      decodedFrames: parts.length,
      skippedFrames,
      trailingBytes,
      limitExceeded,
    }
  }

  let skippedFrames = 0
  let limitExceeded = false
  try {
    const text = zlib.zstdDecompressSync(buf, { maxOutputLength: maxOutputBytes }).toString('utf8')
    return {
      text,
      totalFrames: 0,
      decodedFrames: text.length > 0 ? 1 : 0,
      skippedFrames: 0,
      trailingBytes: 0,
      limitExceeded: false,
    }
  } catch (err) {
    if (isMaxOutputLimitError(err)) {
      limitExceeded = true
      onWarning?.(`解压输出超过 ${maxOutputBytes}B 上限已截断`)
    } else {
      skippedFrames = 1
      onWarning?.('跳过 1/1 个损坏 zstd 帧')
    }
    return {
      text: '',
      totalFrames: 0,
      decodedFrames: 0,
      skippedFrames,
      trailingBytes: 0,
      limitExceeded,
    }
  }
}

export function decompressZstdBufferResilient(buf, options = {}) {
  return decompressZstdBufferDetailed(buf, options).text
}

export function readZstdFileBoundedSync(filePath, options = {}) {
  const st = fs.statSync(filePath)
  const size = Number(st.size || 0)
  if (size <= 0) {
    return {
      text: '',
      totalFrames: 0,
      decodedFrames: 0,
      skippedFrames: 0,
      trailingBytes: 0,
      limitExceeded: false,
    }
  }

  const maxCompressedBytes =
    Number.isFinite(options?.maxCompressedBytes) && options.maxCompressedBytes > 0
      ? Math.floor(options.maxCompressedBytes)
      : MAX_ZSTD_COMPRESSED_BYTES
  const onWarning = typeof options?.onWarning === 'function' ? options.onWarning : null

  let buf
  if (size <= maxCompressedBytes) {
    buf = fs.readFileSync(filePath)
  } else {
    onWarning?.(`会话归档文件过大(${size}B > ${maxCompressedBytes}B)，仅按帧读取前 ${maxCompressedBytes}B`)
    buf = Buffer.allocUnsafe(maxCompressedBytes)
    const fd = fs.openSync(filePath, 'r')
    let bytesRead = 0
    try {
      while (bytesRead < maxCompressedBytes) {
        const n = fs.readSync(fd, buf, bytesRead, maxCompressedBytes - bytesRead, bytesRead)
        if (n <= 0) break
        bytesRead += n
      }
    } finally {
      fs.closeSync(fd)
    }
    if (bytesRead < buf.length) {
      buf = buf.subarray(0, bytesRead)
    }
  }

  return decompressZstdBufferDetailed(buf, options)
}
