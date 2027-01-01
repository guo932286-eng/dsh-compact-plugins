import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { safeGetService } from '../contracts/host-compat.mjs'
import {
  isMemuInternalSession,
  isPathInside,
  loadConfig,
  matchTargetSession,
  normalizeConfig,
  normalizeSid,
  resolveConfigPath,
  resolveCurationDir,
  resolveDebugLogPath,
  resolveDefaultColdArchiveRoot,
  resolveDshHome,
} from '../storage/config.mjs'
import {
  applyPendingCurationsForSession,
  buildCurationCatalog,
  buildWakeCurationMessage,
  foldCurationWakeTurn,
  getActivePinnedSeqs,
  loadCurationState,
  probeCurationExecutionMode,
  runBackgroundCurationPass,
  saveCurationState,
} from '../host/curation.mjs'
import {
  removeColdArchiveBatch,
  resolveColdArchiveRoot,
  writeColdArchiveBatch,
} from '../storage/cold-archive.mjs'
import { createHostLlmSummarizer } from '../core/llm-summarizer.mjs'
import {
  PLUGIN_NAME,
  buildAbsorbedDropEvent,
  buildColdArchiveImpressionDetailed,
  buildColdArchiveTombstoneEvent,
  buildDropTombstoneEvent,
  buildMergedDropTombstoneEvent,
  buildSummaryDetailed,
  buildTombstoneEvent,
  computeTurnsSinceLastCompact,
  findOpenTurnStartSeq,
  getActiveSurfaceEvents,
  hasActiveHostCompaction,
  planColdArchive,
  planCompaction,
  planDropWrite,
  planTailPrune,
  redactSensitiveText,
  selectRunsForRange,
} from '../core/planner.mjs'
import {
  DEFAULT_IN_TURN_MAX_ITEMS,
  deriveMessageForPricing,
  estimateMessageTokens,
  planInTurnObservationMasking,
  planObservationMasking,
} from '../core/observation-masking.mjs'
import { planPhoneSkillsStrip } from '../core/phone-skills-cleaner.mjs'
import { PRESET } from '../contracts/preset.mjs'
import {
  buildFastSessionEventView,
  inspectLiveSessionFastState,
  supportsFastSessionSurface,
} from '../core/session-surface-adapter.mjs'
import { streamZstdFileLinesSync } from '../storage/zstd.mjs'
import { readZstdSeqRangeSync } from '../storage/zstd-frame-index.mjs'
import {
  applyCursorCap,
  computeDynamicMemuEmergencyPercent,
  createMemuFoldSession,
  decideMemuGate,
  describeMemuLinkage,
  getDefaultMemuLink,
  getMemuSyncState,
  resolveReservedCompletionTokensAsync,
} from '../host/memu-coordination.mjs'

export { hasActiveHostCompaction }

const MAX_DEBUG_LOG_BYTES = 2 * 1024 * 1024
const MAX_NOISE_RUNS_PER_TURN = 45
export const MAX_SEQ_SPAN = 10000
export const MAX_EXPANDED_SEQS = 10000
export const MAX_SESSION_EVENTS = 250_000

const RELEVANT_EVENT_TYPES = Object.freeze(
  new Set([
    'system/message',
    'developer/message',
    'user/message',
    'assistant/message',
    'tool/result',
    'tool/call',
    'turn/start',
    'turn/end',
    'compaction/start',
    'compaction/end',
    'compaction/prune',
    'request/header',
    'request/context',
    'model/selection',
    'session/title',
  ])
)

const defaultInFlightSessions = new Set()

export function getInFlightSet(options = {}) {
  return options?.inFlightSessions instanceof Set
    ? options.inFlightSessions
    : defaultInFlightSessions
}

export function logWarn(ctx, message) {
  if (typeof ctx?.logger?.warn === 'function') {
    ctx.logger.warn(message)
  } else {
    console.warn(`[${PLUGIN_NAME}] ${message}`)
  }
}

function createLogger(debugLogPath) {
  return (msg) => {
    if (!debugLogPath) return
    try {
      fs.mkdirSync(path.dirname(debugLogPath), { recursive: true })
      try {
        const st = fs.statSync(debugLogPath)
        if (st.size >= MAX_DEBUG_LOG_BYTES) {
          fs.renameSync(debugLogPath, `${debugLogPath}.1`)
        }
      } catch {
        // 日志文件尚不存在时不需轮转
      }
      fs.appendFileSync(debugLogPath, `${new Date().toISOString()} ${redactSensitiveText(msg)}\n`)
    } catch {
      // 日志写入失败不影响主流程
    }
  }
}

export function resolveSessionId(session, event) {
  return session?.header?.id ?? session?.id ?? session?.sessionId ?? event?.sessionId ?? null
}

export function resolveSessionCwd(session) {
  const cwd = session?.header?.cwd ?? session?.cwd ?? ''
  return typeof cwd === 'string' ? cwd.trim() : ''
}

export function expandSeqRanges(raw) {
  if (!Array.isArray(raw)) return undefined
  const expanded = []
  for (const item of raw) {
    if (expanded.length >= MAX_EXPANDED_SEQS) break
    if (Number.isSafeInteger(item) && item >= 0) {
      expanded.push(item)
    } else if (Array.isArray(item) && item.length === 2) {
      const [start, end] = item
      if (
        Number.isSafeInteger(start) &&
        Number.isSafeInteger(end) &&
        start >= 0 &&
        end >= start &&
        end - start <= MAX_SEQ_SPAN
      ) {
        for (let s = start; s <= end && expanded.length < MAX_EXPANDED_SEQS; s += 1) {
          expanded.push(s)
        }
      }
    }
  }
  return expanded
}

function slimParsedSessionEvent(parsed, maxSeqExclusive) {
  if (!parsed || typeof parsed !== 'object' || parsed.type === 'session') {
    return null
  }
  if (
    Number.isFinite(maxSeqExclusive) &&
    typeof parsed.seq === 'number' &&
    parsed.seq >= maxSeqExclusive
  ) {
    return null
  }
  if (
    typeof parsed.type === 'string' &&
    parsed.surfaceOp === undefined &&
    !RELEVANT_EVENT_TYPES.has(parsed.type)
  ) {
    return null
  }
  if (parsed.type === 'session/title') {
    const title = typeof parsed.data?.title === 'string' ? parsed.data.title : ''
    if (!title.trim()) return null
    return {
      ...(typeof parsed.seq === 'number' ? { seq: parsed.seq } : {}),
      type: 'session/title',
      ...(parsed.time !== undefined ? { time: parsed.time } : {}),
      data: { title },
    }
  }
  if (parsed.type === 'request/header') {
    const cfg = parsed.data?.header?.config ?? parsed.data?.config
    const slimCfg =
      cfg && typeof cfg === 'object'
        ? {
            ...(cfg.provider !== undefined ? { provider: cfg.provider } : {}),
            ...(cfg.model !== undefined ? { model: cfg.model } : {}),
            ...(Number.isFinite(cfg.maxTokens) ? { maxTokens: cfg.maxTokens } : {}),
          }
        : {}
    return {
      ...(typeof parsed.seq === 'number' ? { seq: parsed.seq } : {}),
      type: 'request/header',
      ...(parsed.time !== undefined ? { time: parsed.time } : {}),
      data: { header: { config: slimCfg } },
    }
  }
  if (parsed.type === 'assistant/message' && parsed.data && typeof parsed.data === 'object') {
    delete parsed.data.stream
    if (parsed.data.usage && typeof parsed.data.usage === 'object') {
      const u = parsed.data.usage
      const dshSum =
        (Number.isFinite(u.uncachedInputTokens) ? Math.max(0, u.uncachedInputTokens) : 0) +
        (Number.isFinite(u.cacheReadTokens) ? Math.max(0, u.cacheReadTokens) : 0) +
        (Number.isFinite(u.cacheWriteTokens) ? Math.max(0, u.cacheWriteTokens) : 0)
      const inp =
        dshSum > 0
          ? Math.round(dshSum)
          : Number.isFinite(u.inputTokens) && u.inputTokens > 0
            ? Math.round(u.inputTokens)
            : Number.isFinite(u.promptTokens) && u.promptTokens > 0
              ? Math.round(u.promptTokens)
              : 0
      if (inp > 0) parsed._usageInputTokens = inp
    }
    delete parsed.data.usage
    delete parsed.data.providerMetadata
    const content = parsed.data?.message?.content
    if (Array.isArray(content)) {
      for (const part of content) {
        if (
          part &&
          (part.type === 'reasoning' ||
            part.type === 'thinking' ||
            part.type === 'redacted_thinking')
        ) {
          delete part.signature
          delete part.providerMetadata
        }
      }
    }
  }
  if (parsed.sourceEventSeqs !== undefined) {
    parsed.sourceEventSeqs = expandSeqRanges(parsed.sourceEventSeqs)
  }
  return parsed
}

const SESSION_PATH_CACHE_TTL_MS = 60_000
const SESSION_PATH_CACHE_MAX = 128
const SESSION_EVENTS_CACHE_MAX = 4
const SESSION_EVENTS_CACHE_MAX_EVENTS = 15_000

const sessionPathCache = new Map()
const sessionEventsCache = new Map()

export function clearSessionReadCache() {
  sessionPathCache.clear()
  sessionEventsCache.clear()
}

function rememberSessionPath(cacheKey, targetFile) {
  if (sessionPathCache.size >= SESSION_PATH_CACHE_MAX) {
    const oldest = sessionPathCache.keys().next().value
    if (oldest !== undefined) sessionPathCache.delete(oldest)
  }
  sessionPathCache.set(cacheKey, { file: targetFile, expiresAt: Date.now() + SESSION_PATH_CACHE_TTL_MS })
}

function resolveSessionArchivePath(sid, sessionsRoot) {
  const cacheKey = `${sessionsRoot}\0${sid}`
  const cached = sessionPathCache.get(cacheKey)
  if (cached && cached.expiresAt > Date.now()) {
    if (fs.existsSync(cached.file)) return cached.file
    sessionPathCache.delete(cacheKey)
  }

  // 优先检查两个直达路径，99% 场景直接命中，避免在 proot / WSL 跨盘下无谓 readdirSync
  const directCandidates = [
    path.join(sessionsRoot, `session-${sid}`, 'session.v4.jsonl.zstd'),
    path.join(sessionsRoot, sid, 'session.v4.jsonl.zstd'),
  ]
  for (const candidate of directCandidates) {
    if (fs.existsSync(candidate)) {
      rememberSessionPath(cacheKey, candidate)
      return candidate
    }
  }

  let entries = []
  try {
    entries = fs.readdirSync(sessionsRoot, { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink?.()) continue
    for (const leaf of [`session-${sid}`, sid]) {
      const candidate = path.join(sessionsRoot, entry.name, leaf, 'session.v4.jsonl.zstd')
      if (fs.existsSync(candidate)) {
        rememberSessionPath(cacheKey, candidate)
        return candidate
      }
    }
  }
  return null
}

function readCachedSessionEvents(targetFile, stat) {
  const hit = sessionEventsCache.get(targetFile)
  if (!hit) return null
  const ageMs = Date.now() - Number(stat.mtimeMs)
  if (
    ageMs >= 25 &&
    hit.mtimeNs === stat.mtimeNs &&
    hit.ctimeNs === stat.ctimeNs &&
    hit.size === stat.size &&
    hit.ino === stat.ino
  ) {
    sessionEventsCache.delete(targetFile)
    sessionEventsCache.set(targetFile, hit)
    return hit.events.slice()
  }
  sessionEventsCache.delete(targetFile)
  return null
}

function writeCachedSessionEvents(targetFile, stat, events) {
  if (!stat || !Array.isArray(events) || events.length === 0) return
  if (events.length > SESSION_EVENTS_CACHE_MAX_EVENTS) return
  if (sessionEventsCache.has(targetFile)) {
    sessionEventsCache.delete(targetFile)
  } else if (sessionEventsCache.size >= SESSION_EVENTS_CACHE_MAX) {
    const oldest = sessionEventsCache.keys().next().value
    if (oldest !== undefined) sessionEventsCache.delete(oldest)
  }
  sessionEventsCache.set(targetFile, {
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
    size: stat.size,
    ino: stat.ino,
    events: events.slice(),
  })
}

export function readSessionFileEvents(sessionId, dshHome, options = {}) {
  try {
    if (!sessionId || !dshHome) return null
    const sid = normalizeSid(sessionId)
    if (!/^[0-9a-zA-Z-]+$/.test(sid)) return null
    if (typeof zlib.zstdDecompressSync !== 'function') return null

    const sessionsRoot = path.join(dshHome, 'sessions')
    if (!fs.existsSync(sessionsRoot)) return null

    const targetFile = resolveSessionArchivePath(sid, sessionsRoot)
    if (!targetFile) return null

    const maxSeqExclusive = Number.isFinite(options?.maxSeqExclusive)
      ? options.maxSeqExclusive
      : undefined
    const cacheEligible =
      options?.noCache !== true &&
      maxSeqExclusive === undefined &&
      options?.maxCompressedBytes === undefined &&
      options?.maxOutputBytes === undefined &&
      typeof options?.onWarning !== 'function'

    let fileStat = null
    if (cacheEligible) {
      try {
        fileStat = fs.statSync(targetFile, { bigint: true })
        const cached = readCachedSessionEvents(targetFile, fileStat)
        if (cached) return cached
      } catch {
        fileStat = null
      }
    }

    const events = []
    let pendingFrameEvents = []
    let eventCapExceeded = false

    const stats = streamZstdFileLinesSync(
      targetFile,
      {
        onLine: (line) => {
          if (!line || !line.trim()) return true
          try {
            const parsed = JSON.parse(line)
            const slimmed = slimParsedSessionEvent(parsed, maxSeqExclusive)
            if (!slimmed) return true
            if (events.length + pendingFrameEvents.length >= MAX_SESSION_EVENTS) {
              eventCapExceeded = true
              return false
            }
            pendingFrameEvents.push(slimmed)
          } catch {
            // 跳过坏行
          }
          return true
        },
        onFrameEnd: (ok) => {
          if (ok && pendingFrameEvents.length > 0) {
            for (const ev of pendingFrameEvents) {
              events.push(ev)
            }
          }
          pendingFrameEvents = []
        },
      },
      {
        maxCompressedBytes: options?.maxCompressedBytes,
        maxOutputBytes: options?.maxOutputBytes,
        onWarning: (msg) => {
          if (typeof options?.onWarning === 'function') {
            options.onWarning(msg)
          }
          logWarn(options?.ctx, `读取会话 ${sid} 归档时出现异常：${msg}`)
        },
      }
    )

    if (eventCapExceeded) {
      const capMsg = `会话事件数超过 ${MAX_SESSION_EVENTS} 条上限，已中止读取`
      options?.onWarning?.(capMsg)
      logWarn(options?.ctx, `读取会话 ${sid} 归档时出现异常：${capMsg}`)
      return null
    }
    if (stats.bombDetected || stats.limitExceeded) {
      return null
    }
    if (cacheEligible && fileStat && events.length > 0) {
      writeCachedSessionEvents(targetFile, fileStat, events)
    }
    return events.length ? events : null
  } catch {
    return null
  }
}

/**
 * 按 [startSeq, endSeq] 走 RFC 8878 帧偏移增量索引定点读取原始事件（供 recall <20ms 快查）。
 */
export function readSessionSeqRangeEvents(sessionId, dshHome, startSeq, endSeq, options = {}) {
  try {
    if (!sessionId || !Number.isFinite(startSeq) || !Number.isFinite(endSeq)) return null
    const sid = normalizeSid(sessionId)
    if (!/^[0-9a-zA-Z_-]+$/.test(sid)) return null
    let sessionsRoot = ''
    if (typeof options?.sessionsRoot === 'string' && options.sessionsRoot.trim()) {
      sessionsRoot = options.sessionsRoot.trim()
    } else if (typeof dshHome === 'string' && dshHome.trim()) {
      const subSessions = path.join(dshHome, 'sessions')
      sessionsRoot = fs.existsSync(subSessions) ? subSessions : dshHome
    }
    if (!sessionsRoot || !fs.existsSync(sessionsRoot)) return null
    const targetFile = resolveSessionArchivePath(sid, sessionsRoot)
    if (!targetFile) return null
    const rawEvents = readZstdSeqRangeSync(targetFile, startSeq, endSeq, options)
    if (!Array.isArray(rawEvents)) return null
    return rawEvents.map((ev) => slimParsedSessionEvent(ev) || ev).filter(Boolean)
  } catch {
    return null
  }
}

async function resolveLiveEventsOnly(ctx, session, sessionId, customGetEvents, dshHome, options = {}) {
  if (typeof customGetEvents === 'function') {
    const got = await customGetEvents(session, sessionId)
    return Array.isArray(got) ? got : null
  }

  // 两段式 O(N_surface + K_tail) 快路径：超长实时会话避免全量克隆数万条历史事件
  if (
    options?.preferFastSurface !== false &&
    supportsFastSessionSurface(session) &&
    (options?.forceFastSurface === true || session.seq > 1500)
  ) {
    const fast = buildFastSessionEventView(session, {
      keepRecentTurns: options?.keepRecentTurns,
      contextPercentGraceTurns: options?.contextPercentGraceTurns,
      maxTailScan: options?.maxTailScan,
    })
    if (Array.isArray(fast) && fast.length > 0) {
      return fast
    }
  }

  // 优先读取 DSH 0.3+ 异步 readEvents()，回退 0.2.x 原生 snapshotEvents（只读浅数组拷贝不修改原对象）
  if (typeof session?.readEvents === 'function') {
    try {
      const read = await session.readEvents()
      if (Array.isArray(read) && read.length > 0) {
        return [...read]
      }
    } catch {
      // 回落到 snapshotEvents 或其余读取路径
    }
  }

  if (typeof session?.snapshotEvents === 'function') {
    try {
      const snap = session.snapshotEvents()
      if (Array.isArray(snap) && snap.length > 0) {
        return [...snap]
      }
    } catch {
      // 回落到其余读取路径
    }
  }

  if (Array.isArray(session?.log) && session.log.length > 0) {
    const firstSeq = session.log[0]?.seq
    if (firstSeq === 0) {
      return [...session.log]
    }
    if (typeof firstSeq === 'number' && firstSeq > 0) {
      const diskEvents = readSessionFileEvents(sessionId, dshHome, {
        ...options,
        ctx,
        maxSeqExclusive: firstSeq,
      })
      if (Array.isArray(diskEvents) && diskEvents.length > 0) {
        const prefix = diskEvents.filter((e) => typeof e?.seq === 'number' && e.seq < firstSeq)
        return [...prefix, ...session.log]
      }
    }
    return [...session.log]
  }

  if (typeof session?.getEvents === 'function') {
    const got = await session.getEvents()
    return Array.isArray(got) ? got : null
  }
  if (typeof session?.listEvents === 'function') {
    const got = await session.listEvents()
    return Array.isArray(got) ? got : null
  }
  if (Array.isArray(session?.events)) {
    return session.events
  }
  const sessionsSvc = safeGetService(ctx, 'sessions')
  if (typeof sessionsSvc?.getEvents === 'function') {
    const got = await sessionsSvc.getEvents(sessionId)
    return Array.isArray(got) ? got : null
  }
  return null
}

export async function resolveSessionEvents(
  ctx,
  session,
  sessionId,
  customGetEvents,
  dshHome,
  options = {}
) {
  const live = await resolveLiveEventsOnly(ctx, session, sessionId, customGetEvents, dshHome, options)
  if (Array.isArray(live) && live.length > 0) {
    return live
  }
  if (typeof customGetEvents === 'function') {
    return live
  }

  const fromFile = readSessionFileEvents(sessionId, dshHome, { ...options, ctx })
  if (Array.isArray(fromFile) && fromFile.length > 0) {
    return fromFile
  }

  return null
}

function matchesExpectedSurfaceSlice(nodes, run) {
  if (!Array.isArray(nodes) || !run) return false
  const expected =
    Array.isArray(run.surfaceNodes) && run.surfaceNodes.length > 0
      ? run.surfaceNodes
      : run.sourceEventSeqs
  if (!Array.isArray(expected) || expected.length === 0) return false
  const startIdx = nodes.indexOf(run.startSeq)
  const endIdx = nodes.indexOf(run.endSeq)
  if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
    return false
  }
  const slice = nodes.slice(startIdx, endIdx + 1)
  if (slice.length !== expected.length) {
    return false
  }
  for (let i = 0; i < slice.length; i += 1) {
    if (slice[i] !== expected[i]) {
      return false
    }
  }
  return true
}

export function isRunStillOnSurface(session, run, liveEvents = null) {
  if (!run) return false
  if (session?.surface !== undefined) {
    const nodes = session.surface?.nodes
    if (!Array.isArray(nodes)) return false
    if (!matchesExpectedSurfaceSlice(nodes, run)) return false
    if (Array.isArray(liveEvents)) {
      const derivedNodes = getActiveSurfaceEvents(liveEvents).map((e) => e.seq)
      if (!matchesExpectedSurfaceSlice(derivedNodes, run)) return false
    }
    return true
  }
  if (Array.isArray(liveEvents)) {
    const derivedNodes = getActiveSurfaceEvents(liveEvents).map((e) => e.seq)
    return matchesExpectedSurfaceSlice(derivedNodes, run)
  }
  return false
}

const RUNTIME_ONLY_TOMBSTONE_KEYS = Object.freeze(['absorbed', 'messageData'])

const TURN_SCOPED_EVENT_TYPES = new Set([
  'tool/result',
  'tool/call',
  'system/message',
  'developer/message',
  'assistant/message',
  'assistant/thought',
  'assistant/reasoning',
  'request/header',
  'request/context',
])

export function isDshMultiArgSession(session) {
  if (typeof session?.append !== 'function') return false
  if (session.append.length >= 2) return true
  return Boolean(
    session.surfaceManager ||
      (typeof session.readEvents === 'function' && typeof session.deriveMessages === 'function')
  )
}

const NON_BATCH_SESSIONS = new WeakSet()

function isBatchAppendUnsupportedError(err) {
  const msg = String(err?.message ?? err ?? '')
  return (
    /only accepts known core event types/i.test(msg) ||
    /unknown event type/i.test(msg) ||
    (err instanceof TypeError && /event type|must be a string|known.*event/i.test(msg))
  )
}

export function isNativeBatchCapableSession(session) {
  if (!session || typeof session !== 'object') return false
  if (NON_BATCH_SESSIONS.has(session)) return false
  return Boolean(
    isDshMultiArgSession(session) &&
      typeof session?.eventAt === 'function' &&
      (Array.isArray(session?.surface?.nodes) || Boolean(session?.surfaceManager))
  )
}

/**
 * 精确解析本次 surfaceOp:replace 实际覆盖的活跃节点列表与影子计费载荷。
 * - 优先直接读取宿主 session.surface.nodes 切片 + session.eventAt(seq)；
 * - 绝不误抄 drop/absorb 的历史 sourceEventSeqs，也绝不伪造 2 元素残缺切片，确保与 dsh-token-meter 及 v4 不变量 100% 对齐。
 */
function buildShadowPrunePayload(ctx, session, startSeq, endSeq, fallbackEvents = null) {
  let shadowedSeqs = []
  let shadowedEvents = []

  if (Array.isArray(session?.surface?.nodes) && typeof session?.eventAt === 'function') {
    const nodes = session.surface.nodes
    const startIdx = nodes.indexOf(startSeq)
    const endIdx = nodes.indexOf(endSeq)
    if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
      throw new Error(
        `appendPricedSurfaceReplace: range ${startSeq}-${endSeq} is no longer contiguous on live surface`
      )
    }
    shadowedSeqs = nodes.slice(startIdx, endIdx + 1)
    shadowedEvents = shadowedSeqs.map((s) => session.eventAt(s))
  } else if (Array.isArray(fallbackEvents) && fallbackEvents.length > 0) {
    const active = getActiveSurfaceEvents(fallbackEvents)
    const seqs = active.map((e) => e.seq)
    const startIdx = seqs.indexOf(startSeq)
    const endIdx = seqs.indexOf(endSeq)
    if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
      shadowedSeqs = seqs.slice(startIdx, endIdx + 1)
      shadowedEvents = active.slice(startIdx, endIdx + 1)
    } else if (startSeq === endSeq) {
      const bySeq = new Map(fallbackEvents.map((e) => [e?.seq, e]))
      shadowedSeqs = [startSeq]
      shadowedEvents = [bySeq.get(startSeq)].filter(Boolean)
    } else {
      throw new Error(
        `appendPricedSurfaceReplace: cannot resolve contiguous surface slice for ${startSeq}-${endSeq}`
      )
    }
  } else if (startSeq === endSeq) {
    shadowedSeqs = [startSeq]
  } else {
    throw new Error(
      `appendPricedSurfaceReplace: missing surface snapshot to resolve multi-node slice ${startSeq}-${endSeq}`
    )
  }

  let shadowedTokenCount = 0
  for (const ev of shadowedEvents) {
    const derived = deriveMessageForPricing(session, ev)
    if (derived !== null) {
      shadowedTokenCount += estimateMessageTokens(ctx, derived)
    }
  }

  return {
    shadowedRange: { start: startSeq, end: endSeq },
    shadowedSeqs,
    shadowedTokenCount,
  }
}

/**
 * 统一影子计费替换原语：
 * - DSH 0.3/0.4 原生批写宿主：走原子 session.append([['compaction/prune', pruneData], [type, data, opts]])，
 *   全批预校验失败零落盘，彻底杜绝残留孤立 claim 崩投影；
 * - 旧宿主非原子多参 append：默认保守跳过 compaction/prune（避免半成半败留下孤立 claim），
 *   仅在显式 forceEmitPrune 时写双事件；
 * - 严禁发送 compaction/start / compaction/end。
 */
export async function appendPricedSurfaceReplace(
  ctx,
  session,
  sessionId,
  { eventType, msgData, wireEvent, replaceOpts, fallbackEvents = null, forceEmitPrune = false },
  customAppendEvent = null
) {
  const op = replaceOpts?.surfaceOp
  const isReplace = op && typeof op === 'object' && op.op === 'replace'
  const canPrice = Boolean(isReplace && eventType !== 'system/message')

  const startSeq = isReplace ? op.startSeq : null
  const endSeq = isReplace ? op.endSeq : null
  const nativeBatch = isNativeBatchCapableSession(session)
  const emitPrune = Boolean(canPrice && (nativeBatch || forceEmitPrune))
  const pruneData = emitPrune
    ? buildShadowPrunePayload(ctx, session, startSeq, endSeq, fallbackEvents)
    : null

  if (
    pruneData &&
    (pruneData.shadowedRange.start !== startSeq || pruneData.shadowedRange.end !== endSeq)
  ) {
    throw new Error(
      `appendPricedSurfaceReplace: claim range mismatch ${pruneData.shadowedRange.start}-${pruneData.shadowedRange.end} != ${startSeq}-${endSeq}`
    )
  }

  if (typeof customAppendEvent === 'function') {
    if (pruneData) {
      await customAppendEvent(session, { type: 'compaction/prune', data: pruneData }, sessionId)
    }
    await customAppendEvent(session, wireEvent, sessionId)
    return { appended: true, pruneData }
  }

  if (typeof session?.appendEvent === 'function') {
    if (pruneData) {
      await session.appendEvent({ type: 'compaction/prune', data: pruneData })
    }
    await session.appendEvent(wireEvent)
    return { appended: true, pruneData }
  }

  if (typeof session?.append === 'function') {
    if (nativeBatch && pruneData) {
      try {
        const appendedRes = await session.append([
          ['compaction/prune', pruneData],
          [eventType, msgData, replaceOpts],
        ])
        const appendedSeq = Array.isArray(appendedRes)
          ? appendedRes[appendedRes.length - 1]?.seq
          : appendedRes?.seq
        return {
          appended: true,
          pruneData,
          atomicBatch: true,
          ...(typeof appendedSeq === 'number' ? { seq: appendedSeq } : {}),
        }
      } catch (err) {
        if (!isBatchAppendUnsupportedError(err)) throw err
        // DSH 0.2.2-rc.1 等旧宿主具备 surface/eventAt 但 append 仅接受单事件类型：
        // 标记该会话不支持批写，并按旧宿主策略保守跳过 compaction/prune 回退多参 append（避免孤立 claim）。
        NON_BATCH_SESSIONS.add(session)
        const fallbackRes = await session.append(eventType, msgData, replaceOpts)
        const fallbackSeq = typeof fallbackRes?.seq === 'number' ? fallbackRes.seq : undefined
        return {
          appended: true,
          pruneData: null,
          fallbackFromBatch: true,
          ...(fallbackSeq !== undefined ? { seq: fallbackSeq } : {}),
        }
      }
    }
    if (isDshMultiArgSession(session)) {
      // 旧 0.2.x 非原子宿主仅在 forceEmitPrune 时发 prune，常规压缩保守跳过 prune 杜绝孤立 claim
      if (pruneData) {
        const p1 = session.append('compaction/prune', pruneData)
        const p2 = session.append(eventType, msgData, replaceOpts)
        await p1
        const r2 = await p2
        return {
          appended: true,
          pruneData,
          ...(typeof r2?.seq === 'number' ? { seq: r2.seq } : {}),
        }
      }
      const r = await session.append(eventType, msgData, replaceOpts)
      return {
        appended: true,
        pruneData: null,
        ...(typeof r?.seq === 'number' ? { seq: r.seq } : {}),
      }
    }
    if (pruneData) {
      await session.append({ type: 'compaction/prune', data: pruneData })
    }
    const r = await session.append(wireEvent)
    return {
      appended: true,
      pruneData,
      ...(typeof r?.seq === 'number' ? { seq: r.seq } : {}),
    }
  }

  if (typeof session?.controller?.appendEvent === 'function') {
    if (pruneData) {
      await session.controller.appendEvent({ type: 'compaction/prune', data: pruneData })
    }
    await session.controller.appendEvent(wireEvent)
    return { appended: true, pruneData }
  }

  const sessionsSvc = safeGetService(ctx, 'sessions')
  if (typeof sessionsSvc?.appendEvent === 'function') {
    if (pruneData) {
      await sessionsSvc.appendEvent(sessionId, { type: 'compaction/prune', data: pruneData })
    }
    await sessionsSvc.appendEvent(sessionId, wireEvent)
    return { appended: true, pruneData }
  }

  return {
    appended: false,
    reason: 'host_append_api_unavailable',
  }
}

export function hasOpenTurn(events = []) {
  if (!Array.isArray(events) || events.length === 0) return false
  let open = false
  const sorted = [...events]
    .filter((e) => e && typeof e.seq === 'number')
    .sort((a, b) => a.seq - b.seq)
  for (const e of sorted) {
    if (e.type === 'turn/start') open = true
    else if (e.type === 'turn/end') open = false
  }
  return open
}

/**
 * DSH v4 写事件红线守卫：
 * turn===null（非 open turn）时严禁写入 turn-scoped 事件（tool/result、system/message、developer/message、assistant/* 等）。
 */
export function isSafeSurfaceEventForTurnState(event, inOpenTurn) {
  if (!event || typeof event !== 'object') return false
  const type = String(event.type ?? '')
  if (!type) return false
  if (inOpenTurn) return true
  if (type === 'compaction/prune') return true
  if (type === 'user/message') {
    const srcKind = String(event?.source?.kind ?? event?.data?.source?.kind ?? '')
    return srcKind !== 'compact-checkpoint'
  }
  if (TURN_SCOPED_EVENT_TYPES.has(type) || type.startsWith('assistant/') || type.startsWith('request/')) {
    return false
  }
  return true
}

/** 剥离只在插件内部使用的字段，避免写进宿主日志。 */
export function toWireTombstone(tombstone) {
  const wire = { ...tombstone }
  for (const key of RUNTIME_ONLY_TOMBSTONE_KEYS) delete wire[key]
  return wire
}

async function appendTombstoneToSession(ctx, session, sessionId, rawTombstone, customAppendEvent, options = {}) {
  const tombstone = toWireTombstone(rawTombstone)
  if (options?.inOpenTurn === false && !isSafeSurfaceEventForTurnState(tombstone, false)) {
    return {
      appended: false,
      reason: 'outside_open_turn_blocked',
    }
  }
  const msgData =
    rawTombstone?.messageData && typeof rawTombstone.messageData === 'object'
      ? { ...rawTombstone.messageData, id: tombstone.id }
      : {
          id: tombstone.id,
          role: 'user',
          content: tombstone.content,
          source: tombstone.source,
        }
  const replaceOpts = {
    surfaceOp: tombstone.surfaceOp,
    sourceEventSeqs: tombstone.sourceEventSeqs,
  }
  return appendPricedSurfaceReplace(
    ctx,
    session,
    sessionId,
    {
      eventType: tombstone.type,
      msgData,
      wireEvent: tombstone,
      replaceOpts,
      fallbackEvents: options?.liveEvents ?? null,
      forceEmitPrune: options?.emitShadowPrune === true,
    },
    customAppendEvent
  )
}

export async function applyInPlacePrunesToSession(
  ctx,
  session,
  sessionId,
  items = [],
  customAppendEvent = null,
  pruneOptions = {}
) {
  const applied = []
  let savedChars = 0
  let memuStop = null
  const maxItemSeq = items.reduce(
    (m, it) => Math.max(m, Number.isSafeInteger(it?.targetSeq) ? it.targetSeq : 0),
    0
  )
  const plannedThroughSeq = Math.max(
    maxItemSeq,
    Number.isSafeInteger(pruneOptions?.plannedThroughSeq) ? pruneOptions.plannedThroughSeq : 0
  )
  const liveSnapshot = Array.isArray(pruneOptions?.events)
    ? pruneOptions.events
    : typeof session?.snapshotEvents === 'function'
      ? session.snapshotEvents()
      : Array.isArray(session?.log)
        ? session.log
        : null
  const allowToolResultReplace =
    typeof pruneOptions?.allowToolResultReplace === 'boolean'
      ? pruneOptions.allowToolResultReplace
      : liveSnapshot
        ? hasOpenTurn(liveSnapshot)
        : false

  for (const item of items) {
    // DSH v4 持久化硬契约：tool/result replacement 绝不允许出现在 open turn 外（逐项动态复检）
    if (item.eventType === 'tool/result') {
      const fastState = inspectLiveSessionFastState(session)
      let curOpen
      if (fastState !== null) {
        curOpen = fastState.inOpenTurn
      } else {
        const curSnapshot =
          typeof session?.snapshotEvents === 'function'
            ? session.snapshotEvents()
            : Array.isArray(session?.log)
              ? session.log
              : liveSnapshot
        curOpen =
          typeof pruneOptions?.allowToolResultReplace === 'boolean' && curSnapshot === liveSnapshot
            ? allowToolResultReplace
            : curSnapshot
              ? hasOpenTurn(curSnapshot)
              : false
      }
      if (!curOpen) continue
    }
    if (session?.surface?.nodes && Array.isArray(session.surface.nodes)) {
      if (!session.surface.nodes.includes(item.targetSeq)) continue
    }
    if (pruneOptions?.memu?.fold) {
      const permit = await pruneOptions.memu.fold.beforeWrite({
        throughSeq: Math.max(plannedThroughSeq, Number(item.targetSeq) || 0),
      })
      if (!permit?.ok) {
        memuStop = permit?.reason || 'memu_denied'
        break
      }
    }
    const replaceOpts = {
      surfaceOp: { op: 'replace', startSeq: item.targetSeq, endSeq: item.targetSeq },
      sourceEventSeqs: [item.targetSeq],
    }
    const wireEvent = {
      type: item.eventType,
      ...(item.eventType === 'tool/result'
        ? { data: item.nextData }
        : { ...item.nextMessage, data: item.nextData }),
      ...replaceOpts,
    }
    const res = await appendPricedSurfaceReplace(
      ctx,
      session,
      sessionId,
      {
        eventType: item.eventType,
        msgData: item.nextData,
        wireEvent,
        replaceOpts,
        fallbackEvents: item.event ? [item.event] : liveSnapshot,
        // 对旧 0.2.x 非原子多参宿主保守跳过 compaction/prune，避免半成半败留下孤立 claim；原生批写宿主自动原子写 prune，单参/mock 仍写 prune
        forceEmitPrune: !isDshMultiArgSession(session) || isNativeBatchCapableSession(session),
      },
      customAppendEvent
    )
    if (!res.appended) break

    applied.push(item)
    savedChars += Number(item.savedChars) || 0
    if (pruneOptions?.memu?.fold) {
      pruneOptions.memu.fold.recordWrite({ sourceEventSeqs: [item.targetSeq] })
    }
  }
  return { applied, savedChars, memuStop }
}

/**
 * Open turn 内（agent/pre-step, step > 3）的步间 0-Token 观察遮蔽防爆断路器：
 * - 仅遮蔽当前 open turn 内距当前步 >= 3 步、单次最多 20 条大体积 tool/result（无 8,192 字上限）；
 * - 累计未遮蔽工具输出 >= 48,000 字或窗口占比接近动态紧急线时触发；
 * - MemU 协同严格遵守在途整理/外部折叠互斥红线（申请许可并提交撤销通知，被拒则本轮让路）。
 */
export async function runInTurnObservationMaskingForSession(ctx, session, options = {}) {
  const sessionId = resolveSessionId(session)
  const normSid = normalizeSid(sessionId)
  if (!normSid) return { executed: false, reason: 'missing_session_id', maskedCount: 0, savedChars: 0 }
  if (isMemuInternalSession(sessionId, session)) {
    return { executed: false, reason: 'memu_internal_session', maskedCount: 0, savedChars: 0 }
  }
  const inFlight = getInFlightSet(options)
  const shouldAcquireLock = options.lockHeldByCaller !== true
  if (shouldAcquireLock && inFlight.has(normSid)) {
    return { executed: false, reason: 'in_flight', maskedCount: 0, savedChars: 0 }
  }
  const fastState = inspectLiveSessionFastState(session)
  if (fastState && (!fastState.inOpenTurn || fastState.hasActiveCompaction)) {
    return {
      executed: false,
      reason: fastState.hasActiveCompaction ? 'host_compaction_active' : 'outside_open_turn',
      maskedCount: 0,
      savedChars: 0,
    }
  }

  if (shouldAcquireLock) inFlight.add(normSid)
  let memu = null
  try {
    const dshHome = resolveDshHome(ctx, options.dshHome)
    const configPath = resolveConfigPath(ctx, { configPath: options.configPath, dshHome })
    const effectiveConfig = loadConfig(configPath)
    if (!effectiveConfig.enabled || effectiveConfig.observationMaskingEnabled !== true) {
      return { executed: false, reason: 'disabled', maskedCount: 0, savedChars: 0 }
    }
    const events = await resolveSessionEvents(
      ctx,
      session,
      sessionId,
      options.getEvents,
      dshHome,
      {
        ...options,
        keepRecentTurns: effectiveConfig.keepRecentTurns,
        contextPercentGraceTurns: effectiveConfig.contextPercentGraceTurns,
      }
    )
    if (!Array.isArray(events) || events.length === 0) {
      return { executed: false, reason: 'no_events', maskedCount: 0, savedChars: 0 }
    }
    if (hasActiveHostCompaction(events)) {
      return { executed: false, reason: 'host_compaction_active', maskedCount: 0, savedChars: 0 }
    }

    const curationDir = resolveCurationDir(ctx, { ...options, dshHome })
    const curationState = loadCurationState(curationDir, sessionId)
    const pinnedSeqs = getActivePinnedSeqs(curationState, events)

    let inferredStep = Number.isFinite(options.step) ? Math.floor(options.step) : null
    if (inferredStep === null && options.forceTrigger === true) {
      const openSeq = findOpenTurnStartSeq(events)
      if (openSeq !== null) {
        const active = getActiveSurfaceEvents(events)
        let steps = 0
        let maxExplicitStep = 0
        for (const ev of active) {
          if (!ev || ev.seq <= openSeq) continue
          if (ev.type === 'assistant/message') steps += 1
          const explicit = ev?.data?.step
          if (Number.isFinite(explicit) && explicit > maxExplicitStep) {
            maxExplicitStep = Math.floor(explicit)
          }
        }
        inferredStep = Math.max(steps + 1, maxExplicitStep, 2)
      }
    }
    const planned = planInTurnObservationMasking(events, effectiveConfig, {
      currentStep: inferredStep ?? options.step,
      minStepsBehind: options.minStepsBehind ?? 3,
      maxItems: options.maxItems ?? DEFAULT_IN_TURN_MAX_ITEMS,
      pinnedSeqs,
      minChars: options.minChars,
      protectRecentErrors: options.protectRecentErrors,
    })
    if (planned.items.length === 0) {
      return {
        executed: false,
        reason: 'nothing_to_mask',
        maskedCount: 0,
        savedChars: 0,
        inTurnToolChars: planned.inTurnToolChars,
      }
    }

    const minTurnToolChars = Number.isFinite(options.minTurnToolChars) ? options.minTurnToolChars : 48000
    let contextPct = 0
    let contextWindow = fastState?.contextWindow ?? 0
    try {
      const meter = safeGetService(ctx, 'tokenMeter')
      const pressure = typeof meter?.contextPressure === 'function' ? meter.contextPressure(session) : null
      const tok = Number(pressure?.projectedTokens ?? pressure?.pressureTokens ?? 0)
      const cw = Number(pressure?.contextWindow ?? contextWindow ?? 0)
      if (cw > 0) contextWindow = cw
      if (tok > 0 && cw > 0) contextPct = (tok / cw) * 100
    } catch {
      contextPct = 0
    }
    const dynEmergencyPct = computeDynamicMemuEmergencyPercent({
      contextWindow,
      reservedCompletionTokens: await resolveReservedCompletionTokensAsync({
        events,
        contextWindow,
        llm: options.llm ?? safeGetService(ctx, 'llm'),
      }),
      thresholdContextPercent: effectiveConfig.thresholdContextPercent,
      overridePercent: effectiveConfig.memuEmergencyContextPercent,
    })
    const triggerPct =
      Number.isFinite(dynEmergencyPct) && dynEmergencyPct > 0
        ? Math.max(25, Math.floor(dynEmergencyPct * 0.85))
        : Math.max((effectiveConfig.thresholdContextPercent || 18) * 1.5, 30)
    const gatePassed =
      options.forceTrigger === true ||
      planned.inTurnToolChars >= minTurnToolChars ||
      contextPct >= triggerPct
    if (!gatePassed) {
      return {
        executed: false,
        reason: 'below_in_turn_gate',
        maskedCount: 0,
        savedChars: 0,
        inTurnToolChars: planned.inTurnToolChars,
        contextPercent: Number(contextPct.toFixed(2)),
      }
    }

    // 协议红线：紧急保护只绕过游标，不绕过在途整理/外部折叠互斥
    memu = openMemuGate({
      sessionId,
      events,
      config: effectiveConfig,
      options,
      dshHome,
      mode: 'emergency',
      respectCursor: false,
      dbg: () => {},
    })
    if (memu && !memu.gate.proceed) {
      return {
        executed: false,
        reason: memu.gate.reason,
        maskedCount: 0,
        savedChars: 0,
        inTurnToolChars: planned.inTurnToolChars,
      }
    }

    const res = await applyInPlacePrunesToSession(
      ctx,
      session,
      sessionId,
      planned.items,
      options.appendEvent,
      { events, allowToolResultReplace: true, memu }
    )
    return {
      executed: res.applied.length > 0,
      reason: res.applied.length > 0 ? 'in_turn_masked_0token' : (res.memuStop ?? 'append_unavailable'),
      maskedCount: res.applied.length,
      savedChars: res.savedChars,
      inTurnToolChars: planned.inTurnToolChars,
    }
  } finally {
    await finishMemuFold(memu)
    if (shouldAcquireLock) inFlight.delete(normSid)
  }
}

/**
 * 独立执行第一防线：0-Token 观察遮蔽 + 历史 runtime-context dsh-go:phone-skills 精细剥离。
 * 绝不碰最新 1 条 retained runtime-context 快照、keepRecentTurns 与真人对话。
 * 完整接入 inFlight 会话互斥锁与 MemU 协同闸门（beforeWrite / cursorCap / finishMemuFold）。
 */
export async function runObservationMaskAndCleanForSession(ctx, session, options = {}) {
  const sessionId = resolveSessionId(session)
  const normSid = normalizeSid(sessionId)
  if (normSid && isMemuInternalSession(sessionId, session)) {
    return { executed: false, reason: 'memu_internal_session', phoneStrippedCount: 0, maskedCount: 0, savedChars: 0 }
  }
  const inFlight = getInFlightSet(options)
  const shouldAcquireLock = Boolean(normSid && options.lockHeldByCaller !== true)
  if (shouldAcquireLock) {
    if (inFlight.has(normSid)) {
      return { executed: false, reason: 'in_flight', phoneStrippedCount: 0, maskedCount: 0, savedChars: 0 }
    }
    inFlight.add(normSid)
  }

  let memu = null
  try {
    const dshHome = resolveDshHome(ctx, options.dshHome)
    const configPath = resolveConfigPath(ctx, { configPath: options.configPath, dshHome })
    const effectiveConfig = normalizeConfig({
      ...loadConfig(configPath),
      ...(Number.isFinite(options.keepRecentTurns)
        ? { keepRecentTurns: Math.max(0, Math.floor(options.keepRecentTurns)) }
        : {}),
    })
    // 严守排除名单：任何路径（含 mask_now）绝不越权改写显式排除会话
    if (normSid && Array.isArray(effectiveConfig.excludeSessionIds) && effectiveConfig.excludeSessionIds.includes(normSid)) {
      return { executed: false, reason: 'session_excluded', phoneStrippedCount: 0, maskedCount: 0, savedChars: 0 }
    }
    if (options.autoTrigger && !options.forceTargetMatch && !options.manualTrigger && !options.force && normSid) {
      const targetMatch = matchTargetSession(
        {
          sessionId,
          cwd: resolveSessionCwd(session),
          header: session?.header,
          agentPreset: session?.agentPreset,
        },
        effectiveConfig,
        {
          ctx,
          dshHome,
          fishHomeDir: options.fishHomeDir,
          perchHomeDir: options.perchHomeDir,
          homeJsonPath: options.homeJsonPath,
          lockJsonPath: options.lockJsonPath,
        }
      )
      if (!targetMatch.matched) {
        return { executed: false, reason: 'not_target_session', phoneStrippedCount: 0, maskedCount: 0, savedChars: 0 }
      }
    }
    const events = await resolveSessionEvents(
      ctx,
      session,
      sessionId,
      options.getEvents,
      dshHome,
      {
        ...options,
        keepRecentTurns: effectiveConfig.keepRecentTurns,
        contextPercentGraceTurns: effectiveConfig.contextPercentGraceTurns,
      }
    )
    if (!Array.isArray(events) || events.length === 0) {
      return { executed: false, reason: 'no_events', phoneStrippedCount: 0, maskedCount: 0, savedChars: 0 }
    }
    if (!options.dryRun && hasActiveHostCompaction(events)) {
      return { executed: false, reason: 'host_compaction_active', phoneStrippedCount: 0, maskedCount: 0, savedChars: 0 }
    }
    if (!options.dryRun) {
      memu = openMemuGate({
        sessionId,
        events,
        config: effectiveConfig,
        options,
        dshHome,
        mode: options.force ? 'emergency' : options.autoTrigger ? 'auto' : 'manual',
        dbg: () => {},
      })
      if (memu && !memu.gate.proceed) {
        return {
          executed: false,
          reason: memu.gate.reason,
          phoneStrippedCount: 0,
          maskedCount: 0,
          savedChars: 0,
        }
      }
    }
    const curationDir = resolveCurationDir(ctx, { ...options, dshHome })
    const curationState = sessionId ? loadCurationState(curationDir, sessionId) : { pins: [] }
    const pinnedSeqs = getActivePinnedSeqs(curationState, events)

    const inOpenTurn = hasOpenTurn(events)
    const cursorCap = memu?.gate?.cursorCap ?? null
    const withinCursor = (it) =>
      cursorCap === null || !Number.isFinite(cursorCap) || it.origSeq <= cursorCap
    const phoneItems = (
      effectiveConfig.phoneSkillsStripEnabled !== false ? planPhoneSkillsStrip(events) : []
    ).filter(withinCursor)
    const maskItems = (
      effectiveConfig.observationMaskingEnabled === true && inOpenTurn
        ? planObservationMasking(events, effectiveConfig, { pinnedSeqs, minChars: options.minChars })
        : []
    ).filter(withinCursor)
    const combined = [...phoneItems, ...maskItems]
    if (combined.length === 0) {
      return {
        executed: false,
        reason:
          !inOpenTurn && effectiveConfig.observationMaskingEnabled === true
            ? 'outside_open_turn'
            : 'nothing_to_mask',
        phoneStrippedCount: 0,
        maskedCount: 0,
        savedChars: 0,
      }
    }
    if (options.dryRun) {
      return {
        executed: false,
        dryRun: true,
        reason: 'dry_run',
        phoneStrippedCount: phoneItems.length,
        maskedCount: maskItems.length,
        savedChars: combined.reduce((s, it) => s + (Number(it.savedChars) || 0), 0),
        phoneItems,
        maskItems,
      }
    }
    const res = await applyInPlacePrunesToSession(ctx, session, sessionId, combined, options.appendEvent, {
      events,
      allowToolResultReplace: inOpenTurn,
      memu,
    })
    return {
      executed: res.applied.length > 0,
      reason: res.applied.length > 0 ? 'masked_0token' : (res.memuStop ?? 'append_unavailable'),
      phoneStrippedCount: res.applied.filter((x) => x.kind === 'phone-skills-strip').length,
      maskedCount: res.applied.filter((x) => x.kind === 'mask').length,
      savedChars: res.savedChars,
    }
  } finally {
    await finishMemuFold(memu)
    if (shouldAcquireLock) {
      inFlight.delete(normSid)
    }
  }
}

/**
 * 打开一次 MemU 协同闸门：读取同步状态、做让路/游标决策，并准备惰性折叠许可会话。
 * 任何异常都按 fail-open 处理（视为未安装 MemU），绝不阻塞压缩或主对话。
 */
function openMemuGate({ sessionId, events, config, options, dshHome, mode, respectCursor = true, dbg }) {
  const link = options.memuLink ?? getDefaultMemuLink()
  try {
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
    const sync = getMemuSyncState(link, sessionId, {
      config,
      dshHome,
      memuDataDir: options.memuDataDir,
      nowMs,
    })
    const gate = decideMemuGate(link, sync, {
      mode,
      config: respectCursor ? config : { ...config, memuRespectCursor: false },
      sessionKey: normalizeSid(sessionId),
      nowMs,
    })
    if (sync.source !== 'none') {
      dbg(
        `MemU 协同: 通道=${sync.source} known=${sync.known} bound=${sync.bound} eligible=${sync.consolidationEligible ?? '-'} checked=${sync.checkedThroughSeq ?? '-'} pending=${sync.pendingThroughSeq ?? '-'} 整理中=${Boolean(sync.consolidating?.active)} 模式=${mode} 决策=${gate.reason}${gate.cursorCap !== null ? ` cap=${gate.cursorCap}` : ''}${sync.degraded ? ` degraded=${sync.degraded}` : ''}`
      )
    }
    const fold = createMemuFoldSession({ link, sessionId, events, gate, mode, log: dbg })
    const revalidate = ({ runEndSeq = null } = {}) => {
      if (!link?.service) return { ok: true }
      const checkNow = Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
      const freshSync = getMemuSyncState(link, sessionId, {
        config,
        dshHome,
        memuDataDir: options.memuDataDir,
        nowMs: checkNow,
      })
      if (freshSync.internal) return { ok: false, reason: 'memu_internal_session' }
      if (Boolean(freshSync.bound) !== Boolean(sync.bound)) {
        dbg(`MemU 写入前复查：会话绑定状态发生变化（${sync.bound} -> ${freshSync.bound}），跳过旧摘要写入`)
        return { ok: false, reason: 'memu_state_changed' }
      }
      if (freshSync.bound && (freshSync.libraryId || null) !== (sync.libraryId || null)) {
        dbg(
          `MemU 写入前复查：会话绑定库发生变化（${sync.libraryId || '-'} -> ${freshSync.libraryId || '-'}），提前让路避免换库写入`
        )
        return { ok: false, reason: 'memu_scope_changed' }
      }
      if (!freshSync.bound) return { ok: true }
      const evalSync = fold.hasToken
        ? { ...freshSync, externalFold: { active: false, leaseUntil: null, throughSeq: null } }
        : freshSync
      const freshGate = decideMemuGate(link, evalSync, {
        mode,
        config: respectCursor ? config : { ...config, memuRespectCursor: false },
        sessionKey: normalizeSid(sessionId),
        nowMs: checkNow,
      })
      if (!freshGate.proceed) {
        dbg(`MemU 写入前复查：最新状态要求让路（${freshGate.reason}）`)
        return { ok: false, reason: freshGate.reason }
      }
      if (
        freshGate.cursorCap !== null &&
        Number.isSafeInteger(runEndSeq) &&
        runEndSeq > freshGate.cursorCap
      ) {
        dbg(`MemU 写入前复查：游标/资格已收紧（runEnd=${runEndSeq} > cap=${freshGate.cursorCap}），放弃旧摘要写入`)
        return { ok: false, reason: 'memu_cursor_changed' }
      }
      return { ok: true }
    }
    return { link, sync, gate, fold, revalidate }
  } catch (err) {
    dbg(`MemU 协同闸门异常（已按未安装处理）：${err?.message ?? String(err)}`)
    return null
  }
}

async function finishMemuFold(memu) {
  if (!memu?.fold) return null
  try {
    return await memu.fold.finish()
  } catch {
    return null
  }
}

export async function runCompactionForSession(ctx, session, options = {}) {
  const sessionId = resolveSessionId(session)
  const cwd = resolveSessionCwd(session)
  const normSid = normalizeSid(sessionId)
  const inFlight = getInFlightSet(options)
  const shouldLock = Boolean(normSid) && !options.dryRun && !options.lockHeldByCaller

  let memu = null
  if (shouldLock) {
    if (inFlight.has(normSid)) {
      return { executed: false, reason: 'in_flight', tombstones: [] }
    }
    inFlight.add(normSid)
  }

  try {
    const dshHome = resolveDshHome(ctx, options.dshHome)
    const configPath = resolveConfigPath(ctx, { configPath: options.configPath, dshHome })
    const config = loadConfig(configPath)
    const effectiveConfig = normalizeConfig({
      ...config,
      ...(Number.isFinite(options.keepRecentTurns)
        ? { keepRecentTurns: Math.max(0, Math.floor(options.keepRecentTurns)) }
        : {}),
      ...(typeof options.useLlm === 'boolean' ? { useLlm: options.useLlm } : {}),
    })
    if (Number.isFinite(options.llmTimeoutMs) && options.llmTimeoutMs >= 20) {
      effectiveConfig.llmTimeoutMs = Math.floor(options.llmTimeoutMs)
    }
    const dbg = createLogger(
      resolveDebugLogPath(ctx, effectiveConfig, { ...options, configPath, dshHome })
    )

    if (!effectiveConfig.enabled && !options.forceRun) {
      return { executed: false, reason: 'disabled', tombstones: [] }
    }

    if (!normSid) {
      return {
        executed: false,
        reason: 'not_target_session',
        matchReason: 'missing_session_id',
        tombstones: [],
      }
    }
    if (isMemuInternalSession(sessionId, session)) {
      return {
        executed: false,
        reason: 'memu_internal_session',
        matchReason: 'memu_internal_session',
        tombstones: [],
      }
    }

    let matchReason = 'forced'
    if (!options.forceTargetMatch) {
      if (options.manualTrigger) {
        if (effectiveConfig.excludeSessionIds.includes(normSid)) {
          dbg(`手动触发被拒：会话 ${normSid} 处于排除列表`)
          return {
            executed: false,
            reason: 'not_target_session',
            matchReason: 'excluded',
            tombstones: [],
          }
        }
        if (
          !effectiveConfig.sessionIds.includes(normSid) &&
          cwd &&
          isPathInside(cwd, path.join(dshHome, 'fishbowl-town'))
        ) {
          dbg(`手动触发跳过：会话 ${normSid} 为鱼缸小镇临时会话`)
          return {
            executed: false,
            reason: 'not_target_session',
            matchReason: 'ephemeral_town_session',
            tombstones: [],
          }
        }
        matchReason = 'manual_trigger'
      } else {
        const match = matchTargetSession(
          { sessionId, cwd, header: session?.header, agentPreset: session?.agentPreset },
          effectiveConfig,
          {
            ctx,
            dshHome,
            fishHomeDir: options.fishHomeDir,
            perchHomeDir: options.perchHomeDir,
            homeJsonPath: options.homeJsonPath,
            lockJsonPath: options.lockJsonPath,
          }
        )
        matchReason = match.reason
        if (!match.matched) {
          dbg(`跳过非目标会话 ${normSid} reason=${match.reason}`)
          return {
            executed: false,
            reason: 'not_target_session',
            matchReason: match.reason,
            tombstones: [],
          }
        }
      }
    }

    const events =
      Array.isArray(options.preloadedEvents) && options.preloadedEvents.length > 0
        ? options.preloadedEvents
        : await resolveSessionEvents(
            ctx,
            session,
            sessionId,
            options.getEvents,
            dshHome,
            {
        ...options,
        keepRecentTurns: effectiveConfig.keepRecentTurns,
        contextPercentGraceTurns: effectiveConfig.contextPercentGraceTurns,
      }
          )
    dbg(`会话 ${normSid} 读到事件 ${Array.isArray(events) ? events.length : 'null'} 条`)
    if (!Array.isArray(events) || events.length === 0) {
      return { executed: false, reason: 'no_events', tombstones: [] }
    }

    if (!options.dryRun && hasActiveHostCompaction(events)) {
      dbg(`跳过会话 ${normSid}：检测到宿主原生压缩正在进行（compaction/start 未闭合）`)
      return { executed: false, reason: 'host_compaction_active', tombstones: [] }
    }

    const hasSelectionFilter =
      options.selectedRanges !== undefined ||
      Number.isFinite(options.seqStart) ||
      Number.isFinite(options.seqEnd)
    const ignoreBatchGate = Boolean(
      options.ignoreBatchGate ||
        options.ignoreThreshold ||
        options.manualTrigger ||
        options.forceRun ||
        options.dryRun ||
        hasSelectionFilter
    )
    const enforceBatchGate =
      Boolean(options.autoTrigger || options.enforceBatchGate) && !ignoreBatchGate

    const curationDir = resolveCurationDir(ctx, { ...options, dshHome })
    const curationState = loadCurationState(curationDir, sessionId)
    const pinnedSeqs = getActivePinnedSeqs(curationState, events)
    const activeFoldHints = (curationState.foldHints || []).filter(
      (h) => h && h.status !== 'draft' && h.summaryHint
    )
    let contextPressure = null
    try {
      const meter = safeGetService(ctx, 'tokenMeter')
      if (typeof meter?.contextPressure === 'function' && session) {
        contextPressure = meter.contextPressure(session)
      }
    } catch {
      contextPressure = null
    }

    const plan = planCompaction(events, effectiveConfig, {
      ignoreThreshold: Boolean(options.ignoreThreshold),
      enforceBatchGate,
      ignoreBatchGate,
      ignoreGraceTurns: Boolean(options.ignoreGraceTurns || options.manualTrigger || hasSelectionFilter),
      ignoreDisabled: Boolean(options.forceRun),
      pinnedSeqs,
      foldHints: activeFoldHints,
      contextPressure,
    })
    dbg(
      `计划: shouldCompact=${plan.shouldCompact} reason=${plan.reason} activeChars=${plan.activeChars ?? '-'} runs=${plan.runs?.length ?? 0} match=${matchReason}${plan.contextWatermark?.mode === 'context_percent' ? ` ctx=${plan.contextWatermark.currentPercent}%/${plan.contextWatermark.thresholdContextPercent}% (${plan.contextWatermark.turnsSinceCrossed}/${plan.contextWatermark.graceTurns}轮)` : ''}${plan.batchGate ? ` batch=${plan.batchGate.turnsSinceLastCompact}/${plan.batchGate.minBatchTurns}轮,${plan.batchGate.pendingChars}/${plan.batchGate.minBatchChars}字` : ''}`
    )
    if (!plan.shouldCompact) {
      return { executed: false, reason: plan.reason, plan, tombstones: [] }
    }

    let selectedRuns = hasSelectionFilter
      ? selectRunsForRange(
          plan.runs,
          {
            selectedRanges: options.selectedRanges,
            seqStart: options.seqStart,
            seqEnd: options.seqEnd,
          },
          effectiveConfig
        )
      : plan.runs

    if (hasSelectionFilter && selectedRuns.length === 0) {
      return {
        executed: false,
        reason: 'selection_stale_or_empty',
        plan,
        tombstones: [],
      }
    }

    let stage1Mutated = false
    if (!options.dryRun) {
      const emergencyChars = Math.floor(
        (effectiveConfig.thresholdChars * (effectiveConfig.memuEmergencyPercent || 150)) / 100
      )
      const ctxWindow = Number(
        contextPressure?.contextWindow ?? plan.contextWatermark?.contextWindow ?? 0
      )
      const currentPct = Number(
        plan.contextWatermark?.currentPercent ??
          (ctxWindow > 0 && Number(contextPressure?.pressureTokens) > 0
            ? (Number(contextPressure.pressureTokens) / ctxWindow) * 100
            : 0)
      )
      const dynamicEmergencyPct = computeDynamicMemuEmergencyPercent({
        contextWindow: ctxWindow,
        reservedCompletionTokens: await resolveReservedCompletionTokensAsync({
          events,
          contextWindow: ctxWindow,
          llm: options.llm ?? safeGetService(ctx, 'llm'),
        }),
        thresholdContextPercent: effectiveConfig.thresholdContextPercent,
        overridePercent: effectiveConfig.memuEmergencyContextPercent,
      })
      const hitDynamicEmergency =
        Number.isFinite(dynamicEmergencyPct) &&
        dynamicEmergencyPct > 0 &&
        Number.isFinite(currentPct) &&
        currentPct >= dynamicEmergencyPct
      const memuMode =
        options.emergency === true || (options.manualTrigger && options.force)
          ? 'emergency'
          : options.autoTrigger && !options.manualTrigger
            ? Number(plan.activeChars) >= emergencyChars || hitDynamicEmergency
              ? 'emergency'
              : 'auto'
            : 'manual'
      memu = openMemuGate({
        sessionId,
        events,
        config: effectiveConfig,
        options,
        dshHome,
        mode: memuMode,
        dbg,
      })
      if (memu && !memu.gate.proceed) {
        dbg(`MemU 协同让路：${memu.gate.reason}`)
        return {
          executed: false,
          reason: memu.gate.reason,
          plan,
          tombstones: [],
          memu: describeMemuLinkage(memu.link, memu.sync),
        }
      }
      if (memu && memu.gate.cursorCap !== null) {
        const capped = applyCursorCap(selectedRuns, memu.gate.cursorCap)
        if (capped.length < selectedRuns.length) {
          dbg(`MemU 游标限制：只折叠已整理到 seq ${memu.gate.cursorCap} 的 ${capped.length}/${selectedRuns.length} 段`)
        }
        selectedRuns = capped
        if (selectedRuns.length === 0) {
          return {
            executed: false,
            reason: 'memu_cursor_wait',
            plan,
            tombstones: [],
            memu: describeMemuLinkage(memu.link, memu.sync),
          }
        }
      }

      // 第一防线（批处理高水位触发，绝不逐轮滑窗击穿前缀 KV 缓存）：
      // 先按 MemU cursorCap 过滤并持锁剥离历史 phone-skills 与 open turn 内旧长工具结果（0-Token）
      if (
        !hasSelectionFilter &&
        options.skipObservationMasking !== true &&
        (effectiveConfig.observationMaskingEnabled === true ||
          effectiveConfig.phoneSkillsStripEnabled !== false)
      ) {
        const inOpenTurn = hasOpenTurn(events)
        const stage1Cap = memu?.gate?.cursorCap ?? null
        const withinCursor = (it) =>
          stage1Cap === null || !Number.isFinite(stage1Cap) || it.origSeq <= stage1Cap
        const phoneItems = (
          effectiveConfig.phoneSkillsStripEnabled !== false ? planPhoneSkillsStrip(events) : []
        ).filter(withinCursor)
        const maskItems = (
          effectiveConfig.observationMaskingEnabled === true && inOpenTurn
            ? planObservationMasking(events, effectiveConfig, { pinnedSeqs })
            : []
        ).filter(withinCursor)
        const stage1Items = [...phoneItems, ...maskItems]
        if (stage1Items.length > 0) {
          const maxSelectedRunEnd = selectedRuns.reduce(
            (m, r) => Math.max(m, Number.isSafeInteger(r.displayEndSeq) ? r.displayEndSeq : (r.endSeq || 0)),
            0
          )
          const st1 = await applyInPlacePrunesToSession(
            ctx,
            session,
            sessionId,
            stage1Items,
            options.appendEvent,
            { events, allowToolResultReplace: inOpenTurn, memu, plannedThroughSeq: maxSelectedRunEnd }
          )
          if (st1.applied.length > 0) {
            stage1Mutated = true
            const stripped = st1.applied.filter((x) => x.kind === 'phone-skills-strip').length
            const masked = st1.applied.filter((x) => x.kind === 'mask').length
            dbg(`第一防线 0-Token 清理完成: phone-skills=${stripped}, mask=${masked}, saved=${st1.savedChars}字`)
            const refreshed = await resolveLiveEventsOnly(
              ctx,
              session,
              sessionId,
              options.getEvents,
              dshHome,
              {
                ...options,
                keepRecentTurns: effectiveConfig.keepRecentTurns,
                contextPercentGraceTurns: effectiveConfig.contextPercentGraceTurns,
              }
            )
            if (Array.isArray(refreshed) && refreshed.length > 0) {
              // Stage 1 写盘后重采实时上下文压力，避免 18% 模式复用旧采样误判未达标或按旧超额过压
              let postContextPressure = contextPressure
              const refreshedMeter = safeGetService(ctx, 'tokenMeter')
              if (refreshedMeter && typeof refreshedMeter.contextPressure === 'function') {
                try {
                  const p = refreshedMeter.contextPressure(session)
                  if (p && typeof p === 'object') postContextPressure = p
                } catch {
                  // 保持已有采样
                }
              }
              const postPlan = planCompaction(refreshed, effectiveConfig, {
                ignoreThreshold: Boolean(options.ignoreThreshold),
                enforceBatchGate: false,
                ignoreBatchGate: true,
                ignoreGraceTurns: Boolean(
                  options.ignoreGraceTurns || options.manualTrigger || hasSelectionFilter
                ),
                ignoreDisabled: Boolean(options.forceRun),
                pinnedSeqs,
                foldHints: activeFoldHints,
                contextPressure: postContextPressure,
              })
              if (options.autoTrigger && !options.ignoreThreshold && !postPlan.shouldCompact) {
                return {
                  executed: true,
                  surfaceMutated: true,
                  reason: 'masked_0token_sufficient',
                  maskedCount: masked,
                  phoneStrippedCount: stripped,
                  savedChars: st1.savedChars,
                  plan: postPlan,
                  tombstones: [],
                  ...(memu ? { memu: describeMemuLinkage(memu.link, memu.sync) } : {}),
                }
              }
              // Stage 1 改写了 surface 后，必须立即用最新 postPlan 刷新 selectedRuns，防止 Stage 2 调完 LLM 后被 isRunStillOnSurface 跳过
              if (postPlan.shouldCompact && Array.isArray(postPlan.runs)) {
                let nextRuns = postPlan.runs
                if (memu && memu.gate.cursorCap !== null) {
                  nextRuns = applyCursorCap(nextRuns, memu.gate.cursorCap)
                }
                if (nextRuns.length === 0) {
                  return {
                    executed: true,
                    surfaceMutated: true,
                    reason: 'masked_0token_cursor_wait',
                    maskedCount: masked,
                    phoneStrippedCount: stripped,
                    savedChars: st1.savedChars,
                    plan: postPlan,
                    tombstones: [],
                    ...(memu ? { memu: describeMemuLinkage(memu.link, memu.sync) } : {}),
                  }
                }
                selectedRuns = nextRuns
              } else {
                return {
                  executed: true,
                  surfaceMutated: true,
                  reason: 'masked_0token_sufficient',
                  maskedCount: masked,
                  phoneStrippedCount: stripped,
                  savedChars: st1.savedChars,
                  plan: postPlan,
                  tombstones: [],
                  ...(memu ? { memu: describeMemuLinkage(memu.link, memu.sync) } : {}),
                }
              }
            }
          }
        }
      }
    }

    const llm = options.llm ?? safeGetService(ctx, 'llm')
    let effectiveSummarizer = null
    if (typeof options.summarizer === 'function') {
      effectiveSummarizer = options.summarizer
    } else if (effectiveConfig.useLlm && llm) {
      effectiveSummarizer = createHostLlmSummarizer({
        llm,
        session,
        events,
        config: effectiveConfig,
        sessionId,
        log: (msg) => dbg(msg),
      })
    }

    const tombstones = []
    let memuStop = null
    const maxContentRuns = hasSelectionFilter
      ? Number.isFinite(options.maxRunsLimit)
        ? options.maxRunsLimit
        : 20
      : Number.isFinite(options.maxRunsPerTurn)
        ? options.maxRunsPerTurn
        : plan.contextWatermark?.mode === 'context_percent'
          ? Math.max(effectiveConfig.maxRunsPerTurn, selectedRuns.length)
          : effectiveConfig.maxRunsPerTurn
    const maxNoiseRuns = hasSelectionFilter
      ? Math.max(MAX_NOISE_RUNS_PER_TURN, maxContentRuns)
      : MAX_NOISE_RUNS_PER_TURN
    const noiseRuns = selectedRuns
      .filter((r) => r.kind === 'scrub' || r.kind === 'coalesce' || r.isNoiseOnly === true)
      .slice(0, maxNoiseRuns)
    const contentRuns = selectedRuns
      .filter(
        (r) =>
          r.kind !== 'scrub' && r.kind !== 'coalesce' && r.kind !== 'rollup' && r.isNoiseOnly !== true
      )
      .slice(0, maxContentRuns)
    const rollupRuns = selectedRuns
      .filter((r) => r.kind === 'rollup')
      .slice(0, hasSelectionFilter ? maxContentRuns : 1)
    const runsToDo = [...noiseRuns, ...contentRuns, ...rollupRuns]
    dbg(
      `本轮处理 ${runsToDo.length}/${selectedRuns.length} 段（噪音/快照清理=${noiseRuns.length}, 对话摘要=${contentRuns.length}, 二级合拢=${rollupRuns.length}）`
    )

    if (options.dryRun) {
      const previews = []
      for (const run of runsToDo) {
        let summaryResult
        if (
          (run.kind === 'coalesce' || run.kind === 'scrub') &&
          typeof run.preservedSummaryText === 'string' &&
          run.preservedSummaryText.trim().length > 0
        ) {
          summaryResult = {
            text: run.preservedSummaryText.trim(),
            summarizer: run.kind,
            ...(run.origin ? { origin: run.origin } : {}),
            ...(run.model ? { model: run.model } : {}),
            ...(run.fallbackReason ? { fallbackReason: run.fallbackReason } : {}),
          }
        } else {
          summaryResult = await buildSummaryDetailed(run, effectiveConfig, effectiveSummarizer)
        }
        previews.push({
          startSeq: run.startSeq,
          endSeq: run.endSeq,
          kind: run.kind,
          rawChars: run.rawChars,
          summaryChars: summaryResult.text.length,
          savedChars: Math.max(0, run.rawChars - summaryResult.text.length),
          summarizer: summaryResult.summarizer || 'local',
          origin: summaryResult.origin || 'local',
          ...(summaryResult.model ? { model: summaryResult.model } : {}),
          ...(summaryResult.fallbackReason ? { fallbackReason: summaryResult.fallbackReason } : {}),
          wouldSkipNotShorter:
            !(run.kind === 'coalesce' || run.kind === 'scrub') &&
            summaryResult.text.length >= run.rawChars,
          text: summaryResult.text,
        })
      }
      return {
        executed: false,
        dryRun: true,
        reason: 'dry_run',
        plan,
        previews,
        tombstones: [],
      }
    }

    // 开启五段式增量锚定摘要时必须串行，确保后段可继承前段新生成的锚点基线；否则 2 路受控并发
    const LLM_CONCURRENCY = effectiveConfig.anchoredSummaryEnabled === true ? 1 : 2
    const callerSignal = options.signal ?? null
    const fallbackToLocalOnLlmError = options.fallbackToLocalOnLlmError !== false
    const precomputedSummaries = new Array(runsToDo.length).fill(null)

    if (effectiveSummarizer && runsToDo.length > 1 && LLM_CONCURRENCY > 1) {
      // 按波次（每波 2 路）受控并发生成摘要：仅在已持租约时波次间按需续期，不在首次落盘前提前空占租约
      for (let waveStart = 0; waveStart < runsToDo.length; waveStart += LLM_CONCURRENCY) {
        if (callerSignal?.aborted) break
        if (memu) {
          const waveCheck = memu.revalidate?.()
          if (waveCheck && !waveCheck.ok) {
            memuStop = waveCheck.reason
            break
          }
        }
        if (memu?.fold && typeof memu.fold.renewIfNeeded === 'function') {
          const permit = await memu.fold.renewIfNeeded()
          if (!permit?.ok) {
            memuStop = permit?.reason || 'memu_lease_lost'
            break
          }
        }
        const waveIndices = []
        for (let k = waveStart; k < Math.min(runsToDo.length, waveStart + LLM_CONCURRENCY); k += 1) {
          const r = runsToDo[k]
          if (
            (r.kind === 'coalesce' || r.kind === 'scrub') &&
            typeof r.preservedSummaryText === 'string' &&
            r.preservedSummaryText.trim().length > 0
          ) {
            continue
          }
          waveIndices.push(k)
        }
        if (waveIndices.length === 0) continue
        await Promise.all(
          waveIndices.map(async (idx) => {
            if (callerSignal?.aborted) return
            precomputedSummaries[idx] = await buildSummaryDetailed(
              runsToDo[idx],
              effectiveConfig,
              effectiveSummarizer,
              { signal: callerSignal }
            )
          })
        )
        if (!fallbackToLocalOnLlmError) {
          const waveFailed = waveIndices.some((idx) => {
            const sr = precomputedSummaries[idx]
            return Boolean(sr && sr.summarizer !== 'llm' && sr.fallbackReason)
          })
          if (waveFailed) break
        }
      }
    }

    let chainedAnchorText = ''
    const maxPlannedRunEnd = runsToDo.reduce(
      (m, r) => Math.max(m, Number.isSafeInteger(r.displayEndSeq) ? r.displayEndSeq : (r.endSeq || 0)),
      0
    )
    for (const [i, run] of runsToDo.entries()) {
      if (memuStop) {
        dbg(`第 ${i + 1}/${runsToDo.length} 段前因 MemU 租约终止（${memuStop}），短路停止后续摘要与落盘`)
        break
      }
      if (callerSignal?.aborted) {
        dbg(`第 ${i + 1}/${runsToDo.length} 段前收到取消信号，停止后续落盘`)
        break
      }
      if (effectiveConfig.anchoredSummaryEnabled === true && run.kind === 'summarize' && chainedAnchorText) {
        run.priorAnchorText = chainedAnchorText
      }
      dbg(`第 ${i + 1}/${runsToDo.length} 段开始 seq ${run.startSeq}-${run.endSeq} (${run.kind})`)
      let summaryResult
      if (
        (run.kind === 'coalesce' || run.kind === 'scrub') &&
        typeof run.preservedSummaryText === 'string' &&
        run.preservedSummaryText.trim().length > 0
      ) {
        summaryResult = {
          text: run.preservedSummaryText.trim(),
          summarizer: run.kind,
          ...(run.origin ? { origin: run.origin } : {}),
          ...(run.model ? { model: run.model } : {}),
          ...(run.fallbackReason ? { fallbackReason: run.fallbackReason } : {}),
        }
      } else {
        summaryResult =
          precomputedSummaries[i] ??
          (await buildSummaryDetailed(run, effectiveConfig, effectiveSummarizer, {
            signal: callerSignal,
          }))
        if (callerSignal?.aborted) {
          dbg(`第 ${i + 1}/${runsToDo.length} 段摘要期间收到取消信号，放弃写入本地兜底与落盘`)
          break
        }
        if (
          !fallbackToLocalOnLlmError &&
          effectiveSummarizer &&
          summaryResult?.summarizer !== 'llm' &&
          summaryResult?.fallbackReason
        ) {
          dbg(
            `第 ${i + 1} 段 LLM 失败且禁用本地降级（${summaryResult.fallbackReason}），按序中止后续落盘避免断层`
          )
          break
        }
        if (summaryResult.text.length >= run.rawChars) {
          dbg(
            `跳过 seq ${run.startSeq}-${run.endSeq}：摘要(${summaryResult.text.length}字)未短于原文(${run.rawChars}字)`
          )
          continue
        }
      }

      if (callerSignal?.aborted) {
        dbg(`第 ${i + 1}/${runsToDo.length} 段落盘前收到取消信号，停止写入`)
        break
      }

      const tombstone = buildTombstoneEvent(run, summaryResult.text, {
        summarizer: summaryResult.summarizer,
        origin: summaryResult.origin,
        model: summaryResult.model,
        fallbackReason: summaryResult.fallbackReason,
      })

      const liveEvents = await resolveLiveEventsOnly(
        ctx,
        session,
        sessionId,
        options.getEvents,
        dshHome,
        {
          ...options,
          keepRecentTurns: effectiveConfig.keepRecentTurns,
          contextPercentGraceTurns: effectiveConfig.contextPercentGraceTurns,
        }
      )
      if (callerSignal?.aborted) {
        dbg(`第 ${i + 1}/${runsToDo.length} 段实时校验后收到取消信号，停止写入`)
        break
      }
      if (!Array.isArray(liveEvents) || liveEvents.length === 0) {
        dbg(`中止写入 seq ${run.startSeq}-${run.endSeq}：无法获取实时事件以校验并发状态（fail-closed）`)
        return {
          executed: tombstones.length > 0 || stage1Mutated,
          ...(stage1Mutated ? { surfaceMutated: true } : {}),
          reason: tombstones.length > 0 ? 'compacted_partial' : 'verification_unavailable',
          plan,
          tombstones,
        }
      }
      if (hasActiveHostCompaction(liveEvents)) {
        dbg(`中止后续写入：异步摘要期间宿主启动了原生压缩（compaction/start）`)
        return {
          executed: tombstones.length > 0 || stage1Mutated,
          ...(stage1Mutated ? { surfaceMutated: true } : {}),
          reason: tombstones.length > 0 ? 'compacted_partial' : 'host_compaction_active',
          plan,
          tombstones,
        }
      }

      if (!isRunStillOnSurface(session, run, liveEvents)) {
        dbg(`跳过 seq ${run.startSeq}-${run.endSeq}：异步摘要期间 surface 已发生变化或校验不可用`)
        continue
      }

      if (memu) {
        const runEndSeq = Number.isSafeInteger(run.displayEndSeq) ? run.displayEndSeq : run.endSeq
        const recheck = memu.revalidate?.({ runEndSeq })
        if (recheck && !recheck.ok) {
          memuStop = recheck.reason
          break
        }
        const permit = await memu.fold.beforeWrite({
          throughSeq: Math.max(maxPlannedRunEnd, runEndSeq),
        })
        if (!permit.ok) {
          memuStop = permit.reason
          break
        }
      }

      let res
      try {
        res = await appendTombstoneToSession(ctx, session, sessionId, tombstone, options.appendEvent, {
          liveEvents,
        })
      } catch (err) {
        const errMsg = err?.message ?? String(err)
        dbg(`写入 seq ${run.startSeq}-${run.endSeq} 冲突跳过: ${errMsg}`)
        if (tombstones.length === 0) {
          logWarn(ctx, `写入摘要 seq ${run.startSeq}-${run.endSeq} 失败（已跳过）: ${errMsg}`)
        }
        continue
      }

      dbg(
        `写入结果: appended=${res.appended} reason=${res.reason ?? '-'} 摘要器=${summaryResult.summarizer} 长度=${summaryResult.text.length}`
      )
      if (!res.appended) {
        logWarn(
          ctx,
          '宿主未暴露会话事件写入接口（appendEvent），已优雅降级跳过写入，不影响主对话。'
        )
        return {
          executed: tombstones.length > 0 || stage1Mutated,
          ...(stage1Mutated ? { surfaceMutated: true } : {}),
          reason: res.reason,
          plan,
          tombstones,
        }
      }

      tombstones.push(tombstone)
      memu?.fold.recordWrite(tombstone)
      if (effectiveConfig.anchoredSummaryEnabled === true && run.kind === 'summarize' && summaryResult?.text) {
        chainedAnchorText = String(summaryResult.text)
          .split(/\r?\n/)
          .filter((l) => !/^\[(?:短期记忆摘要|阶段记忆总览)/.test(l.trim()) && !l.includes('不作当前说话语气参考'))
          .join('\n')
          .trim()
          .slice(0, 2400)
      }
      dbg(`第 ${i + 1} 段写入成功，摘要 ${summaryResult.text.length} 字`)
    }

    if (tombstones.length === 0) {
      return {
        executed: stage1Mutated,
        ...(stage1Mutated ? { surfaceMutated: true } : {}),
        reason: callerSignal?.aborted
          ? 'aborted'
          : stage1Mutated
            ? 'stage1_only'
            : (memuStop ?? 'skipped_contended_or_changed'),
        plan,
        tombstones,
      }
    }

    return {
      executed: true,
      reason:
        memuStop || runsToDo.length < selectedRuns.length ? 'compacted_partial' : 'compacted',
      plan,
      tombstones,
    }
  } finally {
    await finishMemuFold(memu)
    if (shouldLock) {
      inFlight.delete(normSid)
    }
  }
}

export async function runColdArchiveForSession(ctx, session, options = {}) {
  const sessionId = resolveSessionId(session)
  const cwd = resolveSessionCwd(session)
  const normSid = normalizeSid(sessionId)
  const inFlight = getInFlightSet(options)
  const shouldLock = Boolean(normSid) && !options.dryRun && !options.lockHeldByCaller

  let memu = null
  if (shouldLock) {
    if (inFlight.has(normSid)) {
      return { executed: false, reason: 'in_flight', archives: [], tombstones: [] }
    }
    inFlight.add(normSid)
  }

  try {
    const dshHome = resolveDshHome(ctx, options.dshHome)
    const configPath = resolveConfigPath(ctx, { configPath: options.configPath, dshHome })
    const config = loadConfig(configPath)
    const effectiveConfig = normalizeConfig({
      ...config,
      ...(typeof options.useLlm === 'boolean' ? { useLlm: options.useLlm } : {}),
    })
    if (Number.isFinite(options.llmTimeoutMs) && options.llmTimeoutMs >= 20) {
      effectiveConfig.llmTimeoutMs = Math.floor(options.llmTimeoutMs)
    }
    const dbg = createLogger(
      resolveDebugLogPath(ctx, effectiveConfig, { ...options, configPath, dshHome })
    )

    if (!normSid) {
      return { executed: false, reason: 'missing_session_id', archives: [], tombstones: [] }
    }
    if (isMemuInternalSession(sessionId, session)) {
      return { executed: false, reason: 'memu_internal_session', archives: [], tombstones: [] }
    }

    if (!options.forceTargetMatch && !options.manualTrigger) {
      if (!effectiveConfig.enabled || !effectiveConfig.coldArchiveEnabled) {
        return { executed: false, reason: 'cold_archive_disabled', archives: [], tombstones: [] }
      }
      const match = matchTargetSession(
        { sessionId, cwd, header: session?.header, agentPreset: session?.agentPreset },
        effectiveConfig,
        {
        ctx,
        dshHome,
        fishHomeDir: options.fishHomeDir,
        perchHomeDir: options.perchHomeDir,
        homeJsonPath: options.homeJsonPath,
        lockJsonPath: options.lockJsonPath,
      })
      if (!match.matched) {
        return { executed: false, reason: 'not_target_session', archives: [], tombstones: [] }
      }
    }

    const events =
      Array.isArray(options.preloadedEvents) && options.preloadedEvents.length > 0
        ? options.preloadedEvents
        : await resolveSessionEvents(
            ctx,
            session,
            sessionId,
            options.getEvents,
            dshHome,
            {
        ...options,
        keepRecentTurns: effectiveConfig.keepRecentTurns,
        contextPercentGraceTurns: effectiveConfig.contextPercentGraceTurns,
      }
          )
    if (!Array.isArray(events) || events.length === 0) {
      return { executed: false, reason: 'no_events', archives: [], tombstones: [] }
    }

    if (!options.dryRun) {
      if (hasActiveHostCompaction(events)) {
        return { executed: false, reason: 'host_compaction_active', archives: [], tombstones: [] }
      }
      if (options.manualTrigger && findOpenTurnStartSeq(events) !== null) {
        return {
          executed: false,
          reason: 'open_turn_active',
          error: '检测到当前会话仍有正在进行的回复轮次，请等待回复结束后再执行冷归档减重。',
          archives: [],
          tombstones: [],
        }
      }
    }

    if (
      options.autoTrigger &&
      !options.manualTrigger &&
      !options.sameTurnAfterCompact &&
      effectiveConfig.minBatchTurns > 0
    ) {
      const sorted = [...events]
        .filter((e) => e && typeof e.seq === 'number')
        .sort((a, b) => a.seq - b.seq)
      const turnState = computeTurnsSinceLastCompact(sorted)
      if (
        turnState.hasPriorCompact &&
        turnState.turnsSinceLastCompact < effectiveConfig.minBatchTurns
      ) {
        return {
          executed: false,
          reason: 'batch_cooldown',
          archives: [],
          tombstones: [],
        }
      }
    }

    const plan = planColdArchive(events, effectiveConfig, {
      manualTrigger: Boolean(options.manualTrigger),
      ignoreDisabled: Boolean(options.manualTrigger || options.forceRun),
      ignoreThreshold: Boolean(options.manualTrigger || options.ignoreThreshold),
      keepRecent: options.keepRecent,
      batchSize: options.batchSize,
    })
    if (!plan.shouldArchive || plan.batches.length === 0) {
      return { executed: false, reason: plan.reason, plan, archives: [], tombstones: [] }
    }

    const defaultMaxBatches = options.manualTrigger ? 5 : 1
    const maxBatches = Number.isFinite(options.maxBatches)
      ? Math.max(1, Math.min(30, Math.floor(options.maxBatches)))
      : defaultMaxBatches
    const batchesToDo = plan.batches.slice(0, maxBatches)

    const llm = options.llm ?? safeGetService(ctx, 'llm')
    let effectiveSummarizer = null
    if (typeof options.summarizer === 'function') {
      effectiveSummarizer = options.summarizer
    } else if (effectiveConfig.useLlm && llm) {
      effectiveSummarizer = createHostLlmSummarizer({
        llm,
        session,
        events,
        config: effectiveConfig,
        sessionId,
        log: (msg) => dbg(msg),
      })
    }

    const defaultArchiveRoot = resolveDefaultColdArchiveRoot(ctx, { ...options, dshHome })
    const archiveRoot = resolveColdArchiveRoot(defaultArchiveRoot, effectiveConfig)

    if (options.dryRun) {
      const previews = []
      const maxPlannedBatchEnd = batchesToDo.reduce(
      (m, b) =>
        Math.max(
          m,
          Number.isSafeInteger(b.endSeq) ? b.endSeq : 0,
          Number.isSafeInteger(b.displayEndSeq) ? b.displayEndSeq : 0
        ),
      0
    )
    for (const batch of batchesToDo) {
        const imp = await buildColdArchiveImpressionDetailed(
          batch,
          effectiveConfig,
          effectiveSummarizer,
          { log: dbg }
        )
        previews.push({
          startSeq: batch.startSeq,
          endSeq: batch.endSeq,
          displayStartSeq: batch.displayStartSeq,
          displayEndSeq: batch.displayEndSeq,
          itemCount: batch.itemCount,
          rawChars: batch.rawChars,
          impressionChars: imp.text.length,
          savedChars: Math.max(0, batch.rawChars - imp.text.length - 120),
          summarizer: imp.summarizer,
          origin: imp.origin,
          ...(imp.model ? { model: imp.model } : {}),
          impression: imp.text,
        })
      }
      return {
        executed: false,
        dryRun: true,
        reason: 'dry_run',
        plan,
        archiveRoot,
        previews,
        archives: [],
        tombstones: [],
      }
    }

    const archives = []
    const tombstones = []
    let releasedChars = 0
    let memuStop = null
    memu = openMemuGate({
      sessionId,
      events,
      config: effectiveConfig,
      options,
      dshHome,
      mode: options.autoTrigger && !options.manualTrigger ? 'auto' : 'manual',
      // 冷归档只搬运已有温摘要，原文早已折叠，不受整理游标限制
      respectCursor: false,
      dbg,
    })
    if (memu && !memu.gate.proceed) {
      dbg(`冷归档 MemU 协同让路：${memu.gate.reason}`)
      return {
        executed: false,
        reason: memu.gate.reason,
        plan,
        archiveRoot,
        archives: [],
        tombstones: [],
        memu: describeMemuLinkage(memu.link, memu.sync),
      }
    }

    const maxPlannedBatchEnd = batchesToDo.reduce(
      (m, b) =>
        Math.max(
          m,
          Number.isSafeInteger(b.endSeq) ? b.endSeq : 0,
          Number.isSafeInteger(b.displayEndSeq) ? b.displayEndSeq : 0
        ),
      0
    )
    for (const batch of batchesToDo) {
      const imp = await buildColdArchiveImpressionDetailed(
        batch,
        effectiveConfig,
        effectiveSummarizer,
        { log: dbg }
      )
      const liveEvents = await resolveLiveEventsOnly(
        ctx,
        session,
        sessionId,
        options.getEvents,
        dshHome,
        {
          ...options,
          keepRecentTurns: effectiveConfig.keepRecentTurns,
          contextPercentGraceTurns: effectiveConfig.contextPercentGraceTurns,
        }
      )
      if (!Array.isArray(liveEvents) || liveEvents.length === 0) break
      if (hasActiveHostCompaction(liveEvents)) break
      if (!isRunStillOnSurface(session, batch, liveEvents)) {
        dbg(`冷归档跳过 seq ${batch.startSeq}-${batch.endSeq}：surface 已变更`)
        continue
      }

      if (memu) {
        const batchEndSeq = Math.max(
          Number.isSafeInteger(batch.endSeq) ? batch.endSeq : 0,
          Number.isSafeInteger(batch.displayEndSeq) ? batch.displayEndSeq : 0
        )
        const recheck = memu.revalidate?.({ runEndSeq: batchEndSeq })
        if (recheck && !recheck.ok) {
          memuStop = recheck.reason
          break
        }
        const permit = await memu.fold.beforeWrite({
          throughSeq: Math.max(maxPlannedBatchEnd, batchEndSeq),
        })
        if (!permit.ok) {
          memuStop = permit.reason
          break
        }
      }

      const written = writeColdArchiveBatch({
        rootDir: archiveRoot,
        sessionId,
        run: batch,
        impressionText: imp.text,
      })
      const tombstone = buildColdArchiveTombstoneEvent(batch, imp.text, written, imp)

      let res
      try {
        res = await appendTombstoneToSession(ctx, session, sessionId, tombstone, options.appendEvent, {
          liveEvents,
        })
      } catch (err) {
        removeColdArchiveBatch(archiveRoot, sessionId, written.archiveId)
        dbg(`冷归档写入会话冲突，已回滚归档 ${written.archiveId}: ${err?.message ?? String(err)}`)
        continue
      }
      if (!res.appended) {
        removeColdArchiveBatch(archiveRoot, sessionId, written.archiveId)
        break
      }
      archives.push(written)
      tombstones.push(tombstone)
      memu?.fold.recordWrite(tombstone)
      releasedChars += Math.max(0, batch.rawChars - String(tombstone.content?.[0]?.text || '').length)
    }

    return {
      executed: tombstones.length > 0,
      reason: tombstones.length > 0 ? 'cold_archived' : memuStop ?? 'skipped_contended_or_changed',
      plan,
      archiveRoot,
      releasedChars,
      archives,
      tombstones,
    }
  } finally {
    await finishMemuFold(memu)
    if (shouldLock) {
      inFlight.delete(normSid)
    }
  }
}

export async function runTailPruneForSession(ctx, session, options = {}) {
  const sessionId = resolveSessionId(session)
  const cwd = resolveSessionCwd(session)
  const normSid = normalizeSid(sessionId)
  const inFlight = getInFlightSet(options)
  const shouldLock = Boolean(normSid) && !options.dryRun && !options.lockHeldByCaller

  let memu = null
  if (shouldLock) {
    if (inFlight.has(normSid)) {
      return { executed: false, reason: 'in_flight', tombstones: [] }
    }
    inFlight.add(normSid)
  }

  try {
    const dshHome = resolveDshHome(ctx, options.dshHome)
    const configPath = resolveConfigPath(ctx, { configPath: options.configPath, dshHome })
    const config = loadConfig(configPath)
    const effectiveConfig = normalizeConfig({
      ...config,
      ...(typeof options.useLlm === 'boolean' ? { useLlm: options.useLlm } : {}),
    })
    if (Number.isFinite(options.llmTimeoutMs) && options.llmTimeoutMs >= 20) {
      effectiveConfig.llmTimeoutMs = Math.floor(options.llmTimeoutMs)
    }
    const dbg = createLogger(
      resolveDebugLogPath(ctx, effectiveConfig, { ...options, configPath, dshHome })
    )

    if (!effectiveConfig.enabled && !options.forceRun) {
      return { executed: false, reason: 'disabled', tombstones: [] }
    }

    if (!normSid) {
      return {
        executed: false,
        reason: 'not_target_session',
        matchReason: 'missing_session_id',
        tombstones: [],
      }
    }
    if (isMemuInternalSession(sessionId, session)) {
      return {
        executed: false,
        reason: 'memu_internal_session',
        matchReason: 'memu_internal_session',
        tombstones: [],
      }
    }

    if (!options.forceTargetMatch) {
      if (options.manualTrigger) {
        if (effectiveConfig.excludeSessionIds.includes(normSid)) {
          dbg(`尾巴清理被拒：会话 ${normSid} 处于排除列表`)
          return {
            executed: false,
            reason: 'not_target_session',
            matchReason: 'excluded',
            tombstones: [],
          }
        }
        if (
          !effectiveConfig.sessionIds.includes(normSid) &&
          cwd &&
          isPathInside(cwd, path.join(dshHome, 'fishbowl-town'))
        ) {
          dbg(`尾巴清理跳过：会话 ${normSid} 为鱼缸小镇临时会话`)
          return {
            executed: false,
            reason: 'not_target_session',
            matchReason: 'ephemeral_town_session',
            tombstones: [],
          }
        }
      } else {
        const match = matchTargetSession(
          { sessionId, cwd, header: session?.header, agentPreset: session?.agentPreset },
          effectiveConfig,
          {
            ctx,
            dshHome,
            fishHomeDir: options.fishHomeDir,
            perchHomeDir: options.perchHomeDir,
            homeJsonPath: options.homeJsonPath,
            lockJsonPath: options.lockJsonPath,
          }
        )
        if (!match.matched) {
          return {
            executed: false,
            reason: 'not_target_session',
            matchReason: match.reason,
            tombstones: [],
          }
        }
      }
    }

    const events = await resolveSessionEvents(
      ctx,
      session,
      sessionId,
      options.getEvents,
      dshHome,
      {
        ...options,
        keepRecentTurns: effectiveConfig.keepRecentTurns,
        contextPercentGraceTurns: effectiveConfig.contextPercentGraceTurns,
      }
    )
    if (!Array.isArray(events) || events.length === 0) {
      return { executed: false, reason: 'no_events', tombstones: [] }
    }

    if (!options.dryRun) {
      if (hasActiveHostCompaction(events)) {
        dbg(`跳过尾巴清理 ${normSid}：检测到宿主原生压缩正在进行（compaction/start 未闭合）`)
        return {
          executed: false,
          reason: 'host_compaction_active',
          error: '宿主原生压缩正在进行中，已自动让路以避免冲突。',
          tombstones: [],
        }
      }
      if (findOpenTurnStartSeq(events) !== null) {
        dbg(`跳过尾巴清理 ${normSid}：检测到当前仍有未闭合轮次（turn/start）`)
        return {
          executed: false,
          reason: 'open_turn_active',
          error: '当前会话正在生成中（存在未闭合轮次），请等待本轮结束后再执行清理。',
          tombstones: [],
        }
      }
    }

    const mode = options.mode === 'compact' ? 'compact' : 'drop'
    const prunePlan = planTailPrune(events, options.seqs, effectiveConfig, {
      maxSeqs: options.maxSeqs,
    })
    if (!prunePlan.ok) {
      return {
        executed: false,
        mode,
        reason: prunePlan.reason,
        error: prunePlan.error,
        plan: prunePlan,
        tombstones: [],
      }
    }

    const llm = options.llm ?? safeGetService(ctx, 'llm')
    let effectiveSummarizer = null
    if (mode === 'compact') {
      if (typeof options.summarizer === 'function') {
        effectiveSummarizer = options.summarizer
      } else if (effectiveConfig.useLlm && llm) {
        effectiveSummarizer = createHostLlmSummarizer({
          llm,
          session,
          events,
          config: effectiveConfig,
          sessionId,
          log: (msg) => dbg(msg),
        })
      }
    }

    const plannedSeqSet = new Set(
      prunePlan.segments.flatMap((s) => (Array.isArray(s.surfaceNodes) ? s.surfaceNodes : []))
    )

    if (options.dryRun) {
      const previews = []
      for (const seg of prunePlan.segments) {
        if (mode === 'drop') {
          previews.push({
            startSeq: seg.startSeq,
            endSeq: seg.endSeq,
            displayStartSeq: seg.displayStartSeq,
            displayEndSeq: seg.displayEndSeq,
            nodeCount: seg.nodeCount,
            rawChars: seg.rawChars,
            reasoningChars: seg.reasoningChars,
            afterChars: 0,
            savedTextChars: seg.rawChars,
            savedReasoningChars: seg.reasoningChars,
            summarizer: 'drop',
            origin: 'drop',
            absorbInto: (() => {
              try {
                const wp = planDropWrite(events, seg, { forbiddenNeighborSeqs: plannedSeqSet })
                return wp?.mode === 'absorb' ? wp.direction : null
              } catch {
                return null
              }
            })(),
            text: '',
          })
        } else {
          const summaryResult = await buildSummaryDetailed(
            seg,
            effectiveConfig,
            effectiveSummarizer
          )
          previews.push({
            startSeq: seg.startSeq,
            endSeq: seg.endSeq,
            displayStartSeq: seg.displayStartSeq,
            displayEndSeq: seg.displayEndSeq,
            nodeCount: seg.nodeCount,
            rawChars: seg.rawChars,
            reasoningChars: seg.reasoningChars,
            afterChars: summaryResult.text.length,
            savedTextChars: Math.max(0, seg.rawChars - summaryResult.text.length),
            savedReasoningChars: seg.reasoningChars,
            summarizer: summaryResult.summarizer || 'local',
            origin: summaryResult.origin || 'local',
            ...(summaryResult.model ? { model: summaryResult.model } : {}),
            ...(summaryResult.fallbackReason
              ? { fallbackReason: summaryResult.fallbackReason }
              : {}),
            text: summaryResult.text,
          })
        }
      }
      return {
        executed: false,
        dryRun: true,
        mode,
        reason: 'dry_run',
        plan: prunePlan,
        previews,
        tombstones: [],
      }
    }

    const tombstones = []
    const claimedSeqs = new Set()
    let memuStop = null
    memu = openMemuGate({
      sessionId,
      events,
      config: effectiveConfig,
      options,
      dshHome,
      mode: 'manual',
      dbg,
    })
    if (memu && !memu.gate.proceed) {
      dbg(`尾巴清理 MemU 协同让路：${memu.gate.reason}`)
      return {
        executed: false,
        mode,
        reason: memu.gate.reason,
        error:
          memu.gate.reason === 'memu_consolidating'
            ? 'dsh-memu-memory 正在整理这个会话，请稍后再试。'
            : 'dsh-memu-memory 后台整理子会话不允许清理。',
        plan: prunePlan,
        tombstones: [],
      }
    }
    let releasedTextChars = 0
    let releasedReasoningChars = 0
    let prunedNodes = 0

    let maxPlannedTailEnd = prunePlan.segments.reduce(
      (m, s) => Math.max(m, Number.isSafeInteger(s.endSeq) ? s.endSeq : 0),
      0
    )
    if (mode === 'drop') {
      // 预估全批 drop absorb 向后并入相邻用户消息后的最大 endSeq，确保首次 beginExternalCompaction 完整覆盖
      const previewClaimed = new Set()
      for (const seg of prunePlan.segments) {
        const wp = planDropWrite(events, seg, {
          forbiddenNeighborSeqs: plannedSeqSet,
          claimedSeqs: previewClaimed,
        })
        if (wp && Number.isSafeInteger(wp.endSeq) && wp.endSeq > maxPlannedTailEnd) {
          maxPlannedTailEnd = wp.endSeq
        }
        if (wp?.neighborSeq !== undefined) previewClaimed.add(wp.neighborSeq)
      }
    }
    for (const [i, seg] of prunePlan.segments.entries()) {
      dbg(`尾巴排毒(${mode}) 第 ${i + 1}/${prunePlan.segments.length} 段 seq ${seg.startSeq}-${seg.endSeq}`)
      let tombstone
      let afterChars = 0
      if (mode === 'drop') {
        // drop 的实际写法依赖实时 surface（并入相邻用户消息 / 合并旧空占位），见下方校验之后
        tombstone = null
      } else {
        const summaryResult = await buildSummaryDetailed(
          seg,
          effectiveConfig,
          effectiveSummarizer
        )
        afterChars = summaryResult.text.length
        tombstone = buildTombstoneEvent(seg, summaryResult.text, {
          summarizer: summaryResult.summarizer,
          origin: summaryResult.origin,
          model: summaryResult.model,
          fallbackReason: summaryResult.fallbackReason,
        })
      }

      const liveEvents = await resolveLiveEventsOnly(
        ctx,
        session,
        sessionId,
        options.getEvents,
        dshHome,
        {
          ...options,
          keepRecentTurns: effectiveConfig.keepRecentTurns,
          contextPercentGraceTurns: effectiveConfig.contextPercentGraceTurns,
        }
      )
      if (!Array.isArray(liveEvents) || liveEvents.length === 0) {
        dbg(`中止尾巴清理 seq ${seg.startSeq}-${seg.endSeq}：无法获取实时事件以校验并发状态（fail-closed）`)
        return {
          executed: tombstones.length > 0,
          mode,
          reason: tombstones.length > 0 ? 'pruned_partial' : 'verification_unavailable',
          plan: prunePlan,
          tombstones,
          prunedNodes,
          releasedTextChars,
          releasedReasoningChars,
        }
      }
      if (hasActiveHostCompaction(liveEvents)) {
        dbg(`中止后续尾巴清理：异步阶段宿主启动了原生压缩（compaction/start）`)
        return {
          executed: tombstones.length > 0,
          mode,
          reason: tombstones.length > 0 ? 'pruned_partial' : 'host_compaction_active',
          plan: prunePlan,
          tombstones,
          prunedNodes,
          releasedTextChars,
          releasedReasoningChars,
        }
      }
      if (findOpenTurnStartSeq(liveEvents) !== null) {
        dbg(`中止后续尾巴清理：会话开始新轮次`)
        return {
          executed: tombstones.length > 0,
          mode,
          reason: tombstones.length > 0 ? 'pruned_partial' : 'open_turn_active',
          plan: prunePlan,
          tombstones,
          prunedNodes,
          releasedTextChars,
          releasedReasoningChars,
        }
      }
      if (!isRunStillOnSurface(session, seg, liveEvents)) {
        dbg(`跳过尾巴清理 seq ${seg.startSeq}-${seg.endSeq}：surface 已发生变化`)
        continue
      }

      if (mode === 'drop') {
        const writePlan = planDropWrite(liveEvents, seg, {
          forbiddenNeighborSeqs: plannedSeqSet,
          claimedSeqs,
        })
        if (writePlan && (writePlan.startSeq !== seg.startSeq || writePlan.endSeq !== seg.endSeq)) {
          // 扩展后的区间同样必须与宿主实时 surface 逐节点一致，否则不并入
          const extended = {
            startSeq: writePlan.startSeq,
            endSeq: writePlan.endSeq,
            surfaceNodes: writePlan.surfaceNodes,
          }
          if (!isRunStillOnSurface(session, extended, liveEvents)) {
            dbg(`尾巴清理 seq ${seg.startSeq}-${seg.endSeq}：扩展区间与宿主 surface 不一致，退回单段空占位`)
            tombstone = buildDropTombstoneEvent(seg)
          }
        }
        if (!tombstone && writePlan?.mode === 'absorb') {
          tombstone = buildAbsorbedDropEvent(writePlan)
        }
        if (!tombstone) {
          tombstone = writePlan ? buildMergedDropTombstoneEvent(seg, writePlan) : buildDropTombstoneEvent(seg)
        }
        if (tombstone.absorbed) {
          dbg(`尾巴清理 seq ${seg.startSeq}-${seg.endSeq}：并入${tombstone.absorbed.direction === 'next' ? '后' : '前'}一条用户消息 seq ${tombstone.absorbed.neighborSeq}（0 空消息）`)
        } else if (writePlan?.mergedDropSeqs?.length) {
          dbg(`尾巴清理 seq ${seg.startSeq}-${seg.endSeq}：无可并入的用户消息，合并相邻旧空占位 ${writePlan.mergedDropSeqs.join(',')}`)
        }
      }

      if (memu) {
        const tailThroughSeq = Math.max(
          maxPlannedTailEnd,
          Number.isSafeInteger(tombstone?.surfaceOp?.endSeq) ? tombstone.surfaceOp.endSeq : 0,
          Number.isSafeInteger(seg.endSeq) ? seg.endSeq : 0
        )
        if (mode === 'compact') {
          const recheck = memu.revalidate?.({ runEndSeq: tailThroughSeq })
          if (recheck && !recheck.ok) {
            memuStop = recheck.reason
            break
          }
        }
        const permit = await memu.fold.beforeWrite({ throughSeq: tailThroughSeq })
        if (!permit.ok) {
          memuStop = permit.reason
          break
        }
      }

      let res
      try {
        res = await appendTombstoneToSession(ctx, session, sessionId, tombstone, options.appendEvent, {
          liveEvents,
        })
      } catch (err) {
        dbg(`尾巴清理写入 seq ${seg.startSeq}-${seg.endSeq} 冲突跳过: ${err?.message ?? String(err)}`)
        continue
      }
      if (!res.appended) {
        logWarn(
          ctx,
          '宿主未暴露会话事件写入接口（appendEvent），已优雅降级跳过写入，不影响主对话。'
        )
        return {
          executed: tombstones.length > 0,
          mode,
          reason: res.reason,
          plan: prunePlan,
          tombstones,
          prunedNodes,
          releasedTextChars,
          releasedReasoningChars,
        }
      }

      tombstones.push(tombstone)
      memu?.fold.recordWrite(tombstone)
      if (Array.isArray(tombstone?.sourceEventSeqs)) {
        for (const s of tombstone.sourceEventSeqs) {
          if (typeof s === 'number') claimedSeqs.add(s)
        }
      }
      if (tombstone?.absorbed && typeof tombstone.absorbed.neighborSeq === 'number') {
        claimedSeqs.add(tombstone.absorbed.neighborSeq)
      }
      prunedNodes += seg.nodeCount
      releasedTextChars += mode === 'drop' ? seg.rawChars : Math.max(0, seg.rawChars - afterChars)
      releasedReasoningChars += seg.reasoningChars
      dbg(`尾巴清理(${mode}) 第 ${i + 1} 段写入成功：移除 ${seg.nodeCount} 个节点`)
    }

    if (tombstones.length === 0) {
      return {
        executed: false,
        mode,
        reason: memuStop ?? 'skipped_contended_or_changed',
        plan: prunePlan,
        tombstones,
        prunedNodes: 0,
        releasedTextChars: 0,
        releasedReasoningChars: 0,
      }
    }

    return {
      executed: true,
      mode,
      reason:
        memuStop || tombstones.length < prunePlan.segments.length ? 'pruned_partial' : 'pruned',
      plan: prunePlan,
      tombstones,
      prunedNodes,
      releasedTextChars,
      releasedReasoningChars,
    }
  } finally {
    await finishMemuFold(memu)
    if (shouldLock) {
      inFlight.delete(normSid)
    }
  }
}

function defaultCurationToolName() {
  return PRESET.toolName
}

/**
 * 在 turn/end 落盘鱼本轮提交的自理清单（rewrite_summary / sync_identity_head），
 * 若本轮属于方案 B 定时整理唤醒轮，则一并安全折叠整理过程。
 */
export async function commitPendingCurationsOnTurnEnd(ctx, session, options = {}) {
  const sessionId = resolveSessionId(session)
  const normSid = normalizeSid(sessionId)
  if (!normSid) return { executed: false, reason: 'missing_session_id' }
  if (isMemuInternalSession(sessionId, session)) {
    return { executed: false, reason: 'memu_internal_session' }
  }

  const inFlight = getInFlightSet(options)
  const ownsLock = !options.lockHeldByCaller
  if (ownsLock) {
    if (inFlight.has(normSid)) {
      return { executed: false, reason: 'in_flight' }
    }
    inFlight.add(normSid)
  }

  let memu = null
  try {
    const dshHome = resolveDshHome(ctx, options.dshHome)
    const configPath = resolveConfigPath(ctx, { configPath: options.configPath, dshHome })
    const config = loadConfig(configPath)
    const curationDir = resolveCurationDir(ctx, { ...options, dshHome })
    const dbg = createLogger(resolveDebugLogPath(ctx, config, { ...options, configPath, dshHome }))

    const events =
      Array.isArray(options.preloadedEvents) && options.preloadedEvents.length > 0
        ? options.preloadedEvents
        : await resolveSessionEvents(
            ctx,
            session,
            sessionId,
            options.getEvents,
            dshHome,
            {
              ...options,
              keepRecentTurns: config.keepRecentTurns,
              contextPercentGraceTurns: config.contextPercentGraceTurns,
            }
          )
    if (!Array.isArray(events) || events.length === 0) {
      return { executed: false, reason: 'no_events' }
    }
    if (hasOpenTurn(events)) {
      return { executed: false, reason: 'open_turn_active' }
    }
    memu = openMemuGate({
      sessionId,
      events,
      config,
      options,
      dshHome,
      mode: options.autoTrigger ? 'auto' : 'manual',
      respectCursor: false,
      dbg,
    })
    if (memu && !memu.gate.proceed) {
      return { executed: false, reason: memu.gate.reason }
    }
    const appendTomb = (tomb) =>
      appendTombstoneToSession(ctx, session, sessionId, tomb, options.appendEvent, {
        liveEvents: events,
      })

    const wakeExtraSeq = options.wakeMeta
      ? events.reduce((m, e) => (Number.isSafeInteger(e?.seq) && e.seq > m ? e.seq : m), 0)
      : 0
    const applied = await applyPendingCurationsForSession({
      ctx,
      session,
      sessionId,
      events,
      config,
      curationDir,
      appendTombstone: appendTomb,
      memu,
      log: dbg,
      extraPlannedThroughSeq: wakeExtraSeq,
    })

    let foldRes = null
    if (options.wakeMeta) {
      const latestEvents =
        supportsFastSessionSurface(session)
          ? buildFastSessionEventView(session, {
              keepRecentTurns: config.keepRecentTurns,
              contextPercentGraceTurns: config.contextPercentGraceTurns,
            }) || events
          : typeof session?.snapshotEvents === 'function'
            ? session.snapshotEvents()
            : events
      const parts = []
      if (applied.rewritesApplied > 0) parts.push(`重写 ${applied.rewritesApplied} 条旧摘要`)
      if (applied.identityHeadArmed) parts.push('已预约刷新开头身份')
      const appendWakeTomb = (tomb) =>
        appendTombstoneToSession(ctx, session, sessionId, tomb, options.appendEvent, {
          liveEvents: latestEvents,
        })
      try {
        foldRes = await foldCurationWakeTurn({
          events: latestEvents,
          wakeMeta: options.wakeMeta,
          summaryNote: parts.join('、'),
          appendTombstone: appendWakeTomb,
          memu,
        })
      } catch (err) {
        dbg(`foldCurationWakeTurn 异常（已捕获降级）：${err?.message ?? String(err)}`)
        foldRes = { folded: false, reason: 'fold_error' }
      }

      const curState = loadCurationState(curationDir, sessionId)
      const maxSeq = latestEvents.reduce(
        (m, e) => (typeof e?.seq === 'number' && e.seq > m ? e.seq : m),
        0
      )
      curState.lastCurateAt = Date.now()
      curState.lastCurateSeq = maxSeq
      const hadActivity =
        applied.executed ||
        (curState.audit || []).some((a) => (a.at || 0) >= (options.wakeMeta.startedAt || 0))
      curState.consecutiveWakeNoops = hadActivity ? 0 : (curState.consecutiveWakeNoops || 0) + 1
      saveCurationState(curationDir, sessionId, curState)
    }

    return {
      executed: Boolean(applied.executed || foldRes?.folded),
      applied,
      fold: foldRes,
    }
  } finally {
    try {
      await finishMemuFold(memu)
    } finally {
      if (ownsLock) inFlight.delete(normSid)
    }
  }
}

/**
 * 执行一次自我反思整理（支持 auto B→A 自动探测、强制 B 方案唤醒、强制 A 方案后台静默，含 B 失败自动降级 A）。
 */
export async function runCurationCycleForSession(ctx, session, options = {}) {
  const sessionId = resolveSessionId(session) || String(options.sessionId ?? '').trim()
  const cwd = resolveSessionCwd(session)
  const normSid = normalizeSid(sessionId)
  if (!normSid) return { executed: false, reason: 'missing_session_id' }
  if (isMemuInternalSession(sessionId, session)) {
    return { executed: false, reason: 'memu_internal_session' }
  }

  const inFlight = getInFlightSet(options)
  const shouldLock = !options.lockHeldByCaller
  if (shouldLock) {
    if (inFlight.has(normSid)) return { executed: false, reason: 'in_flight' }
    inFlight.add(normSid)
  }

  let memu = null
  try {
    const dshHome = resolveDshHome(ctx, options.dshHome)
    const configPath = resolveConfigPath(ctx, { configPath: options.configPath, dshHome })
    const rawConfig = loadConfig(configPath)
    const effectiveConfig = normalizeConfig({
      ...rawConfig,
      ...(options.mode ? { curateMode: options.mode } : {}),
    })
    const curationDir = resolveCurationDir(ctx, { ...options, dshHome })
    const dbg = createLogger(
      resolveDebugLogPath(ctx, effectiveConfig, { ...options, configPath, dshHome })
    )

    if (effectiveConfig.curatePolicy === 'off' && !options.forceRun) {
      return { executed: false, reason: 'curate_policy_off' }
    }

    const events = await resolveSessionEvents(
      ctx,
      session,
      sessionId,
      options.getEvents,
      dshHome,
      {
        ...options,
        keepRecentTurns: effectiveConfig.keepRecentTurns,
        contextPercentGraceTurns: effectiveConfig.contextPercentGraceTurns,
      }
    )
    if (!Array.isArray(events) || events.length === 0) {
      return { executed: false, reason: 'no_events' }
    }
    if (hasActiveHostCompaction(events)) {
      return { executed: false, reason: 'host_compaction_active' }
    }

    const match = matchTargetSession(
      { sessionId, cwd, header: session?.header, agentPreset: session?.agentPreset },
      effectiveConfig,
      {
      ctx,
      dshHome,
      fishHomeDir: options.fishHomeDir,
      perchHomeDir: options.perchHomeDir,
      homeJsonPath: options.homeJsonPath,
      lockJsonPath: options.lockJsonPath,
    })

    const state = loadCurationState(curationDir, sessionId)
    const toolName = options.toolName || defaultCurationToolName()
    const probe = await probeCurationExecutionMode({
      ctx,
      sessionId,
      events,
      config: effectiveConfig,
      state,
      toolName,
      matchReason: match.reason,
    })

    state.lastProbe = {
      mode: probe.mode,
      reason: probe.reason,
      hint: probe.hint,
      checkedAt: probe.checkedAt,
    }
    saveCurationState(curationDir, sessionId, state)

    // 尝试方案 B（主会话静默唤醒 + 自动折叠）
    if (probe.mode === 'wake' && probe.agent && typeof probe.agent.followup === 'function') {
      const catalog = buildCurationCatalog(events, state, effectiveConfig)
      const wakeMsg = buildWakeCurationMessage({
        catalog,
        config: effectiveConfig,
        toolName,
      })
      const startSeqBefore = events.reduce(
        (m, e) => (typeof e?.seq === 'number' && e.seq > m ? e.seq : m),
        -1
      )
      const wakeMeta = {
        wakeId: wakeMsg.source.wakeId,
        wakeMsgId: wakeMsg.id,
        startedAt: Date.now(),
        startSeqBefore,
      }
      if (options.activeWakeTurns instanceof Map) {
        options.activeWakeTurns.set(normSid, wakeMeta)
      }
      try {
        await probe.agent.followup(wakeMsg)
        dbg(`方案 B 静默自理唤醒已投递：session=${normSid} wakeId=${wakeMeta.wakeId}`)
        return {
          executed: true,
          mode: 'wake',
          reason: probe.reason,
          probe: state.lastProbe,
          wakeMeta,
        }
      } catch (err) {
        if (options.activeWakeTurns instanceof Map) {
          options.activeWakeTurns.delete(normSid)
        }
        dbg(`方案 B 投递失败（${err?.message ?? err}），自动降级方案 A`)
        state.lastProbe = {
          mode: 'background',
          reason: 'wake_followup_failed_fallback',
          hint: `方案 B 投递失败（${err?.message ?? err}），已自动降级为方案 A。`,
          checkedAt: Date.now(),
        }
        saveCurationState(curationDir, sessionId, state)
      }
    }

    // 方案 A（纯后台静默单轮 + 立即安全落盘）
    const llm = options.llm ?? safeGetService(ctx, 'llm')
    const bgRes = await runBackgroundCurationPass({
      llm,
      session,
      sessionId,
      events,
      config: effectiveConfig,
      curationDir,
      log: dbg,
    })
    if (!bgRes.executed) {
      return {
        executed: false,
        mode: 'background',
        reason: bgRes.reason,
        probe: state.lastProbe,
      }
    }

    let commitRes = { executed: false, rewritesApplied: 0, identityHeadArmed: false }
    if (session) {
      memu = openMemuGate({
        sessionId,
        events,
        config: effectiveConfig,
        options,
        dshHome,
        mode: 'manual',
        respectCursor: false,
        dbg,
      })
      if (!memu || memu.gate.proceed) {
        commitRes = await applyPendingCurationsForSession({
          ctx,
          session,
          sessionId,
          events,
          config: effectiveConfig,
          curationDir,
          appendTombstone: (tomb) =>
            appendTombstoneToSession(ctx, session, sessionId, tomb, options.appendEvent, {
              liveEvents: events,
            }),
          memu,
          log: dbg,
        })
      }
    }

    return {
      executed: true,
      mode: 'background',
      reason: state.lastProbe?.reason || 'background_done',
      probe: state.lastProbe,
      applied: bgRes.applied,
      committed: commitRes,
    }
  } finally {
    await finishMemuFold(memu)
    if (shouldLock) {
      inFlight.delete(normSid)
    }
  }
}
