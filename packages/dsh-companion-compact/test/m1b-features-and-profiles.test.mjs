import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { DEFAULT_CONFIG, normalizeConfig, saveConfig } from '../lib/storage/config.mjs'
import { PRESET } from '../lib/contracts/preset.mjs'
import {
  attachMemuService,
  computeDynamicMemuEmergencyPercent,
  createMemuLink,
  MEMU_COORDINATION_PROTOCOL,
  MEMU_COORDINATION_VERSION,
  resolveReservedCompletionTokens,
} from '../lib/host/memu-coordination.mjs'
import {
  MASK_MARKER_PREFIX,
  planInTurnObservationMasking,
  planObservationMasking,
} from '../lib/core/observation-masking.mjs'
import {
  ANCHOR_SECTIONS,
  planCompaction,
  recallRawEvents,
  summarizeRunLocally,
} from '../lib/core/planner.mjs'
import {
  runCompactionForSession,
  runInTurnObservationMaskingForSession,
} from '../lib/application/runtime.mjs'
import { apply, createConfigToolDefinition } from '../lib/index.js'

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test('M1B-1: 动态窗口紧急穿透线公式验算（128k/200k/1M + reservedCompletionTokens + 手动覆盖）', () => {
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
  assert.equal(
    computeDynamicMemuEmergencyPercent({ contextWindow: 1000000, reservedCompletionTokens: 32768, thresholdContextPercent: 18 }),
    70
  )
  assert.equal(
    computeDynamicMemuEmergencyPercent({ contextWindow: 200000, overridePercent: 60 }),
    60
  )
  assert.equal(computeDynamicMemuEmergencyPercent({ contextWindow: 0 }), null)

  // reservedCompletionTokens 解析顺序：request/header.maxTokens → llm.resolveModelInfo → 默认 16384（封顶 50%）
  assert.equal(
    resolveReservedCompletionTokens({
      events: [{ seq: 1, type: 'request/header', data: { maxTokens: 32768 } }],
      contextWindow: 200000,
    }),
    32768
  )
  assert.equal(
    resolveReservedCompletionTokens({
      events: [{ seq: 1, type: 'request/header', data: { maxTokens: 999999 } }],
      contextWindow: 100000,
    }),
    50000
  )
  assert.equal(
    resolveReservedCompletionTokens({
      events: [],
      contextWindow: 200000,
      llm: { resolveModelInfo: () => ({ maxTokens: 24576 }) },
      provider: 'deepseek',
      model: 'deepseek-chat',
    }),
    24576
  )
})

test('M1B-2: 五段式增量锚定摘要（仅 work 档默认开启，hybrid/companion 默认关闭，可手开/手关并继承基线）', () => {
  assert.equal(DEFAULT_CONFIG.anchoredSummaryEnabled, false)

  if (PRESET.supportProfiles) {
    assert.equal(normalizeConfig({ compactProfile: 'hybrid' }).anchoredSummaryEnabled, false)
    assert.equal(normalizeConfig({ compactProfile: 'companion' }).anchoredSummaryEnabled, false)
    assert.equal(normalizeConfig({ compactProfile: 'work' }).anchoredSummaryEnabled, true)
    assert.equal(
      normalizeConfig({ compactProfile: 'work', anchoredSummaryEnabled: false }).anchoredSummaryEnabled,
      false
    )
  } else {
    assert.equal(normalizeConfig({}).anchoredSummaryEnabled, false)
    assert.equal(normalizeConfig({ anchoredSummaryEnabled: true }).anchoredSummaryEnabled, true)
  }

  // 验证开启锚定摘要时产出 5 段固定标题，且可继承上一版基线中的硬约束与待办
  const run = {
    startSeq: 10,
    endSeq: 20,
    rawChars: 1200,
    priorAnchorText: `${ANCHOR_SECTIONS[1]}\n- 用户：严禁修改 /opt/dsh 宿主文件。\n${ANCHOR_SECTIONS[3]}\n- 待办：补充压测脚本并验证打包门禁。`,
    events: [
      {
        seq: 10,
        type: 'user/message',
        surfaceOp: 'append',
        data: { id: 'u10', role: 'user', content: [{ type: 'text', text: '目标：重构 packages/compact-core/lib/core/runtime.mjs，下一步跑 npm test。' }], source: { kind: 'user' } },
      },
      {
        seq: 11,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: { message: { id: 'a11', role: 'assistant', content: [{ type: 'text', text: '已改完 runtime.mjs，测试 PASS。' }] } },
      },
    ],
  }
  const anchored = summarizeRunLocally(run, {
    ...(PRESET.supportProfiles ? { compactProfile: 'work' } : { anchoredSummaryEnabled: true }),
    maxSummaryChars: 2000,
  })
  assert.ok(anchored.includes(ANCHOR_SECTIONS[1]), '应保留继承的硬约束小节')
  assert.ok(anchored.includes('严禁修改 /opt/dsh 宿主文件'), '应继承上一版硬约束内容')
  assert.ok(anchored.includes(ANCHOR_SECTIONS[2]) || anchored.includes(ANCHOR_SECTIONS[0]))

  const plain = summarizeRunLocally(run, {
    ...(PRESET.supportProfiles ? { compactProfile: 'hybrid' } : {}),
    anchoredSummaryEnabled: false,
    maxSummaryChars: 2000,
  })
  assert.equal(plain.includes(ANCHOR_SECTIONS[1]), false, '关闭锚定摘要时不应产出五段式标题')
})

test('M1B-3: 双作用域观察遮蔽（>16KB 无上限 + 320/240 摘录 + recall 无损回读 + 步间 emergency fail-open 0 让路）', async () => {
  const tmp = mkTmp('m1b-mask-')
  try {
    const uniqueTail = 'UNIQUE_TAIL_TOKEN_9876543210_END'
    const uniqueMid = 'UNIQUE_MID_PAYLOAD_XYZ_123456'
    const hugeOutput = `${'HEAD_CHUNK_'.repeat(35)} ${uniqueMid} ${'BODY_DATA_'.repeat(1800)} ${uniqueTail}`
    assert.ok(hugeOutput.length > 16384)

    const events = [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'user/message', surfaceOp: 'append', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '分析超长日志' }], source: { kind: 'user' } } },
    ]
    let seq = 2
    // 构造 22 步工具结果，验证 maxItems = 20 硬封顶与 >48k 字门禁
    for (let step = 1; step <= 22; step += 1) {
      const payload = step === 1 ? hugeOutput : `STEP_${step}_`.repeat(300)
      events.push({
        seq: seq++,
        type: 'assistant/message',
        surfaceOp: 'append',
        data: { step, turn: 1, message: { id: `a-${step}`, role: 'assistant', content: [{ type: 'tool-call', id: `c-${step}`, name: 'read', arguments: `{"path":"f${step}.log"}` }] } },
      })
      events.push({
        seq: seq++,
        type: 'tool/result',
        surfaceOp: 'append',
        data: { step, turn: 1, message: { id: `tr-${step}`, role: 'tool', toolCallId: `c-${step}`, content: [{ type: 'text', text: payload }] } },
      })
    }

    const plan = planInTurnObservationMasking(events, { observationMaskMinChars: 1200 }, { currentStep: 26, minStepsBehind: 3, maxItems: 20 })
    assert.equal(plan.items.length, 20, '单次步间遮蔽必须硬封顶 20 条')
    assert.ok(plan.inTurnToolChars >= 48000)
    const firstMaskedText = plan.items[0].nextData.message.content[0].text
    assert.ok(firstMaskedText.includes(MASK_MARKER_PREFIX))
    assert.ok(firstMaskedText.includes('头段摘录：'))
    assert.ok(firstMaskedText.includes(uniqueTail), '尾段 240 字摘录应保留尾部线索')
    assert.ok(firstMaskedText.includes('includeTools=true'))

    // 1) MemU 正在整理时：步间断路器严格遵守互斥红线让路，不申租约、不改写
    const cfgPath = path.join(tmp, 'config.json')
    saveConfig({ enabled: true, observationMaskingEnabled: true }, cfgPath)
    const busyLink = createMemuLink()
    let busyBeginCalls = 0
    attachMemuService(busyLink, {
      protocol: MEMU_COORDINATION_PROTOCOL,
      version: MEMU_COORDINATION_VERSION,
      getSessionSyncState: () => ({
        bound: true,
        checkedThroughSeq: 0,
        consolidating: { active: true, kind: 'consolidate', leaseUntil: Date.now() + 60_000 },
      }),
      beginExternalCompaction: () => {
        busyBeginCalls += 1
        return { ok: false, reasonCode: 'lease-held' }
      },
      commitExternalCompaction: () => ({ ok: true }),
      abortExternalCompaction: () => ({ ok: true }),
    })
    const busyRes = await runInTurnObservationMaskingForSession(
      {},
      { id: 'sess-in-turn', snapshotEvents: () => events },
      { dshHome: tmp, configPath: cfgPath, step: 26, memuLink: busyLink, appendEvent: async () => {} }
    )
    assert.equal(busyRes.executed, false)
    assert.equal(busyRes.reason, 'memu_consolidating')
    assert.equal(busyBeginCalls, 0)

    // 2) MemU 空闲并授出折叠许可时：步间断路器正常完成 20 条遮蔽并提交撤销通知
    const link = createMemuLink()
    let beginCalls = 0
    let commitCalls = 0
    const attached = attachMemuService(link, {
      protocol: MEMU_COORDINATION_PROTOCOL,
      version: MEMU_COORDINATION_VERSION,
      getSessionSyncState: () => ({
        bound: true,
        checkedThroughSeq: 0,
        consolidating: { active: false, kind: null, leaseUntil: null },
        externalFold: { active: false, leaseUntil: null, throughSeq: null },
      }),
      beginExternalCompaction: () => {
        beginCalls += 1
        return { ok: true, token: 'tok-in-turn', leaseUntil: Date.now() + 300_000 }
      },
      commitExternalCompaction: () => {
        commitCalls += 1
        return { ok: true }
      },
      abortExternalCompaction: () => ({ ok: true }),
    })
    assert.equal(attached, true)

    const appended = []
    const res = await runInTurnObservationMaskingForSession(
      {},
      { id: 'sess-in-turn', snapshotEvents: () => events },
      {
        dshHome: tmp,
        configPath: cfgPath,
        step: 26,
        memuLink: link,
        appendEvent: async (_s, ev) => appended.push(ev),
      }
    )
    assert.equal(res.executed, true)
    assert.equal(res.maskedCount, 20)
    assert.equal(beginCalls, 1)
    assert.equal(commitCalls, 1)

    // 验证被遮蔽的 >16KB 工具结果经 recall(seq, seq, { includeTools: true }) 仍可 100% 字节无损读回原正文
    const maskedSeq = plan.items[0].targetSeq
    const combinedWithMask = [...events, ...appended.map((e, i) => ({ ...e, seq: seq + i }))]
    const recalled = recallRawEvents(combinedWithMask, {
      startSeq: maskedSeq,
      endSeq: maskedSeq,
      includeTools: true,
      maxChars: 30000,
      config: {},
    })
    assert.equal(recalled.ok, true)
    assert.ok(recalled.text.includes(uniqueMid), 'recall 必须能无损读回被遮蔽工具输出的中段正文')
    assert.ok(recalled.text.includes(uniqueTail), 'recall 必须能无损读回被遮蔽工具输出的尾部正文')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('M1B-4: onAgentRequestFailure 爆窗自动自救（每回合最多 1 次）与 mask_now 工具动作', async () => {
  const tmp = mkTmp('m1b-overflow-')
  try {
    const cfgPath = path.join(tmp, 'config.json')
    saveConfig(
      {
        enabled: true,
        autoCompact: true,
        thresholdChars: 500,
        keepRecentTurns: 8,
        useLlm: false,
        observationMaskingEnabled: true,
        targetMode: 'all',
      },
      cfgPath
    )

    const handlers = new Map()
    const fakeCtx = {
      get: (k) => (k === 'dshHomePath' ? () => tmp : null),
      on(ev, fn) {
        if (!handlers.has(ev)) handlers.set(ev, [])
        handlers.get(ev).push(fn)
        return () => {}
      },
      logger: { info() {}, warn() {} },
    }
    const events = []
    let seq = 0
    for (let t = 1; t <= 8; t += 1) {
      events.push({ seq: seq++, type: 'turn/start', data: { turn: t } })
      events.push({ seq: seq++, type: 'user/message', surfaceOp: 'append', data: { id: `u-${t}`, role: 'user', content: [{ type: 'text', text: `第 ${t} 轮很长的对话内容`.repeat(30) }], source: { kind: 'user' } } })
      events.push({ seq: seq++, type: 'assistant/message', surfaceOp: 'append', data: { message: { id: `a-${t}`, role: 'assistant', content: [{ type: 'text', text: `第 ${t} 轮很长的回复内容`.repeat(30) }] } } })
      events.push({ seq: seq++, type: 'turn/end', data: { turn: t } })
    }
    const appended = []
    const session = {
      id: 'sess-overflow',
      header: { id: 'sess-overflow', cwd: tmp },
      snapshotEvents: () => events,
      appendEvent: async (ev) => appended.push(ev),
    }

    apply(fakeCtx, { dshHome: tmp, configPath: cfgPath, disableCurationScheduler: true })
    const errListeners = handlers.get('agent/request-error') || []
    assert.ok(errListeners.length >= 1)

    let nextCalls = 0
    const d1 = await errListeners[0](
      {
        agent: { id: 'sess-overflow', session },
        attemptId: 'att-1',
        failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'too long' },
        signal: { aborted: false },
      },
      async () => {
        nextCalls += 1
        return { kind: 'fail' }
      }
    )
    assert.equal(d1.kind, 'retry', '首次爆窗自救成功应返回 retry')
    assert.ok(appended.length >= 1)
    assert.equal(nextCalls, 0)

    // 同一回合第二次爆窗不得无限重试，必须放行给 invokeNext
    const d2 = await errListeners[0](
      {
        agent: { id: 'sess-overflow', session },
        attemptId: 'att-2',
        failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'still too long' },
        signal: { aborted: false },
      },
      async () => {
        nextCalls += 1
        return { kind: 'fail' }
      }
    )
    assert.equal(d2.kind, 'fail')
    assert.equal(nextCalls, 1)

    // mask_now 工具动作验证
    const tool = createConfigToolDefinition({ ctx: fakeCtx, configPath: cfgPath, dshHome: tmp })
    const maskOut = await tool.execute(
      { action: 'mask_now' },
      { agent: { session } }
    )
    assert.equal(maskOut.ok, true)
    assert.equal(maskOut.action, 'mask_now')
    assert.equal(typeof maskOut.mask?.executed, 'boolean')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('M1B-5: 2 路受控并发 LLM 摘要（并发度校验 + 部分失败禁止降级按序止步 + AbortSignal 取消）', async () => {
  const tmp = mkTmp('m1b-conc-')
  try {
    const cfgPath = path.join(tmp, 'config.json')
    saveConfig(
      {
        enabled: true,
        thresholdChars: 200,
        keepRecentTurns: 1,
        maxRunsPerTurn: 4,
        minBatchChars: 0,
        minBatchTurns: 0,
        useLlm: true,
      },
      cfgPath
    )

    // 用 system/message 分隔出 3 个独立可摘要 run，验证 2 路并发与部分失败语义
    const events = []
    let seq = 0
    for (let block = 1; block <= 3; block += 1) {
      events.push({ seq: seq++, type: 'system/message', surfaceOp: 'append', data: { message: { id: `sys-${block}`, role: 'system', content: [{ type: 'text', text: `sys-${block}` }] } } })
      events.push({ seq: seq++, type: 'turn/start', data: { turn: block } })
      events.push({ seq: seq++, type: 'user/message', surfaceOp: 'append', data: { id: `u-${block}`, role: 'user', content: [{ type: 'text', text: `第 ${block} 段实质讨论内容：我们需要验证并发摘要与按序落盘行为。`.repeat(12) }], source: { kind: 'user' } } })
      events.push({ seq: seq++, type: 'assistant/message', surfaceOp: 'append', data: { message: { id: `a-${block}`, role: 'assistant', content: [{ type: 'text', text: `第 ${block} 段回复结论：收到，已完成对应模块检查。`.repeat(10) }] } } })
      events.push({ seq: seq++, type: 'turn/end', data: { turn: block } })
    }
    // 最新保护轮
    events.push({ seq: seq++, type: 'turn/start', data: { turn: 4 } })
    events.push({ seq: seq++, type: 'user/message', surfaceOp: 'append', data: { id: 'u-4', role: 'user', content: [{ type: 'text', text: '最新一轮保留原话' }], source: { kind: 'user' } } })
    events.push({ seq: seq++, type: 'turn/end', data: { turn: 4 } })

    let inFlightCount = 0
    let maxConcurrent = 0
    let callIdx = 0
    const appended = []
    const res = await runCompactionForSession(
      {},
      { id: 'sess-conc', snapshotEvents: () => events },
      {
        dshHome: tmp,
        configPath: cfgPath,
        forceTargetMatch: true,
        ignoreBatchGate: true,
        skipObservationMasking: true,
        fallbackToLocalOnLlmError: false,
        appendEvent: async (_s, ev) => appended.push(ev),
        summarizer: async ({ run }) => {
          inFlightCount += 1
          if (inFlightCount > maxConcurrent) maxConcurrent = inFlightCount
          const myIdx = callIdx++
          await new Promise((r) => setTimeout(r, 25))
          inFlightCount -= 1
          if (myIdx === 1) {
            return { text: '', fallbackReason: 'simulated_chunk2_error' }
          }
          return { text: `- 第 ${myIdx + 1} 段要点：完成了 seq ${run.startSeq}-${run.endSeq} 的模块核对与验证。`, model: 'mock-2way' }
        },
      }
    )
    assert.equal(res.executed, true)
    assert.equal(maxConcurrent, 2, '并发度必须严格受控为 2')
    assert.equal(appended.length, 1, '禁用本地降级且第 2 段失败时，必须仅落盘第 1 段并止步，不得跳过第 2 段写第 3 段')

    // AbortSignal 已取消时直接不落盘
    const ac = new AbortController()
    ac.abort()
    const appendedAbort = []
    const resAbort = await runCompactionForSession(
      {},
      { id: 'sess-conc-abort', snapshotEvents: () => events },
      {
        dshHome: tmp,
        configPath: cfgPath,
        forceTargetMatch: true,
        ignoreBatchGate: true,
        skipObservationMasking: true,
        signal: ac.signal,
        appendEvent: async (_s, ev) => appendedAbort.push(ev),
        summarizer: async () => ({ text: '- should not run', model: 'mock' }),
      }
    )
    assert.equal(resAbort.executed, false)
    assert.equal(appendedAbort.length, 0)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
