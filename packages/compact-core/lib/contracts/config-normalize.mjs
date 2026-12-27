import os from 'node:os'
import path from 'node:path'
import { COMPACT_PROFILES, PRESET, PROFILE_PROMPTS } from './preset.mjs'
import { CURATE_MODES, CURATE_POLICIES, TARGET_MODES } from './settings-schema.mjs'

export { COMPACT_PROFILES, CURATE_MODES, CURATE_POLICIES, PROFILE_PROMPTS, TARGET_MODES }

export const DEFAULT_SUMMARY_PROMPT = PRESET.defaultSummaryPrompt

export function getDefaultPromptForProfile(profile = PRESET.defaultCompactProfile) {
  if (!PRESET.supportProfiles) return DEFAULT_SUMMARY_PROMPT
  return PROFILE_PROMPTS[profile] || DEFAULT_SUMMARY_PROMPT
}

export const MAX_SUMMARY_PROMPT_CHARS = 2000

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  autoCompact: true,
  ...(PRESET.supportProfiles
    ? {
        compactProfile: PRESET.defaultCompactProfile,
        includeToolDigest: PRESET.defaultIncludeToolDigest,
        appendMissingAnchors: PRESET.defaultAppendMissingAnchors,
      }
    : {}),
  targetMode: 'auto',
  autoDetectPlugins: true,
  sessionIds: [],
  excludeSessionIds: [],
  workdirs: [],
  thresholdChars: PRESET.defaultThresholdChars,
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
  observationMaskingEnabled: PRESET.defaultObservationMaskingEnabled,
  observationMaskMinChars: PRESET.defaultObservationMaskMinChars,
  phoneSkillsStripEnabled: PRESET.defaultPhoneSkillsStripEnabled,
  anchoredSummaryEnabled: false,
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
  memuEmergencyContextPercent: 0,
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
  return path.join(resolveDshHome(ctx, options?.dshHome), PRESET.configDirName)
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
    : PRESET.defaultCompactProfile
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_CONFIG.enabled,
    autoCompact:
      typeof src.autoCompact === 'boolean' ? src.autoCompact : DEFAULT_CONFIG.autoCompact,
    ...(PRESET.supportProfiles
      ? {
          compactProfile,
          includeToolDigest:
            typeof src.includeToolDigest === 'boolean'
              ? src.includeToolDigest
              : DEFAULT_CONFIG.includeToolDigest,
          appendMissingAnchors:
            typeof src.appendMissingAnchors === 'boolean'
              ? src.appendMissingAnchors
              : DEFAULT_CONFIG.appendMissingAnchors,
        }
      : {}),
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
    observationMaskingEnabled:
      typeof src.observationMaskingEnabled === 'boolean'
        ? src.observationMaskingEnabled
        : DEFAULT_CONFIG.observationMaskingEnabled,
    observationMaskMinChars: toFiniteInt(
      src.observationMaskMinChars,
      DEFAULT_CONFIG.observationMaskMinChars,
      400,
      50000
    ),
    phoneSkillsStripEnabled:
      typeof src.phoneSkillsStripEnabled === 'boolean'
        ? src.phoneSkillsStripEnabled
        : DEFAULT_CONFIG.phoneSkillsStripEnabled,
    anchoredSummaryEnabled:
      typeof src.anchoredSummaryEnabled === 'boolean'
        ? src.anchoredSummaryEnabled
        : Boolean(PRESET.supportProfiles && compactProfile === 'work'),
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
    memuEmergencyContextPercent: toFiniteInt(
      src.memuEmergencyContextPercent,
      DEFAULT_CONFIG.memuEmergencyContextPercent,
      0,
      95
    ),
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
        ...(PRESET.supportProfiles ? ['compactProfile', 'includeToolDigest', 'appendMissingAnchors'] : []),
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
        ...(PRESET.supportProfiles ? ['compactProfile', 'includeToolDigest'] : []),
        'ignoreSourceKinds',
      ]

  const inactiveControls = config.useLlm
    ? []
    : [
        'summaryPrompt',
        ...(PRESET.supportProfiles ? ['appendMissingAnchors'] : []),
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

