import {
  discoverCompanionSessions,
  matchTargetSession,
  normalizeConfig,
  normalizeSid,
  resolveDshHome,
} from './config.mjs'

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const BODY_LEN = 10
const PREFIX = 'cs_'
const SALT = 'dsh-cross-session-approval:session-alias:v1:'

/**
 * 与宿主一致的 cs_ 短别名（FNV-1a 64-bit + base62）。
 */
export function makeSessionAlias(sessionId) {
  const input = SALT + String(sessionId ?? '')
  const FNV_OFFSET = 0xcbf29ce484222325n
  const FNV_PRIME = 0x100000001b3n
  const MASK64 = (1n << 64n) - 1n
  let hash = FNV_OFFSET
  for (let i = 0; i < input.length; i += 1) {
    hash = ((hash ^ BigInt(input.charCodeAt(i))) * FNV_PRIME) & MASK64
  }
  let body = ''
  let h = hash
  for (let i = 0; i < BODY_LEN; i += 1) {
    body += ALPHABET[Number(h % 62n)]
    h = ((h ^ (h >> 13n)) * FNV_PRIME) & MASK64
    h = h === 0n ? hash : h
  }
  return PREFIX + body
}

function str(value) {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return ''
}

function firstStr(...values) {
  for (const v of values) {
    const s = str(v).trim()
    if (s !== '') return s
  }
  return ''
}

function toMs(value) {
  if (value === null || value === undefined || value === '') return 0
  const n = typeof value === 'number' ? value : Date.parse(String(value))
  return Number.isFinite(n) && n > 0 ? n : 0
}

function getService(ctx, serviceName) {
  try {
    return ctx?.get?.(serviceName) ?? ctx?.[serviceName] ?? null
  } catch {
    return null
  }
}

function itemsOf(out) {
  if (Array.isArray(out)) return out
  if (!out || typeof out !== 'object') return []
  for (const key of ['items', 'sessions', 'list', 'rows', 'records', 'results']) {
    const v = out[key]
    if (Array.isArray(v)) return v
    if (v && typeof v === 'object' && Array.isArray(v.items)) return v.items
  }
  const inner = out.value
  if (inner && typeof inner === 'object') return itemsOf(inner)
  return []
}

async function tryList(service, methods) {
  if (!service || typeof service !== 'object') return []
  for (const method of methods) {
    if (typeof service[method] !== 'function') continue
    try {
      const out = await service[method]({})
      const items = itemsOf(out)
      if (items.length > 0) return items
    } catch {
      // 该服务此方法不可用时尝试下一条
    }
  }
  return []
}

function providerOf(raw) {
  return firstStr(
    raw?.provider,
    raw?.providerId,
    raw?.session?.provider,
    raw?.agent?.provider,
    raw?.model?.provider
  )
}

function modelOf(raw) {
  const model = raw?.model
  if (model && typeof model === 'object') {
    return firstStr(model.id, model.name, model.model, model.modelId)
  }
  return firstStr(model, raw?.modelId, raw?.session?.model, raw?.agent?.model)
}

function extractRouteFromEvents(events) {
  if (!Array.isArray(events)) return { provider: '', model: '' }
  let provider = ''
  let model = ''
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i]
    if (e?.type === 'request/header') {
      const cfg = e?.data?.header?.config ?? e?.data?.config
      if (cfg?.model) {
        model = str(cfg.model)
        if (cfg.provider) provider = str(cfg.provider)
        break
      }
    }
    if (e?.type === 'model/selection' && e?.data?.model) {
      model = str(e.data.model)
      if (e.data.provider) provider = str(e.data.provider)
      break
    }
  }
  return { provider, model }
}

function normalizeRow(raw, workspace, archivedIds) {
  if (!raw || typeof raw !== 'object') return null
  const header = raw.header && typeof raw.header === 'object' ? raw.header : null
  if (header && header.parentSession !== undefined) return null
  if (raw.parentSession !== undefined) return null
  const sessionId = firstStr(
    raw.sessionId,
    header?.id,
    raw.id,
    raw.session?.id,
    raw.session?.sessionId
  )
  if (sessionId === '') return null
  const cwd = firstStr(
    raw.cwd,
    header?.cwd,
    raw.workspacePath,
    raw.dir,
    raw.session?.cwd,
    raw.workspace?.path,
    workspace?.path,
    workspace?.cwd
  )
  return {
    sessionId,
    title: firstStr(
      raw.title,
      header?.title,
      raw.name,
      raw.sessionTitle,
      raw.label,
      raw.session?.title
    ),
    cwd,
    provider: providerOf(raw),
    model: modelOf(raw),
    workspaceId: firstStr(raw.workspaceId, header?.workspaceId, workspace?.id, workspace?.wsId),
    state: firstStr(raw.state, raw.status, raw.live === true ? 'running' : ''),
    archived: raw.archived === true || archivedIds.has(sessionId),
    updatedAtMs: toMs(
      raw.updatedAt ??
        raw.updated_at ??
        raw.lastActiveAt ??
        header?.updatedAt ??
        header?.createdAt ??
        raw.modifiedAt ??
        raw.mtime
    ),
  }
}

function mergeRow(prev, next) {
  if (!prev) return next
  return {
    ...prev,
    title: prev.title || next.title,
    cwd: prev.cwd || next.cwd,
    provider: prev.provider || next.provider,
    model: prev.model || next.model,
    workspaceId: prev.workspaceId || next.workspaceId,
    state: prev.state || next.state,
    archived: prev.archived || next.archived,
    updatedAtMs: Math.max(prev.updatedAtMs, next.updatedAtMs),
  }
}

function sortRank(row) {
  if (row.isExplicitlyBound) return 4
  if (row.matched) return 3
  if (row.isExplicitlyExcluded) return 1
  return 2
}

/**
 * 枚举宿主未归档顶层会话，并附带与当前配置的匹配结果。
 */
export async function listSessions(ctx, options = {}) {
  const config = normalizeConfig(options.config)
  const dshHome = resolveDshHome(ctx, options.dshHome)
  const discovery =
    options.discovery ??
    discoverCompanionSessions({
      ctx,
      dshHome,
      fishHomeDir: options.fishHomeDir,
      perchHomeDir: options.perchHomeDir,
      homeJsonPath: options.homeJsonPath,
      lockJsonPath: options.lockJsonPath,
    })

  const rows = new Map()
  const reg = getService(ctx, 'workspaceRegistry')
  const archivedIds = new Set()
  try {
    const archived = Array.isArray(reg?.archivedSessionIds) ? reg.archivedSessionIds : []
    for (const id of archived) archivedIds.add(str(id))
  } catch {
    // 忽略归档列表读取失败
  }

  const add = (raw, workspace) => {
    const row = normalizeRow(raw, workspace, archivedIds)
    if (!row) return
    rows.set(row.sessionId, mergeRow(rows.get(row.sessionId), row))
  }

  const controllerService = getService(ctx, 'sessionController')
  const queryService = getService(ctx, 'sessionQuery')
  const sessionsService = getService(ctx, 'sessions')
  for (const service of [controllerService, queryService, sessionsService]) {
    for (const item of await tryList(service, ['listSessions', 'list', 'query', 'all'])) {
      add(item, null)
    }
  }

  let workspaces = []
  try {
    if (reg && typeof reg.list === 'function') workspaces = itemsOf(await reg.list())
  } catch {
    workspaces = []
  }
  for (const ws of workspaces) {
    if (!ws || typeof ws !== 'object') continue
    const ids = Array.isArray(ws.sessionIds) ? ws.sessionIds : []
    for (const sid of ids) {
      const id = str(sid)
      if (id === '') continue
      add({ sessionId: id }, ws)
    }
  }

  if (sessionsService && typeof sessionsService.get === 'function') {
    for (const [id, existing] of rows.entries()) {
      if (existing.archived || (existing.provider && existing.model)) continue
      try {
        const live = sessionsService.get(id)
        const snap = live?.snapshotEvents?.()
        const events = Array.isArray(snap) ? snap : snap?.events ?? []
        const route = extractRouteFromEvents(events)
        if (route.provider || route.model) {
          rows.set(id, {
            ...existing,
            provider: existing.provider || route.provider,
            model: existing.model || route.model,
          })
        }
      } catch {
        // 单条会话快照失败不影响其余列表
      }
    }
  }

  const result = []
  for (const row of rows.values()) {
    if (row.archived) continue
    const sid = normalizeSid(row.sessionId)
    const match = matchTargetSession(
      { sessionId: row.sessionId, cwd: row.cwd },
      config,
      { ctx, dshHome, discovery }
    )
    result.push({
      sessionId: row.sessionId,
      shortId: sid,
      alias: makeSessionAlias(row.sessionId),
      title: row.title,
      cwd: row.cwd,
      provider: row.provider,
      model: row.model,
      workspaceId: row.workspaceId,
      state: row.state,
      updatedAtMs: row.updatedAtMs,
      updatedAt: row.updatedAtMs ? new Date(row.updatedAtMs).toISOString() : '',
      matched: Boolean(match.matched),
      matchReason: match.reason,
      matchSources: match.sources,
      isExplicitlyBound: config.sessionIds.includes(sid),
      isExplicitlyExcluded: config.excludeSessionIds.includes(sid),
    })
  }

  result.sort((a, b) => {
    const rankDiff = sortRank(b) - sortRank(a)
    if (rankDiff !== 0) return rankDiff
    return b.updatedAtMs - a.updatedAtMs
  })

  return result
}
