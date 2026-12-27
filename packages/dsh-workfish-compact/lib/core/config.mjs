import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const COMPACT_PROFILES = Object.freeze(['hybrid', 'work', 'companion'])

export const PROFILE_PROMPTS = Object.freeze({
  hybrid: [
    '请将以下较早的对话与干活记录压缩为一条「干活+陪伴双轨」短期记忆事实备忘：',
    '1. 【对话与约定】优先保留对方（用户）真正说过的有内容的原话、需求、情绪、日常细节、明确拍板的决定与未完待办；我自己的回复只用平实短句记关键结论、承诺与待办，不要照搬我过去端着、书面长句、排比式认错或自我剖析的说话腔调；若对方中途纠正过我的语气、称呼、身份设定或相处方式，只记录最新达成的共识，不要复读旧说法或旧口吻；',
    '2. 【改动与工程锚点】如本段涉及写代码、排障、配置或运行命令，必须保留改动过的文件路径/符号、关键命令与验证结果（通过/失败及根因）、commit/版本/路由等硬锚点；纯闲聊段无需硬写工程区；',
    '3. 略去「试试」「继续」「好的」等纯短口令及重复试错废日志，每条尽量带日期或场景，用简洁要点记经过（第一人称「我」仅用于指代自己，不仿写修辞、不写评价），严格控制在字数上限以内。',
  ].join('\n'),
  work: [
    '请将以下较早的工程协作记录压缩为一条简洁可续接的工程台账备忘：',
    '1. 最高优先级保留：明确需求与技术判决及理由、改动过的文件路径/行号/符号、执行过的关键命令与测试结果、报错原文与根因、commit/版本号、以及尚未完成的 Open TODO；',
    '2. 略去寒暄、纯口令与冗长的中间试错日志，保留后续能直接接着干活所需的硬信息；',
    '3. 尽量带上时间与具体路径，严格控制在字数上限以内。',
  ].join('\n'),
  companion: [
    '请将以下较早的对话记录压缩为一条简洁的日常陪伴事实备忘：',
    '1. 优先保留对方（用户）真正说过的有内容的原话、想法、情绪、日常琐事、人物互动、约定与没做完的事；我自己的回复只用平实短句记事实结论、承诺与待办，不要照搬我过去端着、书面长句、排比式认错或自我剖析的说话腔调；',
    '2. 若对方中途纠正过我的语气、称呼、身份设定或相处方式，只记录最新达成的共识与改动结论，不要复读已经被纠正掉的旧说法或旧口吻；',
    '3. 略去纯操作短口令与冗长工具细节，每条尽量带上日期或场景，用简洁要点记经过（第一人称「我」仅用于指代自己，不仿写修辞、不写评价），严格控制在字数上限以内。',
  ].join('\n'),
})

export const DEFAULT_SUMMARY_PROMPT = PROFILE_PROMPTS.hybrid

export function getDefaultPromptForProfile(profile = 'hybrid') {
  return PROFILE_PROMPTS[profile] || PROFILE_PROMPTS.hybrid
}

export const MAX_SUMMARY_PROMPT_CHARS = 2000
export const TARGET_MODES = Object.freeze(['auto', 'manual', 'all'])
export const CURATE_POLICIES = Object.freeze(['off', 'pin_only', 'auto', 'draft'])
export const CURATE_MODES = Object.freeze(['auto', 'wake', 'background'])

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  autoCompact: true,
  compactProfile: 'hybrid',
  includeToolDigest: true,
  appendMissingAnchors: true,
  targetMode: 'auto',
  autoDetectPlugins: true,
  sessionIds: [],
  excludeSessionIds: [],
  workdirs: [],
  thresholdChars: 70000,
  thresholdContextPercent: 18,
  contextPercentGraceTurns: 15,
  keepRecentTurns: 8,
  maxSummaryChars: 4000,
  replyMaxChars: 300,
  replySentenceLimit: 2,
  assistantName: '',
  userName: '',
  summaryPrompt: DEFAULT_SUMMARY_PROMPT,
  useLlm: true,
  summarizationProvider: '',
  summarizationModel: '',
  maxRunsPerTurn: 2,
  minBatchChars: 24000,
  minBatchTurns: 6,
  llmTimeoutMs: 45000,
  rollupEnabled: true,
  rollupMinTombstones: 12,
  rollupKeepRecentTombstones: 8,
  rollupBatchSize: 8,
  rollupMaxSummaryChars: 5000,
  coldArchiveEnabled: false,
  coldArchiveTriggerChars: 150000,
  coldArchiveKeepRecent: 16,
  coldArchiveBatchSize: 20,
  coldArchiveMaxImpressionChars: 500,
  coldArchiveDir: '',
  memuCoordination: 'auto',
  memuRespectCursor: true,
  memuProtectNodes: true,
  memuEmergencyPercent: 150,
  memuUnknownMaxYieldMin: 20,
  curatePolicy: 'auto',
  curateMode: 'auto',
  curateScheduleEnabled: false,
  curateWindowStart: '03:00',
  curateWindowEnd: '05:00',
  curateIdleMinutes: 30,
  curateCooldownHours: 24,
  curateMaxPins: 6,
  curateMaxPinPercent: 20,
  curateMaxRewritesPerPass: 3,
  ignoreSourceKinds: [],
  debug: false,
})

function toFiniteInt(value, fallback, min, max = Infinity) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  const intVal = Math.floor(value)
  if (intVal < min) return min
  if (intVal > max) return max
  return intVal
}

export function normalizeSid(sid) {
  return String(sid ?? '').trim().replace(/^session-/, '')
}

const MEMU_INTERNAL_SID_RE = /^memu-(?:worker|fork|consolidate|maintenance)-/i
const MEMU_INTERNAL_PRESET_RE = /^memu-fork-/i

/**
 * 判定会话是否为 dsh-memu-memory 内部后台整理/维护专用会话（严禁纳入短期压缩）。
 */
export function isMemuInternalSession(sessionId, raw = null) {
  const sid = normalizeSid(sessionId || raw?.sessionId || raw?.id || raw?.header?.id || '')
  if (sid && MEMU_INTERNAL_SID_RE.test(sid)) return true
  if (raw) {
    const preset = String(raw.agentPreset || raw.header?.agentPreset || '').trim()
    if (preset && MEMU_INTERNAL_PRESET_RE.test(preset)) return true
    if (
      raw.consolidationFork === true ||
      raw.header?.consolidationFork === true ||
      Boolean(raw.memoryOwnerSessionId)
    ) {
      return true
    }
  }
  return false
}

function normalizeSidList(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    const sid = normalizeSid(item)
    if (!sid || seen.has(sid)) continue
    seen.add(sid)
    out.push(sid)
  }
  return out
}

export function normalizeDirPath(dir) {
  let s = String(dir ?? '').trim()
  if (!s) return ''
  if (s === '~') {
    s = os.homedir()
  } else if (s.startsWith('~/') || s.startsWith('~\\')) {
    s = path.join(os.homedir(), s.slice(2))
  }
  if (!s.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(s)) {
    s = path.resolve(s)
  }
  if (s.length > 1 && !/^[A-Za-z]:[\\/]$/.test(s)) {
    s = s.replace(/[\\/]+$/, '')
  }
  return s
}

export function maskDisplayPath(rawPath, dshHome = '') {
  const raw = String(rawPath ?? '').trim()
  if (!raw) return ''
  const norm = raw.replace(/\\/g, '/')
  const normCmp = normalizeDirForCompare(raw)
  if (typeof dshHome === 'string' && dshHome.trim()) {
    const homeDir = path.resolve(dshHome.trim())
    const homeCmp = normalizeDirForCompare(homeDir)
    if (normCmp === homeCmp) return '$DSH_HOME'
    if (normCmp.startsWith(`${homeCmp}/`)) {
      const baseLen = homeDir.replace(/\\/g, '/').replace(/\/+$/, '').length
      return `$DSH_HOME${norm.slice(baseLen)}`
    }
  }
  const osHome = os.homedir()
  if (osHome) {
    const osHomeNorm = osHome.replace(/\\/g, '/').replace(/\/+$/, '')
    const osHomeCmp = normalizeDirForCompare(osHome)
    if (normCmp === osHomeCmp) return '~'
    if (normCmp.startsWith(`${osHomeCmp}/`)) {
      return `~${norm.slice(osHomeNorm.length)}`
    }
  }
  return norm.replace(
    /^(?:file:\/\/\/?)?(?:\/(?:r[o]ot|home\/[^/]+|Users\/[^/]+|storage\/emulated\/\d+)|[A-Za-z]:\/Users\/[^/]+)(?=\/|$)/i,
    '~'
  )
}

export function normalizeDirForCompare(p) {
  let s = String(p ?? '').trim().replace(/\\/g, '/')
  if (!s) return ''
  if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s)) {
    s = s.replace(/\/+$/, '')
  }
  return process.platform === 'win32' || /^[A-Za-z]:\//.test(s) ? s.toLowerCase() : s
}

export function isPathInside(childPath, parentDir) {
  const child = normalizeDirForCompare(childPath)
  const parent = normalizeDirForCompare(parentDir)
  if (!child || !parent) return false
  if (child === parent) return true
  const prefix = parent.endsWith('/') ? parent : `${parent}/`
  return child.startsWith(prefix)
}

function normalizeWorkdirList(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    const norm = normalizeDirPath(item)
    const cmp = normalizeDirForCompare(norm)
    if (!norm || !cmp || seen.has(cmp)) continue
    seen.add(cmp)
    out.push(norm)
  }
  return out
}

function normalizeIgnoreSourceKinds(list) {
  if (!Array.isArray(list)) return []
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const k = item.trim().slice(0, 80)
    if (!k || k.toLowerCase() === 'user' || seen.has(k)) continue
    seen.add(k)
    out.push(k)
    if (out.length >= 50) break
  }
  return out
}

export function resolveDshHome(ctx = null, explicitDshHome = '') {
  if (typeof explicitDshHome === 'string' && explicitDshHome.trim()) {
    return path.resolve(explicitDshHome.trim())
  }
  try {
    const p = ctx?.get?.('dshHomePath') ?? ctx?.dshHomePath
    const val = typeof p === 'function' ? p() : p
    if (typeof val === 'string' && val.trim()) {
      return path.resolve(val.trim())
    }
  } catch {
    // 忽略宿主 dshHomePath 读取异常，继续按环境变量和主目录兜底
  }
  if (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim()) {
    return path.resolve(process.env.DSH_HOME.trim())
  }
  return path.join(os.homedir(), '.dsh')
}

export function resolveStateDir(ctx = null, options = {}) {
  if (typeof options?.configPath === 'string' && options.configPath.trim()) {
    return path.dirname(options.configPath.trim())
  }
  return path.join(resolveDshHome(ctx, options?.dshHome), 'workfish-compact')
}

export function resolveConfigPath(ctx = null, options = {}) {
  if (typeof options?.configPath === 'string' && options.configPath.trim()) {
    return options.configPath.trim()
  }
  return path.join(resolveStateDir(ctx, options), 'config.json')
}

export function resolveDebugLogPath(ctx = null, config = {}, options = {}) {
  if (options?.debugLogPath === null || options?.debugLogPath === false) return null
  if (typeof options?.debugLogPath === 'string' && options.debugLogPath.trim()) {
    return options.debugLogPath.trim()
  }
  if (process.env.NODE_TEST_CONTEXT) return null
  if (config?.debug !== true) return null
  return path.join(resolveStateDir(ctx, options), 'debug.log')
}

export function resolveDefaultColdArchiveRoot(ctx = null, options = {}) {
  if (typeof options?.coldArchiveRoot === 'string' && options.coldArchiveRoot.trim()) {
    return normalizeDirPath(options.coldArchiveRoot) || options.coldArchiveRoot.trim()
  }
  return path.join(resolveStateDir(ctx, options), 'cold-archives')
}

export function resolveCurationDir(ctx = null, options = {}) {
  if (typeof options?.curationDir === 'string' && options.curationDir.trim()) {
    return normalizeDirPath(options.curationDir) || options.curationDir.trim()
  }
  return path.join(resolveStateDir(ctx, options), 'curations')
}

function normalizeClockHm(value, fallback) {
  const s = String(value ?? '').trim()
  const m = s.match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return fallback
  const h = Number(m[1])
  const min = Number(m[2])
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) {
    return fallback
  }
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`
}

export function normalizeConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const targetMode = TARGET_MODES.includes(src.targetMode) ? src.targetMode : DEFAULT_CONFIG.targetMode
  const curatePolicy = CURATE_POLICIES.includes(src.curatePolicy)
    ? src.curatePolicy
    : DEFAULT_CONFIG.curatePolicy
  const curateMode = CURATE_MODES.includes(src.curateMode)
    ? src.curateMode
    : DEFAULT_CONFIG.curateMode
  const compactProfile = COMPACT_PROFILES.includes(src.compactProfile)
    ? src.compactProfile
    : DEFAULT_CONFIG.compactProfile
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_CONFIG.enabled,
    autoCompact:
      typeof src.autoCompact === 'boolean' ? src.autoCompact : DEFAULT_CONFIG.autoCompact,
    compactProfile,
    includeToolDigest:
      typeof src.includeToolDigest === 'boolean'
        ? src.includeToolDigest
        : DEFAULT_CONFIG.includeToolDigest,
    appendMissingAnchors:
      typeof src.appendMissingAnchors === 'boolean'
        ? src.appendMissingAnchors
        : DEFAULT_CONFIG.appendMissingAnchors,
    targetMode,
    autoDetectPlugins:
      typeof src.autoDetectPlugins === 'boolean'
        ? src.autoDetectPlugins
        : DEFAULT_CONFIG.autoDetectPlugins,
    sessionIds: normalizeSidList(src.sessionIds),
    excludeSessionIds: normalizeSidList(src.excludeSessionIds),
    workdirs: normalizeWorkdirList(src.workdirs),
    thresholdChars: toFiniteInt(src.thresholdChars, DEFAULT_CONFIG.thresholdChars, 100),
    thresholdContextPercent: toFiniteInt(
      src.thresholdContextPercent,
      DEFAULT_CONFIG.thresholdContextPercent,
      0,
      90
    ),
    contextPercentGraceTurns: toFiniteInt(
      src.contextPercentGraceTurns,
      DEFAULT_CONFIG.contextPercentGraceTurns,
      0,
      100
    ),
    keepRecentTurns: toFiniteInt(src.keepRecentTurns, DEFAULT_CONFIG.keepRecentTurns, 0),
    maxSummaryChars: toFiniteInt(src.maxSummaryChars, DEFAULT_CONFIG.maxSummaryChars, 100),
    replyMaxChars: toFiniteInt(src.replyMaxChars, DEFAULT_CONFIG.replyMaxChars, 40, 2000),
    replySentenceLimit: toFiniteInt(
      src.replySentenceLimit,
      DEFAULT_CONFIG.replySentenceLimit,
      1,
      10
    ),
    assistantName:
      typeof src.assistantName === 'string'
        ? src.assistantName.trim().slice(0, 40)
        : DEFAULT_CONFIG.assistantName,
    userName:
      typeof src.userName === 'string'
        ? src.userName.trim().slice(0, 40)
        : DEFAULT_CONFIG.userName,
    summaryPrompt:
      typeof src.summaryPrompt === 'string' && src.summaryPrompt.trim().length > 0
        ? src.summaryPrompt.trim().slice(0, MAX_SUMMARY_PROMPT_CHARS)
        : getDefaultPromptForProfile(compactProfile),
    useLlm: typeof src.useLlm === 'boolean' ? src.useLlm : DEFAULT_CONFIG.useLlm,
    summarizationProvider:
      typeof src.summarizationProvider === 'string'
        ? src.summarizationProvider.trim().slice(0, 120)
        : DEFAULT_CONFIG.summarizationProvider,
    summarizationModel:
      typeof src.summarizationModel === 'string'
        ? src.summarizationModel.trim().slice(0, 120)
        : DEFAULT_CONFIG.summarizationModel,
    maxRunsPerTurn: toFiniteInt(src.maxRunsPerTurn, DEFAULT_CONFIG.maxRunsPerTurn, 1, 10),
    minBatchChars: toFiniteInt(src.minBatchChars, DEFAULT_CONFIG.minBatchChars, 0, 500000),
    minBatchTurns: toFiniteInt(src.minBatchTurns, DEFAULT_CONFIG.minBatchTurns, 0, 100),
    llmTimeoutMs: toFiniteInt(src.llmTimeoutMs, DEFAULT_CONFIG.llmTimeoutMs, 5000, 180000),
    rollupEnabled:
      typeof src.rollupEnabled === 'boolean' ? src.rollupEnabled : DEFAULT_CONFIG.rollupEnabled,
    rollupMinTombstones: toFiniteInt(
      src.rollupMinTombstones,
      DEFAULT_CONFIG.rollupMinTombstones,
      4,
      200
    ),
    rollupKeepRecentTombstones: toFiniteInt(
      src.rollupKeepRecentTombstones,
      DEFAULT_CONFIG.rollupKeepRecentTombstones,
      0,
      100
    ),
    rollupBatchSize: toFiniteInt(src.rollupBatchSize, DEFAULT_CONFIG.rollupBatchSize, 3, 20),
    rollupMaxSummaryChars: toFiniteInt(
      src.rollupMaxSummaryChars,
      DEFAULT_CONFIG.rollupMaxSummaryChars,
      300,
      16000
    ),
    coldArchiveEnabled:
      typeof src.coldArchiveEnabled === 'boolean'
        ? src.coldArchiveEnabled
        : DEFAULT_CONFIG.coldArchiveEnabled,
    coldArchiveTriggerChars: toFiniteInt(
      src.coldArchiveTriggerChars,
      DEFAULT_CONFIG.coldArchiveTriggerChars,
      10000,
      2000000
    ),
    coldArchiveKeepRecent: toFiniteInt(
      src.coldArchiveKeepRecent,
      DEFAULT_CONFIG.coldArchiveKeepRecent,
      2,
      100
    ),
    coldArchiveBatchSize: toFiniteInt(
      src.coldArchiveBatchSize,
      DEFAULT_CONFIG.coldArchiveBatchSize,
      3,
      80
    ),
    coldArchiveMaxImpressionChars: toFiniteInt(
      src.coldArchiveMaxImpressionChars,
      DEFAULT_CONFIG.coldArchiveMaxImpressionChars,
      120,
      2000
    ),
    coldArchiveDir:
      typeof src.coldArchiveDir === 'string' && src.coldArchiveDir.trim()
        ? normalizeDirPath(src.coldArchiveDir).slice(0, 260)
        : DEFAULT_CONFIG.coldArchiveDir,
    memuCoordination: src.memuCoordination === 'off' ? 'off' : 'auto',
    memuRespectCursor:
      typeof src.memuRespectCursor === 'boolean' ? src.memuRespectCursor : DEFAULT_CONFIG.memuRespectCursor,
    memuProtectNodes:
      typeof src.memuProtectNodes === 'boolean' ? src.memuProtectNodes : DEFAULT_CONFIG.memuProtectNodes,
    memuEmergencyPercent: toFiniteInt(src.memuEmergencyPercent, DEFAULT_CONFIG.memuEmergencyPercent, 100, 500),
    memuUnknownMaxYieldMin: toFiniteInt(src.memuUnknownMaxYieldMin, DEFAULT_CONFIG.memuUnknownMaxYieldMin, 1, 240),
    curatePolicy,
    curateMode,
    curateScheduleEnabled:
      typeof src.curateScheduleEnabled === 'boolean'
        ? src.curateScheduleEnabled
        : DEFAULT_CONFIG.curateScheduleEnabled,
    curateWindowStart: normalizeClockHm(src.curateWindowStart, DEFAULT_CONFIG.curateWindowStart),
    curateWindowEnd: normalizeClockHm(src.curateWindowEnd, DEFAULT_CONFIG.curateWindowEnd),
    curateIdleMinutes: toFiniteInt(src.curateIdleMinutes, DEFAULT_CONFIG.curateIdleMinutes, 5, 720),
    curateCooldownHours: toFiniteInt(
      src.curateCooldownHours,
      DEFAULT_CONFIG.curateCooldownHours,
      1,
      168
    ),
    curateMaxPins: toFiniteInt(src.curateMaxPins, DEFAULT_CONFIG.curateMaxPins, 0, 20),
    curateMaxPinPercent: toFiniteInt(
      src.curateMaxPinPercent,
      DEFAULT_CONFIG.curateMaxPinPercent,
      0,
      50
    ),
    curateMaxRewritesPerPass: toFiniteInt(
      src.curateMaxRewritesPerPass,
      DEFAULT_CONFIG.curateMaxRewritesPerPass,
      1,
      10
    ),
    ignoreSourceKinds: normalizeIgnoreSourceKinds(src.ignoreSourceKinds),
    debug: typeof src.debug === 'boolean' ? src.debug : DEFAULT_CONFIG.debug,
  }
}

/**
 * 计算当前摘要配置的生效路径、各层优先级与失效提示，避免 useLlm / compactProfile / summaryPrompt /
 * maxSummaryChars 等配置项叠加时出现静默失效或优先级不清。
 */
export function resolveSummaryConfigPriority(rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const mode = config.useLlm ? 'llm' : 'local'
  const profileDefaultPrompt = getDefaultPromptForProfile(config.compactProfile).trim()
  const isCustomSummaryPrompt =
    config.summaryPrompt.trim().length > 0 && config.summaryPrompt.trim() !== profileDefaultPrompt

  const activeControls = config.useLlm
    ? [
        'useLlm',
        'maxSummaryChars',
        'rollupMaxSummaryChars',
        'summaryPrompt',
        'compactProfile',
        'includeToolDigest',
        'appendMissingAnchors',
        'summarizationProvider',
        'summarizationModel',
        'llmTimeoutMs',
        'ignoreSourceKinds',
      ]
    : [
        'useLlm',
        'maxSummaryChars',
        'replyMaxChars',
        'replySentenceLimit',
        'rollupMaxSummaryChars',
        'compactProfile',
        'includeToolDigest',
        'ignoreSourceKinds',
      ]

  const inactiveControls = config.useLlm
    ? []
    : [
        'summaryPrompt',
        'appendMissingAnchors',
        'summarizationProvider',
        'summarizationModel',
        'llmTimeoutMs',
      ]

  const precedence = [
    {
      level: 'P1',
      scope: 'mode',
      rule: '路径总控（useLlm）：true 走模型生成摘要；false 直接走本地规则摘要并忽略 summaryPrompt、折后补漏与模型路由项（includeToolDigest 在两条路径下均控制是否附带工具/工程锚点）。',
    },
    {
      level: 'P2',
      scope: 'length',
      rule: '字数硬上限（maxSummaryChars / replyMaxChars / replySentenceLimit / rollupMaxSummaryChars）：总字数上限对模型与本地规则均生效；replyMaxChars 与 replySentenceLimit 控制本地规则与回退兜底时的单条回复保留额度。',
    },
    {
      level: 'P3',
      scope: 'prompt',
      rule: '提示词优先级（仅 useLlm: true）：硬约束（字数/人称/纯正文） > 用户自定义 summaryPrompt > compactProfile 风格默认规则；冲突时以自定义 summaryPrompt 为准。',
    },
    {
      level: 'P4',
      scope: 'route',
      rule: '模型路由与回退（仅 useLlm: true）：显式 summarizationProvider/Model > 当前会话模型 > 失败/超时/质检未过时自动回退本地规则。',
    },
    {
      level: 'P5',
      scope: 'filter',
      rule: '唤醒与桥过滤优先级：用户显式 ignoreSourceKinds > 外部人类聊天桥（bridge: true，降权保底保留） > 内置自主唤醒与跨对话桥唤醒过滤。',
    },
  ]

  const warnings = []
  if (!config.useLlm) {
    if (isCustomSummaryPrompt) {
      warnings.push(
        '当前为仅本地规则模式（useLlm: false），自定义 summaryPrompt 不会生效；调整本地摘要内容请修改 maxSummaryChars、replyMaxChars、replySentenceLimit、compactProfile 或 includeToolDigest，或开启 useLlm: true。'
      )
    } else {
      warnings.push(
        '当前为仅本地规则模式（useLlm: false）：summaryPrompt、折后锚点补漏与摘要模型路由项不生效，本地摘要由 maxSummaryChars、replyMaxChars、replySentenceLimit、compactProfile、includeToolDigest 与唤醒过滤控制。'
      )
    }
  }

  return {
    mode,
    useLlm: config.useLlm,
    compactProfile: config.compactProfile,
    maxSummaryChars: config.maxSummaryChars,
    rollupMaxSummaryChars: config.rollupMaxSummaryChars,
    isCustomSummaryPrompt,
    activeControls,
    inactiveControls,
    precedence,
    warnings,
  }
}

const corruptedConfigMap = new Map()

function parseConfigObjectSync(filePath) {
  const rawText = fs.readFileSync(filePath, 'utf8')
  const parsed = JSON.parse(rawText)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('配置文件根节点必须为 JSON 对象')
  }
  return parsed
}

function quarantineCorruptedConfigSync(configPath, err) {
  const absPath = path.resolve(configPath)
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
  const backupPath = `${configPath}.bad-${suffix}`
  try {
    if (fs.existsSync(configPath)) {
      fs.renameSync(configPath, backupPath)
    }
  } catch {
    // 忽略备份重命名异常
  }
  const errMsg = String(err?.message ?? err)
  const info = { backupPath, error: errMsg, time: Date.now() }
  corruptedConfigMap.set(absPath, info)
  console.warn(`[compact-config] 配置文件损坏，已隔离备份至 ${path.basename(backupPath)}：${errMsg}`)
  return info
}

export function getConfigCorruptionState(configPath = resolveConfigPath()) {
  if (!configPath) return null
  const absPath = path.resolve(configPath)
  if (fs.existsSync(absPath)) {
    try {
      parseConfigObjectSync(absPath)
      corruptedConfigMap.delete(absPath)
      return null
    } catch {
      // 配置文件仍无效
    }
  }
  return corruptedConfigMap.get(absPath) ?? null
}

export function loadConfig(configPath = resolveConfigPath()) {
  if (!configPath) return normalizeConfig()
  const absPath = path.resolve(configPath)
  if (!fs.existsSync(absPath)) {
    return normalizeConfig()
  }
  try {
    const parsed = parseConfigObjectSync(absPath)
    corruptedConfigMap.delete(absPath)
    return normalizeConfig(parsed)
  } catch (err) {
    quarantineCorruptedConfigSync(absPath, err)
    return normalizeConfig()
  }
}

function sleepSyncMs(ms) {
  if (!(ms > 0)) return
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // 忽略不支持 Atomics.wait 的环境
  }
}

function isPidDead(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return false
  } catch (err) {
    return err?.code === 'ESRCH'
  }
}

function withConfigLockSync(configPath, fn) {
  const absPath = path.resolve(configPath)
  const lockPath = `${absPath}.lock`
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })

  let acquired = false
  for (let attempt = 1; attempt <= 25; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600)
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, time: Date.now() }), 'utf8')
      } finally {
        fs.closeSync(fd)
      }
      acquired = true
      break
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
      let cleared = false
      try {
        const st = fs.statSync(lockPath)
        let ownerPid = 0
        try {
          const meta = JSON.parse(fs.readFileSync(lockPath, 'utf8'))
          ownerPid = Number(meta?.pid) || 0
        } catch {
          // 忽略锁文件读取错误
        }
        if (Date.now() - st.mtimeMs > 10000 || (ownerPid > 0 && ownerPid !== process.pid && isPidDead(ownerPid))) {
          fs.unlinkSync(lockPath)
          cleared = true
        }
      } catch (statErr) {
        if (statErr?.code === 'ENOENT') cleared = true
      }
      if (!cleared) {
        sleepSyncMs(15 * Math.min(attempt, 6))
      }
    }
  }

  if (!acquired) {
    const err = new Error('配置文件锁繁忙，请稍后重试')
    err.code = 'CONFIG_LOCK_BUSY'
    throw err
  }

  try {
    return fn()
  } finally {
    try {
      fs.unlinkSync(lockPath)
    } catch {
      // 忽略解锁异常
    }
  }
}

function atomicReplaceFileSync(tmpPath, targetPath) {
  const retryCodes = new Set(['EPERM', 'EBUSY', 'EACCES'])
  let lastErr = null
  try {
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      try {
        fs.renameSync(tmpPath, targetPath)
        return
      } catch (err) {
        lastErr = err
        if (!retryCodes.has(err?.code)) {
          throw err
        }
        sleepSyncMs(15 * attempt)
      }
    }
    if (lastErr) throw lastErr
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath)
    } catch {
      // 忽略临时文件清理失败
    }
    throw err
  }
}

export function saveConfig(patchOrUpdater = {}, configPath = resolveConfigPath(), options = {}) {
  const absPath = path.resolve(configPath)
  return withConfigLockSync(absPath, () => {
    let current
    if (fs.existsSync(absPath)) {
      try {
        const parsed = parseConfigObjectSync(absPath)
        corruptedConfigMap.delete(absPath)
        current = normalizeConfig(parsed)
      } catch (err) {
        const info = quarantineCorruptedConfigSync(absPath, err)
        if (options?.allowOverwriteCorrupted !== true) {
          const corruptedErr = new Error(
            `配置文件已损坏，拒绝静默覆盖（原文件已备份至 ${path.basename(info.backupPath)}）`
          )
          corruptedErr.code = 'CONFIG_CORRUPTED'
          corruptedErr.backupPath = info.backupPath
          throw corruptedErr
        }
        current = normalizeConfig()
      }
    } else if (corruptedConfigMap.has(absPath) && options?.allowOverwriteCorrupted !== true) {
      const info = corruptedConfigMap.get(absPath)
      const corruptedErr = new Error(
        `上次读取配置文件失败并已备份至 ${path.basename(info.backupPath)}，拒绝覆盖写入默认值`
      )
      corruptedErr.code = 'CONFIG_CORRUPTED'
      corruptedErr.backupPath = info.backupPath
      throw corruptedErr
    } else {
      current = normalizeConfig()
    }

    const patch =
      typeof patchOrUpdater === 'function' ? patchOrUpdater(current) : patchOrUpdater
    const next = normalizeConfig({
      ...current,
      ...(patch && typeof patch === 'object' ? patch : {}),
    })

    const dir = path.dirname(absPath)
    fs.mkdirSync(dir, { recursive: true })

    const tmpPath = `${absPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    const fd = fs.openSync(tmpPath, 'wx', 0o600)
    try {
      fs.writeFileSync(fd, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
      try {
        fs.fsyncSync(fd)
      } catch {
        // 部分虚拟文件系统可能不支持 fsync
      }
    } finally {
      fs.closeSync(fd)
    }
    atomicReplaceFileSync(tmpPath, absPath)
    corruptedConfigMap.delete(absPath)

    return next
  })
}

export function bindSessionInConfig(sessionId, configPath = resolveConfigPath()) {
  const sid = normalizeSid(sessionId)
  if (!sid) return loadConfig(configPath)
  return saveConfig(
    (current) => ({
      sessionIds: current.sessionIds.includes(sid)
        ? current.sessionIds
        : [...current.sessionIds, sid],
      excludeSessionIds: current.excludeSessionIds.filter((id) => id !== sid),
    }),
    configPath
  )
}

export function unbindSessionInConfig(
  sessionId,
  configPath = resolveConfigPath(),
  { addToExclude = true } = {}
) {
  const sid = normalizeSid(sessionId)
  if (!sid) return loadConfig(configPath)
  return saveConfig(
    (current) => ({
      sessionIds: current.sessionIds.filter((id) => id !== sid),
      excludeSessionIds:
        addToExclude && !current.excludeSessionIds.includes(sid)
          ? [...current.excludeSessionIds, sid]
          : current.excludeSessionIds,
    }),
    configPath
  )
}

export function clearSessionOverrideInConfig(sessionId, configPath = resolveConfigPath()) {
  const sid = normalizeSid(sessionId)
  if (!sid) return loadConfig(configPath)
  return saveConfig(
    (current) => ({
      sessionIds: current.sessionIds.filter((id) => id !== sid),
      excludeSessionIds: current.excludeSessionIds.filter((id) => id !== sid),
    }),
    configPath
  )
}

function safeReadJson(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

export function discoverCompanionSessions(options = {}) {
  const bySessionId = new Map()
  const dshFishSet = new Set()
  const dafeiyuSet = new Set()
  const biliWhaleSet = new Set()
  const dshPerchSet = new Set()

  const add = (rawSid, sourceTag, bucketSet) => {
    const sid = normalizeSid(rawSid)
    if (!sid) return
    let tags = bySessionId.get(sid)
    if (!tags) {
      tags = []
      bySessionId.set(sid, tags)
    }
    if (!tags.includes(sourceTag)) {
      tags.push(sourceTag)
    }
    if (bucketSet) {
      bucketSet.add(sid)
    }
  }

  const hasExplicitFileOverrides =
    options?.homeJsonPath !== undefined || options?.lockJsonPath !== undefined
  const effectiveDshHome =
    typeof options?.dshHome === 'string' && options.dshHome.trim()
      ? path.resolve(options.dshHome.trim())
      : hasExplicitFileOverrides
        ? null
        : resolveDshHome(options?.ctx ?? null)

  // 1. @ssamurias/dsh-fish: home.json + fish-target-lock.json
  const homeCandidates = []
  if (typeof options?.homeJsonPath === 'string' && options.homeJsonPath.trim()) {
    homeCandidates.push(options.homeJsonPath.trim())
  } else {
    const fishDirs = []
    if (typeof options?.fishHomeDir === 'string' && options.fishHomeDir.trim()) {
      fishDirs.push(path.resolve(options.fishHomeDir.trim()))
    } else {
      if (typeof process.env.DSH_FISH_HOME === 'string' && process.env.DSH_FISH_HOME.trim()) {
        fishDirs.push(path.resolve(process.env.DSH_FISH_HOME.trim()))
      }
      if (effectiveDshHome) {
        fishDirs.push(path.join(path.dirname(effectiveDshHome), '.dsh-fish'))
      }
      if (!options?.dshHome) {
        fishDirs.push(path.join(os.homedir(), '.dsh-fish'))
      }
    }
    const seenDirs = new Set()
    for (const dir of fishDirs) {
      const cmp = normalizeDirForCompare(dir)
      if (!cmp || seenDirs.has(cmp)) continue
      seenDirs.add(cmp)
      homeCandidates.push(path.join(dir, 'home.json'))
    }
  }

  for (const homeFile of homeCandidates) {
    const data = safeReadJson(homeFile)
    if (!data) continue
    add(data.sessionId, 'auto:dsh-fish', dshFishSet)
    add(data.rotatedTo, 'auto:dsh-fish', dshFishSet)
    add(data.rotatedFrom, 'auto:dsh-fish', dshFishSet)
    add(data.wokeFor, 'auto:dsh-fish', dshFishSet)
    if (Array.isArray(data.pressureRoomIds)) {
      for (const id of data.pressureRoomIds) {
        add(id, 'auto:dsh-fish', dshFishSet)
      }
    }
    if (data.pressureRoomLinks && typeof data.pressureRoomLinks === 'object') {
      for (const [k, v] of Object.entries(data.pressureRoomLinks)) {
        add(k, 'auto:dsh-fish', dshFishSet)
        add(v, 'auto:dsh-fish', dshFishSet)
      }
    }
  }

  const lockFile =
    options?.lockJsonPath !== undefined
      ? options.lockJsonPath
      : effectiveDshHome
        ? path.join(effectiveDshHome, 'fish-target-lock.json')
        : null
  if (typeof lockFile === 'string' && lockFile.trim()) {
    const lockData = safeReadJson(lockFile.trim())
    if (lockData && lockData.enabled !== false && lockData.sessionId) {
      add(lockData.sessionId, 'auto:dsh-fish-lock', dshFishSet)
    }
  }

  // 2. dsh-dafeiyu-life: $DSH_HOME/bili-duty/config.json
  if (effectiveDshHome) {
    const dafeiyuCfg = safeReadJson(path.join(effectiveDshHome, 'bili-duty', 'config.json'))
    if (dafeiyuCfg?.mainSessionId) {
      add(dafeiyuCfg.mainSessionId, 'auto:dafeiyu-life', dafeiyuSet)
    }
  }

  // 3. mino-bili-whale / dsh-bili-whale: $DSH_HOME/whale-session.json & whale-session-*.json
  if (effectiveDshHome) {
    const whaleFiles = new Set([path.join(effectiveDshHome, 'whale-session.json')])
    try {
      const entries = fs.readdirSync(effectiveDshHome, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isFile() && !entry.isSymbolicLink?.()) continue
        if (/^whale-session(?:-[0-9a-zA-Z_-]+)?\.json$/.test(entry.name)) {
          whaleFiles.add(path.join(effectiveDshHome, entry.name))
        }
      }
    } catch {
      // 忽略目录枚举异常
    }
    for (const whaleFile of whaleFiles) {
      const whaleSession = safeReadJson(whaleFile)
      if (!whaleSession) continue
      add(whaleSession.id, 'auto:bili-whale', biliWhaleSet)
      add(whaleSession.sessionId, 'auto:bili-whale', biliWhaleSet)
      add(whaleSession.rotatedFrom, 'auto:bili-whale', biliWhaleSet)
      add(whaleSession.rotatedTo, 'auto:bili-whale', biliWhaleSet)
    }
  }

  // 4. dsh-perch: .dsh-perch/home.json
  const perchDirs = []
  if (typeof options?.perchHomeDir === 'string' && options.perchHomeDir.trim()) {
    perchDirs.push(path.resolve(options.perchHomeDir.trim()))
  } else if (!hasExplicitFileOverrides) {
    if (typeof process.env.DSH_PERCH_HOME === 'string' && process.env.DSH_PERCH_HOME.trim()) {
      perchDirs.push(path.resolve(process.env.DSH_PERCH_HOME.trim()))
    }
    if (effectiveDshHome) {
      perchDirs.push(path.join(effectiveDshHome, '.dsh-perch'))
      perchDirs.push(path.join(path.dirname(effectiveDshHome), '.dsh-perch'))
    }
    if (!options?.dshHome) {
      perchDirs.push(path.join(os.homedir(), '.dsh-perch'))
    }
  }
  const seenPerchDirs = new Set()
  for (const dir of perchDirs) {
    const cmp = normalizeDirForCompare(dir)
    if (!cmp || seenPerchDirs.has(cmp)) continue
    seenPerchDirs.add(cmp)
    const perchHome = safeReadJson(path.join(dir, 'home.json'))
    if (!perchHome) continue
    add(perchHome.sessionId, 'auto:dsh-perch', dshPerchSet)
    add(perchHome.rotatedTo, 'auto:dsh-perch', dshPerchSet)
    add(perchHome.rotatedFrom, 'auto:dsh-perch', dshPerchSet)
    add(perchHome.wokeFor, 'auto:dsh-perch', dshPerchSet)
    if (Array.isArray(perchHome.pressureRoomIds)) {
      for (const id of perchHome.pressureRoomIds) {
        add(id, 'auto:dsh-perch', dshPerchSet)
      }
    }
    if (perchHome.pressureRoomLinks && typeof perchHome.pressureRoomLinks === 'object') {
      for (const [k, v] of Object.entries(perchHome.pressureRoomLinks)) {
        add(k, 'auto:dsh-perch', dshPerchSet)
        add(v, 'auto:dsh-perch', dshPerchSet)
      }
    }
  }

  return {
    bySessionId,
    summary: {
      dshFish: [...dshFishSet],
      dafeiyuLife: [...dafeiyuSet],
      biliWhale: [...biliWhaleSet],
      dshPerch: [...dshPerchSet],
    },
  }
}

export function matchTargetSession(
  sessionInfo = {},
  rawConfig = {},
  discoveryOptions = {}
) {
  const { sessionId, cwd = '' } = sessionInfo || {}
  const config = normalizeConfig(rawConfig)
  const sid = normalizeSid(sessionId)
  if (!sid) {
    return { matched: false, reason: 'missing_session_id', sources: [] }
  }
  if (isMemuInternalSession(sid, sessionInfo)) {
    return { matched: false, reason: 'memu_internal_session', sources: [] }
  }

  if (config.excludeSessionIds.includes(sid)) {
    return { matched: false, reason: 'excluded', sources: ['excluded'] }
  }

  if (config.sessionIds.includes(sid)) {
    return { matched: true, reason: 'bound_session', sources: ['bound_session'] }
  }

  if (typeof cwd === 'string' && cwd.trim()) {
    for (const dir of config.workdirs) {
      if (isPathInside(cwd, dir)) {
        return { matched: true, reason: 'matched_workdir', sources: [`workdir:${dir}`] }
      }
    }
  }

  if (config.targetMode === 'auto' && config.autoDetectPlugins !== false) {
    const discovery = discoveryOptions?.discovery ?? discoverCompanionSessions(discoveryOptions)
    const hit = discovery.bySessionId.get(sid)
    if (hit && hit.length > 0) {
      return { matched: true, reason: 'auto_detected', sources: [...hit] }
    }
  }

  if (config.targetMode === 'all') {
    const dshHome = resolveDshHome(discoveryOptions?.ctx ?? null, discoveryOptions?.dshHome)
    if (typeof cwd === 'string' && cwd.trim() && isPathInside(cwd, path.join(dshHome, 'fishbowl-town'))) {
      return { matched: false, reason: 'ephemeral_town_session', sources: [] }
    }
    return { matched: true, reason: 'mode_all', sources: ['mode_all'] }
  }

  return { matched: false, reason: 'unmatched', sources: [] }
}
