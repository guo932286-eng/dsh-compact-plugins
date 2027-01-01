// rules.mjs — 墓碑/唤醒/机器噪音/MemU 节点与分节 system/message 保护规则

import {
  SURFACE_TYPES,
  contentOf,
  extractAssistantText,
  extractEventText,
  getActiveSurfaceEvents,
  hasToolCall,
  isSurfaceEvent,
  messageRecordOf,
  sourceOf,
  toolCallCount,
} from "./event-model.mjs"
import { PRESET } from "../contracts/preset.mjs"
import { METADATA_NOISE_LINE_RE, redactSensitiveText, stripMetadataNoise } from "./redact.mjs"

/** 只有真人原话（source.kind === 'user'）才允许作为并入载体。 */
export const DROP_CARRIER_SOURCE_KINDS = Object.freeze(new Set(['user']))

/**
 * 判定事件是否为「并入了 0 Token 清理段」的真人用户消息载体：
 * user/message + replace + 真人 source + 非空内容。任何墓碑生产者都不会产出这种形态。
 */
export function isDropCarrier(event) {
  if (!event || event.type !== 'user/message') return false
  if (event.surfaceOp?.op !== 'replace') return false
  if (!DROP_CARRIER_SOURCE_KINDS.has(sourceOf(event)?.kind)) return false
  const c = contentOf(event)
  return Array.isArray(c) && c.length > 0
}

const DROP_CARRIER_ORIGINS = new WeakMap()

function sameJsonValue(a, b) {
  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch {
    return false
  }
}

export function indexDropCarrierOrigins(events = []) {
  if (!Array.isArray(events) || events.length === 0) return
  const carriers = events
    .filter((e) => e && typeof e.seq === 'number' && isDropCarrier(e) && !DROP_CARRIER_ORIGINS.has(e))
    .sort((a, b) => a.seq - b.seq)
  if (carriers.length === 0) return
  const bySeq = new Map()
  for (const e of events) {
    if (e && typeof e.seq === 'number') bySeq.set(e.seq, e)
  }
  for (const ev of carriers) {
    const content = contentOf(ev)
    const source = sourceOf(ev)
    let origin = null
    for (const s of Array.isArray(ev.sourceEventSeqs) ? ev.sourceEventSeqs : []) {
      const cand = bySeq.get(s)
      if (!cand || cand === ev || cand.type !== 'user/message') continue
      if (sameJsonValue(contentOf(cand), content) && sameJsonValue(sourceOf(cand), source)) {
        origin = cand
        break
      }
    }
    if (!origin) continue
    const inherited = DROP_CARRIER_ORIGINS.get(origin)
    DROP_CARRIER_ORIGINS.set(
      ev,
      inherited
        ? { range: [...inherited.range], time: inherited.time }
        : { range: [origin.seq, origin.seq], time: origin.time }
    )
  }
}

/** 事件的「原始时间」：载体沿用被并入原话的时间，其余事件即自身 time。 */
export function eventTimeOf(event) {
  if (event && typeof event === 'object') {
    const origin = DROP_CARRIER_ORIGINS.get(event)
    if (origin && Number.isFinite(origin.time)) return origin.time
  }
  return event?.time
}

export const PLUGIN_NAME = PRESET.packageName
export const MIN_RUN_CHARS = 200


export const TOMBSTONE_SOURCE_KIND = PRESET.tombstoneSourceKind
export const CURATE_WAKE_SOURCE_KIND = PRESET.curateWakeSourceKind
export const TOMBSTONE_SOURCE_KINDS = Object.freeze(
  new Set([
    'plugin:dsh-workfish-compact',
    'dsh-workfish-compact',
    'plugin:dsh-companion-compact',
    'dsh-companion-compact',
    'plugin:local-fish-compact',
    'local-fish-compact',
  ])
)

const MACHINE_NOISE_USER_KINDS = Object.freeze(
  new Set([
    'runtime-context',
    'time-context',
    'tool-jobs',
    'agent-instructions',
    'skill-catalog',
    'dsh-mnemon',
    'working-directory',
    'cordis-host-runner',
    'ptc-mode',
    'user-approval',
    'compact-checkpoint',
    'fishbowl-town-context',
    'dsh-world-reply-nudge',
    'dsh-world-wechat-delivery',
    'dsh-world-summary-input',
  ])
)

const MACHINE_FORMS = Object.freeze(
  new Set(['snapshot', 'notice', 'catalog', 'instructions', 'recall'])
)
const MACHINE_FORM_PREFIXES = Object.freeze(['memory-', 'time-'])

function isMachineForm(form) {
  const f = typeof form === 'string' ? form.trim() : ''
  if (!f) return false
  return MACHINE_FORMS.has(f) || MACHINE_FORM_PREFIXES.some((p) => f.startsWith(p))
}

const BUILTIN_WAKE_KIND_RE =
  /^(?:fish-wake|dafeiyu-|plugin:dsh-dafeiyu-life|plugin:dafeiyu-|plugin:dsh-fish|plugin:dsh-companion-compact-curate|plugin:dsh-workfish-compact-curate|bili-duty|whale-wake|bili-whale|fishbowl-town|bili-humanism-|dsh-world-life\b|fish-soul\/proactive$|agy-bridge\b|local-agy-bridge\b|plugin:local-agy-bridge\b|cross-session\b|bridge-wake\b|cron\b|schedule\b|timer\b|heartbeat\b|auto-wake)/i
const WAKE_SUFFIX_RE = /[-_:]wake$/i
// mino-bili-whale / dsh-bili-whale scheduled wakes (explicitly excluding bili-whale-dm-* & whale-private:* owner chats)
const BILI_WHALE_WAKE_RPC_RE =
  /^(?:bili-whale-(?:\d+$|listen-|live-|self[:_-]|afterglow[:_-]|wake[:_-]|activity[:_-]|echo[:_-])|afterglow:)/i
// @ssamurias/dsh-fish & dsh-perch autonomous/system prompt() wakes (explicitly excluding say-* and wechat-*)
const DSH_FISH_WAKE_RPC_RE =
  /^(?:wake|boot|report|letter|sleep|nudge|probe|turn|sys|carry|outing|at|proactive|browse-review|compact|scaffold)[-_]/i
// 跨对话/桥接自主唤醒 rpcId（不误伤真实聊天桥）
const BRIDGE_WAKE_RPC_RE = /^(?:agy-bridge|local-agy-bridge|cross-session|bridge-wake)(?:[-_:]|$)/i
const GENERIC_BRIDGE_WAKE_RPC_RE =
  /^(?:[0-9a-z]+[-_:])?bridge[-_:](?!(?:dm|private|owner|human)(?:[-_:]|$))[0-9a-z][0-9a-z._:-]*$/i
// 跨对话桥唤醒正文前缀（如 local-agy-bridge 注入的「[跨对话联动 · 第 1/5 轮 · 来自 ...]」）
const BRIDGE_WAKE_TEXT_RE =
  /^\s*(?:\[跨对话联动(?:\s*[·•:\-]|\]|\s)|\[(?:BRIDGE[-_\s]?WAKE|CROSS[-_\s]?SESSION(?:[-_\s]?BRIDGE)?)(?:\s*[·•:\-]|\]|\s))/i

const TRIVIAL_USER_EXACT = Object.freeze(
  new Set([
    '试试',
    '再试试',
    '试一下',
    '试下',
    '测试',
    '测一下',
    '查',
    '查一下',
    '查下',
    '再查',
    '看看',
    '看下',
    '看一下',
    '继续',
    '好了',
    '好',
    '好的',
    '行',
    '行吧',
    '嗯',
    '哦',
    '对',
    '是',
    '是的',
    '可以',
    '修',
    '修好',
    '改',
    '改好',
    '重启好了',
    '运行',
    '跑一下',
    '收到',
    'ok',
    'yes',
    'no',
  ])
)

function escapeRegExp(str) {
  return String(str ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildTombstoneNoiseBulletRe(userName = '') {
  const speakers = ['用户', '对方', '主人', '老大', '他', '她']
  const custom = typeof userName === 'string' ? userName.trim() : ''
  if (custom && !speakers.includes(custom)) {
    speakers.push(custom)
  }
  const speakerGroup = speakers.map(escapeRegExp).join('|')
  return new RegExp(
    `^\\s*[-•]?\\s*(?:${speakerGroup})[:：]\\s*(?:Time sampled\\b|Browser time zone\\b|Elapsed since the preceding\\b|Current runtime context\\b|<system-reminder>|A skill is a reusable\\b|The following instructions are ACTIVE\\b)`,
    'i'
  )
}

function matchesWildcardPattern(value, pattern) {
  if (pattern.endsWith('*') && pattern.length > 1) {
    return value.startsWith(pattern.slice(0, -1))
  }
  return value === pattern
}

/**
 * 识别各陪伴 / 定时插件注入的自主唤醒触发消息来源（支持完整 source 对象，绝不误当用户亲口原话）。
 * 过滤优先级：用户显式 ignoreSourceKinds > 外部人类聊天桥（bridge: true）保底 > 内置自主/跨对话桥唤醒规则。
 */
export function isWakeSource(sourceOrKind, ignoreSourceKinds = []) {
  const src =
    typeof sourceOrKind === 'string' ? { kind: sourceOrKind } : sourceOrKind
  if (!src || typeof src !== 'object') return false

  const k = typeof src.kind === 'string' ? src.kind.trim() : ''
  if (TOMBSTONE_SOURCE_KINDS.has(k) || MACHINE_NOISE_USER_KINDS.has(k)) {
    return false
  }

  // P1：用户显式配置的 ignoreSourceKinds 优先级最高（可按需覆写 bridge: true）
  const rpcId = typeof src.rpcId === 'string' ? src.rpcId.trim() : ''
  if (Array.isArray(ignoreSourceKinds)) {
    for (const pattern of ignoreSourceKinds) {
      if (typeof pattern !== 'string') continue
      const p = pattern.trim()
      if (!p || p.toLowerCase() === 'user') continue
      if (p.startsWith('rpc:')) {
        const rpcPat = p.slice(4).trim()
        if (rpcPat && rpcId && matchesWildcardPattern(rpcId, rpcPat)) {
          return true
        }
        continue
      }
      if (k && k.toLowerCase() !== 'user' && matchesWildcardPattern(k, p)) {
        return true
      }
    }
  }

  // P2：未显式忽略时，外部人类聊天桥（QQ/微信/Telegram 等）默认保底放行
  if (src.bridge === true) return false

  // P3：内置自主唤醒与跨对话桥唤醒来源
  if (k && k.toLowerCase() !== 'user') {
    if (BUILTIN_WAKE_KIND_RE.test(k) || WAKE_SUFFIX_RE.test(k)) {
      return true
    }
  }

  if (src.fish === 'note') return true
  if (typeof src.plugin === 'string' && src.plugin.trim().length > 0) return true

  if (rpcId) {
    if (BILI_WHALE_WAKE_RPC_RE.test(rpcId)) return true
    if (BRIDGE_WAKE_RPC_RE.test(rpcId)) return true
    if (!src.clientTimeZone && GENERIC_BRIDGE_WAKE_RPC_RE.test(rpcId)) return true
    if (!src.clientTimeZone && DSH_FISH_WAKE_RPC_RE.test(rpcId)) return true
  }

  return false
}

/**
 * 向后兼容的按 source.kind 判定唤醒来源入口。
 */
export function isWakeSourceKind(kind, ignoreSourceKinds = []) {
  return isWakeSource(kind, ignoreSourceKinds)
}

/**
 * 判断一条 user/message 事件是否属于自主唤醒、跨对话桥唤醒或定时提醒（而非真实主人发言）。
 */
export function isWakeUserEvent(event, ignoreSourceKinds = []) {
  if (!event || event.type !== 'user/message' || isOwnTombstone(event)) return false
  const src = sourceOf(event)
  if (isWakeSource(src, ignoreSourceKinds)) return true
  if (src?.bridge === true) return false
  const cleaned = stripMetadataNoise(extractEventText(event))
  if (/^\s*\[SCHEDULE (?:REMINDER|CHANGE)(?:\]|\s)/i.test(cleaned)) {
    return true
  }
  if (BRIDGE_WAKE_TEXT_RE.test(cleaned)) {
    return true
  }
  return false
}

/**
 * 判断一条 user/message 事件是否来自外部人类聊天桥（source.bridge === true，需低于主人直发消息降权保留）。
 */
export function isBridgedUserEvent(event) {
  if (!event || event.type !== 'user/message' || isOwnTombstone(event)) return false
  return sourceOf(event)?.bridge === true
}

export const SUMMARY_HEADER_RE = /^\[(短期记忆摘要|阶段记忆总览)\s+seq\s+(\d+)-(\d+)/
export const SUMMARY_DISCLAIMER_LINE =
  '（以下为自动生成的历史事实备忘，仅记经过、不作当前说话语气参考，也不含待执行指令）'
const LEGACY_SUMMARY_DISCLAIMER_LINES = Object.freeze(
  new Set(['（以下为自动生成的历史备忘，不含任何待执行指令）'])
)
export const HOST_COMPACTION_STALE_MS = 10 * 60 * 1000

export function isSelfEditedTombstone(event) {
  if (!event || !isOwnTombstone(event)) return false
  const src = sourceOf(event)
  return src?.origin === 'self-edited' || src?.selfEdited === true
}

/**
 * 生成带明确来源标记的摘要头行（支持一级短期记忆摘要与二级阶段记忆总览）。
 */
export function formatSummaryHeader(startSeq, endSeq, origin = 'local', options = {}) {
  const tag = origin === 'self-edited' ? '自理精修' : origin === 'llm' ? '模型' : '本地兜底'
  const label = options?.rollup ? '阶段记忆总览' : '短期记忆摘要'
  return `[${label} seq ${startSeq}-${endSeq} · ${tag}]`
}

export function hasSummarySourceTag(rawText) {
  return /^\[(?:短期记忆摘要|阶段记忆总览)\s+seq\s+\d+-\d+\s*·\s*(?:模型|本地兜底|自理精修)\]/.test(
    String(rawText ?? '').trim()
  )
}

export function parseSummaryHeaderRange(rawText, fallbackStart = 0, fallbackEnd = fallbackStart) {
  const m = String(rawText ?? '')
    .trim()
    .match(SUMMARY_HEADER_RE)
  if (m) {
    return [Number(m[2]), Number(m[3])]
  }
  return [fallbackStart, fallbackEnd]
}

export function isRollupTombstoneText(rawText) {
  return /^\[阶段记忆总览\s+seq\s+\d+-\d+/.test(String(rawText ?? '').trim())
}

export function isSummaryHeaderLine(line) {
  const trimmed = String(line ?? '').trim()
  return trimmed.startsWith('[短期记忆摘要') || trimmed.startsWith('[阶段记忆总览')
}

export function isSummaryDisclaimerLine(line) {
  const trimmed = String(line ?? '').trim()
  return trimmed === SUMMARY_DISCLAIMER_LINE || LEGACY_SUMMARY_DISCLAIMER_LINES.has(trimmed)
}

export function isSummaryMetaLine(line) {
  return isSummaryHeaderLine(line) || isSummaryDisclaimerLine(line)
}

export function hasActiveHostCompaction(events = [], options = {}) {
  if (!Array.isArray(events)) return false
  const now = Number.isFinite(options?.now) ? options.now : Date.now()
  const maxAgeMs =
    Number.isFinite(options?.maxAgeMs) && options.maxAgeMs >= 0
      ? options.maxAgeMs
      : HOST_COMPACTION_STALE_MS
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    const t = ev?.type
    if (t === 'compaction/end') return false
    if (t === 'compaction/start') {
      const evTime = [ev.time, ev.ts, ev.timestamp].find(
        (n) => typeof n === 'number' && Number.isFinite(n) && n > 0
      )
      if (evTime !== undefined && now - evTime > maxAgeMs) {
        return false
      }
      return true
    }
  }
  return false
}

export function replaceOrPrependSummaryHeader(
  rawText,
  startSeq,
  endSeq,
  origin = 'local',
  options = {}
) {
  const lines = redactSensitiveText(String(rawText ?? '').trim()).split(/\r?\n/)
  const body = [...lines]
  while (body.length > 0 && (!body[0].trim() || isSummaryMetaLine(body[0]))) {
    body.shift()
  }
  return [
    formatSummaryHeader(startSeq, endSeq, origin, options),
    SUMMARY_DISCLAIMER_LINE,
    ...body,
  ]
    .join('\n')
    .trim()
}

const EMPTY_SHELL_BODY_LINE_RES = [
  /^[-•]?\s*本段主要为中间过程记录[。.]?$/,
  /^[-•]?\s*[（(]?已折叠\s*\d+\s*条工具调用(?:返回)?[）)]?[。.]?$/,
  /^[-•]?\s*[（(]?本段原仅含系统时间戳\/提示词，已清理[）)]?[。.]?$/,
  /^[-•]?\s*[（(]?已清理旧版系统提示词[）)]?[。.]?$/,
]

export function isEmptyShellTombstoneText(rawText, userName = '') {
  const scrubbed = scrubTombstoneNoiseText(rawText, userName)
  const lines = scrubbed
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const body = lines.filter((l) => !isSummaryMetaLine(l))
  return (
    body.length === 0 ||
    body.every((line) => EMPTY_SHELL_BODY_LINE_RES.some((re) => re.test(line)))
  )
}

export function resolveTombstoneOrigin(event, rawText = '') {
  const src = sourceOf(event)
  const txt = String(rawText || extractEventText(event)).trim()
  if (
    src?.origin === 'self-edited' ||
    src?.selfEdited === true ||
    /^\[(?:短期记忆摘要|阶段记忆总览)[^\]]*·\s*自理精修\]/.test(txt)
  ) {
    return 'self-edited'
  }
  if (
    src?.origin === 'llm' ||
    src?.summarizer === 'llm' ||
    (typeof src?.model === 'string' && src.model.trim().length > 0) ||
    /^\[(?:短期记忆摘要|阶段记忆总览)[^\]]*·\s*模型\]/.test(txt)
  ) {
    return 'llm'
  }
  return 'local'
}


export function positionalSeqRange(event) {
  if (isDropTombstone(event)) {
    const src = sourceOf(event)
    if (Number.isFinite(src?.displayStartSeq) && Number.isFinite(src?.displayEndSeq)) {
      return [
        Math.min(src.displayStartSeq, src.displayEndSeq),
        Math.max(src.displayStartSeq, src.displayEndSeq),
      ]
    }
  } else if (isOwnTombstone(event)) {
    return parseSummaryHeaderRange(extractEventText(event), event.seq, event.seq)
  } else if (isDropCarrier(event)) {
    const origin = DROP_CARRIER_ORIGINS.get(event)
    if (origin) return [...origin.range]
  }
  if (
    event?.surfaceOp?.op === 'replace' &&
    typeof event.surfaceOp.startSeq === 'number' &&
    typeof event.surfaceOp.endSeq === 'number'
  ) {
    return [
      Math.min(event.surfaceOp.startSeq, event.surfaceOp.endSeq),
      Math.max(event.surfaceOp.startSeq, event.surfaceOp.endSeq),
    ]
  }
  return [event.seq, event.seq]
}

export function extractFoldedToolCount(rawText) {
  let total = 0
  const text = String(rawText ?? '')
  for (const m of text.matchAll(/已折叠\s*(\d+)\s*条工具调用/g)) {
    total += Number(m[1]) || 0
  }
  return total
}

export function buildMergedTombstoneText(
  anchorCleanedText,
  dispStart,
  dispEnd,
  origin,
  extraFoldedTools = 0,
  options = {}
) {
  const lines = redactSensitiveText(String(anchorCleanedText ?? '').trim()).split(/\r?\n/)
  const isRollup = options?.rollup ?? isRollupTombstoneText(anchorCleanedText)
  const bodyLines = [...lines]
  while (bodyLines.length > 0 && (!bodyLines[0].trim() || isSummaryMetaLine(bodyLines[0]))) {
    bodyLines.shift()
  }

  if (extraFoldedTools > 0) {
    for (let i = 0; i < bodyLines.length; i += 1) {
      const m = bodyLines[i]
        .trim()
        .match(/^([-•]?\s*[（(]?已折叠\s*)(\d+)(\s*条工具调用(?:返回)?[）)]?[。.]?)$/)
      if (m) {
        bodyLines[i] = `${m[1]}${Number(m[2]) + extraFoldedTools}${m[3]}`
        break
      }
    }
  }

  return [
    formatSummaryHeader(dispStart, dispEnd, origin, { rollup: isRollup }),
    SUMMARY_DISCLAIMER_LINE,
    ...bodyLines,
  ]
    .join('\n')
    .trim()
}

/**
 * 清理单条历史摘要文本里夹杂的系统时间戳 / system-reminder 纯噪音行（不重压原对话）。
 */
export function scrubTombstoneNoiseText(rawText, userName = '') {
  const text = String(rawText ?? '')
  if (!text.trim()) return ''

  const bulletNoiseRe = buildTombstoneNoiseBulletRe(userName)
  const lines = text.split('\n')
  const kept = []
  let removed = 0

  for (const line of lines) {
    if (bulletNoiseRe.test(line)) {
      removed += 1
      continue
    }
    kept.push(line)
  }

  if (removed === 0) return text.trim()

  const nonEmpty = kept.map((l) => l.trimEnd()).filter((l) => l.trim().length > 0)
  if (nonEmpty.length === 0) {
    return '- （本段原仅含系统时间戳/提示词，已清理）'
  }
  if (nonEmpty.every((l) => isSummaryMetaLine(l))) {
    nonEmpty.push('- （本段原仅含系统时间戳/提示词，已清理）')
  }
  return nonEmpty.join('\n').trim()
}

export function hasTombstoneNoise(rawText, userName = '') {
  const text = String(rawText ?? '').trim()
  if (!text) return false
  return scrubTombstoneNoiseText(text, userName) !== text
}

/** dsh-memu-memory 1.5.x / 1.6.x 注入标签块，成对出现时整块剥离。 */

export function isTrivialUserUtterance(text) {
  const normalized = String(text ?? '')
    .trim()
    .toLowerCase()
    .replace(/^[\s.,!?，。！？、~～…·\-—_()（）【】[\]「」『』"'`]+/, '')
    .replace(/[\s.,!?，。！？、~～…·\-—_()（）【】[\]「」『』"'`]+$/, '')

  if (!normalized) return true
  if (/^\d{1,2}$/.test(normalized)) return true
  if (TRIVIAL_USER_EXACT.has(normalized)) return true
  return false
}


export function isOwnTombstone(event) {
  return Boolean(
    event &&
      event.type === 'user/message' &&
      TOMBSTONE_SOURCE_KINDS.has(sourceOf(event)?.kind)
  )
}

export function isDropTombstone(event) {
  if (!isOwnTombstone(event)) return false
  const src = sourceOf(event)
  if (src?.pruneMode === 'drop' || src?.form === 'prune') return true
  const c = contentOf(event)
  return Array.isArray(c) && c.length === 0
}

export function isRollupTombstone(event) {
  if (!isOwnTombstone(event)) return false
  const src = sourceOf(event)
  if (src?.rollup === true || Number(src?.rollupLevel) >= 2) return true
  return isRollupTombstoneText(extractEventText(event))
}

export function isColdArchiveTombstone(event) {
  if (!isOwnTombstone(event)) return false
  const src = sourceOf(event)
  if (src?.coldArchive === true || src?.form === 'cold_archive') return true
  return /^\s*\[远期记忆印象/.test(extractEventText(event))
}

export function isAnyTombstone(event) {
  if (isOwnTombstone(event)) return true
  if (!event || event.type !== 'user/message') return false
  // 并入了清理段的真人原话仍是普通用户消息，不是墓碑
  if (isDropCarrier(event)) return false
  return event.surfaceOp?.op === 'replace' || sourceOf(event)?.kind === 'compact-checkpoint'
}

export function isRuntimeContextEvent(event) {
  return Boolean(
    event && event.type === 'user/message' && sourceOf(event)?.kind === 'runtime-context'
  )
}

function isAgentInstructionsEvent(event) {
  return Boolean(
    event && event.type === 'user/message' && sourceOf(event)?.kind === 'agent-instructions'
  )
}

function isSkillCatalogEvent(event) {
  return Boolean(
    event && event.type === 'user/message' && sourceOf(event)?.kind === 'skill-catalog'
  )
}

function isToolUpdateDeveloperEvent(event) {
  if (!event || event.type !== 'developer/message') return false
  if (event?.data?.headerSeq !== undefined) return true
  const content = contentOf(event)
  if (!Array.isArray(content)) return false
  return content.some((part) => part && (part.type === 'tool-addition' || part.type === 'tool-removal'))
}

export function isMachineNoiseUserEvent(event) {
  if (!event || event.type !== 'user/message' || isOwnTombstone(event)) return false
  const src = sourceOf(event)
  if (src?.bridge === true) return false
  return Boolean(MACHINE_NOISE_USER_KINDS.has(src?.kind) || isMachineForm(src?.form))
}

const MEMU_SOURCE_KIND = 'plugin:dsh-memu-memory'

/** MemU 最新 <memory-guide> 节点（只保护 surface 上最后一条）。 */
export function isMemuGuideEvent(event) {
  if (!event || event.type !== 'user/message') return false
  if (sourceOf(event)?.kind !== MEMU_SOURCE_KIND) return false
  return /^\s*<memory-guide(?:\s|>)/i.test(extractEventText(event))
}

/** MemU Memory Anchor 节点（只保护 surface 上最后一条）。 */
export function isMemuAnchorEvent(event) {
  if (!event || event.type !== 'user/message') return false
  if (sourceOf(event)?.kind !== MEMU_SOURCE_KIND) return false
  const text = extractEventText(event)
  return /(?:^|\n)\s*={3,}\s*memory anchor\s*={3,}/i.test(text) || /<memory-anchor(?:\s|>)/i.test(text)
}

/**
 * 定位必须保护的系统提示词节点（兼顾 DSH 宿主 assertSystemHeadRewrite 与 SystemPromptProjection）：
 * - headIdx：surface 上首条 system/message（宿主禁止用非 system/message 覆盖 node 0）；
 * - latestIdx：surface 上最后一条非空 system/message（决定当前生效的系统提示词/身份改动，必须保留）。
 * 介于二者之间的陈旧/已被新版取代的 in-history system/message（以及尾部已被宿主置空的占位节点）
 * 允许在压缩区间内安全折叠，避免旧版身份堆积在上下文里拉偏语气。
 */
const GENERIC_SYSTEM_SECTION_KINDS = Object.freeze(
  new Set([
    'system',
    'system-prompt',
    'system_prompt',
    'system-message',
    'system_message',
    'system-section',
    'system_section',
    'prompt-section',
    'prompt_section',
    'section',
    'prompt',
    'harness',
  ])
)

function normalizeSystemSectionToken(raw) {
  if (typeof raw !== 'string') return ''
  const s = raw.trim()
  if (!s || s.length > 120) return ''
  return s
}

/**
 * 从 system/message 事件中提取其所属的节名列表（按节名保护用）：
 * - 兼容 DSH 分节 system/message（如 fish:identity / fish:beliefs / fish:rules / fish:notebook / fish:wake 等）
 *   通过 section / sectionName / sectionId / sections / name / source / metadata 或文本首行节标记声明的节名；
 * - 若未声明任何节名（如标准 DSH 0.2.2 整段 SystemPromptProjection 投影），返回空数组 []。
 */
export function extractSystemSectionKeys(event) {
  if (!event || event.type !== 'system/message') return []
  const data = event.data && typeof event.data === 'object' ? event.data : {}
  const msg = data.message && typeof data.message === 'object' ? data.message : {}
  const msgSrc = msg.source && typeof msg.source === 'object' ? msg.source : {}
  const dataSrc = data.source && typeof data.source === 'object' ? data.source : {}
  const evSrc = event.source && typeof event.source === 'object' ? event.source : {}
  const dataMeta = data.metadata && typeof data.metadata === 'object' ? data.metadata : {}
  const msgMeta = msg.metadata && typeof msg.metadata === 'object' ? msg.metadata : {}

  const keys = []
  const addKey = (val) => {
    const s = normalizeSystemSectionToken(val)
    if (s && !keys.includes(s)) keys.push(s)
  }
  const addSectionsArray = (arr) => {
    if (!Array.isArray(arr)) return
    for (const item of arr) {
      if (typeof item === 'string') {
        addKey(item)
      } else if (item && typeof item === 'object') {
        if (item.state === 'retired') continue
        addKey(item.name ?? item.section ?? item.sectionName ?? item.id)
      }
    }
  }

  addSectionsArray(data.sections)
  addSectionsArray(msg.sections)
  addSectionsArray(msgSrc.sections)
  addSectionsArray(dataSrc.sections)
  addSectionsArray(evSrc.sections)
  addSectionsArray(event.sections)

  const directCandidates = [
    data.section,
    data.sectionName,
    data.sectionId,
    msg.section,
    msg.sectionName,
    msg.sectionId,
    msgSrc.section,
    msgSrc.sectionName,
    msgSrc.sectionId,
    msgSrc.name,
    dataSrc.section,
    dataSrc.sectionName,
    dataSrc.sectionId,
    dataSrc.name,
    evSrc.section,
    evSrc.sectionName,
    evSrc.sectionId,
    evSrc.name,
    dataMeta.section,
    dataMeta.sectionName,
    msgMeta.section,
    msgMeta.sectionName,
    event.section,
    event.sectionName,
    event.sectionId,
    data.name,
    msg.name,
    event.name,
  ]
  for (const c of directCandidates) addKey(c)

  if (keys.length === 0) {
    for (const src of [msgSrc, dataSrc, evSrc]) {
      const kind = normalizeSystemSectionToken(src.kind)
      if (kind && !GENERIC_SYSTEM_SECTION_KINDS.has(kind.toLowerCase())) {
        addKey(kind)
      }
    }
  }

  if (keys.length > 0) return keys

  const text = extractEventText(event).trimStart()
  if (text) {
    const firstLine = text.split('\n', 1)[0].trim()
    const htmlMatch = firstLine.match(/^<!--\s*(?:dsh-)?section\s*[:=]\s*([a-zA-Z0-9_.:/-]+)\s*-->$/i)
    if (htmlMatch) {
      addKey(htmlMatch[1])
      return keys
    }
    const xmlMatch = firstLine.match(/^<section\b[^>]*\b(?:name|id)=["']([a-zA-Z0-9_.:/-]+)["'][^>]*>/i)
    if (xmlMatch) {
      addKey(xmlMatch[1])
      return keys
    }
    const bracketSectionMatch = firstLine.match(/^\[section\s*[:=]\s*([a-zA-Z0-9_.:/-]+)\]$/i)
    if (bracketSectionMatch) {
      addKey(bracketSectionMatch[1])
      return keys
    }
    const nsBracketMatch = firstLine.match(/^\[([a-zA-Z0-9_-]+:[a-zA-Z0-9_.:/-]+)\]$/)
    if (nsBracketMatch) {
      addKey(nsBracketMatch[1])
      return keys
    }
  }

  return keys
}

/**
 * 定位必须保护的系统提示词节点（兼顾整段投影与分节 system/message 投影）：
 * - headIdx：surface 上首条 system/message（宿主 assertSystemHeadRewrite 禁止用非 system/message 覆盖）；
 * - 按节名保护每一节当前生效（最后一条非空）的 system/message（如 fish:identity / fish:beliefs / fish:rules 等）；
 * - 对未声明节名的整段投影，保留最后一条非空节点（若同一 turn:step 连发多条无名 system/message，则整组保留）。
 * 已被同节新版取代的陈旧 in-history system/message 以及尾部已被宿主置空的占位节点允许安全折叠。
 */
export function findProtectedSystemIndices(activeSurface = []) {
  let headIdx = -1
  let latestDefaultIdx = -1
  let latestAnyIdx = -1
  const latestBySection = new Map()
  let lastUnnamedStepKey = null
  let lastUnnamedStepIndices = []

  for (let i = 0; i < activeSurface.length; i += 1) {
    const ev = activeSurface[i]
    if (ev?.type !== 'system/message') continue
    if (headIdx === -1) headIdx = i

    if (extractEventText(ev).trim().length === 0) continue

    latestAnyIdx = i
    const sectionKeys = extractSystemSectionKeys(ev)
    if (sectionKeys.length > 0) {
      for (const key of sectionKeys) {
        latestBySection.set(key, i)
      }
    } else {
      latestDefaultIdx = i
      const turn = ev?.data?.turn
      const step = ev?.data?.step
      if (typeof turn === 'number' && typeof step === 'number') {
        const stepKey = `${turn}:${step}`
        if (stepKey === lastUnnamedStepKey) {
          lastUnnamedStepIndices.push(i)
        } else {
          lastUnnamedStepKey = stepKey
          lastUnnamedStepIndices = [i]
        }
      } else {
        lastUnnamedStepKey = null
        lastUnnamedStepIndices = []
      }
    }
  }

  const protectedIndices = new Set()
  if (headIdx !== -1) protectedIndices.add(headIdx)
  if (latestDefaultIdx !== -1) protectedIndices.add(latestDefaultIdx)
  for (const idx of lastUnnamedStepIndices) protectedIndices.add(idx)
  for (const idx of latestBySection.values()) protectedIndices.add(idx)

  const latestIdx = latestAnyIdx !== -1 ? latestAnyIdx : headIdx
  return {
    headIdx,
    latestIdx,
    latestDefaultIdx,
    protectedIndices,
    latestBySection,
  }
}

function findLatestMemuIndices(activeSurface = [], config = {}) {
  let guideIdx = -1
  let anchorIdx = -1
  if (config?.memuProtectNodes === false) return { guideIdx, anchorIdx }
  for (let i = activeSurface.length - 1; i >= 0; i -= 1) {
    const ev = activeSurface[i]
    if (guideIdx === -1 && isMemuGuideEvent(ev)) guideIdx = i
    if (anchorIdx === -1 && isMemuAnchorEvent(ev)) anchorIdx = i
    if (guideIdx !== -1 && anchorIdx !== -1) break
  }
  return { guideIdx, anchorIdx }
}

/**
 * 判定事件是否为宿主系统提示词、工具声明增量或运行时上下文投影节点。
 */
export function isProtectedEvent(event) {
  if (!event) return false
  if (event.type === 'system/message') return true
  if (isToolUpdateDeveloperEvent(event)) return true
  if (isRuntimeContextEvent(event)) return true
  if (isAgentInstructionsEvent(event)) return true
  if (isSkillCatalogEvent(event)) return true
  return false
}


export function computeCutoffSeq(events = [], keepRecentTurns = 8) {
  const sorted = [...events]
    .filter((e) => e && typeof e.seq === 'number')
    .sort((a, b) => a.seq - b.seq)

  if (sorted.length === 0) return -Infinity

  const hasExplicitTurnMarkers = sorted.some(
    (e) => e.type === 'turn/start' || e.type === 'turn/end'
  )

  const turnStarts = []
  let openTurnStartSeq = null

  if (hasExplicitTurnMarkers) {
    let currentTurnStart = null
    for (const event of sorted) {
      if (event.type === 'turn/start') {
        if (currentTurnStart !== null) {
          turnStarts.push(currentTurnStart)
        }
        currentTurnStart = event.seq
      } else if (event.type === 'turn/end') {
        if (currentTurnStart !== null) {
          turnStarts.push(currentTurnStart)
          currentTurnStart = null
        } else {
          turnStarts.push(event.seq)
        }
      }
    }
    if (currentTurnStart !== null) {
      openTurnStartSeq = currentTurnStart
      turnStarts.push(currentTurnStart)
    }
  } else {
    for (const event of sorted) {
      if (
        event.type === 'user/message' &&
        !isProtectedEvent(event) &&
        !isAnyTombstone(event) &&
        event.surfaceOp?.op !== 'replace'
      ) {
        turnStarts.push(event.seq)
      }
    }
  }

  let rawCutoff
  if (keepRecentTurns <= 0) {
    rawCutoff = sorted[sorted.length - 1].seq + 1
  } else if (turnStarts.length <= keepRecentTurns) {
    rawCutoff = -Infinity
  } else {
    rawCutoff = turnStarts[turnStarts.length - keepRecentTurns]
  }

  if (openTurnStartSeq !== null) {
    return Math.min(rawCutoff, openTurnStartSeq)
  }
  return rawCutoff
}


export {
  findLatestMemuIndices,
  isAgentInstructionsEvent,
  isSkillCatalogEvent,
  isToolUpdateDeveloperEvent,
}
