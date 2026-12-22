import { randomUUID } from 'node:crypto'
import { normalizeConfig } from './config.mjs'

export const PLUGIN_NAME = 'dsh-workfish-compact'
export const MIN_RUN_CHARS = 200

export const SURFACE_TYPES = Object.freeze(
  new Set([
    'system/message',
    'developer/message',
    'user/message',
    'assistant/message',
    'tool/result',
  ])
)

export const TOMBSTONE_SOURCE_KIND = 'plugin:dsh-workfish-compact'
export const CURATE_WAKE_SOURCE_KIND = 'plugin:dsh-workfish-compact-curate'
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

const METADATA_NOISE_LINE_RE =
  /^\s*(?:Time sampled while preparing\b|Browser time zone for this request\b|Elapsed since the preceding\b|Current runtime context\b|Today's date\b|Current time zone\b)/i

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
  if (/^\s*\[SCHEDULE REMINDER(?:\]|\s)/i.test(cleaned)) {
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

export function hasDialogueContent(events = [], rawConfig = {}) {
  if (!Array.isArray(events)) return false
  const config = normalizeConfig(rawConfig)
  const ignoreSourceKinds = config.ignoreSourceKinds
  for (const event of events) {
    if (!event) continue
    if (event.type === 'user/message') {
      if (isMachineNoiseUserEvent(event)) continue
      if (isWakeUserEvent(event, ignoreSourceKinds)) continue
      if (sanitizeTranscriptText(extractEventText(event)).length > 0) return true
    } else if (event.type === 'assistant/message') {
      if (sanitizeTranscriptText(extractAssistantText(event)).length > 0) return true
    } else if (event.type === 'developer/message') {
      if (isToolUpdateDeveloperEvent(event)) continue
      if (sanitizeTranscriptText(extractEventText(event)).length > 0) return true
    }
  }
  if (config.compactProfile !== 'companion' && config.includeToolDigest !== false) {
    const anchors = extractWorkAnchors({ events })
    if (anchors.hasWorkSignals) return true
  }
  return false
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
const MEMU_INJECTED_BLOCK_RE =
  /<(memory-(?:context|anchor|freshness|texture|due|anniversary|lexicon|cue|media|guide|working|continuity|recall))(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi

/**
 * 剥离宿主拼进消息正文的元数据噪音行（如 Time sampled / Browser time zone / <system-reminder>），
 * 保留其后的真实对话正文。
 */
export function stripMetadataNoise(raw) {
  let text = String(raw ?? '')
  if (!text.trim()) return ''

  text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '\n')
  // dsh-memu-memory 注入块（<memory-context> / <memory-guide> / <memory-anchor> 等）不进短期摘要
  text = text.replace(MEMU_INJECTED_BLOCK_RE, '\n')
  if (/^\s*<system-reminder>/i.test(text)) {
    return ''
  }

  const keptLines = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (METADATA_NOISE_LINE_RE.test(trimmed)) continue
    if (
      trimmed.includes('available_skills') ||
      trimmed.includes('phone-import-lorebook') ||
      trimmed.includes('phone-check-app-display')
    ) {
      continue
    }
    keptLines.push(trimmed)
  }

  return keptLines.join('\n').trim()
}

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

export function isSurfaceEvent(event) {
  return Boolean(event && SURFACE_TYPES.has(event.type) && event.surfaceOp !== undefined)
}

function messageRecordOf(event) {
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

function contentOf(event) {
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

function isRuntimeContextEvent(event) {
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

/**
 * 严格按 DSH `foldSurface` 原位替换语义计算活跃 surface 节点序列（保持 surface 顺序）。
 */
export function getActiveSurfaceEvents(events = []) {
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

  const activeSurface = getActiveSurfaceEvents(sorted)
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

function clampText(text, maxChars) {
  const normalized = String(text ?? '').trim()
  if (normalized.length <= maxChars) return normalized
  if (maxChars <= 1) return normalized.slice(0, maxChars)

  const budget = maxChars - 1
  const slice = normalized.slice(0, budget)
  const minCut = Math.floor(budget * 0.72)

  for (let i = slice.length - 1; i >= minCut; i -= 1) {
    const ch = slice[i]
    if (ch === '\n' || ch === '。' || ch === '！' || ch === '？') {
      const candidate = slice.slice(0, ch === '\n' ? i : i + 1).trimEnd()
      if (candidate.length >= minCut) {
        return candidate
      }
    }
  }
  return `${slice.trimEnd()}…`
}

function formatTimePlus8(timeMs) {
  if (typeof timeMs !== 'number' || !Number.isFinite(timeMs) || timeMs <= 0) return ''
  const d = new Date(timeMs + 8 * 3600 * 1000)
  const yyyy = d.getUTCFullYear()
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mi = String(d.getUTCMinutes()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`
}

const MULTILINE_FENCED_CODE_RE =
  /(^|\r?\n)([ \t]*```[^\r\n`]*\r?\n(?:[\s\S]*?\r?\n)?[ \t]*```)(?=[ \t]*(?:\r?\n|$))/g
const SINGLELINE_FENCED_CODE_RE =
  /(^|\r?\n)([ \t]*```[^\r\n`]+```)(?=[ \t]*(?:\r?\n|$))/g

function replaceFencedCodeBlocks(raw, replacer) {
  const input = String(raw ?? '')
  if (!input.includes('```')) return input
  let out = input.replace(MULTILINE_FENCED_CODE_RE, (_full, lead, block) => {
    return `${lead}${replacer(block)}`
  })
  if (out.includes('```')) {
    out = out.replace(SINGLELINE_FENCED_CODE_RE, (_full, lead, block) => {
      return `${lead}${replacer(block)}`
    })
  }
  return out
}

function sanitizeTranscriptText(raw, { preserveCodeHead = false } = {}) {
  let t = stripMetadataNoise(raw)
  if (!t) return ''
  const compactCheck = t.replace(/\s+/g, ' ').trim()
  if (
    compactCheck.includes('"attachmentId"') ||
    compactCheck.includes('"mediaType"') ||
    /^\{.*"type"\s*:/.test(compactCheck)
  ) {
    return '[图片/附件]'
  }
  t = redactSensitiveText(t)
  t = replaceFencedCodeBlocks(t, (block) => {
    const threshold = preserveCodeHead ? 300 : 200
    if (block.length <= threshold) return block
    if (!preserveCodeHead) return '[代码块]'
    const inner = block.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '')
    const lines = inner.split('\n').map((l) => l.trim()).filter(Boolean)
    const first = lines[0] ? lines[0].slice(0, 64) : ''
    return first ? `[代码块(${first}… · ${lines.length}行)]` : `[代码块 · ${lines.length}行]`
  })
  t = t.replace(/\s+/g, ' ').trim()
  return t
}

const WRITE_TOOL_RE = /^(?:write|edit|patch|create|save|update|delete|remove|apply|str_replace|replace_file|multi_replace)/i
const READ_TOOL_RE = /^(?:read|view|open|cat|list|ls|glob|find|grep|search|stat|inspect)/i
const EXEC_TOOL_RE = /^(?:run_command|bash|sh|shell|exec|terminal|command|cmd|python|node)/i

const HOST_HOME_PREFIX_RE =
  /(^|[\s"'`(=:@])\/(?:r[o]ot|home\/[^/\s"'`):]+|Users\/[^/\s"'`):]+|sdcard|storage\/emulated\/\d+)(?=\/)/g
const WIN_HOME_PREFIX_RE = /\b[A-Za-z]:\\Users\\[^\\\s"'`):]+(?=\\)/g
const FILE_URI_HOME_RE =
  /file:\/\/\/(?:r[o]ot|home\/[^/\s"'`):]+|Users\/[^/\s"'`):]+|sdcard|storage\/emulated\/\d+)(?=\/)/g
const INTERNAL_COMPANION_PATH_RE =
  /(?:^|\/)(?:\.dsh-fish|\.dsh-perch|\.dsh|fishbowl-town|bili-duty|bili-whale|agy-memory|agy-bili|agy-bridge|companion-compact|workfish-compact)(?:\/|$)/i

function isInternalCompanionStatePath(rawPath) {
  const norm = String(rawPath ?? '').trim().replace(/\\/g, '/')
  if (!norm) return false
  return INTERNAL_COMPANION_PATH_RE.test(norm)
}

function shortPathLabel(rawPath) {
  let s = redactSensitiveText(String(rawPath ?? '').trim())
    .replace(/\\/g, '/')
    .replace(/^file:\/\/\/?/i, '')
    .replace(/:\d+(?:-\d+)?$/, '')
  if (!s) return ''
  s = s.replace(/^~\/+/, '')
  const parts = s.split('/').filter(Boolean)
  while (
    parts.length > 1 &&
    /^(?:~|r[o]ot|home|Users|sdcard|storage|emulated|\d+|workspace|repo|projects)$/i.test(parts[0])
  ) {
    parts.shift()
  }
  if (parts.length === 0) return ''
  if (parts.length <= 2) return parts.join('/')
  return parts.slice(-2).join('/')
}

function parseToolArgsObject(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object') return rawArgs
  if (typeof rawArgs === 'string' && rawArgs.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawArgs)
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }
  return {}
}

/**
 * 从 assistant/message 中提取结构化工具调用信息（名称、目标路径、命令、读写分类）。
 */
export function extractToolCallsInfo(event) {
  if (!event || event.type !== 'assistant/message') return []
  const content = contentOf(event)
  if (!Array.isArray(content)) return []
  const out = []
  for (const part of content) {
    if (!part || (part.type !== 'tool-call' && part.type !== 'tool_use')) continue
    const toolName = String(part.name ?? '').trim() || 'tool'
    const callId = String(part.id ?? part.callId ?? part.toolCallId ?? '').trim()
    const args = parseToolArgsObject(part.input ?? part.arguments)
    const rawPath =
      args.Path ??
      args.path ??
      args.filePath ??
      args.file_path ??
      args.TargetFile ??
      args.AbsolutePath ??
      args.file ??
      ''
    const rawCmd =
      args.CommandLine ?? args.command ?? args.cmd ?? args.script ?? args.Query ?? args.query ?? ''
    const isWrite = WRITE_TOOL_RE.test(toolName)
    const isExec = EXEC_TOOL_RE.test(toolName)
    const isRead = !isWrite && !isExec && READ_TOOL_RE.test(toolName)
    out.push({
      id: callId,
      name: toolName,
      targetPath: typeof rawPath === 'string' ? rawPath.trim() : '',
      shortPath: shortPathLabel(rawPath),
      command:
        typeof rawCmd === 'string'
          ? redactSensitiveText(rawCmd.trim().replace(/\s+/g, ' ')).slice(0, 110)
          : '',
      isWrite,
      isRead,
      isExec,
    })
  }
  return out
}

const BENIGN_ZERO_ERROR_RE = new RegExp(
  [
    `["']?(?:is_?error|has_?error|errors?|error_?count|err_?count|err_?code|errno|err|failed|failing|failures?|fails?|fail_?count|fatal(?:_?count)?)["']?\\s*[:=]\\s*(?:0+(?![0-9.])|false\\b|null\\b|none\\b|""|''|\\[\\s*\\]|\\{\\s*\\})`,
    `\\b0+\\s+(?:failed|failing|failures?|errors?(?:\\(s\\))?|fatal)\\b`,
    `\\b(?:fail|failed|failing|failures?|errors?)\\s+0+(?![0-9.])\\b`,
    `\\b(?:no|without)\\s+(?:errors?|failures?)\\b`,
  ].join('|'),
  'gi'
)
const ERROR_SIGNAL_RE =
  /(?:^|\b)(?:errors?|typeerror|referenceerror|syntaxerror|assertionerror|rangeerror|enoent|eacces|eperm|ebusy|econnrefused|etimedout|exception|traceback|fatal|failed|failing|fail\s+[1-9]\d*|err_assertion|http\s+[45]\d\d|exited with code [1-9]\d*)(?:\b|:)/i
const SUCCESS_SIGNAL_RE =
  /(?:exited with code 0|\bpass(?:ed)?\s+\d+|\bfail(?:ed|ing|ures?)?\s+0+(?![0-9.])\b|\b0+\s+(?:failed|failing|failures?)\b|\b\d+\s+passed\b|\btests?\s+\d+|applied\s+\d+\s+edit|made\s+\d+\s+replacement|created file|files?\s+changed|\[(?:main|master|dev)[^\]]*\s+[0-9a-f]{7,12}\]|packed|tarball)/i
const COMMIT_SHA_RE = /\[[a-zA-Z0-9._/-]+\s+([0-9a-f]{7,12})\]/g
const FILE_PATH_INLINE_RE =
  /(?:^|[\s(`"'[])((?:\/[A-Za-z0-9._-]+){2,}(?:\.[A-Za-z0-9]{1,8})?|(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,8}(?::\d+(?:-\d+)?)?)/g

function toolResultCallIdOf(event) {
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

function redactPemBlocks(input) {
  if (!input.includes('PRIVATE KEY-----')) return input
  let out = ''
  let cursor = 0
  const startRe = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g
  startRe.lastIndex = 0
  let m
  while ((m = startRe.exec(input)) !== null) {
    out += input.slice(cursor, m.index)
    const afterStart = m.index + m[0].length
    const endTagIdx = input.indexOf('-----END ', afterStart)
    if (endTagIdx !== -1 && endTagIdx - afterStart <= 32768) {
      const endClose = input.indexOf('-----', endTagIdx + 9)
      if (endClose !== -1 && endClose - endTagIdx <= 80) {
        out += '[REDACTED_PRIVATE_KEY]'
        cursor = endClose + 5
        startRe.lastIndex = cursor
        continue
      }
    }
    const nl = input.indexOf('\n', afterStart)
    out += '[REDACTED_PRIVATE_KEY]'
    cursor = nl === -1 ? input.length : nl
    startRe.lastIndex = cursor
  }
  out += input.slice(cursor)
  return out
}

const BENIGN_TOKEN_KEY_RE =
  /^(?:max[_-]?token|min[_-]?token|total[_-]?token|input[_-]?token|output[_-]?token|prompt[_-]?token|completion[_-]?token|reasoning[_-]?token|cached[_-]?token|next[_-]?page[_-]?token|page[_-]?token|cancel(?:lation)?[_-]?token|token[_-]?(?:count|limit|budget|usage|length|size|id|index|pos|offset|type))$/i
const BENIGN_SECRET_VAL_RE =
  /^(?:true|false|null|undefined|none|\d+|\[\]|\{\}|\[REDACTED[^\]]*\]|<[^>]+>|\$\{\{[^}]+\}\}|\$[A-Za-z_][A-Za-z0-9_]*|process\.env\.[A-Za-z0-9_]+)$/i
const AUTH_HEADER_RE =
  /(?<![A-Za-z0-9_-])(["']?authorization["']?\s*[:=]\s*["']?)(?:(Basic|Bearer|Digest|Token|ApiKey)\s+([^\s"',;}`&\r\n]{2,})|(?!(?:Basic|Bearer|Digest|Token|ApiKey)(?:\s|$))([^\s"',;}`&\r\n]{3,}))/gi
const URL_CRED_RE =
  /(?<![A-Za-z0-9])([a-zA-Z][a-zA-Z0-9+.-]{0,31}:\/\/[^/\s:@"'`<>]{0,256}:)([^@\s/"'`<>]{1,512})(@)/g
const SECRET_KV_RE =
  /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{0,64}(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?key|signing[_-]?key|auth[_-]?key|credential|sessdata|bili_jct|cookie)[A-Za-z0-9_-]{0,64}|[A-Za-z0-9_-]{0,64}token(?![sS]\b)[A-Za-z0-9_-]{0,64})(["']?\s*[:=]\s*)(?:(["'])([^"'\r\n]{3,})\3|([^\s,;'"`&})\]]{3,}))/gi

export function redactSensitiveText(raw) {
  let s = String(raw ?? '')
  if (!s) return ''
  s = redactPemBlocks(s)
  if (s.includes('://')) {
    s = s.replace(URL_CRED_RE, '$1[REDACTED]$3')
  }
  s = s
    .replace(AUTH_HEADER_RE, (_full, prefix, scheme, schemeVal, rawVal) => {
      const val = schemeVal ?? rawVal ?? ''
      if (BENIGN_SECRET_VAL_RE.test(val)) return _full
      return scheme ? `${prefix}${scheme} [REDACTED]` : `${prefix}[REDACTED]`
    })
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[REDACTED]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{35,}\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g, '[REDACTED]')
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{8,}|sk_(?:live|test)_[A-Za-z0-9]{8,}|(?:ghp|gho|ghu|ghs|ghr)[_-][A-Za-z0-9_-]{8,}|github_pat_[A-Za-z0-9_]{12,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|npm_[A-Za-z0-9]{8,}|hf_[A-Za-z0-9]{8,}|fbo[_-][A-Za-z0-9_-]{6,})\b/g,
      '[REDACTED]'
    )
    .replace(SECRET_KV_RE, (full, keyName, sep, quote, quotedVal, bareVal) => {
      if (BENIGN_TOKEN_KEY_RE.test(keyName)) return full
      const val = quotedVal ?? bareVal ?? ''
      if (!val || BENIGN_SECRET_VAL_RE.test(val)) return full
      return quote ? `${keyName}${sep}${quote}[REDACTED]${quote}` : `${keyName}${sep}[REDACTED]`
    })
    .replace(FILE_URI_HOME_RE, 'file://~')
    .replace(HOST_HOME_PREFIX_RE, '$1~')
    .replace(WIN_HOME_PREFIX_RE, '~')
  return s
}

function looksLikeFileReadOutput(raw) {
  if (/^Showing lines \d+-\d+ of \d+\b/m.test(raw)) return true
  const numberedLines = raw.split(/\r?\n/).filter((l) => /^\s*\d+\s*[:→|]\s/.test(l)).length
  return numberedLines >= 3
}

function isReadOnlyExecCommand(cmd) {
  const rawCmd = String(cmd ?? '').trim()
  if (!rawCmd) return false
  if (/(?:^|\s)(?:sed\s+-i|tee\b|rm\b|mv\b|cp\b)|(?<![2=])>>?(?!&)/.test(rawCmd)) return false
  const segments = rawCmd
    .split(/\s*(?:&&|\|\||;|\|)\s*/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (segments.length === 0) return false
  let hasMeaningful = false
  for (const seg of segments) {
    const cleaned = seg
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s*)*/, '')
      .trim()
    if (!cleaned || /^cd(?:\s+|$)/.test(cleaned)) continue
    hasMeaningful = true
    if (
      !/^(?:cat|head|tail|sed|awk|grep|egrep|fgrep|rg|find|ls|tree|stat|wc|pwd|which|type|file|git\s+(?:status|log|diff|show|branch))\b/.test(
        cleaned
      )
    ) {
      return false
    }
  }
  return hasMeaningful
}

function isLikelySourceCodeLine(line) {
  return (
    /^\s*(?:[A-Za-z0-9._/-]+\.[A-Za-z0-9]{1,8}:\d+(?::\d+)?:|\d+\s*[:→|])\s/.test(line) ||
    /^(?:[+-]{1,3}\s|@@\s)/.test(line) ||
    /^\s*(?:const|let|var|function|async\s+function|export\s+|import\s+|return\b|throw\s+new\b|if\s*\(|else\s+if\s*\(|}\s*catch\b|catch\s*\(|\/\/|\/\*|\*\s|class\s+|def\s+|assert\.|it\s*\(|test\s*\(|describe\s*\()/.test(
      line
    )
  )
}

/**
 * 从 tool/result 正文中提取高价值工程信号（退出码、测试统计、报错首行、写入确认等），
 * 过滤掉冗长源码全文、只读检索命中或大段无关输出，并对凭据与宿主用户目录做脱敏保护。
 */
export function summarizeToolResultSignal(event, callInfo = null, maxChars = 220) {
  const raw = redactSensitiveText(String(extractEventText(event) ?? '').trim())
  if (!raw) return { kind: 'empty', hasError: false, text: '' }

  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)

  const explicitError = Boolean(event?.data?.isError || messageRecordOf(event)?.isError)
  const hasNonZeroExit = /\bCommand exited with code [1-9]\d*\b/i.test(raw)
  const isReadOutput = Boolean(
    callInfo?.isRead ||
      (!callInfo?.isWrite && !hasNonZeroExit && !explicitError && looksLikeFileReadOutput(raw))
  )
  if (isReadOutput) {
    const readFailed =
      explicitError ||
      (!/^Showing lines \d+/i.test(lines[0] || '') &&
        lines.length <= 6 &&
        /^(?:Error:|Encountered error\b|ENOENT\b|EACCES\b|EPERM\b|Failed to read\b|No such file or directory\b)/i.test(
          lines[0] || ''
        ))
    if (!readFailed) {
      return {
        kind: 'read',
        hasError: false,
        text: callInfo?.shortPath || callInfo?.name || '文件',
      }
    }
  }

  if (
    callInfo?.isExec &&
    !explicitError &&
    /\bCommand exited with code 0\b/i.test(raw) &&
    isReadOnlyExecCommand(callInfo.command)
  ) {
    return {
      kind: 'read',
      hasError: false,
      text: callInfo.shortPath || '检索',
    }
  }

  const errorLines = []
  const signalLines = []
  for (const line of lines) {
    if (isLikelySourceCodeLine(line)) continue
    const checkLine = line.replace(BENIGN_ZERO_ERROR_RE, ' ')
    if (ERROR_SIGNAL_RE.test(checkLine)) {
      if (errorLines.length < 2) errorLines.push(line.slice(0, 140))
    } else if (SUCCESS_SIGNAL_RE.test(line)) {
      if (signalLines.length < 3) signalLines.push(line.slice(0, 140))
    }
  }

  const hasError = errorLines.length > 0
  if (hasError) {
    const joined = [...errorLines, ...signalLines.slice(0, 1)].join(' | ')
    return { kind: 'error', hasError: true, text: clampText(joined, maxChars) }
  }

  if (callInfo?.isRead && !hasError) {
    return {
      kind: 'read',
      hasError: false,
      text: callInfo.shortPath || callInfo.name,
    }
  }

  if (signalLines.length > 0) {
    return {
      kind: callInfo?.isWrite ? 'write' : callInfo?.isExec ? 'exec' : 'signal',
      hasError: false,
      text: clampText(signalLines.join(' | '), maxChars),
    }
  }

  if (callInfo?.isWrite) {
    const first = lines[0] ? lines[0].slice(0, 120) : '已写入'
    return { kind: 'write', hasError: false, text: clampText(first, maxChars) }
  }

  if (callInfo?.isExec) {
    const head = lines.slice(0, 2).join(' | ')
    return { kind: 'exec', hasError: false, text: clampText(head, maxChars) }
  }

  return { kind: 'noise', hasError: false, text: '' }
}

/**
 * 扫描整段事件，提取硬工程锚点（改动文件、执行命令、报错首行、git sha），
 * 用于工作台预览、超长抄本中段保底与折后自动补漏核对。
 */
export function extractWorkAnchors(run) {
  const events = Array.isArray(run?.events) ? run.events : []
  const callById = new Map()
  const modifiedFiles = []
  const modifiedSeen = new Set()
  const commands = []
  const cmdSeen = new Set()
  const errors = []
  const errSeen = new Set()
  const commits = []
  const commitSeen = new Set()

  const addFile = (p) => {
    if (!p || isInternalCompanionStatePath(p)) return
    const label = shortPathLabel(p)
    if (!label || modifiedSeen.has(label) || modifiedFiles.length >= 8) return
    modifiedSeen.add(label)
    modifiedFiles.push(label)
  }

  const addCmd = (c) => {
    const s = redactSensitiveText(String(c ?? '').trim()).slice(0, 90)
    if (!s || cmdSeen.has(s) || commands.length >= 4) return
    cmdSeen.add(s)
    commands.push(s)
  }

  const addErr = (e) => {
    const s = redactSensitiveText(String(e ?? '').trim()).slice(0, 120)
    if (!s || errSeen.has(s) || errors.length >= 3) return
    errSeen.add(s)
    errors.push(s)
  }

  const addCommit = (sha) => {
    const s = String(sha ?? '').trim()
    if (!s || commitSeen.has(s) || commits.length >= 4) return
    commitSeen.add(s)
    commits.push(s)
  }

  for (const ev of events) {
    if (!ev) continue
    if (ev.type === 'assistant/message') {
      const calls = extractToolCallsInfo(ev)
      for (const c of calls) {
        if (c.id) callById.set(c.id, c)
        if (c.isWrite && c.targetPath) addFile(c.targetPath)
        if (c.isExec && c.command) addCmd(c.command)
      }
    } else if (ev.type === 'tool/result') {
      const callId = toolResultCallIdOf(ev)
      const callInfo = callId ? callById.get(callId) ?? null : null
      const raw = String(extractEventText(ev) ?? '')
      const sig = summarizeToolResultSignal(ev, callInfo, 160)
      if (sig.kind !== 'read') {
        for (const m of raw.matchAll(COMMIT_SHA_RE)) {
          addCommit(m[1])
        }
      }
      if (sig.hasError && sig.text) {
        addErr(sig.text)
      }
      if (sig.kind === 'write' && !callInfo?.targetPath) {
        for (const m of raw.matchAll(FILE_PATH_INLINE_RE)) {
          if (m[1]) addFile(m[1])
        }
      }
    }
  }

  const hasWorkSignals =
    modifiedFiles.length > 0 || commands.length > 0 || errors.length > 0 || commits.length > 0
  return {
    modifiedFiles,
    commands,
    errors,
    commits,
    hasWorkSignals,
  }
}

/**
 * 折后工程锚点补漏：若模型摘要漏掉了本段修改过的关键文件或报错证据，
 * 自动在正文末尾追加一行精炼的 [工程锚点] 补齐，绝不丢失干活线索。
 */
export function appendMissingWorkAnchors(summaryText, run, rawConfig = {}, maxChars = 900) {
  const config = normalizeConfig(rawConfig)
  if (
    config.includeToolDigest === false ||
    config.appendMissingAnchors === false ||
    config.compactProfile === 'companion' ||
    run?.kind === 'rollup'
  ) {
    return summaryText
  }

  const anchors = extractWorkAnchors(run)
  if (!anchors.hasWorkSignals) return summaryText

  const lower = String(summaryText ?? '').toLowerCase()
  const missingFiles = anchors.modifiedFiles.filter((f) => {
    const base = f.split('/').pop() || f
    return !lower.includes(f.toLowerCase()) && !lower.includes(base.toLowerCase())
  })
  const missingCommits = anchors.commits.filter((c) => !lower.includes(c.toLowerCase()))
  const needsErrorHint =
    anchors.errors.length > 0 &&
    !/(?:报错|错误|失败|error|fail|exception|修复|修正|已解决|已调通|bug|fixed|resolved)/i.test(
      summaryText
    )

  const extras = []
  if (missingFiles.length > 0) {
    extras.push(`改动文件：${missingFiles.slice(0, 5).join(', ')}`)
  }
  if (missingCommits.length > 0) {
    extras.push(`提交：${missingCommits.slice(0, 3).join(', ')}`)
  }
  if (needsErrorHint) {
    extras.push(`关键报错：${clampText(anchors.errors[0], 90)}`)
  }
  if (extras.length === 0) return summaryText

  const suffix = `- [工程锚点] ${extras.join('；')}`
  const combined = `${String(summaryText).trim()}\n${suffix}`
  if (combined.length <= maxChars) return combined

  // 给工程锚点留出末尾位置，温和截短正文头部
  const bodyBudget = Math.max(120, maxChars - suffix.length - 1)
  return `${clampText(String(summaryText).trim(), bodyBudget)}\n${suffix}`
}

/**
 * 将一段待压缩的历史事件整理成按时间排序的「双轨抄本」（支持 hybrid / work / companion 三档）：
 * - hybrid/work：保留对方原话 + 放宽回复配额 + 工具调用与执行精华（读操作合并、写/命令/报错留证据）；
 * - companion：回归轻陪伴配额，工具返回压成计数占位。
 */
export function formatRunForLlm(run, maxInputChars = undefined, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const profile = config.compactProfile
  const isWorkAware = profile !== 'companion' && config.includeToolDigest !== false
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
 * 折后轻量质检：自动剥离模型客套开场白/外层代码块/系统噪音行，
 * 拦截明显敷衍、空壳、拒答或提示注入输出，不合格时触发平滑回退本地规则摘要。
 */
export function validateAndCleanLlmSummary(rawText, run, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  let text = redactSensitiveText(String(rawText ?? '').trim())
  if (!text) return { ok: false, reason: 'empty_output', text: '' }

  if (/^```[a-z0-9_-]*\n[\s\S]*\n```$/i.test(text)) {
    text = text.replace(/^```[a-z0-9_-]*\n/i, '').replace(/\n```$/, '').trim()
  }

  const lines = text.split(/\r?\n/)
  while (lines.length > 1 && LLM_PREAMBLE_LINE_RES.some((re) => re.test(lines[0].trim()))) {
    lines.shift()
  }
  text = lines.join('\n').trim()

  text = scrubTombstoneNoiseText(text, config.userName)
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
export function recallRawEvents(events = [], options = {}) {
  const {
    startSeq,
    endSeq,
    query = '',
    includeTools = false,
    maxChars = 6000,
    config: rawConfig = {},
  } = options
  const config = normalizeConfig(rawConfig)
  const userLabel = config.userName || '对方'
  const assistantLabel = config.assistantName || '我'
  const budget = Math.max(
    500,
    Math.min(12000, Number.isFinite(maxChars) ? Math.floor(maxChars) : 6000)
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
      const txt = sanitizeTranscriptText(extractEventText(ev))
      if (!txt) continue
      matchedCount += 1
      const clamped = clampText(txt, 400)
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

export function summarizeRunLocally(run, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const events = Array.isArray(run?.events) ? run.events : []
  const userLabel = config.userName || '用户'
  const isWorkProfile = config.compactProfile === 'work'
  const isCompanionProfile = config.compactProfile === 'companion'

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
    if (isCompanionProfile || config.includeToolDigest === false) return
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

export async function buildSummaryDetailed(run, rawConfig = {}, summarizer = null) {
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
  const activeSurface = getActiveSurfaceEvents(sorted)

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
      const clean = line.replace(/^[-*•\d.)、\s]+/, '').trim()
      if (clean.length < 6) continue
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

export async function buildColdArchiveImpressionDetailed(run, rawConfig = {}, summarizer = null) {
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
      const cleaned = typeof rawText === 'string' ? cleanLlmSummaryOutput(rawText, budget) : ''
      if (cleaned && cleaned.length >= 12) {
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

  const activeSurface = getActiveSurfaceEvents(sorted)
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

  const plan = planCompaction(sorted, effectiveConfig, {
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

  const activeSurface = getActiveSurfaceEvents(sorted)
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

// 载体 → 原消息（位置 / 时间）的索引：载体是新追加的事件，seq 与 time 都是清理那一刻的；
// 工作台分轮、摘要时间戳等需要沿用被并入原话的位置与时间。按对象身份缓存，事件重新加载后自动重建。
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

  const activeSurface = getActiveSurfaceEvents(sorted)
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
