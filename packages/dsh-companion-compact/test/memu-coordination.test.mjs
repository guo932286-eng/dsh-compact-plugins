import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { isMemuInternalSession, matchTargetSession } from '../lib/storage/config.mjs'
import {
  MEMU_COORDINATION_PROTOCOL,
  applyCursorCap,
  attachMemuService,
  createMemuFoldSession,
  createMemuLink,
  decideMemuGate,
  describeMemuLinkage,
  getMemuSyncState,
  readLegacyMemuSync,
  resolveMemuDataDir,
} from '../lib/host/memu-coordination.mjs'
import {
  computeProtectedSurfaceIndices,
  getActiveSurfaceEvents,
  isMemuAnchorEvent,
  isMemuGuideEvent,
  planCompaction,
  stripMetadataNoise,
} from '../lib/core/planner.mjs'
import { runCompactionForSession, runTailPruneForSession } from '../lib/index.js'

const SID = 'session-memu-coord-1'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'compact-memu-'))
}

function userMsg(seq, id, text) {
  return {
    seq,
    type: 'user/message',
    surfaceOp: 'append',
    data: { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
  }
}

function assistantMsg(seq, id, text) {
  return {
    seq,
    type: 'assistant/message',
    surfaceOp: 'append',
    data: { id, role: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } },
  }
}

function memuMsg(seq, id, text) {
  return {
    seq,
    type: 'user/message',
    surfaceOp: 'append',
    data: { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'plugin:dsh-memu-memory', form: 'recall' } },
  }
}

/** 8 轮对话；第 1 轮前有旧 guide，第 2 轮夹一条 MemU 召回，第 3 轮前有最新 guide 与 anchor。 */
function buildEvents() {
  const events = []
  let seq = 0
  const body = (n) => `第${n}轮聊到的生活细节：${'今天一起散步看晚霞'.repeat(60)}`
  for (let t = 1; t <= 8; t += 1) {
    events.push({ seq: seq++, type: 'turn/start', data: { turn: t } })
    if (t === 1) events.push(memuMsg(seq++, 'memu-guide-old', '<memory-guide>旧规则</memory-guide>'))
    if (t === 2) events.push(memuMsg(seq++, 'memu-recall-2', '<memory-context>他喜欢猫</memory-context>'))
    if (t === 3) {
      events.push(memuMsg(seq++, 'memu-guide-new', '<memory-guide>新规则</memory-guide>'))
      events.push(memuMsg(seq++, 'memu-anchor', '===== memory anchor =====\n- 核心锚点'))
    }
    events.push(userMsg(seq++, `u-${t}`, body(t)))
    events.push(assistantMsg(seq++, `a-${t}`, body(t)))
    events.push({ seq: seq++, type: 'turn/end', data: { turn: t, reason: { kind: 'completed' } } })
  }
  return events
}

function writeConfig(dir, patch = {}) {
  const configPath = path.join(dir, 'config.json')
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      enabled: true,
      thresholdChars: 4000,
      keepRecentTurns: 2,
      memuEmergencyPercent: 500,
      minBatchTurns: 0,
      minBatchChars: 0,
      useLlm: false,
      maxRunsPerTurn: 4,
      ...patch,
    })
  )
  return configPath
}

function makeSession(events) {
  const appended = []
  return {
    appended,
    session: {
      id: SID,
      header: { id: SID },
      log: events,
      get surface() {
        return { nodes: getActiveSurfaceEvents(events).map((e) => e.seq) }
      },
      appendEvent(ev) {
        appended.push(ev)
      },
    },
  }
}

function fakeService({ state = {}, begin = null, commitThrows = false, renew = null } = {}) {
  const calls = { sync: 0, begin: [], renew: [], commit: [], abort: [] }
  const service = {
    protocol: MEMU_COORDINATION_PROTOCOL,
    version: 1,
    getSessionSyncState(sid) {
      calls.sync += 1
      return {
        bound: true,
        libraryId: 'lib_test',
        checkedThroughSeq: 1000,
        pendingThroughSeq: null,
        checkedAt: null,
        consolidating: { active: false, kind: null, leaseUntil: null },
        ...state,
      }
    },
    beginExternalCompaction(sid, opts) {
      calls.begin.push({ sid, opts })
      return begin ?? { ok: true, token: 'tok-1', leaseUntil: Date.now() + 120_000, checkedThroughSeq: 1000 }
    },
    renewExternalCompaction(token, opts) {
      calls.renew.push({ token, opts })
      return renew ?? { ok: true, leaseUntil: Date.now() + 120_000 }
    },
    commitExternalCompaction(token, payload) {
      calls.commit.push({ token, payload })
      if (commitThrows) throw new TypeError('preservedGuide and preservedAnchor must be explicit booleans')
      return {
        ok: true,
        releasedMessageIds: payload.foldedMessageIds.filter((id) => id.startsWith('memu-')),
        releasedMemoryIds: ['m-1'],
        leaseReleased: true,
      }
    },
    abortExternalCompaction(token) {
      calls.abort.push(token)
      return { ok: true }
    },
  }
  return { service, calls }
}

function linkWith(service) {
  const link = createMemuLink()
  assert.equal(attachMemuService(link, service), true)
  return link
}

async function runAuto(dir, events, link, extra = {}) {
  const { session, appended } = makeSession(events)
  const res = await runCompactionForSession({}, session, {
    configPath: extra.configPath ?? writeConfig(dir, extra.config),
    dshHome: dir,
    forceTargetMatch: true,
    autoTrigger: true,
    memuLink: link,
    ...extra.options,
  })
  return { res, appended }
}

test('MemU 服务挂载：协议与版本必须匹配，否则不挂载', () => {
  const link = createMemuLink()
  assert.equal(attachMemuService(link, { protocol: 'other', version: 1, getSessionSyncState() {} }), false)
  assert.equal(link.service, null)
  assert.equal(link.protocolMismatch, true)
  assert.equal(attachMemuService(link, { protocol: MEMU_COORDINATION_PROTOCOL, version: 2, getSessionSyncState() {} }), false)
  const { service } = fakeService()
  assert.equal(attachMemuService(link, service), true)
  assert.equal(link.protocolMismatch, false)
})

test('旧版只读兜底：未安装零侵入、损坏视为未知、内部子会话识别、游标不取较大值、租约判断', () => {
  const dir = tmpDir()
  try {
    const memuDir = path.join(dir, 'memu')
    // 未安装
    const none = readLegacyMemuSync(SID, { memuDataDir: memuDir })
    assert.equal(none.installed, false)
    assert.equal(getMemuSyncState(createMemuLink(), SID, { memuDataDir: memuDir }).source, 'none')

    fs.mkdirSync(memuDir, { recursive: true })
    fs.writeFileSync(path.join(memuDir, 'state.json'), '{ broken')
    const broken = readLegacyMemuSync(SID, { memuDataDir: memuDir })
    assert.equal(broken.installed, true)
    assert.equal(broken.known, false)

    const now = 1_800_000_000_000
    fs.writeFileSync(
      path.join(memuDir, 'state.json'),
      JSON.stringify({
        sessions: {
          [SID]: { libraryId: 'lib_a', lastSleepSeq: 900 },
          'session-fork-1': { libraryId: 'lib_a', consolidationFork: true },
        },
      })
    )
    fs.writeFileSync(
      path.join(memuDir, 'consolidation.json'),
      JSON.stringify({
        sessions: {
          [SID]: {
            checked: { fromSeq: 0, throughSeq: 40, status: 'completed' },
            pending: { fromSeq: 41, throughSeq: 80 },
            inflight: { jobId: 'j1', kind: 'consolidate', leaseUntil: now + 60_000 },
          },
        },
      })
    )
    const sync = readLegacyMemuSync(SID, { memuDataDir: memuDir, nowMs: now })
    assert.equal(sync.bound, true)
    assert.equal(sync.checkedThroughSeq, 40, '账本有检查结果时不得被 lastSleepSeq=900 抬高')
    assert.equal(sync.pendingThroughSeq, 80)
    assert.equal(sync.consolidating.active, true)
    assert.equal(readLegacyMemuSync(SID, { memuDataDir: memuDir, nowMs: now + 120_000 }).consolidating.active, false)
    assert.equal(readLegacyMemuSync('session-fork-1', { memuDataDir: memuDir }).internal, true)

    // 账本完全没有该会话时才回退兼容字段
    fs.writeFileSync(path.join(memuDir, 'consolidation.json'), JSON.stringify({ sessions: {} }))
    assert.equal(readLegacyMemuSync(SID, { memuDataDir: memuDir }).checkedThroughSeq, 900)

    // 环境变量优先
    assert.equal(resolveMemuDataDir({ dshHome: dir, env: { DSH_MEMU_MEMORY_HOME: memuDir } }), memuDir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('协同决策：未知状态有限让路、整理中让路/手动拒绝/紧急放行、游标裁剪按原文末尾', () => {
  const link = createMemuLink()
  const unknown = { source: 'legacy', known: false, bound: false, internal: false }
  const t0 = 1_000_000
  assert.equal(decideMemuGate(link, unknown, { mode: 'auto', config: { memuUnknownMaxYieldMin: 20 }, sessionKey: 's', nowMs: t0 }).proceed, false)
  assert.equal(decideMemuGate(link, unknown, { mode: 'auto', config: { memuUnknownMaxYieldMin: 20 }, sessionKey: 's', nowMs: t0 + 19 * 60_000 }).proceed, false)
  assert.equal(decideMemuGate(link, unknown, { mode: 'auto', config: { memuUnknownMaxYieldMin: 20 }, sessionKey: 's', nowMs: t0 + 21 * 60_000 }).proceed, true)
  assert.equal(decideMemuGate(link, unknown, { mode: 'manual', sessionKey: 'x', nowMs: t0 }).proceed, true)

  const busy = { source: 'service', known: true, bound: true, internal: false, checkedThroughSeq: 10, consolidating: { active: true } }
  assert.equal(decideMemuGate(link, busy, { mode: 'auto' }).reason, 'memu_consolidating')
  assert.equal(decideMemuGate(link, busy, { mode: 'manual' }).proceed, false)
  // 协议红线：整理中即便关闭记忆或处于紧急水位，同样必须让路（不绕过互斥）
  assert.equal(decideMemuGate(link, busy, { mode: 'emergency' }).proceed, false)
  assert.equal(decideMemuGate(link, busy, { mode: 'emergency' }).reason, 'memu_consolidating')
  assert.equal(
    decideMemuGate(link, { ...busy, memoryActive: false, consolidationEligible: false }, { mode: 'auto' }).proceed,
    false
  )

  const idle = { ...busy, consolidating: { active: false } }
  assert.equal(decideMemuGate(link, idle, { mode: 'auto' }).cursorCap, 10)
  assert.equal(decideMemuGate(link, { ...idle, checkedThroughSeq: 0 }, { mode: 'auto' }).cursorCap, 0, '0 是有效游标')
  assert.equal(decideMemuGate(link, idle, { mode: 'auto', config: { memuRespectCursor: false } }).cursorCap, null)
  assert.equal(decideMemuGate(link, { ...idle, checkedThroughSeq: null, pendingThroughSeq: 120 }, { mode: 'auto' }).cursorCap, -1)
  // 旧版 v1 缺 consolidationEligible 字段：双空游标不得当通行证，必须暂缓（cursorCap=-1）
  const uninit = decideMemuGate(link, { ...idle, checkedThroughSeq: null, pendingThroughSeq: null }, { mode: 'auto' })
  assert.equal(uninit.cursorCap, -1)
  assert.equal(uninit.coordinate, true)
  assert.equal(uninit.reason, 'cursor_capped')
  // 新版 v1：consolidationEligible === false（关闭记忆或仅开全局记忆）按自身水位折叠，且仍须申请许可并提交结果
  const closedMem = decideMemuGate(link, { ...idle, checkedThroughSeq: null, memoryActive: false, consolidationEligible: false }, { mode: 'auto' })
  assert.equal(closedMem.cursorCap, null)
  assert.equal(closedMem.coordinate, true)
  assert.equal(closedMem.reason, 'memu_consolidation_ineligible')
  const globalOnly = decideMemuGate(link, { ...idle, checkedThroughSeq: null, memoryActive: true, consolidationEligible: false }, { mode: 'auto' })
  assert.equal(globalOnly.cursorCap, null)
  assert.equal(globalOnly.coordinate, true)
  assert.equal(globalOnly.reason, 'memu_consolidation_ineligible')
  // 私有记忆刚开启（consolidationEligible: true）且尚无已核验游标：本轮暂缓
  const privateNew = decideMemuGate(link, { ...idle, checkedThroughSeq: null, pendingThroughSeq: null, memoryActive: true, consolidationEligible: true }, { mode: 'auto' })
  assert.equal(privateNew.cursorCap, -1)
  assert.equal(decideMemuGate(link, { ...idle, internal: true }, { mode: 'manual' }).reason, 'memu_internal_session')
  assert.equal(decideMemuGate(link, { ...idle, source: 'legacy' }, { mode: 'auto' }).coordinate, false)

  const runs = [
    { startSeq: 1, endSeq: 8 },
    { startSeq: 30, endSeq: 30, displayEndSeq: 9 },
    { startSeq: 11, endSeq: 20 },
  ]
  assert.deepEqual(applyCursorCap(runs, 10).map((r) => r.startSeq), [1, 30])
})

test('规划保护：只原地保留最新 guide 与 anchor，旧 guide 可折叠；关闭开关后不保护；注入标签不进摘要', () => {
  const events = buildEvents()
  const guideOld = events.find((e) => e.data?.id === 'memu-guide-old')
  const guideNew = events.find((e) => e.data?.id === 'memu-guide-new')
  const anchor = events.find((e) => e.data?.id === 'memu-anchor')
  assert.equal(isMemuGuideEvent(guideOld), true)
  assert.equal(isMemuAnchorEvent(anchor), true)

  const plan = planCompaction(events, { thresholdChars: 2000, keepRecentTurns: 2 }, {})
  assert.equal(plan.shouldCompact, true)
  const folded = new Set(plan.runs.flatMap((r) => r.sourceEventSeqs))
  assert.equal(folded.has(guideNew.seq), false)
  assert.equal(folded.has(anchor.seq), false)
  assert.equal(folded.has(guideOld.seq), true)

  const off = planCompaction(events, { thresholdChars: 2000, keepRecentTurns: 2, memuProtectNodes: false }, {})
  const foldedOff = new Set(off.runs.flatMap((r) => r.sourceEventSeqs))
  assert.equal(foldedOff.has(guideNew.seq), true)

  const surface = getActiveSurfaceEvents(events)
  const map = computeProtectedSurfaceIndices(surface, null, {})
  const reasons = [...map.values()]
  assert.ok(reasons.includes('latest_memu_guide'))
  assert.ok(reasons.includes('latest_memu_anchor'))
  assert.equal([...computeProtectedSurfaceIndices(surface, null, { memuProtectNodes: false }).values()].includes('latest_memu_guide'), false)

  assert.equal(stripMetadataNoise('前文<memory-anchor>锚点</memory-anchor>后文').includes('锚点'), false)
})

test('官方通道：空闲已整理时取许可→写墓碑→一次提交被移除消息 ID（含 MemU 注入），guide/anchor 保留', async () => {
  const dir = tmpDir()
  try {
    const { service, calls } = fakeService()
    const { res, appended } = await runAuto(dir, buildEvents(), linkWith(service))
    assert.equal(res.executed, true)
    assert.ok(appended.length >= 1)
    assert.equal(calls.begin.length, 1)
    assert.equal(calls.begin[0].sid, SID, '传给 MemU 的是宿主原始会话 ID')
    assert.equal(calls.commit.length, 1)
    assert.equal(calls.abort.length, 0)
    const payload = calls.commit[0].payload
    assert.ok(payload.foldedMessageIds.includes('memu-recall-2'))
    assert.ok(payload.foldedMessageIds.includes('u-1'))
    assert.ok(!payload.foldedMessageIds.includes('memu-guide-new'))
    assert.ok(!payload.foldedMessageIds.includes('memu-anchor'))
    assert.ok(!payload.foldedMessageIds.some((id) => appended.some((t) => t.id === id)), '不得包含墓碑自身 ID')
    assert.equal(payload.preservedGuide, true)
    assert.equal(payload.preservedAnchor, true)
    assert.ok(Number.isInteger(payload.foldedRange.startSeq))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('官方通道：游标未覆盖时只折已整理部分 / 完全未整理时等待；整理中自动让路且不申请许可', async () => {
  const dir = tmpDir()
  try {
    const low = fakeService({ state: { checkedThroughSeq: 9 } })
    const r1 = await runAuto(dir, buildEvents(), linkWith(low.service))
    assert.equal(r1.res.executed, true)
    for (const t of r1.appended) {
      const end = Math.max(...t.sourceEventSeqs)
      assert.ok(end <= 9, `折叠末尾 ${end} 超出游标`)
    }

    const pendingWait = fakeService({ state: { checkedThroughSeq: null, pendingThroughSeq: 120 } })
    const r2 = await runAuto(dir, buildEvents(), linkWith(pendingWait.service))
    assert.equal(r2.res.executed, false)
    assert.equal(r2.res.reason, 'memu_cursor_wait')
    assert.equal(pendingWait.calls.begin.length, 0)

    // 旧版 v1 缺 consolidationEligible 字段且双空游标：本轮暂缓，不误放行
    const legacyUnverified = fakeService({ state: { checkedThroughSeq: null, pendingThroughSeq: null } })
    const r2Legacy = await runAuto(dir, buildEvents(), linkWith(legacyUnverified.service))
    assert.equal(r2Legacy.res.executed, false)
    assert.equal(r2Legacy.res.reason, 'memu_cursor_wait')
    assert.equal(legacyUnverified.calls.begin.length, 0)

    // 新版 v1：关闭记忆（memoryActive:false, consolidationEligible:false）或仅全局记忆（memoryActive:true, consolidationEligible:false）
    // 按自身水位折叠，且仍须申请折叠许可（含 throughSeq）并提交结果
    const defaultOff = fakeService({
      state: { checkedThroughSeq: null, pendingThroughSeq: null, memoryActive: false, consolidationEligible: false },
    })
    const rawEvents = buildEvents()
    const r2b = await runAuto(dir, rawEvents, linkWith(defaultOff.service))
    assert.equal(r2b.res.executed, true)
    assert.equal(defaultOff.calls.begin.length, 1)
    assert.ok(Number.isSafeInteger(defaultOff.calls.begin[0].opts?.throughSeq), 'beginExternalCompaction 必须传 throughSeq')
    assert.equal(defaultOff.calls.commit.length, 1)
    const combinedLog = [...rawEvents, ...r2b.appended]
    const rawHumanAfterFold = combinedLog.filter((e) => e.type === 'user/message' && e.data?.source?.kind === 'user')
    assert.ok(rawHumanAfterFold.length >= 6, '折叠后原始人类 user/message 仍在底层日志中，不丢失供 MemU 后续整理')
    assert.equal(rawHumanAfterFold.some((e) => String(e.data?.source?.kind || '').startsWith('plugin:')), false)

    const globalOnly = fakeService({
      state: { checkedThroughSeq: null, pendingThroughSeq: null, memoryActive: true, consolidationEligible: false },
    })
    const r2c = await runAuto(dir, buildEvents(), linkWith(globalOnly.service))
    assert.equal(r2c.res.executed, true)
    assert.equal(globalOnly.calls.begin.length, 1)
    assert.equal(globalOnly.calls.commit.length, 1)

    const busy = fakeService({ state: { consolidating: { active: true, kind: 'consolidate', leaseUntil: Date.now() + 60_000 } } })
    const r3 = await runAuto(dir, buildEvents(), linkWith(busy.service))
    assert.equal(r3.res.reason, 'memu_consolidating')
    assert.equal(r3.appended.length, 0)
    assert.equal(busy.calls.begin.length, 0)

    // 超紧急水位：仅绕过游标，绝不绕过互斥（整理中或申请许可被拒均本轮让路）
    const emergencyCfg = writeConfig(dir, { thresholdChars: 1000, memuEmergencyPercent: 100 })
    const busy2 = fakeService({
      state: { checkedThroughSeq: null, consolidating: { active: true, kind: 'consolidate', leaseUntil: Date.now() + 60_000 } },
      begin: { ok: false, reasonCode: 'lease-held' },
    })
    const r4 = await runAuto(dir, buildEvents(), linkWith(busy2.service), { configPath: emergencyCfg })
    assert.equal(r4.res.executed, false)
    assert.equal(r4.res.reason, 'memu_consolidating')
    assert.equal(busy2.calls.begin.length, 0)

    // 空闲但尚无已核验游标：超紧急水位允许绕过游标，申请许可并提交；但若申请被拒仍须让路
    const emergencyOk = fakeService({ state: { checkedThroughSeq: null, consolidationEligible: true } })
    const r4b = await runAuto(dir, buildEvents(), linkWith(emergencyOk.service), { configPath: emergencyCfg })
    assert.equal(r4b.res.executed, true)
    assert.equal(emergencyOk.calls.begin.length, 1)
    assert.equal(emergencyOk.calls.commit.length, 1)

    const emergencyRefused = fakeService({
      state: { checkedThroughSeq: null, consolidationEligible: true },
      begin: { ok: false, reasonCode: 'lease-held' },
    })
    const r4c = await runAuto(dir, buildEvents(), linkWith(emergencyRefused.service), { configPath: emergencyCfg })
    assert.equal(r4c.res.executed, false)
    assert.equal(r4c.res.reason, 'memu_lease_held')
    assert.equal(emergencyRefused.calls.begin.length, 1)
    assert.equal(emergencyRefused.calls.commit.length, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('官方通道：许可被拒则不写入；全部写入失败撤销许可；提交抛异常撤销许可；未绑定不申请许可', async () => {
  const dir = tmpDir()
  try {
    const refused = fakeService({ begin: { ok: false, reasonCode: 'external-fold-held' } })
    const r1 = await runAuto(dir, buildEvents(), linkWith(refused.service))
    assert.equal(r1.res.executed, false)
    assert.equal(r1.res.reason, 'memu_external_fold_held')
    assert.equal(r1.appended.length, 0)

    const failing = fakeService()
    const { session } = makeSession(buildEvents())
    session.appendEvent = () => {
      throw new Error('surface changed')
    }
    const r2 = await runCompactionForSession({}, session, {
      configPath: writeConfig(dir),
      dshHome: dir,
      forceTargetMatch: true,
      autoTrigger: true,
      memuLink: linkWith(failing.service),
    })
    assert.equal(r2.executed, false)
    assert.equal(failing.calls.begin.length, 1)
    assert.equal(failing.calls.commit.length, 0)
    assert.deepEqual(failing.calls.abort, ['tok-1'])

    const throwing = fakeService({ commitThrows: true })
    const r3 = await runAuto(dir, buildEvents(), linkWith(throwing.service))
    assert.equal(r3.res.executed, true)
    assert.equal(throwing.calls.commit.length, 1)
    assert.deepEqual(throwing.calls.abort, ['tok-1'])

    const unbound = fakeService({ state: { bound: false, checkedThroughSeq: null } })
    const r4 = await runAuto(dir, buildEvents(), linkWith(unbound.service))
    assert.equal(r4.res.executed, true)
    assert.equal(unbound.calls.begin.length, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('内部整理子会话绝不压缩；memuCoordination=off 完全跳过；手动尾巴清理遇整理中拒绝', async () => {
  const dir = tmpDir()
  try {
    const memuDir = path.join(dir, 'memu')
    fs.mkdirSync(memuDir, { recursive: true })
    fs.writeFileSync(path.join(memuDir, 'state.json'), JSON.stringify({ sessions: { [SID]: { libraryId: 'lib_a', consolidationFork: true } } }))
    const { service, calls } = fakeService()
    const r1 = await runAuto(dir, buildEvents(), linkWith(service), { options: { memuDataDir: memuDir } })
    assert.equal(r1.res.reason, 'memu_internal_session')
    assert.equal(r1.appended.length, 0)

    const r2 = await runAuto(dir, buildEvents(), linkWith(service), {
      config: { memuCoordination: 'off' },
      options: { memuDataDir: memuDir },
    })
    assert.equal(r2.res.executed, true)
    assert.equal(calls.sync, 1, 'off 时不再查询 MemU')
    assert.equal(calls.begin.length, 0)

    const busy = fakeService({ state: { consolidating: { active: true, kind: 'consolidate', leaseUntil: Date.now() + 60_000 } } })
    const events = buildEvents()
    const { session, appended } = makeSession(events)
    const target = events.find((e) => e.data?.id === 'u-2')
    const pruneRes = await runTailPruneForSession({}, session, {
      configPath: writeConfig(dir),
      dshHome: dir,
      forceTargetMatch: true,
      manualTrigger: true,
      seqs: [target.seq],
      memuLink: linkWith(busy.service),
    })
    assert.equal(pruneRes.executed, false)
    assert.equal(pruneRes.reason, 'memu_consolidating')
    assert.equal(appended.length, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('折叠许可会话：长摘要期间临近过期自动续期，续期失败停止后续写入', async () => {
  const { service, calls } = fakeService({ begin: { ok: true, token: 'tok-2', leaseUntil: 1000 + 10_000 } })
  let now = 1000
  const link = linkWith(service)
  const fold = createMemuFoldSession({
    link,
    sessionId: SID,
    events: buildEvents(),
    gate: { coordinate: true },
    nowFn: () => now,
  })
  service.renewExternalCompaction = (token, opts) => {
    calls.renew.push({ token, opts })
    return { ok: true, leaseUntil: now + 10_000 }
  }
  assert.equal((await fold.beforeWrite()).ok, true)
  fold.recordWrite({ sourceEventSeqs: [2, 3] })
  now = 1000 + 5_000
  assert.equal((await fold.beforeWrite()).ok, true)
  assert.equal(calls.renew.length, 1)
  service.renewExternalCompaction = () => ({ ok: false, reasonCode: 'reservation-inactive' })
  now += 200_000
  const second = await fold.beforeWrite()
  assert.equal(second.ok, false)
  assert.equal(second.reason, 'memu_lease_lost')
  const status = await fold.finish()
  assert.equal(calls.commit.length, 1)
  assert.equal(status.outcome, 'committed')
})

test('externalFold.active 提前让路、reservation-expired 补调通知、service.internal 与单类型 describeMemuLinkage', async () => {
  // 1) externalFold.active === true 时 auto/manual 在调用模型前提前让路，emergency 允许继续
  const link = createMemuLink()
  const heldSync = {
    source: 'service',
    known: true,
    bound: true,
    internal: false,
    checkedThroughSeq: 100,
    consolidating: { active: false, kind: null, leaseUntil: null },
    externalFold: { active: true, leaseUntil: Date.now() + 60_000, throughSeq: 50 },
  }
  assert.equal(decideMemuGate(link, heldSync, { mode: 'auto' }).proceed, false)
  assert.equal(decideMemuGate(link, heldSync, { mode: 'auto' }).reason, 'memu_external_fold_held')
  assert.equal(decideMemuGate(link, heldSync, { mode: 'manual' }).proceed, false)
  assert.equal(decideMemuGate(link, heldSync, { mode: 'manual' }).reason, 'memu_external_fold_held')
  assert.equal(decideMemuGate(link, heldSync, { mode: 'emergency' }).proceed, false)
  assert.equal(decideMemuGate(link, heldSync, { mode: 'emergency' }).reason, 'memu_external_fold_held')

  // 2) commit 返回 reservation-expired 且已有成功写入时，自动补调一次幂等 notifyExternalCompaction
  const notifyCalls = []
  const { service, calls } = fakeService()
  service.commitExternalCompaction = (token, payload) => {
    calls.commit.push({ token, payload })
    return { ok: false, reasonCode: 'reservation-expired' }
  }
  service.notifyExternalCompaction = (sid, payload) => {
    notifyCalls.push({ sid, payload })
    return { releasedMessageIds: payload.foldedMessageIds, releasedMemoryIds: ['mem-expired'] }
  }
  const fold = createMemuFoldSession({
    link: linkWith(service),
    sessionId: SID,
    events: buildEvents(),
    gate: { coordinate: true },
  })
  assert.equal((await fold.beforeWrite()).ok, true)
  fold.recordWrite({ sourceEventSeqs: [2, 3, 4] })
  const st = await fold.finish()
  assert.equal(calls.commit.length, 1)
  assert.equal(notifyCalls.length, 1)
  assert.deepEqual(notifyCalls[0].payload.foldedMessageIds, ['u-1', 'a-1'])
  assert.equal(st.outcome, 'committed_via_notify')
  assert.equal(st.releasedMemoryIds, 1)

  // 3) 服务直接返回 internal / consolidationFork 时免读盘识别，且 describeMemuLinkage 省略 null 可选键
  const { service: svcInternal } = fakeService({
    state: {
      bound: true,
      internal: true,
      checkedThroughSeq: null,
      pendingThroughSeq: null,
      externalFold: { active: true, leaseUntil: Date.now() + 30_000, throughSeq: null },
    },
  })
  const internalLink = linkWith(svcInternal)
  const sync = getMemuSyncState(internalLink, SID, { memuDataDir: '/nonexistent-dir-should-not-matter' })
  assert.equal(sync.internal, true)
  assert.equal(sync.externalFold.active, true)
  const desc = describeMemuLinkage(internalLink, sync)
  assert.equal(desc.channel, 'service')
  assert.equal(desc.internal, true)
  assert.equal(desc.externalFold, true)
  assert.equal(Object.prototype.hasOwnProperty.call(desc, 'checkedThroughSeq'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(desc, 'pendingThroughSeq'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(desc, 'degraded'), false)
})

test('MemU 1.6.x 适配：剥离 <memory-working>/<memory-continuity>/<memory-recall>，并拦截未绑定内部子会话与 memoryOwnerSessionId', () => {
  // 1) 1.6.x 新增标签整块剥离，且保留正文；含 <memory-working> 的 Anchor 节点仍可识别保护
  const noisy = [
    '<memory-working>\n当前会话工作集（最近 2 条）\n[用户] 上一句\n</memory-working>',
    '<memory-continuity>现在：19:30 · 上次在这里聊：今天 18:00</memory-continuity>',
    '<memory-recall>旧召回片段</memory-recall>',
    '这句是真人原话',
  ].join('\n')
  assert.equal(stripMetadataNoise(noisy), '这句是真人原话')

  const combinedAnchor = memuMsg(
    10,
    'memu-anchor-164',
    '<memory-working>\n工作集\n</memory-working>\n\n<memory-continuity>现在：19:30</memory-continuity>\n\n===== memory anchor =====\n- 核心记忆'
  )
  assert.equal(isMemuAnchorEvent(combinedAnchor), true)

  // 2) 未绑定 MemU 内部子会话（如 memu-maintenance-* / memu-consolidate-*）在 matchTargetSession 与协同门禁均被硬拦截
  for (const internalId of [
    'memu-maintenance-abc123',
    'session-memu-consolidate-xyz',
    'memu-worker-01',
    'memu-fork-99',
  ]) {
    assert.equal(isMemuInternalSession(internalId), true)
    const m = matchTargetSession({ sessionId: internalId, cwd: '/tmp/any' }, { targetMode: 'all' })
    assert.equal(m.matched, false)
    assert.equal(m.reason, 'memu_internal_session')

    // 即使官方服务对未绑定会话返回 bound:false, internal:false，协同层仍应判为 internal 并拦下
    const { service } = fakeService({ state: { bound: false, internal: false, checkedThroughSeq: null } })
    const link = linkWith(service)
    const sync = getMemuSyncState(link, internalId)
    assert.equal(sync.internal, true)
    const gate = decideMemuGate(link, sync, { mode: 'emergency' })
    assert.equal(gate.proceed, false)
    assert.equal(gate.reason, 'memu_internal_session')
  }

  // 3) 派生整理预设 memu-fork-* 在 isMemuInternalSession 与 matchTargetSession 中均被拦截
  assert.equal(isMemuInternalSession('session-random-fork-1', { agentPreset: 'memu-fork-123' }), true)
  assert.equal(isMemuInternalSession('session-random-fork-2', { header: { agentPreset: 'memu-fork-abc' } }), true)
  const mFork = matchTargetSession(
    { sessionId: 'session-random-fork-3', cwd: '/tmp/any', agentPreset: 'memu-fork-xyz' },
    { targetMode: 'all' }
  )
  assert.equal(mFork.matched, false)
  assert.equal(mFork.reason, 'memu_internal_session')

  // 4) 旧版兜底同样识别 1.6.x binding.memoryOwnerSessionId
  const dir = tmpDir()
  try {
    fs.writeFileSync(
      path.join(dir, 'state.json'),
      JSON.stringify({ sessions: { 'session-worker-owner-1': { libraryId: 'lib_a', memoryOwnerSessionId: SID } } })
    )
    const legacy = readLegacyMemuSync('session-worker-owner-1', { memuDataDir: dir })
    assert.equal(legacy.internal, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('MemU v1 写入前重查 getSessionSyncState：长摘要期间开启私有记忆或绑定变化时放弃旧摘要', async () => {
  const dir = tmpDir()
  try {
    // 场景 A：初始关闭记忆（consolidationEligible: false），长摘要期间用户开启私有记忆（consolidationEligible: true, checkedThroughSeq: null）
    let currentState = {
      bound: true,
      internal: false,
      memoryActive: false,
      consolidationEligible: false,
      checkedThroughSeq: null,
      pendingThroughSeq: null,
      consolidating: { active: false, kind: null, leaseUntil: null },
      externalFold: { active: false, leaseUntil: null, throughSeq: null },
    }
    const beginCalls = []
    const service = {
      protocol: 'dsh.memu-coordination',
      version: 1,
      getSessionSyncState: () => ({ ...currentState }),
      beginExternalCompaction: (sid, opts) => {
        beginCalls.push({ sid, opts })
        return { ok: true, token: 'tok-recheck', leaseUntil: Date.now() + 300_000 }
      },
      commitExternalCompaction: () => ({ ok: true }),
      abortExternalCompaction: () => ({ ok: true }),
    }
    const { session, appended } = makeSession(buildEvents())
    const res = await runCompactionForSession({}, session, {
      configPath: writeConfig(dir, { useLlm: true }),
      dshHome: dir,
      forceTargetMatch: true,
      autoTrigger: true,
      memuLink: linkWith(service),
      summarizer: async () => {
        // 模拟长摘要耗时期间，用户开启了私有记忆且尚未完成核验
        currentState = {
          ...currentState,
          memoryActive: true,
          consolidationEligible: true,
          checkedThroughSeq: null,
        }
        return { text: '- 一段完整的测试摘要，长度足够通过质量检查。' }
      },
    })
    assert.equal(res.executed, false)
    assert.equal(res.reason, 'memu_cursor_changed')
    assert.equal(appended.length, 0)
    assert.equal(beginCalls.length, 0, '写入前重查发现资格收紧时绝不申请许可或写入旧摘要')

    // 场景 B：describeMemuLinkage 透出 memoryActive / consolidationEligible 布尔值
    const linkDesc = describeMemuLinkage(
      linkWith(service),
      getMemuSyncState(linkWith(service), SID)
    )
    assert.equal(linkDesc.memoryActive, true)
    assert.equal(linkDesc.consolidationEligible, true)

    // 场景 C：初始未绑定（bound: false），长摘要期间变为已绑定 → 写入前重查返回 memu_state_changed 放弃旧摘要
    let stateC = { bound: false, internal: false, checkedThroughSeq: null, consolidating: { active: false } }
    const svcC = {
      protocol: 'dsh.memu-coordination',
      version: 1,
      getSessionSyncState: () => ({ ...stateC }),
      beginExternalCompaction: () => ({ ok: true, token: 'tok-c', leaseUntil: Date.now() + 300_000 }),
      commitExternalCompaction: () => ({ ok: true }),
      abortExternalCompaction: () => ({ ok: true }),
    }
    const sC = makeSession(buildEvents())
    const resC = await runCompactionForSession({}, sC.session, {
      configPath: writeConfig(dir, { useLlm: true }),
      dshHome: dir,
      forceTargetMatch: true,
      autoTrigger: true,
      memuLink: linkWith(svcC),
      summarizer: async () => {
        stateC = { bound: true, internal: false, consolidationEligible: true, checkedThroughSeq: null, consolidating: { active: false } }
        return { text: '- 一段完整的测试摘要，长度足够通过质量检查。' }
      },
    })
    assert.equal(resC.executed, false)
    assert.equal(resC.reason, 'memu_state_changed')
    assert.equal(sC.appended.length, 0)

    // 场景 D：初始空闲（consolidationEligible: false），长摘要期间 MemU 启动整理 → 写前重查返回 memu_consolidating
    let stateD = { bound: true, internal: false, memoryActive: false, consolidationEligible: false, checkedThroughSeq: null, consolidating: { active: false } }
    const svcD = {
      protocol: 'dsh.memu-coordination',
      version: 1,
      getSessionSyncState: () => ({ ...stateD }),
      beginExternalCompaction: () => ({ ok: true, token: 'tok-d', leaseUntil: Date.now() + 300_000 }),
      commitExternalCompaction: () => ({ ok: true }),
      abortExternalCompaction: () => ({ ok: true }),
    }
    const sD = makeSession(buildEvents())
    const resD = await runCompactionForSession({}, sD.session, {
      configPath: writeConfig(dir, { useLlm: true }),
      dshHome: dir,
      forceTargetMatch: true,
      autoTrigger: true,
      memuLink: linkWith(svcD),
      summarizer: async () => {
        stateD = { ...stateD, consolidating: { active: true, kind: 'consolidate', leaseUntil: Date.now() + 60_000 } }
        return { text: '- 一段完整的测试摘要，长度足够通过质量检查。' }
      },
    })
    assert.equal(resD.executed, false)
    assert.equal(resD.reason, 'memu_consolidating')
    assert.equal(sD.appended.length, 0)

    // 场景 E（P1-1 + P1-3 + P2-2 + P1-7）：
    // 1) attachMemuService 拒绝缺少 beginExternalCompaction 的残缺服务
    assert.equal(
      attachMemuService(createMemuLink(), {
        protocol: 'dsh.memu-coordination',
        version: 1,
        getSessionSyncState: () => ({ bound: true }),
      }),
      false
    )
    // 2) 服务返回值缺 boolean bound 且 consolidating.active=true 时，绝不当未绑定放行，必须让路
    const missingBoundLink = linkWith({
      protocol: 'dsh.memu-coordination',
      version: 1,
      getSessionSyncState: () => ({ consolidating: { active: true }, checkedThroughSeq: 5 }),
      beginExternalCompaction: () => ({ ok: true, token: 't' }),
      commitExternalCompaction: () => ({ ok: true }),
      abortExternalCompaction: () => ({ ok: true }),
    })
    const missingBoundSync = getMemuSyncState(missingBoundLink, SID)
    assert.equal(missingBoundSync.known, false)
    assert.equal(decideMemuGate(missingBoundLink, missingBoundSync, { mode: 'emergency' }).proceed, false)
    assert.equal(decideMemuGate(missingBoundLink, missingBoundSync, { mode: 'emergency' }).reason, 'memu_consolidating')

    // 3) beginExternalCompaction 抛异常时本轮让路，绝不改走无许可写入
    const throwBeginLink = linkWith({
      protocol: 'dsh.memu-coordination',
      version: 1,
      getSessionSyncState: () => ({ bound: true, consolidationEligible: false, consolidating: { active: false } }),
      beginExternalCompaction: () => { throw new Error('boom') },
      commitExternalCompaction: () => ({ ok: true }),
      abortExternalCompaction: () => ({ ok: true }),
    })
    const throwFold = createMemuFoldSession({
      link: throwBeginLink,
      sessionId: SID,
      events: buildEvents(),
      gate: { coordinate: true },
    })
    const throwPermit = await throwFold.beforeWrite({ throughSeq: 10 })
    assert.equal(throwPermit.ok, false)
    assert.equal(throwPermit.reason, 'memu_begin_error')
    assert.equal(throwFold.status.outcome, 'begin_error')

    // 4) isMemuInternalSession 识别 header.memoryOwnerSessionId（与 sessions.mjs normalizeRow 对齐）
    assert.equal(isMemuInternalSession('uuid-worker-header', { header: { memoryOwnerSessionId: 'owner-1' } }), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
