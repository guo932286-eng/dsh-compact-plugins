import {
  discoverCompanionSessions,
  matchTargetSession,
  normalizeConfig,
  normalizeSid,
  resolveDshHome,
} from '../storage/config.mjs'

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

/**
 * 统一解包宿主标题返回值（兼容字符串与 `{ title, text, name, label }` 快照对象）。
 */
export function extractTitleText(value) {
  if (typeof value === 'string') return value.trim()
  if (value && typeof value === 'object') {
    for (const key of ['title', 'text', 'name', 'label']) {
      if (typeof value[key] === 'string' && value[key].trim() !== '') {
        return value[key].trim()
      }
    }
  }
  return ''
}

/**
 * 从会话事件流中提取最后一条非空 `session/title` 事件的标题。
 */
export function extractTitleFromEvents(events) {
  if (!Array.isArray(events)) return ''
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i]
    if (e?.type !== 'session/title') continue
    const title = extractTitleText(e?.data?.title ?? e?.data)
    if (title !== '') return title
  }
  return ''
}

/**
 * 从内存活跃会话读取最新标题：
 * 1) 宿主 `sessionTitle.get(live)`（实时折叠结果，含启动前历史）；
 * 2) 事件流 `session/title`；
 * 3) 会话 header / 对象字段兜底。
 */
export function resolveLiveSessionTitle(ctx, live, preloadedEvents) {
  if (!live || typeof live !== 'object') return ''
  try {
    const titleService = getService(ctx, 'sessionTitle')
    if (titleService && typeof titleService.get === 'function') {
      const got = titleService.get(live)
      if (!got || typeof got.then !== 'function') {
        const text = extractTitleText(got)
        if (text !== '') return text
      }
    }
  } catch {
    // 宿主无 sessionTitle 服务或签名不同，继续兜底
  }

  let events = Array.isArray(preloadedEvents) ? preloadedEvents : null
  if (!events && typeof live.snapshotEvents === 'function') {
    try {
      const snap = live.snapshotEvents()
      events = Array.isArray(snap) ? snap : snap?.events ?? []
    } catch {
      events = []
    }
  }
  const fromEvents = extractTitleFromEvents(events)
  if (fromEvents !== '') return fromEvents

  return firstStr(
    live.header?.title,
    live.header?.name,
    live.title,
    live.name,
    live.label
  )
}

export async function readTitleSnapshotsMap(ctx, sessionIds) {
  const titles = new Map()
  if (!Array.isArray(sessionIds) || sessionIds.length === 0) return titles

  const queryService = getService(ctx, 'sessionQuery')
  const controllerService = getService(ctx, 'sessionController')
  const reader =
    typeof queryService?.readTitleSnapshots === 'function'
      ? queryService
      : typeof controllerService?.readTitleSnapshots === 'function'
        ? controllerService
        : null

  if (reader) {
    try {
      const results = await reader.readTitleSnapshots(sessionIds)
      if (Array.isArray(results)) {
        for (let i = 0; i < results.length; i += 1) {
          const item = results[i]
          if (!item || item.status === 'rejected') continue
          const payload =
            item.status === 'fulfilled' && item.value && typeof item.value === 'object'
              ? item.value
              : item
          const rawId = firstStr(
            payload?.session?.id,
            payload?.session?.sessionId,
            payload?.sessionId,
            payload?.id,
            sessionIds[i]
          )
          const title = extractTitleText(
            payload?.title ?? payload?.titleSnapshot ?? (typeof payload === 'string' ? payload : null)
          )
          if (rawId !== '' && title !== '') {
            titles.set(rawId, title)
            const sid = normalizeSid(rawId)
            if (sid !== '') titles.set(sid, title)
          }
        }
      } else if (results && typeof results === 'object') {
        const entries = results instanceof Map ? results.entries() : Object.entries(results)
        for (const [rawId, val] of entries) {
          const title = extractTitleText(val?.title ?? val)
          if (rawId && title !== '') {
            titles.set(String(rawId), title)
            const sid = normalizeSid(rawId)
            if (sid !== '') titles.set(sid, title)
          }
        }
      }
    } catch {
      // 标题快照批量读取失败不影响会话列表展示
    }
  }

  return titles
}

function getLiveSessionById(sessionsService, id) {
  if (!sessionsService || typeof sessionsService.get !== 'function') return null
  const sid = normalizeSid(id)
  const candidates = [id]
  if (sid && sid !== id) candidates.push(sid)
  if (sid && `session-${sid}` !== id) candidates.push(`session-${sid}`)
  for (const cid of candidates) {
    try {
      const live = sessionsService.get(cid)
      if (live) return live
    } catch {
      // 忽略单次候选查找异常
    }
  }
  return null
}

function extractResourcePath(entry) {
  if (!entry) return ''
  if (typeof entry === 'string') return entry.trim()
  if (typeof entry !== 'object') return ''
  return firstStr(entry.path, entry.cwd, entry.directory, entry.dir, entry.localPath, entry.uri)
}

function resolveEnvironmentCwd(workspace, raw, reg) {
  try {
    const wsObj =
      (workspace && typeof workspace === 'object' && workspace) ||
      (raw?.workspace && typeof raw.workspace === 'object' && raw.workspace) ||
      null
    const envId = firstStr(
      wsObj?.defaultEnvironmentId,
      raw?.workspace?.defaultEnvironmentId,
      raw?.defaultEnvironmentId
    )
    if (!envId || !reg || !reg.environments) return ''
    const envs = reg.environments
    if (typeof envs.mainDirectory === 'function') {
      const main = extractResourcePath(envs.mainDirectory(envId))
      if (main) return main
    }
    const env =
      typeof envs.get === 'function'
        ? envs.get(envId)
        : Object.prototype.hasOwnProperty.call(envs, envId)
          ? envs[envId]
          : null
    const resources = env?.resources
    if (!resources) return ''
    if (Array.isArray(resources)) {
      const primary = resources.find(
        (r) => r && typeof r === 'object' && (r.primary === true || r.isPrimary === true || r.isMain === true || r.kind === 'main' || r.role === 'main')
      )
      return extractResourcePath(primary) || extractResourcePath(resources[0])
    }
    if (typeof resources === 'object') {
      return (
        extractResourcePath(resources) ||
        firstStr(
          extractResourcePath(resources.mainDirectory),
          extractResourcePath(resources.main),
          extractResourcePath(resources.cwd),
          extractResourcePath(resources.directory),
          extractResourcePath(resources.path)
        )
      )
    }
  } catch {
    // 环境目录解析失败时保持只读降级
  }
  return ''
}

function normalizeRow(raw, workspace, archivedIds, reg = null) {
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
  let cwd = firstStr(
    raw.cwd,
    header?.cwd,
    raw.workspacePath,
    raw.dir,
    raw.session?.cwd,
    raw.workspace?.path,
    workspace?.path,
    workspace?.cwd
  )
  if (!cwd) cwd = resolveEnvironmentCwd(workspace, raw, reg)
  const agentPreset = firstStr(
    raw.agentPreset,
    header?.agentPreset,
    raw.session?.agentPreset,
    raw.session?.header?.agentPreset
  )
  const baseHeader =
    header && typeof header === 'object'
      ? header
      : raw.session?.header && typeof raw.session.header === 'object'
        ? raw.session.header
        : null
  const extraHeader = {}
  if (typeof raw.consolidationFork === 'boolean') extraHeader.consolidationFork = raw.consolidationFork
  if (typeof raw.memoryOwnerSessionId === 'string' && raw.memoryOwnerSessionId) {
    extraHeader.memoryOwnerSessionId = raw.memoryOwnerSessionId
  }
  const effectiveHeader =
    baseHeader || Object.keys(extraHeader).length > 0
      ? { ...(baseHeader || {}), ...extraHeader }
      : null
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
    ...(agentPreset ? { agentPreset } : {}),
    ...(effectiveHeader ? { header: effectiveHeader } : {}),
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
    ...(prev.agentPreset || next.agentPreset
      ? { agentPreset: prev.agentPreset || next.agentPreset }
      : {}),
    ...(prev.header || next.header
      ? { header: { ...(next.header || {}), ...(prev.header || {}) } }
      : {}),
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
    const row = normalizeRow(raw, workspace, archivedIds, reg)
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

  const activeSessionIds = []
  for (const [id, existing] of rows.entries()) {
    if (!existing.archived) activeSessionIds.push(id)
  }

  // 批量从宿主 sessionQuery.readTitleSnapshots 补齐对话名称（同时覆盖冷/活会话，优先级高于旧登记名）
  const snapshotTitles = await readTitleSnapshotsMap(ctx, activeSessionIds)
  for (const [id, existing] of rows.entries()) {
    if (existing.archived) continue
    const snapTitle = snapshotTitles.get(id) || snapshotTitles.get(normalizeSid(id)) || ''
    if (snapTitle !== '') {
      rows.set(id, { ...existing, title: snapTitle })
    }
  }

  if (sessionsService && typeof sessionsService.get === 'function') {
    const titleService = getService(ctx, 'sessionTitle')
    for (const [id, existing] of rows.entries()) {
      if (existing.archived) continue
      const needRoute = !(existing.provider && existing.model)
      const needTitle = !existing.title
      const needMeta = !existing.agentPreset || !existing.header
      if (!needRoute && !needTitle && !needMeta && typeof titleService?.get !== 'function') continue
      try {
        const live = getLiveSessionById(sessionsService, id)
        if (!live) continue

        const nextAgentPreset =
          existing.agentPreset || firstStr(live.agentPreset, live.header?.agentPreset)
        const liveHeader = live.header && typeof live.header === 'object' ? live.header : null
        const nextHeader =
          liveHeader && existing.header
            ? { ...liveHeader, ...existing.header }
            : existing.header || liveHeader

        let nextTitle = existing.title
        if (titleService && typeof titleService.get === 'function') {
          try {
            const got = titleService.get(live)
            if (!got || typeof got.then !== 'function') {
              const svcTitle = extractTitleText(got)
              if (svcTitle !== '') nextTitle = svcTitle
            }
          } catch {
            // 忽略单条活跃会话标题服务异常
          }
        }

        let nextProvider = existing.provider
        let nextModel = existing.model
        if (needRoute || !nextTitle) {
          const raw =
            typeof live?.readEvents === 'function'
              ? await live.readEvents()
              : live?.snapshotEvents?.()
          const events = Array.isArray(raw) ? raw : raw?.events ?? []
          if (needRoute) {
            const route = extractRouteFromEvents(events)
            nextProvider = nextProvider || route.provider
            nextModel = nextModel || route.model
          }
          if (!nextTitle) {
            nextTitle =
              extractTitleFromEvents(events) ||
              firstStr(live.header?.title, live.header?.name, live.title, live.name, live.label)
          }
        }

        if (
          nextTitle !== existing.title ||
          nextProvider !== existing.provider ||
          nextModel !== existing.model ||
          nextAgentPreset !== existing.agentPreset ||
          nextHeader !== existing.header
        ) {
          rows.set(id, {
            ...existing,
            title: nextTitle,
            provider: nextProvider,
            model: nextModel,
            ...(nextAgentPreset ? { agentPreset: nextAgentPreset } : {}),
            ...(nextHeader ? { header: nextHeader } : {}),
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
      {
        sessionId: row.sessionId,
        cwd: row.cwd,
        header: row.header,
        agentPreset: row.agentPreset ?? row.header?.agentPreset,
      },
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
