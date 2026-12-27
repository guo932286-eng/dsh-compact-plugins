// recall.mjs — 按 seq 区间或关键词只读回查原始历史对话

import { normalizeConfig } from "../contracts/config-normalize.mjs"
import {
  extractAssistantText,
  extractEventText,
  hasToolCall,
  isSurfaceEvent,
} from "./event-model.mjs"
import { clampText, formatTimePlus8, redactSensitiveText, sanitizeTranscriptText } from "./redact.mjs"
import {
  isAnyTombstone,
  isDropCarrier,
  isMachineNoiseUserEvent,
  isToolUpdateDeveloperEvent,
  isWakeUserEvent,
} from "./rules.mjs"

export function recallRawEvents(events = [], options = {}) {
  const {
    startSeq,
    endSeq,
    query = '',
    includeTools = false,
    maxChars,
    config: rawConfig = {},
  } = options
  const config = normalizeConfig(rawConfig)
  const userLabel = config.userName || '对方'
  const assistantLabel = config.assistantName || '我'
  const isSingleToolPinpoint =
    Number.isFinite(startSeq) &&
    Number.isFinite(endSeq) &&
    Math.floor(startSeq) === Math.floor(endSeq) &&
    Boolean(includeTools)
  const maxBudgetCap = isSingleToolPinpoint ? 32000 : 12000
  const budget = Math.max(
    500,
    Math.min(maxBudgetCap, Number.isFinite(maxChars) ? Math.floor(maxChars) : isSingleToolPinpoint ? 12000 : 6000)
  )
  const sorted = (Array.isArray(events) ? events : [])
    .filter((e) => e && typeof e.seq === 'number')
    .sort((a, b) => a.seq - b.seq)

  const hasRange = Number.isFinite(startSeq) && Number.isFinite(endSeq)
  const trimmedQuery = typeof query === 'string' ? query.trim() : ''

  if (!hasRange && !trimmedQuery) {
    return {
      ok: false,
      mode: 'invalid',
      error: '请提供 startSeq 与 endSeq，或提供 query 关键词进行检索。',
      text: '',
      matchedCount: 0,
      truncated: false,
      items: [],
    }
  }

  if (!hasRange && trimmedQuery) {
    const qLower = trimmedQuery.toLowerCase()
    const hits = []
    for (const ev of sorted) {
      if (!isSurfaceEvent(ev)) continue
      if (isAnyTombstone(ev) || isDropCarrier(ev)) continue
      if (ev.type === 'system/message') continue
      if (ev.type === 'user/message') {
        if (isMachineNoiseUserEvent(ev) || isWakeUserEvent(ev, config.ignoreSourceKinds)) continue
      }
      if (ev.type === 'tool/result' && !includeTools) continue
      const text =
        ev.type === 'assistant/message'
          ? sanitizeTranscriptText(extractAssistantText(ev))
          : sanitizeTranscriptText(extractEventText(ev))
      if (!text || !text.toLowerCase().includes(qLower)) continue
      const role =
        ev.type === 'user/message'
          ? userLabel
          : ev.type === 'assistant/message'
            ? assistantLabel
            : ev.type === 'tool/result'
              ? '工具返回'
              : '备忘'
      const timeTag = formatTimePlus8(ev.time)
      hits.push({
        seq: ev.seq,
        time: timeTag,
        role,
        snippet: clampText(text, 220),
      })
    }

    const shown = hits.slice(-15)
    const lines = shown.map(
      (h) => `- [#${h.seq}${h.time ? ` ${h.time}` : ''}] ${h.role}：${h.snippet}`
    )
    const header =
      hits.length > 0
        ? `[原话检索「${trimmedQuery}」：共命中 ${hits.length} 条${hits.length > shown.length ? `，展示最近 ${shown.length} 条` : ''}；可用 startSeq/endSeq 回查上下文]`
        : `[原话检索「${trimmedQuery}」：未在历史原话中找到匹配记录]`
    return {
      ok: true,
      mode: 'search',
      query: trimmedQuery,
      matchedCount: hits.length,
      truncated: hits.length > shown.length,
      items: shown,
      text: clampText([header, ...lines].join('\n'), budget),
    }
  }

  const lo = Math.min(Math.floor(startSeq), Math.floor(endSeq))
  const hi = Math.max(Math.floor(startSeq), Math.floor(endSeq))
  const lines = []
  const items = []
  let pendingTools = 0
  let matchedCount = 0
  let lastIncludedSeq = lo

  const flushTools = () => {
    if (pendingTools > 0) {
      lines.push(`[工具调用返回 ×${pendingTools}，如需查看摘要请传 includeTools=true]`)
      pendingTools = 0
    }
  }

  for (const ev of sorted) {
    if (ev.seq < lo || ev.seq > hi) continue
    if (!isSurfaceEvent(ev)) continue
    if (isAnyTombstone(ev) || isDropCarrier(ev)) continue
    if (ev.type === 'system/message') continue

    const timeTag = formatTimePlus8(ev.time)
    const prefix = `[#${ev.seq}${timeTag ? ` ${timeTag}` : ''}] `

    if (ev.type === 'tool/result') {
      if (!includeTools) {
        pendingTools += 1
        continue
      }
      // 单条工具定点回读（观察遮蔽指针）：仅做凭据脱敏，绝不折叠代码块/压平换行/替换 JSON 结构，保证无损回读
      const rawToolText = extractEventText(ev)
      const txt = isSingleToolPinpoint
        ? redactSensitiveText(rawToolText).trim()
        : sanitizeTranscriptText(rawToolText)
      if (!txt) continue
      matchedCount += 1
      const toolLimit = isSingleToolPinpoint ? Math.max(400, budget - 200) : 400
      const clamped = clampText(txt, toolLimit)
      lines.push(`${prefix}工具返回：${clamped}`)
      items.push({ seq: ev.seq, time: timeTag, role: '工具返回', text: clamped })
      continue
    }

    if (ev.type === 'user/message') {
      if (isMachineNoiseUserEvent(ev) || isWakeUserEvent(ev, config.ignoreSourceKinds)) continue
      const txt = sanitizeTranscriptText(extractEventText(ev))
      if (!txt) continue
      flushTools()
      matchedCount += 1
      const clamped = clampText(txt, 2400)
      lines.push(`${prefix}${userLabel}：${clamped}`)
      items.push({ seq: ev.seq, time: timeTag, role: userLabel, text: clamped })
    } else if (ev.type === 'assistant/message') {
      const txt = sanitizeTranscriptText(extractAssistantText(ev))
      if (!txt) {
        if (hasToolCall(ev)) {
          flushTools()
          matchedCount += 1
          lines.push(`${prefix}${assistantLabel}：[调用了工具]`)
          items.push({ seq: ev.seq, time: timeTag, role: assistantLabel, text: '[调用了工具]' })
        }
        continue
      }
      flushTools()
      matchedCount += 1
      const clamped = clampText(txt, 1600)
      lines.push(`${prefix}${assistantLabel}：${clamped}`)
      items.push({ seq: ev.seq, time: timeTag, role: assistantLabel, text: clamped })
    } else if (ev.type === 'developer/message') {
      if (isToolUpdateDeveloperEvent(ev)) continue
      const txt = sanitizeTranscriptText(extractEventText(ev))
      if (!txt) continue
      flushTools()
      matchedCount += 1
      const clamped = clampText(txt, 400)
      lines.push(`${prefix}备忘：${clamped}`)
      items.push({ seq: ev.seq, time: timeTag, role: '备忘', text: clamped })
    }
  }
  flushTools()

  const header = `[原话只读回查 seq ${lo}-${hi} · 共 ${matchedCount} 条（不改动当前上下文）]`
  const outLines = [header]
  let used = header.length
  let truncated = false
  for (const line of lines) {
    if (used + 1 + line.length > budget && outLines.length > 1) {
      truncated = true
      break
    }
    outLines.push(line)
    used += 1 + line.length
    const m = line.match(/^\[#(\d+)/)
    if (m) lastIncludedSeq = Number(m[1])
  }
  if (truncated) {
    outLines.push(
      `…（已达 ${budget} 字上限，截断至 seq ${lastIncludedSeq}；可传 startSeq=${lastIncludedSeq + 1}, endSeq=${hi} 续读）`
    )
  } else if (matchedCount === 0) {
    outLines.push('（该 seq 区间内没有可显示的非噪音原始对话记录）')
  }

  return {
    ok: true,
    mode: 'range',
    startSeq: lo,
    endSeq: hi,
    matchedCount,
    truncated,
    lastIncludedSeq,
    items,
    text: outLines.join('\n'),
  }
}

