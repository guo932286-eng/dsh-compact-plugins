import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import zlib from 'node:zlib'

import { PRESET } from '../lib/contracts/preset.mjs'
import { getActiveSurfaceEvents } from '../lib/core/event-model.mjs'
import { inspectSessionSurface, planCompaction, recallRawEvents } from '../lib/core/planner.mjs'
import { planObservationMasking } from '../lib/core/observation-masking.mjs'
import { planPhoneSkillsStrip } from '../lib/core/phone-skills-cleaner.mjs'
import { inspectTailSurface } from '../lib/core/tail-hygiene.mjs'
import {
  buildFastSessionEventView,
  inspectLiveSessionFastState,
} from '../lib/core/session-surface-adapter.mjs'
import { loadConfig, saveConfig } from '../lib/storage/config.mjs'
import {
  clearZstdFrameIndexCache,
  getOrUpdateZstdFrameIndexSync,
  readZstdSeqRangeSync,
} from '../lib/storage/zstd-frame-index.mjs'
import {
  applyPendingCurationsForSession,
  loadCurationState,
  queueRewriteSummary,
  requestSyncIdentityHead,
} from '../lib/host/curation.mjs'
import { listSessions } from '../lib/host/sessions.mjs'
import {
  attachMemuService,
  computeDynamicMemuEmergencyPercent,
  createMemuLink,
  MEMU_COORDINATION_PROTOCOL,
  MEMU_COORDINATION_VERSION,
  resolveReservedCompletionTokensAsync,
} from '../lib/host/memu-coordination.mjs'
import {
  commitPendingCurationsOnTurnEnd,
  runColdArchiveForSession,
  runCompactionForSession,
  runCurationCycleForSession,
  runInTurnObservationMaskingForSession,
  runObservationMaskAndCleanForSession,
} from '../lib/application/runtime.mjs'
import { API_PREFIX, createHandler } from '../lib/application/web-api.mjs'
import { apply } from '../lib/index.js'

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeMockLiveSession(id, initialEvents, surfaceNodes, header = {}) {
  const SURFACE_TYPES = new Set([
    'system/message',
    'developer/message',
    'user/message',
    'assistant/message',
    'tool/result',
  ])
  const events = initialEvents.map((e) => ({
    ...e,
    ...(SURFACE_TYPES.has(e.type) && e.surfaceOp === undefined ? { surfaceOp: { op: 'append' } } : {}),
  }))
  const nodes = Array.isArray(surfaceNodes)
    ? [...surfaceNodes]
    : events.filter((e) => e.surfaceOp !== undefined).map((e) => e.seq)
  const session = {
    id,
    header: { id, workdir: '/tmp/test-ws', ...header },
    get seq() {
      return events.length > 0 ? events[events.length - 1].seq + 1 : 0
    },
    get events() {
      return events
    },
    surface: {
      get nodes() {
        return nodes
      },
    },
    eventAt(seq) {
      return events.find((e) => e.seq === seq) || null
    },
    append(typeOrBatch, data, opts = {}) {
      const items = Array.isArray(typeOrBatch) ? typeOrBatch : [[typeOrBatch, data, opts]]
      const appended = []
      for (const [type, d, o = {}] of items) {
        const nextSeq = session.seq
        const surfaceOp =
          typeof o.surfaceOp === 'object' && o.surfaceOp
            ? o.surfaceOp
            : o.surfaceOp === 'replace' && o.target
              ? { op: 'replace', startSeq: o.target.startSeq, endSeq: o.target.endSeq }
              : o.surfaceOp === 'append' || (!o.surfaceOp && SURFACE_TYPES.has(type))
                ? { op: 'append' }
                : undefined
        const ev = {
          seq: nextSeq,
          type,
          timestamp: new Date().toISOString(),
          data: d,
          ...(surfaceOp ? { surfaceOp } : {}),
        }
        events.push(ev)
        if (surfaceOp?.op === 'replace') {
          const startSeq = surfaceOp.startSeq
          const endSeq = surfaceOp.endSeq
          const idx = nodes.findIndex((s) => s >= startSeq && s <= endSeq)
          const filtered = nodes.filter((s) => s < startSeq || s > endSeq)
          nodes.length = 0
          if (idx >= 0) {
            filtered.splice(Math.min(idx, filtered.length), 0, nextSeq)
          } else {
            filtered.push(nextSeq)
          }
          nodes.push(...filtered)
        } else if (surfaceOp?.op === 'append') {
          nodes.push(nextSeq)
        }
        appended.push(ev)
      }
      return Array.isArray(typeOrBatch) ? appended : appended[0]
    },
  }
  return session
}

function makeMultiTurnEvents(turnCount = 6, bodyLen = 350) {
  const events = []
  let seq = 0
  events.push({ seq: seq++, type: 'system/message', data: { content: 'System prompt' } })
  for (let t = 0; t < turnCount; t += 1) {
    events.push({ seq: seq++, type: 'turn/start', data: { turn: t } })
    events.push({
      seq: seq++,
      type: 'user/message',
      data: {
        id: `u-${t}`,
        content: `第 ${t + 1} 轮重要对话内容：` + `讨论架构方案与实现细节第${t + 1}条。`.repeat(Math.ceil(bodyLen / 16)),
      },
    })
    events.push({
      seq: seq++,
      type: 'assistant/message',
      data: {
        id: `a-${t}`,
        content: `第 ${t + 1} 轮回复结论：` + `已确认方案并记录关键步骤第${t + 1}项。`.repeat(Math.ceil(bodyLen / 16)),
      },
    })
    events.push({ seq: seq++, type: 'turn/end', data: { turn: t } })
  }
  return events
}

test('Audit-P0-1: session-surface-adapter 快路径绝不重排或误删活 replace 节点，且完整保留 dropCarrier 源链', () => {
  const events = [
    { seq: 0, type: 'system/message', data: { content: 'sys' } },
    { seq: 1, type: 'user/message', data: { content: 'old u1' } },
    { seq: 2, type: 'assistant/message', data: { content: 'old a1' } },
    { seq: 3, type: 'user/message', data: { content: 'old u2' } },
    { seq: 4, type: 'assistant/message', data: { content: 'old a2' } },
    {
      seq: 5,
      type: 'user/message',
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 4 },
      data: {
        content: `[短期记忆摘要 seq 1-4 · 本地兜底]\n- 总结`,
        source: { kind: PRESET.tombstoneSourceKind, form: 'snapshot', fish: 'compact' },
        meta: { sourceEventSeqs: [1, 2, 3, 4] },
      },
    },
    { seq: 6, type: 'user/message', data: { content: [{ type: 'text', text: 'drop origin human text' }], source: { kind: 'user' } } },
    {
      seq: 7,
      type: 'user/message',
      surfaceOp: { op: 'replace', startSeq: 6, endSeq: 6 },
      sourceEventSeqs: [6],
      data: {
        content: [{ type: 'text', text: 'drop origin human text' }],
        source: { kind: 'user' },
      },
    },
    { seq: 8, type: 'user/message', data: { content: 'latest user msg' } },
  ]
  // 宿主权威活跃表面：0, 5, 7, 8（旧节点 1..4 与 6 已被替换，不在 surface.nodes 里）
  const session = makeMockLiveSession('sess-p0-1', events, [0, 5, 7, 8])

  // 使用正确参数名 maxTailScan，并构造 >1500 事件长会话验证跨下游 9 处入口不丢失 FAST_SURFACE_NODES_SYMBOL
  const view = buildFastSessionEventView(session, { maxTailScan: 1000 })
  assert.ok(Array.isArray(view), 'fast view should be built')

  const active = getActiveSurfaceEvents(view)
  assert.deepEqual(
    active.map((e) => e.seq),
    [0, 5, 7, 8],
    'getActiveSurfaceEvents 必须严格按宿主 surface.nodes 原序返回，绝不能误删 seq 5 或重排'
  )
  assert.ok(
    view.some((e) => e.seq === 6),
    'dropCarrier 指向的源事件 seq 6 必须保留在 fast view 中供回溯'
  )

  // 长会话（>1600 事件）真实触及 >=200 / >=1000 回退分支，并含历史 phone-skills + 大 tool/result
  const longEvents = [{ seq: 0, type: 'system/message', data: { content: 'sys' } }]
  for (let i = 1; i <= 1550; i += 1) {
    if (i === 15) {
      const oldSkills = 'PHONE_SKILL_DESC_'.repeat(30)
      longEvents.push({
        seq: i,
        type: 'user/message',
        data: {
          role: 'user',
          content: [{ type: 'text', text: `<system-reminder>\nThe following information describes your current session:\n\n${oldSkills}\n\n/tmp/ws\n</system-reminder>` }],
          source: {
            kind: 'runtime-context',
            sections: [
              { name: 'dsh-go:phone-skills', text: oldSkills },
              { name: 'cwd', text: '/tmp/ws' },
            ],
          },
        },
      })
    } else if (i === 16) {
      const newSkills = 'PHONE_SKILL_LATEST_'.repeat(30)
      longEvents.push({
        seq: i,
        type: 'user/message',
        data: {
          role: 'user',
          content: [{ type: 'text', text: `<system-reminder>\nThe following information describes your current session:\n\n${newSkills}\n\n/tmp/ws\n</system-reminder>` }],
          source: {
            kind: 'runtime-context',
            sections: [
              { name: 'dsh-go:phone-skills', text: newSkills },
              { name: 'cwd', text: '/tmp/ws' },
            ],
          },
        },
      })
    } else if (i === 40) {
      longEvents.push({
        seq: i,
        type: 'assistant/message',
        data: {
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'tc-long-40', name: 'read', arguments: { path: 'big.txt' } }],
        },
      })
    } else if (i === 41) {
      longEvents.push({
        seq: i,
        type: 'tool/result',
        data: {
          role: 'tool',
          toolCallId: 'tc-long-40',
          name: 'read',
          content: [{ type: 'text', text: 'BIG_TOOL_OUTPUT_'.repeat(200) }],
        },
      })
    } else {
      longEvents.push({
        seq: i,
        type: i % 2 === 1 ? 'user/message' : 'assistant/message',
        data: { content: i >= 11 && i <= 19 ? `早期第一段实质对话内容-${i}：`.repeat(12) : `msg-${i}` },
      })
    }
  }
  // 原位替换早期 [1..10]（墓碑 seq=1551 位于尾部但 surface.nodes 排在索引 1），及 [20..30]（seq=1552）
  longEvents.push({
    seq: 1551,
    type: 'user/message',
    surfaceOp: { op: 'replace', startSeq: 1, endSeq: 10 },
    data: {
      content: '[短期记忆摘要 seq 1-10 · 本地兜底]\n- 总结1',
      source: { kind: PRESET.tombstoneSourceKind, form: 'snapshot', fish: 'compact' },
      meta: { sourceEventSeqs: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] },
    },
  })
  longEvents.push({
    seq: 1552,
    type: 'user/message',
    surfaceOp: { op: 'replace', startSeq: 20, endSeq: 30 },
    data: {
      content: '[短期记忆摘要 seq 20-30 · 本地兜底]\n- 总结2',
      source: { kind: PRESET.tombstoneSourceKind, form: 'snapshot', fish: 'compact' },
      meta: { sourceEventSeqs: [20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30] },
    },
  })
  // 在末尾再补 250 条非墓碑事件，确保 seq 1551/1552 落在 maxScan=200 之外，真正触发 surface.nodes 补扫分支
  for (let i = 1553; i <= 1802; i += 1) {
    longEvents.push({
      seq: i,
      type: i % 2 === 1 ? 'user/message' : 'assistant/message',
      data: { content: `tail-${i}` },
    })
  }
  const longSurfaceNodes = [
    0,
    1551,
    ...Array.from({ length: 9 }, (_, k) => 11 + k),
    1552,
    ...Array.from({ length: 1550 - 30 }, (_, k) => 31 + k),
    ...Array.from({ length: 250 }, (_, k) => 1553 + k),
  ]
  const longSession = makeMockLiveSession('sess-p0-long', longEvents, longSurfaceNodes)
  const longView = buildFastSessionEventView(longSession, { maxTailScan: 1000 })
  const projectedSeqs = getActiveSurfaceEvents(longView).map((e) => e.seq)
  assert.deepEqual(
    projectedSeqs.slice(0, 15),
    longSurfaceNodes.slice(0, 15),
    '带 Symbol 的 fast view 必须严格保持宿主 surface.nodes 原位顺序（1551 在索引 1、1552 在索引 11）'
  )
  // 反证：剥离 Symbol 浅拷贝后 seq 1551 会错推至末尾（证明测试真依赖 FAST_SURFACE_NODES_SYMBOL）
  assert.notEqual(
    getActiveSurfaceEvents([...longView])[1].seq,
    1551,
    '剥离 Symbol 后朴素重放会乱序，证明下方测试真实覆盖了 Symbol 保留链路'
  )

  const inspected = inspectSessionSurface(longView, { thresholdChars: 1000, keepRecentTurns: 4 })
  assert.equal(inspected.metrics.activeNodes, longSurfaceNodes.length)
  // 验证第 10 处修复：inspectSessionSurface 内部调 planCompaction(events, ...) 保持 1551/1552 原位分隔，首段 candidateRun 在 [11..19] 而非把 11..1550 吞成一大段
  assert.ok(
    inspected.candidateRuns.length >= 2 && inspected.candidateRuns[0].endSeq < 20,
    `inspectSessionSurface 内部 planCompaction 必须保留 1551/1552 原位边界（首段 endSeq=${inspected.candidateRuns[0]?.endSeq}）`
  )
  assert.equal(inspectTailSurface(longView, { keepRecentTurns: 4 }).metrics.activeNodes, longSurfaceNodes.length)
  // 验证 planCompaction / planObservationMasking / planPhoneSkillsStrip 均真实命中 fast view
  assert.ok(planCompaction(longView, { thresholdChars: 1000, keepRecentTurns: 4 }).runs.length >= 2)
  assert.ok(
    planObservationMasking(longView, { keepRecentTurns: 4, observationMaskMinChars: 1200 }, { cutoffSurfaceIdx: 100 }).some(
      (it) => it.targetSeq === 41
    ),
    'planObservationMasking 必须真实命中 fast view 中的早期大 tool/result (seq 41)'
  )
  assert.ok(
    planPhoneSkillsStrip(longView).some((it) => it.targetSeq === 15),
    'planPhoneSkillsStrip 必须真实命中 fast view 中的历史 runtime-context (seq 15)'
  )

  // maxScan=200 漏过 seq 1551/1552 时，inspectLiveSessionFastState 必须全扫 surface.nodes 找到最大摘要墓碑 seq=1552
  const fastState = inspectLiveSessionFastState(longSession, 200)
  assert.equal(fastState.lastOwnCompactSeq, 1552)
})

test('Audit-P1-1: DSH v4 request/header.config.maxTokens + 异步 llm.resolveModelInfo + 窄窗 128k/32k 硬封顶', async () => {
  // 1) 真实 DSH v4 request/header 结构：ev.data.header.config.maxTokens
  const v4Reserved = await resolveReservedCompletionTokensAsync({
    events: [
      {
        seq: 1,
        type: 'request/header',
        data: {
          header: {
            provider: 'deepseek-official',
            model: 'deepseek-chat',
            config: { maxTokens: 32000 },
          },
        },
      },
    ],
    contextWindow: 200000,
  })
  assert.equal(v4Reserved, 32000)

  // 2) 无 header.config.maxTokens 时异步 await llm.resolveModelInfo(provider, model)
  let resolvedArgs = null
  const asyncReserved = await resolveReservedCompletionTokensAsync({
    events: [
      {
        seq: 2,
        type: 'request/header',
        data: { header: { provider: 'deepseek-official', model: 'deepseek-reasoner', config: {} } },
      },
    ],
    contextWindow: 200000,
    llm: {
      async resolveModelInfo(provider, model) {
        resolvedArgs = { provider, model }
        return { maxOutputTokens: 16384 }
      },
    },
  })
  assert.deepEqual(resolvedArgs, { provider: 'deepseek-official', model: 'deepseek-reasoner' })
  assert.equal(asyncReserved, 16384)

  // 3) 窄窗 128k / 32k（宿主 compaction-basic 阈值仅 23.8%）必须被 hardCap 压到 19% < 23.8%
  assert.equal(
    computeDynamicMemuEmergencyPercent({
      contextWindow: 128000,
      reservedCompletionTokens: 32000,
      thresholdContextPercent: 18,
    }),
    19
  )
  // 常规窗口表保持不变
  assert.equal(
    computeDynamicMemuEmergencyPercent({ contextWindow: 131072, reservedCompletionTokens: 16384, thresholdContextPercent: 18 }),
    33
  )
  assert.equal(
    computeDynamicMemuEmergencyPercent({ contextWindow: 200000, reservedCompletionTokens: 16384, thresholdContextPercent: 18 }),
    51
  )
  assert.equal(
    computeDynamicMemuEmergencyPercent({ contextWindow: 200000, reservedCompletionTokens: 32768, thresholdContextPercent: 18 }),
    42
  )
  // 4) 200k / 64k 模型（宿主线 35.23%）不得被 25% 封顶误算为 38%，放宽至 50% 封顶后准确落到 31% < 35.23%
  assert.equal(
    computeDynamicMemuEmergencyPercent({
      contextWindow: 200000,
      reservedCompletionTokens: 64000,
      thresholdContextPercent: 25,
    }),
    31
  )
  assert.equal(
    computeDynamicMemuEmergencyPercent({ contextWindow: 1000000, reservedCompletionTokens: 32768, thresholdContextPercent: 18 }),
    70
  )
})

test('Audit-P1-2: 并发摘要三项修复（anchored 串行递进 / memuStop 短路 / callerSignal 中途取消绝不写兜底墓碑）', async () => {
  const tmp = mkTmp('m4-p1-2-')
  try {
    const configPath = path.join(tmp, 'config.json')

    // (a) anchoredSummaryEnabled: true 时强制串行，并将第 1 段新锚定摘要链入第 2 段 prompt
    {
      saveConfig(
        {
          enabled: true,
          autoCompact: true,
          useLlm: true,
          anchoredSummaryEnabled: true,
          thresholdChars: 500,
          minBatchChars: 100,
          minBatchTurns: 1,
          keepRecentTurns: 1,
          maxRunsPerTurn: 2,
          memuCoordination: 'off',
        },
        configPath
      )
      const events = makeMultiTurnEvents(8, 2200)
      // 在第 3 轮与第 4 轮之间插入不可跨过的 system/message，确保稳定切出 2 个独立摘要段
      const midIdx = events.findIndex((e) => e.type === 'turn/start' && e.data?.turn === 3)
      events.splice(midIdx, 0, { seq: 0, type: 'system/message', data: { content: 'Mid-session boundary' } })
      events.forEach((e, idx) => { e.seq = idx })
      const session = makeMockLiveSession('sess-anchor-chain', events)
      let inFlight = 0
      let maxInFlight = 0
      const capturedPrompts = []
      const ctx = {
        sessions: new Map([[session.id, session]]),
        llm: {
          async createChat() {
            return {}
          },
        },
      }
      const res = await runCompactionForSession(ctx, session, {
        configPath,
        dshHome: tmp,
        manualTrigger: true,
        summarizer: async ({ run }) => {
          inFlight += 1
          if (inFlight > maxInFlight) maxInFlight = inFlight
          try {
            await new Promise((r) => setTimeout(r, 15))
            capturedPrompts.push(String(run.priorAnchorText || ''))
            return {
              text: `## 当前目标\n阶段${capturedPrompts.length}唯一标记-ANCHOR_${capturedPrompts.length}\n## 进展\n完成第${capturedPrompts.length}批核心讨论并达成架构共识。`,
            }
          } finally {
            inFlight -= 1
          }
        },
      })
      assert.equal(res.executed, true)
      assert.ok((res.tombstones?.length ?? 0) >= 2, `expected >= 2 anchored runs, got ${res.tombstones?.length}`)
      assert.equal(maxInFlight, 1, 'anchoredSummaryEnabled=true 必须串行执行（maxInFlight=1）')
      assert.ok(
        capturedPrompts[1].includes('ANCHOR_1'),
        `第 2 段 priorAnchorText 必须包含第 1 段新生成的锚定摘要，实际: ${capturedPrompts[1]}`
      )
    }

    // (b) memuStop 在真实 >=4 段写循环首段被 beginExternalCompaction 拒绝时立即短路，且首次 LLM 并发波次前不提前空占租约
    {
      saveConfig(
        {
          enabled: true,
          autoCompact: true,
          targetMode: 'all',
          useLlm: true,
          anchoredSummaryEnabled: false,
          thresholdChars: 500,
          minBatchChars: 100,
          minBatchTurns: 1,
          keepRecentTurns: 1,
          maxRunsPerTurn: 4,
          memuCoordination: 'auto',
          memuRespectCursor: false,
        },
        configPath
      )
      const events = makeMultiTurnEvents(20, 2400)
      for (const splitTurn of [3, 6, 9, 12]) {
        const idx = events.findIndex((e) => e.type === 'turn/start' && e.data?.turn === splitTurn)
        if (idx > 0) {
          events.splice(idx, 0, {
            seq: 0,
            type: 'user/message',
            surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
            data: {
              content: `[短期记忆摘要 seq 0-0 · 模型]\n- 已有阶段摘要分隔点 ${splitTurn}，保留独立边界。`,
              source: { kind: PRESET.tombstoneSourceKind, form: 'snapshot', fish: 'compact' },
            },
          })
        }
      }
      events.forEach((e, idx) => { e.seq = idx })
      const session = makeMockLiveSession('sess-memu-stop', events)
      const memuLink = createMemuLink()
      let beginCalls = 0
      let beginOpts = null
      let llmCalls = 0
      let beginDuringLlm = false
      attachMemuService(memuLink, {
        protocol: MEMU_COORDINATION_PROTOCOL,
        version: MEMU_COORDINATION_VERSION,
        getSessionSyncState: () => ({
          bound: true,
          checkedThroughSeq: 999,
          pendingThroughSeq: null,
          consolidating: { active: false },
          consolidationFork: false,
        }),
        beginExternalCompaction: (_sid, opts) => {
          beginCalls += 1
          beginOpts = opts
          return { ok: false, reasonCode: 'busy' }
        },
        commitExternalCompaction: () => ({ ok: true }),
        abortExternalCompaction: () => ({ ok: true }),
      })
      const ctx = { sessions: new Map([[session.id, session]]) }
      const res = await runCompactionForSession(ctx, session, {
        configPath,
        dshHome: tmp,
        memuLink,
        manualTrigger: true,
        summarizer: async () => {
          if (beginCalls > 0) beginDuringLlm = true
          llmCalls += 1
          return { text: '- 摘要内容足够长以通过质检校验并保留核心上下文信息。' }
        },
      })
      assert.equal(res.tombstones?.length ?? 0, 0)
      assert.ok((res.plan?.runs?.length ?? 0) >= 4, `必须切出 >=4 段以覆盖多波并发，实际=${res.plan?.runs?.length}`)
      assert.equal(llmCalls, 4, `maxRunsPerTurn=4 应完成 2 波共 4 路并发摘要，实际 llmCalls=${llmCalls}`)
      assert.equal(beginDuringLlm, false, 'LLM 并发生成阶段不得提前预占租约')
      assert.equal(beginCalls, 1, '写前 beginExternalCompaction 拒绝后必须立即短路，不得反复申请')
      const maxRun4End = Math.max(...res.plan.runs.slice(0, 4).map((r) => r.displayEndSeq ?? r.endSeq))
      assert.equal(
        beginOpts?.throughSeq,
        maxRun4End,
        `多段写入首次申请许可的 throughSeq 必须覆盖整批最大 endSeq (${maxRun4End})，实际=${beginOpts?.throughSeq}`
      )
      assert.equal(res.reason, 'memu_busy')
    }

    // (c) callerSignal 在 LLM 摘要途中 abort 时，绝不退回本地兜底写入墓碑
    {
      saveConfig(
        {
          enabled: true,
          autoCompact: true,
          useLlm: true,
          thresholdChars: 500,
          minBatchChars: 100,
          minBatchTurns: 1,
          keepRecentTurns: 1,
          maxRunsPerTurn: 2,
          memuCoordination: 'off',
        },
        configPath
      )
      const events = makeMultiTurnEvents(6, 1500)
      const beforeLen = events.length
      const session = makeMockLiveSession('sess-abort-midflight', events)
      const ac = new AbortController()
      const ctx = { sessions: new Map([[session.id, session]]) }
      const res = await runCompactionForSession(ctx, session, {
        configPath,
        dshHome: tmp,
        manualTrigger: true,
        signal: ac.signal,
        summarizer: async () => {
          ac.abort(new Error('user cancelled'))
          throw new Error('aborted')
        },
      })
      assert.equal(res.executed, false)
      assert.equal(res.tombstones?.length ?? 0, 0)
      assert.equal(res.reason, 'aborted')
      assert.equal(session.events.length, beforeLen, '中途取消绝不能向会话写入任何兜底墓碑')
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('Audit-P1-3: 单条工具 recall 默认 12k 无损保代码块/JSON/换行且仍脱敏，Web /session/recall 不走快路径', async () => {
  const codeBlock = [
    '```js',
    'export function demo() {',
    '  const payload = { "type": "tool_use", "ok": true }',
    '  return payload',
    '}',
    '```',
  ].join('\n')
  const fakeSecret = 'sk-' + 'AbCdEfGhIjKlMnOpQrStUvWxYz123456'
  const bigBody =
    codeBlock +
    '\n' +
    `API_TOKEN=${fakeSecret}\n` +
    Array.from({ length: 140 }, (_, i) => `line-${i}: ${'payload_data_0123456789_'.repeat(3)}`).join('\n')
  assert.ok(bigBody.length > 9000, 'fixture body should exceed 9000 chars')

  const events = [
    { seq: 0, type: 'user/message', surfaceOp: 'append', data: { content: 'read big file' } },
    {
      seq: 1,
      type: 'tool/result',
      surfaceOp: 'append',
      data: { name: 'read_file', content: bigBody },
    },
  ]

  // 不显式传 maxChars：单条工具定点回查必须触发 12,000 字上限，不能被 6,000 死代码截断
  const recalled = recallRawEvents(events, { startSeq: 1, endSeq: 1, includeTools: true })
  assert.equal(recalled.ok, true)
  assert.ok(recalled.text.length > 8000, `expected >8000 chars lossless recall, got ${recalled.text.length}`)
  assert.ok(recalled.text.includes('```js\nexport function demo()'), '必须无损保留代码块与换行')
  assert.ok(recalled.text.includes('"type": "tool_use"'), '必须无损保留 JSON "type": 字段')
  assert.ok(!recalled.text.includes(fakeSecret), '无损回查仍必须脱敏敏感密钥')

  // Web /session/recall 必须传 preferFastSurface: false，确保能回查不在 surface.nodes 里且超尾窗的早期原话
  const tmp = mkTmp('m4-web-recall-')
  try {
    const configPath = path.join(tmp, 'config.json')
    saveConfig({ enabled: true, targetMode: 'all' }, configPath)
    const oldEvents = [
      { seq: 0, type: 'system/message', data: { content: 'sys' } },
      { seq: 1, type: 'user/message', data: { content: 'VERY_OLD_UNIQUE_MARKER_SEQ_1' } },
      {
        seq: 2,
        type: 'user/message',
        surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
        sourceEventSeqs: [1],
        data: {
          content: '[短期记忆摘要 seq 1-1 · 本地兜底]\n- 已折',
          source: { kind: PRESET.tombstoneSourceKind, form: 'snapshot', fish: 'compact' },
        },
      },
    ]
    // 构造 seq > 1500 的长会话，只有 preferFastSurface: false 才能读回已被替换的 seq 1
    for (let s = 3; s <= 1605; s += 1) {
      oldEvents.push({ seq: s, type: 'turn/end', data: { turn: s } })
    }
    oldEvents.push({ seq: 1606, type: 'user/message', data: { content: 'recent' } })
    const session = makeMockLiveSession('sess-web-recall', oldEvents, [0, 2, 1606])
    const ctx = {
      sessions: new Map([[session.id, session]]),
      connection: { admit: () => ({ peer: { id: 'test-peer', disposed: false } }) },
    }
    const handler = createHandler(ctx, { configPath, dshHome: tmp })
    const req = {
      method: 'GET',
      url: `${API_PREFIX}/session/recall?sessionId=${encodeURIComponent(session.id)}&startSeq=1&endSeq=1&includeTools=false`,
      headers: { host: '127.0.0.1:3000' },
    }
    let statusCode = 0
    let respText = ''
    const res = {
      writeHead(code) {
        statusCode = code
      },
      end(chunk = '') {
        respText += String(chunk)
      },
    }
    await handler(req, res)
    assert.equal(statusCode, 200)
    const resp = JSON.parse(respText)
    assert.equal(resp.ok, true)
    const recalledText = String(resp.data?.text || resp.text || resp.content || '')
    assert.ok(
      recalledText.includes('VERY_OLD_UNIQUE_MARKER_SEQ_1'),
      `Web /session/recall 必须绕过 fastSurface 读取完整原始事件，实际返回: ${respText.slice(0, 300)}`
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('Audit-P1-4: saveConfig 切档位自动同步 anchoredSummaryEnabled，显式覆盖优先', () => {
  const tmp = mkTmp('m4-p1-4-')
  try {
    const configPath = path.join(tmp, 'config.json')
    if (PRESET.supportProfiles) {
      // 先落盘普通配置（anchoredSummaryEnabled 默认 false）
      const c1 = saveConfig({ debug: false }, configPath)
      assert.equal(c1.compactProfile, 'hybrid')
      assert.equal(c1.anchoredSummaryEnabled, false)

      // 切到 work 档位且未显式指定 anchoredSummaryEnabled -> 自动开启 true
      const c2 = saveConfig({ compactProfile: 'work' }, configPath)
      assert.equal(c2.compactProfile, 'work')
      assert.equal(c2.anchoredSummaryEnabled, true)

      // 切回 hybrid -> 自动关闭 false
      const c3 = saveConfig({ compactProfile: 'hybrid' }, configPath)
      assert.equal(c3.anchoredSummaryEnabled, false)

      // 切到 work 但显式关闭 -> 尊重显式值 false
      const c4 = saveConfig({ compactProfile: 'work', anchoredSummaryEnabled: false }, configPath)
      assert.equal(c4.compactProfile, 'work')
      assert.equal(c4.anchoredSummaryEnabled, false)
    } else {
      const c1 = saveConfig({ anchoredSummaryEnabled: true }, configPath)
      assert.equal(c1.anchoredSummaryEnabled, true)
      const c2 = saveConfig({ debug: false }, configPath)
      assert.equal(c2.anchoredSummaryEnabled, true)
      assert.equal(loadConfig(configPath).anchoredSummaryEnabled, true)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('Audit-P1-5: zstd-frame-index 跨帧折行 / 损坏中间帧断界隔离 / 同毫秒等长原地覆写失效', () => {
  if (typeof zlib.zstdCompressSync !== 'function') return
  const tmp = mkTmp('m4-zstd-idx-')
  try {
    clearZstdFrameIndexCache()

    // (a) 跨帧折行：Frame 0 末尾只写了半行 '{"seq":2'（无换行），Frame 1 补齐后半行
    {
      const fp = path.join(tmp, 'split-line.jsonl.zstd')
      const f0 = zlib.zstdCompressSync(
        Buffer.from('{"seq":1,"type":"user/message","data":{"content":"one"}}\n{"seq":2', 'utf8')
      )
      const f1 = zlib.zstdCompressSync(
        Buffer.from(',"type":"user/message","data":{"content":"two-across-frames"}}\n', 'utf8')
      )
      fs.writeFileSync(fp, Buffer.concat([f0, f1]))
      const hit = readZstdSeqRangeSync(fp, 2, 2)
      assert.equal(hit.length, 1)
      assert.equal(hit[0].seq, 2)
      assert.equal(hit[0].data.content, 'two-across-frames')
    }

    // (b) 损坏中间帧：Frame 0 末尾带半截垃圾 '{"broken', Frame 1 为损坏的合法头部 zstd 帧，Frame 2 是合法 seq 3
    {
      const fp = path.join(tmp, 'corrupt-mid.jsonl.zstd')
      const f0 = zlib.zstdCompressSync(
        Buffer.from('{"seq":1,"type":"user/message","data":{"content":"ok1"}}\n{"broken_prefix', 'utf8')
      )
      // 构造一帧结构可扫描但压缩载荷损坏的 zstd 帧（触发 decompressSingleFrameSync throw）
      const f1Good = zlib.zstdCompressSync(
        Buffer.from('{"seq":2,"type":"user/message","data":{"content":"' + 'X'.repeat(200) + '"}}\n', 'utf8')
      )
      const f1Corrupt = Buffer.from(f1Good)
      // 篡改最后几个载荷字节（非头/块头），令帧边界扫描通过但解压抛错
      f1Corrupt[f1Corrupt.length - 1] ^= 0xff
      f1Corrupt[f1Corrupt.length - 2] ^= 0xff
      const f2 = zlib.zstdCompressSync(
        Buffer.from('{"seq":3,"type":"user/message","data":{"content":"ok3-clean"}}\n', 'utf8')
      )
      fs.writeFileSync(fp, Buffer.concat([f0, f1Corrupt, f2]))
      const hit = readZstdSeqRangeSync(fp, 1, 3)
      assert.ok(
        hit.some((e) => e.seq === 3 && e.data.content === 'ok3-clean'),
        `损坏中间帧不能把前帧 leftover 污染到 seq 3，实际读到: ${JSON.stringify(hit)}`
      )
    }

    // (c) 同毫秒等长原地覆写：缓存不得命中旧内容
    {
      const fp = path.join(tmp, 'same-ms-overwrite.jsonl.zstd')
      const makeRawZstd = (tag) =>
        zlib.zstdCompressSync(
          Buffer.from(`{"seq":1,"type":"user/message","data":{"content":"${tag}"}}\n`, 'utf8')
        )
      const b1 = makeRawZstd('AAAA_1111')
      const b2 = makeRawZstd('BBBB_2222')
      // 尽量保证完全同长度原地覆写
      fs.writeFileSync(fp, b1)
      const r1 = readZstdSeqRangeSync(fp, 1, 1)
      assert.equal(r1[0].data.content, 'AAAA_1111')

      // 立刻同毫秒覆写为 b2
      const fd = fs.openSync(fp, 'r+')
      try {
        fs.ftruncateSync(fd, 0)
        fs.writeSync(fd, b2, 0, b2.length, 0)
      } finally {
        fs.closeSync(fd)
      }
      const r2 = readZstdSeqRangeSync(fp, 1, 1)
      assert.equal(r2[0].data.content, 'BBBB_2222', '同毫秒原地覆写绝不能返回过期缓存')
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('Audit-P2: memu-fork-* 手动/遮蔽全入口拦截 + curation beforeWrite 拒写零丢队 + request/failure 少轮大载荷恢复', async () => {
  const tmp = mkTmp('m4-p2-')
  try {
    const configPath = path.join(tmp, 'config.json')
    saveConfig(
      {
        enabled: true,
        autoCompact: true,
        targetMode: 'all',
        thresholdChars: 200,
        minBatchChars: 100,
        minBatchTurns: 1,
        keepRecentTurns: 8,
        observationMaskingEnabled: true,
        observationMaskMinChars: 200,
        memuCoordination: 'off',
      },
      configPath
    )

    // 1) memu-fork-*（通过 header.agentPreset 识别）在 manualTrigger 与 runObservationMaskAndCleanForSession 均被拦截
    {
      const events = makeMultiTurnEvents(4, 400)
      const forkSession = makeMockLiveSession('opaque-fork-sid', events, null, {
        agentPreset: 'memu-fork-consolidator',
      })
      const ctx = { sessions: new Map([[forkSession.id, forkSession]]) }
      const r1 = await runCompactionForSession(ctx, forkSession, {
        configPath,
        dshHome: tmp,
        manualTrigger: true,
      })
      assert.equal(r1.executed, false)
      assert.equal(r1.reason, 'memu_internal_session')

      const r2 = await runObservationMaskAndCleanForSession(ctx, forkSession, {
        configPath,
        dshHome: tmp,
        force: true,
        keepRecentTurns: 0,
      })
      assert.equal(r2.executed, false)
      assert.equal(r2.reason, 'memu_internal_session')
    }

    // 2) curation beforeWrite() 拒写时，剩余所有 readyRewrites 必须完整退回队列
    {
      const curDir = path.join(tmp, 'curations')
      const evs = [
        { seq: 0, type: 'user/message', data: { content: 'raw 0' } },
        {
          seq: 1,
          type: 'user/message',
          surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
          sourceEventSeqs: [0],
          data: {
            content: '[短期记忆摘要 seq 0-0 · 本地兜底]\n- 一',
            source: { kind: PRESET.tombstoneSourceKind, form: 'snapshot', fish: 'compact' },
          },
        },
        { seq: 2, type: 'user/message', data: { content: 'raw 2' } },
        {
          seq: 3,
          type: 'user/message',
          surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
          sourceEventSeqs: [2],
          data: {
            content: '[短期记忆摘要 seq 2-2 · 本地兜底]\n- 二',
            source: { kind: PRESET.tombstoneSourceKind, form: 'snapshot', fish: 'compact' },
          },
        },
      ]
      const session = makeMockLiveSession('sess-cur-requeue', evs, [1, 3])
      const curCfg = { curatePolicy: 'auto', curateMaxRewritesPerPass: 3 }
      const q1 = queueRewriteSummary(curDir, session.id, session.events, curCfg, {
        targetSeq: 1,
        newText: '- 新一摘要内容足够完整',
      })
      const q2 = queueRewriteSummary(curDir, session.id, session.events, curCfg, {
        targetSeq: 3,
        newText: '- 新二摘要内容足够完整',
      })
      assert.equal(q1.ok, true)
      assert.equal(q2.ok, true)

      let written = 0
      const fakeAppend = (tombstone) => {
        written += 1
        return { appended: true, seq: 100 + written, tombstone }
      }

      const denied = await applyPendingCurationsForSession({
        session,
        sessionId: session.id,
        events: session.events,
        config: curCfg,
        curationDir: curDir,
        appendTombstone: fakeAppend,
        memu: { fold: { beforeWrite: async () => ({ ok: false, reason: 'busy' }) } },
      })
      assert.equal(denied.rewritesApplied, 0)
      assert.equal(written, 0)

      // 下一次允许写入时，两条改写都必须还在队列中并全部落盘
      const allowed = await applyPendingCurationsForSession({
        session,
        sessionId: session.id,
        events: session.events,
        config: curCfg,
        curationDir: curDir,
        appendTombstone: fakeAppend,
        memu: { fold: { beforeWrite: async () => ({ ok: true }), recordWrite: () => {} } },
      })
      assert.equal(allowed.rewritesApplied, 2, 'beforeWrite 拒写后 2 条改写必须全部完好退回队列')
      assert.equal(written, 2)
    }

    // 3) onAgentRequestFailure 面对仅 2 轮但含超大 tool/result 的超窗报错，必须能成功遮蔽/恢复而非卡死于 insufficient_turns
    {
      const events = [
        { seq: 0, type: 'system/message', data: { content: 'sys' } },
        { seq: 1, type: 'turn/start', data: { turn: 0 } },
        { seq: 2, type: 'user/message', data: { content: 'analyze huge log' } },
        {
          seq: 3,
          type: 'tool/result',
          data: { name: 'read_file', content: 'HUGE_LOG_LINE\n'.repeat(400) },
        },
        { seq: 4, type: 'assistant/message', data: { content: 'done reading' } },
        { seq: 5, type: 'turn/end', data: { turn: 0 } },
        { seq: 6, type: 'turn/start', data: { turn: 1 } },
        { seq: 7, type: 'user/message', data: { content: 'next step' } },
        { seq: 8, type: 'assistant/message', data: { content: 'ok' } },
        { seq: 9, type: 'turn/end', data: { turn: 1 } },
      ]
      const session = makeMockLiveSession('sess-fail-overflow', events)
      const listeners = new Map()
      const ctx = {
        sessions: new Map([[session.id, session]]),
        on(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, [])
          listeners.get(ev).push(fn)
          return () => {}
        },
        inject() {},
      }
      apply(ctx, { configPath, dshHome: tmp, disableCurationScheduler: true })
      const handlers = listeners.get('agent/request-error') || []
      assert.ok(handlers.length > 0, 'should register agent/request-error listener')
      const decision = await handlers[0](
        {
          agent: { id: session.id, session },
          attemptId: 'att-overflow-1',
          failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'maximum context length exceeded' },
          signal: { aborted: false },
        },
        async () => ({ kind: 'fail' })
      )
      assert.equal(decision?.kind, 'retry', '2 轮大工具载荷超窗失败后必须触发紧急观察遮蔽或 keepRecentTurns=0 兜底恢复并返回 retry')
      assert.ok(
        session.events.length > events.length,
        '2 轮大工具载荷超窗失败后必须写入遮蔽或紧急压缩事件'
      )
    }

    // 4) 第二轮盲审 P1-1：爆窗自救绝不越权改写排除会话/subagent，且单轮（1 open turn）大工具链爆窗能回落步间观察遮蔽自救
    {
      saveConfig(
        {
          enabled: true,
          autoCompact: true,
          targetMode: 'all',
          observationMaskingEnabled: true,
          excludeSessionIds: ['sess-excluded-overflow'],
        },
        configPath
      )
      const excludedEvents = [
        { seq: 0, type: 'system/message', data: { content: 'sys' } },
        { seq: 1, type: 'turn/start', data: { turn: 0 } },
        { seq: 2, type: 'user/message', data: { content: 'huge' } },
        { seq: 3, type: 'tool/result', data: { name: 'read_file', content: 'EXCLUDED_'.repeat(600) } },
      ]
      const excludedSession = makeMockLiveSession('sess-excluded-overflow', excludedEvents)
      const subagentSession = makeMockLiveSession('sess-subagent-overflow', excludedEvents, undefined, {
        origin: 'subagent',
      })
      const singleTurnEvents = [
        { seq: 0, type: 'system/message', data: { content: 'sys' } },
        { seq: 1, type: 'turn/start', data: { turn: 0 } },
        { seq: 2, type: 'user/message', data: { content: [{ type: 'text', text: 'analyze single open turn' }] } },
        {
          seq: 3,
          type: 'assistant/message',
          data: {
            turn: 0,
            step: 1,
            role: 'assistant',
            content: [{ type: 'tool-call', id: 'tc-single-1', name: 'read_file', arguments: { path: 'a.log' } }],
          },
        },
        {
          seq: 4,
          type: 'tool/result',
          data: {
            turn: 0,
            step: 9,
            role: 'tool',
            toolCallId: 'tc-single-1',
            name: 'read_file',
            content: [{ type: 'text', text: 'SINGLE_TURN_LOG\n'.repeat(300) }],
          },
        },
        {
          seq: 5,
          type: 'assistant/message',
          data: { turn: 0, step: 2, role: 'assistant', content: [{ type: 'text', text: 'step 2' }] },
        },
      ]
      const singleTurnSession = makeMockLiveSession('sess-single-turn-overflow', singleTurnEvents)
      const listeners = new Map()
      const ctx = {
        sessions: new Map([
          [excludedSession.id, excludedSession],
          [subagentSession.id, subagentSession],
          [singleTurnSession.id, singleTurnSession],
        ]),
        on(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, [])
          listeners.get(ev).push(fn)
          return () => {}
        },
        inject() {},
      }
      apply(ctx, { configPath, dshHome: tmp, disableCurationScheduler: true })
      const handler = (listeners.get('agent/request-error') || [])[0]
      assert.ok(handler)

      const dExcluded = await handler(
        { agent: { id: excludedSession.id, session: excludedSession }, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal: { aborted: false } },
        async () => ({ kind: 'fail' })
      )
      assert.equal(dExcluded?.kind, 'fail', '排除会话绝不允许爆窗自救越权改写')
      assert.equal(excludedSession.events.length, excludedEvents.length)

      const dSub = await handler(
        { agent: { id: subagentSession.id, session: subagentSession }, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal: { aborted: false } },
        async () => ({ kind: 'fail' })
      )
      assert.equal(dSub?.kind, 'fail', '未入白名单的 subagent 绝不允许爆窗自救越权改写')
      assert.equal(subagentSession.events.length, excludedEvents.length)

      const dSingle = await handler(
        { agent: { id: singleTurnSession.id, session: singleTurnSession }, failure: { code: 'CONTEXT_WINDOW_EXCEEDED' }, signal: { aborted: false } },
        async () => ({ kind: 'fail' })
      )
      assert.equal(dSingle?.kind, 'retry', '单轮 open turn 爆窗必须回落步间 0-Token 观察遮蔽并返回 retry')
      assert.ok(singleTurnSession.events.length > singleTurnEvents.length)
    }

    // 5) 第二轮盲审 P1-2：listSessions 拦截无前缀 UUID + agentPreset=memu-fork-*，且 runtime 4 入口直拦
    {
      const forkUuid = 'session-11111111-2222-3333-4444-555555555555'
      const fakeCtx = {
        get: (name) => {
          if (name === 'sessionQuery') {
            return {
              listSessions: async () => [
                { sessionId: forkUuid, cwd: '/tmp/ws', header: { id: forkUuid, agentPreset: 'memu-fork-consolidation' } },
              ],
            }
          }
          return null
        },
      }
      const listed = await listSessions(fakeCtx, { config: { targetMode: 'all' }, dshHome: tmp })
      assert.equal(listed.length, 1)
      assert.equal(listed[0].matched, false)
      assert.equal(listed[0].matchReason, 'memu_internal_session')

      const forkSession = makeMockLiveSession(forkUuid, [{ seq: 0, type: 'system/message', data: { content: 'sys' } }], undefined, {
        agentPreset: 'memu-fork-consolidation',
      })
      assert.equal((await runInTurnObservationMaskingForSession({}, forkSession, { dshHome: tmp, configPath })).reason, 'memu_internal_session')
      assert.equal((await runColdArchiveForSession({}, forkSession, { dshHome: tmp, configPath, manualTrigger: true })).reason, 'memu_internal_session')
      assert.equal((await commitPendingCurationsOnTurnEnd({}, forkSession, { dshHome: tmp, configPath })).reason, 'memu_internal_session')
      assert.equal((await runCurationCycleForSession({}, forkSession, { dshHome: tmp, configPath, forceRun: true })).reason, 'memu_internal_session')

      // mask_now（runObservationMaskAndCleanForSession）必须拦截 excludeSessionIds
      const exclMaskRes = await runObservationMaskAndCleanForSession(
        {},
        makeMockLiveSession('sess-excluded-overflow', [{ seq: 0, type: 'system/message', data: { content: 'sys' } }]),
        { dshHome: tmp, configPath }
      )
      assert.equal(exclMaskRes.executed, false)
      assert.equal(exclMaskRes.reason, 'session_excluded')
    }

    // 6) 第二轮/第三轮盲审 P1-4：sync_identity_head 拒写不误置 armed + 合并批（rewrite + sync）首次 beforeWrite 覆盖全局最大 seq
    {
      const curDir = path.join(tmp, 'curations-sync-head')
      const events = [
        { seq: 0, type: 'system/message', data: { content: '=== identity ===\nold head' } },
        {
          seq: 1,
          type: 'user/message',
          surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
          data: {
            content: '[短期记忆摘要 seq 1-1 · 模型]\n- 旧摘要',
            source: { kind: PRESET.tombstoneSourceKind, form: 'snapshot', fish: 'compact' },
          },
        },
        { seq: 2, type: 'user/message', data: { content: 'hello' } },
        { seq: 5, type: 'system/message', data: { content: '=== identity ===\nduplicate trailing sys' } },
      ]
      const session = makeMockLiveSession('sess-sync-head-deny', events)
      const curCfg = { ...loadConfig(configPath), curatePolicy: 'auto' }
      const rwQueued = queueRewriteSummary(curDir, session.id, events, curCfg, {
        targetSeq: 1,
        newText: '[短期记忆摘要 seq 1-1 · 模型]\n- 修订后摘要',
        reason: 'fix',
      })
      assert.equal(rwQueued.ok, true)
      const reqRes = requestSyncIdentityHead(curDir, session.id, events, curCfg, { reason: 'refresh' })
      assert.equal(reqRes.ok, true, `requestSyncIdentityHead failed: ${JSON.stringify(reqRes)}`)
      let capturedBeforeWriteOpts = null
      const denied = await applyPendingCurationsForSession({
        session,
        sessionId: session.id,
        events: session.events,
        config: curCfg,
        curationDir: curDir,
        appendTombstone: async () => ({ appended: true }),
        memu: {
          fold: {
            beforeWrite: async (opts) => {
              if (!capturedBeforeWriteOpts) capturedBeforeWriteOpts = opts
              return { ok: false, reason: 'memu_busy' }
            },
            recordWrite: () => {},
          },
        },
      })
      assert.equal(denied.identityHeadArmed, false, 'beforeWrite 拒写时绝不得置为 armed')
      assert.equal(
        capturedBeforeWriteOpts?.throughSeq,
        5,
        'rewrite(seq=1) + sync_identity_head(seq=5) 合并批首次 beforeWrite 必须上报全局最大 throughSeq=5'
      )
      const stAfterDeny = loadCurationState(curDir, session.id)
      assert.equal(stAfterDeny.pendingSyncIdentityHead?.status, 'pending')
    }

    // 7) 第二轮/第三轮盲审：0 字节空帧不撕裂跨帧折行 + 单行 >512B 后置 "seq" 识别 + 同毫秒原地覆写不读脏缓存（无慢机 flaky）
    if (typeof zlib.zstdCompressSync === 'function') {
      clearZstdFrameIndexCache()
      const zPath = path.join(tmp, 'empty-frame-split.jsonl.zstd')
      const longPad = 'P'.repeat(600)
      const f1 = zlib.zstdCompressSync(Buffer.from('{"seq":1,"type":"user/message","data":{"content":"part1'))
      const fEmpty = zlib.zstdCompressSync(Buffer.alloc(0))
      const f2 = zlib.zstdCompressSync(
        Buffer.from(`part2"}}\n{"type":"user/message","pad":"${longPad}","seq":2,"data":{"content":"late-old"}}\n`)
      )
      fs.writeFileSync(zPath, Buffer.concat([f1, fEmpty, f2]))
      const idx1 = getOrUpdateZstdFrameIndexSync(zPath)
      assert.ok(idx1 && idx1.frames.length === 3)
      assert.equal(idx1.frames[1].cleanBoundary, false, '夹在跨帧折行中的 0 字节空帧不得误标 cleanBoundary=true')
      assert.equal(idx1.frames[2].maxSeq, 2, '单行 >512B 且 "seq" 在 512 字节后时仍必须准确提取 maxSeq=2')
      const ranged1 = readZstdSeqRangeSync(zPath, 1, 2)
      assert.ok(ranged1 && ranged1.some((ev) => JSON.stringify(ev).includes('part1part2')))
      assert.ok(ranged1 && ranged1.some((ev) => ev.seq === 2 && ev.data?.content === 'late-old'))
      // 同毫秒原地覆写后半段（前 64B 完全相同，改写尾帧内容）必须立刻读到新数据，杜绝同 tick 脏读
      const f2New = zlib.zstdCompressSync(
        Buffer.from(`part2"}}\n{"type":"user/message","pad":"${longPad}","seq":2,"data":{"content":"late-new"}}\n`)
      )
      fs.writeFileSync(zPath, Buffer.concat([f1, fEmpty, f2New]))
      const ranged2 = readZstdSeqRangeSync(zPath, 1, 2)
      assert.ok(
        ranged2 && ranged2.some((ev) => ev.seq === 2 && ev.data?.content === 'late-new'),
        '原地覆写后半段内容后必须立即读到最新事件，绝不返回旧缓存'
      )
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
