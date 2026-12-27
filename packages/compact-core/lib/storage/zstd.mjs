import fs from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import zlib from 'node:zlib'

export const ZSTD_MAGIC = 0xfd2fb528
export const MAX_ZSTD_COMPRESSED_BYTES = 256 * 1024 * 1024
export const MAX_ZSTD_OUTPUT_BYTES = 256 * 1024 * 1024
export const MAX_ZSTD_STREAM_OUTPUT_BYTES = 2 * 1024 * 1024 * 1024
export const MAX_ZSTD_JSONL_LINE_BYTES = 16 * 1024 * 1024
export const ZSTD_BOMB_MIN_OUTPUT_BYTES = 64 * 1024 * 1024
export const MAX_ZSTD_BOMB_RATIO = 1000

const FRAME_SCAN_WINDOW_BYTES = 64 * 1024
const STREAM_IN_CHUNK_BYTES = 512 * 1024
const STREAM_OUT_CHUNK_BYTES = 1024 * 1024

function scanZstdFramesWithReader(totalSize, reader) {
  if (!Number.isFinite(totalSize) || totalSize < 4) {
    return { frames: [], trailingBytes: 0 }
  }
  const frames = []
  let offset = 0

  while (offset + 4 <= totalSize) {
    const start = offset
    const magic = reader.readUInt32LE(offset)

    // RFC 8878 Skippable frame: 0x184D2A50..0x184D2A5F
    if ((magic >>> 4) === 0x0184d2a5) {
      if (offset + 8 > totalSize) break
      const frameSize = reader.readUInt32LE(offset + 4)
      if (frameSize > totalSize - offset - 8) break
      offset += 8 + frameSize
      continue
    }

    if (magic !== ZSTD_MAGIC) break
    if (offset + 5 > totalSize) break

    const descriptor = reader.readUInt8(offset + 4)
    if ((descriptor & 0x18) !== 0) break

    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictFlag = descriptor & 0x03
    const dictBytes = dictFlag === 3 ? 4 : dictFlag
    const fcsBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const hdrBytes = 5 + (singleSegment ? 0 : 1) + dictBytes + fcsBytes
    if (hdrBytes > totalSize - offset) break

    let pos = offset + hdrBytes
    let ok = true
    for (;;) {
      if (pos + 3 > totalSize) {
        ok = false
        break
      }
      const blockHeader = reader.readUIntLE3(pos)
      pos += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) {
        ok = false
        break
      }
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (payloadBytes > totalSize - pos) {
        ok = false
        break
      }
      pos += payloadBytes
      if (lastBlock) break
    }
    if (!ok) break

    if (checksum) {
      if (4 > totalSize - pos) break
      pos += 4
    }

    frames.push({ start, end: pos })
    offset = pos
  }

  return {
    frames,
    trailingBytes: frames.length > 0 ? totalSize - frames[frames.length - 1].end : 0,
  }
}

export function scanCompleteZstdFrames(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return []
  return scanZstdFramesWithReader(buf.length, {
    readUInt8: (pos) => buf.readUInt8(pos),
    readUIntLE3: (pos) => buf.readUIntLE(pos, 3),
    readUInt32LE: (pos) => buf.readUInt32LE(pos),
  }).frames
}

export function scanZstdFramesFromFdSync(fd, fileSize) {
  if (!Number.isFinite(fileSize) || fileSize < 4) {
    return { frames: [], trailingBytes: 0 }
  }
  const cache = Buffer.allocUnsafe(FRAME_SCAN_WINDOW_BYTES)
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

  try {
    return scanZstdFramesWithReader(fileSize, {
      readUInt8: (pos) => cache.readUInt8(ensure(pos, 1)),
      readUIntLE3: (pos) => cache.readUIntLE(ensure(pos, 3), 3),
      readUInt32LE: (pos) => cache.readUInt32LE(ensure(pos, 4)),
    })
  } catch {
    return { frames: [], trailingBytes: 0 }
  }
}

function isMaxOutputLimitError(err) {
  return Boolean(
    err?.code === 'ERR_BUFFER_TOO_LARGE' ||
      /maxOutputLength|output length/i.test(String(err?.message ?? err))
  )
}

function createChunkedZstdDecoder() {
  if (typeof zlib.createZstdDecompress !== 'function') return null
  const stream = zlib.createZstdDecompress()
  const handle = stream?._handle
  const errorKey = Reflect.ownKeys(stream).find(
    (k) => typeof k === 'symbol' && k.description === 'kError'
  )
  if (
    !handle ||
    typeof handle !== 'object' ||
    typeof handle.writeSync !== 'function' ||
    !(stream._writeState instanceof Uint32Array) ||
    stream._writeState.length < 2 ||
    typeof stream._defaultFlushFlag !== 'number' ||
    errorKey === undefined ||
    stream[errorKey] !== null
  ) {
    try {
      stream.close()
    } catch {
      // 忽略关闭异常
    }
    return null
  }
  let decoderError
  stream.on('error', (err) => {
    if (decoderError === undefined) decoderError = err
  })
  return {
    stream,
    handle,
    errorKey,
    flushFlag: stream._defaultFlushFlag,
    getError: () => decoderError ?? stream[errorKey],
    close: () => {
      try {
        stream.close()
      } catch {
        // 忽略重复关闭
      }
    },
  }
}

function decodeInputSliceChunked(
  decoder,
  inBuf,
  inLen,
  outBuf,
  state,
  onOutputChunk
) {
  let inOff = 0
  let inLeft = inLen

  for (;;) {
    decoder.handle.writeSync(
      decoder.flushFlag,
      inBuf,
      inOff,
      inLeft,
      outBuf,
      0,
      outBuf.length
    )
    const streamErr = decoder.getError()
    if (streamErr) throw streamErr

    const outAfter = decoder.stream._writeState[0]
    const inAfter = decoder.stream._writeState[1]
    const consumed = inLeft - inAfter
    const produced = outBuf.length - outAfter

    state.totalInputConsumed += consumed
    state.totalOutputBytes += produced

    if (state.totalOutputBytes > state.maxOutputBytes) {
      state.limitExceeded = true
      return false
    }
    if (
      !state.hasExplicitMaxOutput &&
      state.totalOutputBytes > ZSTD_BOMB_MIN_OUTPUT_BYTES &&
      state.totalOutputBytes / Math.max(state.totalInputConsumed, 1) > MAX_ZSTD_BOMB_RATIO
    ) {
      state.bombDetected = true
      state.limitExceeded = true
      return false
    }

    if (produced > 0) {
      const keepGoing = onOutputChunk(outBuf.subarray(0, produced))
      if (keepGoing === false) {
        state.stoppedEarly = true
        return false
      }
    }

    inOff += consumed
    inLeft = inAfter
    if ((inLeft === 0 && outAfter !== 0) || (consumed === 0 && produced === 0)) {
      break
    }
  }

  return true
}

function buildWarningText(stats) {
  const reasons = []
  if (stats.bombDetected) {
    reasons.push('检测到异常高膨胀率 zstd 数据（疑似压缩炸弹），已中止读取')
  } else if (stats.limitExceeded) {
    reasons.push(`解压输出超过 ${stats.maxOutputBytes}B 上限已中止`)
  }
  if (stats.skippedFrames > 0) {
    const denom = stats.totalFrames > 0 ? stats.totalFrames : 1
    reasons.push(`跳过 ${stats.skippedFrames}/${denom} 个损坏 zstd 帧`)
  }
  if (stats.oversizeLinesSkipped > 0) {
    reasons.push(`跳过 ${stats.oversizeLinesSkipped} 条超长 JSONL 记录`)
  }
  return reasons.join('；')
}

export function streamZstdFileLinesSync(filePath, handlers = {}, options = {}) {
  const cb =
    typeof handlers === 'function'
      ? { onLine: handlers, onFrameEnd: null }
      : {
          onLine: typeof handlers?.onLine === 'function' ? handlers.onLine : null,
          onFrameEnd: typeof handlers?.onFrameEnd === 'function' ? handlers.onFrameEnd : null,
        }
  const onWarning = typeof options?.onWarning === 'function' ? options.onWarning : null
  const st = fs.statSync(filePath)
  const fileSize = Number(st.size || 0)
  if (fileSize <= 0) {
    return {
      totalFrames: 0,
      decodedFrames: 0,
      skippedFrames: 0,
      trailingBytes: 0,
      limitExceeded: false,
      bombDetected: false,
      oversizeLinesSkipped: 0,
    }
  }

  const maxCompressedBytes =
    Number.isFinite(options?.maxCompressedBytes) && options.maxCompressedBytes > 0
      ? Math.floor(options.maxCompressedBytes)
      : MAX_ZSTD_COMPRESSED_BYTES
  const hasExplicitMaxOutput =
    Number.isFinite(options?.maxOutputBytes) && options.maxOutputBytes > 0
  const maxOutputBytes = hasExplicitMaxOutput
    ? Math.floor(options.maxOutputBytes)
    : MAX_ZSTD_STREAM_OUTPUT_BYTES

  if (fileSize > maxCompressedBytes) {
    onWarning?.(
      `会话归档文件过大(${fileSize}B > ${maxCompressedBytes}B 上限)，拒绝部分截断读取`
    )
    return {
      totalFrames: 0,
      decodedFrames: 0,
      skippedFrames: 0,
      trailingBytes: 0,
      limitExceeded: true,
      bombDetected: false,
      oversizeLinesSkipped: 0,
    }
  }

  const fd = fs.openSync(filePath, 'r')
  try {
    const { frames, trailingBytes } = scanZstdFramesFromFdSync(fd, fileSize)
    const ranges = frames.length > 0 ? frames : [{ start: 0, end: fileSize }]

    const state = {
      totalInputConsumed: 0,
      totalOutputBytes: 0,
      maxOutputBytes,
      hasExplicitMaxOutput,
      limitExceeded: false,
      bombDetected: false,
      stoppedEarly: false,
      skippedFrames: 0,
      decodedFrames: 0,
      oversizeLinesSkipped: 0,
      totalFrames: frames.length,
    }

    let decoder = createChunkedZstdDecoder()
    const inBuf = decoder ? Buffer.allocUnsafe(STREAM_IN_CHUNK_BYTES) : null
    const outBuf = decoder ? Buffer.allocUnsafe(STREAM_OUT_CHUNK_BYTES) : null

    let strDecoder = new StringDecoder('utf8')
    let leftover = ''
    let droppingOversizeLine = false

    const feedChunk = (chunkBuf) => {
      const str = strDecoder.write(chunkBuf)
      if (!str) return true
      let cursor = 0
      while (cursor < str.length) {
        const nl = str.indexOf('\n', cursor)
        if (droppingOversizeLine) {
          if (nl === -1) return true
          droppingOversizeLine = false
          leftover = ''
          cursor = nl + 1
          continue
        }
        if (nl === -1) {
          const piece = str.slice(cursor)
          if (leftover.length + piece.length > MAX_ZSTD_JSONL_LINE_BYTES) {
            leftover = ''
            droppingOversizeLine = true
            state.oversizeLinesSkipped += 1
          } else {
            leftover += piece
          }
          break
        }
        const segment = str.slice(cursor, nl)
        cursor = nl + 1
        if (leftover.length + segment.length > MAX_ZSTD_JSONL_LINE_BYTES) {
          leftover = ''
          state.oversizeLinesSkipped += 1
          continue
        }
        let line = leftover + segment
        leftover = ''
        if (line.endsWith('\r')) line = line.slice(0, -1)
        if (cb.onLine && cb.onLine(line) === false) {
          return false
        }
      }
      return true
    }

    try {
      for (const range of ranges) {
        if (state.limitExceeded || state.stoppedEarly) break
        const savedLeftover = leftover
        const savedDropping = droppingOversizeLine

        try {
          if (decoder) {
            let filePos = range.start
            let frameRem = range.end - range.start
            while (frameRem > 0) {
              const toRead = Math.min(inBuf.length, frameRem)
              const bytesRead = fs.readSync(fd, inBuf, 0, toRead, filePos)
              if (bytesRead <= 0) throw new Error('unexpected EOF reading zstd frame')
              filePos += bytesRead
              frameRem -= bytesRead
              const ok = decodeInputSliceChunked(
                decoder,
                inBuf,
                bytesRead,
                outBuf,
                state,
                feedChunk
              )
              if (!ok) break
            }
          } else {
            const rem = maxOutputBytes - state.totalOutputBytes
            if (rem <= 0) {
              state.limitExceeded = true
              break
            }
            const frameLen = range.end - range.start
            const rawFrame = Buffer.allocUnsafe(frameLen)
            let readOff = 0
            while (readOff < frameLen) {
              const n = fs.readSync(fd, rawFrame, readOff, frameLen - readOff, range.start + readOff)
              if (n <= 0) throw new Error('unexpected EOF reading zstd frame')
              readOff += n
            }
            const out = zlib.zstdDecompressSync(rawFrame, {
              maxOutputLength: Math.min(rem, 512 * 1024 * 1024),
            })
            state.totalInputConsumed += frameLen
            state.totalOutputBytes += out.length
            if (state.totalOutputBytes > state.maxOutputBytes) {
              state.limitExceeded = true
            } else if (
              !state.hasExplicitMaxOutput &&
              state.totalOutputBytes > ZSTD_BOMB_MIN_OUTPUT_BYTES &&
              state.totalOutputBytes / Math.max(state.totalInputConsumed, 1) > MAX_ZSTD_BOMB_RATIO
            ) {
              state.bombDetected = true
              state.limitExceeded = true
            } else {
              for (let off = 0; off < out.length; off += STREAM_OUT_CHUNK_BYTES) {
                const keepGoing = feedChunk(
                  out.subarray(off, Math.min(off + STREAM_OUT_CHUNK_BYTES, out.length))
                )
                if (!keepGoing) {
                  state.stoppedEarly = true
                  break
                }
              }
            }
          }

          if (state.limitExceeded || state.stoppedEarly) {
            leftover = savedLeftover
            droppingOversizeLine = savedDropping
            strDecoder = new StringDecoder('utf8')
            cb.onFrameEnd?.(false)
            break
          }

          state.decodedFrames += 1
          cb.onFrameEnd?.(true)
        } catch (err) {
          leftover = savedLeftover
          droppingOversizeLine = savedDropping
          strDecoder = new StringDecoder('utf8')
          cb.onFrameEnd?.(false)

          if (decoder) {
            decoder.close()
            decoder = createChunkedZstdDecoder()
          }
          if (isMaxOutputLimitError(err)) {
            state.limitExceeded = true
            break
          }
          state.skippedFrames += 1
        }
      }

      if (!state.limitExceeded && !state.stoppedEarly) {
        const tail = strDecoder.end()
        if (tail && !droppingOversizeLine && leftover.length + tail.length <= MAX_ZSTD_JSONL_LINE_BYTES) {
          leftover += tail
        }
        if (!droppingOversizeLine && leftover.length > 0) {
          let line = leftover
          leftover = ''
          if (line.endsWith('\r')) line = line.slice(0, -1)
          cb.onLine?.(line)
          cb.onFrameEnd?.(true)
        }
      }
    } finally {
      decoder?.close()
    }

    const warningText = buildWarningText({
      ...state,
      maxOutputBytes,
    })
    if (warningText) {
      onWarning?.(warningText)
    }

    return {
      totalFrames: frames.length,
      decodedFrames: state.decodedFrames,
      skippedFrames: state.skippedFrames,
      trailingBytes,
      limitExceeded: state.limitExceeded,
      bombDetected: state.bombDetected,
      oversizeLinesSkipped: state.oversizeLinesSkipped,
    }
  } finally {
    fs.closeSync(fd)
  }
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
      bombDetected: false,
    }
  }

  const hasExplicitMaxOutput =
    Number.isFinite(options?.maxOutputBytes) && options.maxOutputBytes > 0
  const maxOutputBytes = hasExplicitMaxOutput
    ? Math.floor(options.maxOutputBytes)
    : MAX_ZSTD_OUTPUT_BYTES
  const onWarning = typeof options?.onWarning === 'function' ? options.onWarning : null

  const frames = scanCompleteZstdFrames(buf)
  const trailingBytes = frames.length > 0 ? buf.length - frames[frames.length - 1].end : 0
  const ranges = frames.length > 0 ? frames : [{ start: 0, end: buf.length }]

  const state = {
    totalInputConsumed: 0,
    totalOutputBytes: 0,
    maxOutputBytes,
    hasExplicitMaxOutput,
    limitExceeded: false,
    bombDetected: false,
    stoppedEarly: false,
    skippedFrames: 0,
    decodedFrames: 0,
    oversizeLinesSkipped: 0,
    totalFrames: frames.length,
  }

  const parts = []
  let decoder = createChunkedZstdDecoder()
  const outBuf = decoder ? Buffer.allocUnsafe(STREAM_OUT_CHUNK_BYTES) : null

  try {
    for (const range of ranges) {
      if (state.limitExceeded) break
      const frameParts = []
      try {
        if (decoder) {
          const slice = buf.subarray(range.start, range.end)
          for (let off = 0; off < slice.length; off += STREAM_IN_CHUNK_BYTES) {
            const sub = slice.subarray(off, Math.min(off + STREAM_IN_CHUNK_BYTES, slice.length))
            const ok = decodeInputSliceChunked(
              decoder,
              sub,
              sub.length,
              outBuf,
              state,
              (chunk) => {
                frameParts.push(Buffer.from(chunk))
                return true
              }
            )
            if (!ok) break
          }
        } else {
          const rem = maxOutputBytes - state.totalOutputBytes
          if (rem <= 0) {
            state.limitExceeded = true
            break
          }
          const slice = buf.subarray(range.start, range.end)
          const out = zlib.zstdDecompressSync(slice, {
            maxOutputLength: Math.min(rem, 512 * 1024 * 1024),
          })
          state.totalInputConsumed += slice.length
          state.totalOutputBytes += out.length
          if (state.totalOutputBytes > state.maxOutputBytes) {
            state.limitExceeded = true
          } else if (
            !state.hasExplicitMaxOutput &&
            state.totalOutputBytes > ZSTD_BOMB_MIN_OUTPUT_BYTES &&
            state.totalOutputBytes / Math.max(state.totalInputConsumed, 1) > MAX_ZSTD_BOMB_RATIO
          ) {
            state.bombDetected = true
            state.limitExceeded = true
          } else {
            frameParts.push(out)
          }
        }

        if (state.limitExceeded) {
          if (state.bombDetected) parts.length = 0
          break
        }
        parts.push(...frameParts)
        state.decodedFrames += 1
      } catch (err) {
        if (decoder) {
          decoder.close()
          decoder = createChunkedZstdDecoder()
        }
        if (isMaxOutputLimitError(err)) {
          state.limitExceeded = true
          break
        }
        state.skippedFrames += 1
      }
    }
  } finally {
    decoder?.close()
  }

  const warningText = buildWarningText({
    ...state,
    maxOutputBytes,
  })
  if (warningText) {
    onWarning?.(warningText)
  }

  return {
    text: !state.bombDetected && parts.length > 0 ? Buffer.concat(parts).toString('utf8') : '',
    totalFrames: frames.length,
    decodedFrames: state.decodedFrames,
    skippedFrames: state.skippedFrames,
    trailingBytes,
    limitExceeded: state.limitExceeded,
    bombDetected: state.bombDetected,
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
      bombDetected: false,
    }
  }

  const maxCompressedBytes =
    Number.isFinite(options?.maxCompressedBytes) && options.maxCompressedBytes > 0
      ? Math.floor(options.maxCompressedBytes)
      : MAX_ZSTD_COMPRESSED_BYTES
  const onWarning = typeof options?.onWarning === 'function' ? options.onWarning : null

  if (size > maxCompressedBytes) {
    onWarning?.(`会话归档文件过大(${size}B > ${maxCompressedBytes}B 上限)，拒绝部分截断读取`)
    return {
      text: '',
      totalFrames: 0,
      decodedFrames: 0,
      skippedFrames: 0,
      trailingBytes: 0,
      limitExceeded: true,
      bombDetected: false,
    }
  }

  const buf = fs.readFileSync(filePath)
  return decompressZstdBufferDetailed(buf, options)
}
