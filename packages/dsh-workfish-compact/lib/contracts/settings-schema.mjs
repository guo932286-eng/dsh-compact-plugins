/**
 * settings-schema.mjs —— 全插件配置字段单一真源（Single Source of Truth）。
 * 统一驱动：
 * - config.mjs 的字段清单与校验对齐；
 * - web-api.mjs POST /config 的白名单补丁解析；
 * - plugin-factory.mjs 的工具 JSON Schema 与输出 Schema；
 * - Gate 1 静态一致性检查。
 */

import { COMPACT_PROFILES, PRESET } from './preset.mjs'

export const TARGET_MODES = Object.freeze(['auto', 'manual', 'all'])
export const CURATE_POLICIES = Object.freeze(['off', 'pin_only', 'auto', 'draft'])
export const CURATE_MODES = Object.freeze(['auto', 'wake', 'background'])
export const MEMU_COORDINATION_MODES = Object.freeze(['auto', 'off'])

export const SETTINGS_SCHEMA = Object.freeze({
  enabled: { type: 'boolean', group: 'core', webWritable: true, toolWritable: true },
  autoCompact: { type: 'boolean', group: 'core', webWritable: true, toolWritable: true },
  compactProfile: {
    type: 'string',
    enum: COMPACT_PROFILES,
    group: 'core',
    profileOnly: true,
    webWritable: true,
    toolWritable: true,
  },
  includeToolDigest: {
    type: 'boolean',
    group: 'core',
    profileOnly: true,
    webWritable: true,
    toolWritable: true,
  },
  appendMissingAnchors: {
    type: 'boolean',
    group: 'advanced',
    profileOnly: true,
    webWritable: true,
    toolWritable: true,
  },
  targetMode: {
    type: 'string',
    enum: TARGET_MODES,
    group: 'core',
    webWritable: true,
    toolWritable: false,
  },
  autoDetectPlugins: { type: 'boolean', group: 'core', webWritable: true, toolWritable: true },
  sessionIds: { type: 'stringArray', group: 'core', webWritable: false, toolWritable: false },
  excludeSessionIds: { type: 'stringArray', group: 'core', webWritable: false, toolWritable: false },
  workdirs: { type: 'stringArray', group: 'core', webWritable: false, toolWritable: false },
  thresholdChars: {
    type: 'integer',
    min: 100,
    group: 'core',
    webWritable: true,
    toolWritable: true,
  },
  thresholdContextPercent: {
    type: 'integer',
    min: 0,
    max: 90,
    group: 'core',
    webWritable: true,
    toolWritable: true,
  },
  contextPercentGraceTurns: {
    type: 'integer',
    min: 0,
    max: 100,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  keepRecentTurns: {
    type: 'integer',
    min: 0,
    group: 'core',
    webWritable: true,
    toolWritable: true,
  },
  maxSummaryChars: {
    type: 'integer',
    min: 100,
    group: 'core',
    webWritable: true,
    toolWritable: true,
  },
  replyMaxChars: {
    type: 'integer',
    min: 40,
    max: 2000,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  replySentenceLimit: {
    type: 'integer',
    min: 1,
    max: 10,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  assistantName: { type: 'string', group: 'core', webWritable: true, toolWritable: true },
  userName: { type: 'string', group: 'core', webWritable: true, toolWritable: true },
  summaryPrompt: { type: 'string', group: 'core', webWritable: true, toolWritable: false },
  useLlm: { type: 'boolean', group: 'core', webWritable: true, toolWritable: true },
  summarizationProvider: { type: 'string', group: 'advanced', webWritable: true, toolWritable: false },
  summarizationModel: { type: 'string', group: 'advanced', webWritable: true, toolWritable: false },
  maxRunsPerTurn: {
    type: 'integer',
    min: 1,
    max: 10,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  minBatchChars: {
    type: 'integer',
    min: 0,
    max: 500000,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  minBatchTurns: {
    type: 'integer',
    min: 0,
    max: 100,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  llmTimeoutMs: {
    type: 'integer',
    min: 5000,
    max: 180000,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  observationMaskingEnabled: { type: 'boolean', group: 'core', webWritable: true, toolWritable: true },
  observationMaskMinChars: {
    type: 'integer',
    min: 400,
    max: 50000,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  phoneSkillsStripEnabled: { type: 'boolean', group: 'core', webWritable: true, toolWritable: true },
  anchoredSummaryEnabled: { type: 'boolean', group: 'advanced', webWritable: true, toolWritable: true },
  rollupEnabled: { type: 'boolean', group: 'advanced', webWritable: true, toolWritable: true },
  rollupMinTombstones: {
    type: 'integer',
    min: 4,
    max: 200,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  rollupKeepRecentTombstones: {
    type: 'integer',
    min: 0,
    max: 100,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  rollupBatchSize: {
    type: 'integer',
    min: 3,
    max: 20,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  rollupMaxSummaryChars: {
    type: 'integer',
    min: 300,
    max: 16000,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  coldArchiveEnabled: { type: 'boolean', group: 'advanced', webWritable: true, toolWritable: true },
  coldArchiveTriggerChars: {
    type: 'integer',
    min: 10000,
    max: 2000000,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  coldArchiveKeepRecent: {
    type: 'integer',
    min: 2,
    max: 100,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  coldArchiveBatchSize: {
    type: 'integer',
    min: 3,
    max: 80,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  coldArchiveMaxImpressionChars: {
    type: 'integer',
    min: 120,
    max: 2000,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  coldArchiveDir: { type: 'string', group: 'advanced', webWritable: true, toolWritable: false },
  memuCoordination: {
    type: 'string',
    enum: MEMU_COORDINATION_MODES,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  memuRespectCursor: { type: 'boolean', group: 'advanced', webWritable: true, toolWritable: true },
  memuProtectNodes: { type: 'boolean', group: 'advanced', webWritable: true, toolWritable: true },
  memuEmergencyPercent: {
    type: 'integer',
    min: 100,
    max: 500,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  memuEmergencyContextPercent: {
    type: 'integer',
    min: 0,
    max: 95,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  memuUnknownMaxYieldMin: {
    type: 'integer',
    min: 1,
    max: 240,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  curatePolicy: {
    type: 'string',
    enum: CURATE_POLICIES,
    group: 'core',
    webWritable: true,
    toolWritable: true,
  },
  curateMode: {
    type: 'string',
    enum: CURATE_MODES,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  curateScheduleEnabled: { type: 'boolean', group: 'advanced', webWritable: true, toolWritable: true },
  curateWindowStart: { type: 'string', group: 'advanced', webWritable: true, toolWritable: true },
  curateWindowEnd: { type: 'string', group: 'advanced', webWritable: true, toolWritable: true },
  curateIdleMinutes: {
    type: 'integer',
    min: 5,
    max: 720,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  curateCooldownHours: {
    type: 'integer',
    min: 1,
    max: 168,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  curateMaxPins: {
    type: 'integer',
    min: 0,
    max: 20,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  curateMaxPinPercent: {
    type: 'integer',
    min: 0,
    max: 50,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  curateMaxRewritesPerPass: {
    type: 'integer',
    min: 1,
    max: 10,
    group: 'advanced',
    webWritable: true,
    toolWritable: true,
  },
  ignoreSourceKinds: { type: 'commaList', group: 'advanced', webWritable: true, toolWritable: false },
  debug: { type: 'boolean', group: 'advanced', webWritable: true, toolWritable: true },
})

export const RESTRICTED_TOOL_CONFIG_KEYS = Object.freeze(
  Object.entries(SETTINGS_SCHEMA)
    .filter(([, meta]) => meta.webWritable === true && meta.toolWritable === false)
    .map(([key]) => key)
)

function toOptNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

/**
 * 基于 SETTINGS_SCHEMA 统一解析 Web POST /config 补丁，消除多处手工白名单漂移。
 */
export function buildConfigPatchFromSchema(
  body = {},
  { supportProfiles = PRESET.supportProfiles, resolveResetPrompt = null } = {}
) {
  if (!body || typeof body !== 'object') return {}
  const patch = {}
  for (const [key, meta] of Object.entries(SETTINGS_SCHEMA)) {
    if (!meta.webWritable) continue
    if (meta.profileOnly && !supportProfiles) continue
    if (key === 'summaryPrompt' && body.resetPrompt === true) continue
    const val = body[key]
    if (val === undefined) continue
    if (meta.type === 'boolean') {
      if (typeof val === 'boolean') patch[key] = val
    } else if (meta.type === 'integer') {
      const n = toOptNumber(val)
      if (n !== undefined) patch[key] = n
    } else if (meta.type === 'string') {
      if (typeof val === 'string') {
        if (!meta.enum || meta.enum.includes(val)) {
          patch[key] = val
        }
      }
    } else if (meta.type === 'commaList') {
      if (Array.isArray(val)) {
        patch[key] = val
      } else if (typeof val === 'string') {
        patch[key] = val
          .split(/[,，\n]/)
          .map((s) => s.trim())
          .filter(Boolean)
      }
    }
  }
  if (body.resetPrompt === true && typeof resolveResetPrompt === 'function') {
    patch.summaryPrompt = resolveResetPrompt(patch.compactProfile || body.compactProfile)
  }
  return patch
}

/**
 * 派生工具输出 schema 中 config 字段的 JSON Schema properties，保持与 DEFAULT_CONFIG 100% 同步。
 */
export function buildToolConfigOutputProperties({ supportProfiles = PRESET.supportProfiles } = {}) {
  const props = {}
  for (const [key, meta] of Object.entries(SETTINGS_SCHEMA)) {
    if (meta.profileOnly && !supportProfiles) continue
    if (meta.type === 'boolean') props[key] = { type: 'boolean' }
    else if (meta.type === 'integer') props[key] = { type: 'integer' }
    else if (meta.type === 'string') props[key] = { type: 'string' }
    else if (meta.type === 'stringArray' || meta.type === 'commaList') {
      props[key] = { type: 'array', items: { type: 'string' } }
    }
  }
  return props
}

/**
 * 校验 DEFAULT_CONFIG 与 SETTINGS_SCHEMA 键集完全对齐（用于静态门禁）。
 */
export function checkConfigSchemaAlignment(defaultConfig, { supportProfiles = PRESET.supportProfiles } = {}) {
  const expectedKeys = Object.entries(SETTINGS_SCHEMA)
    .filter(([, meta]) => !(meta.profileOnly && !supportProfiles))
    .map(([key]) => key)
    .sort()
  const actualKeys = Object.keys(defaultConfig || {}).sort()
  const missingInConfig = expectedKeys.filter((k) => !actualKeys.includes(k))
  const extraInConfig = actualKeys.filter((k) => !expectedKeys.includes(k))
  return {
    ok: missingInConfig.length === 0 && extraInConfig.length === 0,
    missingInConfig,
    extraInConfig,
  }
}
