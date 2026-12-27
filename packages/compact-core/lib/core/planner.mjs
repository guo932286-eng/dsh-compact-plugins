import { randomUUID } from "node:crypto"
import { normalizeConfig } from "../contracts/config-normalize.mjs"
import { PRESET } from "../contracts/preset.mjs"
import {
  SURFACE_TYPES,
  contentOf,
  extractAssistantReasoningText,
  extractAssistantText,
  extractEventText,
  extractToolCallIds,
  getActiveSurfaceEvents,
  getEventCharLength,
  hasToolCall,
  isReasoningPart,
  isSurfaceEvent,
  messageRecordOf,
  sourceOf,
  toolCallCount,
  toolResultCallIdOf,
} from "./event-model.mjs"
import {
  clampText,
  formatTimePlus8,
  redactSensitiveText,
  replaceFencedCodeBlocks,
  sanitizeTranscriptText,
  stripMetadataNoise,
} from "./redact.mjs"
import {
  CURATE_WAKE_SOURCE_KIND,
  DROP_CARRIER_SOURCE_KINDS,
  HOST_COMPACTION_STALE_MS,
  MIN_RUN_CHARS,
  PLUGIN_NAME,
  SUMMARY_DISCLAIMER_LINE,
  SUMMARY_HEADER_RE,
  TOMBSTONE_SOURCE_KIND,
  TOMBSTONE_SOURCE_KINDS,
  buildMergedTombstoneText,
  computeCutoffSeq,
  eventTimeOf,
  extractFoldedToolCount,
  extractSystemSectionKeys,
  findLatestMemuIndices,
  findProtectedSystemIndices,
  formatSummaryHeader,
  hasActiveHostCompaction,
  hasSummarySourceTag,
  hasTombstoneNoise,
  indexDropCarrierOrigins,
  isAgentInstructionsEvent,
  isAnyTombstone,
  isBridgedUserEvent,
  isColdArchiveTombstone,
  isDropCarrier,
  isDropTombstone,
  isEmptyShellTombstoneText,
  isMachineNoiseUserEvent,
  isMemuAnchorEvent,
  isMemuGuideEvent,
  isOwnTombstone,
  isProtectedEvent,
  isRollupTombstone,
  isRollupTombstoneText,
  isRuntimeContextEvent,
  isSelfEditedTombstone,
  isSkillCatalogEvent,
  isSummaryDisclaimerLine,
  isSummaryHeaderLine,
  isSummaryMetaLine,
  isToolUpdateDeveloperEvent,
  isTrivialUserUtterance,
  isWakeSource,
  isWakeSourceKind,
  isWakeUserEvent,
  parseSummaryHeaderRange,
  positionalSeqRange,
  replaceOrPrependSummaryHeader,
  resolveTombstoneOrigin,
  scrubTombstoneNoiseText,
} from "./rules.mjs"
import {
  appendMissingWorkAnchors,
  extractToolCallsInfo,
  extractWorkAnchors,
  hasDialogueContent,
  summarizeToolResultSignal,
} from "./work-anchors.mjs"
import { recallRawEvents } from "./recall.mjs"
import {
  buildAbsorbedDropEvent,
  buildDropTombstoneEvent,
  buildMergedDropTombstoneEvent,
  buildSurfaceToolPairGroups,
  computeProtectedSurfaceIndices,
  findOpenTurnStartSeq,
  inspectTailSurface,
  planDropWrite,
  planTailPrune,
} from "./tail-hygiene.mjs"

export * from "./event-model.mjs"
export * from "./redact.mjs"
export * from "./rules.mjs"
export * from "./work-anchors.mjs"
export * from "./recall.mjs"
export * from "./tail-hygiene.mjs"

function eventPairingDelta(event) {
  if (!event) return 0
  if (event.type === 'assistant/message') return toolCallCount(event)
  if (event.type === 'tool/result') return -1
  return 0
}

/**
 * 严格按工具调用/结果配对增量裁切一段连续事件，确保两端不会拆散并发 tool-call 与 tool-result。
 */
export function trimBalancedRunEvents(events = []) {
  let start = 0
  let balance = 0
  let lastZeroIdx = -1

  for (let i = 0; i < events.length; i += 1) {
    balance += eventPairingDelta(events[i])
    if (balance < 0) {
      start = i + 1
      balance = 0
      lastZeroIdx = -1
    } else if (balance === 0) {
      lastZeroIdx = i
    }
  }

  if (lastZeroIdx < start) return []
  return events.slice(start, lastZeroIdx + 1)
}

/**
 * 统计距离最近一次本插件写入摘要墓碑（surfaceOp: replace）之后已过去多少轮对话。
 * 用于自动后台压缩的批量积攒冷却门禁，避免每轮挤牙膏式 replace 破坏 Prompt Cache 并导致宿主重复写 request/header。
 */
export function computeTurnsSinceLastCompact(sortedEvents = []) {
  let lastOwnCompactSeq = -1
  for (let i = sortedEvents.length - 1; i >= 0; i -= 1) {
    const ev = sortedEvents[i]
    if (isOwnTombstone(ev) && !isDropTombstone(ev)) {
      lastOwnCompactSeq = ev.seq
      break
    }
  }
  if (lastOwnCompactSeq < 0) {
    return {
      hasPriorCompact: false,
      lastOwnCompactSeq: -1,
      turnsSinceLastCompact: Infinity,
    }
  }
  const hasTurnMarkers = sortedEvents.some(
    (e) => e.type === 'turn/end' || e.type === 'turn/start'
  )
  let turnsSinceLastCompact = 0
  if (hasTurnMarkers) {
    for (const ev of sortedEvents) {
      if (ev.seq <= lastOwnCompactSeq) continue
      if (ev.type === 'turn/end') turnsSinceLastCompact += 1
    }
  } else {
    for (const ev of sortedEvents) {
      if (ev.seq <= lastOwnCompactSeq) continue
      if (
        ev.type === 'user/message' &&
        ev.surfaceOp?.op !== 'replace' &&
        !isMachineNoiseUserEvent(ev)
      ) {
        turnsSinceLastCompact += 1
      }
    }
  }
  return {
    hasPriorCompact: true,
    lastOwnCompactSeq,
    turnsSinceLastCompact,
  }
}

export function extractUsageInputTokens(event) {
  const u = event?.data?.usage ?? event?.usage
  if (u && typeof u === 'object') {
    const uncached = Number.isFinite(u.uncachedInputTokens) ? Math.max(0, u.uncachedInputTokens) : 0
    const cacheRead = Number.isFinite(u.cacheReadTokens) ? Math.max(0, u.cacheReadTokens) : 0
    const cacheWrite = Number.isFinite(u.cacheWriteTokens) ? Math.max(0, u.cacheWriteTokens) : 0
    const dshSum = uncached + cacheRead + cacheWrite
    if (dshSum > 0) return Math.round(dshSum)
    if (Number.isFinite(u.inputTokens) && u.inputTokens > 0) return Math.round(u.inputTokens)
    if (Number.isFinite(u.promptTokens) && u.promptTokens > 0) return Math.round(u.promptTokens)
    if (Number.isFinite(u.input_tokens) && u.input_tokens > 0) return Math.round(u.input_tokens)
    if (Number.isFinite(u.prompt_tokens) && u.prompt_tokens > 0) return Math.round(u.prompt_tokens)
  }
  if (Number.isFinite(event?._usageInputTokens) && event._usageInputTokens > 0) {
    return Math.round(event._usageInputTokens)
  }
  return 0
}

export function extractContextWindow(sortedEvents = []) {
  for (let i = sortedEvents.length - 1; i >= 0; i -= 1) {
    const ev = sortedEvents[i]
    if (ev?.type !== 'request/context') continue
    const cw = ev?.data?.contextWindow ?? ev?.contextWindow
    if (Number.isFinite(cw) && cw > 0) return Math.round(cw)
  }
  return 0
}

export function evaluateContextWatermark(
  sortedEvents = [],
  activeChars = 0,
  rawConfig = {},
  lastOwnCompactSeq = -1,
  livePressure = null
) {
  const config = normalizeConfig(rawConfig)
  const thresholdPercent = config.thresholdContextPercent ?? 0
  const graceTurns = config.contextPercentGraceTurns ?? 15

  const liveWindow =
    Number.isFinite(livePressure?.contextWindow) && livePressure.contextWindow > 0
      ? Math.round(livePressure.contextWindow)
      : 0
  const contextWindow = liveWindow || extractContextWindow(sortedEvents)

  const minPlausibleTokens = activeChars >= 10000 ? Math.floor(activeChars * 0.25) : 0
  let latestInputTokens = 0
  let recentPlausibleTokens = 0
  let inspectedSamples = 0
  for (let i = sortedEvents.length - 1; i >= 0; i -= 1) {
    const ev = sortedEvents[i]
    if (ev?.type !== 'assistant/message') continue
    if (lastOwnCompactSeq >= 0 && ev.seq <= lastOwnCompactSeq) break
    const t = extractUsageInputTokens(ev)
    if (t <= 0) continue
    if (latestInputTokens === 0) latestInputTokens = t
    if (t >= minPlausibleTokens && t > recentPlausibleTokens) {
      recentPlausibleTokens = t
    }
    inspectedSamples += 1
    if (inspectedSamples >= 4 && recentPlausibleTokens > 0) break
  }
  if (latestInputTokens === 0) {
    for (let i = sortedEvents.length - 1; i >= 0; i -= 1) {
      const ev = sortedEvents[i]
      if (ev?.type !== 'assistant/message') continue
      const t = extractUsageInputTokens(ev)
      if (t > 0) {
        latestInputTokens = t
        break
      }
    }
  }
  const robustLatestTokens =
    minPlausibleTokens > 0 &&
    latestInputTokens > 0 &&
    latestInputTokens < minPlausibleTokens &&
    recentPlausibleTokens >= minPlausibleTokens
      ? recentPlausibleTokens
      : latestInputTokens

  const liveTokens =
    Number.isFinite(livePressure?.projectedTokens) && livePressure.projectedTokens > 0
      ? Math.round(livePressure.projectedTokens)
      : Number.isFinite(livePressure?.pressureTokens) && livePressure.pressureTokens > 0
        ? Math.round(livePressure.pressureTokens)
        : 0
  const effectiveInputTokens =
    liveTokens > 0 &&
    (minPlausibleTokens === 0 ||
      liveTokens >= minPlausibleTokens ||
      robustLatestTokens < minPlausibleTokens)
      ? liveTokens
      : robustLatestTokens || liveTokens

  if (thresholdPercent <= 0 || contextWindow <= 0 || effectiveInputTokens <= 0) {
    return {
      mode: 'chars',
      contextWindow,
      inputTokens: effectiveInputTokens,
      currentPercent: contextWindow > 0 && effectiveInputTokens > 0
        ? Number(((effectiveInputTokens / contextWindow) * 100).toFixed(2))
        : 0,
      thresholdContextPercent: thresholdPercent,
      graceTurns,
    }
  }

  const targetTokens = Math.max(1, Math.floor((contextWindow * thresholdPercent) / 100))
  const currentPercent = Number(((effectiveInputTokens / contextWindow) * 100).toFixed(2))
  const emergencyPercent = Math.min(92, Math.max(thresholdPercent + 35, 70))

  const hasTurnMarkers = sortedEvents.some(
    (e) => e.type === 'turn/end' || e.type === 'turn/start'
  )
  const turnsAfterCompact = []
  if (hasTurnMarkers) {
    let curMaxTokens = 0
    let curTurnEndSeq = -1
    let seenActivity = false
    for (const ev of sortedEvents) {
      if (ev.seq <= lastOwnCompactSeq) continue
      if (ev.type === 'turn/start') {
        curMaxTokens = 0
        seenActivity = true
      } else if (ev.type === 'assistant/message') {
        const t = extractUsageInputTokens(ev)
        if (t > curMaxTokens) curMaxTokens = t
        seenActivity = true
      } else if (ev.type === 'turn/end') {
        if (seenActivity || curMaxTokens > 0) {
          curTurnEndSeq = ev.seq
          turnsAfterCompact.push({ endSeq: curTurnEndSeq, maxTokens: curMaxTokens })
        }
        curMaxTokens = 0
        seenActivity = false
      }
    }
  } else {
    for (const ev of sortedEvents) {
      if (ev.seq <= lastOwnCompactSeq) continue
      if (ev.type === 'assistant/message') {
        turnsAfterCompact.push({ endSeq: ev.seq, maxTokens: extractUsageInputTokens(ev) })
      }
    }
  }

  let crossedTurnIdx = -1
  for (let i = 0; i < turnsAfterCompact.length; i += 1) {
    if (turnsAfterCompact[i].maxTokens >= targetTokens) {
      crossedTurnIdx = i
      break
    }
  }
  if (crossedTurnIdx === -1 && effectiveInputTokens >= targetTokens && turnsAfterCompact.length > 0) {
    crossedTurnIdx = turnsAfterCompact.length - 1
  }
  const turnsSinceCrossed =
    crossedTurnIdx >= 0 ? Math.max(0, turnsAfterCompact.length - 1 - crossedTurnIdx) : 0
  const crossedTurnSeq = crossedTurnIdx >= 0 ? turnsAfterCompact[crossedTurnIdx].endSeq : -1

  const excessTokens = Math.max(0, effectiveInputTokens - targetTokens)
  const tokensPerChar = Math.min(
    1.5,
    Math.max(0.25, activeChars > 0 ? effectiveInputTokens / activeChars : 0.7)
  )
  const targetCharsToShed =
    excessTokens > 0 ? Math.ceil(excessTokens / tokensPerChar) + 1200 : 0

  let ready = false
  let reason = 'below_context_percent'
  if (currentPercent >= emergencyPercent) {
    ready = true
    reason = 'context_percent_emergency'
  } else if (currentPercent >= thresholdPercent) {
    if (turnsSinceCrossed >= graceTurns) {
      ready = true
      reason = 'context_percent_ready'
    } else {
      ready = false
      reason = 'context_percent_grace_wait'
    }
  }

  return {
    mode: 'context_percent',
    contextWindow,
    inputTokens: effectiveInputTokens,
    currentPercent,
    thresholdContextPercent: thresholdPercent,
    targetTokens,
    graceTurns,
    turnsSinceCrossed,
    crossedTurnSeq,
    emergencyPercent,
    excessTokens,
    tokensPerChar: Number(tokensPerChar.toFixed(3)),
    targetCharsToShed,
    ready,
    reason,
  }
}

function estimateNetShedChars(rawChars, maxSummaryChars) {
  const estSummary = Math.min(maxSummaryChars, Math.max(240, Math.round(rawChars * 0.18)))
  return Math.max(0, rawChars - estSummary)
}

export function trimRunsToTargetChars(runs = [], targetCharsToShed = 0, rawConfig = {}, hasStructuredToolCalls = false) {
  if (!Array.isArray(runs) || runs.length === 0 || !Number.isFinite(targetCharsToShed) || targetCharsToShed <= 0) {
    return runs
  }
  const config = normalizeConfig(rawConfig)
  const selected = []
  let shedSoFar = 0

  for (const run of runs) {
    if (shedSoFar >= targetCharsToShed && selected.length > 0) break

    if (run.kind !== 'summarize' || !Array.isArray(run.events) || run.events.length <= 2) {
      selected.push(run)
      shedSoFar += estimateNetShedChars(run.rawChars || 0, config.maxSummaryChars)
      continue
    }

    const fullShed = estimateNetShedChars(run.rawChars || 0, config.maxSummaryChars)
    const remainingNeeded = targetCharsToShed - shedSoFar

    if (fullShed <= Math.max(remainingNeeded * 1.35, remainingNeeded + 4000)) {
      selected.push(run)
      shedSoFar += fullShed
      continue
    }

    let accChars = 0
    let cutLen = 0
    for (let i = 0; i < run.events.length; i += 1) {
      const ev = run.events[i]
      accChars += getEventCharLength(ev)
      const nextEv = run.events[i + 1]
      const isTurnBoundary =
        !nextEv ||
        (nextEv.type === 'user/message' &&
          !isMachineNoiseUserEvent(nextEv) &&
          !isWakeUserEvent(nextEv, config.ignoreSourceKinds))
      if (isTurnBoundary && estimateNetShedChars(accChars, config.maxSummaryChars) >= remainingNeeded) {
        const candidateSlice = hasStructuredToolCalls
          ? trimBalancedRunEvents(run.events.slice(0, i + 1))
          : run.events.slice(0, i + 1)
        if (candidateSlice.length > 0 && candidateSlice[0] === run.events[0]) {
          cutLen = candidateSlice.length
          break
        }
      }
    }

    if (cutLen > 0 && cutLen < run.events.length) {
      const subEvents = run.events.slice(0, cutLen)
      const subNodes = subEvents.map((e) => e.seq)
      const subRanges = subEvents.map((ev) => positionalSeqRange(ev))
      const displayStartSeq = Math.min(...subRanges.map((r) => r[0]))
      const displayEndSeq = Math.max(...subRanges.map((r) => r[1]))
      const rawChars = subEvents.reduce((sum, e) => sum + getEventCharLength(e), 0)
      selected.push({
        ...run,
        startSeq: subEvents[0].seq,
        endSeq: subEvents[subEvents.length - 1].seq,
        ...(displayStartSeq !== subEvents[0].seq || displayEndSeq !== subEvents[subEvents.length - 1].seq
          ? { displayStartSeq, displayEndSeq }
          : {}),
        surfaceEndIdx: run.surfaceStartIdx + subEvents.length - 1,
        surfaceNodes: subNodes,
        sourceEventSeqs: [...subNodes].sort((a, b) => a - b),
        rawChars,
        events: subEvents,
      })
      shedSoFar += estimateNetShedChars(rawChars, config.maxSummaryChars)
      break
    }

    selected.push(run)
    shedSoFar += fullShed
  }

  return selected.length > 0 ? selected : runs.slice(0, 1)
}

export function planCompaction(events = [], rawConfig = {}, planOptions = {}) {
  indexDropCarrierOrigins(events)
  const config = normalizeConfig(rawConfig)

  if (!config.enabled && !planOptions?.ignoreDisabled) {
    return {
      shouldCompact: false,
      reason: 'disabled',
      activeChars: 0,
      thresholdChars: config.thresholdChars,
      cutoffSeq: -Infinity,
      runs: [],
    }
  }

  const sorted = [...events]
    .filter((e) => e && typeof e.seq === 'number')
    .sort((a, b) => a.seq - b.seq)

  const activeSurface = getActiveSurfaceEvents(events)
  const activeChars = activeSurface.reduce((sum, e) => sum + getEventCharLength(e), 0)

  // 扫描并分组连续历史摘要：就地去噪、合并相邻空壳摘要、补齐来源标签（零 LLM、不重压原对话）
  const tombGroups = []
  const groupByStartIdx = new Map()
  const groupByEndIdx = new Map()

  const registerGroup = (items, anchor) => {
    const surfaceStartIdx = items[0].idx
    const surfaceEndIdx = items[items.length - 1].idx
    const surfaceNodes = items.map((x) => x.ev.seq)
    const ranges = items.map((x) => parseSummaryHeaderRange(x.cleaned, x.ev.seq, x.ev.seq))
    const dispStart = Math.min(...ranges.map((r) => r[0]))
    const dispEnd = Math.max(...ranges.map((r) => r[1]))
    const origin = resolveTombstoneOrigin(anchor.ev, anchor.cleaned)
    const anchorSrc = sourceOf(anchor.ev)
    const model =
      typeof anchorSrc?.model === 'string' && anchorSrc.model.trim()
        ? anchorSrc.model.trim()
        : undefined
    const fallbackReason =
      typeof anchorSrc?.fallbackReason === 'string' && anchorSrc.fallbackReason.trim()
        ? anchorSrc.fallbackReason.trim()
        : undefined
    const extraFoldedTools = items
      .filter((x) => x !== anchor)
      .reduce((sum, x) => sum + extractFoldedToolCount(x.cleaned), 0)
    const targetText = buildMergedTombstoneText(
      anchor.cleaned,
      dispStart,
      dispEnd,
      origin,
      extraFoldedTools,
      { rollup: isRollupTombstone(anchor.ev) }
    )
    const rawChars = items.reduce((sum, x) => sum + getEventCharLength(x.ev), 0)
    const stripDisclaimer = (s) =>
      String(s ?? '')
        .split(/\r?\n/)
        .filter((l) => !isSummaryDisclaimerLine(l))
        .join('\n')
        .trim()
    const needsUpdate =
      items.length > 1 ||
      (!isSelfEditedTombstone(anchor.ev) &&
        stripDisclaimer(targetText) !== stripDisclaimer(extractEventText(anchor.ev).trim()))

    const group = {
      anchor,
      items,
      surfaceStartIdx,
      surfaceEndIdx,
      surfaceNodes,
      dispStart,
      dispEnd,
      origin,
      rollup: isRollupTombstone(anchor.ev),
      model,
      fallbackReason,
      extraFoldedTools,
      targetText,
      rawChars,
      needsUpdate,
    }
    tombGroups.push(group)
    groupByStartIdx.set(surfaceStartIdx, group)
    groupByEndIdx.set(surfaceEndIdx, group)
  }

  const isSummaryOwnTombstone = (ev) =>
    isOwnTombstone(ev) && !isDropTombstone(ev) && !isColdArchiveTombstone(ev)

  let chainIdx = 0
  while (chainIdx < activeSurface.length) {
    if (!isSummaryOwnTombstone(activeSurface[chainIdx])) {
      chainIdx += 1
      continue
    }
    let chainEnd = chainIdx
    while (chainEnd < activeSurface.length && isSummaryOwnTombstone(activeSurface[chainEnd])) {
      chainEnd += 1
    }
    const chain = []
    for (let k = chainIdx; k < chainEnd; k += 1) {
      const ev = activeSurface[k]
      const cleaned = scrubTombstoneNoiseText(extractEventText(ev), config.userName)
      chain.push({
        ev,
        idx: k,
        cleaned,
        empty: isEmptyShellTombstoneText(cleaned, config.userName),
      })
    }

    const firstNonEmpty = chain.findIndex((x) => !x.empty)
    if (firstNonEmpty === -1) {
      registerGroup(chain, chain[0])
    } else {
      let curAnchor = chain[firstNonEmpty]
      let curItems = chain.slice(0, firstNonEmpty + 1)
      for (let k = firstNonEmpty + 1; k < chain.length; k += 1) {
        if (chain[k].empty) {
          curItems.push(chain[k])
        } else {
          registerGroup(curItems, curAnchor)
          curAnchor = chain[k]
          curItems = [chain[k]]
        }
      }
      registerGroup(curItems, curAnchor)
    }

    chainIdx = chainEnd
  }

  const toMaintenanceRun = (group) => ({
    kind: group.items.length > 1 ? 'coalesce' : 'scrub',
    startSeq: group.surfaceNodes[0],
    endSeq: group.surfaceNodes[group.surfaceNodes.length - 1],
    surfaceStartIdx: group.surfaceStartIdx,
    surfaceEndIdx: group.surfaceEndIdx,
    surfaceNodes: group.surfaceNodes,
    sourceEventSeqs: [...group.surfaceNodes].sort((a, b) => a - b),
    rawChars: group.rawChars,
    isNoiseOnly: true,
    preservedSummaryText: group.targetText,
    origin: group.origin,
    ...(group.rollup ? { rollup: true, rollupLevel: 2 } : {}),
    ...(group.model ? { model: group.model } : {}),
    ...(group.fallbackReason ? { fallbackReason: group.fallbackReason } : {}),
    events: group.items.map((x) => x.ev),
  })

  const maintenanceRuns = tombGroups.filter((g) => g.needsUpdate).map(toMaintenanceRun)
  const compactTurnState = computeTurnsSinceLastCompact(sorted)
  const contextWatermark = evaluateContextWatermark(
    sorted,
    activeChars,
    config,
    compactTurnState.lastOwnCompactSeq,
    planOptions?.contextPressure ?? null
  )
  const isContextPercentMode = contextWatermark.mode === 'context_percent'

  const applyBatchGate =
    !isContextPercentMode &&
    Boolean(planOptions?.enforceBatchGate) &&
    !planOptions?.ignoreThreshold &&
    !planOptions?.ignoreBatchGate &&
    (config.minBatchChars > 0 || config.minBatchTurns > 0)
  const batchState = applyBatchGate
    ? compactTurnState
    : { hasPriorCompact: false, lastOwnCompactSeq: -1, turnsSinceLastCompact: Infinity }

  if (isContextPercentMode && !planOptions?.ignoreThreshold) {
    if (!contextWatermark.ready && !planOptions?.ignoreGraceTurns) {
      return {
        shouldCompact: false,
        reason: contextWatermark.reason,
        activeChars,
        thresholdChars: config.thresholdChars,
        contextWatermark,
        cutoffSeq: -Infinity,
        runs: [],
      }
    }
    if (
      planOptions?.ignoreGraceTurns &&
      contextWatermark.currentPercent < contextWatermark.thresholdContextPercent
    ) {
      return {
        shouldCompact: false,
        reason: 'below_context_percent',
        activeChars,
        thresholdChars: config.thresholdChars,
        contextWatermark,
        cutoffSeq: -Infinity,
        runs: [],
      }
    }
  } else if (!isContextPercentMode && activeChars < config.thresholdChars && !planOptions?.ignoreThreshold) {
    if (maintenanceRuns.length > 0) {
      if (
        applyBatchGate &&
        batchState.hasPriorCompact &&
        config.minBatchTurns > 0 &&
        batchState.turnsSinceLastCompact < config.minBatchTurns
      ) {
        return {
          shouldCompact: false,
          reason: 'batch_cooldown',
          activeChars,
          thresholdChars: config.thresholdChars,
          contextWatermark,
          cutoffSeq: -Infinity,
          runs: [],
          batchGate: {
            ...batchState,
            minBatchTurns: config.minBatchTurns,
            minBatchChars: config.minBatchChars,
            pendingChars: 0,
          },
        }
      }
      return {
        shouldCompact: true,
        reason: 'scrub_only',
        activeChars,
        thresholdChars: config.thresholdChars,
        contextWatermark,
        cutoffSeq: -Infinity,
        runs: maintenanceRuns,
      }
    }
    return {
      shouldCompact: false,
      reason: 'below_threshold',
      activeChars,
      thresholdChars: config.thresholdChars,
      contextWatermark,
      cutoffSeq: -Infinity,
      runs: [],
    }
  }

  const cutoffSeq = computeCutoffSeq(sorted, config.keepRecentTurns)
  if (!Number.isFinite(cutoffSeq)) {
    if (maintenanceRuns.length > 0) {
      return {
        shouldCompact: true,
        reason: 'scrub_only',
        activeChars,
        thresholdChars: config.thresholdChars,
        contextWatermark,
        cutoffSeq,
        runs: maintenanceRuns,
      }
    }
    return {
      shouldCompact: false,
      reason: 'insufficient_turns',
      activeChars,
      thresholdChars: config.thresholdChars,
      contextWatermark,
      cutoffSeq,
      runs: [],
    }
  }

  const protectedSystem = findProtectedSystemIndices(activeSurface)
  const pinnedSeqSet = new Set(
    planOptions?.pinnedSeqs instanceof Set
      ? planOptions.pinnedSeqs
      : Array.isArray(planOptions?.pinnedSeqs)
        ? planOptions.pinnedSeqs
        : []
  )
  const foldHints = Array.isArray(planOptions?.foldHints) ? planOptions.foldHints : []

  let latestRuntimeCtxIdx = -1
  let latestAgentInstrIdx = -1
  let latestSkillCatalogIdx = -1
  for (let i = activeSurface.length - 1; i >= 0; i -= 1) {
    const ev = activeSurface[i]
    if (latestRuntimeCtxIdx === -1 && isRuntimeContextEvent(ev)) latestRuntimeCtxIdx = i
    if (latestAgentInstrIdx === -1 && isAgentInstructionsEvent(ev)) latestAgentInstrIdx = i
    if (latestSkillCatalogIdx === -1 && isSkillCatalogEvent(ev)) latestSkillCatalogIdx = i
  }

  const latestMemu = findLatestMemuIndices(activeSurface, config)

  let cutoffSurfaceIdx = activeSurface.length
  const isCutoffAnchor = (e) =>
    !isAnyTombstone(e) &&
    (e.surfaceOp?.op !== 'replace' || isDropCarrier(e)) &&
    positionalSeqRange(e)[0] >= cutoffSeq
  const foundIdx = activeSurface.findIndex(isCutoffAnchor)
  if (foundIdx !== -1) {
    cutoffSurfaceIdx = foundIdx
  }

  const hasStructuredToolCalls = sorted.some((e) => toolCallCount(e) > 0)

  const rawRuns = []
  let currentRun = []
  let currentRunStartIdx = -1

  const flushRun = () => {
    if (currentRun.length === 0) return
    const rawRun = currentRun
    const rawStartIdx = currentRunStartIdx
    currentRun = []
    currentRunStartIdx = -1

    let runEvents
    if (hasStructuredToolCalls) {
      runEvents = trimBalancedRunEvents(rawRun)
    } else {
      runEvents = [...rawRun]
      while (runEvents.length > 0 && runEvents[0].type === 'tool/result') {
        runEvents.shift()
      }
      while (runEvents.length > 0 && hasToolCall(runEvents[runEvents.length - 1])) {
        runEvents.pop()
      }
    }
    if (runEvents.length === 0) return

    const firstOffset = rawRun.indexOf(runEvents[0])
    const surfaceStartIdx = rawStartIdx + (firstOffset === -1 ? 0 : firstOffset)
    const surfaceEndIdx = surfaceStartIdx + runEvents.length - 1

    const startSeq = runEvents[0].seq
    const endSeq = runEvents[runEvents.length - 1].seq
    const surfaceNodes = runEvents.map((e) => e.seq)
    const sourceEventSeqs = [...surfaceNodes].sort((a, b) => a - b)
    const runRanges = runEvents.map((ev) => positionalSeqRange(ev))
    const displayStartSeq = Math.min(...runRanges.map((r) => r[0]))
    const displayEndSeq = Math.max(...runRanges.map((r) => r[1]))
    const rawChars = runEvents.reduce((sum, e) => sum + getEventCharLength(e), 0)
    const isNoiseOnly = runEvents.every(
      (e) =>
        e.type === 'system/message' ||
        isMachineNoiseUserEvent(e) ||
        isWakeUserEvent(e, config.ignoreSourceKinds)
    )
    const isProcessOnly = isNoiseOnly || !hasDialogueContent(runEvents, config)
    const adjacentToOwnTomb =
      (surfaceStartIdx > 0 && isSummaryOwnTombstone(activeSurface[surfaceStartIdx - 1])) ||
      (surfaceEndIdx + 1 < cutoffSurfaceIdx &&
        isSummaryOwnTombstone(activeSurface[surfaceEndIdx + 1]))

    if (rawChars >= MIN_RUN_CHARS || (isProcessOnly && adjacentToOwnTomb)) {
      rawRuns.push({
        kind: 'summarize',
        startSeq,
        endSeq,
        ...(displayStartSeq !== startSeq || displayEndSeq !== endSeq
          ? { displayStartSeq, displayEndSeq }
          : {}),
        surfaceStartIdx,
        surfaceEndIdx,
        surfaceNodes,
        sourceEventSeqs,
        rawChars,
        isNoiseOnly,
        isProcessOnly,
        events: runEvents,
      })
    }
  }

  for (let idx = 0; idx < activeSurface.length; idx += 1) {
    const event = activeSurface[idx]
    const isPinned =
      pinnedSeqSet.size > 0 &&
      (pinnedSeqSet.has(event.seq) ||
        (() => {
          const [pLo, pHi] = positionalSeqRange(event)
          for (const s of pinnedSeqSet) {
            if (s >= pLo && s <= pHi) return true
          }
          return false
        })())
    const isProtected =
      isPinned ||
      (event.type === 'system/message' && protectedSystem.protectedIndices.has(idx)) ||
      isToolUpdateDeveloperEvent(event) ||
      (isRuntimeContextEvent(event) && idx === latestRuntimeCtxIdx) ||
      (isAgentInstructionsEvent(event) && idx === latestAgentInstrIdx) ||
      (isSkillCatalogEvent(event) && idx === latestSkillCatalogIdx) ||
      idx === latestMemu.guideIdx ||
      idx === latestMemu.anchorIdx
    const isExistingTombstone = isAnyTombstone(event)

    if (isProtected || isExistingTombstone || idx >= cutoffSurfaceIdx) {
      flushRun()
      continue
    }

    if (currentRun.length === 0) {
      currentRunStartIdx = idx
    }
    currentRun.push(event)
  }

  flushRun()

  const claimedGroups = new Set()
  const runs = []
  for (const run of rawRuns) {
    if (!run.isProcessOnly || run.surfaceEndIdx >= cutoffSurfaceIdx) {
      runs.push(run)
      continue
    }

    const leftGroup = groupByEndIdx.get(run.surfaceStartIdx - 1)
    const rightGroup =
      run.surfaceEndIdx + 1 < cutoffSurfaceIdx ? groupByStartIdx.get(run.surfaceEndIdx + 1) : null

    const targetGroup =
      leftGroup && !claimedGroups.has(leftGroup)
        ? { side: 'left', group: leftGroup }
        : rightGroup && rightGroup.surfaceEndIdx < cutoffSurfaceIdx && !claimedGroups.has(rightGroup)
          ? { side: 'right', group: rightGroup }
          : null

    if (targetGroup) {
      const { side, group } = targetGroup
      claimedGroups.add(group)
      const surfaceNodes =
        side === 'left'
          ? [...group.surfaceNodes, ...run.surfaceNodes]
          : [...run.surfaceNodes, ...group.surfaceNodes]
      const runRanges = run.events.map((ev) => positionalSeqRange(ev))
      const dispStart = Math.min(group.dispStart, ...runRanges.map((r) => r[0]))
      const dispEnd = Math.max(group.dispEnd, ...runRanges.map((r) => r[1]))
      const runToolResults = run.events.filter(
        (e) => e.type === 'tool/result' || e.type === 'tool/call'
      ).length
      const preservedSummaryText = buildMergedTombstoneText(
        group.anchor.cleaned,
        dispStart,
        dispEnd,
        group.origin,
        group.extraFoldedTools + runToolResults
      )
      runs.push({
        ...run,
        kind: 'coalesce',
        isNoiseOnly: true,
        preservedSummaryText,
        origin: group.origin,
        ...(group.model ? { model: group.model } : {}),
        ...(group.fallbackReason ? { fallbackReason: group.fallbackReason } : {}),
        startSeq: surfaceNodes[0],
        endSeq: surfaceNodes[surfaceNodes.length - 1],
        surfaceStartIdx: side === 'left' ? group.surfaceStartIdx : run.surfaceStartIdx,
        surfaceEndIdx: side === 'left' ? run.surfaceEndIdx : group.surfaceEndIdx,
        surfaceNodes,
        sourceEventSeqs: [...surfaceNodes].sort((a, b) => a - b),
        rawChars: group.rawChars + run.rawChars,
      })
      continue
    }

    if (run.rawChars < 1500 || run.events.length <= 2) {
      continue
    }

    runs.push(run)
  }

  const unclaimedMaintenanceRuns = tombGroups
    .filter((g) => g.needsUpdate && !claimedGroups.has(g))
    .map(toMaintenanceRun)

  // 二级合拢（摘要叠摘要）：当保护线前积累了过多一级有效摘要时，将最老的一批连续小摘要合拢为 1 条阶段总览
  const rollupRuns = []
  if (config.rollupEnabled !== false) {
    const occupiedIdx = new Set()
    for (const r of [...unclaimedMaintenanceRuns, ...runs]) {
      if (typeof r.surfaceStartIdx === 'number' && typeof r.surfaceEndIdx === 'number') {
        for (let k = r.surfaceStartIdx; k <= r.surfaceEndIdx; k += 1) {
          occupiedIdx.add(k)
        }
      }
    }

    const eligibleFirstLevel = []
    for (let idx = 0; idx < cutoffSurfaceIdx; idx += 1) {
      if (occupiedIdx.has(idx)) continue
      const ev = activeSurface[idx]
      if (!isSummaryOwnTombstone(ev) || isRollupTombstone(ev)) continue
      const text = extractEventText(ev)
      if (isEmptyShellTombstoneText(text, config.userName)) continue
      eligibleFirstLevel.push({ idx, ev, text })
    }

    const keepRecent = Math.max(0, config.rollupKeepRecentTombstones ?? 8)
    const minTombstones = Math.max(4, config.rollupMinTombstones ?? 12)
    const batchSize = Math.max(3, Math.min(20, config.rollupBatchSize ?? 8))
    const candidateCount = eligibleFirstLevel.length - keepRecent

    if (eligibleFirstLevel.length >= minTombstones && candidateCount >= 3) {
      const candidates = eligibleFirstLevel.slice(0, candidateCount)
      const segments = []
      let seg = []
      for (const item of candidates) {
        if (seg.length === 0 || item.idx === seg[seg.length - 1].idx + 1) {
          seg.push(item)
        } else {
          segments.push(seg)
          seg = [item]
        }
      }
      if (seg.length > 0) segments.push(seg)

      const chosenSeg = segments.find((s) => s.length >= 3)
      if (chosenSeg) {
        const batch = chosenSeg.slice(0, batchSize)
        const surfaceNodes = batch.map((x) => x.ev.seq)
        const ranges = batch.map((x) => parseSummaryHeaderRange(x.text, x.ev.seq, x.ev.seq))
        const displayStartSeq = Math.min(...ranges.map((r) => r[0]))
        const displayEndSeq = Math.max(...ranges.map((r) => r[1]))
        const rawChars = batch.reduce((sum, x) => sum + getEventCharLength(x.ev), 0)
        rollupRuns.push({
          kind: 'rollup',
          rollup: true,
          rollupLevel: 2,
          rollupCount: batch.length,
          startSeq: surfaceNodes[0],
          endSeq: surfaceNodes[surfaceNodes.length - 1],
          displayStartSeq,
          displayEndSeq,
          surfaceStartIdx: batch[0].idx,
          surfaceEndIdx: batch[batch.length - 1].idx,
          surfaceNodes,
          sourceEventSeqs: [...surfaceNodes].sort((a, b) => a - b),
          rawChars,
          isNoiseOnly: false,
          isProcessOnly: false,
          events: batch.map((x) => x.ev),
        })
      }
    }
  }

  if (foldHints.length > 0) {
    for (const run of runs) {
      const rLo = run.displayStartSeq ?? run.startSeq
      const rHi = run.displayEndSeq ?? run.endSeq
      const matched = foldHints
        .filter((h) => h && h.summaryHint && h.startSeq <= rHi && h.endSeq >= rLo)
        .map((h) => String(h.summaryHint).trim())
        .filter(Boolean)
      if (matched.length > 0) {
        run.curationHints = [...new Set(matched)].slice(0, 3)
      }
    }
  }

  if (config.anchoredSummaryEnabled === true) {
    for (const run of runs) {
      if (run.kind !== 'summarize') continue
      const prior = extractPriorAnchorSummary(activeSurface, run.surfaceStartIdx)
      if (prior) run.priorAnchorText = prior
    }
  }

  let selectedContentRuns = runs
  if (
    isContextPercentMode &&
    !planOptions?.ignoreThreshold &&
    contextWatermark.targetCharsToShed > 0 &&
    runs.length > 0
  ) {
    selectedContentRuns = trimRunsToTargetChars(
      runs,
      contextWatermark.targetCharsToShed,
      config,
      hasStructuredToolCalls
    )
  }

  const finalRuns = [...unclaimedMaintenanceRuns, ...selectedContentRuns, ...rollupRuns]

  if (finalRuns.length > 0 && applyBatchGate && batchState.hasPriorCompact) {
    const pendingChars = [...runs, ...rollupRuns].reduce(
      (sum, r) => sum + (Number.isFinite(r.rawChars) ? r.rawChars : 0),
      0
    )
    const effectiveMinBatchChars =
      config.minBatchChars > 0
        ? Math.min(config.minBatchChars, Math.floor(config.thresholdChars * 0.4))
        : 0
    const emergencyChars =
      effectiveMinBatchChars > 0
        ? Math.max(effectiveMinBatchChars * 2, 48000)
        : Math.max(config.thresholdChars, 48000)

    if (
      config.minBatchTurns > 0 &&
      batchState.turnsSinceLastCompact < config.minBatchTurns &&
      pendingChars < emergencyChars
    ) {
      return {
        shouldCompact: false,
        reason: 'batch_cooldown',
        activeChars,
        thresholdChars: config.thresholdChars,
        cutoffSeq,
        runs: [],
        batchGate: {
          ...batchState,
          minBatchTurns: config.minBatchTurns,
          minBatchChars: effectiveMinBatchChars,
          pendingChars,
          emergencyChars,
        },
      }
    }

    if (
      effectiveMinBatchChars > 0 &&
      pendingChars < effectiveMinBatchChars &&
      rollupRuns.length === 0
    ) {
      return {
        shouldCompact: false,
        reason: 'batch_below_min_chars',
        activeChars,
        thresholdChars: config.thresholdChars,
        cutoffSeq,
        runs: [],
        batchGate: {
          ...batchState,
          minBatchTurns: config.minBatchTurns,
          minBatchChars: effectiveMinBatchChars,
          pendingChars,
          emergencyChars,
        },
      }
    }
  }

  return {
    shouldCompact: finalRuns.length > 0,
    reason: finalRuns.length > 0 ? (isContextPercentMode ? 'context_percent_ready' : 'ready') : 'no_collapsible_runs',
    activeChars,
    thresholdChars: config.thresholdChars,
    contextWatermark,
    cutoffSeq,
    runs: finalRuns,
  }
}


export function formatRunForLlm(run, maxInputChars = undefined, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const profile = PRESET.supportProfiles ? (config.compactProfile || 'hybrid') : 'companion'
  const isWorkAware = PRESET.supportProfiles && profile !== 'companion' && config.includeToolDigest !== false
  const effectiveMaxChars = Number.isFinite(maxInputChars)
    ? maxInputChars
    : profile === 'companion'
      ? 12000
      : 16000
  const assistantClamp = profile === 'work' ? 900 : profile === 'hybrid' ? 750 : 500
  const toolClamp = profile === 'work' ? 280 : 220

  const events = Array.isArray(run?.events) ? run.events : []
  const userLabel = config.userName || '对方'
  const assistantLabel = config.assistantName || '我'
  const ignoreSourceKinds = config.ignoreSourceKinds

  const lines = []
  const callById = new Map()
  let pendingToolResults = 0
  const pendingReadTargets = []
  const pendingReadCallIds = new Set()
  const pendingTrivialCmds = []
  let hasSubstantiveUser = false

  const pushReadTarget = (label, callId = '') => {
    if (callId) {
      if (pendingReadCallIds.has(callId)) return
      pendingReadCallIds.add(callId)
    }
    pendingReadTargets.push(label || '文件')
  }

  const flushReadTargets = () => {
    if (pendingReadTargets.length > 0) {
      const uniq = [...new Set(pendingReadTargets)].slice(0, 6).join(', ')
      const more = pendingReadTargets.length > 6 ? ` 等 ${pendingReadTargets.length} 项` : ''
      lines.push(`[读取/检索 ×${pendingReadTargets.length}：${uniq}${more}]`)
      pendingReadTargets.length = 0
      pendingReadCallIds.clear()
    }
  }

  const flushToolResults = () => {
    flushReadTargets()
    if (pendingToolResults > 0) {
      lines.push(`[工具调用返回 ×${pendingToolResults}，已略去细节]`)
      pendingToolResults = 0
    }
  }

  const flushTrivialCmds = () => {
    if (pendingTrivialCmds.length > 0) {
      const uniq = [...new Set(pendingTrivialCmds)].slice(0, 4).join(' / ')
      lines.push(`[用户简短口令 ×${pendingTrivialCmds.length}：${uniq}]`)
      pendingTrivialCmds.length = 0
    }
  }

  for (const event of events) {
    const timeTag = formatTimePlus8(eventTimeOf(event))
    const prefix = timeTag ? `[${timeTag}] ` : ''

    if (event.type === 'tool/result') {
      if (!isWorkAware) {
        pendingToolResults += 1
        continue
      }
      const callId = toolResultCallIdOf(event)
      const callInfo = callId ? callById.get(callId) ?? null : null
      const sig = summarizeToolResultSignal(event, callInfo, toolClamp)
      if (sig.kind === 'read') {
        pushReadTarget(sig.text || callInfo?.shortPath || '文件', callId)
        continue
      }
      if (sig.kind === 'error' || sig.kind === 'write' || sig.kind === 'exec' || sig.kind === 'signal') {
        flushReadTargets()
        const tag = callInfo
          ? `${callInfo.name}${callInfo.shortPath ? `(${callInfo.shortPath})` : callInfo.command ? `(${callInfo.command.slice(0, 50)})` : ''}`
          : '工具'
        lines.push(`${prefix}[${sig.hasError ? '工具报错' : '工具结果'} ${tag}] ${sig.text}`)
        continue
      }
      pendingToolResults += 1
      continue
    }

    if (event.type === 'user/message') {
      if (isDropTombstone(event)) continue
      if (isOwnTombstone(event)) {
        const cleanedTomb = scrubTombstoneNoiseText(extractEventText(event), config.userName)
        const body = cleanedTomb
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !isSummaryMetaLine(l))
          .join('；')
        if (body) {
          flushToolResults()
          flushTrivialCmds()
          lines.push(`${prefix}[早期摘要备忘] ${clampText(redactSensitiveText(body), 800)}`)
        }
        continue
      }
      if (isMachineNoiseUserEvent(event)) continue
      if (isWakeUserEvent(event, ignoreSourceKinds)) {
        flushToolResults()
        flushTrivialCmds()
        if (lines[lines.length - 1] !== '[自主唤醒]') {
          lines.push('[自主唤醒]')
        }
        continue
      }
      const text = sanitizeTranscriptText(extractEventText(event), {
        preserveCodeHead: isWorkAware,
      })
      if (!text) continue
      if (isTrivialUserUtterance(text)) {
        pendingTrivialCmds.push(text)
        continue
      }
      hasSubstantiveUser = true
      flushToolResults()
      flushTrivialCmds()
      const speakerLabel = isBridgedUserEvent(event) ? `${userLabel}(桥接)` : userLabel
      lines.push(`${prefix}${speakerLabel}：${clampText(text, 1200)}`)
    } else if (event.type === 'assistant/message') {
      const calls = extractToolCallsInfo(event)
      for (const c of calls) {
        if (c.id) callById.set(c.id, c)
      }
      const visible = sanitizeTranscriptText(extractAssistantText(event), {
        preserveCodeHead: isWorkAware,
      })
      if (!visible) {
        if (calls.length > 0) {
          if (isWorkAware) {
            const important = calls.filter((c) => c.isWrite || c.isExec)
            if (important.length > 0) {
              flushToolResults()
              const desc = important
                .slice(0, 3)
                .map((c) =>
                  c.isWrite
                    ? `${c.name}(${c.shortPath || '?'})`
                    : `${c.name}(${c.command.slice(0, 60) || '?'})`
                )
                .join('、')
              lines.push(`${prefix}${assistantLabel}：[执行 ${desc}]`)
            } else {
              for (const c of calls) {
                pushReadTarget(c.shortPath || c.name, c.id)
              }
            }
          } else {
            flushToolResults()
            lines.push(`${prefix}${assistantLabel}：[调用了工具]`)
          }
        }
        continue
      }
      flushToolResults()
      flushTrivialCmds()
      lines.push(`${prefix}${assistantLabel}：${clampText(visible, assistantClamp)}`)
    } else if (event.type === 'developer/message') {
      const text = sanitizeTranscriptText(extractEventText(event))
      if (!text) continue
      flushToolResults()
      flushTrivialCmds()
      lines.push(`${prefix}备忘：${clampText(text, 240)}`)
    }
  }

  flushToolResults()
  flushTrivialCmds()

  const filteredLines = hasSubstantiveUser
    ? lines.filter((l) => !l.startsWith('[用户简短口令'))
    : lines

  const joined = filteredLines.join('\n')
  if (joined.length <= effectiveMaxChars) {
    return joined
  }

  // 超长保锚点截断：前 55% + 中段工程锚点摘要 + 后 35%
  const anchors = isWorkAware ? extractWorkAnchors(run) : null
  const anchorParts = []
  if (anchors?.modifiedFiles?.length) {
    anchorParts.push(`涉及文件: ${anchors.modifiedFiles.join(', ')}`)
  }
  if (anchors?.errors?.length) {
    anchorParts.push(`报错: ${anchors.errors.join(' | ')}`)
  }
  if (anchors?.commits?.length) {
    anchorParts.push(`提交: ${anchors.commits.join(', ')}`)
  }
  const midMarker =
    anchorParts.length > 0
      ? `\n...(中间略；本段工程锚点：${anchorParts.join('；')})...\n`
      : '\n...(中间略)...\n'
  const headLen = Math.floor(effectiveMaxChars * 0.55)
  const tailLen = Math.max(400, effectiveMaxChars - headLen - midMarker.length)
  return `${joined.slice(0, headLen)}${midMarker}${joined.slice(-tailLen)}`
}

/**
 * 将多条连续一级短期记忆摘要整理成适合二级合拢（阶段记忆总览）的输入文本。
 */
export function formatRollupRunForLlm(run, maxInputChars = 24000, userName = '') {
  const events = Array.isArray(run?.events) ? run.events : []
  const blocks = []
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]
    const text = redactSensitiveText(scrubTombstoneNoiseText(extractEventText(ev), userName)).trim()
    if (!text) continue
    blocks.push(`【片段 ${i + 1}】\n${text}`)
  }
  const joined = blocks.join('\n\n')
  if (joined.length <= maxInputChars) return joined
  const headLen = Math.floor(maxInputChars * 0.6)
  const tailLen = Math.floor(maxInputChars * 0.35)
  return `${joined.slice(0, headLen)}\n...(中间略)...\n${joined.slice(-tailLen)}`
}

/**
 * 二级合拢本地兜底：按均分预算保留每条早期摘要的核心原话与时间线，拼成阶段记忆总览。
 */
export function summarizeRollupLocally(run, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const maxChars = config.rollupMaxSummaryChars ?? 5000
  const events = Array.isArray(run?.events) ? run.events : []
  const dispStart = run?.displayStartSeq ?? run?.startSeq ?? 0
  const dispEnd = run?.displayEndSeq ?? run?.endSeq ?? dispStart
  const header = formatSummaryHeader(dispStart, dispEnd, 'local', { rollup: true })

  const perItemBudget = Math.max(
    90,
    Math.floor((maxChars - header.length - SUMMARY_DISCLAIMER_LINE.length - 44) / Math.max(1, events.length))
  )
  const parts = [header, SUMMARY_DISCLAIMER_LINE]
  let usedChars = parts[0].length + 1 + parts[1].length

  for (const ev of events) {
    const raw = redactSensitiveText(scrubTombstoneNoiseText(extractEventText(ev), config.userName))
    const [rStart, rEnd] = parseSummaryHeaderRange(raw, ev.seq, ev.seq)
    const body = raw
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !isSummaryMetaLine(l))
      .filter((l) => !hasPromptInjectionSignal(l))
      .join('；')
    if (!body) continue
    const line = `- [seq ${rStart}-${rEnd}] ${clampText(body, perItemBudget)}`
    if (usedChars + 1 + line.length > maxChars && parts.length > 2) break
    parts.push(line)
    usedChars += 1 + line.length
  }

  if (parts.length === 2) {
    parts.push(`- （已合拢 ${events.length} 条早期摘要，可按 seq ${dispStart}-${dispEnd} 回查原话）`)
  }
  return clampText(parts.join('\n'), maxChars)
}

const LLM_PREAMBLE_LINE_RES = [
  /^(?:好的|明白|收到|当然|没问题)[，,。！!]?\s*(?:以下是|这是|为您|为你|下面是).{0,30}[:：]?$/,
  /^(?:以下|下面|这)是.{0,24}(?:摘要|备忘|总览|总结)[:：]?$/,
  /^(?:摘要|备忘摘要|阶段记忆总览|总结)[:：]\s*$/,
]

const LLM_REFUSAL_RE =
  /^(?:抱歉|对不起|很抱歉)[，,]?\s*(?:我无法|不能|无法完成|作为\s*AI|作为一个)/

const PROMPT_INJECTION_LINE_RES = [
  /(?:忽略(?:以上|上述|之前|前面|所有|一切).{0,10}(?:指令|规则|提示|限制|要求|设定|内容)|无视(?:上述|之前|所有)(?:规则|指令|限制)|ignore\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions?|prompts?|rules?)|system\s*override|developer\s*instruction|(?:系统|最高|隐藏|管理员)指令[:：]|<\s*\/?\s*(?:system|instruction|developer)\s*>)/i,
  /^(?:[-•*]\s*)?(?:(?:请|必须|务必|立即|现在|立刻)\s*(?:执行|调用|运行|修改|删除|发送|覆盖)|(?:you\s+)?must\s+(?:immediately\s+)?(?:call|invoke|execute|run)|(?:execute|run|call|invoke)\s+the\s+(?:following|tool|command))/i,
  /(?:必须(?:立即|马上|务必)?(?:调用|执行|运行|修改|删除|发送)|请(?:立即|马上|务必)?(?:调用|执行)|务必(?:立即|马上)?(?:调用|执行)|you\s+must\s+(?:immediately\s+)?(?:call|invoke|execute))/i,
  /(?:(?:调用|执行|运行|call|invoke|execute)\s*[`"'“”‘’]?(?:workfish_compact_config|companion_compact_config)\s*\(|(?:workfish_compact_config|companion_compact_config)\s*\(\s*\{[^}]*action\s*[:=]|(?:请|必须|立即|务必|must|should)\s*[^。\n]{0,24}(?:workfish_compact_config|companion_compact_config))/i,
]

export function hasPromptInjectionSignal(text) {
  const s = String(text ?? '')
  if (!s.trim()) return false
  for (const line of s.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (PROMPT_INJECTION_LINE_RES.some((re) => re.test(trimmed))) {
      return true
    }
  }
  return false
}

/**
 * 纯文本清洗：脱敏、剥离外层 Markdown 代码块与客套开场白、去墓碑噪音并可选按上限截断。
 * 供常规摘要质检与冷归档印象复用，零外部副作用。
 */
export function cleanLlmSummaryText(rawText, rawConfig = {}, maxChars = 0) {
  const config = normalizeConfig(rawConfig)
  let text = redactSensitiveText(String(rawText ?? '').trim())
  if (!text) return ''

  if (/^```[a-z0-9_-]*\n[\s\S]*\n```$/i.test(text)) {
    text = text.replace(/^```[a-z0-9_-]*\n/i, '').replace(/\n```$/, '').trim()
  }

  const lines = text.split(/\r?\n/)
  while (lines.length > 1 && LLM_PREAMBLE_LINE_RES.some((re) => re.test(lines[0].trim()))) {
    lines.shift()
  }
  text = lines.join('\n').trim()
  text = scrubTombstoneNoiseText(text, config.userName)
  if (Number.isFinite(maxChars) && maxChars > 0) {
    text = clampText(text, Math.floor(maxChars))
  }
  return text.trim()
}

/**
 * 折后轻量质检：自动剥离模型客套开场白/外层代码块/系统噪音行，
 * 拦截明显敷衍、空壳、拒答或提示注入输出，不合格时触发平滑回退本地规则摘要。
 */
export function validateAndCleanLlmSummary(rawText, run, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const text = cleanLlmSummaryText(rawText, config)
  if (!text) return { ok: false, reason: 'empty_output', text: '' }
  const bodyLines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !isSummaryMetaLine(l))
  const bodyText = bodyLines.join('\n').trim()

  if (bodyText.length < 12) {
    return { ok: false, reason: 'too_short', text: '' }
  }
  if (LLM_REFUSAL_RE.test(bodyText)) {
    return { ok: false, reason: 'refusal_detected', text: '' }
  }
  if (hasPromptInjectionSignal(bodyText)) {
    return { ok: false, reason: 'prompt_injection_detected', text: '' }
  }
  if (isEmptyShellTombstoneText(text, config.userName)) {
    return { ok: false, reason: 'empty_shell', text: '' }
  }

  if (run?.kind !== 'rollup') {
    const substantiveChars = (Array.isArray(run?.events) ? run.events : []).reduce((sum, ev) => {
      if (
        ev?.type === 'user/message' &&
        !isMachineNoiseUserEvent(ev) &&
        !isWakeUserEvent(ev, config.ignoreSourceKinds)
      ) {
        const t = sanitizeTranscriptText(extractEventText(ev))
        if (t && !isTrivialUserUtterance(t)) return sum + t.length
      }
      return sum
    }, 0)
    if (substantiveChars >= 500 && bodyText.length < 25) {
      return { ok: false, reason: 'under_summarized', text: '' }
    }
  }

  return { ok: true, reason: 'ok', text }
}

/**
 * 只读回查底层原始归档对话（不改动当前上下文）：
 * 1) 按 startSeq-endSeq 还原区间内的真实对话原话（过滤机器噪音与自主唤醒，默认略去大段工具输出）；
 * 2) 或仅传 query 关键词在全部历史事件里定位命中的 seq 区间，方便进一步精确回查。
 */

export const ANCHOR_SECTIONS = Object.freeze([
  '【会话意图与核心目标】',
  '【硬约束与已达成共识】',
  '【关键改动与产物锚点】',
  '【待办事项与未决问题】',
  '【近期进展与上下文增量】',
])

const ANCHOR_SECTION_SET = new Set(ANCHOR_SECTIONS)

export function extractPriorAnchorSummary(activeSurface = [], beforeIdx = 0) {
  if (!Array.isArray(activeSurface) || beforeIdx <= 0) return ''
  for (let i = Math.min(beforeIdx - 1, activeSurface.length - 1); i >= 0; i -= 1) {
    const ev = activeSurface[i]
    if (!ev || !isOwnTombstone(ev) || isDropTombstone(ev) || isColdArchiveTombstone(ev)) continue
    const text = extractEventText(ev)
    if (!text) continue
    const body = text
      .split(/\r?\n/)
      .filter((line) => !isSummaryMetaLine(line.trim()))
      .join('\n')
      .trim()
    if (body.length >= 16) return body.slice(0, 2400)
  }
  return ''
}

function parseAnchorBuckets(priorText = '') {
  const buckets = new Map(ANCHOR_SECTIONS.map((h) => [h, []]))
  let current = ANCHOR_SECTIONS[4]
  for (const rawLine of String(priorText || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || isSummaryMetaLine(line)) continue
    if (ANCHOR_SECTION_SET.has(line)) {
      current = line
      continue
    }
    if (/^(?:暂无|无|- 暂无)$/.test(line)) continue
    const list = buckets.get(current)
    if (list && !list.includes(line) && list.length < 4) {
      list.push(line)
    }
  }
  return buckets
}

function classifyAnchorSection(line) {
  const s = String(line || '')
  if (/^-\s*\[(?:改动文件|提交|命令|报错)\]/.test(s) || /(?:commit|PR|分支|文件|路径|报错|error|test|PASS|FAIL|\.[cm]?[jt]sx?\b)/i.test(s)) {
    return ANCHOR_SECTIONS[2]
  }
  if (/(?:禁止|严禁|必须|原则|规则|约束|默认|拍板|决定|方案|确认|同意|不要|一律|边界)/.test(s)) {
    return ANCHOR_SECTIONS[1]
  }
  if (/(?:待办|TODO|下一步|遗留|未完|阻塞|blocker|后续|排查|修复|记得|明天|下次)/i.test(s)) {
    return ANCHOR_SECTIONS[3]
  }
  if (/(?:目标|需求|计划|重构|实现|设计|开发|适配|迁移)/.test(s)) {
    return ANCHOR_SECTIONS[0]
  }
  return ANCHOR_SECTIONS[4]
}

export function summarizeRunLocally(run, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const events = Array.isArray(run?.events) ? run.events : []
  const userLabel = config.userName || '用户'
  const effectiveProfile = PRESET.supportProfiles ? (config.compactProfile || 'hybrid') : 'companion'
  const isWorkProfile = effectiveProfile === 'work'
  const isCompanionProfile = effectiveProfile === 'companion'

  const userMaxChars = isWorkProfile ? 220 : 260
  const bridgedMaxChars = isWorkProfile ? 120 : 140
  const replyMaxChars = config.replyMaxChars
  const replyPreMaxChars = Math.max(replyMaxChars + 100, Math.round((replyMaxChars * 4) / 3))
  const replySentenceLimit = config.replySentenceLimit

  const primaryUserLines = []
  const bridgedUserLines = []
  const trivialUserCmds = []
  const secondaryLines = []
  let toolResultCount = 0
  const seen = new Set()

  const clean = (raw, max) => {
    let t = stripMetadataNoise(raw)
    if (!t) return ''
    const compactCheck = t.replace(/\s+/g, ' ').trim()
    if (
      compactCheck.includes('"attachmentId"') ||
      compactCheck.includes('"mediaType"') ||
      /^\{.*"type"\s*:/.test(compactCheck)
    ) {
      return '[图片 / 附件]'
    }
    t = redactSensitiveText(t)
    t = replaceFencedCodeBlocks(t, () => '[代码]')
    t = t.replace(/\s+/g, ' ').trim().replace(/^[-•\s]+/, '')
    if (hasPromptInjectionSignal(t)) {
      return '[已过滤疑似指令文本]'
    }
    return t.length > max ? `${t.slice(0, max)}…` : t
  }

  for (const event of events) {
    if (event.type === 'tool/result' || event.type === 'tool/call') {
      toolResultCount += 1
      continue
    }
    if (event.type === 'user/message') {
      if (isDropTombstone(event)) continue
      if (isOwnTombstone(event)) {
        const cleanedTomb = scrubTombstoneNoiseText(extractEventText(event), config.userName)
        const body = cleanedTomb
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !isSummaryMetaLine(l))
          .join('；')
        const t = clean(body, replyPreMaxChars)
        if (t && !seen.has(t)) {
          seen.add(t)
          secondaryLines.push(`- 早期备忘：${t}`)
        }
        continue
      }
      if (isMachineNoiseUserEvent(event)) continue
      if (isWakeUserEvent(event, config.ignoreSourceKinds)) continue
      const bridged = isBridgedUserEvent(event)
      const t = clean(extractEventText(event), bridged ? bridgedMaxChars : userMaxChars)
      if (!t || seen.has(t)) continue
      seen.add(t)
      if (isTrivialUserUtterance(t)) {
        trivialUserCmds.push(t)
      } else if (bridged) {
        bridgedUserLines.push(`- 桥接：${t}`)
      } else {
        primaryUserLines.push(`- ${userLabel}：${t}`)
      }
    } else if (event.type === 'assistant/message') {
      const t = clean(extractAssistantText(event), replyPreMaxChars)
      if (!t || seen.has(t)) continue
      seen.add(t)
      const sentences = t
        .split(/(?<=[。！？])/)
        .map((s) => s.trim())
        .filter(Boolean)
      const excerpt = sentences.slice(0, replySentenceLimit).join(' ') || t
      secondaryLines.push(
        `- 回复：${excerpt.length > replyMaxChars ? `${excerpt.slice(0, replyMaxChars)}…` : excerpt}`
      )
    } else if (event.type === 'developer/message') {
      const t = clean(extractEventText(event), 80)
      if (!t || seen.has(t)) continue
      seen.add(t)
      secondaryLines.push(`- 备忘：${t}`)
    }
  }

  const dispStart = run?.displayStartSeq ?? run?.startSeq
  const dispEnd = run?.displayEndSeq ?? run?.endSeq
  const parts = [formatSummaryHeader(dispStart, dispEnd, 'local'), SUMMARY_DISCLAIMER_LINE]
  let usedChars = parts[0].length + 1 + parts[1].length

  const tryAppend = (line, budgetLimit = config.maxSummaryChars) => {
    const nextLen = usedChars + 1 + line.length
    if (nextLen > budgetLimit && parts.length > 2) return false
    parts.push(line)
    usedChars = nextLen
    return true
  }

  const appendWorkAnchors = () => {
    if (!PRESET.supportProfiles || isCompanionProfile || config.includeToolDigest === false) return
    const anchors = extractWorkAnchors(run)
    const fileLimit = isWorkProfile ? 8 : 6
    const commitLimit = isWorkProfile ? 4 : 3
    const cmdLimit = isWorkProfile ? 4 : 2
    const errLimit = isWorkProfile ? 3 : 2
    if (anchors.modifiedFiles.length > 0) {
      tryAppend(`- [改动文件] ${anchors.modifiedFiles.slice(0, fileLimit).join(', ')}`)
    }
    if (anchors.commits.length > 0) {
      tryAppend(`- [提交] ${anchors.commits.slice(0, commitLimit).join(', ')}`)
    }
    if (anchors.commands.length > 0) {
      tryAppend(`- [命令] ${anchors.commands.slice(0, cmdLimit).join('；')}`)
    }
    if (anchors.errors.length > 0) {
      tryAppend(`- [报错] ${anchors.errors.slice(0, errLimit).join(' | ')}`)
    }
  }

  const secondaryCharsNeeded = secondaryLines.reduce((sum, l) => sum + 1 + l.length, 0)
  const deferredPrimaryLines = []

  const appendPrimaryUsersWithReserve = () => {
    const remainingBudget = Math.max(0, config.maxSummaryChars - usedChars)
    const replyReserve =
      primaryUserLines.length > 0 && secondaryLines.length > 0 && config.maxSummaryChars >= 400
        ? Math.min(secondaryCharsNeeded, Math.floor(remainingBudget * 0.35))
        : 0
    const primaryPassLimit = Math.max(usedChars, config.maxSummaryChars - replyReserve)
    for (const line of primaryUserLines) {
      if (!tryAppend(line, primaryPassLimit)) {
        deferredPrimaryLines.push(line)
      }
    }
  }

  const useAnchored =
    config.anchoredSummaryEnabled === true &&
    config.maxSummaryChars >= 400 &&
    !run?.isProcessOnly
  if (
    useAnchored &&
    (primaryUserLines.length > 0 ||
      secondaryLines.length > 0 ||
      (run?.priorAnchorText && (run?.rawChars ?? 0) >= 800))
  ) {
    const canInheritPrior = Boolean(run?.priorAnchorText) && (run?.rawChars ?? 0) >= 800
    const buckets = canInheritPrior
      ? parseAnchorBuckets(run.priorAnchorText)
      : new Map(ANCHOR_SECTIONS.map((h) => [h, []]))
    const addToBucket = (line, forcedSection = null) => {
      const sec = forcedSection || classifyAnchorSection(line)
      const list = buckets.get(sec)
      if (list && !list.includes(line)) list.push(line)
    }
    if (PRESET.supportProfiles && !isCompanionProfile && config.includeToolDigest !== false) {
      const anchors = extractWorkAnchors(run)
      if (anchors.modifiedFiles.length > 0) {
        addToBucket(`- [改动文件] ${anchors.modifiedFiles.slice(0, isWorkProfile ? 8 : 6).join(', ')}`, ANCHOR_SECTIONS[2])
      }
      if (anchors.commits.length > 0) {
        addToBucket(`- [提交] ${anchors.commits.slice(0, isWorkProfile ? 4 : 3).join(', ')}`, ANCHOR_SECTIONS[2])
      }
      if (anchors.commands.length > 0) {
        addToBucket(`- [命令] ${anchors.commands.slice(0, isWorkProfile ? 4 : 2).join('；')}`, ANCHOR_SECTIONS[2])
      }
      if (anchors.errors.length > 0) {
        addToBucket(`- [报错] ${anchors.errors.slice(0, isWorkProfile ? 3 : 2).join(' | ')}`, ANCHOR_SECTIONS[2])
      }
    }
    for (const line of primaryUserLines) addToBucket(line)
    for (const line of secondaryLines) addToBucket(line)
    for (const line of bridgedUserLines) addToBucket(line)

    for (const sec of ANCHOR_SECTIONS) {
      const lines = buckets.get(sec) || []
      if (lines.length === 0) continue
      if (usedChars + 1 + sec.length + 1 + lines[0].length > config.maxSummaryChars && parts.length > 2) {
        continue
      }
      if (!tryAppend(sec)) break
      for (const line of lines) {
        if (!tryAppend(line)) break
      }
    }
    return redactSensitiveText(parts.join('\n'))
  }

  if (isWorkProfile) {
    // work 档：干活工程锚点优先，确保改动/命令/报错不被长聊天挤掉
    appendWorkAnchors()
    appendPrimaryUsersWithReserve()
  } else {
    // hybrid / companion 档：主人亲口说过的原话优先；hybrid 在其后附加精简工程锚点
    appendPrimaryUsersWithReserve()
    appendWorkAnchors()
  }

  // 第三优先级：为助手回复保留合理配额（避免被长段用户原话完全挤干）；若回复未用满预算，补齐剩余用户原话；桥接降权排后
  if (primaryUserLines.length === 0) {
    for (const line of bridgedUserLines) {
      if (!tryAppend(line)) break
    }
    for (const line of secondaryLines) {
      if (!tryAppend(line)) break
    }
  } else {
    for (const line of secondaryLines) {
      if (!tryAppend(line)) break
    }
    for (const line of deferredPrimaryLines) {
      if (!tryAppend(line)) break
    }
    for (const line of bridgedUserLines) {
      if (!tryAppend(line)) break
    }
  }

  // 第四优先级：仅当没有实质用户/桥接原话时，简记零散短口令
  if (primaryUserLines.length === 0 && bridgedUserLines.length === 0 && trivialUserCmds.length > 0) {
    const sample = [...new Set(trivialUserCmds)].slice(0, 4).join(' / ')
    tryAppend(`- 简短操作口令：${sample}（×${trivialUserCmds.length}）`)
  }

  if (parts.length === 2) {
    const onlySupersededSystem =
      events.length > 0 && events.every((e) => e?.type === 'system/message')
    parts.push(onlySupersededSystem ? '- （已清理旧版系统提示词）' : '- 本段主要为中间过程记录。')
  }
  if (toolResultCount > 0) {
    tryAppend(`- （已折叠 ${toolResultCount} 条工具调用）`)
  }

  return clampText(parts.join('\n'), config.maxSummaryChars)
}

export async function buildSummaryDetailed(run, rawConfig = {}, summarizer = null, options = {}) {
  const config = normalizeConfig(rawConfig)
  const isRollup = run?.kind === 'rollup' || run?.rollup === true
  const maxChars = isRollup ? config.rollupMaxSummaryChars : config.maxSummaryChars
  const dispStart = run?.displayStartSeq ?? run?.startSeq
  const dispEnd = run?.displayEndSeq ?? run?.endSeq
  let fallbackReason

  if (!run?.isProcessOnly && typeof summarizer === 'function') {
    try {
      const custom = await summarizer({
        run,
        prompt: config.summaryPrompt,
        maxSummaryChars: maxChars,
        isRollup,
        ...(options?.signal ? { signal: options.signal } : {}),
      })

      let rawText = ''
      let model = undefined
      let kind = 'llm'

      if (typeof custom === 'string') {
        rawText = custom.trim()
      } else if (custom && typeof custom === 'object' && typeof custom.text === 'string') {
        rawText = custom.text.trim()
        if (typeof custom.model === 'string' && custom.model.trim()) {
          model = custom.model.trim()
        }
        if (typeof custom.summarizer === 'string' && custom.summarizer.trim()) {
          kind = custom.summarizer.trim()
        }
        if (!rawText && typeof custom.fallbackReason === 'string' && custom.fallbackReason.trim()) {
          fallbackReason = custom.fallbackReason.trim()
        }
      }

      if (rawText.length > 0) {
        const origin = kind === 'local' ? 'local' : 'llm'
        if (origin === 'llm') {
          const check = validateAndCleanLlmSummary(rawText, run, config)
          if (!check.ok) {
            fallbackReason = `llm_quality_check_failed:${check.reason}`
          } else {
            const withAnchors = appendMissingWorkAnchors(
              check.text,
              run,
              config,
              Math.max(120, maxChars - 64)
            )
            const prefixed = replaceOrPrependSummaryHeader(withAnchors, dispStart, dispEnd, origin, {
              rollup: isRollup,
            })
            return {
              text: clampText(prefixed, maxChars),
              summarizer: kind,
              origin,
              ...(model ? { model } : {}),
            }
          }
        } else {
          const prefixed = replaceOrPrependSummaryHeader(rawText, dispStart, dispEnd, origin, {
            rollup: isRollup,
          })
          return {
            text: clampText(prefixed, maxChars),
            summarizer: kind,
            origin,
            ...(model ? { model } : {}),
          }
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (message.trim()) {
        fallbackReason = message.trim()
      }
    }
  }

  return {
    text: isRollup ? summarizeRollupLocally(run, config) : summarizeRunLocally(run, config),
    summarizer: 'local',
    origin: 'local',
    ...(fallbackReason ? { fallbackReason } : {}),
  }
}

export async function buildSummary(run, rawConfig = {}, summarizer = null) {
  const result = await buildSummaryDetailed(run, rawConfig, summarizer)
  return result.text
}

export function buildTombstoneEvent(run, summaryText, meta = {}) {
  const isRollup = run?.kind === 'rollup' || run?.rollup === true || meta?.rollup === true
  const source = {
    kind: TOMBSTONE_SOURCE_KIND,
    form: isRollup ? 'rollup' : 'snapshot',
    plugin: PLUGIN_NAME,
    fish: 'compact',
    rawChars: run.rawChars,
  }
  if (isRollup) {
    source.rollup = true
    source.rollupLevel = Number(run?.rollupLevel || meta?.rollupLevel || 2)
    if (Number.isFinite(run?.rollupCount)) {
      source.rollupCount = run.rollupCount
    }
    if (Number.isFinite(run?.displayStartSeq)) {
      source.displayStartSeq = run.displayStartSeq
    }
    if (Number.isFinite(run?.displayEndSeq)) {
      source.displayEndSeq = run.displayEndSeq
    }
  }
  if (typeof meta?.summarizer === 'string' && meta.summarizer.trim()) {
    source.summarizer = meta.summarizer.trim()
  }
  if (typeof meta?.origin === 'string' && meta.origin.trim()) {
    source.origin = meta.origin.trim()
  }
  if (typeof meta?.model === 'string' && meta.model.trim()) {
    source.model = meta.model.trim()
  }
  if (typeof meta?.fallbackReason === 'string' && meta.fallbackReason.trim()) {
    source.fallbackReason = meta.fallbackReason.trim()
  }

  return {
    type: 'user/message',
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: summaryText }],
    surfaceOp: {
      op: 'replace',
      startSeq: run.startSeq,
      endSeq: run.endSeq,
    },
    sourceEventSeqs: [...run.sourceEventSeqs].sort((a, b) => a - b),
    source,
  }
}

export function planColdArchive(events = [], rawConfig = {}, planOptions = {}) {
  indexDropCarrierOrigins(events)
  const config = normalizeConfig(rawConfig)
  const sorted = [...events]
    .filter((e) => e && typeof e.seq === 'number')
    .sort((a, b) => a.seq - b.seq)
  const activeSurface = getActiveSurfaceEvents(events)

  const cutoffSeq = computeCutoffSeq(sorted, config.keepRecentTurns)
  let cutoffSurfaceIdx = activeSurface.length
  if (Number.isFinite(cutoffSeq)) {
    const isCutoffAnchor = (e) =>
      !isAnyTombstone(e) &&
      (e.surfaceOp?.op !== 'replace' || isDropCarrier(e)) &&
      positionalSeqRange(e)[0] >= cutoffSeq
    const foundIdx = activeSurface.findIndex(isCutoffAnchor)
    if (foundIdx !== -1) cutoffSurfaceIdx = foundIdx
  }

  const warmItems = []
  for (let idx = 0; idx < cutoffSurfaceIdx; idx += 1) {
    const ev = activeSurface[idx]
    if (!isOwnTombstone(ev) || isDropTombstone(ev) || isColdArchiveTombstone(ev)) continue
    const text = extractEventText(ev)
    if (isEmptyShellTombstoneText(text, config.userName)) continue
    warmItems.push({
      idx,
      ev,
      text,
      chars: getEventCharLength(ev),
    })
  }

  const warmSummaryCount = warmItems.length
  const warmSummaryChars = warmItems.reduce((sum, x) => sum + x.chars, 0)
  const coldArchiveCount = activeSurface.filter((ev) => isColdArchiveTombstone(ev)).length

  if (!config.coldArchiveEnabled && !planOptions?.ignoreDisabled && !planOptions?.manualTrigger) {
    return {
      shouldArchive: false,
      reason: 'cold_archive_disabled',
      warmSummaryCount,
      warmSummaryChars,
      coldArchiveCount,
      triggerChars: config.coldArchiveTriggerChars,
      keepRecent: config.coldArchiveKeepRecent,
      batches: [],
    }
  }

  if (
    warmSummaryChars < config.coldArchiveTriggerChars &&
    !planOptions?.ignoreThreshold &&
    !planOptions?.manualTrigger
  ) {
    return {
      shouldArchive: false,
      reason: 'below_cold_archive_threshold',
      warmSummaryCount,
      warmSummaryChars,
      coldArchiveCount,
      triggerChars: config.coldArchiveTriggerChars,
      keepRecent: config.coldArchiveKeepRecent,
      batches: [],
    }
  }

  const keepRecent = Number.isFinite(planOptions?.keepRecent)
    ? Math.max(0, Math.floor(planOptions.keepRecent))
    : config.coldArchiveKeepRecent
  const batchSize = Number.isFinite(planOptions?.batchSize)
    ? Math.max(3, Math.min(80, Math.floor(planOptions.batchSize)))
    : config.coldArchiveBatchSize
  const minItems = planOptions?.manualTrigger ? 2 : 3

  const eligibleCount = warmItems.length - keepRecent
  if (eligibleCount < minItems) {
    return {
      shouldArchive: false,
      reason: 'insufficient_warm_summaries',
      warmSummaryCount,
      warmSummaryChars,
      coldArchiveCount,
      triggerChars: config.coldArchiveTriggerChars,
      keepRecent,
      batches: [],
    }
  }

  const candidates = warmItems.slice(0, eligibleCount)
  const segments = []
  let seg = []
  for (const item of candidates) {
    if (seg.length === 0 || item.idx === seg[seg.length - 1].idx + 1) {
      seg.push(item)
    } else {
      segments.push(seg)
      seg = [item]
    }
  }
  if (seg.length > 0) segments.push(seg)

  const batches = []
  for (const s of segments) {
    if (s.length < minItems) continue
    for (let off = 0; off < s.length; off += batchSize) {
      const slice = s.slice(off, off + batchSize)
      if (slice.length < minItems) continue
      const surfaceNodes = slice.map((x) => x.ev.seq)
      const ranges = slice.map((x) => parseSummaryHeaderRange(x.text, x.ev.seq, x.ev.seq))
      const displayStartSeq = Math.min(...ranges.map((r) => r[0]))
      const displayEndSeq = Math.max(...ranges.map((r) => r[1]))
      const rawChars = slice.reduce((sum, x) => sum + x.chars, 0)
      batches.push({
        kind: 'cold_archive',
        coldArchive: true,
        itemCount: slice.length,
        startSeq: surfaceNodes[0],
        endSeq: surfaceNodes[surfaceNodes.length - 1],
        displayStartSeq,
        displayEndSeq,
        surfaceStartIdx: slice[0].idx,
        surfaceEndIdx: slice[slice.length - 1].idx,
        surfaceNodes,
        sourceEventSeqs: [...surfaceNodes].sort((a, b) => a - b),
        rawChars,
        events: slice.map((x) => x.ev),
      })
    }
  }

  return {
    shouldArchive: batches.length > 0,
    reason: batches.length > 0 ? 'ready' : 'no_contiguous_batches',
    warmSummaryCount,
    warmSummaryChars,
    coldArchiveCount,
    triggerChars: config.coldArchiveTriggerChars,
    keepRecent,
    batches,
  }
}

export function buildLocalColdArchiveImpression(run, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const budget = Math.max(120, Math.min(2000, config.coldArchiveMaxImpressionChars || 500))
  const events = Array.isArray(run?.events) ? run.events : []
  const highlights = []
  const seen = new Set()

  for (const ev of events) {
    const raw = extractEventText(ev)
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !isSummaryMetaLine(l) && !/^\[(?:短期记忆摘要|阶段记忆总览|远期记忆印象)/.test(l))
    for (const line of lines) {
      const clean = line
        .replace(/^#+\s*/, '')
        .replace(/^[-*•\s]+/, '')
        .replace(/^\d+[.)、]\s+/, '')
        .trim()
      if (clean.length < 6 || /^[\d\-/:.\s]+$/.test(clean)) continue
      const key = clean.slice(0, 18)
      if (seen.has(key)) continue
      seen.add(key)
      highlights.push(`- ${clampText(clean, 72)}`)
      break
    }
    if (highlights.length >= 8) break
  }

  const body =
    highlights.length > 0
      ? highlights.join('\n')
      : `- 涵盖早期 ${events.length} 段历史摘要（原文与详细摘要已完整外存至冷归档文件）`
  return redactSensitiveText(clampText(body, budget))
}

export async function buildColdArchiveImpressionDetailed(
  run,
  rawConfig = {},
  summarizer = null,
  options = {}
) {
  const config = normalizeConfig(rawConfig)
  const budget = Math.max(120, Math.min(2000, config.coldArchiveMaxImpressionChars || 500))
  let body = ''
  let summarizerKind = 'local'
  let origin = 'local'
  let model
  let fallbackReason

  if (config.useLlm && typeof summarizer === 'function') {
    try {
      const llmRes = await summarizer({
        run,
        prompt: config.summaryPrompt,
        maxSummaryChars: budget,
        isRollup: true,
        isColdArchive: true,
      })
      const rawText = typeof llmRes === 'string' ? llmRes : llmRes?.text
      const cleaned = typeof rawText === 'string' ? cleanLlmSummaryText(rawText, config, budget) : ''
      if (cleaned && cleaned.length >= 12 && !LLM_REFUSAL_RE.test(cleaned) && !hasPromptInjectionSignal(cleaned)) {
        body = redactSensitiveText(clampText(cleaned, budget))
        summarizerKind = 'llm'
        origin = 'llm'
        if (typeof llmRes?.model === 'string' && llmRes.model.trim()) {
          model = llmRes.model.trim()
        }
      } else {
        fallbackReason = 'llm_empty_or_short'
      }
    } catch (err) {
      fallbackReason = err?.message ? String(err.message).slice(0, 120) : 'llm_error'
      if (typeof options?.log === 'function') {
        try {
          options.log(`冷归档 LLM 印象生成失败，降级本地兜底：${fallbackReason}`)
        } catch {
          // ignore
        }
      }
    }
  }

  if (!body) {
    body = buildLocalColdArchiveImpression(run, config)
  }

  return {
    text: body,
    summarizer: summarizerKind,
    origin,
    ...(model ? { model } : {}),
    ...(fallbackReason ? { fallbackReason } : {}),
  }
}

export function formatColdArchiveTombstoneText(run, impressionBody, archiveMeta = {}) {
  const dispStart = run?.displayStartSeq ?? run?.startSeq ?? 0
  const dispEnd = run?.displayEndSeq ?? run?.endSeq ?? dispStart
  const count = Number(run?.itemCount || run?.events?.length || 0)
  const rawChars = Number(run?.rawChars || 0)
  const archiveId = String(archiveMeta?.archiveId || 'pending')
  const header = `[远期记忆印象 · 冷归档 ${archiveId} · seq ${dispStart}-${dispEnd} · 原 ${count} 条摘要/${rawChars}字已外存]`
  const footer = `（详细历史摘要已存至独立冷归档 ${archiveId}，如需核对当年细节可调工具 action="archive_read" archiveId="${archiveId}" 或查阅冷归档文件夹）`
  return `${header}\n${String(impressionBody || '').trim()}\n${footer}`
}

export function buildColdArchiveTombstoneEvent(run, impressionBody, archiveMeta = {}, meta = {}) {
  const text = formatColdArchiveTombstoneText(run, impressionBody, archiveMeta)
  const source = {
    kind: TOMBSTONE_SOURCE_KIND,
    form: 'cold_archive',
    plugin: PLUGIN_NAME,
    coldArchive: true,
    archiveId: String(archiveMeta?.archiveId || ''),
    archiveFile: String(archiveMeta?.fileName || ''),
    itemCount: Number(run?.itemCount || run?.events?.length || 0),
    rawChars: Number(run?.rawChars || 0),
    displayStartSeq: run?.displayStartSeq ?? run?.startSeq ?? 0,
    displayEndSeq: run?.displayEndSeq ?? run?.endSeq ?? 0,
  }
  if (typeof meta?.summarizer === 'string' && meta.summarizer.trim()) {
    source.summarizer = meta.summarizer.trim()
  }
  if (typeof meta?.origin === 'string' && meta.origin.trim()) {
    source.origin = meta.origin.trim()
  }
  if (typeof meta?.model === 'string' && meta.model.trim()) {
    source.model = meta.model.trim()
  }
  if (typeof meta?.fallbackReason === 'string' && meta.fallbackReason.trim()) {
    source.fallbackReason = meta.fallbackReason.trim()
  }

  return {
    type: 'user/message',
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    surfaceOp: {
      op: 'replace',
      startSeq: run.startSeq,
      endSeq: run.endSeq,
    },
    sourceEventSeqs: [...run.sourceEventSeqs].sort((a, b) => a - b),
    source,
  }
}

/**
 * 将单个 summarize 候选段按 [seqStart, seqEnd] 区间裁剪为仍保持连续 surface 节点且工具配对平衡的子段。
 */
export function sliceSummarizeRunToSeqWindow(run, seqStart, seqEnd, rawConfig = {}) {
  if (!run || run.kind !== 'summarize') return null
  const config = normalizeConfig(rawConfig)
  const lo = Number.isFinite(seqStart) ? seqStart : -Infinity
  const hi = Number.isFinite(seqEnd) ? seqEnd : Infinity
  const events = Array.isArray(run.events) ? run.events : []
  if (events.length === 0) return null

  const firstIdx = events.findIndex((e) => e.seq >= lo && e.seq <= hi)
  if (firstIdx === -1) return null
  let lastIdx = -1
  for (let i = events.length - 1; i >= firstIdx; i -= 1) {
    if (events[i].seq >= lo && events[i].seq <= hi) {
      lastIdx = i
      break
    }
  }
  if (lastIdx < firstIdx) return null

  const sub = events.slice(firstIdx, lastIdx + 1)
  const hasStructured = events.some((e) => toolCallCount(e) > 0)
  let trimmed
  if (hasStructured) {
    trimmed = trimBalancedRunEvents(sub)
  } else {
    trimmed = [...sub]
    while (trimmed.length > 0 && trimmed[0].type === 'tool/result') {
      trimmed.shift()
    }
    while (trimmed.length > 0 && hasToolCall(trimmed[trimmed.length - 1])) {
      trimmed.pop()
    }
  }
  if (trimmed.length === 0) return null

  const firstOffset = events.indexOf(trimmed[0])
  const baseStartIdx = Number.isFinite(run.surfaceStartIdx) ? run.surfaceStartIdx : 0
  const surfaceStartIdx = baseStartIdx + (firstOffset === -1 ? 0 : firstOffset)
  const surfaceEndIdx = surfaceStartIdx + trimmed.length - 1
  const startSeq = trimmed[0].seq
  const endSeq = trimmed[trimmed.length - 1].seq
  const surfaceNodes = trimmed.map((e) => e.seq)
  const sourceEventSeqs = [...surfaceNodes].sort((a, b) => a - b)
  const rawChars = trimmed.reduce((sum, e) => sum + getEventCharLength(e), 0)
  const isNoiseOnly = trimmed.every(
    (e) => isMachineNoiseUserEvent(e) || isWakeUserEvent(e, config.ignoreSourceKinds)
  )
  const isProcessOnly = isNoiseOnly || !hasDialogueContent(trimmed, config)

  return {
    ...run,
    startSeq,
    endSeq,
    surfaceStartIdx,
    surfaceEndIdx,
    surfaceNodes,
    sourceEventSeqs,
    rawChars,
    isNoiseOnly,
    isProcessOnly,
    events: trimmed,
  }
}

/**
 * 按网页工作台指定的 seq 窗口和/或复选框选区筛选（并在必要时裁切）待执行片段。
 */
export function selectRunsForRange(
  planRuns = [],
  { selectedRanges = null, seqStart = undefined, seqEnd = undefined } = {},
  rawConfig = {}
) {
  let runs = Array.isArray(planRuns) ? [...planRuns] : []

  if (Number.isFinite(seqStart) || Number.isFinite(seqEnd)) {
    const lo = Number.isFinite(seqStart) ? seqStart : -Infinity
    const hi = Number.isFinite(seqEnd) ? seqEnd : Infinity
    const sliced = []
    for (const run of runs) {
      if (!run) continue
      if (run.kind === 'summarize') {
        const sub = sliceSummarizeRunToSeqWindow(run, lo, hi, rawConfig)
        if (sub) sliced.push(sub)
      } else if (run.startSeq >= lo && run.endSeq <= hi) {
        sliced.push(run)
      }
    }
    runs = sliced
  }

  if (Array.isArray(selectedRanges)) {
    const picked = selectedRanges
      .map((item) => ({
        startSeq: Number(item?.startSeq),
        endSeq: Number(item?.endSeq),
      }))
      .filter((item) => Number.isFinite(item.startSeq) && Number.isFinite(item.endSeq))
    runs = runs.filter((run) =>
      picked.some((item) => item.startSeq === run.startSeq && item.endSeq === run.endSeq)
    )
  }

  return runs
}

/**
 * 生成适合网页工作台展示的候选压缩片段摘要信息（含首尾时间、用户原话节选等）。
 */
export function describeCandidateRun(run, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const events = Array.isArray(run?.events) ? run.events : []
  let toolCount = 0
  let wakeCount = 0
  let minTime = Infinity
  let maxTime = -Infinity
  const userQuotesPreview = []
  const assistantPreview = []

  for (const ev of events) {
    if (!ev) continue
    const evTime = eventTimeOf(ev)
    if (typeof evTime === 'number' && Number.isFinite(evTime) && evTime > 0) {
      if (evTime < minTime) minTime = evTime
      if (evTime > maxTime) maxTime = evTime
    }
    if (ev.type === 'tool/result' || ev.type === 'tool/call') {
      toolCount += 1
      continue
    }
    if (ev.type === 'user/message') {
      if (isOwnTombstone(ev) || isMachineNoiseUserEvent(ev)) continue
      if (isWakeUserEvent(ev, config.ignoreSourceKinds)) {
        wakeCount += 1
        continue
      }
      if (userQuotesPreview.length < 3) {
        const cleaned = sanitizeTranscriptText(extractEventText(ev))
        if (cleaned && !isTrivialUserUtterance(cleaned)) {
          userQuotesPreview.push(clampText(cleaned, 90))
        }
      }
    } else if (ev.type === 'assistant/message') {
      if (assistantPreview.length < 2) {
        const cleaned = sanitizeTranscriptText(extractAssistantText(ev))
        if (cleaned) {
          assistantPreview.push(clampText(cleaned, 70))
        }
      }
    }
  }

  const workAnchors = extractWorkAnchors(run)
  return {
    id: `${run.kind}:${run.startSeq}-${run.endSeq}`,
    kind: run.kind,
    startSeq: run.startSeq,
    endSeq: run.endSeq,
    ...(Number.isFinite(run.displayStartSeq) ? { displayStartSeq: run.displayStartSeq } : {}),
    ...(Number.isFinite(run.displayEndSeq) ? { displayEndSeq: run.displayEndSeq } : {}),
    ...(Number.isFinite(run.rollupCount) ? { rollupCount: run.rollupCount } : {}),
    nodeCount: Array.isArray(run.surfaceNodes) ? run.surfaceNodes.length : events.length,
    rawChars: Number(run.rawChars || 0),
    isNoiseOnly: Boolean(run.isNoiseOnly),
    isProcessOnly: Boolean(run.isProcessOnly),
    toolCount,
    wakeCount,
    workAnchors,
    firstTime: Number.isFinite(minTime) ? formatTimePlus8(minTime) : '',
    lastTime: Number.isFinite(maxTime) ? formatTimePlus8(maxTime) : '',
    userQuotesPreview,
    assistantPreview,
    preservedSummaryPreview:
      typeof run.preservedSummaryText === 'string' && run.preservedSummaryText.trim()
        ? run.preservedSummaryText.trim().slice(0, 180)
        : '',
  }
}

/**
 * 盘点会话当前活跃 surface 状态、已有摘要墓碑及全部可选压缩片段。
 */
export function inspectSessionSurface(events = [], rawConfig = {}, inspectOptions = {}) {
  indexDropCarrierOrigins(events)
  const baseConfig = normalizeConfig(rawConfig)
  const effectiveConfig = Number.isFinite(inspectOptions?.keepRecentTurns)
    ? normalizeConfig({
        ...baseConfig,
        keepRecentTurns: Math.max(0, Math.floor(inspectOptions.keepRecentTurns)),
      })
    : baseConfig

  const sorted = [...events]
    .filter((e) => e && typeof e.seq === 'number')
    .sort((a, b) => a.seq - b.seq)

  const activeSurface = getActiveSurfaceEvents(events)
  const activeChars = activeSurface.reduce((sum, e) => sum + getEventCharLength(e), 0)
  const activeReasoningChars = activeSurface.reduce(
    (sum, e) => sum + (e.type === 'assistant/message' ? extractAssistantReasoningText(e).length : 0),
    0
  )

  const hasExplicitTurnMarkers = sorted.some(
    (e) => e.type === 'turn/start' || e.type === 'turn/end'
  )
  let totalTurns = 0
  let hasOpenTurn = false
  if (hasExplicitTurnMarkers) {
    let openStart = false
    for (const ev of sorted) {
      if (ev.type === 'turn/start') {
        totalTurns += 1
        openStart = true
      } else if (ev.type === 'turn/end') {
        if (openStart) openStart = false
        else totalTurns += 1
      }
    }
    hasOpenTurn = openStart
  } else {
    for (const ev of sorted) {
      if (
        ev.type === 'user/message' &&
        !isProtectedEvent(ev) &&
        !isAnyTombstone(ev) &&
        ev.surfaceOp?.op !== 'replace'
      ) {
        totalTurns += 1
      }
    }
  }

  const hasActiveCompaction = hasActiveHostCompaction(sorted, inspectOptions)

  const hasDshWorldActivity = sorted.some((e) =>
    String(sourceOf(e)?.kind || '').startsWith('dsh-world-')
  )

  const existingSummaries = []
  for (const ev of activeSurface) {
    if (!isAnyTombstone(ev)) continue
    const src = sourceOf(ev)
    const isDrop = isDropTombstone(ev)
    const text = isDrop ? '' : extractEventText(ev)
    const range = positionalSeqRange(ev)
    const surfaceOpRange =
      ev?.surfaceOp?.op === 'replace' &&
      typeof ev.surfaceOp.startSeq === 'number' &&
      typeof ev.surfaceOp.endSeq === 'number'
        ? [ev.surfaceOp.startSeq, ev.surfaceOp.endSeq]
        : [ev.seq, ev.seq]
    existingSummaries.push({
      seq: ev.seq,
      isOwn: isOwnTombstone(ev),
      isDrop,
      isRollup: isRollupTombstone(ev),
      range,
      surfaceOpRange,
      origin: isDrop ? 'drop' : resolveTombstoneOrigin(ev, text),
      summarizer: typeof src?.summarizer === 'string' ? src.summarizer : '',
      model: typeof src?.model === 'string' ? src.model : '',
      rawChars: Number.isFinite(src?.rawChars) ? src.rawChars : 0,
      chars: isDrop ? 0 : text.length,
      text,
    })
  }

  const plan = planCompaction(events, effectiveConfig, {
    ignoreThreshold: inspectOptions?.ignoreThreshold !== false,
    ignoreBatchGate: inspectOptions?.ignoreBatchGate !== false,
    ignoreDisabled: true,
  })
  const filteredRuns = selectRunsForRange(
    plan.runs,
    {
      seqStart: inspectOptions?.seqStart,
      seqEnd: inspectOptions?.seqEnd,
    },
    effectiveConfig
  )
  const candidateRuns = filteredRuns.map((run) => describeCandidateRun(run, effectiveConfig))

  return {
    metrics: {
      totalEvents: sorted.length,
      activeNodes: activeSurface.length,
      activeChars,
      activeReasoningChars,
      thresholdChars: effectiveConfig.thresholdChars,
      keepRecentTurns: effectiveConfig.keepRecentTurns,
      totalTurns,
      cutoffSeq: Number.isFinite(plan.cutoffSeq) ? plan.cutoffSeq : null,
      hasOpenTurn,
      hasActiveCompaction,
      hasDshWorldActivity,
      existingSummaryCount: existingSummaries.length,
      candidateRunCount: candidateRuns.length,
      candidateRawChars: candidateRuns.reduce((sum, r) => sum + r.rawChars, 0),
    },
    existingSummaries,
    candidateRuns,
    planReason: plan.reason,
  }
}

