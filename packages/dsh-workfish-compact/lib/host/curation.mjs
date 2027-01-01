import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  normalizeConfig,
  normalizeSid,
  resolveCurationDir,
  resolveDshHome,
} from '../storage/config.mjs'
import { atomicWriteUtf8Sync, withFileLockSync } from '../storage/file-lock.mjs'
import { isSafeIdentifier, safeGetService } from '../contracts/host-compat.mjs'
import {
  CURATE_WAKE_SOURCE_KIND,
  PLUGIN_NAME,
  TOMBSTONE_SOURCE_KIND,
  buildDropTombstoneEvent,
  evaluateContextWatermark,
  extractEventText,
  extractSystemSectionKeys,
  findProtectedSystemIndices,
  formatSummaryHeader,
  getActiveSurfaceEvents,
  getEventCharLength,
  hasActiveHostCompaction,
  isColdArchiveTombstone,
  isDropTombstone,
  isMachineNoiseUserEvent,
  isOwnTombstone,
  isRollupTombstone,
  isSelfEditedTombstone,
  isWakeUserEvent,
  parseSummaryHeaderRange,
  redactSensitiveText,
  replaceOrPrependSummaryHeader,
  resolveTombstoneOrigin,
  trimBalancedRunEvents,
} from '../core/planner.mjs'

const MAX_AUDIT_ENTRIES = 50
const DEFAULT_PIN_TTL_TURNS = 40
const EXTERNAL_BRIDGE_KIND_RE =
  /^(?:qq|wechat|weixin|telegram|tg|discord|feishu|lark|slack|dsh-channel|channel|bridge)(?:[-_:]|$)/i

function safeSidFilename(sessionId) {
  const norm = normalizeSid(sessionId)
  if (!isSafeIdentifier(norm)) return ''
  return norm.replace(/[^0-9A-Za-z._-]/g, '_')
}

export function curationStatePath(curationDir, sessionId) {
  const safe = safeSidFilename(sessionId)
  if (!curationDir || !safe) return ''
  return path.resolve(curationDir, `${safe}.json`)
}

export function createEmptyCurationState(sessionId = '') {
  return {
    version: 1,
    sessionId: normalizeSid(sessionId),
    updatedAt: 0,
    pins: [],
    pendingRewrites: [],
    foldHints: [],
    pendingSyncIdentityHead: null,
    lastCurateAt: 0,
    lastCurateSeq: 0,
    consecutiveWakeNoops: 0,
    lastProbe: null,
    audit: [],
  }
}

const MAX_CURATION_CACHE = 32
const curationStateCache = new Map()

function cloneCurationState(st) {
  return JSON.parse(JSON.stringify(st))
}

function putCurationCache(filePath, stat, state) {
  curationStateCache.delete(filePath)
  if (curationStateCache.size >= MAX_CURATION_CACHE) {
    const oldest = curationStateCache.keys().next().value
    if (oldest !== undefined) curationStateCache.delete(oldest)
  }
  curationStateCache.set(filePath, {
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
    size: stat.size,
    ino: stat.ino,
    state: cloneCurationState(state),
  })
}

export function loadCurationState(curationDir, sessionId) {
  const filePath = curationStatePath(curationDir, sessionId)
  const empty = createEmptyCurationState(sessionId)
  if (!filePath) return empty
  let stat
  try {
    stat = fs.statSync(filePath, { bigint: true })
  } catch {
    curationStateCache.delete(filePath)
    return empty
  }
  const hit = curationStateCache.get(filePath)
  const ageMs = Date.now() - Number(stat.mtimeMs)
  if (
    hit &&
    ageMs >= 25 &&
    hit.mtimeNs === stat.mtimeNs &&
    hit.ctimeNs === stat.ctimeNs &&
    hit.size === stat.size &&
    hit.ino === stat.ino
  ) {
    return cloneCurationState(hit.state)
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!raw || typeof raw !== 'object') {
      curationStateCache.delete(filePath)
      return empty
    }
    const normalized = {
      ...empty,
      ...raw,
      sessionId: normalizeSid(sessionId || raw.sessionId),
      pins: Array.isArray(raw.pins) ? raw.pins : [],
      pendingRewrites: Array.isArray(raw.pendingRewrites) ? raw.pendingRewrites : [],
      foldHints: Array.isArray(raw.foldHints) ? raw.foldHints : [],
      pendingSyncIdentityHead:
        raw.pendingSyncIdentityHead && typeof raw.pendingSyncIdentityHead === 'object'
          ? raw.pendingSyncIdentityHead
          : null,
      lastCurateAt: Number.isFinite(raw.lastCurateAt) ? raw.lastCurateAt : 0,
      lastCurateSeq: Number.isFinite(raw.lastCurateSeq) ? raw.lastCurateSeq : 0,
      consecutiveWakeNoops: Number.isFinite(raw.consecutiveWakeNoops)
        ? Math.max(0, Math.floor(raw.consecutiveWakeNoops))
        : 0,
      lastProbe: raw.lastProbe && typeof raw.lastProbe === 'object' ? raw.lastProbe : null,
      audit: Array.isArray(raw.audit) ? raw.audit.slice(-MAX_AUDIT_ENTRIES) : [],
    }
    putCurationCache(filePath, stat, normalized)
    return cloneCurationState(normalized)
  } catch {
    curationStateCache.delete(filePath)
    return empty
  }
}

export function saveCurationState(curationDir, sessionId, state, options = {}) {
  const filePath = curationStatePath(curationDir, sessionId)
  if (!filePath) return null
  const writeUnlocked = () => {
    const next = {
      ...createEmptyCurationState(sessionId),
      ...state,
      version: 1,
      sessionId: normalizeSid(sessionId || state?.sessionId),
      updatedAt: Date.now(),
      audit: Array.isArray(state?.audit) ? state.audit.slice(-MAX_AUDIT_ENTRIES) : [],
    }
    atomicWriteUtf8Sync(filePath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, fsync: false })
    try {
      putCurationCache(filePath, fs.statSync(filePath, { bigint: true }), next)
    } catch {
      curationStateCache.delete(filePath)
    }
    return next
  }
  if (options?.lockHeld === true) {
    return writeUnlocked()
  }
  return withFileLockSync(filePath, writeUnlocked, {
    busyCode: 'CURATION_LOCK_BUSY',
    busyMessage: '自理状态文件锁繁忙，请稍后重试',
  })
}

export function updateCurationState(curationDir, sessionId, mutator) {
  const filePath = curationStatePath(curationDir, sessionId)
  if (!filePath || typeof mutator !== 'function') return null
  return withFileLockSync(
    filePath,
    () => {
      const state = loadCurationState(curationDir, sessionId)
      const outcome = mutator(state)
      if (outcome && typeof outcome === 'object' && outcome.save === true) {
        const saved = saveCurationState(curationDir, sessionId, outcome.state ?? state, {
          lockHeld: true,
        })
        return outcome.result !== undefined ? outcome.result : saved
      }
      return outcome?.result !== undefined ? outcome.result : outcome
    },
    {
      busyCode: 'CURATION_LOCK_BUSY',
      busyMessage: '自理状态文件锁繁忙，请稍后重试',
    }
  )
}

function appendAudit(state, entry) {
  if (!Array.isArray(state.audit)) state.audit = []
  state.audit.push({
    id: `aud_${randomUUID().slice(0, 12)}`,
    at: Date.now(),
    undoneAt: null,
    ...entry,
  })
  if (state.audit.length > MAX_AUDIT_ENTRIES) {
    state.audit = state.audit.slice(-MAX_AUDIT_ENTRIES)
  }
  return state.audit[state.audit.length - 1]
}

export function countCompletedTurns(events = []) {
  if (!Array.isArray(events) || events.length === 0) return 0
  let maxTurnEnd = -1
  let turnEndCount = 0
  for (const e of events) {
    if (!e || e.type !== 'turn/end') continue
    turnEndCount += 1
    const turnNum = e?.data?.turn ?? e?.turn
    if (typeof turnNum === 'number' && Number.isSafeInteger(turnNum) && turnNum > maxTurnEnd) {
      maxTurnEnd = turnNum
    }
  }
  if (maxTurnEnd > 0) return Math.max(maxTurnEnd, turnEndCount)
  if (turnEndCount > 0) return turnEndCount
  return events.filter(
    (e) =>
      e?.type === 'user/message' &&
      e?.surfaceOp?.op !== 'replace' &&
      !isMachineNoiseUserEvent(e)
  ).length
}

export function pruneExpiredPins(state, events = []) {
  if (!state || !Array.isArray(state.pins) || state.pins.length === 0) return false
  const curTurns = countCompletedTurns(events)
  const before = state.pins.length
  state.pins = state.pins.filter((pin) => {
    if (!pin || typeof pin.startSeq !== 'number' || typeof pin.endSeq !== 'number') return false
    const ttl = Number.isFinite(pin.ttlTurns) ? pin.ttlTurns : DEFAULT_PIN_TTL_TURNS
    if (ttl <= 0) return true
    const createdTurn = Number.isFinite(pin.createdTurn) ? pin.createdTurn : 0
    return curTurns - createdTurn <= ttl
  })
  return state.pins.length !== before
}

export function getActivePinnedSeqs(state, events = []) {
  const set = new Set()
  if (!state || !Array.isArray(state.pins) || state.pins.length === 0) return set
  const curTurns = countCompletedTurns(events)
  const activeSurface = getActiveSurfaceEvents(events)
  for (const pin of state.pins) {
    if (!pin || !Number.isFinite(pin.startSeq) || !Number.isFinite(pin.endSeq)) continue
    const ttl = Number.isFinite(pin.ttlTurns) ? pin.ttlTurns : DEFAULT_PIN_TTL_TURNS
    const createdTurn = Number.isFinite(pin.createdTurn) ? pin.createdTurn : 0
    if (ttl > 0 && curTurns - createdTurn > ttl) continue
    const lo = Math.min(pin.startSeq, pin.endSeq)
    const hi = Math.max(pin.startSeq, pin.endSeq)
    for (const ev of activeSurface) {
      if (typeof ev?.seq === 'number' && ev.seq >= lo && ev.seq <= hi) {
        set.add(ev.seq)
      }
    }
  }
  return set
}

function isSummaryOwnTombstone(ev) {
  return isOwnTombstone(ev) && !isDropTombstone(ev) && !isColdArchiveTombstone(ev)
}

export function detectIdentityHeadDrift(activeSurface = []) {
  const { headIdx, latestDefaultIdx, latestBySection } = findProtectedSystemIndices(activeSurface)
  if (headIdx === -1) {
    return {
      hasDrift: false,
      headSeq: -1,
      latestSeq: -1,
    }
  }
  const headEv = activeSurface[headIdx]
  const headSections = extractSystemSectionKeys(headEv)
  let compareIdx = -1
  if (headSections.length === 0) {
    compareIdx = latestDefaultIdx
  } else {
    for (const key of headSections) {
      const idx = latestBySection.get(key)
      if (typeof idx === 'number' && idx > compareIdx) compareIdx = idx
    }
  }
  if (compareIdx === -1 || compareIdx === headIdx) {
    return {
      hasDrift: false,
      headSeq: headEv.seq,
      latestSeq: headEv.seq,
    }
  }
  const headText = extractEventText(headEv).trim()
  const latestText = extractEventText(activeSurface[compareIdx]).trim()
  return {
    hasDrift: Boolean(latestText) && headText !== latestText,
    headSeq: headEv.seq,
    latestSeq: activeSurface[compareIdx].seq,
  }
}

export function buildCurationCatalog(events = [], state = null, rawConfig = {}, extra = {}) {
  const config = normalizeConfig(rawConfig)
  const curState = state ? { ...state, pins: [...(state.pins || [])] } : createEmptyCurationState()
  pruneExpiredPins(curState, events)

  const sorted = [...events]
    .filter((e) => e && typeof e.seq === 'number')
    .sort((a, b) => a.seq - b.seq)
  const activeSurface = getActiveSurfaceEvents(events)
  const activeChars = activeSurface.reduce((sum, e) => sum + getEventCharLength(e), 0)

  let lastOwnCompactSeq = -1
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    if (isSummaryOwnTombstone(sorted[i])) {
      lastOwnCompactSeq = sorted[i].seq
      break
    }
  }
  const contextWatermark = evaluateContextWatermark(
    sorted,
    activeChars,
    config,
    lastOwnCompactSeq,
    extra?.contextPressure ?? null
  )
  const identityHeadDrift = detectIdentityHeadDrift(activeSurface)

  const summaries = []
  for (const ev of activeSurface) {
    if (!isSummaryOwnTombstone(ev)) continue
    const rawText = extractEventText(ev).trim()
    const [dispStart, dispEnd] = parseSummaryHeaderRange(rawText, ev.seq, ev.seq)
    const bodyLines = rawText
      .split(/\r?\n/)
      .filter((l) => !l.trim().startsWith('[短期记忆摘要') && !l.trim().startsWith('[阶段记忆总览') && !l.includes('自动生成的历史'))
    const preview = bodyLines.join(' ').replace(/\s+/g, ' ').trim().slice(0, 180)
    summaries.push({
      seq: ev.seq,
      displayStartSeq: dispStart,
      displayEndSeq: dispEnd,
      origin: resolveTombstoneOrigin(ev, rawText),
      selfEdited: isSelfEditedTombstone(ev),
      rollup: isRollupTombstone(ev),
      chars: rawText.length,
      preview,
    })
  }

  const lines = []
  lines.push(
    `[记忆自理目录] 策略=${config.curatePolicy} | 模式=${config.curateMode} | 当前活跃=${activeChars}字${
      contextWatermark.mode === 'context_percent'
        ? ` | 上下文占用=${contextWatermark.currentPercent}%（目标 ${contextWatermark.thresholdContextPercent}%，已过 ${contextWatermark.turnsSinceCrossed}/${contextWatermark.graceTurns} 轮）`
        : ''
    }`
  )
  if (identityHeadDrift.hasDrift) {
    lines.push(
      `- 检测到开头旧身份快照（seq ${identityHeadDrift.headSeq}）与最新身份（seq ${identityHeadDrift.latestSeq}）不一致，可按需调用 sync_identity_head 同步。`
    )
  }
  if (curState.pins.length > 0) {
    lines.push(`- 已钉住原话（${curState.pins.length}/${config.curateMaxPins}）：`)
    for (const p of curState.pins) {
      lines.push(
        `  · [${p.id}] seq ${p.startSeq}-${p.endSeq}${p.label ? `「${p.label}」` : ''}${p.reason ? `：${p.reason}` : ''}`
      )
    }
  } else {
    lines.push(`- 已钉住原话：0/${config.curateMaxPins}`)
  }
  if (summaries.length > 0) {
    const shown = summaries.slice(-12)
    lines.push(`- 当前旧摘要墓碑（共 ${summaries.length} 条，展示最近 ${shown.length} 条）：`)
    for (const s of shown) {
      lines.push(
        `  · seq=${s.seq}（覆盖 ${s.displayStartSeq}-${s.displayEndSeq}，${s.origin}，${s.chars}字）：${s.preview}`
      )
    }
  } else {
    lines.push('- 当前旧摘要墓碑：0 条')
  }
  if (curState.foldHints.length > 0) {
    lines.push(`- 已标记翻篇提示（${curState.foldHints.length} 条）：`)
    for (const h of curState.foldHints.slice(-6)) {
      lines.push(`  · [${h.id}] seq ${h.startSeq}-${h.endSeq}：${h.summaryHint}`)
    }
  }
  if (curState.pendingRewrites.length > 0) {
    lines.push(`- 待生效/草稿重写：${curState.pendingRewrites.length} 条`)
  }

  return {
    pins: curState.pins,
    summaries,
    foldHints: curState.foldHints,
    pendingRewrites: curState.pendingRewrites,
    pendingSyncIdentityHead: curState.pendingSyncIdentityHead,
    identityHeadDrift,
    contextWatermark,
    lastCurateAt: curState.lastCurateAt,
    lastProbe: curState.lastProbe,
    auditRecent: (curState.audit || []).slice(-15),
    text: lines.join('\n'),
  }
}

export function pinRange(curationDir, sessionId, events = [], rawConfig = {}, params = {}) {
  const config = normalizeConfig(rawConfig)
  const origin = params.origin || 'fish'
  if (origin === 'fish' && config.curatePolicy === 'off') {
    return { ok: false, error: '当前已关闭角色记忆自理（curatePolicy=off）。' }
  }
  if (config.curateMaxPins <= 0) {
    return { ok: false, error: '当前配置不允许钉住片段（curateMaxPins=0）。' }
  }
  const startSeq = Math.floor(Number(params.startSeq))
  const endSeq = Math.floor(Number(params.endSeq ?? params.startSeq))
  if (!Number.isFinite(startSeq) || !Number.isFinite(endSeq) || startSeq < 0 || endSeq < 0) {
    return { ok: false, error: '请提供有效的 startSeq 与 endSeq。' }
  }
  const lo = Math.min(startSeq, endSeq)
  const hi = Math.max(startSeq, endSeq)

  return updateCurationState(curationDir, sessionId, (state) => {
    pruneExpiredPins(state, events)

    const activeSurface = getActiveSurfaceEvents(events)
    const targetNodes = activeSurface.filter(
      (e) =>
        typeof e?.seq === 'number' &&
        e.seq >= lo &&
        e.seq <= hi &&
        e.type !== 'system/message' &&
        !isDropTombstone(e)
    )
    if (targetNodes.length === 0) {
      return { result: { ok: false, error: `seq ${lo}-${hi} 区间内没有可钉住的活跃对话节点。` } }
    }

    const existing = state.pins.find((p) => p.startSeq === lo && p.endSeq === hi)
    if (existing) {
      return {
        result: {
          ok: true,
          pin: existing,
          message: `seq ${lo}-${hi} 已在钉住列表中（${existing.id}）。`,
        },
      }
    }

    if (state.pins.length >= config.curateMaxPins) {
      return {
        result: {
          ok: false,
          error: `已达到最多钉住 ${config.curateMaxPins} 段上限，请先 unpin 释放旧书签再钉新片段。`,
        },
      }
    }

    const activeChars = Math.max(
      config.thresholdChars,
      activeSurface.reduce((sum, e) => sum + getEventCharLength(e), 0)
    )
    const maxPinChars = Math.max(800, Math.floor((activeChars * config.curateMaxPinPercent) / 100))
    const currentPinnedSeqs = getActivePinnedSeqs(state, events)
    const currentPinChars = activeSurface
      .filter((e) => currentPinnedSeqs.has(e.seq))
      .reduce((sum, e) => sum + getEventCharLength(e), 0)
    const addedChars = targetNodes
      .filter((e) => !currentPinnedSeqs.has(e.seq))
      .reduce((sum, e) => sum + getEventCharLength(e), 0)

    if (currentPinChars + addedChars > maxPinChars) {
      return {
        result: {
          ok: false,
          error: `钉住总字数将达到 ${currentPinChars + addedChars} 字，超出上限 ${maxPinChars} 字（${config.curateMaxPinPercent}%），请缩小区间或先 unpin 旧片段。`,
        },
      }
    }

    const ttlTurns = Number.isFinite(params.ttlTurns)
      ? Math.max(0, Math.min(500, Math.floor(params.ttlTurns)))
      : DEFAULT_PIN_TTL_TURNS
    const pin = {
      id: `pin_${randomUUID().slice(0, 10)}`,
      startSeq: lo,
      endSeq: hi,
      label: redactSensitiveText(String(params.label ?? '').trim()).slice(0, 60),
      reason: redactSensitiveText(String(params.reason ?? '').trim()).slice(0, 140),
      chars: addedChars,
      createdAt: Date.now(),
      createdTurn: countCompletedTurns(events),
      ttlTurns,
      origin,
    }
    state.pins.push(pin)
    appendAudit(state, {
      action: 'pin',
      origin,
      mode: params.mode || 'instant',
      startSeq: lo,
      endSeq: hi,
      pinId: pin.id,
      reason: pin.reason || pin.label || '钉住保留原话',
    })
    return {
      save: true,
      result: {
        ok: true,
        pin,
        message: `已钉住 seq ${lo}-${hi}（${pin.id}，约 ${addedChars} 字，${ttlTurns > 0 ? `${ttlTurns} 轮内有效` : '长期有效'}），自动压缩将绕开该段。`,
      },
    }
  })
}

export function unpinRange(curationDir, sessionId, params = {}) {
  const pinId = typeof params.pinId === 'string' ? params.pinId.trim() : ''
  const hasSeq = Number.isFinite(Number(params.startSeq))
  const lo = hasSeq ? Math.floor(Number(params.startSeq)) : -1
  const hi = hasSeq ? Math.floor(Number(params.endSeq ?? params.startSeq)) : -1

  return updateCurationState(curationDir, sessionId, (state) => {
    const before = state.pins.length
    const removed = []
    state.pins = state.pins.filter((p) => {
      const hit =
        (pinId && p.id === pinId) ||
        (!pinId && hasSeq && p.startSeq <= Math.max(lo, hi) && p.endSeq >= Math.min(lo, hi))
      if (hit) removed.push(p)
      return !hit
    })
    if (state.pins.length === before) {
      return { result: { ok: false, error: '未找到匹配的钉住书签。' } }
    }
    appendAudit(state, {
      action: 'unpin',
      origin: params.origin || 'fish',
      mode: params.mode || 'instant',
      removedIds: removed.map((r) => r.id),
      reason: String(params.reason ?? '').trim().slice(0, 140) || '释放书签',
    })
    return {
      save: true,
      result: {
        ok: true,
        removedCount: removed.length,
        message: `已释放 ${removed.length} 条钉住书签。`,
      },
    }
  })
}

export function queueRewriteSummary(curationDir, sessionId, events = [], rawConfig = {}, params = {}) {
  const config = normalizeConfig(rawConfig)
  const origin = params.origin || 'fish'
  if (origin === 'fish' && (config.curatePolicy === 'off' || config.curatePolicy === 'pin_only')) {
    return {
      ok: false,
      error: `当前自理策略（${config.curatePolicy}）不允许重写旧摘要。`,
    }
  }
  const targetSeq = Math.floor(Number(params.targetSeq))
  const rawNewText = redactSensitiveText(String(params.newText ?? '').trim())
  if (!Number.isFinite(targetSeq) || targetSeq < 0) {
    return { ok: false, error: '请提供有效的旧摘要 targetSeq。' }
  }
  if (rawNewText.length < 4) {
    return { ok: false, error: '重写后的摘要正文过短，至少需要 4 个字符。' }
  }

  const activeSurface = getActiveSurfaceEvents(events)
  const targetEv = activeSurface.find((e) => e?.seq === targetSeq)
  if (!targetEv) {
    return { ok: false, error: `seq ${targetSeq} 不在当前活跃 surface 上。` }
  }
  if (!isSummaryOwnTombstone(targetEv)) {
    return {
      ok: false,
      error: `安全拦截：seq ${targetSeq} 不是本插件生成的旧摘要墓碑，严禁改写真人原话或系统消息。`,
    }
  }

  return updateCurationState(curationDir, sessionId, (state) => {
    const pendingActive = state.pendingRewrites.filter(
      (r) => r.status === 'pending' || r.status === 'draft'
    )
    const replacingSame = pendingActive.some((r) => r.targetSeq === targetSeq)
    if (!replacingSame && pendingActive.length >= config.curateMaxRewritesPerPass) {
      return {
        result: {
          ok: false,
          error: `单轮待处理重写已达上限（${config.curateMaxRewritesPerPass} 条），请等待本轮落盘后再改其他条。`,
        },
      }
    }

    const beforeText = extractEventText(targetEv).trim()
    const [dispStart, dispEnd] = parseSummaryHeaderRange(beforeText, targetSeq, targetSeq)
    const isRollup = isRollupTombstone(targetEv)
    const maxChars = isRollup ? config.rollupMaxSummaryChars : config.maxSummaryChars
    const formattedText = replaceOrPrependSummaryHeader(
      rawNewText.slice(0, maxChars),
      dispStart,
      dispEnd,
      'self-edited',
      { rollup: isRollup }
    ).slice(0, maxChars + 180)

    const status = origin === 'fish' && config.curatePolicy === 'draft' ? 'draft' : 'pending'
    const item = {
      id: `rw_${randomUUID().slice(0, 10)}`,
      targetSeq,
      displayStartSeq: dispStart,
      displayEndSeq: dispEnd,
      rollup: isRollup,
      beforeText,
      newText: formattedText,
      reason: redactSensitiveText(String(params.reason ?? '').trim()).slice(0, 160),
      createdAt: Date.now(),
      origin,
      mode: params.mode || 'instant',
      status,
    }
    state.pendingRewrites = state.pendingRewrites.filter((r) => r.targetSeq !== targetSeq)
    state.pendingRewrites.push(item)
    return {
      save: true,
      result: {
        ok: true,
        rewrite: item,
        message:
          status === 'draft'
            ? `已将 seq ${targetSeq} 的旧摘要重写提案保存为草稿（${item.id}），待主人在网页工作台确认后落盘。`
            : `已登记重写旧摘要 seq ${targetSeq}（${item.id}），将在本轮结束后安全落盘并从下一轮生效。`,
      },
    }
  })
}

export function addFoldHint(curationDir, sessionId, events = [], rawConfig = {}, params = {}) {
  const config = normalizeConfig(rawConfig)
  const origin = params.origin || 'fish'
  if (origin === 'fish' && (config.curatePolicy === 'off' || config.curatePolicy === 'pin_only')) {
    return { ok: false, error: `当前自理策略（${config.curatePolicy}）不允许提交翻篇折叠提示。` }
  }
  const startSeq = Math.floor(Number(params.startSeq))
  const endSeq = Math.floor(Number(params.endSeq ?? params.startSeq))
  const summaryHint = redactSensitiveText(String(params.summaryHint ?? '').trim()).slice(0, 200)
  if (!Number.isFinite(startSeq) || !Number.isFinite(endSeq) || startSeq < 0 || endSeq < 0) {
    return { ok: false, error: '请提供有效的 startSeq 与 endSeq。' }
  }
  if (!summaryHint) {
    return { ok: false, error: '请提供 summaryHint 说明该段翻篇后应保留哪些要点。' }
  }
  const lo = Math.min(startSeq, endSeq)
  const hi = Math.max(startSeq, endSeq)
  const activeSurface = getActiveSurfaceEvents(events)
  const hasAny = activeSurface.some(
    (e) => typeof e?.seq === 'number' && e.seq >= lo && e.seq <= hi && e.type !== 'system/message'
  )
  if (!hasAny) {
    return { ok: false, error: `seq ${lo}-${hi} 区间内没有活跃对话节点。` }
  }

  return updateCurationState(curationDir, sessionId, (state) => {
    const status = origin === 'fish' && config.curatePolicy === 'draft' ? 'draft' : 'active'
    const hint = {
      id: `fh_${randomUUID().slice(0, 10)}`,
      startSeq: lo,
      endSeq: hi,
      summaryHint,
      reason: redactSensitiveText(String(params.reason ?? '').trim()).slice(0, 140),
      createdAt: Date.now(),
      origin,
      status,
    }
    state.foldHints = [...state.foldHints.filter((h) => !(h.startSeq === lo && h.endSeq === hi)), hint].slice(-12)
    appendAudit(state, {
      action: 'mark_foldable',
      origin,
      mode: params.mode || 'instant',
      startSeq: lo,
      endSeq: hi,
      hintId: hint.id,
      reason: summaryHint,
    })
    return {
      save: true,
      result: {
        ok: true,
        foldHint: hint,
        message:
          status === 'draft'
            ? `已将 seq ${lo}-${hi} 的翻篇提示存为草稿（${hint.id}），待主人确认。`
            : `已标记 seq ${lo}-${hi} 为可优先压薄片段（${hint.id}），下次压缩时将按你的提示精炼。`,
      },
    }
  })
}

export function requestSyncIdentityHead(curationDir, sessionId, events = [], rawConfig = {}, params = {}) {
  const config = normalizeConfig(rawConfig)
  const origin = params.origin || 'fish'
  if (origin === 'fish' && (config.curatePolicy === 'off' || config.curatePolicy === 'pin_only')) {
    return { ok: false, error: `当前自理策略（${config.curatePolicy}）不允许触发开头身份同步。` }
  }
  const activeSurface = getActiveSurfaceEvents(events)
  const drift = detectIdentityHeadDrift(activeSurface)
  return updateCurationState(curationDir, sessionId, (state) => {
    const status = origin === 'fish' && config.curatePolicy === 'draft' ? 'draft' : 'pending'
    state.pendingSyncIdentityHead = {
      id: `sync_${randomUUID().slice(0, 10)}`,
      requestedAt: Date.now(),
      reason: redactSensitiveText(String(params.reason ?? '').trim()).slice(0, 160) || '同步最新身份至开头快照',
      origin,
      mode: params.mode || 'instant',
      status,
      armedForNextStep: false,
      hasDriftAtRequest: drift.hasDrift,
    }
    return {
      save: true,
      result: {
        ok: true,
        syncRequest: state.pendingSyncIdentityHead,
        identityHeadDrift: drift,
        message:
          status === 'draft'
            ? '已提交同步开头身份快照提案（草稿），待主人在网页工作台确认。'
            : '已登记同步开头身份快照，将在本轮结束后准备并在下一轮由宿主原位刷新 node 0。',
      },
    }
  })
}

export function decideDraftCuration(curationDir, sessionId, { id, decision } = {}) {
  const approve = decision === 'approve'
  return updateCurationState(curationDir, sessionId, (state) => {
    let matched = false

    const rwIdx = state.pendingRewrites.findIndex((r) => r.id === id)
    if (rwIdx !== -1) {
      matched = true
      if (approve) {
        state.pendingRewrites[rwIdx].status = 'pending'
      } else {
        state.pendingRewrites.splice(rwIdx, 1)
      }
    }
    const fhIdx = state.foldHints.findIndex((h) => h.id === id)
    if (fhIdx !== -1) {
      matched = true
      if (approve) {
        state.foldHints[fhIdx].status = 'active'
      } else {
        state.foldHints.splice(fhIdx, 1)
      }
    }
    if (state.pendingSyncIdentityHead && state.pendingSyncIdentityHead.id === id) {
      matched = true
      if (approve) {
        state.pendingSyncIdentityHead.status = 'pending'
      } else {
        state.pendingSyncIdentityHead = null
      }
    }

    if (!matched) {
      return { result: { ok: false, error: `未找到编号为 ${id} 的待审草稿。` } }
    }
    appendAudit(state, {
      action: approve ? 'approve_draft' : 'reject_draft',
      origin: 'owner',
      mode: 'owner',
      targetId: id,
      reason: approve ? '主人批准草稿' : '主人驳回草稿',
    })
    return { save: true, result: { ok: true, id, decision: approve ? 'approved' : 'rejected' } }
  })
}

export function undoCurationAction(curationDir, sessionId, events = [], rawConfig = {}, params = {}) {
  if (params.pinId) {
    return unpinRange(curationDir, sessionId, { pinId: params.pinId, origin: 'owner', mode: 'owner', reason: '主人在工作台撤销钉住' })
  }
  return updateCurationState(curationDir, sessionId, (state) => {
    if (params.hintId) {
      const before = state.foldHints.length
      state.foldHints = state.foldHints.filter((h) => h.id !== params.hintId)
      if (state.foldHints.length === before) return { result: { ok: false, error: '未找到对应的翻篇提示。' } }
      appendAudit(state, { action: 'undo_fold_hint', origin: 'owner', mode: 'owner', hintId: params.hintId, reason: '主人移除翻篇提示' })
      return { save: true, result: { ok: true, message: '已移除该翻篇提示。' } }
    }
    if (params.auditId) {
      const entry = state.audit.find((a) => a.id === params.auditId)
      if (!entry) return { result: { ok: false, error: '未找到对应的审计记录。' } }
      if (entry.action !== 'rewrite_summary' || !entry.beforeText) {
        return { result: { ok: false, error: '该条记录不是可回滚的摘要重写记录。' } }
      }
      const targetSeq = Number.isFinite(entry.newSeq) ? entry.newSeq : entry.targetSeq
      const activeSurface = getActiveSurfaceEvents(events)
      const targetEv = activeSurface.find((e) => e?.seq === targetSeq)
      if (!targetEv || !isSummaryOwnTombstone(targetEv)) {
        return { result: { ok: false, error: `目标摘要 seq ${targetSeq} 已被后续合拢或移除，无法原位撤销。` } }
      }
      state.pendingRewrites = state.pendingRewrites.filter((r) => r.targetSeq !== targetSeq)
      state.pendingRewrites.push({
        id: `undo_${randomUUID().slice(0, 10)}`,
        targetSeq,
        displayStartSeq: entry.displayStartSeq ?? targetSeq,
        displayEndSeq: entry.displayEndSeq ?? targetSeq,
        rollup: Boolean(entry.rollup),
        beforeText: extractEventText(targetEv).trim(),
        newText: entry.beforeText,
        reason: `撤销审计 ${entry.id}`,
        createdAt: Date.now(),
        origin: 'owner',
        mode: 'undo',
        undoAuditId: entry.id,
        restoreOrigin: entry.previousOrigin || 'llm',
        status: 'pending',
      })
      return {
        save: true,
        result: { ok: true, targetSeq, message: `已排队撤销摘要重写（seq ${targetSeq}），即将恢复原版本。` },
      }
    }
    return { result: { ok: false, error: '请提供 auditId、pinId 或 hintId。' } }
  })
}

/**
 * 在 turn/end（空闲、无活跃工具链、持有会话锁）安全落盘所有待生效的重写与身份同步准备。
 */
export async function applyPendingCurationsForSession({
  ctx = null,
  session,
  sessionId,
  events,
  config: rawConfig,
  curationDir,
  appendTombstone,
  memu = null,
  log = null,
  extraPlannedThroughSeq = 0,
} = {}) {
  const config = normalizeConfig(rawConfig)
  const state = loadCurationState(curationDir, sessionId)
  const pruned = pruneExpiredPins(state, events)

  const readyRewrites = state.pendingRewrites.filter((r) => r.status === 'pending')
  const readySync =
    state.pendingSyncIdentityHead && state.pendingSyncIdentityHead.status === 'pending'
      ? state.pendingSyncIdentityHead
      : null

  if (readyRewrites.length === 0 && !readySync) {
    if (pruned) saveCurationState(curationDir, sessionId, state)
    return { executed: false, rewritesApplied: 0, identityHeadArmed: false }
  }

  if (hasActiveHostCompaction(events)) {
    return { executed: false, reason: 'host_compaction_active', rewritesApplied: 0, identityHeadArmed: false }
  }

  let liveEvents = events
  const refreshLive = () => {
    if (typeof session?.snapshotEvents === 'function') {
      try {
        const snap = session.snapshotEvents()
        if (Array.isArray(snap)) liveEvents = snap
      } catch {
        // 保持已有事件
      }
    } else if (Array.isArray(session?.surface?.nodes) && typeof session?.eventAt === 'function') {
      try {
        const nodes = []
        for (const s of session.surface.nodes) {
          const ev = session.eventAt(s)
          if (ev) nodes.push(ev)
        }
        if (nodes.length > 0) liveEvents = nodes
      } catch {
        // 保持已有事件
      }
    }
    return getActiveSurfaceEvents(liveEvents)
  }

  let rewritesApplied = 0
  const appliedRewriteIds = new Set()
  const skippedRewriteIds = new Set()
  const undoneAuditIds = new Set()
  const newAudits = []

  const collectTrailingSysNodes = (activeSurface) => {
    const { headIdx } = findProtectedSystemIndices(activeSurface)
    if (headIdx < 0) return []
    const headSections = extractSystemSectionKeys(activeSurface[headIdx])
    const out = []
    for (let i = headIdx + 1; i < activeSurface.length; i += 1) {
      const ev = activeSurface[i]
      if (ev?.type !== 'system/message' || extractEventText(ev).trim().length === 0) continue
      const evSections = extractSystemSectionKeys(ev)
      const sameScope =
        headSections.length === 0
          ? evSections.length === 0
          : evSections.length > 0 && evSections.every((k) => headSections.includes(k))
      if (sameScope) out.push(ev)
    }
    return out
  }

  const maxPlannedRewriteSeq = readyRewrites.reduce(
    (m, r) => Math.max(m, Number.isSafeInteger(r?.targetSeq) ? r.targetSeq : 0),
    0
  )
  const prePlannedSyncSeq = readySync
    ? collectTrailingSysNodes(refreshLive()).reduce(
        (m, ev) => Math.max(m, Number.isSafeInteger(ev?.seq) ? ev.seq : 0),
        0
      )
    : 0
  const globalPlannedThroughSeq = Math.max(
    maxPlannedRewriteSeq,
    prePlannedSyncSeq,
    Number.isSafeInteger(extraPlannedThroughSeq) ? extraPlannedThroughSeq : 0
  )
  let memuDenied = false
  let identityHeadArmed = false
  let armedSyncObj = null

  try {
    for (let rwIdx = 0; rwIdx < readyRewrites.length; rwIdx += 1) {
      const rw = readyRewrites[rwIdx]
      const activeSurface = refreshLive()
      const targetEv = activeSurface.find((e) => e?.seq === rw.targetSeq)
      if (!targetEv || !isSummaryOwnTombstone(targetEv)) {
        log?.(`跳过重写 seq=${rw.targetSeq}：已不在活跃 surface 或非本插件摘要`)
        skippedRewriteIds.add(rw.id)
        continue
      }
      if (memu?.fold) {
        const permit = await memu.fold.beforeWrite({
          throughSeq: Math.max(globalPlannedThroughSeq, Number(rw.targetSeq) || 0),
        })
        if (!permit?.ok) {
          log?.(`MemU 折叠许可未获批（${permit?.reason || 'denied'}），归队剩余重写并中止本轮`)
          memuDenied = true
          break
        }
      }
      const previousOrigin = resolveTombstoneOrigin(targetEv, rw.beforeText)
      const nextOrigin = rw.mode === 'undo' ? rw.restoreOrigin || 'llm' : 'self-edited'
      const tombstone = {
        type: 'user/message',
        id: `compact-curate-${randomUUID()}`,
        role: 'user',
        content: [{ type: 'text', text: rw.newText }],
        surfaceOp: {
          op: 'replace',
          startSeq: rw.targetSeq,
          endSeq: rw.targetSeq,
        },
        sourceEventSeqs: [rw.targetSeq],
        source: {
          kind: TOMBSTONE_SOURCE_KIND,
          plugin: PLUGIN_NAME,
          summarizer: rw.mode === 'undo' ? nextOrigin : 'self',
          origin: nextOrigin,
          selfEdited: nextOrigin === 'self-edited',
          ...(rw.rollup ? { rollup: true, rollupLevel: 2 } : {}),
          displayStartSeq: rw.displayStartSeq,
          displayEndSeq: rw.displayEndSeq,
        },
      }
      let res
      try {
        res = await appendTombstone(tombstone)
      } catch (err) {
        log?.(`写入重写 seq=${rw.targetSeq} 异常（保留待下轮重试）：${err?.message ?? String(err)}`)
        continue
      }
      if (!res?.appended) {
        continue
      }
      memu?.fold?.recordWrite(tombstone)
      let newSeq = typeof res?.seq === 'number' ? res.seq : undefined
      if (newSeq === undefined) {
        const postSurface = refreshLive()
        const newEv = postSurface.find((e) => e?.data?.id === tombstone.id || e?.id === tombstone.id)
        if (typeof newEv?.seq === 'number') newSeq = newEv.seq
      }
      rewritesApplied += 1
      appliedRewriteIds.add(rw.id)
      if (rw.mode === 'undo' && rw.undoAuditId) {
        undoneAuditIds.add(rw.undoAuditId)
      }
      newAudits.push({
        action: rw.mode === 'undo' ? 'undo_rewrite' : 'rewrite_summary',
        origin: rw.origin || 'fish',
        mode: rw.mode || 'instant',
        targetSeq: rw.targetSeq,
        newSeq,
        displayStartSeq: rw.displayStartSeq,
        displayEndSeq: rw.displayEndSeq,
        rollup: Boolean(rw.rollup),
        previousOrigin,
        beforeText: rw.beforeText,
        afterText: rw.newText,
        reason: rw.reason || '',
      })
    }

    if (readySync && !memuDenied) {
      let syncAborted = false
      const activeSurface = refreshLive()
      const trailingSysNodes = collectTrailingSysNodes(activeSurface)
      if (trailingSysNodes.length > 0) {
        const maxTrailingSysSeq = trailingSysNodes.reduce(
          (m, ev) => Math.max(m, Number.isSafeInteger(ev?.seq) ? ev.seq : 0),
          0
        )
        for (const sysEv of trailingSysNodes) {
          if (memu?.fold) {
            const permit = await memu.fold.beforeWrite({
              throughSeq: Math.max(globalPlannedThroughSeq, maxTrailingSysSeq, Number(sysEv.seq) || 0),
            })
            if (!permit?.ok) {
              log?.(`sync_identity_head 遭 MemU 折叠许可拒绝（${permit?.reason || 'denied'}），保持 pending 留待下轮重试`)
              syncAborted = true
              break
            }
          }
          // 绝不写入 content: [] 空用户消息（防止 DeepSeek/Ark 等接口拒收空 content），用极短标记替代
          const dropTomb = {
            type: 'user/message',
            id: `compact-sync-head-${randomUUID()}`,
            role: 'user',
            content: [{ type: 'text', text: '[系统提示词已同步至开头]' }],
            surfaceOp: {
              op: 'replace',
              startSeq: sysEv.seq,
              endSeq: sysEv.seq,
            },
            sourceEventSeqs: [sysEv.seq],
            source: {
              kind: TOMBSTONE_SOURCE_KIND,
              form: 'prune',
              plugin: PLUGIN_NAME,
              reason: 'sync_identity_head',
              origin: 'local',
            },
          }
          let res
          try {
            res = await appendTombstone(dropTomb)
          } catch (err) {
            log?.(`sync_identity_head 替换旧 system 节点 seq=${sysEv.seq} 失败：${err?.message ?? String(err)}`)
            syncAborted = true
            break
          }
          if (!res?.appended) {
            log?.(`sync_identity_head 未成功写入替换节点 seq=${sysEv.seq}，保持 pending 留待下轮重试`)
            syncAborted = true
            break
          }
          memu?.fold?.recordWrite(dropTomb)
        }
      }
      if (!syncAborted) {
        armedSyncObj = {
          ...readySync,
          status: 'armed',
          armedForNextStep: true,
          armedAt: Date.now(),
        }
        identityHeadArmed = true
        newAudits.push({
          action: 'sync_identity_head',
          origin: readySync.origin || 'fish',
          mode: readySync.mode || 'instant',
          reason: readySync.reason || '同步最新身份至开头快照',
        })
      }
    }
  } finally {
    if (
      pruned ||
      appliedRewriteIds.size > 0 ||
      skippedRewriteIds.size > 0 ||
      undoneAuditIds.size > 0 ||
      newAudits.length > 0 ||
      armedSyncObj
    ) {
      updateCurationState(curationDir, sessionId, (latestState) => {
        pruneExpiredPins(latestState, events)
        if (appliedRewriteIds.size > 0 || skippedRewriteIds.size > 0) {
          latestState.pendingRewrites = latestState.pendingRewrites.filter(
            (r) => !appliedRewriteIds.has(r.id) && !skippedRewriteIds.has(r.id)
          )
        }
        if (undoneAuditIds.size > 0) {
          const nowTs = Date.now()
          for (const a of latestState.audit) {
            if (undoneAuditIds.has(a.id) && !a.undoneAt) {
              a.undoneAt = nowTs
            }
          }
        }
        for (const auditEntry of newAudits) {
          appendAudit(latestState, auditEntry)
        }
        if (armedSyncObj && latestState.pendingSyncIdentityHead?.id === readySync.id) {
          latestState.pendingSyncIdentityHead = armedSyncObj
        }
        return { save: true }
      })
    }
  }

  return {
    executed: rewritesApplied > 0 || identityHeadArmed,
    rewritesApplied,
    identityHeadArmed,
  }
}

/**
 * 在 agent/pre-step 中消费已准备好的 node 0 刷新标记，返回 true 时调用方给 decision 置 startsRequestSeries: true。
 */
export function consumeArmedIdentityHeadSync(curationDir, sessionId) {
  return Boolean(
    updateCurationState(curationDir, sessionId, (state) => {
      if (!state.pendingSyncIdentityHead?.armedForNextStep) return { result: false }
      state.pendingSyncIdentityHead = null
      return { save: true, result: true }
    })
  )
}

/**
 * 解析当前会话对应的运行中宿主 Agent（兼容 DSH 0.2.x 与 0.3.x）。
 */
export async function resolveHostAgentForWake(ctx, sessionId) {
  const sid = String(sessionId ?? '').trim()
  if (!ctx || !sid) return null
  try {
    const typert = safeGetService(ctx, 'typert')
    const lookup = typert?.lookups?.get?.('agent')
    if (typeof lookup?.resolve === 'function') {
      const agent = await lookup.resolve(sid)
      if (agent && typeof agent.followup === 'function') return agent
    }
  } catch {
    // 继续尝试其他接口
  }
  try {
    const agents = safeGetService(ctx, 'agents')
    const live = agents?.get?.(sid)
    if (live && typeof live.followup === 'function') return live
  } catch {
    // 继续尝试
  }
  try {
    const sc = safeGetService(ctx, 'sessionController')
    if (typeof sc?.resolveAgent === 'function') {
      const got = await sc.resolveAgent(sid)
      const agent = got?.agent ?? got
      if (agent && typeof agent.followup === 'function') return agent
    }
  } catch {
    // 不可用
  }
  return null
}

function isToolVisibleOnAgent(ctx, agent, toolName) {
  if (!toolName) return true
  try {
    const toolsSvc =
      safeGetService(agent?.ctx, 'tools') ??
      safeGetService(ctx, 'tools')
    if (!toolsSvc) return true
    if (typeof toolsSvc.get === 'function') {
      const got = toolsSvc.get(toolName, agent)
      if (got === null || got === undefined) return false
      return true
    }
    if (typeof toolsSvc.list === 'function') {
      const list = toolsSvc.list(agent)
      if (Array.isArray(list)) {
        return list.some((t) => (typeof t === 'string' ? t : t?.name) === toolName)
      }
    }
    if (Array.isArray(toolsSvc.visible)) {
      return toolsSvc.visible.some((t) => (typeof t === 'string' ? t : t?.name) === toolName)
    }
  } catch {
    // 探测失败时保守放行由熔断兜底
  }
  return true
}

function hasRecentExternalBridge(events = []) {
  const active = getActiveSurfaceEvents(events).slice(-30)
  for (const ev of active) {
    if (ev?.type !== 'user/message') continue
    const src = ev?.data?.source ?? ev?.source
    if (!src || typeof src !== 'object') continue
    if (src.bridge === true) return true
    const kind = String(src.kind ?? '').trim()
    if (kind && EXTERNAL_BRIDGE_KIND_RE.test(kind)) return true
  }
  return false
}

/**
 * 5 项自动能力探测：能用方案 B（主会话静默唤醒 + 自动折叠）就用 B，任一项不满足自动退回方案 A（后台静默单轮）。
 */
export async function probeCurationExecutionMode({
  ctx = null,
  sessionId,
  events = [],
  config: rawConfig = {},
  state = null,
  toolName = '',
  matchReason = '',
} = {}) {
  const config = normalizeConfig(rawConfig)
  const curState = state ?? createEmptyCurationState(sessionId)

  if (config.curateMode === 'background') {
    return {
      mode: 'background',
      reason: 'forced_background',
      hint: '当前已手动设为方案 A（纯后台静默整理）。',
      checkedAt: Date.now(),
    }
  }

  const agent = await resolveHostAgentForWake(ctx, sessionId)
  if (!agent || typeof agent.followup !== 'function') {
    return {
      mode: 'background',
      reason: 'agent_followup_unavailable',
      hint: '未检测到活跃会话 agent.followup 接口，自动切换为方案 A（后台静默整理）。',
      checkedAt: Date.now(),
    }
  }

  if (config.curateMode === 'wake') {
    return {
      mode: 'wake',
      reason: 'forced_wake',
      agent,
      hint: '当前已手动设为方案 B（主会话静默唤醒 + 自动折叠）。',
      checkedAt: Date.now(),
    }
  }

  // auto 模式 5 项探测
  if (!isToolVisibleOnAgent(ctx, agent, toolName)) {
    return {
      mode: 'background',
      reason: 'tool_hidden_by_restrict',
      hint: `检测到该会话工具面未放行 ${toolName}（例如 dsh-fish 开启了工具收窄），已自动降级为方案 A；放行后自动升级为方案 B。`,
      checkedAt: Date.now(),
    }
  }

  if (hasRecentExternalBridge(events)) {
    return {
      mode: 'background',
      reason: 'external_bridge_detected',
      hint: '检测到会话接入了外部聊天桥，为防半夜唤醒触发外推消息，已自动切换为方案 A。',
      checkedAt: Date.now(),
    }
  }

  const mr = String(matchReason || '')
  if (
    mr.startsWith('auto:') &&
    mr !== 'auto:dsh-fish' &&
    mr !== 'auto:dsh-fish-lock'
  ) {
    return {
      mode: 'background',
      reason: 'third_party_plugin_conservative',
      hint: `检测到第三方陪伴插件（${mr}），为避免唤醒消息干扰对方轮次/冷落记账，默认保守切换为方案 A（确认兼容后可手动切回方案 B）。`,
      checkedAt: Date.now(),
    }
  }

  if ((curState.consecutiveWakeNoops || 0) >= 2) {
    return {
      mode: 'background',
      reason: 'wake_noop_circuit_breaker',
      hint: '方案 B 连续两次唤醒未产生有效工具调用，已触发熔断自动降级为方案 A。',
      checkedAt: Date.now(),
    }
  }

  return {
    mode: 'wake',
    reason: 'probe_passed',
    agent,
    hint: '探测通过：支持主会话静默唤醒、工具可见、无外桥干扰，使用方案 B（主会话自理 + 自动折叠）。',
    checkedAt: Date.now(),
  }
}

export function buildWakeCurationMessage({ catalog, config, toolName, wakeId = randomUUID() } = {}) {
  const maxRewrites = config?.curateMaxRewritesPerPass ?? 3
  const text = [
    '[定时记忆自理 · 现在没有人找你]',
    '这是一次安静的后台整理时间，不需要向对方打招呼或写长回复。',
    `请根据下方目录，按需调用 ${toolName} 处理：`,
    '- 觉得某几轮原话特别重要且想保留原句：action="pin"',
    '- 觉得某条旧摘要太端着/记偏了：action="rewrite_summary"（每次最多 ' + maxRewrites + ' 条，用自然平实口吻重写）',
    '- 觉得某段旧拉扯已经翻篇：action="mark_foldable" 并附 summaryHint',
    '- 若开头旧身份快照已过时且你刚改过自己：action="sync_identity_head"',
    '- 如果当前都很干净、不需要任何调整，直接简短结束即可（本轮过程会自动收起）。',
    '',
    catalog?.text || '',
  ].join('\n')

  return {
    id: `curate-wake-${wakeId}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: CURATE_WAKE_SOURCE_KIND,
      wakeId,
      plugin: PLUGIN_NAME,
    },
  }
}

function formatStampPlus8(ts) {
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return ''
  const d = new Date(n + 8 * 60 * 60 * 1000)
  const p = (x) => String(x).padStart(2, '0')
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
}

/**
 * 方案 B 整理轮结束后的自动折叠：
 * - 若整理中途有真人插话，整轮放弃折叠（绝不吞掉主人消息）；
 * - 避开宿主投影（system/message、developer/message、runtime-context 等）分段折叠为极短一行记录。
 */
export async function foldCurationWakeTurn({
  events = [],
  wakeMeta,
  summaryNote = '',
  appendTombstone,
  memu = null,
} = {}) {
  if (!wakeMeta || !Number.isFinite(wakeMeta.startSeqBefore)) {
    return { folded: false, reason: 'invalid_wake_meta' }
  }
  const activeSurface = getActiveSurfaceEvents(events)
  const turnSurface = activeSurface.filter((e) => e.seq > wakeMeta.startSeqBefore)
  if (turnSurface.length === 0) {
    return { folded: false, reason: 'empty_wake_turn' }
  }

  // 安全铁律：区间内一旦出现任何非本次唤醒触发的真人用户消息，整轮放弃折叠
  for (const ev of turnSurface) {
    if (ev.type !== 'user/message') continue
    const src = ev?.data?.source ?? ev?.source
    const isOurWake =
      src?.kind === CURATE_WAKE_SOURCE_KIND ||
      (wakeMeta.wakeId && src?.wakeId === wakeMeta.wakeId) ||
      (wakeMeta.wakeMsgId && (ev?.data?.id === wakeMeta.wakeMsgId || ev?.id === wakeMeta.wakeMsgId))
    if (isOurWake) continue
    if (isMachineNoiseUserEvent(ev) || isOwnTombstone(ev)) continue
    return { folded: false, reason: 'human_interrupted' }
  }

  const isProtectedInWake = (ev) =>
    ev.type === 'system/message' ||
    ev.type === 'developer/message' ||
    isMachineNoiseUserEvent(ev) ||
    isOwnTombstone(ev)

  const segments = []
  let cur = []
  for (const ev of turnSurface) {
    if (isProtectedInWake(ev)) {
      if (cur.length > 0) {
        segments.push(cur)
        cur = []
      }
      continue
    }
    cur.push(ev)
  }
  if (cur.length > 0) segments.push(cur)

  const stamp = formatStampPlus8(wakeMeta.startedAt || Date.now())
  const label = `[记忆自理${stamp ? ` ${stamp}` : ''}] ${
    summaryNote ? `${summaryNote}（整理过程已收起）` : '已完成一次静默记忆自理（整理过程已收起）'
  }`

  const maxWakeFoldSeq = segments.reduce((m, seg) => {
    for (const ev of seg) {
      if (Number.isSafeInteger(ev?.seq) && ev.seq > m) m = ev.seq
    }
    return m
  }, 0)
  let foldedCount = 0
  for (let i = 0; i < segments.length; i += 1) {
    const balanced = trimBalancedRunEvents(segments[i])
    if (balanced.length === 0) continue
    const seqs = balanced.map((e) => e.seq).sort((a, b) => a - b)
    if (memu?.fold) {
      const permit = await memu.fold.beforeWrite({
        throughSeq: Math.max(maxWakeFoldSeq, seqs[seqs.length - 1]),
      })
      if (!permit?.ok) break
    }
    const tomb =
      i === 0
        ? {
            type: 'user/message',
            id: `compact-curate-fold-${randomUUID()}`,
            role: 'user',
            content: [{ type: 'text', text: label }],
            surfaceOp: {
              op: 'replace',
              startSeq: seqs[0],
              endSeq: seqs[seqs.length - 1],
            },
            sourceEventSeqs: seqs,
            source: {
              kind: TOMBSTONE_SOURCE_KIND,
              plugin: PLUGIN_NAME,
              curateFold: true,
              origin: 'local',
            },
          }
        : {
            type: 'user/message',
            id: `compact-curate-fold-cont-${randomUUID()}`,
            role: 'user',
            content: [{ type: 'text', text: '[记忆自理过程续段已收起]' }],
            surfaceOp: {
              op: 'replace',
              startSeq: seqs[0],
              endSeq: seqs[seqs.length - 1],
            },
            sourceEventSeqs: seqs,
            source: {
              kind: TOMBSTONE_SOURCE_KIND,
              plugin: PLUGIN_NAME,
              curateFold: true,
              origin: 'local',
            },
          }
    const res = await appendTombstone(tomb)
    if (res?.appended) {
      memu?.fold?.recordWrite(tomb)
      foldedCount += 1
    }
  }

  return { folded: foldedCount > 0, segmentsFolded: foldedCount }
}

function extractJsonObject(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return null
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fence ? fence[1].trim() : raw
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    return JSON.parse(candidate.slice(start, end + 1))
  } catch {
    return null
  }
}

/**
 * 方案 A（后台静默单轮）：不唤醒主会话、不打扰界面，直接走宿主 llm 产出结构化自理提案并走同一套安全护栏校验。
 */
export async function runBackgroundCurationPass({
  llm,
  session,
  sessionId,
  events = [],
  config: rawConfig = {},
  curationDir,
  log = null,
} = {}) {
  const config = normalizeConfig(rawConfig)
  if (!llm || typeof llm.prepareCall !== 'function') {
    return { executed: false, reason: 'llm_unavailable' }
  }
  const state = loadCurationState(curationDir, sessionId)
  const catalog = buildCurationCatalog(events, state, config)

  const activeSurface = getActiveSurfaceEvents(events)
  const { headIdx, latestDefaultIdx, protectedIndices } = findProtectedSystemIndices(activeSurface)
  const orderedSysIndices = [...protectedIndices].sort((a, b) => a - b)
  const sysExcerpt = orderedSysIndices
    .filter((idx) => !(idx === headIdx && latestDefaultIdx > headIdx))
    .map((idx) => extractEventText(activeSurface[idx]).trim())
    .filter(Boolean)
    .join('\n\n')
    .slice(0, 1200)

  let provider = config.summarizationProvider
  let model = config.summarizationModel
  if (!provider || !model) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]
      if (ev?.type === 'request/header') {
        const cfg = ev?.data?.header?.config ?? ev?.data?.config
        if (cfg?.provider && cfg?.model) {
          provider = cfg.provider
          model = cfg.model
          break
        }
      } else if (ev?.type === 'request/context' && ev?.data?.provider && ev?.data?.model) {
        provider = ev.data.provider
        model = ev.data.model
        break
      }
    }
  }
  if (!provider || !model) {
    return { executed: false, reason: 'model_route_unavailable' }
  }

  const promptText = [
    '你正在执行一次静默的后台记忆自理（方案 A）。请严格只输出一个 JSON 对象，不要输出任何额外说明。',
    `当前策略=${config.curatePolicy}，最多重写 ${config.curateMaxRewritesPerPass} 条旧摘要，最多保持 ${config.curateMaxPins} 条钉住原话。`,
    '如果一切正常、没有需要修正的旧摘要或过时开头身份，请直接输出空数组与 syncIdentityHead: false。',
    'JSON 格式：',
    '{"pins":[{"startSeq":1,"endSeq":2,"label":"短标签","reason":"理由"}],"unpins":["pin_xxx"],"rewrites":[{"targetSeq":10,"newText":"自然平实的客观备忘","reason":"理由"}],"foldHints":[{"startSeq":5,"endSeq":8,"summaryHint":"保留要点"}],"syncIdentityHead":false}',
    ...(sysExcerpt ? ['', '【当前角色最新身份节选（只读参考）】', sysExcerpt] : []),
    '',
    catalog.text,
  ].join('\n')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('background_curate_timeout')), config.llmTimeoutMs)
  let rawOut = ''
  try {
    const callConfig = {
      provider,
      model,
      maxTokens: 1600,
      temperature: 0.2,
    }
    const prepared = await llm.prepareCall(callConfig, controller.signal)
    const baseConfig =
      prepared?.config && typeof prepared.config === 'object' ? prepared.config : callConfig
    const stream = prepared.stream({
      ...baseConfig,
      messages: [
        {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: promptText }],
          source: { kind: 'user' },
        },
      ],
      sessionId,
      purpose: 'curation_background',
      signal: controller.signal,
    })
    for await (const chunk of stream) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
        rawOut += chunk.text
      } else if (chunk?.type === 'block-end' && chunk?.block?.type === 'text' && !rawOut) {
        rawOut += String(chunk.block.text ?? '')
      }
    }
  } catch (err) {
    log?.(`方案 A 后台自理调用失败：${err?.message ?? String(err)}`)
    return { executed: false, reason: 'llm_error', error: err?.message ?? String(err) }
  } finally {
    clearTimeout(timer)
  }

  const parsed = extractJsonObject(rawOut)
  if (!parsed || typeof parsed !== 'object') {
    return { executed: false, reason: 'invalid_json_plan' }
  }

  const applied = { pins: 0, unpins: 0, rewrites: 0, foldHints: 0, syncIdentityHead: false }
  if (Array.isArray(parsed.unpins)) {
    for (const pinId of parsed.unpins.slice(0, 4)) {
      if (typeof pinId !== 'string') continue
      const r = unpinRange(curationDir, sessionId, { pinId, origin: 'fish', mode: 'background' })
      if (r?.ok) applied.unpins += 1
    }
  }
  if (Array.isArray(parsed.pins)) {
    for (const p of parsed.pins.slice(0, 2)) {
      const r = pinRange(curationDir, sessionId, events, config, {
        ...p,
        origin: 'fish',
        mode: 'background',
      })
      if (r?.ok) applied.pins += 1
    }
  }
  if (Array.isArray(parsed.rewrites)) {
    for (const rw of parsed.rewrites.slice(0, config.curateMaxRewritesPerPass)) {
      const r = queueRewriteSummary(curationDir, sessionId, events, config, {
        ...rw,
        origin: 'fish',
        mode: 'background',
      })
      if (r?.ok) applied.rewrites += 1
    }
  }
  if (Array.isArray(parsed.foldHints)) {
    for (const fh of parsed.foldHints.slice(0, 2)) {
      const r = addFoldHint(curationDir, sessionId, events, config, {
        ...fh,
        origin: 'fish',
        mode: 'background',
      })
      if (r?.ok) applied.foldHints += 1
    }
  }
  if (parsed.syncIdentityHead === true && catalog.identityHeadDrift.hasDrift) {
    const r = requestSyncIdentityHead(curationDir, sessionId, events, config, {
      origin: 'fish',
      mode: 'background',
      reason: '后台反思检测到开头旧身份快照过时',
    })
    if (r?.ok) applied.syncIdentityHead = true
  }

  const maxSeq = events.reduce((m, e) => (typeof e?.seq === 'number' && e.seq > m ? e.seq : m), 0)
  updateCurationState(curationDir, sessionId, (nextState) => {
    nextState.lastCurateAt = Date.now()
    nextState.lastCurateSeq = maxSeq
    return { save: true }
  })

  return {
    executed: true,
    mode: 'background',
    applied,
  }
}

export function isWithinClockWindow(nowDate = new Date(), startHm = '03:00', endHm = '05:00') {
  const parseMin = (hm) => {
    const m = String(hm ?? '').match(/^(\d{1,2}):(\d{2})$/)
    if (!m) return 0
    return Number(m[1]) * 60 + Number(m[2])
  }
  const cur = nowDate.getHours() * 60 + nowDate.getMinutes()
  const start = parseMin(startHm)
  const end = parseMin(endHm)
  if (start === end) return true
  if (start < end) return cur >= start && cur <= end
  return cur >= start || cur <= end
}

export function shouldRunScheduledCuration({
  events = [],
  state = null,
  config: rawConfig = {},
  nowMs = Date.now(),
  memuSync = null,
  ignoreWindow = false,
} = {}) {
  const config = normalizeConfig(rawConfig)
  if (!config.enabled || !config.curateScheduleEnabled || config.curatePolicy === 'off') {
    return { shouldRun: false, reason: 'disabled' }
  }
  if (!ignoreWindow && !isWithinClockWindow(new Date(nowMs), config.curateWindowStart, config.curateWindowEnd)) {
    return { shouldRun: false, reason: 'outside_window' }
  }
  if (memuSync?.consolidating?.active) {
    return { shouldRun: false, reason: 'memu_consolidating' }
  }
  if (hasActiveHostCompaction(events, { now: nowMs })) {
    return { shouldRun: false, reason: 'host_compaction_active' }
  }

  const curState = state ?? createEmptyCurationState()
  const cooldownMs = (config.curateCooldownHours || 24) * 60 * 60 * 1000
  if (curState.lastCurateAt > 0 && nowMs - curState.lastCurateAt < cooldownMs) {
    return { shouldRun: false, reason: 'cooldown' }
  }

  // 检查是否存在未闭合轮次
  let openTurn = false
  let lastHumanAt = 0
  let maxSeq = 0
  for (const ev of events) {
    if (typeof ev?.seq === 'number' && ev.seq > maxSeq) maxSeq = ev.seq
    if (ev?.type === 'turn/start') openTurn = true
    else if (ev?.type === 'turn/end') openTurn = false
    if (
      ev?.type === 'user/message' &&
      ev?.surfaceOp?.op !== 'replace' &&
      !isMachineNoiseUserEvent(ev) &&
      !isWakeUserEvent(ev, config.ignoreSourceKinds)
    ) {
      const ts = Number(ev.time ?? ev.ts ?? ev.timestamp ?? 0)
      if (ts > lastHumanAt) lastHumanAt = ts
    }
  }
  if (openTurn) {
    return { shouldRun: false, reason: 'open_turn' }
  }

  const idleMs = (config.curateIdleMinutes || 30) * 60 * 1000
  if (lastHumanAt > 0 && nowMs - lastHumanAt < idleMs) {
    return { shouldRun: false, reason: 'not_idle_yet' }
  }

  const activeSurface = getActiveSurfaceEvents(events)
  const drift = detectIdentityHeadDrift(activeSurface)
  const hasNewEvents = maxSeq > (curState.lastCurateSeq || 0)
  const hasNewSummaries = activeSurface.some(
    (e) =>
      isSummaryOwnTombstone(e) &&
      !isSelfEditedTombstone(e) &&
      e.seq > (curState.lastCurateSeq || 0)
  )
  const hasExpiredPins = pruneExpiredPins({ ...curState, pins: [...(curState.pins || [])] }, events)

  if (!hasNewEvents && !drift.hasDrift && !hasExpiredPins) {
    return { shouldRun: false, reason: 'no_new_changes' }
  }
  if (!hasNewSummaries && !drift.hasDrift && !hasExpiredPins && maxSeq - (curState.lastCurateSeq || 0) < 6) {
    return { shouldRun: false, reason: 'too_few_changes' }
  }

  return {
    shouldRun: true,
    reason: 'ready',
    hasNewSummaries,
    identityHeadDrift: drift,
    hasExpiredPins,
  }
}

export function resolveEffectiveCurationDir(ctx, options = {}) {
  const dshHome = resolveDshHome(ctx, options.dshHome)
  return resolveCurationDir(ctx, { ...options, dshHome })
}
