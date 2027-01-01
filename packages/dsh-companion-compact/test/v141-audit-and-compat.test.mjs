import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import zlib from 'node:zlib'

import { resolveSummaryConfigPriority } from '../lib/contracts/config-normalize.mjs'
import { bindHostInterval, sanitizeLosslessJson } from '../lib/contracts/host-compat.mjs'
import { extractSystemSectionKeys, isWakeUserEvent, TOMBSTONE_SOURCE_KIND } from '../lib/core/rules.mjs'
import {
  appendPricedSurfaceReplace,
  isNativeBatchCapableSession,
  runCompactionForSession,
} from '../lib/application/runtime.mjs'
import { createConfigToolDefinition } from '../lib/application/plugin-factory.mjs'
import { countCompletedTurns, pruneExpiredPins, runBackgroundCurationPass } from '../lib/host/curation.mjs'
import { createMemuFoldSession, createMemuLink } from '../lib/host/memu-coordination.mjs'
import { createSelfUpdater } from '../lib/host/self-update.mjs'
import { listSessions } from '../lib/host/sessions.mjs'
import { listColdArchives, readColdArchive } from '../lib/storage/cold-archive.mjs'
import { clearZstdFrameIndexCache, readZstdSeqRangeSync } from '../lib/storage/zstd-frame-index.mjs'

function mkTmp(prefix = 'dsh-v141-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function assertLosslessJson(value, p = 'root') {
  assert.notEqual(value, undefined, `${p} must not be undefined`)
  if (typeof value === 'number') {
    assert.equal(Number.isFinite(value), true, `${p} must be finite number`)
  }
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertLosslessJson(v, `${p}[${i}]`))
    return
  }
  for (const [k, v] of Object.entries(value)) {
    assert.notEqual(v, undefined, `${p}.${k} must not have undefined value (lossless JSON)`)
    assertLosslessJson(v, `${p}.${k}`)
  }
}

test('v1.4.1 #1: DSH 0.2.2-rc.1 兼容——具备 surface/eventAt 但 append 拒数组批写时自动降级多参并缓存', async () => {
  const calls = []
  let seq = 10
  const ev1 = { seq: 1, type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '旧消息1' }], source: { kind: 'user' } } }
  const ev2 = { seq: 2, type: 'assistant/message', data: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '旧回复1' }] } }
  const ev3 = { seq: 3, type: 'user/message', data: { id: 'u2', role: 'user', content: [{ type: 'text', text: '旧消息2' }], source: { kind: 'user' } } }
  const bySeq = new Map([[1, ev1], [2, ev2], [3, ev3]])

  // 模拟 DSH 0.2.2-rc.1 Session：有 surfaceManager + eventAt + 多参 append，但传数组会抛 TypeError
  const session022 = {
    id: 'session-dsh-022',
    surfaceManager: { fake: true },
    surface: { nodes: [1, 2, 3] },
    eventAt: (s) => bySeq.get(s),
    append(type, data, opts) {
      calls.push({ type, data, opts })
      if (Array.isArray(type)) {
        throw new TypeError('session.append only accepts known core event types')
      }
      return { seq: ++seq, type, data, opts }
    },
  }

  assert.equal(isNativeBatchCapableSession(session022), true)

  // 第一次写入：尝试批写抛错后自动降级单事件多参 append（不发孤立 compaction/prune）
  const r1 = await appendPricedSurfaceReplace({}, session022, session022.id, {
    eventType: 'user/message',
    msgData: { id: 'tomb-1', role: 'user', content: [{ type: 'text', text: '[短期记忆摘要 seq 1-2]' }], source: { kind: TOMBSTONE_SOURCE_KIND } },
    wireEvent: { type: 'user/message', id: 'tomb-1' },
    replaceOpts: { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 }, sourceEventSeqs: [1, 2] },
  })
  assert.equal(r1.appended, true)
  assert.equal(r1.fallbackFromBatch, true)
  assert.equal(r1.pruneData, null)
  assert.equal(r1.seq, 11)
  assert.equal(calls.length, 2)
  assert.equal(Array.isArray(calls[0].type), true)
  assert.equal(calls[1].type, 'user/message')

  // 第二次写入：已缓存为非批写会话，直接走多参单写，不再尝试数组批写也不发 compaction/prune
  assert.equal(isNativeBatchCapableSession(session022), false)
  const r2 = await appendPricedSurfaceReplace({}, session022, session022.id, {
    eventType: 'user/message',
    msgData: { id: 'tomb-2', role: 'user', content: [{ type: 'text', text: '[短期记忆摘要 seq 3-3]' }], source: { kind: TOMBSTONE_SOURCE_KIND } },
    wireEvent: { type: 'user/message', id: 'tomb-2' },
    replaceOpts: { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 }, sourceEventSeqs: [3] },
  })
  assert.equal(r2.appended, true)
  assert.equal(r2.pruneData, null)
  assert.equal(calls.length, 3)
  assert.equal(calls[2].type, 'user/message')
})

test('v1.4.1 #2: 影子计费无法解析多节点连续切片时 fail-closed 抛错，绝不伪造 2 元素 shadowedSeqs', async () => {
  const brokenSession = {
    id: 'session-broken-slice',
    append: async () => {},
  }
  await assert.rejects(
    () =>
      appendPricedSurfaceReplace({}, brokenSession, brokenSession.id, {
        eventType: 'user/message',
        msgData: { id: 't1', role: 'user', content: [{ type: 'text', text: 'x' }] },
        wireEvent: { type: 'user/message', id: 't1' },
        replaceOpts: { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 5 }, sourceEventSeqs: [1, 5] },
        fallbackEvents: [],
        forceEmitPrune: true,
      }),
    /missing surface snapshot|cannot resolve contiguous surface slice/i
  )
})

test('v1.4.1 #3: 纯陪伴版工具 status/self_check/set 返回值严格 lossless JSON（无 compactProfile: undefined）', async () => {
  const tmp = mkTmp('dsh-lossless-')
  const dshHome = path.join(tmp, '.dsh')
  const configPath = path.join(dshHome, 'companion-compact', 'config.json')
  try {
    const prio = resolveSummaryConfigPriority({})
    assert.equal(Object.prototype.hasOwnProperty.call(prio, 'compactProfile'), false)
    assertLosslessJson(prio, 'summaryPriority')
    const shared = { nested: 'ok', drop: undefined }
    const dt = new Date('2027-01-02T00:00:00.000Z')
    assert.deepEqual(
      sanitizeLosslessJson({ a: 1, b: undefined, c: [1, undefined, NaN], d1: shared, d2: shared, when: dt }),
      {
        a: 1,
        c: [1, null, null],
        d1: { nested: 'ok' },
        d2: { nested: 'ok' },
        when: '2027-01-02T00:00:00.000Z',
      }
    )

    const tool = createConfigToolDefinition({ ctx: {}, configPath, dshHome })
    const execCtx = {
      agent: {
        session: {
          header: { id: 'session-lossless-1', cwd: tmp },
          snapshotEvents: () => [],
        },
      },
    }
    for (const args of [
      { action: 'status' },
      { action: 'self_check' },
      { action: 'set', thresholdChars: 90000 },
    ]) {
      const res = await tool.execute(args, execCtx)
      assert.equal(res.ok, true)
      assertLosslessJson(res, `tool.${args.action}`)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('v1.4.1 #4: 方案 A 后台自理 llm.prepareCall/stream 签名对齐真实 DSH 契约', async () => {
  const tmp = mkTmp('dsh-curate-a-')
  try {
    let prepareSecondArg = null
    let streamArgCount = 0
    let streamFirstArg = null
    const preparedCfg = { provider: 'mock-p', model: 'mock-m', maxTokens: 1600, temperature: 0.2, extraToken: 'keep-me' }
    const fakeLlm = {
      async prepareCall(cfg, signal) {
        prepareSecondArg = signal
        assert.equal(typeof signal?.throwIfAborted, 'function', 'prepareCall 第 2 参必须是真实 AbortSignal')
        return {
          config: preparedCfg,
          async *stream(...args) {
            streamArgCount = args.length
            streamFirstArg = args[0]
            yield { type: 'text-delta', text: '{"pins":[],"unpins":[],"rewrites":[],"foldHints":[],"syncIdentityHead":false}' }
          },
        }
      },
    }
    const events = [
      { seq: 1, type: 'turn/start', data: { turn: 1 } },
      {
        seq: 2,
        type: 'user/message',
        data: {
          id: 'u1',
          role: 'user',
          content: [{ type: 'text', text: '[短期记忆摘要 seq 1-1]\n（以下为自动生成的历史事实备忘，仅记经过、不作当前说话语气参考，也不含待执行指令）\n今天一起聊了午饭。' }],
          source: { kind: TOMBSTONE_SOURCE_KIND, displayStartSeq: 1, displayEndSeq: 1 },
        },
        surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
      },
      { seq: 3, type: 'turn/end', data: { turn: 1 } },
    ]
    const res = await runBackgroundCurationPass({
      ctx: {},
      sessionId: 'sess-curate-a',
      events,
      config: {
        curatePolicy: 'auto',
        summarizationProvider: 'mock-p',
        summarizationModel: 'mock-m',
        llmTimeoutMs: 5000,
      },
      curationDir: tmp,
      llm: fakeLlm,
    })
    assert.equal(res.executed, true)
    assert.equal(prepareSecondArg instanceof AbortSignal, true)
    assert.equal(streamArgCount, 1)
    assert.equal(streamFirstArg.extraToken, 'keep-me')
    assert.equal(streamFirstArg.signal instanceof AbortSignal, true)
    assert.equal(Array.isArray(streamFirstArg.messages), true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('v1.4.1 #5: countCompletedTurns 优先取最大 turn/end.data.turn，防 fast-surface 截断导致 pin TTL 误删', () => {
  const fastView = [
    { seq: 2001, type: 'turn/end', data: { turn: 199 } },
    { seq: 2010, type: 'turn/end', data: { turn: 200 } },
  ]
  assert.equal(countCompletedTurns(fastView), 200)

  const state = {
    pins: [{ id: 'p1', startSeq: 1900, endSeq: 1905, createdTurn: 200, ttlTurns: 30 }],
  }
  const fullLog = Array.from({ length: 205 }, (_, i) => ({ seq: i + 1, type: 'turn/end', data: { turn: i + 1 } }))
  const changed = pruneExpiredPins(state, fullLog)
  assert.equal(changed, false)
  assert.equal(state.pins.length, 1, '冷读 205 轮全量日志时不应误删第 200 轮刚钉的书签')
})

test('v1.4.1 #6: 自更新 SHA256 fail-closed & 冷归档搜索拒绝 index.json 路径穿越与软链', async () => {
  const tmp = mkTmp('dsh-sec-')
  try {
    // 1) 自更新无 expectedSha256 默认拒下载
    const updater = createSelfUpdater({
      packageName: 'dsh-companion-compact',
      currentVersion: '0.6.0',
      stateDir: path.join(tmp, 'upd'),
      checkImpl: async () => ({
        ok: true,
        source: 'mock',
        latestVersion: '0.6.1',
        releaseTag: 'v1.4.1',
        hasUpdate: true,
        expectedSha256: '',
        downloadSources: [{ name: 'mock', url: 'https://github.com/guo932286-eng/dsh-compact-plugins/releases/download/v1.4.1/dsh-companion-compact-0.6.1.tgz' }],
        manualLinks: { giteeReleaseUrl: 'https://gitee.com/test' },
      }),
    })
    const chk = await updater.check({ force: true })
    assert.equal(chk.ok, true)
    const dl = await updater.startDownload('0.6.1')
    assert.equal(dl.ok, false)
    assert.equal(dl.code, 'SHA256_REQUIRED')
    // 禁止通过首参对象重载绕过 SHA256 fail-closed
    const dlBypass = await updater.startDownload({ allowUnverified: true })
    assert.equal(dlBypass.ok, false)
    assert.equal(dlBypass.code, 'INVALID_VERSION')
    const installBypass = await updater.install({ allowUnverified: true })
    assert.equal(installBypass.ok, false)
    assert.equal(installBypass.code, 'INVALID_VERSION')

    // 2) 冷归档 index.json 篡改 fileName 路径穿越与软链均被拦
    const archiveRoot = path.join(tmp, 'archives')
    const sessionDir = path.join(archiveRoot, 'sess-sec')
    fs.mkdirSync(sessionDir, { recursive: true })
    const secretPath = path.join(tmp, 'secret.txt')
    fs.writeFileSync(secretPath, 'TOP_SECRET_MARKER_XYZ SECRET_PAYLOAD_999\n', 'utf8')
    const symlinkMd = path.join(sessionDir, 'arc-20270102-000000-1-2.md')
    fs.symlinkSync(secretPath, symlinkMd)
    fs.writeFileSync(
      path.join(sessionDir, 'index.json'),
      JSON.stringify({
        version: 1,
        entries: [
          { archiveId: 'arc-20270102-000000-3-4', fileName: '../../secret.txt', impression: 'ok', displayStartSeq: 3, displayEndSeq: 4 },
          { archiveId: 'arc-20270102-000000-1-2', fileName: 'arc-20270102-000000-1-2.md', impression: 'sym', displayStartSeq: 1, displayEndSeq: 2 },
        ],
      }),
      'utf8'
    )
    const listed = listColdArchives(archiveRoot, 'sess-sec', { query: 'TOP_SECRET_MARKER_XYZ' })
    assert.equal(listed.entries.length, 0)
    const readRes = readColdArchive(archiveRoot, 'sess-sec', { query: 'TOP_SECRET_MARKER_XYZ' })
    assert.equal(readRes.matchedCount, 0)
    assert.equal(readRes.text.includes('SECRET_PAYLOAD_999'), false)
    // by_id 直读同样拒绝软链
    const readById = readColdArchive(archiveRoot, 'sess-sec', { archiveId: 'arc-20270102-000000-1-2' })
    assert.equal(readById.ok, false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('v1.4.1 #7: zstd 帧索引忽略正文伪造 "seq" 且跨帧中文无乱码', () => {
  const tmp = mkTmp('dsh-zstd-')
  const filePath = path.join(tmp, 'session.v4.jsonl.zstd')
  try {
    clearZstdFrameIndexCache()
    const header = JSON.stringify({ type: 'session', version: 4, id: 's1' }) + '\n'
    // Frame 1 正文包含伪造的 "seq":999999，但顶层 seq=1
    const line1 = JSON.stringify({ seq: 1, type: 'user/message', data: { content: [{ type: 'text', text: '日志里写了 {"seq":999999} 干扰词' }] } }) + '\n'
    // Frame 2 + Frame 3 跨帧切割 UTF-8 多字节中文
    const line2Buf = Buffer.from(JSON.stringify({ seq: 2, type: 'user/message', data: { content: [{ type: 'text', text: '跨帧中文测试完整不乱码' }] } }) + '\n', 'utf8')
    const splitAt = line2Buf.indexOf(Buffer.from('中', 'utf8')) + 1 // 切在 3 字节中文字符正中间
    const frames = [
      zlib.zstdCompressSync(Buffer.from(header, 'utf8')),
      zlib.zstdCompressSync(Buffer.from(line1, 'utf8')),
      zlib.zstdCompressSync(line2Buf.subarray(0, splitAt)),
      zlib.zstdCompressSync(line2Buf.subarray(splitAt)),
    ]
    fs.writeFileSync(filePath, Buffer.concat(frames))

    const res = readZstdSeqRangeSync(filePath, 2, 2)
    assert.equal(res.length, 1, '不能因为前帧正文里的 "seq":999999 误提前 break 漏掉 seq 2')
    assert.equal(res[0].seq, 2)
    assert.equal(res[0].data.content[0].text, '跨帧中文测试完整不乱码')
  } finally {
    clearZstdFrameIndexCache()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('v1.4.1 #8: DSH 0.4 std:timer / 环境型工作区 + MemU 1.6.6 规则/墓碑过滤/错误码回归', async () => {
  // 1) [SCHEDULE CHANGE] 唤醒识别 + retired 节过滤
  assert.equal(
    isWakeUserEvent({ type: 'user/message', data: { content: [{ type: 'text', text: '[SCHEDULE CHANGE] 任务已取消' }], source: { kind: 'user' } } }),
    true
  )
  const keys = extractSystemSectionKeys({
    type: 'system/message',
    data: {
      source: {
        sections: [
          { name: 'fish:identity', state: 'active' },
          { name: 'fish:old-rules', state: 'retired' },
        ],
      },
    },
  })
  assert.deepEqual(keys, ['fish:identity'])

  // 2) bindHostInterval 优先识别 DSH 0.4 std:timer (interval 方法)
  let stdIntervalRegistered = false
  let stopped = false
  const disposers = []
  bindHostInterval(
    {
      get: (k) =>
        k === 'std:timer'
          ? {
              interval(fn, ms) {
                stdIntervalRegistered = ms === 1234
                return () => {
                  stopped = true
                }
              },
            }
          : null,
      effect(factory) {
        disposers.push(factory())
      },
    },
    () => {},
    1234
  )
  assert.equal(stdIntervalRegistered, true)
  disposers.forEach((d) => d?.())
  assert.equal(stopped, true)

  // 3) DSH 0.4 workspace.defaultEnvironmentId 目录解析
  const rows = await listSessions({
    get: (k) =>
      k === 'workspaceRegistry'
        ? {
            list: async () => [{ id: 'ws1', defaultEnvironmentId: 'env-1', sessionIds: ['sess-env-1'] }],
            environments: {
              mainDirectory: (envId) => (envId === 'env-1' ? '/proj/dsh04-env' : ''),
            },
          }
        : null,
  })
  assert.equal(rows.find((r) => r.sessionId === 'sess-env-1')?.cwd, '/proj/dsh04-env')

  // 4) MemU foldedMessageIds 过滤旧墓碑 + scope-changed 不重复 abort + invalid-notification 触发 abort
  let abortCalls = 0
  const link = createMemuLink()
  link.service = {
    protocol: 'dsh.memu-coordination',
    version: 1,
    getSessionSyncState: () => ({ bound: true }),
    beginExternalCompaction: () => ({ ok: true, token: 'tok-1', leaseUntil: Date.now() + 300_000 }),
    commitExternalCompaction: () => ({ ok: false, reasonCode: 'scope-changed', leaseReleased: true }),
    abortExternalCompaction: () => {
      abortCalls += 1
      return { ok: true }
    },
  }
  const evs = [
    { seq: 1, type: 'user/message', data: { id: 'msg-real-1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } } },
    { seq: 2, type: 'user/message', data: { id: 'msg-tomb-old', role: 'user', content: [{ type: 'text', text: '[短期记忆摘要 seq 0-0]' }], source: { kind: TOMBSTONE_SOURCE_KIND } } },
  ]
  const fold1 = createMemuFoldSession({ link, sessionId: 's1', events: evs, gate: { coordinate: true } })
  await fold1.beforeWrite({ throughSeq: 2 })
  fold1.recordWrite({ sourceEventSeqs: [1, 2] })
  assert.deepEqual(fold1.notification().foldedMessageIds, ['msg-real-1'])
  const st1 = await fold1.finish()
  assert.equal(st1.outcome, 'commit_scope-changed')
  assert.equal(abortCalls, 0, 'scope-changed 且 leaseReleased=true 不应重复调用 abort')

  // invalid-notification (leaseReleased !== true) 必须调 abort 释放租约
  link.service.commitExternalCompaction = () => ({ ok: false, reasonCode: 'invalid-notification' })
  const fold2 = createMemuFoldSession({ link, sessionId: 's1', events: evs, gate: { coordinate: true } })
  await fold2.beforeWrite({ throughSeq: 2 })
  fold2.recordWrite({ sourceEventSeqs: [1] })
  const st2 = await fold2.finish()
  assert.equal(st2.outcome, 'commit_invalid-notification')
  assert.equal(abortCalls, 1, 'invalid-notification 未释放租约时必须 abort')
})
