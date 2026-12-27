/**
 * observation-masking.mjs —— 0-Token 观察遮蔽（对齐 JetBrains Observation Masking + DSH @deepseek-ai/dsh-compaction-tool-result-pruner）
 *
 * 严格遵循 v3.6 源码实测硬护栏：
 * 1. 仅在到达压缩高水位线或摘要前批处理触发（严禁逐轮滑窗击穿前缀 KV 缓存）；
 * 2. 替换载体必须保持 type: 'tool/result' 与原 callId / toolCallId / event.data（严禁替成 user/message）；
 * 3. 应用时必须紧邻其前同步写入 log-only 的 compaction/prune 影子计费事件；
 * 4. 绝不动 keepRecentTurns 保留窗口、pinnedSeqs 钉住区间、近期报错槽与真人对话原话。
 */

import {
  contentOf,
  extractEventText,
  getActiveSurfaceEvents,
  messageRecordOf,
  toolResultCallIdOf,
} from './event-model.mjs'
import { redactSensitiveText } from './redact.mjs'
import {
  computeCutoffSeq,
  isAnyTombstone,
  isDropCarrier,
  isRuntimeContextEvent,
  positionalSeqRange,
} from './rules.mjs'
import { PRESET } from '../contracts/preset.mjs'
import { safeGetService } from '../contracts/host-compat.mjs'

export const MASK_MARKER_PREFIX = '[观察已遮蔽 ·'

export const DEFAULT_MASKABLE_TOOLS = Object.freeze([
  'book_read',
  'my_books',
  'bash',
  'fishbowl_isle_look',
  'web_fetch',
  'web_search',
  'bili_look',
  'bili_watch',
  'bili_sub',
  'kb_read',
  'kb_search',
  'my_kb',
  'her_recall',
  'her_archive',
  'read',
])

const MASKABLE_SET = new Set(DEFAULT_MASKABLE_TOOLS)
const CHARS_PER_TOKEN = 4
const BLOCK_OVERHEAD = 4

export function estimateContentTokens(blocks = []) {
  if (!Array.isArray(blocks)) return 0
  let tokens = 0
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' || block.type === 'reasoning') {
      tokens += Math.ceil(String(block.text || '').length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
    } else if (block.type === 'tool-call') {
      tokens += Math.ceil(String(block.name || '').length / CHARS_PER_TOKEN)
        + Math.ceil(String(block.arguments || '').length / CHARS_PER_TOKEN)
        + BLOCK_OVERHEAD
    } else {
      try {
        tokens += BLOCK_OVERHEAD + Math.ceil(JSON.stringify(block).length / CHARS_PER_TOKEN)
      } catch {
        tokens += BLOCK_OVERHEAD
      }
    }
  }
  return tokens
}

/**
 * 与宿主 @deepseek-ai/dsh-session deriveEventMessage 100% 同口径的消息派生，
 * 确保空 content 的 system/developer/assistant 与 rewind-* 用户标记计为 0 token，防止影子计费漂移。
 */
export function deriveMessageForPricing(session, event) {
  if (!event || typeof event !== 'object') return null
  if (typeof session?.deriveEventMessage === 'function') {
    try {
      return session.deriveEventMessage(event)
    } catch {
      // 回退同口径静态派生
    }
  }
  switch (event.type) {
    case 'user/message': {
      const msg = event.data && typeof event.data === 'object' ? event.data : event
      if (typeof msg?.id === 'string' && msg.id.startsWith('rewind-')) return null
      return msg
    }
    case 'system/message':
    case 'developer/message':
    case 'assistant/message': {
      const msg =
        event.data?.message && typeof event.data.message === 'object'
          ? event.data.message
          : event.data
      if (!Array.isArray(msg?.content) || msg.content.length === 0) return null
      return msg
    }
    case 'tool/result':
      return event.data?.message && typeof event.data.message === 'object'
        ? event.data.message
        : event.data ?? null
    default:
      return null
  }
}

export function estimateMessageTokens(ctx, message) {
  try {
    const meter = safeGetService(ctx, 'tokenMeter')
    if (typeof meter?.estimateMessage === 'function' && message) {
      const est = meter.estimateMessage(message)
      if (Number.isFinite(est) && est >= 0) return Math.round(est)
    }
  } catch {
    /* fallback to fixed-density formula */
  }
  if (!message || typeof message !== 'object') return 0
  const content = Array.isArray(message.content) ? message.content : []
  if (message.role === 'system') {
    let chars = 0
    for (const block of content) {
      const text = block?.type === 'text' ? String(block.text || '').trim() : JSON.stringify(block ?? '')
      if (!text) continue
      if (chars > 0) chars += 2
      chars += text.length
    }
    return chars === 0 ? 0 : Math.ceil(chars / CHARS_PER_TOKEN) + 4
  }
  return estimateContentTokens(content) + 4
}

function summarizeArgsBrief(name, rawArgs) {
  try {
    const obj = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : (rawArgs && typeof rawArgs === 'object' ? rawArgs : null)
    if (!obj) return ''
    let hint = ''
    if (obj.book) {
      hint = `${obj.book}${obj.chapter ? ` ch${obj.chapter}` : ''}${obj.page ? ` p${obj.page}` : ''}`
    } else if (obj.query) {
      hint = String(obj.query)
    } else if (obj.command) {
      hint = String(obj.command)
    } else if (obj.url) {
      hint = String(obj.url)
    } else if (obj.path || obj.file_path) {
      hint = String(obj.path || obj.file_path)
    } else if (obj.action) {
      hint = String(obj.action)
    }
    hint = redactSensitiveText(hint.replace(/\s+/g, ' ').trim())
    return hint.length > 48 ? `${hint.slice(0, 48)}…` : hint
  } catch {
    return ''
  }
}

export function indexToolCalls(events = []) {
  const map = new Map()
  for (const ev of events) {
    if (!ev || ev.type !== 'assistant/message') continue
    const content = contentOf(ev)
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (!part || (part.type !== 'tool-call' && part.type !== 'tool_use')) continue
      const callId = String(part.id ?? part.toolCallId ?? '').trim()
      if (!callId) continue
      const name = String(part.name || 'tool').trim()
      map.set(callId, {
        name,
        argsBrief: summarizeArgsBrief(name, part.arguments ?? part.input),
      })
    }
  }
  return map
}

function buildMaskedText({ toolName, argsBrief, origChars, origSeq, rawText }) {
  const cleaned = redactSensitiveText(
    String(rawText || '')
      .replace(/<system-reminder[\s\S]*?<\/system-reminder>/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  )
  const head = cleaned.slice(0, 320)
  const tail = cleaned.length > 600 ? cleaned.slice(-240) : ''
  const brief = argsBrief ? `(${argsBrief})` : ''
  const line1 = `${MASK_MARKER_PREFIX} ${toolName}${brief} · 原 ${origChars} 字 / seq ${origSeq}；需核对细节可调 ${PRESET.toolName}(action="recall", startSeq=${origSeq}, endSeq=${origSeq}, includeTools=true)]`
  if (!head) return line1
  if (tail) {
    return `${line1}\n头段摘录：${head}…\n尾段摘录：…${tail}`
  }
  return `${line1}\n摘要头：${head}${cleaned.length > 320 ? '…' : ''}`
}

function buildMaskedContent(origContent, meta) {
  const blocks = Array.isArray(origContent) ? origContent : []
  const nonTextBlocks = blocks.filter((b) => b && b.type !== 'text')
  const rawText = blocks
    .filter((b) => b && b.type === 'text')
    .map((b) => String(b.text || ''))
    .join('\n')
  const maskedText = buildMaskedText({ ...meta, rawText })
  return [{ type: 'text', text: maskedText }, ...nonTextBlocks]
}

function measureTextChars(blocks) {
  if (!Array.isArray(blocks)) return 0
  let total = 0
  for (const b of blocks) {
    if (b && b.type === 'text' && typeof b.text === 'string') total += b.text.length
  }
  return total
}

/**
 * 规划 0-Token 观察遮蔽列表（仅扫描 keepRecentTurns 保护线之前）。
 */
export function planObservationMasking(events = [], config = {}, options = {}) {
  const sorted = [...events]
    .filter((e) => e && typeof e.seq === 'number')
    .sort((a, b) => a.seq - b.seq)
  const activeSurface = getActiveSurfaceEvents(sorted)
  if (activeSurface.length === 0) return []

  const pinnedSet =
    options.pinnedSeqs instanceof Set
      ? options.pinnedSeqs
      : new Set(Array.isArray(options.pinnedSeqs) ? options.pinnedSeqs : [])

  const minChars = Math.max(400, Number(options.minChars ?? config.observationMaskMinChars) || 1200)
  const protectRecentErrors = Math.max(0, Number(options.protectRecentErrors ?? 2))

  let cutoffIdx = Number.isInteger(options.cutoffSurfaceIdx) ? options.cutoffSurfaceIdx : activeSurface.length
  if (!Number.isInteger(options.cutoffSurfaceIdx)) {
    const cutoffSeq = computeCutoffSeq(sorted, config.keepRecentTurns ?? 8)
    if (Number.isFinite(cutoffSeq)) {
      const found = activeSurface.findIndex(
        (e) =>
          !isAnyTombstone(e) &&
          (e.surfaceOp?.op !== 'replace' || isDropCarrier(e) || e.type === 'tool/result' || isRuntimeContextEvent(e)) &&
          positionalSeqRange(e)[0] >= cutoffSeq
      )
      if (found !== -1) cutoffIdx = found
    }
  }

  const callMap = indexToolCalls(sorted)
  const extraTools = Array.isArray(options.maskableTools) ? new Set(options.maskableTools) : null

  // 保护保护线之前最近 N 个报错工具结果（防抹掉刚踩的坑）
  const protectedErrorSeqs = new Set()
  if (protectRecentErrors > 0) {
    let errCount = 0
    for (let i = cutoffIdx - 1; i >= 0 && errCount < protectRecentErrors; i -= 1) {
      const ev = activeSurface[i]
      if (ev?.type !== 'tool/result') continue
      const msg = messageRecordOf(ev)
      if (msg?.isError === true) {
        protectedErrorSeqs.add(ev.seq)
        errCount += 1
      }
    }
  }

  const candidates = []
  for (let i = 0; i < cutoffIdx; i += 1) {
    const ev = activeSurface[i]
    if (!ev || ev.type !== 'tool/result') continue
    if (protectedErrorSeqs.has(ev.seq)) continue

    const origSeq = positionalSeqRange(ev)[0]
    if (pinnedSet.has(ev.seq) || pinnedSet.has(origSeq)) continue

    const msg = messageRecordOf(ev)
    if (!msg || typeof msg !== 'object') continue
    const callId = toolResultCallIdOf(ev)
    if (!callId || (msg.role !== undefined && msg.role !== 'tool')) continue
    if (msg.source?.masked === true) continue

    const origContent = Array.isArray(msg.content) ? msg.content : []
    const origText = origContent
      .filter((b) => b && b.type === 'text')
      .map((b) => String(b.text || ''))
      .join('\n')
    if (origText.includes(MASK_MARKER_PREFIX)) continue

    const origChars = measureTextChars(origContent)
    if (origChars < minChars) continue

    const callInfo = callMap.get(callId)
    const toolName = callInfo?.name || 'tool'
    const eligible = callInfo
      ? (MASKABLE_SET.has(toolName) || Boolean(extraTools?.has(toolName)))
      : origChars >= minChars * 2
    if (!eligible) continue

    const maskedContent = buildMaskedContent(origContent, {
      toolName,
      argsBrief: callInfo?.argsBrief || '',
      origChars,
      origSeq,
    })
    const maskedChars = measureTextChars(maskedContent)
    if (origChars - maskedChars < 400) continue

    const nextMessage = {
      ...msg,
      content: maskedContent,
    }
    const hasNestedMessage = Boolean(
      ev.data && typeof ev.data === 'object' && ev.data.message && typeof ev.data.message === 'object'
    )
    const nextData = hasNestedMessage
      ? {
          ...ev.data,
          message: {
            ...ev.data.message,
            content: maskedContent,
          },
        }
      : {
          ...(ev.data && typeof ev.data === 'object' ? ev.data : msg),
          content: maskedContent,
        }

    candidates.push({
      kind: 'mask',
      eventType: 'tool/result',
      targetSeq: ev.seq,
      origSeq,
      callId,
      toolName,
      origChars,
      maskedChars,
      savedChars: origChars - maskedChars,
      event: ev,
      originalMessage: msg,
      nextMessage,
      nextData,
    })
  }

  return candidates
}

export const DEFAULT_IN_TURN_MAX_ITEMS = 20

/**
 * 规划 open turn 内（agent/pre-step, step > 3）的步间 0-Token 观察遮蔽：
 * 仅遮蔽当前 open turn 内距当前步 >= minStepsBehind（默认 3）步的大体积 tool/result，
 * 无 8,192 字上限，单次硬封顶 maxItems（默认 20），绝不改写历史轮前缀。
 */
export function planInTurnObservationMasking(events = [], config = {}, options = {}) {
  const sorted = [...events]
    .filter((e) => e && typeof e.seq === 'number')
    .sort((a, b) => a.seq - b.seq)
  if (sorted.length === 0) return { items: [], inTurnToolChars: 0, openTurnStartSeq: null }

  let openTurnStartSeq = null
  let currentTurn = null
  for (const ev of sorted) {
    if (ev.type === 'turn/start') {
      openTurnStartSeq = ev.seq
      currentTurn = Number.isFinite(ev?.data?.turn) ? ev.data.turn : null
    } else if (ev.type === 'turn/end') {
      openTurnStartSeq = null
      currentTurn = null
    }
  }
  if (openTurnStartSeq === null) {
    return { items: [], inTurnToolChars: 0, openTurnStartSeq: null }
  }

  const currentStep = Number.isFinite(options.currentStep) ? Math.floor(options.currentStep) : 0
  const minStepsBehind = Math.max(
    1,
    Number.isFinite(options.minStepsBehind) ? Math.floor(options.minStepsBehind) : 3
  )
  if (currentStep <= minStepsBehind) {
    return { items: [], inTurnToolChars: 0, openTurnStartSeq }
  }

  const activeSurface = getActiveSurfaceEvents(sorted)
  const inTurnEvents = activeSurface.filter((ev) => ev && ev.seq > openTurnStartSeq)
  if (inTurnEvents.length === 0) {
    return { items: [], inTurnToolChars: 0, openTurnStartSeq }
  }

  let inTurnToolChars = 0
  for (const ev of inTurnEvents) {
    if (ev.type !== 'tool/result') continue
    const msg = messageRecordOf(ev)
    inTurnToolChars += measureTextChars(Array.isArray(msg?.content) ? msg.content : [])
  }

  const pinnedSet =
    options.pinnedSeqs instanceof Set
      ? options.pinnedSeqs
      : new Set(Array.isArray(options.pinnedSeqs) ? options.pinnedSeqs : [])
  const minChars = Math.max(400, Number(options.minChars ?? config.observationMaskMinChars) || 1200)
  const protectRecentErrors = Math.max(0, Number(options.protectRecentErrors ?? 2))
  const maxItems = Math.max(
    1,
    Number.isFinite(options.maxItems) ? Math.floor(options.maxItems) : DEFAULT_IN_TURN_MAX_ITEMS
  )
  const callMap = indexToolCalls(inTurnEvents)
  const extraTools = Array.isArray(options.maskableTools) ? new Set(options.maskableTools) : null
  const maxEligibleStep = currentStep - minStepsBehind

  const protectedErrorSeqs = new Set()
  if (protectRecentErrors > 0) {
    let errCount = 0
    for (let i = inTurnEvents.length - 1; i >= 0 && errCount < protectRecentErrors; i -= 1) {
      const ev = inTurnEvents[i]
      if (ev?.type !== 'tool/result') continue
      const msg = messageRecordOf(ev)
      if (msg?.isError === true) {
        protectedErrorSeqs.add(ev.seq)
        errCount += 1
      }
    }
  }

  const items = []
  let inferredStep = 0
  for (const ev of inTurnEvents) {
    if (items.length >= maxItems) break
    if (ev.type === 'assistant/message') {
      const evStep = Number.isFinite(ev?.data?.step) ? ev.data.step : inferredStep + 1
      inferredStep = Math.max(inferredStep, evStep)
      continue
    }
    if (ev.type !== 'tool/result') continue
    const evTurn = Number.isFinite(ev?.data?.turn) ? ev.data.turn : currentTurn
    if (currentTurn !== null && evTurn !== null && evTurn !== currentTurn) continue
    const evStep = Number.isFinite(ev?.data?.step) ? ev.data.step : inferredStep
    if (!Number.isFinite(evStep) || evStep > maxEligibleStep) continue
    if (protectedErrorSeqs.has(ev.seq)) continue

    const origSeq = positionalSeqRange(ev)[0]
    if (pinnedSet.has(ev.seq) || pinnedSet.has(origSeq)) continue

    const msg = messageRecordOf(ev)
    if (!msg || typeof msg !== 'object') continue
    const callId = toolResultCallIdOf(ev)
    if (!callId || (msg.role !== undefined && msg.role !== 'tool')) continue
    if (msg.source?.masked === true) continue

    const origContent = Array.isArray(msg.content) ? msg.content : []
    const origText = origContent
      .filter((b) => b && b.type === 'text')
      .map((b) => String(b.text || ''))
      .join('\n')
    if (origText.includes(MASK_MARKER_PREFIX)) continue

    const origChars = measureTextChars(origContent)
    if (origChars < minChars) continue

    const callInfo = callMap.get(callId)
    const toolName = callInfo?.name || 'tool'
    const eligible = callInfo
      ? (MASKABLE_SET.has(toolName) || Boolean(extraTools?.has(toolName)) || origChars >= minChars * 2)
      : origChars >= minChars * 2
    if (!eligible) continue

    const maskedContent = buildMaskedContent(origContent, {
      toolName,
      argsBrief: callInfo?.argsBrief || '',
      origChars,
      origSeq,
    })
    const maskedChars = measureTextChars(maskedContent)
    if (origChars - maskedChars < 400) continue

    const nextMessage = { ...msg, content: maskedContent }
    const hasNestedMessage = Boolean(
      ev.data && typeof ev.data === 'object' && ev.data.message && typeof ev.data.message === 'object'
    )
    const nextData = hasNestedMessage
      ? {
          ...ev.data,
          message: {
            ...ev.data.message,
            content: maskedContent,
          },
        }
      : {
          ...(ev.data && typeof ev.data === 'object' ? ev.data : msg),
          content: maskedContent,
        }

    items.push({
      kind: 'mask',
      eventType: 'tool/result',
      targetSeq: ev.seq,
      origSeq,
      step: evStep,
      callId,
      toolName,
      origChars,
      maskedChars,
      savedChars: origChars - maskedChars,
      event: ev,
      originalMessage: msg,
      nextMessage,
      nextData,
    })
  }

  return { items, inTurnToolChars, openTurnStartSeq }
}
