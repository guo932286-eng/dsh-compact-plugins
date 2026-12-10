import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import {
  isPathInside,
  loadConfig,
  matchTargetSession,
  normalizeConfig,
  normalizeSid,
  resolveConfigPath,
  resolveDebugLogPath,
  resolveDshHome,
} from './config.mjs'
import { createHostLlmSummarizer } from './llm-summarizer.mjs'
import {
  PLUGIN_NAME,
  buildSummaryDetailed,
  buildTombstoneEvent,
  getActiveSurfaceEvents,
  hasActiveHostCompaction,
  planCompaction,
  redactSensitiveText,
  selectRunsForRange,
} from './planner.mjs'
import { streamZstdFileLinesSync } from './zstd.mjs'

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
    'model/selection',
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

export function readSessionFileEvents(sessionId, dshHome, options = {}) {
  try {
    if (!sessionId || !dshHome) return null
    const sid = normalizeSid(sessionId)
    if (!/^[0-9a-zA-Z-]+$/.test(sid)) return null
    if (typeof zlib.zstdDecompressSync !== 'function') return null

    const sessionsRoot = path.join(dshHome, 'sessions')
    if (!fs.existsSync(sessionsRoot)) return null

    const candidateFiles = [
      path.join(sessionsRoot, `session-${sid}`, 'session.v4.jsonl.zstd'),
      path.join(sessionsRoot, sid, 'session.v4.jsonl.zstd'),
    ]
    const entries = fs.readdirSync(sessionsRoot, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink?.()) continue
      candidateFiles.push(path.join(sessionsRoot, entry.name, `session-${sid}`, 'session.v4.jsonl.zstd'))
      candidateFiles.push(path.join(sessionsRoot, entry.name, sid, 'session.v4.jsonl.zstd'))
    }

    let targetFile = null
    for (const candidate of candidateFiles) {
      if (fs.existsSync(candidate)) {
        targetFile = candidate
        break
      }
    }
    if (!targetFile) return null

    const events = []
    let pendingFrameEvents = []
    let eventCapExceeded = false
    const maxSeqExclusive = Number.isFinite(options?.maxSeqExclusive)
      ? options.maxSeqExclusive
      : undefined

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

  // 优先读取 DSH 0.2 原生 snapshotEvents（返回只读冻结快照，只做浅数组拷贝不修改原对象）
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
  if (typeof ctx?.sessions?.getEvents === 'function') {
    const got = await ctx.sessions.getEvents(sessionId)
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

async function appendTombstoneToSession(ctx, session, sessionId, tombstone, customAppendEvent) {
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
        {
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
  if (typeof ctx?.sessions?.appendEvent === 'function') {
    await ctx.sessions.appendEvent(sessionId, tombstone)
    return { appended: true }
  }
  return {
    appended: false,
    reason: 'host_append_api_unavailable',
  }
}

export async function runCompactionForSession(ctx, session, options = {}) {
  const sessionId = resolveSessionId(session)
  const cwd = resolveSessionCwd(session)
  const normSid = normalizeSid(sessionId)
  const inFlight = getInFlightSet(options)
  const shouldLock = Boolean(normSid) && !options.dryRun && !options.lockHeldByCaller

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
          { sessionId, cwd },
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

    const plan = planCompaction(events, effectiveConfig, {
      ignoreThreshold: Boolean(options.ignoreThreshold),
      ignoreDisabled: Boolean(options.forceRun),
    })
    dbg(
      `计划: shouldCompact=${plan.shouldCompact} reason=${plan.reason} activeChars=${plan.activeChars ?? '-'} runs=${plan.runs?.length ?? 0} match=${matchReason}`
    )
    if (!plan.shouldCompact) {
      return { executed: false, reason: plan.reason, plan, tombstones: [] }
    }

    const hasSelectionFilter =
      options.selectedRanges !== undefined ||
      Number.isFinite(options.seqStart) ||
      Number.isFinite(options.seqEnd)
    const selectedRuns = hasSelectionFilter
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

    const llm = options.llm ?? ctx?.llm ?? null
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
    const maxContentRuns = hasSelectionFilter
      ? Number.isFinite(options.maxRunsLimit)
        ? options.maxRunsLimit
        : 20
      : Number.isFinite(options.maxRunsPerTurn)
        ? options.maxRunsPerTurn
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
      dbg(`第 ${i + 1} 段写入成功，摘要 ${summaryResult.text.length} 字`)
    }

    if (tombstones.length === 0) {
      return {
        executed: false,
        reason: 'skipped_contended_or_changed',
        plan,
        tombstones,
      }
    }

    return {
      executed: true,
      reason: runsToDo.length < selectedRuns.length ? 'compacted_partial' : 'compacted',
      plan,
      tombstones,
    }
  } finally {
    if (shouldLock) {
      inFlight.delete(normSid)
    }
  }
}
