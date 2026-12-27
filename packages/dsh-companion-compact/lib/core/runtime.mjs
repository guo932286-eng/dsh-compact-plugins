import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { safeGetService } from './service-compat.mjs'
import {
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
} from './config.mjs'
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
} from './curation.mjs'
import {
  removeColdArchiveBatch,
  resolveColdArchiveRoot,
  writeColdArchiveBatch,
} from './cold-archive.mjs'
import { createHostLlmSummarizer } from './llm-summarizer.mjs'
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
} from './planner.mjs'
import { streamZstdFileLinesSync } from './zstd.mjs'
import {
  applyCursorCap,
  createMemuFoldSession,
  decideMemuGate,
  describeMemuLinkage,
  getDefaultMemuLink,
  getMemuSyncState,
} from './memu-coordination.mjs'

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
  if (hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
    // LRU 刷新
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
    mtimeMs: stat.mtimeMs,
    size: stat.size,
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
        fileStat = fs.statSync(targetFile)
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

async function resolveLiveEventsOnly(ctx, session, sessionId, customGetEvents, dshHome, options = {}) {
  if (typeof customGetEvents === 'function') {
    const got = await customGetEvents(session, sessionId)
    return Array.isArray(got) ? got : null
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

/** 剥离只在插件内部使用的字段，避免写进宿主日志。 */
export function toWireTombstone(tombstone) {
  const wire = { ...tombstone }
  for (const key of RUNTIME_ONLY_TOMBSTONE_KEYS) delete wire[key]
  return wire
}

async function appendTombstoneToSession(ctx, session, sessionId, rawTombstone, customAppendEvent) {
  const tombstone = toWireTombstone(rawTombstone)
  if (typeof customAppendEvent === 'function') {
    await customAppendEvent(session, tombstone, sessionId)
    return { appended: true }
  }
  if (typeof session?.appendEvent === 'function') {
    await session.appendEvent(tombstone)
    return { appended: true }
  }
  if (typeof session?.append === 'function') {
    // 兼容 DSH 0.2.x 原生三参签名 session.append('user/message', data, opts) 与单参 mock
    if (session.append.length >= 2) {
      await session.append(
        tombstone.type,
        rawTombstone?.messageData && typeof rawTombstone.messageData === 'object'
          ? { ...rawTombstone.messageData, id: tombstone.id }
          : {
              id: tombstone.id,
              role: 'user',
              content: tombstone.content,
              source: tombstone.source,
            },
        { surfaceOp: tombstone.surfaceOp, sourceEventSeqs: tombstone.sourceEventSeqs }
      )
    } else {
      await session.append(tombstone)
    }
    return { appended: true }
  }
  if (typeof session?.controller?.appendEvent === 'function') {
    await session.controller.appendEvent(tombstone)
    return { appended: true }
  }
  const sessionsSvc = safeGetService(ctx, 'sessions')
  if (typeof sessionsSvc?.appendEvent === 'function') {
    await sessionsSvc.appendEvent(sessionId, tombstone)
    return { appended: true }
  }
  return {
    appended: false,
    reason: 'host_append_api_unavailable',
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
        `MemU 协同: 通道=${sync.source} known=${sync.known} bound=${sync.bound} checked=${sync.checkedThroughSeq ?? '-'} pending=${sync.pendingThroughSeq ?? '-'} 整理中=${Boolean(sync.consolidating?.active)} 模式=${mode} 决策=${gate.reason}${gate.cursorCap !== null ? ` cap=${gate.cursorCap}` : ''}${sync.degraded ? ` degraded=${sync.degraded}` : ''}`
      )
    }
    const fold = createMemuFoldSession({ link, sessionId, events, gate, mode, log: dbg })
    return { link, sync, gate, fold }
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

    const events = await resolveSessionEvents(
      ctx,
      session,
      sessionId,
      options.getEvents,
      dshHome,
      options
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

    if (!options.dryRun) {
      const emergencyChars = Math.floor(
        (effectiveConfig.thresholdChars * (effectiveConfig.memuEmergencyPercent || 150)) / 100
      )
      const memuMode =
        options.autoTrigger && !options.manualTrigger
          ? Number(plan.activeChars) >= emergencyChars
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

    for (const [i, run] of runsToDo.entries()) {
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
        summaryResult = await buildSummaryDetailed(run, effectiveConfig, effectiveSummarizer)
        if (summaryResult.text.length >= run.rawChars) {
          dbg(
            `跳过 seq ${run.startSeq}-${run.endSeq}：摘要(${summaryResult.text.length}字)未短于原文(${run.rawChars}字)`
          )
          continue
        }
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
        options
      )
      if (!Array.isArray(liveEvents) || liveEvents.length === 0) {
        dbg(`中止写入 seq ${run.startSeq}-${run.endSeq}：无法获取实时事件以校验并发状态（fail-closed）`)
        return {
          executed: tombstones.length > 0,
          reason: tombstones.length > 0 ? 'compacted_partial' : 'verification_unavailable',
          plan,
          tombstones,
        }
      }
      if (hasActiveHostCompaction(liveEvents)) {
        dbg(`中止后续写入：异步摘要期间宿主启动了原生压缩（compaction/start）`)
        return {
          executed: tombstones.length > 0,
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
        const permit = await memu.fold.beforeWrite()
        if (!permit.ok) {
          memuStop = permit.reason
          break
        }
      }

      let res
      try {
        res = await appendTombstoneToSession(ctx, session, sessionId, tombstone, options.appendEvent)
      } catch (err) {
        dbg(`写入 seq ${run.startSeq}-${run.endSeq} 冲突跳过: ${err?.message ?? String(err)}`)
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
          executed: tombstones.length > 0,
          reason: res.reason,
          plan,
          tombstones,
        }
      }

      tombstones.push(tombstone)
      memu?.fold.recordWrite(tombstone)
      dbg(`第 ${i + 1} 段写入成功，摘要 ${summaryResult.text.length} 字`)
    }

    if (tombstones.length === 0) {
      return {
        executed: false,
        reason: memuStop ?? 'skipped_contended_or_changed',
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

    const events = await resolveSessionEvents(
      ctx,
      session,
      sessionId,
      options.getEvents,
      dshHome,
      options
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
      for (const batch of batchesToDo) {
        const imp = await buildColdArchiveImpressionDetailed(
          batch,
          effectiveConfig,
          effectiveSummarizer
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

    for (const batch of batchesToDo) {
      const imp = await buildColdArchiveImpressionDetailed(
        batch,
        effectiveConfig,
        effectiveSummarizer
      )
      const liveEvents = await resolveLiveEventsOnly(ctx, session, sessionId, options.getEvents)
      if (!Array.isArray(liveEvents) || liveEvents.length === 0) break
      if (hasActiveHostCompaction(liveEvents)) break
      if (!isRunStillOnSurface(session, batch, liveEvents)) {
        dbg(`冷归档跳过 seq ${batch.startSeq}-${batch.endSeq}：surface 已变更`)
        continue
      }

      if (memu) {
        const permit = await memu.fold.beforeWrite()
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
        res = await appendTombstoneToSession(ctx, session, sessionId, tombstone, options.appendEvent)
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
      options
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
        options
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
        const permit = await memu.fold.beforeWrite()
        if (!permit.ok) {
          memuStop = permit.reason
          break
        }
      }

      let res
      try {
        res = await appendTombstoneToSession(ctx, session, sessionId, tombstone, options.appendEvent)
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
  return PLUGIN_NAME === 'dsh-workfish-compact'
    ? 'workfish_compact_config'
    : 'companion_compact_config'
}

/**
 * 在 turn/end 落盘鱼本轮提交的自理清单（rewrite_summary / sync_identity_head），
 * 若本轮属于方案 B 定时整理唤醒轮，则一并安全折叠整理过程。
 */
export async function commitPendingCurationsOnTurnEnd(ctx, session, options = {}) {
  const sessionId = resolveSessionId(session)
  const normSid = normalizeSid(sessionId)
  if (!normSid) return { executed: false, reason: 'missing_session_id' }

  const dshHome = resolveDshHome(ctx, options.dshHome)
  const configPath = resolveConfigPath(ctx, { configPath: options.configPath, dshHome })
  const config = loadConfig(configPath)
  const curationDir = resolveCurationDir(ctx, { ...options, dshHome })
  const dbg = createLogger(resolveDebugLogPath(ctx, config, { ...options, configPath, dshHome }))

  const events = await resolveSessionEvents(
    ctx,
    session,
    sessionId,
    options.getEvents,
    dshHome,
    options
  )
  if (!Array.isArray(events) || events.length === 0) {
    return { executed: false, reason: 'no_events' }
  }

  let memu = null
  try {
    memu = openMemuGate({
      sessionId,
      events,
      config,
      options,
      dshHome,
      mode: 'manual',
      respectCursor: false,
      dbg,
    })
    if (memu && !memu.gate.proceed) {
      return { executed: false, reason: memu.gate.reason }
    }
    const appendTomb = (tomb) =>
      appendTombstoneToSession(ctx, session, sessionId, tomb, options.appendEvent)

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
    })

    let foldRes = null
    if (options.wakeMeta) {
      const latestEvents =
        typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : events
      const parts = []
      if (applied.rewritesApplied > 0) parts.push(`重写 ${applied.rewritesApplied} 条旧摘要`)
      if (applied.identityHeadArmed) parts.push('已预约刷新开头身份')
      foldRes = await foldCurationWakeTurn({
        events: latestEvents,
        wakeMeta: options.wakeMeta,
        summaryNote: parts.join('、'),
        appendTombstone: appendTomb,
        memu,
      })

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
    await finishMemuFold(memu)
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
      options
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
            appendTombstoneToSession(ctx, session, sessionId, tomb, options.appendEvent),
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
