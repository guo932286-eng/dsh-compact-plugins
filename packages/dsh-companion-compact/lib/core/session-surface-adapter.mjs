/**
 * session-surface-adapter.mjs —— 两段式 O(N_surface + K_tail) 宿主会话快路径适配器
 *
 * 针对真实 DSH 宿主 Session（暴露 session.surface?.nodes、session.eventAt(seq)、session.seq）：
 * 1. O(N_surface) 直取活跃表面节点，并对少量 drop 载体按 sourceEventSeqs 定点回查源事件；
 * 2. O(K_tail) 从 session.seq - 1 反向倒扫尾部 log-only 事件（turn/start、turn/end、
 *    compaction/start|end、request/context、request/header、assistant/message usage），
 *    避免每轮全量 clone/sort 数万条历史事件；
 * 3. 无原生 surface.nodes / eventAt 的测试桩或离线文件场景自动返回 null，由调用方透明回退全量路径。
 */

import { FAST_SURFACE_NODES_SYMBOL } from './event-model.mjs'
import { hasActiveHostCompaction, isDropCarrier, isDropTombstone, isOwnTombstone } from './rules.mjs'

function isSummaryTombstone(ev) {
  return isOwnTombstone(ev) && !isDropTombstone(ev)
}

const DEFAULT_MAX_TAIL_SCAN = 6000

export function supportsFastSessionSurface(session) {
  return Boolean(
    session &&
      typeof session.eventAt === 'function' &&
      Number.isInteger(session.seq) &&
      session.seq >= 0 &&
      Array.isArray(session.surface?.nodes)
  )
}

/**
 * 仿照宿主 dsh-compaction-basic，从 session.seq - 1 反向 O(1) 探测尾部控制状态。
 */
export function inspectLiveSessionFastState(session, maxScan = DEFAULT_MAX_TAIL_SCAN) {
  if (!supportsFastSessionSurface(session)) return null
  let openTurn = null
  let openTurnStartSeq = null
  let openTurnKnown = false
  let hasActiveCompaction = false
  let compactionKnown = false
  let latestEndSeedSeq = -1
  let contextWindow = 0
  let lastOwnCompactSeq = -1

  const floor = Math.max(0, session.seq - Math.max(200, maxScan))
  for (let seq = session.seq - 1; seq >= floor; seq -= 1) {
    let ev
    try {
      ev = session.eventAt(seq)
    } catch {
      break
    }
    if (!ev || typeof ev !== 'object') continue

    if (latestEndSeedSeq === -1 && ev.type === 'session/end-seed') {
      latestEndSeedSeq = ev.seq
    }
    if (!compactionKnown) {
      if (ev.type === 'compaction/start') {
        const afterSeed = latestEndSeedSeq === -1 || latestEndSeedSeq <= ev.seq
        hasActiveCompaction = afterSeed && hasActiveHostCompaction([ev])
        compactionKnown = true
      } else if (ev.type === 'compaction/end') {
        hasActiveCompaction = false
        compactionKnown = true
      }
    }
    if (!openTurnKnown) {
      if (ev.type === 'turn/start') {
        openTurn = Number.isFinite(ev?.data?.turn) ? ev.data.turn : 0
        openTurnStartSeq = ev.seq
        openTurnKnown = true
      } else if (ev.type === 'turn/end') {
        openTurn = null
        openTurnStartSeq = null
        openTurnKnown = true
      }
    }
    if (contextWindow === 0 && ev.type === 'request/context') {
      const cw = ev?.data?.contextWindow ?? ev?.contextWindow
      if (Number.isFinite(cw) && cw > 0) contextWindow = Math.round(cw)
    }
    if (lastOwnCompactSeq === -1 && isSummaryTombstone(ev)) {
      lastOwnCompactSeq = ev.seq
    }

    if (openTurnKnown && compactionKnown && contextWindow > 0 && lastOwnCompactSeq !== -1) {
      break
    }
  }

  // 若最近 6000 事件内无本插件摘要墓碑，全扫当前活跃 surface.nodes 取最大 seq（兼容非单调原位替换）
  if (lastOwnCompactSeq === -1 && Array.isArray(session.surface?.nodes)) {
    const nodes = session.surface.nodes
    for (let i = nodes.length - 1; i >= 0; i -= 1) {
      try {
        const ev = session.eventAt(nodes[i])
        if (ev && isSummaryTombstone(ev) && ev.seq > lastOwnCompactSeq) {
          lastOwnCompactSeq = ev.seq
        }
      } catch {
        // ignore
      }
    }
  }

  return {
    openTurn,
    openTurnStartSeq,
    inOpenTurn: openTurn !== null,
    hasActiveCompaction,
    contextWindow,
    lastOwnCompactSeq,
  }
}

/**
 * 构建两段式轻量事件视图（活跃 surface 节点 + drop 载体源事件 + 尾部 log-only 轮次/压力事件）。
 * 返回按 seq 升序去重的事件数组；若宿主不支持快路径返回 null。
 */
export function buildFastSessionEventView(session, options = {}) {
  if (!supportsFastSessionSurface(session)) return null
  const totalSeq = session.seq
  if (totalSeq === 0) return []

  const keepRecentTurns = Math.max(
    4,
    Number.isFinite(options?.keepRecentTurns) ? Math.floor(options.keepRecentTurns) : 8
  )
  const graceTurns =
    Number.isFinite(options?.contextPercentGraceTurns) && options.contextPercentGraceTurns > 0
      ? Math.floor(options.contextPercentGraceTurns)
      : 0
  const neededTurns =
    keepRecentTurns + Math.max(6, Number(options?.extraTurns || 12), graceTurns + 2)
  const maxTailScan = Math.max(
    1000,
    Number.isFinite(options?.maxTailScan) ? Math.floor(options.maxTailScan) : DEFAULT_MAX_TAIL_SCAN
  )

  const bySeq = new Map()
  const addEv = (ev) => {
    if (ev && typeof ev.seq === 'number' && !bySeq.has(ev.seq)) {
      bySeq.set(ev.seq, ev)
    }
  }

  // 第一段：O(N_surface) 读取全部活跃 surface 节点（并递归补齐 drop 载体源事件链）
  const nodes = session.surface.nodes
  const dropOriginSeqs = new Set()
  const collectDropOriginChain = (carrierEv, depth = 0) => {
    if (!carrierEv || depth > 16 || !Array.isArray(carrierEv.sourceEventSeqs)) return
    for (const srcSeq of carrierEv.sourceEventSeqs) {
      if (typeof srcSeq !== 'number' || srcSeq < 0 || srcSeq >= totalSeq) continue
      if (dropOriginSeqs.has(srcSeq)) continue
      try {
        const srcEv = session.eventAt(srcSeq)
        if (!srcEv || srcEv.type !== 'user/message') continue
        dropOriginSeqs.add(srcSeq)
        addEv(srcEv)
        if (isDropCarrier(srcEv)) {
          collectDropOriginChain(srcEv, depth + 1)
        }
      } catch {
        // 忽略越界
      }
    }
  }

  let minActiveSeq = totalSeq
  for (let i = 0; i < nodes.length; i += 1) {
    const seq = nodes[i]
    let ev
    try {
      ev = session.eventAt(seq)
    } catch {
      return null
    }
    if (!ev) return null
    addEv(ev)
    if (seq < minActiveSeq) minActiveSeq = seq
    if (isDropCarrier(ev)) {
      collectDropOriginChain(ev, 0)
    }
  }

  // 第二段：从 session.seq - 1 反向倒扫尾部 log-only 状态与近期轮次边界
  let turnEndsSeen = 0
  let seenContextWindow = false
  let seenCompactMarker = false
  let seenLastOwnCompact = false
  const scanFloor = Math.max(0, totalSeq - maxTailScan)

  for (let seq = totalSeq - 1; seq >= scanFloor; seq -= 1) {
    let ev
    try {
      ev = session.eventAt(seq)
    } catch {
      break
    }
    if (!ev) continue
    const t = ev.type
    if (
      t === 'turn/start' ||
      t === 'turn/end' ||
      t === 'request/context' ||
      t === 'request/header' ||
      t === 'compaction/start' ||
      t === 'compaction/end' ||
      t === 'session/end-seed' ||
      t === 'model/selection'
    ) {
      addEv(ev)
      if (t === 'turn/end') turnEndsSeen += 1
      if (t === 'request/context') {
        const cw = ev?.data?.contextWindow ?? ev?.contextWindow
        if (Number.isFinite(cw) && cw > 0) seenContextWindow = true
      }
      if (t === 'compaction/start' || t === 'compaction/end') seenCompactMarker = true
    } else if (t === 'assistant/message') {
      if (!seenLastOwnCompact || turnEndsSeen <= neededTurns) {
        addEv(ev)
      }
    } else if (isSummaryTombstone(ev)) {
      addEv(ev)
      seenLastOwnCompact = true
    }

    if (
      turnEndsSeen >= neededTurns &&
      seenContextWindow &&
      (seenLastOwnCompact || seq <= minActiveSeq) &&
      (seenCompactMarker || turnEndsSeen >= neededTurns + 4)
    ) {
      break
    }
  }

  if (!seenContextWindow && typeof session.requestContext === 'function') {
    try {
      const rc = session.requestContext()
      if (rc && Number.isFinite(rc.contextWindow) && rc.contextWindow > 0) {
        addEv({
          seq: Math.max(0, totalSeq - 1) + 0.0001,
          type: 'request/context',
          data: { contextWindow: rc.contextWindow },
          _synthetic: true,
        })
      }
    } catch {
      // 忽略
    }
  }

  const activeSet = new Set(nodes)
  const result = []
  for (const ev of bySeq.values()) {
    if (ev._synthetic) {
      result.push(ev)
      continue
    }
    if (ev.surfaceOp === undefined || activeSet.has(ev.seq)) {
      result.push(ev)
    } else if (dropOriginSeqs.has(ev.seq)) {
      // 保留 dropCarrier 源事件（供 indexDropCarrierOrigins 精准回溯原始 seq 与时间）
      result.push(ev)
    } else if (ev.type === 'assistant/message' && ev.surfaceOp === 'append') {
      result.push({
        seq: ev.seq,
        type: 'assistant/message',
        time: ev.time,
        data: ev.data?.usage ? { usage: ev.data.usage } : {},
      })
    }
  }

  result.sort((a, b) => a.seq - b.seq)
  // 附带宿主权威 surface.nodes 顺序（不可枚举），保证 getActiveSurfaceEvents 100% 与宿主一致、不乱序不丢节点
  Object.defineProperty(result, FAST_SURFACE_NODES_SYMBOL, {
    value: [...nodes],
    enumerable: false,
    configurable: true,
  })
  return result
}
