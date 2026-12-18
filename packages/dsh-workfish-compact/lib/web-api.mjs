import fs from 'node:fs'
import path from 'node:path'
import {
  COMPACT_PROFILES,
  CURATE_MODES,
  CURATE_POLICIES,
  DEFAULT_SUMMARY_PROMPT,
  PROFILE_PROMPTS,
  TARGET_MODES,
  bindSessionInConfig,
  clearSessionOverrideInConfig,
  discoverCompanionSessions,
  getDefaultPromptForProfile,
  loadConfig,
  maskDisplayPath,
  matchTargetSession,
  normalizeDirForCompare,
  normalizeDirPath,
  normalizeSid,
  resolveConfigPath,
  resolveCurationDir,
  resolveDefaultColdArchiveRoot,
  resolveDshHome,
  resolveStateDir,
  resolveSummaryConfigPriority,
  saveConfig,
  unbindSessionInConfig,
} from './core/config.mjs'
import {
  buildCurationCatalog,
  decideDraftCuration,
  loadCurationState,
  probeCurationExecutionMode,
  undoCurationAction,
} from './core/curation.mjs'
import {
  listColdArchives,
  readColdArchive,
  resolveColdArchiveRoot,
} from './core/cold-archive.mjs'
import {
  inspectSessionSurface,
  inspectTailSurface,
  planColdArchive,
  recallRawEvents,
  redactSensitiveText,
} from './core/planner.mjs'
import {
  commitPendingCurationsOnTurnEnd,
  getInFlightSet,
  readSessionFileEvents,
  resolveSessionEvents,
  runColdArchiveForSession,
  runCompactionForSession,
  runCurationCycleForSession,
  runTailPruneForSession,
} from './core/runtime.mjs'
import { runSelfCheck } from './core/self-check.mjs'
import { createSelfUpdater } from './core/self-update.mjs'
import {
  extractTitleFromEvents,
  listSessions,
  makeSessionAlias,
  readTitleSnapshotsMap,
  resolveLiveSessionTitle,
} from './core/sessions.mjs'

export const API_PREFIX = '/workfish-compact/api'
const PLUGIN_PACKAGE_NAME = 'dsh-workfish-compact'
const MAX_BODY = 64 * 1024
const PREVIEW_RATE_WINDOW_MS = 10_000
const PREVIEW_RATE_MAX = 3
const fallbackPreviewBuckets = new Map()

function getHeader(req, name) {
  const headers = req?.headers
  if (!headers || typeof headers !== 'object') return ''
  const direct = headers[name]
  if (direct !== undefined) {
    return Array.isArray(direct) ? String(direct[0] ?? '') : String(direct ?? '')
  }
  const target = String(name).toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === target) {
      return Array.isArray(v) ? String(v[0] ?? '') : String(v ?? '')
    }
  }
  return ''
}

function hasJsonContentType(req) {
  const raw = getHeader(req, 'content-type')
  if (!raw) return false
  const mediaType = raw.split(';')[0].trim().toLowerCase()
  return mediaType === 'application/json'
}

function validateCsrfHeaders(req) {
  const secFetchSite = getHeader(req, 'sec-fetch-site').trim().toLowerCase()
  if (secFetchSite === 'cross-site') {
    return { ok: false, code: 'cross-site-blocked', error: '禁止跨站请求访问本地管理接口' }
  }
  const origin = getHeader(req, 'origin').trim()
  if (origin) {
    if (origin.toLowerCase() === 'null') {
      return { ok: false, code: 'origin-mismatch', error: '禁止空 Origin 访问本地管理接口' }
    }
    const host = getHeader(req, 'host').trim().toLowerCase()
    if (!host) {
      return { ok: false, code: 'origin-mismatch', error: '请求来源（Origin）与服务主机不一致' }
    }
    try {
      const parsedOrigin = new URL(origin)
      if (parsedOrigin.host.toLowerCase() !== host) {
        return { ok: false, code: 'origin-mismatch', error: '请求来源（Origin）与服务主机不一致' }
      }
    } catch {
      return { ok: false, code: 'origin-mismatch', error: '请求来源（Origin）格式无效' }
    }
  }
  return { ok: true }
}

function checkPreviewRateLimit(sid, options = {}) {
  const buckets =
    options?.previewBuckets instanceof Map ? options.previewBuckets : fallbackPreviewBuckets
  const windowMs =
    Number.isFinite(options?.previewRateWindowMs) && options.previewRateWindowMs > 0
      ? options.previewRateWindowMs
      : PREVIEW_RATE_WINDOW_MS
  const maxCount =
    Number.isFinite(options?.previewRateMax) && options.previewRateMax >= 1
      ? Math.floor(options.previewRateMax)
      : PREVIEW_RATE_MAX
  const now = Date.now()
  const existing = buckets.get(sid) || []
  const recent = existing.filter((ts) => now - ts < windowMs)
  if (recent.length >= maxCount) {
    buckets.set(sid, recent)
    return { allowed: false }
  }
  recent.push(now)
  buckets.set(sid, recent)
  return { allowed: true }
}

function handleConfigMutationError(err) {
  if (err?.code === 'CONFIG_CORRUPTED') {
    return errResult(409, 'config-corrupted', err.message)
  }
  if (err?.code === 'CONFIG_LOCK_BUSY') {
    return errResult(409, 'config-lock-busy', err.message)
  }
  throw err
}

function safeGet(ctx, key) {
  try {
    return ctx?.get?.(key) ?? ctx?.[key] ?? null
  } catch {
    return null
  }
}

export function send(res, code, payload) {
  if (!res || res.writableEnded) return
  let text
  try {
    text = JSON.stringify(payload)
  } catch {
    text = '{"ok":false,"code":"serialize-failed","error":"响应序列化失败"}'
  }
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(text)
}

function readJson(req, maxBytes = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let over = false
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buf.length
      if (over) {
        if (size > 2 * maxBytes) req.destroy?.()
        return
      }
      if (size > maxBytes) {
        over = true
        chunks.length = 0
        const err = new Error('body too large')
        err.statusCode = 413
        reject(err)
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (over) return
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') return resolve({})
      try {
        const value = JSON.parse(text)
        resolve(value && typeof value === 'object' && !Array.isArray(value) ? value : {})
      } catch {
        const err = new Error('invalid json')
        err.statusCode = 400
        reject(err)
      }
    })
    req.on('error', (err) => reject(err))
  })
}

function toOptNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim())
    if (Number.isFinite(n)) return n
  }
  return undefined
}

function buildConfigPatch(body = {}) {
  const patch = {}
  if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
  if (typeof body.autoCompact === 'boolean') patch.autoCompact = body.autoCompact
  if (COMPACT_PROFILES.includes(body.compactProfile)) patch.compactProfile = body.compactProfile
  if (typeof body.includeToolDigest === 'boolean') {
    patch.includeToolDigest = body.includeToolDigest
  }
  if (typeof body.appendMissingAnchors === 'boolean') {
    patch.appendMissingAnchors = body.appendMissingAnchors
  }
  if (TARGET_MODES.includes(body.targetMode)) patch.targetMode = body.targetMode
  if (typeof body.autoDetectPlugins === 'boolean') {
    patch.autoDetectPlugins = body.autoDetectPlugins
  }
  const threshold = toOptNumber(body.thresholdChars)
  if (threshold !== undefined) patch.thresholdChars = threshold
  const thresholdContextPercent = toOptNumber(body.thresholdContextPercent)
  if (thresholdContextPercent !== undefined) {
    patch.thresholdContextPercent = thresholdContextPercent
  }
  const contextPercentGraceTurns = toOptNumber(body.contextPercentGraceTurns)
  if (contextPercentGraceTurns !== undefined) {
    patch.contextPercentGraceTurns = contextPercentGraceTurns
  }
  if (CURATE_POLICIES.includes(body.curatePolicy)) patch.curatePolicy = body.curatePolicy
  if (CURATE_MODES.includes(body.curateMode)) patch.curateMode = body.curateMode
  if (typeof body.curateScheduleEnabled === 'boolean') {
    patch.curateScheduleEnabled = body.curateScheduleEnabled
  }
  if (typeof body.curateWindowStart === 'string') patch.curateWindowStart = body.curateWindowStart
  if (typeof body.curateWindowEnd === 'string') patch.curateWindowEnd = body.curateWindowEnd
  const curateIdleMinutes = toOptNumber(body.curateIdleMinutes)
  if (curateIdleMinutes !== undefined) patch.curateIdleMinutes = curateIdleMinutes
  const curateCooldownHours = toOptNumber(body.curateCooldownHours)
  if (curateCooldownHours !== undefined) patch.curateCooldownHours = curateCooldownHours
  const curateMaxPins = toOptNumber(body.curateMaxPins)
  if (curateMaxPins !== undefined) patch.curateMaxPins = curateMaxPins
  const curateMaxPinPercent = toOptNumber(body.curateMaxPinPercent)
  if (curateMaxPinPercent !== undefined) patch.curateMaxPinPercent = curateMaxPinPercent
  const curateMaxRewritesPerPass = toOptNumber(body.curateMaxRewritesPerPass)
  if (curateMaxRewritesPerPass !== undefined) {
    patch.curateMaxRewritesPerPass = curateMaxRewritesPerPass
  }
  const keepRecentTurns = toOptNumber(body.keepRecentTurns)
  if (keepRecentTurns !== undefined) patch.keepRecentTurns = keepRecentTurns
  const maxSummaryChars = toOptNumber(body.maxSummaryChars)
  if (maxSummaryChars !== undefined) patch.maxSummaryChars = maxSummaryChars
  const replyMaxChars = toOptNumber(body.replyMaxChars)
  if (replyMaxChars !== undefined) patch.replyMaxChars = replyMaxChars
  const replySentenceLimit = toOptNumber(body.replySentenceLimit)
  if (replySentenceLimit !== undefined) patch.replySentenceLimit = replySentenceLimit
  const maxRunsPerTurn = toOptNumber(body.maxRunsPerTurn)
  if (maxRunsPerTurn !== undefined) patch.maxRunsPerTurn = maxRunsPerTurn
  const minBatchChars = toOptNumber(body.minBatchChars)
  if (minBatchChars !== undefined) patch.minBatchChars = minBatchChars
  const minBatchTurns = toOptNumber(body.minBatchTurns)
  if (minBatchTurns !== undefined) patch.minBatchTurns = minBatchTurns
  const llmTimeoutMs = toOptNumber(body.llmTimeoutMs)
  if (llmTimeoutMs !== undefined) patch.llmTimeoutMs = llmTimeoutMs
  if (typeof body.rollupEnabled === 'boolean') patch.rollupEnabled = body.rollupEnabled
  const rollupMinTombstones = toOptNumber(body.rollupMinTombstones)
  if (rollupMinTombstones !== undefined) patch.rollupMinTombstones = rollupMinTombstones
  const rollupKeepRecentTombstones = toOptNumber(body.rollupKeepRecentTombstones)
  if (rollupKeepRecentTombstones !== undefined) {
    patch.rollupKeepRecentTombstones = rollupKeepRecentTombstones
  }
  const rollupBatchSize = toOptNumber(body.rollupBatchSize)
  if (rollupBatchSize !== undefined) patch.rollupBatchSize = rollupBatchSize
  const rollupMaxSummaryChars = toOptNumber(body.rollupMaxSummaryChars)
  if (rollupMaxSummaryChars !== undefined) patch.rollupMaxSummaryChars = rollupMaxSummaryChars
  if (typeof body.coldArchiveEnabled === 'boolean') {
    patch.coldArchiveEnabled = body.coldArchiveEnabled
  }
  const coldArchiveTriggerChars = toOptNumber(body.coldArchiveTriggerChars)
  if (coldArchiveTriggerChars !== undefined) {
    patch.coldArchiveTriggerChars = coldArchiveTriggerChars
  }
  const coldArchiveKeepRecent = toOptNumber(body.coldArchiveKeepRecent)
  if (coldArchiveKeepRecent !== undefined) patch.coldArchiveKeepRecent = coldArchiveKeepRecent
  const coldArchiveBatchSize = toOptNumber(body.coldArchiveBatchSize)
  if (coldArchiveBatchSize !== undefined) patch.coldArchiveBatchSize = coldArchiveBatchSize
  const coldArchiveMaxImpressionChars = toOptNumber(body.coldArchiveMaxImpressionChars)
  if (coldArchiveMaxImpressionChars !== undefined) {
    patch.coldArchiveMaxImpressionChars = coldArchiveMaxImpressionChars
  }
  if (typeof body.coldArchiveDir === 'string') patch.coldArchiveDir = body.coldArchiveDir
  if (body.memuCoordination === 'auto' || body.memuCoordination === 'off') {
    patch.memuCoordination = body.memuCoordination
  }
  if (typeof body.memuRespectCursor === 'boolean') patch.memuRespectCursor = body.memuRespectCursor
  if (typeof body.memuProtectNodes === 'boolean') patch.memuProtectNodes = body.memuProtectNodes
  const memuEmergencyPercent = toOptNumber(body.memuEmergencyPercent)
  if (memuEmergencyPercent !== undefined) patch.memuEmergencyPercent = memuEmergencyPercent
  const memuUnknownMaxYieldMin = toOptNumber(body.memuUnknownMaxYieldMin)
  if (memuUnknownMaxYieldMin !== undefined) patch.memuUnknownMaxYieldMin = memuUnknownMaxYieldMin

  if (typeof body.assistantName === 'string') patch.assistantName = body.assistantName
  if (typeof body.userName === 'string') patch.userName = body.userName
  if (body.resetPrompt === true) {
    patch.summaryPrompt = getDefaultPromptForProfile(patch.compactProfile || body.compactProfile)
  } else if (typeof body.summaryPrompt === 'string') {
    patch.summaryPrompt = body.summaryPrompt
  }
  if (typeof body.useLlm === 'boolean') patch.useLlm = body.useLlm
  if (typeof body.summarizationProvider === 'string') {
    patch.summarizationProvider = body.summarizationProvider
  }
  if (typeof body.summarizationModel === 'string') {
    patch.summarizationModel = body.summarizationModel
  }
  if (Array.isArray(body.ignoreSourceKinds)) {
    patch.ignoreSourceKinds = body.ignoreSourceKinds
  } else if (typeof body.ignoreSourceKinds === 'string') {
    patch.ignoreSourceKinds = body.ignoreSourceKinds
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean)
  }
  if (typeof body.debug === 'boolean') patch.debug = body.debug
  return patch
}

async function collectStatus(ctx, options = {}) {
  const dshHome = resolveDshHome(ctx, options?.dshHome)
  const configPath = resolveConfigPath(ctx, options)
  const config = loadConfig(configPath)
  const discovery = discoverCompanionSessions({
    ctx,
    dshHome,
    fishHomeDir: options?.fishHomeDir,
    perchHomeDir: options?.perchHomeDir,
    homeJsonPath: options?.homeJsonPath,
    lockJsonPath: options?.lockJsonPath,
  })
  let sessions = []
  let listError = ''
  try {
    sessions = await listSessions(ctx, {
      config,
      dshHome,
      discovery,
      fishHomeDir: options?.fishHomeDir,
      perchHomeDir: options?.perchHomeDir,
      homeJsonPath: options?.homeJsonPath,
      lockJsonPath: options?.lockJsonPath,
    })
  } catch (err) {
    listError = String(err?.message ?? err).slice(0, 160)
  }

  const maskedSessions = Array.isArray(sessions)
    ? sessions.map((row) => ({ ...row, cwd: maskDisplayPath(row.cwd, dshHome) }))
    : []

  return {
    now: new Date().toISOString(),
    config,
    summaryPriority: resolveSummaryConfigPriority(config),
    defaultSummaryPrompt: DEFAULT_SUMMARY_PROMPT,
    profilePrompts: PROFILE_PROMPTS,
    autoDetected: discovery.summary,
    sessions: maskedSessions,
    listError,
    configPath: maskDisplayPath(configPath, dshHome),
  }
}

function errResult(status, code, error) {
  return { __error: { status, code, error } }
}

function parseOptInt(value) {
  if (value === null || value === undefined || String(value).trim() === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) ? Math.floor(n) : undefined
}

function parseSelectedRanges(raw) {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => ({
      startSeq: Number(item?.startSeq),
      endSeq: Number(item?.endSeq),
    }))
    .filter((item) => Number.isFinite(item.startSeq) && Number.isFinite(item.endSeq))
}

function parsePruneSeqs(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  for (const item of raw) {
    const n = Number(item)
    if (Number.isSafeInteger(n) && n >= 0 && !seen.has(n)) {
      seen.add(n)
      out.push(n)
      if (out.length >= 10000) break
    }
  }
  return out.sort((a, b) => a - b)
}

function candidateSessionIds(rawSessionId) {
  const raw = String(rawSessionId ?? '').trim()
  const sid = normalizeSid(raw)
  const out = []
  for (const c of [raw, sid, sid ? `session-${sid}` : '']) {
    if (c && !out.includes(c)) out.push(c)
  }
  return out
}

function findLiveSession(ctx, rawSessionId) {
  const candidates = candidateSessionIds(rawSessionId)
  const agents = safeGet(ctx, 'agents')
  const sessionsSvc = safeGet(ctx, 'sessions')
  for (const id of candidates) {
    try {
      const ag = agents?.get?.(id)
      if (ag?.session) return ag.session
    } catch {
      // 忽略 agents 查找异常
    }
    try {
      const s = sessionsSvc?.get?.(id)
      if (s) return s
    } catch {
      // 忽略 sessions 查找异常
    }
  }
  return null
}

async function acquireWritableSession(ctx, rawSessionId, options = {}) {
  if (typeof options?.resolveSession === 'function') {
    try {
      const custom = await options.resolveSession(rawSessionId)
      if (custom) return { session: custom }
    } catch {
      // 回落到标准会话获取路径
    }
  }
  const live = findLiveSession(ctx, rawSessionId)
  if (live) return { session: live }

  const sc = safeGet(ctx, 'sessionController')
  if (typeof sc?.resolveAgent === 'function') {
    const raw = String(rawSessionId ?? '').trim()
    const sid = normalizeSid(raw)
    const order = []
    for (const c of [raw, sid ? `session-${sid}` : '', sid]) {
      if (c && !order.includes(c)) order.push(c)
    }
    for (const id of order) {
      try {
        const res = await sc.resolveAgent(id)
        if (res?.agent?.session) {
          return { session: res.agent.session }
        }
      } catch {
        // 尝试下一候选 ID
      }
    }
  }

  return {
    session: null,
    error: '无法挂载该会话的持久化写入句柄（会话不存在、归属于子代理或宿主未就绪）',
  }
}

async function loadReadOnlySessionSnapshot(ctx, rawSessionId, options = {}) {
  const dshHome = resolveDshHome(ctx, options?.dshHome)
  const live = findLiveSession(ctx, rawSessionId)
  let events = null
  if (live) {
    events = await resolveSessionEvents(
      ctx,
      live,
      rawSessionId,
      options?.getEvents,
      dshHome,
      options
    )
  } else {
    if (typeof options?.getEvents === 'function') {
      events = await options.getEvents(null, rawSessionId)
    }
    if (!Array.isArray(events) || events.length === 0) {
      const sessionsSvc = safeGet(ctx, 'sessions')
      if (typeof sessionsSvc?.getEvents === 'function') {
        for (const id of candidateSessionIds(rawSessionId)) {
          try {
            const got = await sessionsSvc.getEvents(id)
            if (Array.isArray(got) && got.length > 0) {
              events = got
              break
            }
          } catch {
            // 忽略
          }
        }
      }
    }
    if (!Array.isArray(events) || events.length === 0) {
      for (const id of candidateSessionIds(rawSessionId)) {
        const disk = readSessionFileEvents(id, dshHome, { ...options, ctx })
        if (Array.isArray(disk) && disk.length > 0) {
          events = disk
          break
        }
      }
    }
  }
  return { live, events: Array.isArray(events) ? events : [] }
}

async function loadSessionViewContext(ctx, rawSessionId, options = {}) {
  const dshHome = resolveDshHome(ctx, options?.dshHome)
  const configPath = resolveConfigPath(ctx, options)
  const config = loadConfig(configPath)
  const discovery = discoverCompanionSessions({
    ctx,
    dshHome,
    fishHomeDir: options?.fishHomeDir,
    perchHomeDir: options?.perchHomeDir,
    homeJsonPath: options?.homeJsonPath,
    lockJsonPath: options?.lockJsonPath,
  })
  const sid = normalizeSid(rawSessionId)
  const { live, events } = await loadReadOnlySessionSnapshot(ctx, rawSessionId, options)

  let effectiveId = live?.header?.id || live?.id || String(rawSessionId)
  let cwd = live?.header?.cwd ?? live?.cwd ?? ''
  let title =
    resolveLiveSessionTitle(ctx, live, events) ||
    extractTitleFromEvents(events) ||
    live?.header?.title ||
    live?.title ||
    ''

  // 轻量单条补齐 cwd 与标题，避免每次 /session/inspect 或 /session/tail 全量扫描所有会话
  if (!cwd) {
    try {
      const reg = safeGet(ctx, 'workspaceRegistry')
      if (reg && typeof reg.list === 'function') {
        const wsList = await reg.list()
        const arr = Array.isArray(wsList) ? wsList : Array.isArray(wsList?.items) ? wsList.items : []
        for (const ws of arr) {
          const ids = Array.isArray(ws?.sessionIds) ? ws.sessionIds : []
          const hit = ids.find((id) => normalizeSid(id) === sid)
          if (hit) {
            if (!live) effectiveId = String(hit)
            cwd = String(ws.path ?? ws.cwd ?? '').trim()
            break
          }
        }
      }
    } catch {
      // 忽略工作区表读取异常
    }
  }

  if (!title) {
    try {
      const snapMap = await readTitleSnapshotsMap(ctx, [effectiveId])
      title = snapMap.get(effectiveId) || snapMap.get(sid) || ''
    } catch {
      // 忽略单条标题快照异常
    }
  }

  if (!cwd) {
    try {
      const all = await listSessions(ctx, {
        config,
        dshHome,
        discovery,
        fishHomeDir: options?.fishHomeDir,
        perchHomeDir: options?.perchHomeDir,
        homeJsonPath: options?.homeJsonPath,
        lockJsonPath: options?.lockJsonPath,
      })
      const meta = all.find((row) => normalizeSid(row.sessionId) === sid) || null
      if (meta) {
        if (!live && meta.sessionId) effectiveId = meta.sessionId
        cwd = meta.cwd || cwd
        title = title || meta.title || ''
      }
    } catch {
      // 忽略全量回退异常
    }
  }
  const match = matchTargetSession(
    { sessionId: effectiveId, cwd },
    config,
    { ctx, dshHome, discovery }
  )

  return {
    config,
    events,
    base: {
      sessionId: effectiveId,
      shortId: sid,
      alias: makeSessionAlias(effectiveId),
      title,
      cwd: maskDisplayPath(cwd, dshHome),
      isLive: Boolean(live),
      inFlight: getInFlightSet(options).has(sid),
      hasEvents: events.length > 0,
      match,
    },
  }
}

async function buildInspectionPayload(ctx, rawSessionId, options = {}, params = {}) {
  const { config, events, base } = await loadSessionViewContext(ctx, rawSessionId, options)
  const inspection = inspectSessionSurface(events, config, {
    keepRecentTurns: params.keepRecentTurns,
    seqStart: params.seqStart,
    seqEnd: params.seqEnd,
    ignoreThreshold: true,
  })
  return { ...base, ...inspection }
}

async function buildTailPayload(ctx, rawSessionId, options = {}, params = {}) {
  const { config, events, base } = await loadSessionViewContext(ctx, rawSessionId, options)
  const tail = inspectTailSurface(events, config, {
    turns: params.turns,
    keepRecentTurns: params.keepRecentTurns,
  })
  return { ...base, ...tail }
}

function readLogTail(logPath, maxBytes = 64 * 1024, maxLines = 80, dshHome = '') {
  const displayLogPath = maskDisplayPath(logPath, dshHome)
  if (!logPath || !fs.existsSync(logPath)) {
    return { exists: false, logPath: displayLogPath, lines: [] }
  }
  const st = fs.statSync(logPath)
  const size = Number(st.size || 0)
  if (size <= 0) {
    return { exists: true, logPath: displayLogPath, lines: [] }
  }
  const readSize = Math.min(size, maxBytes)
  const start = size - readSize
  const buf = Buffer.alloc(readSize)
  const fd = fs.openSync(logPath, 'r')
  try {
    fs.readSync(fd, buf, 0, readSize, start)
  } finally {
    fs.closeSync(fd)
  }
  let text = buf.toString('utf8')
  if (start > 0) {
    const nl = text.indexOf('\n')
    if (nl !== -1) text = text.slice(nl + 1)
  }
  const lines = text
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .slice(-maxLines)
    .map((l) => redactSensitiveText(l))
  return { exists: true, logPath: displayLogPath, lines }
}

const ROUTES = [
  {
    method: 'GET',
    pattern: /^\/status$/,
    async run({ ctx, options }) {
      return collectStatus(ctx, options)
    },
  },
  {
    method: 'POST',
    pattern: /^\/config$/,
    async run({ ctx, body, options }) {
      const configPath = resolveConfigPath(ctx, options)
      const patch = buildConfigPatch(body)
      try {
        saveConfig(patch, configPath)
      } catch (err) {
        return handleConfigMutationError(err)
      }
      return collectStatus(ctx, options)
    },
  },
  {
    method: 'POST',
    pattern: /^\/session$/,
    async run({ ctx, body, options }) {
      const sid = normalizeSid(body?.sessionId)
      if (!sid) {
        return errResult(400, 'missing-session-id', '缺少有效的 sessionId')
      }
      const op = String(body?.op ?? '').trim()
      const configPath = resolveConfigPath(ctx, options)
      try {
        if (op === 'bind') {
          bindSessionInConfig(sid, configPath)
        } else if (op === 'unbind') {
          unbindSessionInConfig(sid, configPath, { addToExclude: true })
        } else if (op === 'reset') {
          clearSessionOverrideInConfig(sid, configPath)
        } else {
          return errResult(400, 'bad-op', `不支持的会话操作: ${op || '空'}`)
        }
      } catch (err) {
        return handleConfigMutationError(err)
      }
      return collectStatus(ctx, options)
    },
  },
  {
    method: 'GET',
    pattern: /^\/session\/inspect$/,
    async run({ ctx, url, options }) {
      const rawSid = String(url?.searchParams?.get('sessionId') ?? '').trim()
      const sid = normalizeSid(rawSid)
      if (!sid) {
        return errResult(400, 'missing-session-id', '缺少有效的 sessionId')
      }
      const keepRecentTurns = parseOptInt(url.searchParams.get('keepRecentTurns'))
      const seqStart = parseOptInt(url.searchParams.get('seqStart'))
      const seqEnd = parseOptInt(url.searchParams.get('seqEnd'))
      return buildInspectionPayload(ctx, rawSid, options, {
        keepRecentTurns,
        seqStart,
        seqEnd,
      })
    },
  },
  {
    method: 'GET',
    pattern: /^\/session\/tail$/,
    async run({ ctx, url, options }) {
      const rawSid = String(url?.searchParams?.get('sessionId') ?? '').trim()
      const sid = normalizeSid(rawSid)
      if (!sid) {
        return errResult(400, 'missing-session-id', '缺少有效的 sessionId')
      }
      const turns = parseOptInt(url.searchParams.get('turns'))
      const keepRecentTurns = parseOptInt(url.searchParams.get('keepRecentTurns'))
      return buildTailPayload(ctx, rawSid, options, {
        turns,
        keepRecentTurns,
      })
    },
  },
  {
    method: 'GET',
    pattern: /^\/session\/recall$/,
    async run({ ctx, url, options }) {
      const rawSid = String(url?.searchParams?.get('sessionId') ?? '').trim()
      const sid = normalizeSid(rawSid)
      if (!sid) {
        return errResult(400, 'missing-session-id', '缺少有效的 sessionId')
      }
      const startSeq = parseOptInt(url.searchParams.get('startSeq'))
      const endSeq = parseOptInt(url.searchParams.get('endSeq'))
      const query = String(url?.searchParams?.get('query') ?? '').trim()
      const includeTools = url?.searchParams?.get('includeTools') === 'true'
      const maxChars = parseOptInt(url.searchParams.get('maxChars'))
      const configPath = resolveConfigPath(ctx, options)
      const config = loadConfig(configPath)
      const { events } = await loadReadOnlySessionSnapshot(ctx, rawSid, options)
      if (events.length === 0) {
        return errResult(404, 'session-events-not-found', '未读取到该会话的对话记录')
      }
      const recalled = recallRawEvents(events, {
        startSeq,
        endSeq,
        query,
        includeTools,
        maxChars,
        config,
      })
      if (!recalled.ok) {
        return errResult(400, 'invalid-recall-params', recalled.error || '回查参数无效')
      }
      return {
        sessionId: rawSid,
        shortId: sid,
        ...recalled,
      }
    },
  },
  {
    method: 'POST',
    pattern: /^\/session\/preview$/,
    async run({ ctx, body, options }) {
      const rawSid = String(body?.sessionId ?? '').trim()
      const sid = normalizeSid(rawSid)
      if (!sid) {
        return errResult(400, 'missing-session-id', '缺少有效的 sessionId')
      }
      const inFlight = getInFlightSet(options)
      if (inFlight.has(sid)) {
        return errResult(409, 'compaction-in-flight', '该会话正在执行压缩，请稍后再试。')
      }
      const rate = checkPreviewRateLimit(sid, options)
      if (!rate.allowed) {
        return errResult(429, 'rate-limited', '预览请求过于频繁，请稍后再试')
      }
      const keepRecentTurns = parseOptInt(body?.keepRecentTurns)
      const seqStart = parseOptInt(body?.seqStart)
      const seqEnd = parseOptInt(body?.seqEnd)
      const selectedRanges = parseSelectedRanges(body?.selectedRanges)
      const useLlm = typeof body?.useLlm === 'boolean' ? body.useLlm : undefined

      inFlight.add(sid)
      let res
      try {
        const { live, events } = await loadReadOnlySessionSnapshot(ctx, rawSid, options)
        if (events.length === 0) {
          return errResult(404, 'session-events-not-found', '未读取到该会话的对话记录')
        }

        const readOnlySession = live || { id: rawSid, header: { id: rawSid } }
        res = await runCompactionForSession(ctx, readOnlySession, {
          ...options,
          inFlightSessions: inFlight,
          llm: options?.llm ?? options?.llmRef?.current ?? safeGet(ctx, 'llm'),
          getEvents: async () => events,
          dryRun: true,
          manualTrigger: true,
          ignoreThreshold: true,
          forceRun: true,
          maxRunsLimit: 10,
          keepRecentTurns,
          useLlm,
          selectedRanges,
          seqStart,
          seqEnd,
        })
      } finally {
        inFlight.delete(sid)
      }
      const previews = Array.isArray(res.previews) ? res.previews : []
      const totalRawChars = previews.reduce((sum, p) => sum + Number(p.rawChars || 0), 0)
      const totalSummaryChars = previews.reduce((sum, p) => sum + Number(p.summaryChars || 0), 0)
      return {
        sessionId: rawSid,
        shortId: sid,
        reason: String(res.reason || ''),
        matchReason: res.matchReason || '',
        previews,
        totalRawChars,
        totalSummaryChars,
        savedChars: Math.max(0, totalRawChars - totalSummaryChars),
      }
    },
  },
  {
    method: 'POST',
    pattern: /^\/session\/compact$/,
    async run({ ctx, body, options }) {
      const rawSid = String(body?.sessionId ?? '').trim()
      const sid = normalizeSid(rawSid)
      if (!sid) {
        return errResult(400, 'missing-session-id', '缺少有效的 sessionId')
      }
      if (body?.confirm !== true) {
        return errResult(409, 'confirm-required', '执行压缩写入前需要 confirm: true 确认')
      }
      const configPath = resolveConfigPath(ctx, options)
      const config = loadConfig(configPath)
      if (!config.enabled) {
        return errResult(
          409,
          'disabled',
          '全局记忆压缩总开关已停用（enabled=false）。如需仅手动操作，请开启总开关并关闭后台自动压缩。'
        )
      }
      if (config.excludeSessionIds.includes(sid)) {
        return errResult(
          409,
          'session-excluded',
          '该会话已被排除（excludeSessionIds），请先取消排除或绑定后再执行压缩。'
        )
      }
      const inFlight = getInFlightSet(options)
      if (inFlight.has(sid)) {
        return errResult(409, 'compaction-in-flight', '该会话正在执行压缩，请稍后刷新查看。')
      }
      inFlight.add(sid)

      const keepRecentTurns = parseOptInt(body?.keepRecentTurns)
      const seqStart = parseOptInt(body?.seqStart)
      const seqEnd = parseOptInt(body?.seqEnd)
      const selectedRanges = parseSelectedRanges(body?.selectedRanges)
      const useLlm = typeof body?.useLlm === 'boolean' ? body.useLlm : undefined
      const force = body?.force !== false

      let res
      try {
        const acquired = await acquireWritableSession(ctx, rawSid, options)
        if (!acquired.session) {
          return errResult(409, 'session-not-writable', acquired.error)
        }

        res = await runCompactionForSession(ctx, acquired.session, {
          ...options,
          inFlightSessions: inFlight,
          lockHeldByCaller: true,
          llm: options?.llm ?? options?.llmRef?.current ?? safeGet(ctx, 'llm'),
          manualTrigger: true,
          ignoreThreshold: force,
          maxRunsLimit: 20,
          keepRecentTurns,
          useLlm,
          selectedRanges,
          seqStart,
          seqEnd,
        })
      } finally {
        inFlight.delete(sid)
      }

      const inspection = await buildInspectionPayload(ctx, rawSid, options, {
        keepRecentTurns,
        seqStart,
        seqEnd,
      })
      const status = await collectStatus(ctx, options)
      return {
        result: {
          executed: Boolean(res.executed),
          reason: String(res.reason || ''),
          matchReason: res.matchReason || '',
          count: Array.isArray(res.tombstones) ? res.tombstones.length : 0,
          tombstones: (res.tombstones || []).map((t) => ({
            startSeq: t?.surfaceOp?.startSeq ?? null,
            endSeq: t?.surfaceOp?.endSeq ?? null,
            summarizer: t?.source?.summarizer || '',
            origin: t?.source?.origin || '',
            model: t?.source?.model || '',
            ...(t?.absorbed ? { absorbedInto: t.absorbed.direction, absorbedSeq: t.absorbed.neighborSeq } : {}),
            chars: t?.absorbed ? 0 : String(t?.content?.[0]?.text || '').length,
            text: t?.absorbed ? '' : String(t?.content?.[0]?.text || ''),
          })),
        },
        inspection,
        status,
      }
    },
  },
  {
    method: 'POST',
    pattern: /^\/session\/prune$/,
    async run({ ctx, body, options }) {
      const rawSid = String(body?.sessionId ?? '').trim()
      const sid = normalizeSid(rawSid)
      if (!sid) {
        return errResult(400, 'missing-session-id', '缺少有效的 sessionId')
      }
      const mode = body?.mode === undefined ? 'drop' : String(body.mode).trim()
      if (mode !== 'drop' && mode !== 'compact') {
        return errResult(400, 'invalid-prune-mode', '不支持的清理模式（仅支持 drop 或 compact）')
      }
      const seqs = parsePruneSeqs(body?.seqs)
      if (seqs.length === 0) {
        return errResult(400, 'missing-seqs', '请至少选择 1 个有效上下文节点 seq')
      }
      const dryRun = body?.dryRun === true
      const useLlm = typeof body?.useLlm === 'boolean' ? body.useLlm : undefined
      if (!dryRun && body?.confirm !== true) {
        return errResult(409, 'confirm-required', '执行尾巴清理写入前需要 confirm: true 二次确认')
      }

      const inFlight = getInFlightSet(options)
      if (inFlight.has(sid)) {
        return errResult(409, 'compaction-in-flight', '该会话正在执行压缩或清理，请稍后再试。')
      }

      if (dryRun) {
        if (mode === 'compact' && useLlm !== false) {
          const rate = checkPreviewRateLimit(sid, options)
          if (!rate.allowed) {
            return errResult(429, 'rate-limited', '预览请求过于频繁，请稍后再试')
          }
        }
        inFlight.add(sid)
        let res
        try {
          const { live, events } = await loadReadOnlySessionSnapshot(ctx, rawSid, options)
          if (events.length === 0) {
            return errResult(404, 'session-events-not-found', '未读取到该会话的对话记录')
          }
          const readOnlySession = live || { id: rawSid, header: { id: rawSid } }
          res = await runTailPruneForSession(ctx, readOnlySession, {
            ...options,
            inFlightSessions: inFlight,
            llm: options?.llm ?? options?.llmRef?.current ?? safeGet(ctx, 'llm'),
            getEvents: async () => events,
            seqs,
            mode,
            dryRun: true,
            forceRun: true,
            forceTargetMatch: true,
            useLlm,
          })
        } finally {
          inFlight.delete(sid)
        }
        if (!res.plan?.ok) {
          return errResult(409, res.reason || 'prune-rejected', res.error || '选区校验未通过')
        }
        const previews = Array.isArray(res.previews) ? res.previews : []
        const totalAfterChars = previews.reduce((sum, p) => sum + Number(p.afterChars || 0), 0)
        const savedTextChars = previews.reduce((sum, p) => sum + Number(p.savedTextChars || 0), 0)
        return {
          sessionId: rawSid,
          shortId: sid,
          mode,
          dryRun: true,
          previews,
          segmentCount: previews.length,
          totalNodes: Number(res.plan.totalNodes || 0),
          totalRawChars: Number(res.plan.totalRawChars || 0),
          totalReasoningChars: Number(res.plan.totalReasoningChars || 0),
          totalAfterChars,
          savedTextChars,
          savedReasoningChars: Number(res.plan.totalReasoningChars || 0),
          autoExpandedSeqs: res.plan.autoExpandedSeqs || [],
          skippedLockedSeqs: res.plan.skippedLockedSeqs || [],
          staleSeqs: res.plan.staleSeqs || [],
        }
      }

      const configPath = resolveConfigPath(ctx, options)
      const config = loadConfig(configPath)
      if (!config.enabled) {
        return errResult(
          409,
          'disabled',
          '全局记忆压缩总开关已停用（enabled=false）。如需仅手动操作，请开启总开关并关闭后台自动压缩。'
        )
      }
      if (config.excludeSessionIds.includes(sid)) {
        return errResult(
          409,
          'session-excluded',
          '该会话已被排除（excludeSessionIds），请先取消排除或绑定后再执行清理。'
        )
      }

      inFlight.add(sid)
      let res
      try {
        const acquired = await acquireWritableSession(ctx, rawSid, options)
        if (!acquired.session) {
          return errResult(409, 'session-not-writable', acquired.error)
        }
        res = await runTailPruneForSession(ctx, acquired.session, {
          ...options,
          inFlightSessions: inFlight,
          lockHeldByCaller: true,
          llm: options?.llm ?? options?.llmRef?.current ?? safeGet(ctx, 'llm'),
          manualTrigger: true,
          seqs,
          mode,
          dryRun: false,
          useLlm,
        })
      } finally {
        inFlight.delete(sid)
      }

      if (
        !res.executed &&
        [
          'missing_seqs',
          'open_turn_protected',
          'open_turn_active',
          'all_selected_protected',
          'selection_stale_or_empty',
          'host_compaction_active',
          'unbalanced_tool_pair',
          'not_target_session',
        ].includes(res.reason)
      ) {
        return errResult(409, res.reason, res.error || '当前会话状态不允许执行该选区清理')
      }

      const tailTurns = parseOptInt(body?.turns)
      const tail = await buildTailPayload(ctx, rawSid, options, { turns: tailTurns })
      const inspection = await buildInspectionPayload(ctx, rawSid, options, {})
      const status = await collectStatus(ctx, options)

      return {
        result: {
          executed: Boolean(res.executed),
          mode,
          reason: String(res.reason || ''),
          count: Array.isArray(res.tombstones) ? res.tombstones.length : 0,
          prunedNodes: Number(res.prunedNodes || 0),
          releasedTextChars: Number(res.releasedTextChars || 0),
          releasedReasoningChars: Number(res.releasedReasoningChars || 0),
          autoExpandedSeqs: res.plan?.autoExpandedSeqs || [],
          skippedLockedSeqs: res.plan?.skippedLockedSeqs || [],
          tombstones: (res.tombstones || []).map((t) => ({
            startSeq: t?.surfaceOp?.startSeq ?? null,
            endSeq: t?.surfaceOp?.endSeq ?? null,
            pruneMode: t?.source?.pruneMode || mode,
            summarizer: t?.source?.summarizer || (mode === 'drop' ? 'drop' : ''),
            origin: t?.source?.origin || (mode === 'drop' ? 'drop' : ''),
            model: t?.source?.model || '',
            ...(t?.absorbed ? { absorbedInto: t.absorbed.direction, absorbedSeq: t.absorbed.neighborSeq } : {}),
            chars: t?.absorbed ? 0 : String(t?.content?.[0]?.text || '').length,
            text: t?.absorbed ? '' : String(t?.content?.[0]?.text || ''),
          })),
        },
        tail,
        inspection,
        status,
      }
    },
  },
  {
    method: 'POST',
    pattern: /^\/workdir$/,
    async run({ ctx, body, options }) {
      const rawDir = String(body?.workdir ?? '').trim()
      if (!rawDir) {
        return errResult(400, 'missing-workdir', '请填写工作区目录路径')
      }
      const normDir = normalizeDirPath(rawDir)
      if (!normDir) {
        return errResult(400, 'invalid-workdir', '工作区目录路径无效')
      }
      const op = String(body?.op ?? '').trim()
      if (op !== 'add' && op !== 'remove') {
        return errResult(400, 'bad-op', `不支持的目录操作: ${op || '空'}`)
      }
      const configPath = resolveConfigPath(ctx, options)
      const normCmp = normalizeDirForCompare(normDir)
      try {
        saveConfig((current) => {
          if (op === 'add') {
            const exists = current.workdirs.some((d) => normalizeDirForCompare(d) === normCmp)
            return exists ? {} : { workdirs: [...current.workdirs, normDir] }
          }
          return {
            workdirs: current.workdirs.filter((d) => normalizeDirForCompare(d) !== normCmp),
          }
        }, configPath)
      } catch (err) {
        return handleConfigMutationError(err)
      }
      return collectStatus(ctx, options)
    },
  },
  {
    method: 'GET',
    pattern: /^\/logs$/,
    async run({ ctx, options }) {
      const dshHome = resolveDshHome(ctx, options?.dshHome)
      const logPath = path.join(resolveStateDir(ctx, options), 'debug.log')
      return readLogTail(logPath, 64 * 1024, 80, dshHome)
    },
  },
  {
    method: 'POST',
    pattern: /^\/logs\/clear$/,
    async run({ ctx, body, options }) {
      if (body?.confirm !== true) {
        return errResult(409, 'confirm-required', '清空调试日志需要 confirm: true 确认')
      }
      const dshHome = resolveDshHome(ctx, options?.dshHome)
      const logPath = path.join(resolveStateDir(ctx, options), 'debug.log')
      if (fs.existsSync(logPath)) {
        fs.writeFileSync(logPath, '', 'utf8')
      }
      return { cleared: true, logPath: maskDisplayPath(logPath, dshHome) }
    },
  },
  {
    method: 'GET',
    pattern: /^\/session\/archives$/,
    async run({ ctx, url, options }) {
      const rawSid = String(url.searchParams.get('sessionId') ?? '').trim()
      const sid = normalizeSid(rawSid)
      if (!sid) {
        return errResult(400, 'missing-session-id', '缺少有效的 sessionId')
      }
      const query = String(url.searchParams.get('query') ?? '').trim()
      const dshHome = resolveDshHome(ctx, options?.dshHome)
      const config = loadConfig(resolveConfigPath(ctx, options))
      const defaultRoot = resolveDefaultColdArchiveRoot(ctx, { ...options, dshHome })
      const rootDir = resolveColdArchiveRoot(defaultRoot, config)
      const listed = listColdArchives(rootDir, rawSid, { query, limit: 80 })
      const { events } = await loadReadOnlySessionSnapshot(ctx, rawSid, options)
      const plan =
        events.length > 0
          ? planColdArchive(events, config, { manualTrigger: true })
          : {
              shouldArchive: false,
              reason: 'no_events',
              warmSummaryCount: 0,
              warmSummaryChars: 0,
              coldArchiveCount: 0,
              triggerChars: config.coldArchiveTriggerChars,
              keepRecent: config.coldArchiveKeepRecent,
              batches: [],
            }
      return {
        sessionId: rawSid,
        archiveDir: maskDisplayPath(listed.sessionDir || rootDir, dshHome),
        totalCount: listed.totalCount,
        matchedCount: listed.matchedCount ?? listed.entries.length,
        totalRawChars: listed.totalRawChars,
        entries: listed.entries,
        plan: {
          shouldArchive: Boolean(plan.shouldArchive),
          reason: plan.reason,
          warmSummaryCount: plan.warmSummaryCount,
          warmSummaryChars: plan.warmSummaryChars,
          coldArchiveCount: plan.coldArchiveCount,
          triggerChars: plan.triggerChars,
          keepRecent: plan.keepRecent,
          batchCount: plan.batches.length,
          totalCandidateChars: plan.batches.reduce((s, b) => s + Number(b.rawChars || 0), 0),
          batches: plan.batches.map((b) => ({
            startSeq: b.startSeq,
            endSeq: b.endSeq,
            displayStartSeq: b.displayStartSeq,
            displayEndSeq: b.displayEndSeq,
            itemCount: b.itemCount,
            rawChars: b.rawChars,
          })),
        },
      }
    },
  },
  {
    method: 'GET',
    pattern: /^\/session\/archive\/read$/,
    async run({ ctx, url, options }) {
      const rawSid = String(url.searchParams.get('sessionId') ?? '').trim()
      const sid = normalizeSid(rawSid)
      if (!sid) {
        return errResult(400, 'missing-session-id', '缺少有效的 sessionId')
      }
      const archiveId = String(url.searchParams.get('archiveId') ?? '').trim()
      const query = String(url.searchParams.get('query') ?? '').trim()
      const maxChars = parseOptInt(url.searchParams.get('maxChars'))
      const dshHome = resolveDshHome(ctx, options?.dshHome)
      const config = loadConfig(resolveConfigPath(ctx, options))
      const defaultRoot = resolveDefaultColdArchiveRoot(ctx, { ...options, dshHome })
      const rootDir = resolveColdArchiveRoot(defaultRoot, config)
      const res = readColdArchive(rootDir, rawSid, {
        archiveId,
        query,
        ...(maxChars !== undefined ? { maxChars } : {}),
      })
      if (!res.ok) {
        return errResult(400, 'archive-read-failed', res.error || '读取冷归档失败')
      }
      return res
    },
  },
  {
    method: 'POST',
    pattern: /^\/session\/archive$/,
    async run({ ctx, body, options }) {
      const rawSid = String(body?.sessionId ?? '').trim()
      const sid = normalizeSid(rawSid)
      if (!sid) {
        return errResult(400, 'missing-session-id', '缺少有效的 sessionId')
      }
      const dryRun = body?.dryRun === true
      const useLlm = typeof body?.useLlm === 'boolean' ? body.useLlm : undefined
      const maxBatches = parseOptInt(body?.maxBatches)
      const keepRecent = parseOptInt(body?.keepRecent)
      if (!dryRun && body?.confirm !== true) {
        return errResult(409, 'confirm-required', '执行冷归档减重前需要 confirm: true 二次确认')
      }

      const inFlight = getInFlightSet(options)
      if (inFlight.has(sid)) {
        return errResult(409, 'compaction-in-flight', '该会话正在执行压缩或归档，请稍后再试。')
      }

      const dshHome = resolveDshHome(ctx, options?.dshHome)
      if (dryRun) {
        if (useLlm !== false) {
          const rate = checkPreviewRateLimit(sid, options)
          if (!rate.allowed) {
            return errResult(429, 'rate-limited', '预览请求过于频繁，请稍后再试')
          }
        }
        inFlight.add(sid)
        let res
        try {
          const { live, events } = await loadReadOnlySessionSnapshot(ctx, rawSid, options)
          if (events.length === 0) {
            return errResult(404, 'session-events-not-found', '未读取到该会话的对话记录')
          }
          const readOnlySession = live || { id: rawSid, header: { id: rawSid } }
          res = await runColdArchiveForSession(ctx, readOnlySession, {
            ...options,
            inFlightSessions: inFlight,
            lockHeldByCaller: true,
            llm: options?.llm ?? options?.llmRef?.current ?? safeGet(ctx, 'llm'),
            getEvents: async () => events,
            manualTrigger: true,
            dryRun: true,
            ...(maxBatches !== undefined ? { maxBatches } : {}),
            ...(keepRecent !== undefined ? { keepRecent } : {}),
            useLlm,
          })
        } finally {
          inFlight.delete(sid)
        }
        return {
          dryRun: true,
          reason: res.reason,
          archiveDir: maskDisplayPath(res.archiveRoot || '', dshHome),
          previews: res.previews || [],
          plan: res.plan
            ? {
                shouldArchive: Boolean(res.plan.shouldArchive),
                reason: res.plan.reason,
                warmSummaryCount: res.plan.warmSummaryCount,
                warmSummaryChars: res.plan.warmSummaryChars,
                batchCount: res.plan.batches.length,
              }
            : null,
        }
      }

      inFlight.add(sid)
      let res
      try {
        const acquired = await acquireWritableSession(ctx, rawSid, options)
        if (!acquired.session) {
          return errResult(409, 'session-not-writable', acquired.error)
        }
        res = await runColdArchiveForSession(ctx, acquired.session, {
          ...options,
          inFlightSessions: inFlight,
          lockHeldByCaller: true,
          llm: options?.llm ?? options?.llmRef?.current ?? safeGet(ctx, 'llm'),
          manualTrigger: true,
          dryRun: false,
          ...(maxBatches !== undefined ? { maxBatches } : {}),
          ...(keepRecent !== undefined ? { keepRecent } : {}),
          useLlm,
        })
      } finally {
        inFlight.delete(sid)
      }

      if (
        !res.executed &&
        ['open_turn_active', 'host_compaction_active', 'insufficient_warm_summaries', 'no_contiguous_batches'].includes(
          res.reason
        )
      ) {
        return errResult(409, res.reason, res.error || '当前会话暂无可外存的连续旧摘要批次')
      }

      const inspection = await buildInspectionPayload(ctx, rawSid, options, {})
      const status = await collectStatus(ctx, options)
      return {
        result: {
          executed: Boolean(res.executed),
          reason: String(res.reason || ''),
          count: Array.isArray(res.archives) ? res.archives.length : 0,
          releasedChars: Number(res.releasedChars || 0),
          archiveDir: maskDisplayPath(res.archiveRoot || '', dshHome),
          archives: (res.archives || []).map((a) => ({
            archiveId: a.archiveId,
            fileName: a.fileName,
            displayStartSeq: a.displayStartSeq,
            displayEndSeq: a.displayEndSeq,
            itemCount: a.itemCount,
            rawChars: a.rawChars,
            impression: a.impression,
          })),
        },
        inspection,
        status,
      }
    },
  },
  {
    method: 'GET',
    pattern: /^\/session\/curation$/,
    async run({ ctx, url, options }) {
      const rawSid = String(url.searchParams.get('sessionId') ?? '').trim()
      const sid = normalizeSid(rawSid)
      if (!sid) {
        return errResult(400, 'missing-session-id', '缺少有效的 sessionId')
      }
      const dshHome = resolveDshHome(ctx, options?.dshHome)
      const config = loadConfig(resolveConfigPath(ctx, options))
      const curationDir = resolveCurationDir(ctx, { ...options, dshHome })
      const { live, events } = await loadReadOnlySessionSnapshot(ctx, rawSid, options)
      const state = loadCurationState(curationDir, rawSid)
      const match = matchTargetSession(
        { sessionId: rawSid, cwd: live?.header?.cwd ?? live?.cwd ?? '' },
        config,
        { ctx, dshHome }
      )
      const probe = await probeCurationExecutionMode({
        ctx,
        sessionId: rawSid,
        events,
        config,
        state,
        toolName: 'workfish_compact_config',
        matchReason: match.reason,
      })
      const catalog = buildCurationCatalog(events, state, config)
      return {
        sessionId: rawSid,
        policy: config.curatePolicy,
        configuredMode: config.curateMode,
        scheduleEnabled: config.curateScheduleEnabled,
        probe: {
          mode: probe.mode,
          reason: probe.reason,
          hint: probe.hint,
          checkedAt: probe.checkedAt,
        },
        ...catalog,
      }
    },
  },
  {
    method: 'POST',
    pattern: /^\/session\/curation\/run$/,
    async run({ ctx, body, options }) {
      const rawSid = String(body?.sessionId ?? '').trim()
      const sid = normalizeSid(rawSid)
      if (!sid) {
        return errResult(400, 'missing-session-id', '缺少有效的 sessionId')
      }
      const mode = CURATE_MODES.includes(body?.mode) ? body.mode : undefined
      const live = await findLiveSession(ctx, rawSid)
      const targetSession = live || { id: rawSid, header: { id: rawSid } }
      return runCurationCycleForSession(ctx, targetSession, {
        ...options,
        sessionId: rawSid,
        mode,
        forceRun: true,
        llm: options?.llm ?? options?.llmRef?.current ?? safeGet(ctx, 'llm'),
      })
    },
  },
  {
    method: 'POST',
    pattern: /^\/session\/curation\/approve$/,
    async run({ ctx, body, options }) {
      const rawSid = String(body?.sessionId ?? '').trim()
      const sid = normalizeSid(rawSid)
      const id = String(body?.id ?? '').trim()
      const decision = body?.decision === 'reject' ? 'reject' : 'approve'
      if (!sid || !id) {
        return errResult(400, 'invalid-params', '缺少 sessionId 或 id')
      }
      const dshHome = resolveDshHome(ctx, options?.dshHome)
      const curationDir = resolveCurationDir(ctx, { ...options, dshHome })
      const res = decideDraftCuration(curationDir, rawSid, { id, decision })
      if (!res.ok) return errResult(404, 'draft-not-found', res.error || '未找到对应草稿')
      let committed = null
      if (decision === 'approve') {
        const live = await findLiveSession(ctx, rawSid)
        if (live) {
          committed = await commitPendingCurationsOnTurnEnd(ctx, live, {
            ...options,
            llm: options?.llm ?? options?.llmRef?.current ?? safeGet(ctx, 'llm'),
          })
        }
      }
      return { ...res, committed }
    },
  },
  {
    method: 'POST',
    pattern: /^\/session\/curation\/undo$/,
    async run({ ctx, body, options }) {
      const rawSid = String(body?.sessionId ?? '').trim()
      const sid = normalizeSid(rawSid)
      if (!sid) {
        return errResult(400, 'missing-session-id', '缺少有效的 sessionId')
      }
      const dshHome = resolveDshHome(ctx, options?.dshHome)
      const config = loadConfig(resolveConfigPath(ctx, options))
      const curationDir = resolveCurationDir(ctx, { ...options, dshHome })
      const { live, events } = await loadReadOnlySessionSnapshot(ctx, rawSid, options)
      const res = undoCurationAction(curationDir, rawSid, events, config, {
        auditId: body?.auditId,
        pinId: body?.pinId,
        hintId: body?.hintId,
      })
      if (!res.ok) return errResult(400, 'undo-failed', res.error || '撤销失败')
      let committed = null
      if (body?.auditId && live) {
        committed = await commitPendingCurationsOnTurnEnd(ctx, live, {
          ...options,
          llm: options?.llm ?? options?.llmRef?.current ?? safeGet(ctx, 'llm'),
        })
      }
      return { ...res, committed }
    },
  },
  {
    method: 'GET',
    pattern: /^\/self-check$/,
    async run({ ctx, options }) {
      return runSelfCheck(ctx, options)
    },
  },
  {
    method: 'GET',
    pattern: /^\/update\/status$/,
    async run({ ctx, options }) {
      const dshHome = resolveDshHome(ctx, options?.dshHome)
      const updater = getSelfUpdater(ctx, options)
      return formatUpdatePayload(updater, dshHome)
    },
  },
  {
    method: 'POST',
    pattern: /^\/update\/check$/,
    async run({ ctx, body, options }) {
      const dshHome = resolveDshHome(ctx, options?.dshHome)
      const updater = getSelfUpdater(ctx, options)
      const silent = body?.silent === true
      const force = body?.force === true || !silent
      const checkResult = await updater.check({ silent, force })
      const payload = await formatUpdatePayload(updater, dshHome)
      return { ...payload, checkResult }
    },
  },
  {
    method: 'POST',
    pattern: /^\/update\/download$/,
    async run({ ctx, body, options }) {
      const dshHome = resolveDshHome(ctx, options?.dshHome)
      const updater = getSelfUpdater(ctx, options)
      const res = await updater.startDownload(body?.version)
      if (!res.ok) {
        return {
          __error: {
            status: 400,
            code: 'update-download-rejected',
            error: res.error || '无法开始下载',
          },
        }
      }
      const payload = await formatUpdatePayload(updater, dshHome)
      return { ...payload, started: res }
    },
  },
  {
    method: 'POST',
    pattern: /^\/update\/install$/,
    async run({ ctx, body, options }) {
      if (body?.confirm !== true) {
        return {
          __error: {
            status: 400,
            code: 'confirm-required',
            error: '安装升级需要显式 confirm: true 二次确认',
          },
        }
      }
      const dshHome = resolveDshHome(ctx, options?.dshHome)
      const updater = getSelfUpdater(ctx, options)
      const res = await updater.install(body?.version)
      if (!res.ok) {
        return {
          __error: {
            status: 400,
            code: 'update-install-rejected',
            error: res.error || '无法执行升级安装',
          },
        }
      }
      const payload = await formatUpdatePayload(updater, dshHome)
      return {
        ...payload,
        install: {
          ...res,
          ...(res.scriptPath ? { scriptPath: maskDisplayPath(res.scriptPath, dshHome) } : {}),
        },
      }
    },
  },
]

function getSelfUpdater(ctx, options = {}) {
  if (options.selfUpdater) return options.selfUpdater
  if (!options.__selfUpdater) {
    const dshHome = resolveDshHome(ctx, options?.dshHome)
    const stateDir = resolveStateDir(ctx, { ...options, dshHome })
    options.__selfUpdater = createSelfUpdater({
      packageName: PLUGIN_PACKAGE_NAME,
      stateDir,
      moduleUrl: import.meta.url,
      ...(options.updaterOptions ?? {}),
    })
  }
  return options.__selfUpdater
}

async function formatUpdatePayload(updater, dshHome) {
  const st = updater.status()
  const rawLog = typeof updater.tailLog === 'function' ? await updater.tailLog(10) : ''
  return {
    ...st,
    file: st.file ? maskDisplayPath(st.file, dshHome) : '',
    profileDir: st.profileDir ? maskDisplayPath(st.profileDir, dshHome) : '',
    logFile: st.logFile ? maskDisplayPath(st.logFile, dshHome) : '',
    lastLog: rawLog ? redactSensitiveText(maskDisplayPath(rawLog, dshHome)) : '',
  }
}

function routePathOf(reqUrl) {
  const clean = String(reqUrl ?? '/').split('?')[0]
  if (clean.startsWith(API_PREFIX)) {
    const rest = clean.slice(API_PREFIX.length)
    return rest === '' ? '/' : rest
  }
  return clean === '' ? '/' : clean
}

async function dispatch(req, res, ctx, options = {}) {
  const method = String(req?.method ?? 'GET').toUpperCase()
  const url = new URL(String(req?.url ?? '/'), 'http://localhost')
  const pathName = routePathOf(url.pathname)
  const route = ROUTES.find((r) => r.method === method && r.pattern.test(pathName))
  if (!route) {
    return send(res, 404, { ok: false, code: 'not-found', error: '没有这个接口' })
  }

  const csrfCheck = validateCsrfHeaders(req)
  if (!csrfCheck.ok) {
    return send(res, 403, csrfCheck)
  }

  let body = {}
  if (method === 'POST') {
    if (!hasJsonContentType(req)) {
      return send(res, 415, {
        ok: false,
        code: 'unsupported-media-type',
        error: 'Content-Type 必须为 application/json',
      })
    }
    try {
      body = await readJson(req)
    } catch (err) {
      const code = Number(err?.statusCode) || 400
      return send(res, code, {
        ok: false,
        code: code === 413 ? 'payload-too-large' : 'invalid-json',
        error: err?.message || '请求体无效',
      })
    }
  }

  const data = await route.run({ ctx, req, res, url, body, options })
  if (data && data.__error) {
    const { status, code, error, ...extra } = data.__error
    return send(res, status || 400, {
      ok: false,
      code: code || 'bad-request',
      error: error || '请求未成立',
      ...extra,
    })
  }
  return send(res, 200, { ok: true, data: data ?? null })
}

function verifyHostAccess(ctx, req, peer) {
  if (peer && typeof peer === 'object') {
    if (peer.signal?.aborted) {
      return {
        status: 401,
        code: 'unauthenticated',
        error: 'unauthorized',
      }
    }
    return null
  }
  let conn = null
  try {
    conn = safeGet(ctx, 'connection')
  } catch {
    conn = null
  }
  if (!conn) {
    return {
      status: 503,
      code: 'connection-unavailable',
      error: 'connection service unavailable',
    }
  }
  if (typeof conn.admit === 'function') {
    let decision
    try {
      const host = getHeader(req, 'host').trim() || '127.0.0.1'
      const fullUrl = new URL(String(req?.url || '/'), `http://${host}`).href
      decision = conn.admit({
        headers: req?.headers || {},
        method: String(req?.method || 'GET').toUpperCase(),
        url: fullUrl,
        transport: 'http',
        socket: req?.socket,
      })
    } catch {
      return {
        status: 503,
        code: 'trust-check-failed',
        error: 'trust check failed',
      }
    }
    if (decision && typeof decision === 'object' && 'rejection' in decision && decision.rejection) {
      const code =
        typeof decision.rejection === 'number' && decision.rejection >= 400
          ? decision.rejection
          : Number(decision.rejection?.status) >= 400
            ? Number(decision.rejection.status)
            : 403
      return {
        status: code,
        code: code === 401 ? 'unauthenticated' : 'rejected',
        error: code === 401 ? 'unauthorized' : 'forbidden',
      }
    }
    if (!decision?.peer || decision.peer.signal?.aborted) {
      return {
        status: 401,
        code: 'unauthenticated',
        error: 'unauthorized',
      }
    }
    return null
  }
  if (typeof conn.requestRejection !== 'function') {
    return {
      status: 503,
      code: 'trust-check-unavailable',
      error: 'host requestRejection unavailable',
    }
  }
  let rejection
  try {
    rejection = conn.requestRejection(req)
  } catch {
    return {
      status: 503,
      code: 'trust-check-failed',
      error: 'trust check failed',
    }
  }
  if (rejection) {
    const code =
      typeof rejection === 'number'
        ? rejection
        : Number(rejection?.status) >= 400
          ? Number(rejection.status)
          : 403
    return {
      status: code,
      code: code === 401 ? 'unauthenticated' : 'rejected',
      error: code === 401 ? 'unauthorized' : 'forbidden',
    }
  }
  return null
}

function makeGuarded(ctx) {
  return function guarded(handler) {
    return async function guardedHandler(req, res, peer) {
      const authErr = verifyHostAccess(ctx, req, peer)
      if (authErr) {
        return send(res, authErr.status, {
          ok: false,
          code: authErr.code,
          error: authErr.error,
        })
      }
      try {
        await handler(req, res)
      } catch {
        if (!res.writableEnded) {
          send(res, 500, { ok: false, code: 'internal', error: '处理请求时出现异常' })
        }
      }
    }
  }
}

export function createHandler(ctx, options = {}) {
  const effectiveOptions = {
    ...options,
    inFlightSessions: getInFlightSet(options),
    previewBuckets: options?.previewBuckets instanceof Map ? options.previewBuckets : new Map(),
  }
  return makeGuarded(ctx)((req, res) => dispatch(req, res, ctx, effectiveOptions))
}

export function registerWebApi(ctx, options = {}) {
  const webServer = safeGet(ctx, 'webServer')
  const disposers = []
  const cleanup = () => {
    while (disposers.length > 0) {
      try {
        disposers.pop()()
      } catch {
        // 忽略清理异常
      }
    }
  }
  if (!webServer || typeof webServer.register !== 'function') return cleanup

  const handler = createHandler(ctx, options)
  try {
    const dispose = webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      auth: 'required',
      handler,
    })
    if (typeof dispose === 'function') disposers.push(dispose)
    else if (dispose && typeof dispose.dispose === 'function') disposers.push(() => dispose.dispose())
  } catch {
    // 网页接口注册失败不影响核心事件压缩与原生面板
  }

  try {
    if (typeof ctx.on === 'function') ctx.on('dispose', cleanup)
  } catch {
    // 忽略
  }
  try {
    if (typeof ctx.effect === 'function') ctx.effect(() => cleanup)
  } catch {
    // 忽略
  }
  return cleanup
}

export const routes = ROUTES
