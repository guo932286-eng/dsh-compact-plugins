import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { atomicWriteUtf8Sync, withFileLockSync } from './file-lock.mjs'
import { safeGetService } from '../contracts/host-compat.mjs'
import { COMPACT_PROFILES, PRESET } from '../contracts/preset.mjs'
import {
  DEFAULT_CONFIG,
  isMemuInternalSession,
  isPathInside,
  normalizeConfig,
  normalizeDirForCompare,
  normalizeDirPath,
  normalizeSid,
} from '../contracts/config-normalize.mjs'
export * from '../contracts/config-normalize.mjs'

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

export function resolveDshHome(ctx = null, explicitDshHome = '') {
  if (typeof explicitDshHome === 'string' && explicitDshHome.trim()) {
    return path.resolve(explicitDshHome.trim())
  }
  try {
    const p = safeGetService(ctx, 'dshHomePath')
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

const corruptedConfigMap = new Map()
const MAX_CONFIG_CACHE = 16
const configFileCache = new Map()

function cloneNormalizedConfig(cfg) {
  return JSON.parse(JSON.stringify(cfg))
}

function putConfigCache(absPath, stat, normalized) {
  configFileCache.delete(absPath)
  if (configFileCache.size >= MAX_CONFIG_CACHE) {
    const oldest = configFileCache.keys().next().value
    if (oldest !== undefined) configFileCache.delete(oldest)
  }
  configFileCache.set(absPath, {
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
    size: stat.size,
    ino: stat.ino,
    config: cloneNormalizedConfig(normalized),
  })
}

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
  let stat
  try {
    stat = fs.statSync(absPath, { bigint: true })
  } catch {
    configFileCache.delete(absPath)
    return normalizeConfig()
  }
  const hit = configFileCache.get(absPath)
  const ageMs = Date.now() - Number(stat.mtimeMs)
  if (
    hit &&
    ageMs >= 25 &&
    hit.mtimeNs === stat.mtimeNs &&
    hit.ctimeNs === stat.ctimeNs &&
    hit.size === stat.size &&
    hit.ino === stat.ino
  ) {
    return cloneNormalizedConfig(hit.config)
  }
  try {
    const parsed = parseConfigObjectSync(absPath)
    corruptedConfigMap.delete(absPath)
    const normalized = normalizeConfig(parsed)
    putConfigCache(absPath, stat, normalized)
    return cloneNormalizedConfig(normalized)
  } catch (err) {
    configFileCache.delete(absPath)
    quarantineCorruptedConfigSync(absPath, err)
    return normalizeConfig()
  }
}

function withConfigLockSync(configPath, fn) {
  return withFileLockSync(configPath, fn, {
    busyCode: 'CONFIG_LOCK_BUSY',
    busyMessage: '配置文件锁繁忙，请稍后重试',
  })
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
    const patchObj = patch && typeof patch === 'object' ? { ...patch } : {}
    // 仅在支持档位的插件且传入合法枚举切换 compactProfile 且未显式指定 anchoredSummaryEnabled 时自动联动
    if (
      PRESET.supportProfiles &&
      COMPACT_PROFILES.includes(patchObj.compactProfile) &&
      patchObj.compactProfile !== current.compactProfile &&
      patchObj.anchoredSummaryEnabled === undefined
    ) {
      patchObj.anchoredSummaryEnabled = patchObj.compactProfile === 'work'
    }
    const next = normalizeConfig({
      ...current,
      ...patchObj,
    })

    atomicWriteUtf8Sync(absPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
    corruptedConfigMap.delete(absPath)
    try {
      putConfigCache(absPath, fs.statSync(absPath, { bigint: true }), next)
    } catch {
      configFileCache.delete(absPath)
    }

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
  const { sessionId, cwd = '' } = sessionInfo && typeof sessionInfo === 'object' ? sessionInfo : {}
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
