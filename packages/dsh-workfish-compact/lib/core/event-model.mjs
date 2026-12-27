// event-model.mjs — DSH 表面事件字段读取、思考链与文本提取、活跃 surface 投影

export const SURFACE_TYPES = Object.freeze(
  new Set([
    'system/message',
    'developer/message',
    'user/message',
    'assistant/message',
    'tool/result',
  ])
)


export function isSurfaceEvent(event) {
  return Boolean(event && SURFACE_TYPES.has(event.type) && event.surfaceOp !== undefined)
}

export function messageRecordOf(event) {
  if (!event || typeof event !== 'object') return event
  if (event.data && typeof event.data === 'object') {
    if (event.type !== 'user/message' && event.data.message && typeof event.data.message === 'object') {
      return event.data.message
    }
    return event.data
  }
  if (event.message && typeof event.message === 'object') {
    return event.message
  }
  return event
}

function sourceOf(event) {
  return messageRecordOf(event)?.source ?? event?.data?.source ?? event?.source ?? null
}

export function contentOf(event) {
  const rec = messageRecordOf(event)
  if (rec && typeof rec === 'object' && rec.content !== undefined) {
    return rec.content
  }
  return event?.data?.content ?? event?.content
}

function toolCallCount(event) {
  if (!event || event.type !== 'assistant/message') return 0
  const content = contentOf(event)
  if (!Array.isArray(content)) return 0
  let count = 0
  for (const part of content) {
    if (part && (part.type === 'tool-call' || part.type === 'tool_use')) {
      count += 1
    }
  }
  return count
}

function hasToolCall(event) {
  return toolCallCount(event) > 0
}


function isReasoningPart(part) {
  return Boolean(
    part &&
      typeof part === 'object' &&
      (part.type === 'reasoning' ||
        part.type === 'thinking' ||
        part.type === 'redacted_thinking')
  )
}

export function extractAssistantReasoningText(event) {
  if (!event || event.type !== 'assistant/message') return ''
  const payload = contentOf(event)
  if (!Array.isArray(payload)) return ''
  return payload
    .map((part) => {
      if (!isReasoningPart(part)) return ''
      if (typeof part.text === 'string') return part.text
      if (typeof part.thinking === 'string') return part.thinking
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function extractToolCallIds(event) {
  if (!event || event.type !== 'assistant/message') return []
  const content = contentOf(event)
  if (!Array.isArray(content)) return []
  const ids = []
  for (const part of content) {
    if (part && (part.type === 'tool-call' || part.type === 'tool_use')) {
      const id =
        typeof part.id === 'string'
          ? part.id
          : typeof part.toolCallId === 'string'
            ? part.toolCallId
            : ''
      ids.push(id)
    }
  }
  return ids
}

export function extractEventText(event) {
  if (!event) return ''
  const rec = messageRecordOf(event)
  const candidates = [rec, event.data, event].filter((x) => x && typeof x === 'object')

  let payload
  for (const src of candidates) {
    if (src.content !== undefined) {
      payload = src.content
      break
    }
    if (src.text !== undefined) {
      payload = src.text
      break
    }
    if (src.result !== undefined) {
      payload = src.result
      break
    }
    if (src.output !== undefined) {
      payload = src.output
      break
    }
  }

  if (typeof payload === 'string') {
    return payload
  }
  if (Array.isArray(payload)) {
    return payload
      .map((part) => {
        if (typeof part === 'string') return part
        if (isReasoningPart(part)) return ''
        if (part && (part.type === 'tool-call' || part.type === 'tool_use')) {
          const argText =
            typeof part.arguments === 'string'
              ? part.arguments
              : JSON.stringify(part.input ?? part.arguments ?? '')
          return `${part.name ?? ''}(${argText})`
        }
        if (part && typeof part.text === 'string') return part.text
        if (part && typeof part.content === 'string') return part.content
        try {
          return JSON.stringify(part)
        } catch {
          return ''
        }
      })
      .filter(Boolean)
      .join('\n')
  }
  if (payload && typeof payload === 'object') {
    try {
      return JSON.stringify(payload)
    } catch {
      return ''
    }
  }
  return ''
}

function extractAssistantText(event) {
  if (!event) return ''
  const payload = contentOf(event)
  if (typeof payload === 'string') return payload
  if (Array.isArray(payload)) {
    return payload
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && (part.type === 'text' || !part.type) && typeof part.text === 'string') {
          return part.text
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return extractEventText(event)
}

export function getEventCharLength(event) {
  return extractEventText(event).length
}

export const FAST_SURFACE_NODES_SYMBOL = Symbol.for('dsh.compact.fastSurfaceNodes')

/**
 * 过滤并按 seq 升序排序事件数组，同时透传 `FAST_SURFACE_NODES_SYMBOL` 权威表面序标记，
 * 避免下游浅拷贝丢失快路径宿主 `surface.nodes` 顺序。
 */
export function sortEventsPreservingSurface(events = []) {
  const arr = Array.isArray(events) ? events : []
  const sorted = arr
    .filter((e) => e && typeof e.seq === 'number')
    .sort((a, b) => a.seq - b.seq)
  const precomputed = arr?.[FAST_SURFACE_NODES_SYMBOL]
  if (Array.isArray(precomputed)) {
    Object.defineProperty(sorted, FAST_SURFACE_NODES_SYMBOL, {
      value: precomputed,
      enumerable: false,
      configurable: true,
    })
  }
  return sorted
}

/**
 * 严格按 DSH `foldSurface` 原位替换语义计算活跃 surface 节点序列（保持 surface 顺序）。
 * 若输入为 `buildFastSessionEventView` 构造的快路径视图（附带宿主权威 `session.surface.nodes` 顺序），
 * 直接按权威顺序 O(N_surface) 投影，彻底避免丢失被替换旧节点导致的乱序或静默删活节点。
 */
export function getActiveSurfaceEvents(events = []) {
  const precomputedNodes = events?.[FAST_SURFACE_NODES_SYMBOL]
  if (Array.isArray(precomputedNodes)) {
    const bySeq = new Map()
    for (const ev of events) {
      if (ev && typeof ev.seq === 'number' && !bySeq.has(ev.seq)) {
        bySeq.set(ev.seq, ev)
      }
    }
    const projected = []
    for (const seq of precomputedNodes) {
      const ev = bySeq.get(seq)
      if (ev && isSurfaceEvent(ev)) {
        projected.push(ev)
      }
    }
    if (projected.length === precomputedNodes.length) {
      return projected
    }
  }

  const sorted = [...events]
    .filter((e) => e && typeof e.seq === 'number')
    .sort((a, b) => a.seq - b.seq)

  let surface = []

  for (const event of sorted) {
    if (!isSurfaceEvent(event)) continue

    if (event.surfaceOp?.op === 'replace') {
      const { startSeq, endSeq } = event.surfaceOp
      if (typeof startSeq === 'number' && typeof endSeq === 'number') {
        const startIdx = surface.findIndex((n) => n.seq === startSeq)
        const endIdx = surface.findIndex((n) => n.seq === endSeq)
        if (startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx) {
          surface.splice(startIdx, endIdx - startIdx + 1, event)
          continue
        }
        surface = surface.filter((n) => n.seq < startSeq || n.seq > endSeq)
      }
    }
    surface.push(event)
  }

  return surface
}


export function toolResultCallIdOf(event) {
  const rec = messageRecordOf(event)
  return String(
    rec?.toolCallId ??
      rec?.callId ??
      rec?.source?.callId ??
      event?.data?.toolCallId ??
      event?.toolCallId ??
      ''
  ).trim()
}


export {
  sourceOf,
  toolCallCount,
  hasToolCall,
  isReasoningPart,
  extractToolCallIds,
  extractAssistantText,
}
