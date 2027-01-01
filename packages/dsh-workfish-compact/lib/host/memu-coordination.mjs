import fs from 'node:fs'
import path from 'node:path'
import { isMemuInternalSession } from '../storage/config.mjs'
import { getActiveSurfaceEvents, isMemuAnchorEvent, isMemuGuideEvent } from '../core/planner.mjs'
import { isOwnTombstone } from '../core/rules.mjs'

/**
 * dsh-memu-memory 协同（双轨）：
 * 1. 官方通道：Cordis 服务 `memuCoordination`（protocol `dsh.memu-coordination` v1）。
 *    只读状态查询 + 外部折叠许可（begin → replace → commit/abort）+ 精确撤销注入去重。
 * 2. 旧版兜底：对没有该服务的旧 MemU，只读解析 state.json / consolidation.json。
 *    读失败或结构不符一律视为「状态未知」，绝不推断为空闲；兜底通道不做任何撤销。
 * 全程 fail-open：协同出错不阻塞对话，绝不写 MemU 目录、绝不伪造 compaction/end。
 */

export const MEMU_COORDINATION_SERVICE = 'memuCoordination'
export const MEMU_COORDINATION_PROTOCOL = 'dsh.memu-coordination'
export const MEMU_COORDINATION_VERSION = 1

export const DEFAULT_HOST_HEADROOM_TOKENS = 65536
export const DEFAULT_HOST_THRESHOLD_RATIO = 0.8
export const DEFAULT_RESERVED_COMPLETION_TOKENS = 16384

function extractEventMaxTokens(ev) {
  const mt =
    ev?.data?.header?.config?.maxTokens ??
    ev?.data?.config?.maxTokens ??
    ev?.data?.maxTokens ??
    ev?.maxTokens
  return Number.isFinite(mt) && mt > 0 ? Math.floor(mt) : null
}

function extractLatestProviderModel(events = []) {
  if (!Array.isArray(events)) return { provider: '', model: '' }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (!ev) continue
    if (ev.type === 'request/header') {
      const cfg = ev?.data?.header?.config ?? ev?.data?.config
      const provider = String(
        cfg?.provider || ev?.data?.header?.provider || ev?.data?.provider || ''
      ).trim()
      const model = String(
        cfg?.model || ev?.data?.header?.model || ev?.data?.model || ''
      ).trim()
      if (provider && model) return { provider, model }
    } else if (ev.type === 'model/selection') {
      const provider = String(ev?.data?.provider || ev?.data?.selection?.provider || '').trim()
      const model = String(ev?.data?.model || ev?.data?.selection?.model || '').trim()
      if (provider && model) return { provider, model }
    }
  }
  return { provider: '', model: '' }
}

/**
 * 同步解析当前会话的模型输出预留 token（reservedCompletionTokens）：
 * 顺序：最近 request/header（兼容 data.header.config.maxTokens / data.maxTokens）→ 同步 resolveModelInfo → 16384。
 */
export function resolveReservedCompletionTokens({
  events = [],
  contextWindow = 0,
  llm = null,
  provider = '',
  model = '',
} = {}) {
  const cap = Number.isFinite(contextWindow) && contextWindow > 0
    ? Math.max(1024, Math.floor(contextWindow * 0.5))
    : 65536
  if (Array.isArray(events)) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]
      if (!ev || ev.type !== 'request/header') continue
      const mt = extractEventMaxTokens(ev)
      if (mt !== null) return Math.min(cap, mt)
      break
    }
  }
  let effProvider = String(provider || '').trim()
  let effModel = String(model || '').trim()
  if (!effProvider || !effModel) {
    const inferred = extractLatestProviderModel(events)
    if (!effProvider) effProvider = inferred.provider
    if (!effModel) effModel = inferred.model
  }
  if (llm && typeof llm.resolveModelInfo === 'function' && effProvider && effModel) {
    try {
      const info = llm.resolveModelInfo(effProvider, effModel)
      if (info && typeof info.then !== 'function') {
        const mt = info?.maxTokens ?? info?.defaultMaxTokens ?? info?.maxOutputTokens
        if (Number.isFinite(mt) && mt > 0) {
          return Math.min(cap, Math.floor(mt))
        }
      }
    } catch {
      // ignore
    }
  }
  return Math.min(cap, DEFAULT_RESERVED_COMPLETION_TOKENS)
}

/**
 * 异步解析模型输出预留 token（完整兼容真实宿主 async dsh-llm resolveModelInfo）。
 */
export async function resolveReservedCompletionTokensAsync({
  events = [],
  contextWindow = 0,
  llm = null,
  provider = '',
  model = '',
} = {}) {
  const cap = Number.isFinite(contextWindow) && contextWindow > 0
    ? Math.max(1024, Math.floor(contextWindow * 0.5))
    : 65536
  if (Array.isArray(events)) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]
      if (!ev || ev.type !== 'request/header') continue
      const mt = extractEventMaxTokens(ev)
      if (mt !== null) return Math.min(cap, mt)
      break
    }
  }
  let effProvider = String(provider || '').trim()
  let effModel = String(model || '').trim()
  if (!effProvider || !effModel) {
    const inferred = extractLatestProviderModel(events)
    if (!effProvider) effProvider = inferred.provider
    if (!effModel) effModel = inferred.model
  }
  if (llm && typeof llm.resolveModelInfo === 'function' && effProvider && effModel) {
    try {
      const info = await llm.resolveModelInfo(effProvider, effModel)
      const mt = info?.maxTokens ?? info?.defaultMaxTokens ?? info?.maxOutputTokens
      if (Number.isFinite(mt) && mt > 0) {
        return Math.min(cap, Math.floor(mt))
      }
    } catch {
      // ignore
    }
  }
  return Math.min(cap, DEFAULT_RESERVED_COMPLETION_TOKENS)
}

/**
 * 对照宿主 @deepseek-ai/dsh-compaction-basic 公式动态计算 MemU 紧急穿透上下文占比：
 * hostTokens = Math.min(contextWindow * 0.8, Math.max(0, contextWindow - reservedCompletionTokens - 65536))
 * 常规窗口：clamp(Math.floor(hostCeilingPct - 8), thresholdContextPercent + 15, 70)
 * 紧窗口硬封顶：绝不超过 Math.floor(hostCeilingPct - 4)，确保始终早于宿主 compaction-basic 触发。
 */
export function computeDynamicMemuEmergencyPercent({
  contextWindow = 0,
  reservedCompletionTokens = DEFAULT_RESERVED_COMPLETION_TOKENS,
  thresholdContextPercent = 18,
  overridePercent = 0,
  headroomTokens = DEFAULT_HOST_HEADROOM_TOKENS,
  thresholdRatio = DEFAULT_HOST_THRESHOLD_RATIO,
} = {}) {
  if (Number.isFinite(overridePercent) && overridePercent >= 20 && overridePercent <= 95) {
    return Math.floor(overridePercent)
  }
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return null
  const reserved = Math.min(
    Math.floor(contextWindow * 0.5),
    Number.isFinite(reservedCompletionTokens) && reservedCompletionTokens > 0
      ? Math.floor(reservedCompletionTokens)
      : DEFAULT_RESERVED_COMPLETION_TOKENS
  )
  const hostTokens = Math.min(
    contextWindow * thresholdRatio,
    Math.max(0, contextWindow - reserved - headroomTokens)
  )
  const hostCeilingPct = (hostTokens / contextWindow) * 100
  const baseThreshold = Number.isFinite(thresholdContextPercent) && thresholdContextPercent > 0
    ? thresholdContextPercent
    : 18
  const desiredFloor = Math.max(20, Math.floor(baseThreshold) + 15)
  const safeCeiling = Math.max(15, Math.min(70, Math.floor(hostCeilingPct - 8)))
  const hardCap = Math.max(15, Math.min(70, Math.floor(hostCeilingPct - 4)))
  return Math.min(hardCap, Math.max(desiredFloor, safeCeiling))
}

const DEFAULT_FOLD_LEASE_MS = 300_000
const RENEW_MARGIN_MS = 60_000
const LEGACY_INFLIGHT_STALE_MS = 20 * 60 * 1000
const JSON_CACHE_MAX = 8

function emptyLink() {
  return { service: null, protocolMismatch: false, unknownSince: new Map() }
}

const defaultLink = emptyLink()

/** 插件级共享的协同句柄（同一插件模块内唯一）。 */
export function getDefaultMemuLink() {
  return defaultLink
}

export function createMemuLink() {
  return emptyLink()
}

/** 校验并挂载官方服务；协议或版本不符时不挂载，继续走旧行为。 */
export function attachMemuService(link, service) {
  if (!link) return false
  if (
    !service ||
    service.protocol !== MEMU_COORDINATION_PROTOCOL ||
    service.version !== MEMU_COORDINATION_VERSION ||
    typeof service.getSessionSyncState !== 'function' ||
    typeof service.beginExternalCompaction !== 'function'
  ) {
    link.service = null
    link.protocolMismatch = Boolean(service)
    return false
  }
  link.service = service
  link.protocolMismatch = false
  return true
}

export function detachMemuService(link, service) {
  if (!link) return
  if (service === undefined || link.service === service) link.service = null
}

function isPlainObject(val) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false
  const proto = Object.getPrototypeOf(val)
  return proto === Object.prototype || proto === null
}

function isSeq(val) {
  return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0
}

/** 与 dsh-memu-memory 的 dataDir() 保持同一套解析顺序。 */
export function resolveMemuDataDir({ dshHome = '', memuDataDir = '', env = process.env } = {}) {
  if (typeof memuDataDir === 'string' && memuDataDir.trim()) return path.resolve(memuDataDir.trim())
  const fromEnv = env?.DSH_MEMU_MEMORY_HOME || env?.DSH_MEMU_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim()) return path.resolve(fromEnv.trim())
  if (typeof dshHome !== 'string' || !dshHome.trim()) return ''
  const home = path.resolve(dshHome.trim())
  const current = path.join(home, 'dsh-memu-memory')
  const legacy = path.join(home, 'dsh-memu')
  try {
    if (fs.existsSync(path.join(current, 'state.json')) || !fs.existsSync(legacy)) return current
  } catch {
    return current
  }
  return legacy
}

const jsonCache = new Map()

function readJsonCached(filePath) {
  let stat
  try {
    stat = fs.statSync(filePath, { bigint: true })
  } catch {
    jsonCache.delete(filePath)
    return { status: 'missing', data: null }
  }
  if (!stat.isFile()) return { status: 'corrupt', data: null, reason: 'not a regular file' }
  const hit = jsonCache.get(filePath)
  const ageMs = Date.now() - Number(stat.mtimeMs)
  if (
    hit &&
    ageMs >= 25 &&
    hit.mtimeNs === stat.mtimeNs &&
    hit.ctimeNs === stat.ctimeNs &&
    hit.size === stat.size &&
    hit.ino === stat.ino
  ) {
    return hit.result
  }
  let result
  try {
    result = { status: 'ok', data: JSON.parse(fs.readFileSync(filePath, 'utf8')) }
  } catch {
    result = { status: 'corrupt', data: null, reason: 'invalid JSON' }
  }
  if (jsonCache.size >= JSON_CACHE_MAX && !jsonCache.has(filePath)) {
    const oldest = jsonCache.keys().next().value
    if (oldest !== undefined) jsonCache.delete(oldest)
  }
  jsonCache.set(filePath, {
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
    size: stat.size,
    ino: stat.ino,
    result,
  })
  return result
}

export function clearMemuCoordinationCache() {
  jsonCache.clear()
}

function lookupSession(map, sessionId) {
  if (!isPlainObject(map) || !sessionId) return null
  const raw = String(sessionId).trim()
  const bare = raw.replace(/^session-/, '')
  for (const key of [raw, bare, `session-${bare}`]) {
    if (key && Object.prototype.hasOwnProperty.call(map, key) && isPlainObject(map[key])) return map[key]
  }
  return null
}

function parseMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (typeof val === 'string' && val.trim()) {
    const t = Date.parse(val)
    if (Number.isFinite(t)) return t
  }
  return null
}

function legacyCheckedThrough(binding, entry) {
  const checked = entry?.checked
  if (
    isPlainObject(checked) &&
    isSeq(checked.throughSeq) &&
    (checked.status === undefined ||
      checked.status === 'completed' ||
      (checked.status === 'skipped' && Boolean(checked.reasonCode)))
  ) {
    return checked.throughSeq
  }
  // 账本没有核验过的检查结果时才回退兼容字段；绝不与账本取较大值。
  if (!checked && isSeq(binding?.lastSleepSeq)) return binding.lastSleepSeq
  return null
}

function legacyConsolidating(entry, nowMs) {
  const inflight = entry?.inflight
  if (!isPlainObject(inflight)) return { active: false, kind: null, leaseUntil: null }
  const leaseUntil = parseMs(inflight.leaseUntil)
  if (leaseUntil !== null) {
    return leaseUntil > nowMs
      ? { active: true, kind: inflight.kind || 'consolidate', leaseUntil }
      : { active: false, kind: null, leaseUntil: null }
  }
  // 更老的账本没有租约字段：固定墙钟只作自身防死锁保护。
  const started = parseMs(inflight.startedAt) ?? parseMs(inflight.at)
  if (started === null || nowMs - started <= LEGACY_INFLIGHT_STALE_MS) {
    return { active: true, kind: inflight.kind || 'consolidate', leaseUntil: null }
  }
  return { active: false, kind: null, leaseUntil: null }
}

/**
 * 旧版 MemU 只读兜底。返回 installed=false 表示本机没有 MemU 数据目录（零侵入）；
 * known=false 表示读到了但无法确认状态（不得当作空闲）。
 */
export function readLegacyMemuSync(sessionId, { dshHome = '', memuDataDir = '', nowMs = Date.now(), env } = {}) {
  const internalById = isMemuInternalSession(sessionId)
  const base = {
    installed: false,
    known: true,
    bound: false,
    internal: internalById,
    libraryId: null,
    checkedThroughSeq: null,
    pendingThroughSeq: null,
    consolidating: { active: false, kind: null, leaseUntil: null },
    externalFold: { active: false, leaseUntil: null, throughSeq: null },
    degraded: null,
  }
  const rootDir = resolveMemuDataDir({ dshHome, memuDataDir, env })
  if (!rootDir || !sessionId) return base
  const stateRes = readJsonCached(path.join(rootDir, 'state.json'))
  const ledgerRes = readJsonCached(path.join(rootDir, 'consolidation.json'))
  if (stateRes.status === 'missing' && ledgerRes.status === 'missing') return base

  const unknown = (degraded) => ({ ...base, installed: true, known: false, degraded })
  if (stateRes.status !== 'ok') return unknown(`state.json ${stateRes.reason || stateRes.status}`)
  if (!isPlainObject(stateRes.data) || !isPlainObject(stateRes.data.sessions)) {
    return unknown('state.json schema mismatch')
  }
  const binding = lookupSession(stateRes.data.sessions, sessionId)
  if (!binding) return { ...base, installed: true }
  if (binding.libraryId !== undefined && binding.libraryId !== null && typeof binding.libraryId !== 'string') {
    return unknown('state.json binding schema mismatch')
  }
  const internal = isMemuInternalSession(sessionId, binding)

  let entry = null
  if (ledgerRes.status === 'ok') {
    if (!isPlainObject(ledgerRes.data) || !isPlainObject(ledgerRes.data.sessions)) {
      return { ...unknown('consolidation.json schema mismatch'), internal }
    }
    entry = lookupSession(ledgerRes.data.sessions, sessionId)
    if (entry && (
      (entry.checked != null && !isPlainObject(entry.checked)) ||
      (entry.inflight != null && !isPlainObject(entry.inflight)) ||
      (entry.pending != null && !isPlainObject(entry.pending))
    )) {
      return { ...unknown('consolidation.json entry schema mismatch'), internal }
    }
  } else if (ledgerRes.status === 'corrupt') {
    return { ...unknown(`consolidation.json ${ledgerRes.reason}`), internal }
  }

  const pending = entry?.pending?.throughSeq
  return {
    ...base,
    installed: true,
    bound: true,
    internal,
    libraryId: typeof binding.libraryId === 'string' ? binding.libraryId : null,
    checkedThroughSeq: legacyCheckedThrough(binding, entry),
    pendingThroughSeq: isSeq(pending) ? pending : null,
    consolidating: legacyConsolidating(entry, nowMs),
  }
}

function normalizeServiceState(raw) {
  if (!isPlainObject(raw)) return null
  const consolidating = isPlainObject(raw.consolidating) ? raw.consolidating : {}
  const externalFold = isPlainObject(raw.externalFold) ? raw.externalFold : {}
  const serviceInternal =
    typeof raw.internal === 'boolean'
      ? raw.internal
      : typeof raw.consolidationFork === 'boolean'
        ? raw.consolidationFork
        : null
  const serviceMemoryActive = typeof raw.memoryActive === 'boolean' ? raw.memoryActive : null
  const serviceConsolidationEligible =
    typeof raw.consolidationEligible === 'boolean' ? raw.consolidationEligible : null
  const serviceBound = typeof raw.bound === 'boolean' ? raw.bound : null
  return {
    bound: serviceBound,
    ...(serviceInternal !== null ? { internal: serviceInternal } : {}),
    ...(serviceMemoryActive !== null ? { memoryActive: serviceMemoryActive } : {}),
    ...(serviceConsolidationEligible !== null
      ? { consolidationEligible: serviceConsolidationEligible }
      : {}),
    libraryId: typeof raw.libraryId === 'string' ? raw.libraryId : null,
    checkedThroughSeq: isSeq(raw.checkedThroughSeq) ? raw.checkedThroughSeq : null,
    pendingThroughSeq: isSeq(raw.pendingThroughSeq) ? raw.pendingThroughSeq : null,
    checkedAt: typeof raw.checkedAt === 'string' ? raw.checkedAt : null,
    consolidating: {
      active: consolidating.active === true,
      kind: typeof consolidating.kind === 'string' ? consolidating.kind : null,
      leaseUntil: Number.isFinite(consolidating.leaseUntil) ? consolidating.leaseUntil : null,
    },
    externalFold: {
      active: externalFold.active === true,
      leaseUntil: Number.isFinite(externalFold.leaseUntil) ? externalFold.leaseUntil : null,
      throughSeq: isSeq(externalFold.throughSeq) ? externalFold.throughSeq : null,
    },
  }
}

/**
 * 统一的会话同步状态。source: 'service' | 'legacy' | 'none'。
 * internal=true 表示 MemU 后台整理子会话，任何模式都不得压缩。
 */
export function getMemuSyncState(link, sessionId, options = {}) {
  const config = options.config ?? {}
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now()
  if (config.memuCoordination === 'off' || !sessionId) {
    return {
      source: 'none',
      known: true,
      bound: false,
      internal: false,
      checkedThroughSeq: null,
      pendingThroughSeq: null,
      consolidating: { active: false, kind: null, leaseUntil: null },
      externalFold: { active: false, leaseUntil: null, throughSeq: null },
    }
  }
  const internalById = isMemuInternalSession(sessionId)
  const readLegacy = () =>
    readLegacyMemuSync(sessionId, {
      dshHome: options.dshHome,
      memuDataDir: options.memuDataDir,
      nowMs,
      env: options.env,
    })
  const service = link?.service ?? null
  if (service) {
    let raw
    try {
      raw = service.getSessionSyncState(String(sessionId))
    } catch (err) {
      return { ...readLegacy(), source: 'service', known: false, degraded: `service error: ${err?.message ?? String(err)}` }
    }
    const state = normalizeServiceState(raw)
    if (!state) return { ...readLegacy(), source: 'service', known: false, degraded: 'service returned no state' }
    // 服务已暴露 internal/consolidationFork 时零读盘；对未绑定 memu-maintenance-* 等内部 ID 仍按前缀硬兜底。
    const internal =
      internalById ||
      (typeof state.internal === 'boolean' ? state.internal : readLegacy().internal)
    if (typeof state.bound !== 'boolean') {
      return {
        source: 'service',
        known: false,
        degraded: 'service missing boolean bound',
        ...state,
        bound: false,
        internal,
      }
    }
    return { source: 'service', known: true, degraded: null, ...state, internal }
  }
  const legacy = readLegacy()
  if (!legacy.installed) return { ...legacy, source: 'none', internal: internalById || legacy.internal }
  return { ...legacy, source: 'legacy', internal: internalById || legacy.internal }
}

/**
 * 根据同步状态决定本次能否压缩、裁剪上限与是否需要申请折叠许可。
 * mode: 'auto'（非紧急自动） | 'emergency'（超紧急水位自动） | 'manual'（用户手动）。
 */
export function decideMemuGate(link, sync, { mode = 'auto', config = {}, sessionKey = '', nowMs = Date.now() } = {}) {
  const pass = { proceed: true, reason: 'ok', cursorCap: null, coordinate: false }
  if (!sync) return pass
  if (sync.internal) return { ...pass, proceed: false, reason: 'memu_internal_session' }
  if (sync.source === 'none') return pass
  // 互斥红线最高优先：哪怕 sync.known=false 或 bound 缺失，只要观测到在途整理/外部折叠即一律让路
  if (sync.consolidating?.active) {
    return { ...pass, proceed: false, reason: 'memu_consolidating' }
  }
  if (sync.externalFold?.active) {
    return { ...pass, proceed: false, reason: 'memu_external_fold_held' }
  }
  const unknownSince = link?.unknownSince
  if (!sync.known) {
    if (mode !== 'auto') return { ...pass, coordinate: false, reason: 'memu_state_unknown_bypass' }
    const maxYieldMs = Math.max(1, Number(config.memuUnknownMaxYieldMin) || 20) * 60_000
    const since = unknownSince?.get(sessionKey) ?? nowMs
    if (unknownSince && !unknownSince.has(sessionKey)) unknownSince.set(sessionKey, nowMs)
    if (nowMs - since < maxYieldMs) return { ...pass, proceed: false, reason: 'memu_state_unknown' }
    return { ...pass, reason: 'memu_state_unknown_timeout' }
  }
  unknownSince?.delete(sessionKey)
  if (sync.bound === false) return pass
  if (sync.bound !== true) return { ...pass, proceed: false, reason: 'memu_state_unknown' }
  const coordinate = sync.source === 'service'
  if (mode === 'auto' && config.memuRespectCursor !== false) {
    // 仅当 MemU 明确返回 consolidationEligible === false（如关闭记忆或仅开全局记忆）时，
    // 才按自身水位折叠且仍需申请折叠许可并提交结果；旧版 v1 缺失该字段不得当作 false。
    if (sync.consolidationEligible === false) {
      return { ...pass, coordinate, cursorCap: null, reason: 'memu_consolidation_ineligible' }
    }
    if (isSeq(sync.checkedThroughSeq)) {
      return { ...pass, coordinate, cursorCap: sync.checkedThroughSeq, reason: 'cursor_capped' }
    }
    return { ...pass, coordinate, cursorCap: -1, reason: 'cursor_capped' }
  }
  return { ...pass, coordinate }
}

/**
 * 非紧急自动压缩只折叠 MemU 已整理到的部分。
 * 以 run 覆盖的原文最后位置（displayEndSeq，旧摘要合拢时即其原始区间末尾）比较 cap。
 */
export function applyCursorCap(runs, cursorCap) {
  if (!Array.isArray(runs) || cursorCap === null || cursorCap === undefined) return runs
  return runs.filter((run) => {
    const end = Number.isFinite(run?.displayEndSeq) ? run.displayEndSeq : run?.endSeq
    return Number.isFinite(end) && end <= cursorCap
  })
}

function expandSeqs(raw) {
  const out = []
  if (!Array.isArray(raw)) return out
  for (const item of raw) {
    if (isSeq(item)) out.push(item)
    else if (Array.isArray(item) && item.length === 2 && isSeq(item[0]) && isSeq(item[1]) && item[1] >= item[0] && item[1] - item[0] <= 10000) {
      for (let s = item[0]; s <= item[1]; s += 1) out.push(s)
    }
  }
  return out
}

function latestSeqOf(surface, predicate) {
  for (let i = surface.length - 1; i >= 0; i -= 1) {
    if (predicate(surface[i])) return surface[i].seq
  }
  return null
}

/**
 * 一次压缩调用内的折叠许可会话：首个写入前惰性申请许可，写入间按需续期，
 * 结束时把实际被移除的消息 ID 一次性提交；没有写成任何墓碑则撤销许可。
 */
export function createMemuFoldSession({ link, sessionId, events = [], gate, mode = 'auto', log = null, nowFn = Date.now, leaseMs = DEFAULT_FOLD_LEASE_MS } = {}) {
  const say = (msg) => {
    try { if (typeof log === 'function') log(`[memu] ${msg}`) } catch {}
  }
  const service = link?.service ?? null
  let coordinate = Boolean(gate?.coordinate && service && typeof service.beginExternalCompaction === 'function')
  const eventBySeq = new Map()
  for (const ev of Array.isArray(events) ? events : []) {
    if (ev && isSeq(ev.seq)) eventBySeq.set(ev.seq, ev)
  }
  let surface = []
  try {
    surface = getActiveSurfaceEvents(Array.isArray(events) ? events : [])
  } catch {
    surface = []
  }
  const latestGuideSeq = latestSeqOf(surface, isMemuGuideEvent)
  const latestAnchorSeq = latestSeqOf(surface, isMemuAnchorEvent)

  let token = null
  let leaseUntil = 0
  let finished = false
  const foldedSeqs = new Set()
  const foldedIds = new Set()
  let writes = 0
  const status = { coordinated: false, outcome: coordinate ? 'pending' : 'not_coordinated' }

  async function renewIfNeeded() {
    if (!coordinate || finished || !token) return { ok: true }
    const now = nowFn()
    if (leaseUntil - now < RENEW_MARGIN_MS && typeof service.renewExternalCompaction === 'function') {
      let res
      try {
        res = service.renewExternalCompaction(token, { leaseMs })
      } catch (err) {
        res = { ok: false, reasonCode: err?.message ?? 'renew-error' }
      }
      if (res?.ok) {
        leaseUntil = Number(res.leaseUntil) || now + leaseMs
      } else {
        say(`折叠许可续期失败（${res?.reasonCode ?? 'unknown'}），停止后续写入`)
        status.outcome = 'lease_lost'
        return { ok: false, reason: 'memu_lease_lost' }
      }
    }
    return { ok: true }
  }

  async function beforeWrite(writeOpts = {}) {
    if (!coordinate || finished) return { ok: true }
    const now = nowFn()
    if (!token) {
      const throughSeq = isSeq(writeOpts?.throughSeq) ? writeOpts.throughSeq : null
      let res
      try {
        res = service.beginExternalCompaction(String(sessionId), {
          leaseMs,
          ...(throughSeq !== null ? { throughSeq } : {}),
        })
      } catch (err) {
        say(`申请折叠许可异常，本轮让路（绝不改走无许可分支）：${err?.message ?? String(err)}`)
        status.outcome = 'begin_error'
        return { ok: false, reason: 'memu_begin_error' }
      }
      if (res?.ok && typeof res.token === 'string') {
        token = res.token
        leaseUntil = Number(res.leaseUntil) || now + leaseMs
        status.coordinated = true
        say(`已取得折叠许可，租约至 ${new Date(leaseUntil).toISOString()}`)
        return { ok: true }
      }
      const code = res?.reasonCode || 'unknown'
      if (code === 'unbound' || code === 'disposed' || code === 'invalid-session') {
        coordinate = false
        status.outcome = `begin_${code}`
        return { ok: true }
      }
      // 协议红线：许可被拒（含紧急保护）一律本轮让路，绝不改走无许可分支
      status.outcome = `begin_refused_${code}`
      say(`折叠许可被拒（${code}），本轮让路`)
      return { ok: false, reason: `memu_${code.replace(/-/g, '_')}` }
    }
    return renewIfNeeded()
  }

  function recordWrite(tombstone) {
    writes += 1
    for (const seq of expandSeqs(tombstone?.sourceEventSeqs)) {
      foldedSeqs.add(seq)
      const ev = eventBySeq.get(seq)
      const id = ev?.data?.id ?? ev?.data?.message?.id
      if (!isOwnTombstone(ev) && typeof id === 'string' && id) foldedIds.add(id)
    }
  }

  function notification() {
    let startSeq = null
    let endSeq = null
    for (const s of foldedSeqs) {
      if (startSeq === null || s < startSeq) startSeq = s
      if (endSeq === null || s > endSeq) endSeq = s
    }
    return {
      foldedMessageIds: [...foldedIds],
      ...(startSeq !== null ? { foldedRange: { startSeq, endSeq } } : {}),
      // 最新节点没有被本次替换移除即视为仍保留（本来就没有时也不制造“丢失”）。
      preservedGuide: latestGuideSeq === null || !foldedSeqs.has(latestGuideSeq),
      preservedAnchor: latestAnchorSeq === null || !foldedSeqs.has(latestAnchorSeq),
    }
  }

  async function finish() {
    if (finished) return status
    finished = true
    if (!token) return status
    const safeAbort = (why) => {
      try {
        service.abortExternalCompaction?.(token)
      } catch {}
      status.outcome = why
    }
    if (writes === 0) {
      safeAbort('aborted_no_writes')
      return status
    }
    const payload = notification()
    let res
    try {
      res = service.commitExternalCompaction(token, payload)
    } catch (err) {
      say(`提交折叠通知异常，已撤销许可：${err?.message ?? String(err)}`)
      safeAbort('commit_error')
      return status
    }
    if (res?.ok) {
      status.outcome = 'committed'
      status.releasedMessageIds = Array.isArray(res.releasedMessageIds) ? res.releasedMessageIds.length : 0
      status.releasedMemoryIds = Array.isArray(res.releasedMemoryIds) ? res.releasedMemoryIds.length : 0
      say(`已提交折叠通知：移除消息 ${payload.foldedMessageIds.length} 条，撤销注入 ${status.releasedMessageIds} 条，guide=${payload.preservedGuide} anchor=${payload.preservedAnchor}`)
    } else if (res?.reasonCode === 'reservation-expired' && typeof service.notifyExternalCompaction === 'function') {
      // 宿主替换已成功但租约刚好过期：按契约补调一次幂等 notifyExternalCompaction 完成精确去重撤销。
      try {
        const repaired = service.notifyExternalCompaction(String(sessionId), payload)
        status.outcome = 'committed_via_notify'
        status.releasedMessageIds = Array.isArray(repaired?.releasedMessageIds) ? repaired.releasedMessageIds.length : 0
        status.releasedMemoryIds = Array.isArray(repaired?.releasedMemoryIds) ? repaired.releasedMemoryIds.length : 0
        say(`折叠租约已过期，已通过 notifyExternalCompaction 补做精确撤销：移除消息 ${payload.foldedMessageIds.length} 条，撤销注入 ${status.releasedMessageIds} 条`)
      } catch (err) {
        status.outcome = 'commit_reservation-expired'
        say(`折叠租约过期且补调 notifyExternalCompaction 失败：${err?.message ?? String(err)}`)
      }
    } else {
      status.outcome = `commit_${res?.reasonCode ?? 'failed'}`
      say(`提交折叠通知未成功（${res?.reasonCode ?? 'unknown'}），去重记录保持原状`)
      if (res?.leaseReleased !== true) safeAbort(status.outcome)
    }
    return status
  }

  return {
    get coordinated() {
      return status.coordinated
    },
    get hasToken() {
      return Boolean(token)
    },
    beforeWrite,
    renewIfNeeded,
    recordWrite,
    finish,
    status,
    notification,
  }
}

/** 给 status 工具与面板展示的精简联动状态（严格满足 DSH 单类型 JSON Schema，无值可选键省略）。 */
export function describeMemuLinkage(link, sync) {
  return {
    channel: link?.service ? 'service' : sync?.source === 'legacy' ? 'legacy' : 'none',
    protocolMismatch: Boolean(link?.protocolMismatch),
    known: sync ? sync.known !== false : true,
    bound: Boolean(sync?.bound),
    internal: Boolean(sync?.internal),
    ...(typeof sync?.memoryActive === 'boolean' ? { memoryActive: sync.memoryActive } : {}),
    ...(typeof sync?.consolidationEligible === 'boolean'
      ? { consolidationEligible: sync.consolidationEligible }
      : {}),
    ...(isSeq(sync?.checkedThroughSeq) ? { checkedThroughSeq: sync.checkedThroughSeq } : {}),
    ...(isSeq(sync?.pendingThroughSeq) ? { pendingThroughSeq: sync.pendingThroughSeq } : {}),
    consolidating: Boolean(sync?.consolidating?.active),
    externalFold: Boolean(sync?.externalFold?.active),
    ...(typeof sync?.degraded === 'string' && sync.degraded ? { degraded: sync.degraded } : {}),
  }
}
