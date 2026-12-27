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
  const emergency = decideMemuGate(link, busy, { mode: 'emergency' })
  assert.equal(emergency.proceed, true)
  assert.equal(emergency.coordinate, true)

  const idle = { ...busy, consolidating: { active: false } }
  assert.equal(decideMemuGate(link, idle, { mode: 'auto' }).cursorCap, 10)
  assert.equal(decideMemuGate(link, idle, { mode: 'auto', config: { memuRespectCursor: false } }).cursorCap, null)
  assert.equal(decideMemuGate(link, { ...idle, checkedThroughSeq: null, pendingThroughSeq: 120 }, { mode: 'auto' }).cursorCap, -1)
  const uninit = decideMemuGate(link, { ...idle, checkedThroughSeq: null, pendingThroughSeq: null }, { mode: 'auto' })
  assert.equal(uninit.cursorCap, null)
  assert.equal(uninit.coordinate, true)
  assert.equal(uninit.reason, 'cursor_uninitialized_bypass')
  const inactive = decideMemuGate(link, { ...idle, checkedThroughSeq: null, memoryActive: false }, { mode: 'auto' })
  assert.equal(inactive.cursorCap, null)
  assert.equal(inactive.coordinate, false)
  assert.equal(inactive.reason, 'memu_memory_inactive')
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

    // 策略 B：MemU 默认关闭或从未排队整理（checked=null & pending=null）不死锁，照常申请折叠租约并保留原始日志
    const defaultOff = fakeService({ state: { checkedThroughSeq: null, pendingThroughSeq: null } })
    const rawEvents = buildEvents()
    const r2b = await runAuto(dir, rawEvents, linkWith(defaultOff.service))
    assert.equal(r2b.res.executed, true)
    assert.equal(defaultOff.calls.begin.length, 1)
    assert.equal(defaultOff.calls.commit.length, 1)
    const combinedLog = [...rawEvents, ...r2b.appended]
    const rawHumanAfterFold = combinedLog.filter((e) => e.type === 'user/message' && e.data?.source?.kind === 'user')
    assert.ok(rawHumanAfterFold.length >= 6, '折叠后原始人类 user/message 仍在底层日志中，不丢失供 MemU 后续整理')
    assert.equal(rawHumanAfterFold.some((e) => String(e.data?.source?.kind || '').startsWith('plugin:')), false)

    const busy = fakeService({ state: { consolidating: { active: true, kind: 'consolidate', leaseUntil: Date.now() + 60_000 } } })
    const r3 = await runAuto(dir, buildEvents(), linkWith(busy.service))
    assert.equal(r3.res.reason, 'memu_consolidating')
    assert.equal(r3.appended.length, 0)
    assert.equal(busy.calls.begin.length, 0)

    // 超紧急水位：穿透游标与整理让路；许可被拒时 fail-open 写入但不提交通知
    const emergencyCfg = writeConfig(dir, { thresholdChars: 1000, memuEmergencyPercent: 100 })
    const busy2 = fakeService({
      state: { checkedThroughSeq: null, consolidating: { active: true, kind: 'consolidate', leaseUntil: Date.now() + 60_000 } },
      begin: { ok: false, reasonCode: 'lease-held' },
    })
    const r4 = await runAuto(dir, buildEvents(), linkWith(busy2.service), { configPath: emergencyCfg })
    assert.equal(r4.res.executed, true)
    assert.equal(busy2.calls.begin.length, 1)
    assert.equal(busy2.calls.commit.length, 0)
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
  assert.equal(decideMemuGate(link, heldSync, { mode: 'emergency' }).proceed, true)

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
