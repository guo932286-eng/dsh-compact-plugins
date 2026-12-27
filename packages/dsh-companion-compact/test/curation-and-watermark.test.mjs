import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

import { DEFAULT_CONFIG, resolveCurationDir, saveConfig } from '../lib/core/config.mjs'
import {
  CURATE_WAKE_SOURCE_KIND,
  PLUGIN_NAME,
  TOMBSTONE_SOURCE_KIND,
  buildTombstoneEvent,
  computeProtectedSurfaceIndices,
  evaluateContextWatermark,
  extractEventText,
  extractSystemSectionKeys,
  findProtectedSystemIndices,
  getActiveSurfaceEvents,
  isSelfEditedTombstone,
  planCompaction,
} from '../lib/core/planner.mjs'
import {
  addFoldHint,
  buildCurationCatalog,
  consumeArmedIdentityHeadSync,
  decideDraftCuration,
  detectIdentityHeadDrift,
  foldCurationWakeTurn,
  getActivePinnedSeqs,
  loadCurationState,
  pinRange,
  probeCurationExecutionMode,
  queueRewriteSummary,
  requestSyncIdentityHead,
  resolveHostAgentForWake,
  saveCurationState,
  shouldRunScheduledCuration,
  undoCurationAction,
} from '../lib/core/curation.mjs'
import { resolveSessionEvents } from '../lib/core/runtime.mjs'
import { safeGetService } from '../lib/core/service-compat.mjs'
import {
  apply,
  commitPendingCurationsOnTurnEnd,
  createConfigToolDefinition,
  runCompactionForSession,
  runCurationCycleForSession,
} from '../lib/index.js'

const TOOL_NAME =
  PLUGIN_NAME === 'dsh-workfish-compact' ? 'workfish_compact_config' : 'companion_compact_config'

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-compact-v120-'))
}

async function loadRealDshV4() {
  const candidates = [
    process.env.DSH_NODE_MODULES,
    process.env.DSH_ROOT ? path.join(process.env.DSH_ROOT, 'node_modules') : '',
    '/opt/dsh/node_modules',
  ].filter(Boolean)
  for (const base of candidates) {
    const sessPath = path.join(base, '@deepseek-ai', 'dsh-session', 'lib', 'index.js')
    const storePath = path.join(base, '@deepseek-ai', 'dsh-session-store', 'lib', 'index.js')
    const dataPath = path.join(base, '@deepseek-ai', 'dsh-session-data', 'lib', 'index.js')
    const v4Path = path.join(base, '@deepseek-ai', 'dsh-session-format-v3-to-v4', 'lib', 'index.js')
    if (fs.existsSync(sessPath) && fs.existsSync(v4Path)) {
      try {
        const baseSession = await import(pathToFileURL(sessPath).href)
        let dshSession = baseSession
        if (!baseSession.Session && fs.existsSync(storePath)) {
          const storeMod = await import(pathToFileURL(storePath).href)
          const dataMod = fs.existsSync(dataPath) ? await import(pathToFileURL(dataPath).href) : null
          const SessionCompat = storeMod.Session && typeof storeMod.Session.create === 'function'
            ? storeMod.Session
            : {
                ...storeMod.Session,
                create(id, seed, header) {
                  const hdr = { version: 4, id, createdAt: Date.now(), isSeeded: false, ...(header || {}) }
                  const data = new dataMod.ArraySessionData({
                    header: hdr,
                    inheritedEventCount: 0,
                    events: Array.isArray(seed) ? [...seed] : [],
                  })
                  return storeMod.Session.fromData(data, { mode: 'create' })
                },
              }
          dshSession = { ...baseSession, ...storeMod, Session: SessionCompat }
        }
        const v4 = await import(pathToFileURL(v4Path).href)
        return { dshSession, v4 }
      } catch {
        // ignore
      }
    }
  }
  return null
}

function build1MTurnEvents({ totalTurns = 35, crossTurn = 10, baseTokens = 140000, stepTokens = 5000, padChars = 3500 } = {}) {
  const events = [
    { seq: 0, type: 'request/context', data: { provider: 'deepseek', model: 'deepseek-chat', contextWindow: 1000000 } },
    { seq: 1, type: 'system/message', content: '系统身份提示词', surfaceOp: 'append' },
  ]
  let seq = 2
  const pad = '聊'.repeat(padChars)
  for (let t = 1; t <= totalTurns; t += 1) {
    const tokens = t < crossTurn ? baseTokens + t * 2000 : 185000 + (t - crossTurn) * stepTokens
    events.push({ seq: seq++, type: 'turn/start', time: 1766000000000 + t * 60000, data: { turn: t } })
    events.push({
      seq: seq++,
      type: 'user/message',
      time: 1766000000000 + t * 60000 + 1000,
      surfaceOp: 'append',
      data: { id: `u-${t}`, role: 'user', content: [{ type: 'text', text: `第${t}轮原话：${pad}` }], source: { kind: 'user' } },
    })
    events.push({
      seq: seq++,
      type: 'assistant/message',
      time: 1766000000000 + t * 60000 + 2000,
      surfaceOp: 'append',
      data: {
        turn: t,
        step: 1,
        usage: { uncachedInputTokens: Math.round(tokens * 0.2), cacheReadTokens: Math.round(tokens * 0.8), outputTokens: 120 },
        message: { id: `a-${t}`, role: 'assistant', content: [{ type: 'text', text: `第${t}轮回复：${pad}` }], source: { kind: 'model' } },
      },
    })
    events.push({ seq: seq++, type: 'turn/end', time: 1766000000000 + t * 60000 + 3000, data: { turn: t, reason: { kind: 'completed' } } })
  }
  return events
}

test('1. 18% 上下文窗口水位 + 15 轮宽限期 + 精准压回 ~18%（1M 模型）', () => {
  assert.equal(DEFAULT_CONFIG.thresholdContextPercent, 18)
  assert.equal(DEFAULT_CONFIG.contextPercentGraceTurns, 15)

  // 未达 18%（150k / 1M = 15%）→ 不压缩
  const below = build1MTurnEvents({ totalTurns: 8, crossTurn: 99, baseTokens: 130000 })
  const planBelow = planCompaction(below, { ...DEFAULT_CONFIG, keepRecentTurns: 4 })
  assert.equal(planBelow.shouldCompact, false)
  assert.equal(planBelow.reason, 'below_context_percent')
  assert.equal(planBelow.contextWatermark.mode, 'context_percent')

  // 第 10 轮刚过 18%，当前第 20 轮（仅过 10 轮 < 15 轮宽限）→ 等待
  const waiting = build1MTurnEvents({ totalTurns: 20, crossTurn: 10 })
  const planWait = planCompaction(waiting, { ...DEFAULT_CONFIG, keepRecentTurns: 4 })
  assert.equal(planWait.shouldCompact, false)
  assert.equal(planWait.reason, 'context_percent_grace_wait')
  assert.equal(planWait.contextWatermark.turnsSinceCrossed, 10)
  assert.equal(planWait.contextWatermark.graceTurns, 15)

  // 第 10 轮过 18%，当前第 26 轮（已过 16 轮 >= 15，约 265k tokens = 26.5%，超出 85k tokens）→ 触发且只切前部压回 ~18%
  const ready = build1MTurnEvents({ totalTurns: 26, crossTurn: 10, stepTokens: 5000, padChars: 4000 })
  const planReady = planCompaction(ready, { ...DEFAULT_CONFIG, keepRecentTurns: 4 })
  assert.equal(planReady.shouldCompact, true)
  assert.equal(planReady.reason, 'context_percent_ready')
  assert.equal(planReady.runs.length, 1)
  // 应只裁剪前部足够压回 18% 的轮次，而不是把全部 22 轮一次性全压空
  const totalCollapsibleTurns = 22
  const foldedEventCount = planReady.runs[0].events.length
  assert.ok(foldedEventCount < totalCollapsibleTurns * 2, `应精准压回 18% 而不全量过压（folded=${foldedEventCount}）`)
  assert.ok(foldedEventCount >= 4, '至少压缩最老的若干轮')

  // 关闭百分比模式（thresholdContextPercent=0）自动退回字符数阈值
  const charMode = evaluateContextWatermark(ready, 200000, { ...DEFAULT_CONFIG, thresholdContextPercent: 0 }, -1)
  assert.equal(charMode.mode, 'chars')
})

test('2. 即时纠正自理闭环：pin 保护 / rewrite_summary 防篡改原话 / draft 审批 / 1-click 撤销 / sync_identity_head + pre-step', async () => {
  const tmpDir = makeTempDir()
  const dshHome = path.join(tmpDir, '.dsh')
  const configPath = path.join(dshHome, 'compact-test', 'config.json')
  const curationDir = resolveCurationDir(null, { configPath, dshHome })
  saveConfig({ enabled: true, targetMode: 'all', thresholdContextPercent: 0, thresholdChars: 400, keepRecentTurns: 1, useLlm: false }, configPath)

  try {
    const events = [
      { seq: 0, type: 'system/message', content: 'DAY1-OLD-IDENTITY', surfaceOp: 'append' },
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      {
        seq: 2,
        type: 'user/message',
        content: '旧摘要',
        source: { kind: TOMBSTONE_SOURCE_KIND, origin: 'llm', summarizer: 'llm' },
        surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
        sourceEventSeqs: [1],
      },
      { seq: 3, type: 'user/message', content: '以后别端着说话，咱们自然点聊。' + '好'.repeat(160), source: { kind: 'user' }, surfaceOp: 'append' },
      { seq: 4, type: 'assistant/message', content: [{ type: 'text', text: '明白，以后自然聊！' + '嗯'.repeat(160) }], surfaceOp: 'append' },
      { seq: 5, type: 'turn/end', data: { turn: 1 } },
      { seq: 6, type: 'turn/start', data: { turn: 2 } },
      { seq: 7, type: 'system/message', content: 'DAY2-NEW-IDENTITY', surfaceOp: 'append' },
      { seq: 8, type: 'user/message', content: '另一段普通聊天' + '啊'.repeat(160), source: { kind: 'user' }, surfaceOp: 'append' },
      { seq: 9, type: 'assistant/message', content: [{ type: 'text', text: '普通回复' + '哦'.repeat(160) }], surfaceOp: 'append' },
      { seq: 10, type: 'turn/end', data: { turn: 2 } },
      { seq: 11, type: 'turn/start', data: { turn: 3 } },
      { seq: 12, type: 'user/message', content: '最新一轮', source: { kind: 'user' }, surfaceOp: 'append' },
      { seq: 13, type: 'assistant/message', content: [{ type: 'text', text: '最新回复' }], surfaceOp: 'append' },
      { seq: 14, type: 'turn/end', data: { turn: 3 } },
    ]
    events[2].content = `[短期记忆摘要 seq 1-1 · 模型]\n- 我深感惭愧，日后必将谨言慎行。`

    const sid = 'sess-curate-1'
    const session = {
      id: sid,
      header: { id: sid, cwd: tmpDir },
      snapshotEvents: () => events,
      get surface() {
        return { nodes: getActiveSurfaceEvents(events).map((e) => e.seq) }
      },
      async append(type, data, opts) {
        const nextSeq = events.reduce((m, e) => (e.seq > m ? e.seq : m), -1) + 1
        events.push({
          seq: nextSeq,
          type,
          data,
          surfaceOp: opts?.surfaceOp,
          sourceEventSeqs: opts?.sourceEventSeqs,
        })
      },
    }

    const tool = createConfigToolDefinition({ configPath, dshHome, getEvents: async () => events })
    const execCtx = { agent: { session } }

    // 2a. curate_list 能识别开头身份漂移和旧摘要
    const listed = await tool.execute({ action: 'curate_list' }, execCtx)
    assert.equal(listed.ok, true)
    assert.equal(listed.curation.hasIdentityDrift, true)
    assert.equal(listed.curation.summaryCount, 1)

    // 2b. pin 钉住 seq 3-4，压缩规划自动绕开被钉住原话
    const pinned = await tool.execute({ action: 'pin', startSeq: 3, endSeq: 4, label: '自然说话新共识' }, execCtx)
    assert.equal(pinned.ok, true)
    const state1 = loadCurationState(curationDir, sid)
    const pinSet = getActivePinnedSeqs(state1, events)
    assert.equal(pinSet.has(3), true)
    assert.equal(pinSet.has(4), true)

    const pMap = computeProtectedSurfaceIndices(getActiveSurfaceEvents(events), null, DEFAULT_CONFIG, { pinnedSeqs: pinSet })
    const idx3 = getActiveSurfaceEvents(events).findIndex((e) => e.seq === 3)
    assert.equal(pMap.get(idx3), 'fish_pin')

    const planWithPin = planCompaction(events, { ...DEFAULT_CONFIG, thresholdContextPercent: 0, thresholdChars: 100, keepRecentTurns: 1 }, { pinnedSeqs: pinSet })
    assert.equal(planWithPin.shouldCompact, true)
    for (const r of planWithPin.runs) {
      assert.equal(r.sourceEventSeqs.includes(3), false, '被 pin 的 seq 3 不应被压缩')
      assert.equal(r.sourceEventSeqs.includes(4), false, '被 pin 的 seq 4 不应被压缩')
    }

    // 2c. rewrite_summary 严禁改写真人原话（seq 3），允许改写旧摘要（seq 2）
    const blockedRaw = await tool.execute({ action: 'rewrite_summary', targetSeq: 3, newText: '篡改用户原话' }, execCtx)
    assert.equal(blockedRaw.ok, false)
    assert.match(blockedRaw.error, /严禁改写真人原话/)

    const queuedRw = await tool.execute({ action: 'rewrite_summary', targetSeq: 2, newText: '- 确定以后自然聊天，不端着。', reason: '去掉端着句式' }, execCtx)
    assert.equal(queuedRw.ok, true)

    // 2d. mark_foldable 挂在重叠 run 上
    const hintRes = await tool.execute({ action: 'mark_foldable', startSeq: 8, endSeq: 9, summaryHint: '略去寒暄只留结论' }, execCtx)
    assert.equal(hintRes.ok, true)
    const stateWithHint = loadCurationState(curationDir, sid)
    const planWithHint = planCompaction(events, { ...DEFAULT_CONFIG, thresholdContextPercent: 0, thresholdChars: 100, keepRecentTurns: 1 }, {
      pinnedSeqs: pinSet,
      foldHints: stateWithHint.foldHints,
    })
    assert.ok(planWithHint.runs.some((r) => Array.isArray(r.curationHints) && r.curationHints.includes('略去寒暄只留结论')))

    // 2e. sync_identity_head + turn/end 落盘 + agent/pre-step 消费
    const syncRes = await tool.execute({ action: 'sync_identity_head', reason: '同步最新身份' }, execCtx)
    assert.equal(syncRes.ok, true)

    const committed = await commitPendingCurationsOnTurnEnd(null, session, { configPath, dshHome })
    assert.equal(committed.executed, true)
    assert.equal(committed.applied.rewritesApplied, 1)
    assert.equal(committed.applied.identityHeadArmed, true)

    const liveAfter = getActiveSurfaceEvents(events)
    const selfEditedEv = liveAfter.find((e) => isSelfEditedTombstone(e))
    assert.ok(selfEditedEv, '重写后的摘要应标记为 self-edited')
    assert.match(extractEventText(selfEditedEv), /自理精修/)
    assert.match(extractEventText(selfEditedEv), /确定以后自然聊天/)

    // pre-step 应消费一次 startsRequestSeries: true，第二次返回 false
    assert.equal(consumeArmedIdentityHeadSync(curationDir, sid), true)
    assert.equal(consumeArmedIdentityHeadSync(curationDir, sid), false)

    // 2f. 1-click 撤销重写
    const stateAfter = loadCurationState(curationDir, sid)
    const rwAudit = stateAfter.audit.find((a) => a.action === 'rewrite_summary')
    assert.ok(rwAudit)
    const undoRes = undoCurationAction(curationDir, sid, events, DEFAULT_CONFIG, { auditId: rwAudit.id })
    assert.equal(undoRes.ok, true)
    await commitPendingCurationsOnTurnEnd(null, session, { configPath, dshHome })
    const restoredEv = getActiveSurfaceEvents(events).find((e) => extractEventText(e).includes('谨言慎行'))
    assert.ok(restoredEv, '撤销后应恢复重写前原文')

    // 2g. draft 策略下需主人审批才转为 pending
    saveConfig({ curatePolicy: 'draft' }, configPath)
    const draftRw = await tool.execute({ action: 'rewrite_summary', targetSeq: restoredEv.seq, newText: '- 草稿版本' }, execCtx)
    assert.equal(draftRw.ok, true)
    const stateDraft = loadCurationState(curationDir, sid)
    assert.equal(stateDraft.pendingRewrites[0].status, 'draft')
    const approved = decideDraftCuration(curationDir, sid, { id: draftRw.curation.rewriteId, decision: 'approve' })
    assert.equal(approved.ok, true)
    assert.equal(loadCurationState(curationDir, sid).pendingRewrites[0].status, 'pending')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('3. 自动 B→A 能力探测、方案 B 静默折叠（含真人插话保护与真实 DSH V4 契约）与方案 A 降级', async () => {
  const tmpDir = makeTempDir()
  const dshHome = path.join(tmpDir, '.dsh')
  const configPath = path.join(dshHome, 'probe-test', 'config.json')
  saveConfig({ enabled: true, targetMode: 'all', curatePolicy: 'auto', curateMode: 'auto', curateScheduleEnabled: true }, configPath)

  try {
    const baseEvents = [
      { seq: 0, type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat' } } } },
      { seq: 1, type: 'system/message', content: 'DAY1-SYS', surfaceOp: 'append' },
      { seq: 2, type: 'user/message', time: Date.now() - 3600000, content: '你好', source: { kind: 'user' }, surfaceOp: 'append' },
      { seq: 3, type: 'assistant/message', content: [{ type: 'text', text: '你好呀' }], surfaceOp: 'append' },
      { seq: 4, type: 'system/message', content: 'DAY2-SYS-UPDATED', surfaceOp: 'append' },
    ]
    const fakeAgent = { id: 's-1', followup: async () => {} }

    // 3a. 工具可见 + 无外桥 + dsh-fish → 自动选方案 B (wake)
    const ctxB = {
      agents: new Map([['s-1', fakeAgent]]),
      tools: { get: (n) => (n === TOOL_NAME ? { name: TOOL_NAME } : null) },
    }
    const pB = await probeCurationExecutionMode({
      ctx: ctxB,
      sessionId: 's-1',
      events: baseEvents,
      config: DEFAULT_CONFIG,
      toolName: TOOL_NAME,
      matchReason: 'auto:dsh-fish',
    })
    assert.equal(pB.mode, 'wake')
    assert.equal(pB.reason, 'probe_passed')

    // 3b. dsh-fish 工具收窄未放行整理工具 → 自动切方案 A
    const ctxHidden = {
      agents: new Map([['s-1', fakeAgent]]),
      tools: { get: () => null },
    }
    const pHidden = await probeCurationExecutionMode({
      ctx: ctxHidden,
      sessionId: 's-1',
      events: baseEvents,
      config: DEFAULT_CONFIG,
      toolName: TOOL_NAME,
      matchReason: 'auto:dsh-fish',
    })
    assert.equal(pHidden.mode, 'background')
    assert.equal(pHidden.reason, 'tool_hidden_by_restrict')

    // 3c. 检测到外部聊天桥 → 自动切方案 A（防凌晨外推 QQ/微信）
    const bridgedEvents = [
      ...baseEvents,
      { seq: 5, type: 'user/message', content: 'QQ群消息', source: { kind: 'user', bridge: true }, surfaceOp: 'append' },
    ]
    const pBridge = await probeCurationExecutionMode({
      ctx: ctxB,
      sessionId: 's-1',
      events: bridgedEvents,
      config: DEFAULT_CONFIG,
      toolName: TOOL_NAME,
      matchReason: 'auto:dsh-fish',
    })
    assert.equal(pBridge.mode, 'background')
    assert.equal(pBridge.reason, 'external_bridge_detected')

    // 3d. 未知第三方养鱼插件 → 保守切方案 A
    const pThirdParty = await probeCurationExecutionMode({
      ctx: ctxB,
      sessionId: 's-1',
      events: baseEvents,
      config: DEFAULT_CONFIG,
      toolName: TOOL_NAME,
      matchReason: 'auto:bili-whale',
    })
    assert.equal(pThirdParty.mode, 'background')
    assert.equal(pThirdParty.reason, 'third_party_plugin_conservative')

    // 3e. 方案 B 投递失败时运行时自动降级方案 A 执行
    const failingAgent = { id: 's-fail', followup: async () => { throw new Error('busy') } }
    const ctxFail = {
      agents: new Map([['s-fail', failingAgent]]),
      tools: { get: () => ({ name: TOOL_NAME }) },
    }
    const mockLlm = {
      async prepareCall(cfg) {
        return {
          config: cfg,
          stream() {
            return (async function* () {
              yield { type: 'text-delta', index: 0, text: '{"pins":[],"unpins":[],"rewrites":[],"foldHints":[],"syncIdentityHead":true}' }
              yield { type: 'finish', reason: { kind: 'stop' } }
            })()
          },
        }
      },
    }
    const evFail = [...baseEvents]
    const sessFail = {
      id: 's-fail',
      header: { id: 's-fail', cwd: tmpDir },
      snapshotEvents: () => evFail,
      get surface() { return { nodes: getActiveSurfaceEvents(evFail).map((e) => e.seq) } },
      async append(type, data, opts) {
        evFail.push({ seq: evFail.length, type, data, surfaceOp: opts?.surfaceOp, sourceEventSeqs: opts?.sourceEventSeqs })
      },
    }
    const cycleRes = await runCurationCycleForSession(ctxFail, sessFail, {
      configPath,
      dshHome,
      llm: mockLlm,
    })
    assert.equal(cycleRes.executed, true)
    assert.equal(cycleRes.mode, 'background')
    assert.equal(cycleRes.probe.reason, 'wake_followup_failed_fallback')
    assert.equal(cycleRes.applied.syncIdentityHead, true)

    // 3f. 方案 B 整理轮中途有真人插话 → 放弃折叠不吞人话
    const interruptedEvents = [
      ...baseEvents,
      { seq: 5, type: 'user/message', content: '[定时记忆自理]', source: { kind: CURATE_WAKE_SOURCE_KIND, wakeId: 'w1' }, surfaceOp: 'append' },
      { seq: 6, type: 'user/message', content: '我刚好醒了跟你说话', source: { kind: 'user' }, surfaceOp: 'append' },
      { seq: 7, type: 'assistant/message', content: [{ type: 'text', text: '呀你醒啦' }], surfaceOp: 'append' },
    ]
    const intFold = await foldCurationWakeTurn({
      events: interruptedEvents,
      wakeMeta: { wakeId: 'w1', startSeqBefore: 4, startedAt: Date.now() },
      appendTombstone: async () => ({ appended: true }),
    })
    assert.equal(intFold.folded, false)
    assert.equal(intFold.reason, 'human_interrupted')

    // 3g. 定时触发门禁验证
    const nowAt0330 = new Date(2026, 11, 18, 3, 30, 0).getTime()
    const nowAt1400 = new Date(2026, 11, 18, 14, 0, 0).getTime()
    const schedEvents = baseEvents.map((e) =>
      e.seq === 2 ? { ...e, time: nowAt0330 - 45 * 60 * 1000 } : e
    )
    assert.equal(
      shouldRunScheduledCuration({ events: schedEvents, config: { ...DEFAULT_CONFIG, curateScheduleEnabled: true }, nowMs: nowAt1400 }).reason,
      'outside_window'
    )
    assert.equal(
      shouldRunScheduledCuration({ events: schedEvents, config: { ...DEFAULT_CONFIG, curateScheduleEnabled: true }, nowMs: nowAt0330 }).shouldRun,
      true
    )

    // 3h. 真实 DSH 宿主 Session + V4 制品重载契约：方案 B 整理轮折叠必须 0 报错
    const realDsh = await loadRealDshV4()
    if (realDsh?.dshSession && realDsh?.v4) {
      const { dshSession, v4 } = realDsh
      const sess = dshSession.Session.create('session-v4-curate-wake', [], {
        version: 4,
        id: 'session-v4-curate-wake',
        createdAt: Date.now(),
        cwd: tmpDir,
        isSeeded: false,
        delegationDepth: 0,
      })
      sess.append('turn/start', { turn: 1 })
      sess.append('step/start', { turn: 1, step: 1 })
      sess.append('system/message', {
        turn: 1,
        step: 1,
        message: { id: 'sys-1', role: 'system', content: [{ type: 'text', text: 'sys-head' }], source: { kind: 'system-prompt' } },
      }, { surfaceOp: 'append' })
      sess.append('user/message', { id: 'u-1', role: 'user', content: [{ type: 'text', text: '晚安' }], source: { kind: 'user' } }, { surfaceOp: 'append' })
      sess.append('assistant/message', {
        turn: 1,
        step: 1,
        stream: [],
        message: { id: 'a-1', role: 'assistant', content: [{ type: 'text', text: '晚安呀' }], source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' } },
      }, { surfaceOp: 'append' })
      sess.append('step/end', { turn: 1, step: 1 })
      sess.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

      const startSeqBefore = sess.snapshotEvents().slice(-1)[0].seq
      sess.append('turn/start', { turn: 2 })
      sess.append('step/start', { turn: 2, step: 1 })
      sess.append('user/message', {
        id: 'wake-1',
        role: 'user',
        content: [{ type: 'text', text: '[定时记忆自理] 请按需整理' }],
        source: { kind: CURATE_WAKE_SOURCE_KIND, wakeId: 'w-v4' },
      }, { surfaceOp: 'append' })
      sess.append('assistant/message', {
        turn: 2,
        step: 1,
        stream: [],
        message: { id: 'a-wake', role: 'assistant', content: [{ type: 'text', text: '看完了，都很干净。' }], source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' } },
      }, { surfaceOp: 'append' })
      sess.append('step/end', { turn: 2, step: 1 })
      sess.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

      const foldRes = await foldCurationWakeTurn({
        events: sess.snapshotEvents(),
        wakeMeta: { wakeId: 'w-v4', wakeMsgId: 'wake-1', startSeqBefore, startedAt: Date.now() },
        summaryNote: '检查完毕无需修改',
        appendTombstone: async (tomb) => {
          sess.append(
            'user/message',
            { id: tomb.id, role: 'user', content: tomb.content, source: tomb.source },
            { surfaceOp: tomb.surfaceOp, sourceEventSeqs: tomb.sourceEventSeqs }
          )
          return { appended: true }
        },
      })
      assert.equal(foldRes.folded, true)
      v4.restoreReleasedV4Artifact(
        { header: sess.header, inheritedEventCount: 0, events: sess.snapshotEvents() },
        dshSession.KNOWN_SESSION_EVENT_TYPES
      )
      const derivedTexts = sess.deriveMessages().map((m) => m.content?.[0]?.text || '')
      assert.ok(derivedTexts.some((t) => t.includes('[记忆自理') && t.includes('检查完毕无需修改')))
      assert.equal(derivedTexts.includes('看完了，都很干净。'), false)
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('4. v0.4.0 回归：agent/pre-step waterfall (payload, next) 契约（透传 / startsRequestSeries / reject 安全）', async () => {
  const tmpDir = makeTempDir()
  try {
    const dshHome = path.join(tmpDir, '.dsh')
    const configPath = path.join(dshHome, 'companion-compact', 'config.json')
    const curationDir = resolveCurationDir(null, { configPath, dshHome })
    const handlers = new Map()
    const fakeCtx = {
      get: (k) => (k === 'dshHomePath' ? () => dshHome : null),
      on(eventName, fn) {
        if (!handlers.has(eventName)) handlers.set(eventName, [])
        handlers.get(eventName).push(fn)
        return () => {}
      },
      logger: { info() {}, warn() {} },
    }
    apply(fakeCtx, { configPath, dshHome })
    const preStepList = handlers.get('agent/pre-step') || []
    assert.equal(preStepList.length, 1)
    const preStep = preStepList[0]

    const sid = 'session-prestep-waterfall'
    const baseMsg = { id: 'm1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }
    const makePayload = (aborted = false) => ({
      agent: { id: sid, session: { id: sid, header: { id: sid } } },
      messages: [baseMsg],
      turn: 1,
      step: 1,
      signal: { aborted },
    })

    let nextCalled = 0
    const d1 = await preStep(makePayload(false), async () => {
      nextCalled += 1
      return { kind: 'enter', messages: [baseMsg] }
    })
    assert.equal(nextCalled, 1)
    assert.equal(d1.kind, 'enter')
    assert.equal(d1.messages.length, 1)
    assert.equal(d1.startsRequestSeries, undefined)

    const armedState = loadCurationState(curationDir, sid)
    armedState.pendingSyncIdentityHead = {
      id: 'sync_test_waterfall',
      requestedAt: Date.now(),
      reason: '测试刷新',
      origin: 'fish',
      mode: 'instant',
      status: 'pending',
      armedForNextStep: true,
    }
    saveCurationState(curationDir, sid, armedState)
    const dReject = await preStep(makePayload(false), async () => ({ kind: 'reject', reason: 'busy' }))
    assert.equal(dReject.kind, 'reject')
    assert.equal(dReject.startsRequestSeries, undefined)

    const dAborted = await preStep(makePayload(true), async () => ({ kind: 'enter', messages: [baseMsg] }))
    assert.equal(dAborted.kind, 'enter')
    assert.equal(dAborted.startsRequestSeries, undefined)

    const dArmed = await preStep(makePayload(false), async () => ({ kind: 'enter', messages: [baseMsg] }))
    assert.equal(dArmed.kind, 'enter')
    assert.equal(dArmed.messages.length, 1)
    assert.equal(dArmed.startsRequestSeries, true)

    const dAfter = await preStep(makePayload(false), async () => ({ kind: 'enter', messages: [baseMsg] }))
    assert.equal(dAfter.kind, 'enter')
    assert.equal(dAfter.startsRequestSeries, undefined)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('5. v0.4.0 回归：分节 system/message 按节名保护（head / identity / beliefs / rules 全保留，仅折旧版同节）', () => {
  const mkSys = (seq, section, text, extra = {}) => ({
    seq,
    type: 'system/message',
    surfaceOp: 'append',
    data: {
      message: {
        id: `sys-${seq}`,
        role: 'system',
        content: [{ type: 'text', text }],
        source: section ? { kind: 'system-section', section } : { kind: 'system-prompt' },
      },
      ...extra,
    },
  })

  assert.deepEqual(extractSystemSectionKeys(mkSys(1, 'fish:identity', '你是大肥鱼')), ['fish:identity'])
  assert.deepEqual(extractSystemSectionKeys({ seq: 2, type: 'system/message', data: { section: 'fish:beliefs', message: { content: [{ type: 'text', text: '信念' }] } } }), ['fish:beliefs'])
  assert.deepEqual(extractSystemSectionKeys({ seq: 3, type: 'system/message', content: '[fish:rules]\n规矩' }), ['fish:rules'])
  assert.deepEqual(extractSystemSectionKeys(mkSys(4, '', '整段无节名提示词')), [])

  const pad = '日常聊天内容填充片段。'.repeat(120)
  const events = [
    mkSys(1, 'harness:identity', '宿主头节点提示词'),
    mkSys(2, 'fish:identity', '## 你是谁\n你是大肥鱼（当前生效身份）'),
    mkSys(3, 'fish:beliefs', '旧版信念 v1'),
    mkSys(4, 'fish:rules', '旧版规矩 v1'),
    { seq: 5, type: 'turn/start', data: { turn: 1 } },
    { seq: 6, type: 'user/message', content: `第一轮：${pad}`, surfaceOp: 'append' },
    { seq: 7, type: 'assistant/message', content: [{ type: 'text', text: `回复一：${pad}` }], surfaceOp: 'append' },
    { seq: 8, type: 'turn/end', data: { turn: 1 } },
    mkSys(9, 'fish:beliefs', '新版信念 v2'),
    { seq: 10, type: 'turn/start', data: { turn: 2 } },
    { seq: 11, type: 'user/message', content: `第二轮：${pad}`, surfaceOp: 'append' },
    { seq: 12, type: 'assistant/message', content: [{ type: 'text', text: `回复二：${pad}` }], surfaceOp: 'append' },
    { seq: 13, type: 'turn/end', data: { turn: 2 } },
    mkSys(14, 'fish:rules', '新版规矩 v2'),
    { seq: 15, type: 'turn/start', data: { turn: 3 } },
    { seq: 16, type: 'user/message', content: '最近一轮保留', surfaceOp: 'append' },
    { seq: 17, type: 'assistant/message', content: [{ type: 'text', text: '好的' }], surfaceOp: 'append' },
    { seq: 18, type: 'turn/end', data: { turn: 3 } },
  ]

  const activeSurface = getActiveSurfaceEvents(events)
  const prot = findProtectedSystemIndices(activeSurface)
  const protectedSeqs = [...prot.protectedIndices].map((i) => activeSurface[i].seq).sort((a, b) => a - b)
  assert.deepEqual(protectedSeqs, [1, 2, 9, 14])
  assert.equal(detectIdentityHeadDrift(activeSurface).hasDrift, false)

  const plan = planCompaction(events, {
    ...DEFAULT_CONFIG,
    enabled: true,
    thresholdChars: 200,
    thresholdContextPercent: 0,
    keepRecentTurns: 1,
    minTurnsSinceLastCompact: 0,
  })
  assert.equal(plan.shouldCompact, true)
  const compactedSeqs = new Set(plan.runs.flatMap((r) => r.surfaceNodes))
  assert.equal(compactedSeqs.has(1), false)
  assert.equal(compactedSeqs.has(2), false)
  assert.equal(compactedSeqs.has(9), false)
  assert.equal(compactedSeqs.has(14), false)
  assert.equal(compactedSeqs.has(3), true)
  assert.equal(compactedSeqs.has(4), true)
})

test('6. v0.4.0 回归：单步 usage 异常跌落抗抖 + sync_identity_head/唤醒分段折叠绝不写入空 content 用户消息', async () => {
  const outlierEvents = [
    { seq: 1, type: 'request/context', data: { provider: 'ark', model: 'deepseek-v4-1-flash', contextWindow: 1048576 } },
    { seq: 2, type: 'turn/start', data: { turn: 1 } },
    { seq: 3, type: 'user/message', content: 'x', surfaceOp: 'append' },
    { seq: 4, type: 'assistant/message', data: { usage: { uncachedInputTokens: 167808, cacheReadTokens: 0, cacheWriteTokens: 0 } }, content: [{ type: 'text', text: 'ok' }], surfaceOp: 'append' },
    { seq: 5, type: 'assistant/message', data: { usage: { uncachedInputTokens: 18432, cacheReadTokens: 0, cacheWriteTokens: 0 } }, content: [{ type: 'text', text: 'step2' }], surfaceOp: 'append' },
    { seq: 6, type: 'turn/end', data: { turn: 1 } },
  ]
  const wm = evaluateContextWatermark(outlierEvents, 205709, { ...DEFAULT_CONFIG, thresholdContextPercent: 18 }, -1, null)
  assert.equal(wm.mode, 'context_percent')
  assert.equal(wm.inputTokens, 167808)
  assert.ok(wm.currentPercent > 15 && wm.currentPercent < 17)

  const wakeEvents = [
    { seq: 1, type: 'system/message', content: 'sys', surfaceOp: 'append' },
    { seq: 2, type: 'user/message', content: '[定时记忆自理]', source: { kind: CURATE_WAKE_SOURCE_KIND, wakeId: 'w2' }, surfaceOp: 'append' },
    { seq: 3, type: 'user/message', content: 'runtime', source: { kind: 'runtime-context' }, surfaceOp: 'append' },
    { seq: 4, type: 'assistant/message', content: [{ type: 'text', text: '整理完了' }], surfaceOp: 'append' },
  ]
  const written = []
  const foldRes = await foldCurationWakeTurn({
    events: wakeEvents,
    wakeMeta: { wakeId: 'w2', startSeqBefore: 1, startedAt: Date.now() },
    appendTombstone: async (tomb) => {
      written.push(tomb)
      return { appended: true }
    },
  })
  assert.equal(foldRes.folded, true)
  assert.equal(written.length, 2)
  for (const t of written) {
    assert.ok(Array.isArray(t.content) && t.content.length > 0, '绝不能写入空 content: [] 的 user/message')
    assert.ok(String(t.content[0]?.text || '').trim().length > 0)
  }
})

test('7. v1.2.2 回归：Cordis 4.2.1 未 inject 服务属性直读零崩溃（sessions / agents / tokenMeter / typert / tools / llm）', async () => {
  const services = new Map()
  const strictThrow = (name) => {
    throw new Error(`cannot get property "${name}" without inject`)
  }
  const makeStrictCtx = (map) =>
    new Proxy(
      {
        get(name) {
          return map.get(name)
        },
      },
      {
        get(target, prop, receiver) {
          if (prop === 'get' || typeof prop === 'symbol') return Reflect.get(target, prop, receiver)
          if (
            [
              'sessions',
              'agents',
              'tokenMeter',
              'typert',
              'sessionController',
              'tools',
              'llm',
            ].includes(String(prop))
          ) {
            strictThrow(String(prop))
          }
          return Reflect.get(target, prop, receiver)
        },
      }
    )

  const sampleEvents = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', content: '你好', surfaceOp: 'append' },
    { seq: 2, type: 'assistant/message', content: [{ type: 'text', text: '在的' }], surfaceOp: 'append' },
    { seq: 3, type: 'turn/end', data: { turn: 1 } },
  ]
  const fakeAgent = {
    id: 'sid-cordis-strict',
    followup: async () => ({ ok: true }),
    ctx: makeStrictCtx(
      new Map([
        [
          'tools',
          {
            get: (name) => (name === TOOL_NAME ? { name } : undefined),
          },
        ],
      ])
    ),
  }

  services.set('sessions', {
    getEvents: async (sid) => (sid === 'sid-cordis-strict' ? sampleEvents : []),
  })
  services.set('agents', {
    get: (sid) => (sid === 'sid-cordis-strict' ? fakeAgent : null),
  })
  services.set('tokenMeter', {
    contextPressure: () => ({ pressureTokens: 12000, contextWindow: 128000 }),
  })
  services.set('llm', { complete: async () => 'ok' })

  const strictCtx = makeStrictCtx(services)
  assert.throws(() => strictCtx.sessions, /without inject/)
  assert.equal(safeGetService(strictCtx, 'sessions') !== null, true)
  assert.equal(safeGetService(strictCtx, 'missingSvc'), null)

  const gotEvents = await resolveSessionEvents(strictCtx, null, 'sid-cordis-strict', null, '')
  assert.equal(Array.isArray(gotEvents), true)
  assert.equal(gotEvents.length, 4)

  const wakeAgent = await resolveHostAgentForWake(strictCtx, 'sid-cordis-strict')
  assert.equal(wakeAgent, fakeAgent)

  const probe = await probeCurationExecutionMode({
    ctx: strictCtx,
    sessionId: 'sid-cordis-strict',
    events: sampleEvents,
    config: { ...DEFAULT_CONFIG, curatePolicy: 'auto' },
    toolName: TOOL_NAME,
    state: { lastProbe: null },
  })
  assert.equal(probe.mode, 'wake')

  // 若本机存在真实 Cordis，额外验证真实未 inject 子插件上下文
  const cordisCandidates = [
    process.env.DSH_NODE_MODULES ? path.join(process.env.DSH_NODE_MODULES, 'cordis', 'lib', 'index.js') : '',
    '/opt/dsh/node_modules/cordis/lib/index.js',
  ].filter(Boolean)
  const cordisPath = cordisCandidates.find((p) => fs.existsSync(p))
  if (cordisPath) {
    const { Context } = await import(pathToFileURL(cordisPath).href)
    const root = new Context()
    root.provide('sessions')
    root.set('sessions', { getEvents: async () => sampleEvents })
    root.provide('agents')
    root.set('agents', { get: () => fakeAgent })
    let childCtx = null
    root.plugin((c) => {
      childCtx = c
    })
    assert.throws(() => childCtx.sessions, /without inject/)
    const realGot = await resolveSessionEvents(childCtx, null, 'sid-cordis-strict', null, '')
    assert.equal(realGot.length, 4)
    const realAgent = await resolveHostAgentForWake(childCtx, 'sid-cordis-strict')
    assert.equal(realAgent, fakeAgent)
  }
})
