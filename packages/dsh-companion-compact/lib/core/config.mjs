import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_SUMMARY_PROMPT = [
  '请将以下较早的对话与工具调用记录压缩为一段简洁的短期记忆备忘摘要：',
  '1. 最优先原样保留对方（用户）真正说过的有内容的原话、想法、情绪、日常琐事、人物互动、约定与没做完的事；我自己的回复次要，一笔带过即可。',
  '2. 略去「试试」「查」「继续」「看看」「好了」这类纯操作短口令，以及冗长的工具参数、报错堆栈与重复试错过程，绝不让它们挤占对方真正说过的话。',
  '3. 每条尽量带上日期或场景，保持第一人称「我」的客观备忘录风格，不写评价、不替当事人下判断，严格控制在字数上限以内。',
].join('\n')

export const TARGET_MODES = Object.freeze(['auto', 'manual', 'all'])

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  autoCompact: true,
  targetMode: 'auto',
  autoDetectPlugins: true,
  sessionIds: [],
  excludeSessionIds: [],
  workdirs: [],
  thresholdChars: 60000,
  keepRecentTurns: 8,
  maxSummaryChars: 600,
  assistantName: '',
  userName: '',
  summaryPrompt: DEFAULT_SUMMARY_PROMPT,
  useLlm: true,
  summarizationProvider: '',
  summarizationModel: '',
  maxRunsPerTurn: 2,
  llmTimeoutMs: 45000,
  rollupEnabled: true,
  rollupMinTombstones: 12,
  rollupKeepRecentTombstones: 8,
  rollupBatchSize: 8,
  rollupMaxSummaryChars: 1400,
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
  if (!s.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(s)) {
    s = path.resolve(s)
  }
  if (s.length > 1 && !/^[A-Za-z]:[\\/]$/.test(s)) {
    s = s.replace(/[\\/]+$/, '')
  }
  return s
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
  return path.join(resolveDshHome(ctx, options?.dshHome), 'companion-compact')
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

export function normalizeConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const targetMode = TARGET_MODES.includes(src.targetMode) ? src.targetMode : DEFAULT_CONFIG.targetMode
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_CONFIG.enabled,
    autoCompact:
      typeof src.autoCompact === 'boolean' ? src.autoCompact : DEFAULT_CONFIG.autoCompact,
    targetMode,
    autoDetectPlugins:
      typeof src.autoDetectPlugins === 'boolean'
        ? src.autoDetectPlugins
        : DEFAULT_CONFIG.autoDetectPlugins,
    sessionIds: normalizeSidList(src.sessionIds),
    excludeSessionIds: normalizeSidList(src.excludeSessionIds),
    workdirs: normalizeWorkdirList(src.workdirs),
    thresholdChars: toFiniteInt(src.thresholdChars, DEFAULT_CONFIG.thresholdChars, 100),
    keepRecentTurns: toFiniteInt(src.keepRecentTurns, DEFAULT_CONFIG.keepRecentTurns, 0),
    maxSummaryChars: toFiniteInt(src.maxSummaryChars, DEFAULT_CONFIG.maxSummaryChars, 100),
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
        ? src.summaryPrompt.trim()
        : DEFAULT_CONFIG.summaryPrompt,
    useLlm: typeof src.useLlm === 'boolean' ? src.useLlm : DEFAULT_CONFIG.useLlm,
    summarizationProvider:
      typeof src.summarizationProvider === 'string'
        ? src.summarizationProvider.trim()
        : DEFAULT_CONFIG.summarizationProvider,
    summarizationModel:
      typeof src.summarizationModel === 'string'
        ? src.summarizationModel.trim()
        : DEFAULT_CONFIG.summarizationModel,
    maxRunsPerTurn: toFiniteInt(src.maxRunsPerTurn, DEFAULT_CONFIG.maxRunsPerTurn, 1, 10),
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
      4000
    ),
    ignoreSourceKinds: normalizeIgnoreSourceKinds(src.ignoreSourceKinds),
    debug: typeof src.debug === 'boolean' ? src.debug : DEFAULT_CONFIG.debug,
  }
}

/**
 * 计算当前摘要配置的生效路径、各层优先级与失效提示，避免 useLlm / summaryPrompt / maxSummaryChars
 * 等配置项叠加时出现静默失效或优先级不清。
 */
export function resolveSummaryConfigPriority(rawConfig = {}) {
  const config = normalizeConfig(rawConfig)
  const mode = config.useLlm ? 'llm' : 'local'
  const isCustomSummaryPrompt =
    config.summaryPrompt.trim().length > 0 &&
    config.summaryPrompt.trim() !== DEFAULT_SUMMARY_PROMPT.trim()

  const activeControls = config.useLlm
    ? [
        'useLlm',
        'maxSummaryChars',
        'rollupMaxSummaryChars',
        'summaryPrompt',
        'summarizationProvider',
        'summarizationModel',
        'llmTimeoutMs',
        'ignoreSourceKinds',
      ]
    : ['useLlm', 'maxSummaryChars', 'rollupMaxSummaryChars', 'ignoreSourceKinds']

  const inactiveControls = config.useLlm
    ? []
    : ['summaryPrompt', 'summarizationProvider', 'summarizationModel', 'llmTimeoutMs']

  const precedence = [
    {
      level: 'P1',
      scope: 'mode',
      rule: '路径总控（useLlm）：true 走模型生成摘要；false 直接走本地规则摘要并忽略 summaryPrompt 与指定模型项。',
    },
    {
      level: 'P2',
      scope: 'length',
      rule: '字数硬上限（maxSummaryChars / rollupMaxSummaryChars）：模型与本地规则均生效，且是 useLlm: false 下控制本地摘要信息量的核心旋钮。',
    },
    {
      level: 'P3',
      scope: 'prompt',
      rule: '提示词优先级（仅 useLlm: true）：硬约束（字数/人称/纯正文） > 用户自定义 summaryPrompt > 内置默认风格；冲突时以自定义 summaryPrompt 为准。',
    },
    {
      level: 'P4',
      scope: 'route',
      rule: '模型路由与回退（仅 useLlm: true）：显式 summarizationProvider/Model > 当前会话模型 > 失败/超时/质检未过时自动回退本地规则。',
    },
    {
      level: 'P5',
      scope: 'filter',
      rule: '唤醒与桥过滤优先级：用户显式 ignoreSourceKinds > 外部人类聊天桥（bridge: true）保底 > 内置自主唤醒与跨对话桥唤醒过滤。',
    },
  ]

  const warnings = []
  if (!config.useLlm) {
    if (isCustomSummaryPrompt) {
      warnings.push(
        '当前为仅本地规则模式（useLlm: false），自定义 summaryPrompt 不会生效；调整本地摘要信息量请修改 maxSummaryChars，或开启 useLlm: true。'
      )
    } else {
      warnings.push(
        '当前为仅本地规则模式（useLlm: false）：summaryPrompt 与摘要模型路由项不生效，本地摘要信息量由 maxSummaryChars 与唤醒过滤控制。'
      )
    }
  }

  return {
    mode,
    useLlm: config.useLlm,
    maxSummaryChars: config.maxSummaryChars,
    rollupMaxSummaryChars: config.rollupMaxSummaryChars,
    isCustomSummaryPrompt,
    activeControls,
    inactiveControls,
    precedence,
    warnings,
  }
}

export function loadConfig(configPath = resolveConfigPath()) {
  try {
    if (!configPath || !fs.existsSync(configPath)) {
      return normalizeConfig()
    }
    const rawText = fs.readFileSync(configPath, 'utf8')
    const parsed = JSON.parse(rawText)
    return normalizeConfig(parsed)
  } catch {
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

function atomicReplaceFileSync(tmpPath, targetPath) {
  const retryCodes = new Set(['EPERM', 'EBUSY', 'EACCES'])
  let lastErr = null
  try {
    for (let attempt = 1; attempt <= 5; attempt += 1) {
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
    if (lastErr && retryCodes.has(lastErr.code)) {
      fs.copyFileSync(tmpPath, targetPath)
      try {
        fs.unlinkSync(tmpPath)
      } catch {
        // 忽略临时文件清理失败
      }
      return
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

export function saveConfig(patch = {}, configPath = resolveConfigPath()) {
  const current = loadConfig(configPath)
  const next = normalizeConfig({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) })

  const dir = path.dirname(configPath)
  fs.mkdirSync(dir, { recursive: true })

  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  atomicReplaceFileSync(tmpPath, configPath)

  return next
}

export function bindSessionInConfig(sessionId, configPath = resolveConfigPath()) {
  const sid = normalizeSid(sessionId)
  if (!sid) return loadConfig(configPath)
  const current = loadConfig(configPath)
  const sessionIds = current.sessionIds.includes(sid)
    ? current.sessionIds
    : [...current.sessionIds, sid]
  const excludeSessionIds = current.excludeSessionIds.filter((id) => id !== sid)
  return saveConfig({ sessionIds, excludeSessionIds }, configPath)
}

export function unbindSessionInConfig(
  sessionId,
  configPath = resolveConfigPath(),
  { addToExclude = true } = {}
) {
  const sid = normalizeSid(sessionId)
  if (!sid) return loadConfig(configPath)
  const current = loadConfig(configPath)
  const sessionIds = current.sessionIds.filter((id) => id !== sid)
  const excludeSessionIds =
    addToExclude && !current.excludeSessionIds.includes(sid)
      ? [...current.excludeSessionIds, sid]
      : current.excludeSessionIds
  return saveConfig({ sessionIds, excludeSessionIds }, configPath)
}

export function clearSessionOverrideInConfig(sessionId, configPath = resolveConfigPath()) {
  const sid = normalizeSid(sessionId)
  if (!sid) return loadConfig(configPath)
  const current = loadConfig(configPath)
  return saveConfig(
    {
      sessionIds: current.sessionIds.filter((id) => id !== sid),
      excludeSessionIds: current.excludeSessionIds.filter((id) => id !== sid),
    },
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
  { sessionId, cwd = '' } = {},
  rawConfig = {},
  discoveryOptions = {}
) {
  const config = normalizeConfig(rawConfig)
  const sid = normalizeSid(sessionId)
  if (!sid) {
    return { matched: false, reason: 'missing_session_id', sources: [] }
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
