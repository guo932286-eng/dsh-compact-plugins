// tail-hygiene.mjs — 尾巴排毒扫描、工具配对保护与 0-Token 落盘规划

import { randomUUID } from "node:crypto"
import { normalizeConfig } from "../contracts/config-normalize.mjs"
import {
  contentOf,
  extractAssistantReasoningText,
  extractAssistantText,
  extractEventText,
  extractToolCallIds,
  getActiveSurfaceEvents,
  getEventCharLength,
  messageRecordOf,
  sourceOf,
  toolCallCount,
  toolResultCallIdOf,
} from "./event-model.mjs"
import { clampText, formatTimePlus8, redactSensitiveText } from "./redact.mjs"
import {
  DROP_CARRIER_SOURCE_KINDS,
  PLUGIN_NAME,
  TOMBSTONE_SOURCE_KIND,
  computeCutoffSeq,
  eventTimeOf,
  findLatestMemuIndices,
  findProtectedSystemIndices,
  hasActiveHostCompaction,
  indexDropCarrierOrigins,
  isAgentInstructionsEvent,
  isAnyTombstone,
  isBridgedUserEvent,
  isDropCarrier,
  isDropTombstone,
  isMachineNoiseUserEvent,
  isProtectedEvent,
  isRollupTombstone,
  isRuntimeContextEvent,
  isSkillCatalogEvent,
  isToolUpdateDeveloperEvent,
  isWakeUserEvent,
  positionalSeqRange,
} from "./rules.mjs"
import { hasDialogueContent } from "./work-anchors.mjs"

export function findOpenTurnStartSeq(sortedEvents = []) {
  let openStart = null
  for (const ev of sortedEvents) {
    if (!ev) continue
    if (ev.type === 'turn/start' && typeof ev.seq === 'number') {
      openStart = ev.seq
    } else if (ev.type === 'turn/end') {
      openStart = null
    }
  }
  return openStart
}

const LOCK_REASON_LABELS = Object.freeze({
  system_prompt: '系统提示词锁定',
  tool_registry: '工具声明增量锁定',
  latest_runtime_context: '最新运行时上下文锁定',
  latest_agent_instructions: '最新规则指令锁定',
  latest_skill_catalog: '最新技能目录锁定',
  fish_pin: '📌 鱼已钉住保留原话',
  open_turn: '进行中轮次锁定',
  paired_with_protected: '与受保护节点配对锁定',
})

export function computeProtectedSurfaceIndices(
  activeSurface = [],
  openTurnStartSeq = null,
  config = {},
  extraOptions = {}
) {
  const protectedSystem = findProtectedSystemIndices(activeSurface)
  const latestMemu = findLatestMemuIndices(activeSurface, config)
  const pinnedSeqSet = new Set(
    extraOptions?.pinnedSeqs instanceof Set
      ? extraOptions.pinnedSeqs
      : Array.isArray(extraOptions?.pinnedSeqs)
        ? extraOptions.pinnedSeqs
        : []
  )
  let latestRuntimeCtxIdx = -1
  let latestAgentInstrIdx = -1
  let latestSkillCatalogIdx = -1
  for (let i = activeSurface.length - 1; i >= 0; i -= 1) {
    const ev = activeSurface[i]
    if (latestRuntimeCtxIdx === -1 && isRuntimeContextEvent(ev)) latestRuntimeCtxIdx = i
    if (latestAgentInstrIdx === -1 && isAgentInstructionsEvent(ev)) latestAgentInstrIdx = i
    if (latestSkillCatalogIdx === -1 && isSkillCatalogEvent(ev)) latestSkillCatalogIdx = i
  }

  const protectedMap = new Map()
  for (let idx = 0; idx < activeSurface.length; idx += 1) {
    const ev = activeSurface[idx]
    if (!ev) continue
    if (ev.type === 'system/message' && protectedSystem.protectedIndices.has(idx)) {
      protectedMap.set(idx, 'system_prompt')
    } else if (isToolUpdateDeveloperEvent(ev)) {
      protectedMap.set(idx, 'tool_registry')
    } else if (isRuntimeContextEvent(ev) && idx === latestRuntimeCtxIdx) {
      protectedMap.set(idx, 'latest_runtime_context')
    } else if (isAgentInstructionsEvent(ev) && idx === latestAgentInstrIdx) {
      protectedMap.set(idx, 'latest_agent_instructions')
    } else if (isSkillCatalogEvent(ev) && idx === latestSkillCatalogIdx) {
      protectedMap.set(idx, 'latest_skill_catalog')
    } else if (idx === latestMemu.guideIdx) {
      protectedMap.set(idx, 'latest_memu_guide')
    } else if (idx === latestMemu.anchorIdx) {
      protectedMap.set(idx, 'latest_memu_anchor')
    } else if (
      pinnedSeqSet.size > 0 &&
      (pinnedSeqSet.has(ev.seq) ||
        (() => {
          const [pLo, pHi] = positionalSeqRange(ev)
          for (const s of pinnedSeqSet) {
            if (s >= pLo && s <= pHi) return true
          }
          return false
        })())
    ) {
      protectedMap.set(idx, 'fish_pin')
    } else if (
      openTurnStartSeq !== null &&
      typeof ev.seq === 'number' &&
      positionalSeqRange(ev)[0] >= openTurnStartSeq
    ) {
      protectedMap.set(idx, 'open_turn')
    }
  }
  return protectedMap
}

export function buildSurfaceToolPairGroups(activeSurface = [], protectedMap = new Map()) {
  const groups = []
  const groupBySurfaceIdx = new Map()

  for (let idx = 0; idx < activeSurface.length; idx += 1) {
    const ev = activeSurface[idx]
    if (!ev || ev.type !== 'assistant/message') continue
    const callIds = extractToolCallIds(ev)
    if (callIds.length === 0) continue

    const namedIds = new Set(callIds.filter(Boolean))
    let matchedCount = 0
    let maxMatchedIdx = idx

    for (let j = idx + 1; j < activeSurface.length; j += 1) {
      const nextEv = activeSurface[j]
      if (!nextEv) continue
      if (nextEv.type === 'assistant/message') break
      if (
        nextEv.type === 'user/message' &&
        !isMachineNoiseUserEvent(nextEv) &&
        !isAnyTombstone(nextEv)
      ) {
        break
      }
      if (nextEv.type === 'tool/result') {
        const resCallId = toolResultCallIdOf(nextEv)
        if (namedIds.size > 0) {
          if (resCallId && namedIds.has(resCallId)) {
            namedIds.delete(resCallId)
            matchedCount += 1
            maxMatchedIdx = j
            if (namedIds.size === 0) break
          } else if (!resCallId && matchedCount < callIds.length) {
            matchedCount += 1
            maxMatchedIdx = j
            if (matchedCount >= callIds.length) break
          }
        } else {
          matchedCount += 1
          maxMatchedIdx = j
          if (matchedCount >= callIds.length) break
        }
      }
    }

    const seqs = activeSurface.slice(idx, maxMatchedIdx + 1).map((e) => e.seq)
    const group = {
      id: `pair:${ev.seq}`,
      startIdx: idx,
      endIdx: maxMatchedIdx,
      seqs,
    }
    groups.push(group)

    let hasProtectedMember = false
    for (let m = idx; m <= maxMatchedIdx; m += 1) {
      groupBySurfaceIdx.set(m, group)
      if (protectedMap.has(m)) hasProtectedMember = true
    }
    if (hasProtectedMember) {
      for (let m = idx; m <= maxMatchedIdx; m += 1) {
        if (!protectedMap.has(m)) {
          protectedMap.set(m, 'paired_with_protected')
        }
      }
    }

    idx = maxMatchedIdx
  }

  return { groups, groupBySurfaceIdx }
}

function detectRepetitiveText(
  rawText,
  { minLen = 240, windowSize = 24, minRepeats = 4, ratioThreshold = 0.28 } = {}
) {
  const normalized = String(rawText ?? '').replace(/\s+/g, ' ').trim()
  if (normalized.length < minLen) {
    return { repetitive: false, maxCount: 0, repeatRatio: 0, sample: '' }
  }
  const sampleText =
    normalized.length > 8000
      ? `${normalized.slice(0, 4000)} ${normalized.slice(-4000)}`
      : normalized
  if (sampleText.length < windowSize) {
    return { repetitive: false, maxCount: 0, repeatRatio: 0, sample: '' }
  }

  const counts = new Map()
  let totalWindows = 0
  let maxCount = 0
  let maxSample = ''
  for (let i = 0; i + windowSize <= sampleText.length; i += 1) {
    const win = sampleText.slice(i, i + windowSize)
    if (!win.trim()) continue
    totalWindows += 1
    const c = (counts.get(win) || 0) + 1
    counts.set(win, c)
    if (c > maxCount) {
      maxCount = c
      maxSample = win
    }
  }
  if (totalWindows === 0) {
    return { repetitive: false, maxCount: 0, repeatRatio: 0, sample: '' }
  }

  let repeatedWindows = 0
  for (const c of counts.values()) {
    if (c >= minRepeats) {
      repeatedWindows += c - 1
    }
  }
  const repeatRatio = repeatedWindows / totalWindows
  const repetitive = maxCount >= minRepeats && (repeatRatio >= ratioThreshold || maxCount >= 8)
  return {
    repetitive,
    maxCount,
    repeatRatio: Number(repeatRatio.toFixed(3)),
    sample: maxSample,
  }
}

function formatReasoningPreview(rawReasoning, maxChars = 200) {
  const cleaned = redactSensitiveText(String(rawReasoning ?? '').replace(/\s+/g, ' ').trim())
  if (!cleaned) return ''
  if (cleaned.length <= maxChars) return cleaned
  const headLen = Math.floor(maxChars * 0.55)
  const tailLen = Math.max(40, maxChars - headLen - 3)
  return `${cleaned.slice(0, headLen)} … ${cleaned.slice(-tailLen)}`
}

function extractToolNamesFromEvent(event) {
  if (!event || event.type !== 'assistant/message') return []
  const content = contentOf(event)
  if (!Array.isArray(content)) return []
  const names = []
  for (const part of content) {
    if (part && (part.type === 'tool-call' || part.type === 'tool_use')) {
      const n = String(part.name ?? '').trim()
      if (n && !names.includes(n)) names.push(n)
    }
  }
  return names
}

function buildTurnSpans(sortedEvents = []) {
  const hasExplicitTurnMarkers = sortedEvents.some(
    (e) => e.type === 'turn/start' || e.type === 'turn/end'
  )
  const turnSpans = []
  if (hasExplicitTurnMarkers) {
    let curTurn = null
    for (const ev of sortedEvents) {
      if (ev.type === 'turn/start') {
        if (curTurn) {
          curTurn.endSeq = ev.seq - 1
          turnSpans.push(curTurn)
        }
        curTurn = {
          turnIndex: turnSpans.length + 1,
          startSeq: ev.seq,
          endSeq: Infinity,
          isOpen: true,
        }
      } else if (ev.type === 'turn/end') {
        if (curTurn) {
          curTurn.endSeq = ev.seq
          curTurn.isOpen = false
          turnSpans.push(curTurn)
          curTurn = null
        } else {
          turnSpans.push({
            turnIndex: turnSpans.length + 1,
            startSeq: ev.seq,
            endSeq: ev.seq,
            isOpen: false,
          })
        }
      }
    }
    if (curTurn) turnSpans.push(curTurn)
    return turnSpans
  }

  let curStart = null
  for (const ev of sortedEvents) {
    if (
      ev.type === 'user/message' &&
      !isProtectedEvent(ev) &&
      !isAnyTombstone(ev) &&
      ev.surfaceOp?.op !== 'replace'
    ) {
      if (curStart !== null) {
        turnSpans.push({
          turnIndex: turnSpans.length + 1,
          startSeq: curStart,
          endSeq: ev.seq - 1,
          isOpen: false,
        })
      }
      curStart = ev.seq
    }
  }
  if (curStart !== null) {
    turnSpans.push({
      turnIndex: turnSpans.length + 1,
      startSeq: curStart,
      endSeq: Infinity,
      isOpen: false,
    })
  }
  return turnSpans
}

function findTurnSpanForSeq(turnSpans = [], seq) {
  for (const span of turnSpans) {
    if (seq >= span.startSeq && seq <= span.endSeq) {
      return span
    }
  }
  return null
}

/**
 * 盘点活跃 surface 尾部各轮次的文本/思考链长度、工具配对组、保护状态与循环风险标签。
 */
export function inspectTailSurface(events = [], rawConfig = {}, tailOptions = {}) {
  indexDropCarrierOrigins(events)
  const baseConfig = normalizeConfig(rawConfig)
  const effectiveConfig = Number.isFinite(tailOptions?.keepRecentTurns)
    ? normalizeConfig({
        ...baseConfig,
        keepRecentTurns: Math.max(0, Math.floor(tailOptions.keepRecentTurns)),
      })
    : baseConfig
  const maxTurns = Math.max(
    1,
    Math.min(
      200,
      Number.isFinite(tailOptions?.turns)
        ? Math.floor(tailOptions.turns)
        : Math.max(20, effectiveConfig.keepRecentTurns + 8)
    )
  )

  const sorted = [...(Array.isArray(events) ? events : [])]
    .filter((e) => e && typeof e.seq === 'number')
    .sort((a, b) => a.seq - b.seq)

  const activeSurface = getActiveSurfaceEvents(events)
  const activeChars = activeSurface.reduce((sum, e) => sum + getEventCharLength(e), 0)
  const activeReasoningChars = activeSurface.reduce(
    (sum, e) => sum + (e.type === 'assistant/message' ? extractAssistantReasoningText(e).length : 0),
    0
  )

  const openTurnStartSeq = findOpenTurnStartSeq(sorted)
  const cutoffSeq = computeCutoffSeq(sorted, effectiveConfig.keepRecentTurns)
  const protectedMap = computeProtectedSurfaceIndices(activeSurface, openTurnStartSeq, effectiveConfig)
  const { groupBySurfaceIdx } = buildSurfaceToolPairGroups(activeSurface, protectedMap)
  const turnSpans = buildTurnSpans(sorted)
  const totalTurns = turnSpans.length

  const callNameById = new Map()
  for (const ev of activeSurface) {
    if (ev.type !== 'assistant/message') continue
    const content = contentOf(ev)
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (part && (part.type === 'tool-call' || part.type === 'tool_use')) {
        const id = String(part.id ?? part.toolCallId ?? '').trim()
        const name = String(part.name ?? '').trim()
        if (id && name) callNameById.set(id, name)
      }
    }
  }

  const turnMap = new Map()
  for (let idx = 0; idx < activeSurface.length; idx += 1) {
    const ev = activeSurface[idx]
    const anchorSeq = positionalSeqRange(ev)[0]
    const matchedSpan = findTurnSpanForSeq(turnSpans, anchorSeq)
    const turnIndex = matchedSpan ? matchedSpan.turnIndex : 0
    if (!turnMap.has(turnIndex)) {
      turnMap.set(turnIndex, {
        turnIndex,
        isOpenTurn: Boolean(matchedSpan?.isOpen),
        entries: [],
      })
    }
    turnMap.get(turnIndex).entries.push({ idx, ev })
  }

  const orderedTurnBuckets = [...turnMap.values()].sort((a, b) => a.turnIndex - b.turnIndex)
  const shownBuckets = orderedTurnBuckets.slice(-maxTurns)

  const anomalySet = new Set()
  const heavyToolSet = new Set()
  let emptyAssistantCount = 0
  let reasoningLoopCount = 0
  let toolErrorCount = 0
  let largeToolCount = 0

  const turns = shownBuckets.map((bucket) => {
    let totalTextChars = 0
    let totalReasoningChars = 0
    const deletableSeqs = []
    const turnRiskMap = new Map()
    let turnInProtectedTail = false
    let minSeq = Infinity
    let maxSeq = -Infinity
    let minPosSeq = Infinity

    const nodes = bucket.entries.map(({ idx, ev }) => {
      if (ev.seq < minSeq) minSeq = ev.seq
      if (ev.seq > maxSeq) maxSeq = ev.seq
      const posStart = positionalSeqRange(ev)[0]
      if (posStart < minPosSeq) minPosSeq = posStart

      const isDrop = isDropTombstone(ev)
      const isTomb = isAnyTombstone(ev)
      const lockReason = protectedMap.get(idx) || ''
      const deletable = !lockReason
      const pairGroup = groupBySurfaceIdx.get(idx) || null
      const pairSeqs = pairGroup ? [...pairGroup.seqs] : []

      const visibleText =
        ev.type === 'assistant/message'
          ? extractAssistantText(ev)
          : isDrop
            ? ''
            : extractEventText(ev)
      const reasoningText = ev.type === 'assistant/message' ? extractAssistantReasoningText(ev) : ''
      const textChars = isDrop ? 0 : getEventCharLength(ev)
      const reasoningChars = reasoningText.length
      const calls = extractToolCallIds(ev).length
      const toolNames = extractToolNamesFromEvent(ev)
      const resCallId = ev.type === 'tool/result' ? toolResultCallIdOf(ev) : ''
      const pairedToolName = resCallId ? callNameById.get(resCallId) || '' : ''
      const isError =
        ev.type === 'tool/result' &&
        Boolean(ev?.data?.isError || messageRecordOf(ev)?.isError || ev?.data?.error)
      const inProtectedTail =
        !isTomb &&
        (ev.surfaceOp?.op !== 'replace' || isDropCarrier(ev)) &&
        (Number.isFinite(cutoffSeq) ? posStart >= cutoffSeq : true)
      if (inProtectedTail) turnInProtectedTail = true

      totalTextChars += textChars
      totalReasoningChars += reasoningChars
      if (deletable) deletableSeqs.push(ev.seq)

      const riskFlags = []
      const addRisk = (code, level, label) => {
        riskFlags.push({ code, level, label })
        if (!turnRiskMap.has(code)) {
          turnRiskMap.set(code, { code, level, label })
        }
      }

      let hasAnomaly = false
      let hasHeavyTool = false

      if (ev.type === 'assistant/message') {
        const trimmedVisible = visibleText.trim()
        if (trimmedVisible.length === 0 && calls === 0) {
          addRisk('empty_assistant', 'high', '仅思考/空正文')
          emptyAssistantCount += 1
          hasAnomaly = true
        }
        const reasoningRep = detectRepetitiveText(reasoningText)
        if (
          reasoningRep.repetitive ||
          (reasoningChars >= 6000 && trimmedVisible.length < 80 && calls === 0) ||
          reasoningChars >= 12000
        ) {
          addRisk('reasoning_loop', 'high', '疑似思考复读')
          reasoningLoopCount += 1
          hasAnomaly = true
        }
        const textRep = detectRepetitiveText(visibleText)
        if (textRep.repetitive) {
          addRisk('text_loop', 'high', '疑似正文复读')
          hasAnomaly = true
        }
      } else if (ev.type === 'tool/result') {
        if (isError) {
          addRisk('tool_error', 'medium', '工具报错')
          toolErrorCount += 1
          hasHeavyTool = true
        }
        if (textChars >= 3000) {
          addRisk('large_tool_payload', 'medium', '工具大载荷')
          largeToolCount += 1
          hasHeavyTool = true
        }
      }

      if (isTomb) {
        addRisk('tombstone', 'info', isDrop ? '已移除占位' : '压缩摘要')
      }
      if (!deletable) {
        addRisk('protected', 'lock', LOCK_REASON_LABELS[lockReason] || '系统保护')
      }

      if (hasAnomaly && deletable) {
        anomalySet.add(ev.seq)
        for (const pSeq of pairSeqs) {
          const pIdx = activeSurface.findIndex((x) => x.seq === pSeq)
          if (pIdx !== -1 && !protectedMap.has(pIdx)) anomalySet.add(pSeq)
        }
      }
      if (hasHeavyTool && deletable) {
        heavyToolSet.add(ev.seq)
        for (const pSeq of pairSeqs) {
          const pIdx = activeSurface.findIndex((x) => x.seq === pSeq)
          if (pIdx !== -1 && !protectedMap.has(pIdx)) heavyToolSet.add(pSeq)
        }
      }

      let roleLabel = ev.type
      if (ev.type === 'system/message') roleLabel = '系统提示'
      else if (ev.type === 'developer/message') {
        roleLabel = isToolUpdateDeveloperEvent(ev) ? '工具声明变更' : '开发备忘'
      } else if (ev.type === 'user/message') {
        if (isDrop) roleLabel = '已移除占位 (0 Token)'
        else if (isRollupTombstone(ev)) roleLabel = '阶段记忆总览'
        else if (isTomb) roleLabel = '短期记忆摘要'
        else if (isMachineNoiseUserEvent(ev)) roleLabel = '系统注入上下文'
        else if (isWakeUserEvent(ev, effectiveConfig.ignoreSourceKinds)) roleLabel = '自主唤醒消息'
        else if (isBridgedUserEvent(ev)) roleLabel = `${effectiveConfig.userName || '用户'}(桥接)`
        else roleLabel = effectiveConfig.userName || '用户'
      } else if (ev.type === 'assistant/message') {
        roleLabel = effectiveConfig.assistantName || '助手'
      } else if (ev.type === 'tool/result') {
        roleLabel = pairedToolName ? `工具返回 · ${pairedToolName}` : '工具返回'
      }

      const rawPreviewSource =
        ev.type === 'assistant/message'
          ? visibleText || (calls > 0 ? `[调用工具：${toolNames.join(', ') || `${calls} 次`}]` : '')
          : isDrop
            ? `[已移除历史片段 seq ${positionalSeqRange(ev).join('-')}]`
            : extractEventText(ev)
      const cleanedPreview = redactSensitiveText(String(rawPreviewSource ?? '').replace(/\s+/g, ' ').trim())
      const textPreview = cleanedPreview ? clampText(cleanedPreview, 220) : ''
      const reasoningPreview = formatReasoningPreview(reasoningText, 200)

      return {
        seq: ev.seq,
        type: ev.type,
        roleLabel,
        time: formatTimePlus8(eventTimeOf(ev)),
        textChars,
        reasoningChars,
        toolCallCount: calls,
        toolNames,
        isError,
        isTombstone: isTomb,
        isDropTombstone: isDrop,
        inProtectedTail,
        deletable,
        lockReason,
        pairGroupId: pairGroup ? pairGroup.id : '',
        pairSeqs,
        riskFlags,
        textPreview,
        reasoningPreview,
      }
    })

    if (!turnInProtectedTail && Number.isFinite(cutoffSeq) && minPosSeq >= cutoffSeq) {
      turnInProtectedTail = true
    }

    return {
      turnIndex: bucket.turnIndex,
      startSeq: Number.isFinite(minSeq) ? minSeq : 0,
      endSeq: Number.isFinite(maxSeq) ? maxSeq : 0,
      inProtectedTail: turnInProtectedTail,
      isOpenTurn: bucket.isOpenTurn,
      totalTextChars,
      totalReasoningChars,
      deletableSeqs,
      riskFlags: [...turnRiskMap.values()],
      nodes,
    }
  })

  const anomalySeqs = [...anomalySet].sort((a, b) => a - b)
  const heavyToolSeqs = [...heavyToolSet].sort((a, b) => a - b)
  const anomalyCount = turns.reduce(
    (sum, t) =>
      sum +
      t.nodes.filter((n) =>
        n.riskFlags.some(
          (f) => f.code === 'empty_assistant' || f.code === 'reasoning_loop' || f.code === 'text_loop'
        )
      ).length,
    0
  )

  return {
    metrics: {
      totalEvents: sorted.length,
      activeNodes: activeSurface.length,
      activeChars,
      activeReasoningChars,
      totalTurns,
      shownTurns: turns.length,
      keepRecentTurns: effectiveConfig.keepRecentTurns,
      cutoffSeq: Number.isFinite(cutoffSeq) ? cutoffSeq : null,
      hasOpenTurn: openTurnStartSeq !== null,
      openTurnStartSeq,
      hasActiveCompaction: hasActiveHostCompaction(sorted, tailOptions),
      anomalyCount,
      emptyAssistantCount,
      reasoningLoopCount,
      toolErrorCount,
      largeToolCount,
    },
    turns,
    anomalySeqs,
    heavyToolSeqs,
  }
}

export function buildDropTombstoneEvent(seg) {
  const events = Array.isArray(seg?.events) ? seg.events : []
  const ranges = events.map((ev) => positionalSeqRange(ev))
  const displayStartSeq = Number.isFinite(seg?.displayStartSeq)
    ? seg.displayStartSeq
    : ranges.length > 0
      ? Math.min(...ranges.map((r) => r[0]))
      : seg.startSeq
  const displayEndSeq = Number.isFinite(seg?.displayEndSeq)
    ? seg.displayEndSeq
    : ranges.length > 0
      ? Math.max(...ranges.map((r) => r[1]))
      : seg.endSeq

  return {
    type: 'user/message',
    id: randomUUID(),
    role: 'user',
    content: [],
    surfaceOp: {
      op: 'replace',
      startSeq: seg.startSeq,
      endSeq: seg.endSeq,
    },
    sourceEventSeqs: [...seg.sourceEventSeqs].sort((a, b) => a - b),
    source: {
      kind: TOMBSTONE_SOURCE_KIND,
      form: 'prune',
      plugin: PLUGIN_NAME,
      fish: 'compact',
      pruneMode: 'drop',
      rawChars: Number(seg?.rawChars || 0),
      ...(Number.isFinite(seg?.reasoningChars) && seg.reasoningChars > 0
        ? { reasoningChars: seg.reasoningChars }
        : {}),
      prunedCount:
        Number.isFinite(seg?.prunedCount) && seg.prunedCount > 0
          ? seg.prunedCount
          : Array.isArray(seg?.surfaceNodes)
            ? seg.surfaceNodes.length
            : events.length || 1,
      displayStartSeq,
      displayEndSeq,
    },
  }
}

// ---------------------------------------------------------------------------
// 0 Token 清理（drop）落盘策略
//
// DSH v4 会话格式下，轮次外唯一合法的 surface 替换类型是 user/message；而 DSH
// deriveEventMessage 对 user/message 不判空，空占位会让模型每次请求多带一条空 user 消息。
// 因此 drop 优先「并入相邻的真人用户消息」（前一条优先）：把清理段连同紧挨着的那条用户消息一起替换成
// 它的原样副本（source / content 逐字沿用，只换新 id），模型侧零额外消息、来源账本不变；
// 没有可并入的邻居时才退回空占位，并与紧挨着的旧空占位合并成一次替换，避免空壳累积。
// ---------------------------------------------------------------------------

// 载体规则（DROP_CARRIER_SOURCE_KINDS / isDropCarrier / indexDropCarrierOrigins / eventTimeOf）由 rules.mjs 统一提供。

function isMergeableEmptyDrop(event) {
  if (!event || event.type !== 'user/message') return false
  if (!isDropTombstone(event)) return false
  const c = contentOf(event)
  return Array.isArray(c) && c.length === 0
}

function isAbsorbableUserNeighbor(event) {
  if (!event || event.type !== 'user/message') return false
  if (isProtectedEvent(event) || isAnyTombstone(event) || isMachineNoiseUserEvent(event)) return false
  if (event.surfaceOp?.op === 'replace' && !isDropCarrier(event)) return false
  const rec = messageRecordOf(event)
  if (!rec || typeof rec !== 'object') return false
  if (rec.role !== undefined && rec.role !== 'user') return false
  if (!DROP_CARRIER_SOURCE_KINDS.has(rec.source?.kind)) return false
  if (!Array.isArray(rec.content) || rec.content.length === 0) return false
  return true
}

function cloneJsonValue(value) {
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return undefined
  }
}

/**
 * 基于实时 surface 规划一次 drop 的实际写入方式。
 * - mode 'absorb'：并入紧挨着的真人用户消息（优先前一条，其次后一条）；
 * - mode 'empty'：退回空占位（已吞并紧挨着的旧空占位）。
 * 「紧挨着」按 surface 下标严格相邻判断，区间内每个节点都属于本次删除集合或被合并的旧空占位。
 */
export function planDropWrite(events = [], seg = null, options = {}) {
  if (!seg) return null
  indexDropCarrierOrigins(events)
  const active = getActiveSurfaceEvents(Array.isArray(events) ? events : [])
  const seqs = active.map((e) => e.seq)
  const s0 = seqs.indexOf(seg.startSeq)
  const s1 = seqs.indexOf(seg.endSeq)
  if (s0 === -1 || s1 === -1 || s0 > s1) return null
  if (Array.isArray(seg.surfaceNodes) && seg.surfaceNodes.length > 0) {
    const slice = seqs.slice(s0, s1 + 1)
    if (
      slice.length !== seg.surfaceNodes.length ||
      slice.some((seq, idx) => seq !== seg.surfaceNodes[idx])
    ) {
      return null
    }
  }
  const forbidden =
    options?.forbiddenNeighborSeqs instanceof Set
      ? options.forbiddenNeighborSeqs
      : Array.isArray(options?.forbiddenNeighborSeqs)
        ? new Set(options.forbiddenNeighborSeqs)
        : null
  const claimed =
    options?.claimedSeqs instanceof Set
      ? options.claimedSeqs
      : Array.isArray(options?.claimedSeqs)
        ? new Set(options.claimedSeqs)
        : null

  let lo = s0
  let hi = s1
  while (
    lo - 1 >= 0 &&
    isMergeableEmptyDrop(active[lo - 1]) &&
    (!claimed || !claimed.has(active[lo - 1].seq))
  ) {
    lo -= 1
  }
  while (
    hi + 1 < active.length &&
    isMergeableEmptyDrop(active[hi + 1]) &&
    (!claimed || !claimed.has(active[hi + 1].seq))
  ) {
    hi += 1
  }

  const mergedDrops = [...active.slice(lo, s0), ...active.slice(s1 + 1, hi + 1)]
  let prunedCount = Array.isArray(seg.surfaceNodes) ? seg.surfaceNodes.length : Number(seg.nodeCount || 0)
  let rawChars = Number(seg.rawChars || 0)
  let reasoningChars = Number(seg.reasoningChars || 0)
  let displayStartSeq = Number.isFinite(seg.displayStartSeq) ? seg.displayStartSeq : seg.startSeq
  let displayEndSeq = Number.isFinite(seg.displayEndSeq) ? seg.displayEndSeq : seg.endSeq
  for (const ev of mergedDrops) {
    const src = sourceOf(ev) || {}
    prunedCount += Number.isFinite(src.prunedCount) && src.prunedCount > 0 ? src.prunedCount : 1
    rawChars += Number.isFinite(src.rawChars) ? src.rawChars : 0
    reasoningChars += Number.isFinite(src.reasoningChars) ? src.reasoningChars : 0
    const r = positionalSeqRange(ev)
    displayStartSeq = Math.min(displayStartSeq, r[0])
    displayEndSeq = Math.max(displayEndSeq, r[1])
  }

  const next = active[hi + 1]
  const prev = active[lo - 1]
  let mode = 'empty'
  let direction = null
  let neighbor = null
  let first = lo
  let last = hi
  const canAbsorb = (ev) =>
    isAbsorbableUserNeighbor(ev) &&
    (!forbidden || !forbidden.has(ev.seq)) &&
    (!claimed || !claimed.has(ev.seq))
  // 优先并入前一条（通常就是发起被清理这一轮的那句话），其次后一条；保持更新的用户消息 seq 不动
  if (canAbsorb(prev)) {
    mode = 'absorb'
    direction = 'prev'
    neighbor = prev
    first = lo - 1
  } else if (canAbsorb(next)) {
    mode = 'absorb'
    direction = 'next'
    neighbor = next
    last = hi + 1
  }

  const surfaceNodes = seqs.slice(first, last + 1)
  const sourceEventSeqs = [
    ...new Set([...(Array.isArray(seg.sourceEventSeqs) ? seg.sourceEventSeqs : []), ...surfaceNodes]),
  ].sort((a, b) => a - b)

  return {
    mode,
    direction,
    neighbor,
    neighborSeq: neighbor ? neighbor.seq : null,
    startSeq: seqs[first],
    endSeq: seqs[last],
    surfaceNodes,
    sourceEventSeqs,
    mergedDropSeqs: mergedDrops.map((e) => e.seq),
    prunedCount,
    rawChars,
    reasoningChars,
    displayStartSeq,
    displayEndSeq,
  }
}

/**
 * 把 drop 区间并入相邻真人用户消息：逐字沿用原消息（含 source / content / 其余字段），只换新 id。
 * absorbed / messageData 为运行时字段，写入宿主时由 runtime 负责剥离。
 */
export function buildAbsorbedDropEvent(writePlan) {
  if (!writePlan || writePlan.mode !== 'absorb' || !writePlan.neighbor) return null
  const rec = messageRecordOf(writePlan.neighbor)
  const data = cloneJsonValue(rec)
  if (!data || typeof data !== 'object' || !Array.isArray(data.content)) return null
  const id = randomUUID()
  return {
    type: 'user/message',
    id,
    role: data.role || 'user',
    content: data.content,
    source: data.source,
    messageData: { ...data, id },
    surfaceOp: {
      op: 'replace',
      startSeq: writePlan.startSeq,
      endSeq: writePlan.endSeq,
    },
    sourceEventSeqs: [...writePlan.sourceEventSeqs],
    absorbed: {
      direction: writePlan.direction,
      neighborSeq: writePlan.neighborSeq,
      prunedCount: writePlan.prunedCount,
      rawChars: writePlan.rawChars,
      reasoningChars: writePlan.reasoningChars,
      displayStartSeq: writePlan.displayStartSeq,
      displayEndSeq: writePlan.displayEndSeq,
      mergedDropSeqs: [...writePlan.mergedDropSeqs],
    },
  }
}

/** 空占位兜底：吞并紧挨着的旧空占位后生成一条合并后的占位。 */
export function buildMergedDropTombstoneEvent(seg, writePlan) {
  if (!writePlan || writePlan.mode !== 'empty') return buildDropTombstoneEvent(seg)
  return buildDropTombstoneEvent({
    ...seg,
    startSeq: writePlan.startSeq,
    endSeq: writePlan.endSeq,
    surfaceNodes: writePlan.surfaceNodes,
    sourceEventSeqs: writePlan.sourceEventSeqs,
    prunedCount: writePlan.prunedCount,
    rawChars: writePlan.rawChars,
    reasoningChars: writePlan.reasoningChars,
    displayStartSeq: writePlan.displayStartSeq,
    displayEndSeq: writePlan.displayEndSeq,
  })
}

/**
 * 按选中的 seq 列表规划尾巴清理/排毒区间：强制锁定保护节点、原子扩展工具配对组并合并为最少连续段。
 */
export function planTailPrune(events = [], rawSeqs = [], rawConfig = {}, pruneOptions = {}) {
  indexDropCarrierOrigins(events)
  const config = normalizeConfig(rawConfig)
  if (!Array.isArray(rawSeqs)) {
    return {
      ok: false,
      reason: 'missing_seqs',
      error: '请至少选择 1 条要处理的上下文节点。',
      segments: [],
    }
  }

  const maxSeqCount =
    Number.isFinite(pruneOptions?.maxSeqs) && pruneOptions.maxSeqs > 0
      ? Math.floor(pruneOptions.maxSeqs)
      : 10000
  const requestedSet = new Set()
  for (const val of rawSeqs) {
    if (typeof val === 'number' && Number.isSafeInteger(val) && val >= 0) {
      requestedSet.add(val)
      if (requestedSet.size >= maxSeqCount) break
    }
  }
  const requestedSeqs = [...requestedSet].sort((a, b) => a - b)
  if (requestedSeqs.length === 0) {
    return {
      ok: false,
      reason: 'missing_seqs',
      error: '请至少选择 1 条要处理的上下文节点。',
      segments: [],
    }
  }

  const sorted = [...(Array.isArray(events) ? events : [])]
    .filter((e) => e && typeof e.seq === 'number')
    .sort((a, b) => a.seq - b.seq)

  const openTurnStartSeq = findOpenTurnStartSeq(sorted)
  if (openTurnStartSeq !== null && requestedSeqs.some((s) => s >= openTurnStartSeq)) {
    return {
      ok: false,
      reason: 'open_turn_protected',
      openTurnStartSeq,
      error: '所选消息包含当前尚未结束的活跃轮次，禁止清理正在生成的轮次。',
      segments: [],
    }
  }

  const activeSurface = getActiveSurfaceEvents(events)
  const idxBySeq = new Map(activeSurface.map((e, i) => [e.seq, i]))
  const protectedMap = computeProtectedSurfaceIndices(activeSurface, openTurnStartSeq, config)
  const { groupBySurfaceIdx } = buildSurfaceToolPairGroups(activeSurface, protectedMap)

  const presentIndices = []
  const staleSeqs = []
  for (const seq of requestedSeqs) {
    const idx = idxBySeq.get(seq)
    if (idx === undefined) staleSeqs.push(seq)
    else presentIndices.push(idx)
  }

  if (presentIndices.length === 0) {
    return {
      ok: false,
      reason: 'selection_stale_or_empty',
      staleSeqs,
      error: '所选节点已不在当前活跃上下文中，请刷新后重试。',
      segments: [],
    }
  }

  const expandedIndexSet = new Set()
  const autoExpandedSeqs = []
  const skippedLockedSet = new Set()

  for (const idx of presentIndices) {
    if (protectedMap.has(idx)) {
      skippedLockedSet.add(activeSurface[idx].seq)
      continue
    }
    expandedIndexSet.add(idx)
    const grp = groupBySurfaceIdx.get(idx)
    if (grp) {
      for (let m = grp.startIdx; m <= grp.endIdx; m += 1) {
        if (protectedMap.has(m)) {
          skippedLockedSet.add(activeSurface[m].seq)
        } else if (!expandedIndexSet.has(m)) {
          expandedIndexSet.add(m)
          const addedSeq = activeSurface[m].seq
          if (!requestedSet.has(addedSeq)) {
            autoExpandedSeqs.push(addedSeq)
          }
        }
      }
    }
  }

  const deletableIndices = [...expandedIndexSet]
    .filter((idx) => !protectedMap.has(idx))
    .sort((a, b) => a - b)
  const skippedLockedSeqs = [...skippedLockedSet].sort((a, b) => a - b)

  if (deletableIndices.length === 0) {
    return {
      ok: false,
      reason: 'all_selected_protected',
      skippedLockedSeqs,
      staleSeqs,
      error: '所选节点均为系统保护节点（系统提示词、工具声明或最新运行时上下文），不可移除。',
      segments: [],
    }
  }

  const rawIndexRuns = []
  let curRun = [deletableIndices[0]]
  for (let i = 1; i < deletableIndices.length; i += 1) {
    if (deletableIndices[i] === deletableIndices[i - 1] + 1) {
      curRun.push(deletableIndices[i])
    } else {
      rawIndexRuns.push(curRun)
      curRun = [deletableIndices[i]]
    }
  }
  rawIndexRuns.push(curRun)

  const segments = []
  for (const runIndices of rawIndexRuns) {
    const startIdx = runIndices[0]
    const endIdx = runIndices[runIndices.length - 1]

    for (let m = startIdx; m <= endIdx; m += 1) {
      const grp = groupBySurfaceIdx.get(m)
      if (grp && (grp.startIdx < startIdx || grp.endIdx > endIdx)) {
        return {
          ok: false,
          reason: 'unbalanced_tool_pair',
          error: '工具调用与返回配对校验未通过，已拒绝拆散执行。',
          segments: [],
        }
      }
    }

    const segEvents = runIndices.map((idx) => activeSurface[idx])
    const surfaceNodes = segEvents.map((e) => e.seq)
    const sourceEventSeqs = [...surfaceNodes].sort((a, b) => a - b)
    const ranges = segEvents.map((e) => positionalSeqRange(e))
    const displayStartSeq = Math.min(...ranges.map((r) => r[0]))
    const displayEndSeq = Math.max(...ranges.map((r) => r[1]))
    const rawChars = segEvents.reduce((sum, e) => sum + getEventCharLength(e), 0)
    const reasoningChars = segEvents.reduce(
      (sum, e) => sum + (e.type === 'assistant/message' ? extractAssistantReasoningText(e).length : 0),
      0
    )
    const isNoiseOnly = segEvents.every(
      (e) => isMachineNoiseUserEvent(e) || isWakeUserEvent(e, config.ignoreSourceKinds)
    )
    const isProcessOnly = isNoiseOnly || !hasDialogueContent(segEvents, config)

    segments.push({
      kind: 'prune',
      startIdx,
      endIdx,
      surfaceStartIdx: startIdx,
      surfaceEndIdx: endIdx,
      startSeq: segEvents[0].seq,
      endSeq: segEvents[segEvents.length - 1].seq,
      displayStartSeq,
      displayEndSeq,
      surfaceNodes,
      sourceEventSeqs,
      nodeCount: segEvents.length,
      rawChars,
      reasoningChars,
      isNoiseOnly,
      isProcessOnly,
      events: segEvents,
    })
  }

  return {
    ok: true,
    reason: 'ready',
    openTurnStartSeq,
    segments,
    totalNodes: deletableIndices.length,
    totalRawChars: segments.reduce((sum, s) => sum + s.rawChars, 0),
    totalReasoningChars: segments.reduce((sum, s) => sum + s.reasoningChars, 0),
    autoExpandedSeqs: autoExpandedSeqs.sort((a, b) => a - b),
    skippedLockedSeqs,
    staleSeqs,
  }
}

