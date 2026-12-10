import zlib from 'node:zlib'

export const ZSTD_MAGIC = 0xfd2fb528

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

export function decompressZstdBufferResilient(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return ''
  // 一律先按 RFC 8878 拆帧逐帧解压：既能跳过尾部半截未落盘帧，也能规避 Node 22 下
  // zlib.zstdDecompressSync 对多帧拼接文件只解第一帧就提前返回的静默截断行为。
  const frames = scanCompleteZstdFrames(buf)
  if (frames.length > 0) {
    const parts = []
    for (const frame of frames) {
      try {
        parts.push(zlib.zstdDecompressSync(buf.subarray(frame.start, frame.end)))
      } catch {
        // 跳过异常单帧，保留其余完整历史事件
      }
    }
    if (parts.length > 0) {
      return Buffer.concat(parts).toString('utf8')
    }
  }
  try {
    return zlib.zstdDecompressSync(buf).toString('utf8')
  } catch {
    return ''
  }
}
