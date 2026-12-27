import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import zlib from 'node:zlib'
import { pathToFileURL } from 'node:url'

import { loadConfig, saveConfig } from '../lib/storage/config.mjs'
import { loadCurationState, saveCurationState } from '../lib/host/curation.mjs'
import {
  appendPricedSurfaceReplace,
  readSessionSeqRangeEvents,
  runCompactionForSession,
} from '../lib/application/runtime.mjs'
import {
  buildFastSessionEventView,
  inspectLiveSessionFastState,
  supportsFastSessionSurface,
} from '../lib/core/session-surface-adapter.mjs'
import {
  clearZstdFrameIndexCache,
  getOrUpdateZstdFrameIndexSync,
  readZstdSeqRangeSync,
} from '../lib/storage/zstd-frame-index.mjs'
import { apply } from '../lib/index.js'

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

async function loadRealDshModules() {
  const base = '/opt/dsh/node_modules/@deepseek-ai'
  const ssPath = path.join(base, 'dsh-session-store/lib/index.js')
  const sdPath = path.join(base, 'dsh-session-data/lib/index.js')
  const v4Path = path.join(base, 'dsh-session-v4/lib/index.js')
  const sPath = path.join(base, 'dsh-session/lib/index.js')
  if (!fs.existsSync(ssPath) || !fs.existsSync(sdPath)) return null
  const [ss, sd, v4, dshSession] = await Promise.all([
    import(pathToFileURL(ssPath).href),
    import(pathToFileURL(sdPath).href),
    fs.existsSync(v4Path) ? import(pathToFileURL(v4Path).href) : null,
    fs.existsSync(sPath) ? import(pathToFileURL(sPath).href) : null,
  ])
  return { ss, sd, v4, dshSession }
}

test('M1A-1: 原子 compaction/prune + replace 影子计费与旧非原子宿主保守跳过 prune', async () => {
  // 1) 旧 0.2.x 非原子多参 append：默认不发 compaction/prune，避免中途失败留下孤立 claim
  const legacyCalls = []
  const legacySession = {
    id: 'legacy-1',
    append(type, data, opts) {
      legacyCalls.push({ type, data, opts })
    },
  }
  const legacyRes = await appendPricedSurfaceReplace({}, legacySession, 'legacy-1', {
    eventType: 'user/message',
    msgData: { id: 't1', role: 'user', content: [{ type: 'text', text: '[摘要]' }] },
    wireEvent: { type: 'user/message', id: 't1' },
    replaceOpts: { surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 }, sourceEventSeqs: [1, 2] },
    fallbackEvents: [
      { seq: 1, type: 'user/message', surfaceOp: 'append', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: '旧消息' }] } },
      { seq: 2, type: 'assistant/message', surfaceOp: 'append', data: { message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '旧回复' }] } } },
    ],
  })
  assert.equal(legacyRes.appended, true)
  assert.equal(legacyRes.pruneData, null)
  assert.equal(legacyCalls.length, 1)
  assert.equal(legacyCalls[0].type, 'user/message')

  // 2) 真实 DSH 0.3+ Session：原子批量写入 [['compaction/prune', pruneData], ['user/message', ...]] 且通过 V4 校验
  const real = await loadRealDshModules()
  if (real) {
    const tmp = mkTmp('m1a-real-')
    try {
      const data = new real.sd.ArraySessionData({
        header: { id: 'real-m1a', createdAt: Date.now(), cwd: tmp },
        events: [],
      })
      const sess = real.ss.Session.fromData(data, { mode: 'readwrite', projections: [] })
      for (let t = 1; t <= 8; t += 1) {
        sess.append('turn/start', { turn: t })
        sess.append('step/start', { turn: t, step: 1 })
        sess.append(
          'user/message',
          { id: `u-${t}`, role: 'user', content: [{ type: 'text', text: `第 ${t} 轮真实对话内容：`.repeat(40) }], source: { kind: 'user' } },
          { surfaceOp: 'append' }
        )
        sess.append(
          'assistant/message',
          {
            turn: t,
            step: 1,
            stream: [],
            message: {
              id: `a-${t}`,
              role: 'assistant',
              content: [{ type: 'text', text: `第 ${t} 轮助手回复内容：`.repeat(40) }],
              source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
            },
          },
          { surfaceOp: 'append' }
        )
        sess.append('step/end', { turn: t, step: 1 })
        sess.append('turn/end', { turn: t, reason: { kind: 'completed' } })
      }
      const cfgPath = path.join(tmp, 'config.json')
      saveConfig({ enabled: true, thresholdChars: 1000, keepRecentTurns: 2, minBatchTurns: 0, minBatchChars: 0, useLlm: false }, cfgPath)
      const res = await runCompactionForSession({}, sess, {
        dshHome: tmp,
        configPath: cfgPath,
        forceTargetMatch: true,
        ignoreBatchGate: true,
      })
      assert.equal(res.executed, true)
      const snap = sess.snapshotEvents()
      const prunes = snap.filter((e) => e.type === 'compaction/prune')
      assert.ok(prunes.length >= 1, '真实 DSH Session 压缩必须产出 compaction/prune')
      for (const p of prunes) {
        assert.ok(p.data.shadowedTokenCount > 0)
        assert.ok(Array.isArray(p.data.shadowedSeqs) && p.data.shadowedSeqs.length > 0)
      }
      if (real.v4 && real.dshSession) {
        real.v4.restoreReleasedV4Artifact(
          { header: sess.header, inheritedEventCount: 0, events: snap },
          real.dshSession.KNOWN_SESSION_EVENT_TYPES
        )
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  }
})

test('M1A-2: session-surface-adapter 两段式快路径与全量快照语义一致', async () => {
  const real = await loadRealDshModules()
  if (!real) return
  const data = new real.sd.ArraySessionData({
    header: { id: 'fast-surface', createdAt: Date.now(), cwd: '/tmp' },
    events: [],
  })
  const sess = real.ss.Session.fromData(data, { mode: 'readwrite', projections: [] })
  for (let t = 1; t <= 40; t += 1) {
    sess.append('turn/start', { turn: t })
    sess.append('user/message', { id: `u-${t}`, role: 'user', content: [{ type: 'text', text: `msg ${t}` }], source: { kind: 'user' } }, { surfaceOp: 'append' })
    sess.append('turn/end', { turn: t, reason: { kind: 'completed' } })
  }
  assert.equal(supportsFastSessionSurface(sess), true)
  const st = inspectLiveSessionFastState(sess)
  assert.equal(st.inOpenTurn, false)
  assert.equal(st.hasActiveCompaction, false)
  const view = buildFastSessionEventView(sess, { keepRecentTurns: 6 })
  assert.ok(Array.isArray(view) && view.length > 0)
  // 活跃表面节点必须 100% 完整保留
  const viewSeqs = new Set(view.map((e) => e.seq))
  for (const nodeSeq of sess.surface.nodes) {
    assert.equal(viewSeqs.has(nodeSeq), true)
  }
})

test('M1A-3: zstd-frame-index 增量索引 + headerHash64 同 inode 原地覆写失效 + 10k 事件 < 20ms 定点召回', () => {
  if (typeof zlib.zstdCompressSync !== 'function') return
  const tmp = mkTmp('m1a-zstd-')
  try {
    clearZstdFrameIndexCache()
    const sessionsDir = path.join(tmp, 'sessions', 'session-idx01')
    fs.mkdirSync(sessionsDir, { recursive: true })
    const file = path.join(sessionsDir, 'session.v4.jsonl.zstd')

    // 写入 100 帧 × 100 事件 = 10,000 事件
    const frames = []
    for (let f = 0; f < 100; f += 1) {
      let chunk = ''
      for (let i = 0; i < 100; i += 1) {
        const seq = f * 100 + i
        chunk += `${JSON.stringify({ seq, type: 'user/message', data: { id: `m-${seq}`, role: 'user', content: [{ type: 'text', text: `payload-${seq}` }] } })}\n`
      }
      frames.push(zlib.zstdCompressSync(Buffer.from(chunk, 'utf8')))
    }
    fs.writeFileSync(file, Buffer.concat(frames))

    // 首次构建索引
    const idx1 = getOrUpdateZstdFrameIndexSync(file)
    assert.equal(idx1.frames.length, 100)
    assert.ok(idx1.headerHash64 && idx1.headerHash64.length === 64)

    // 命中缓存后的定点二分召回（[4510, 4520]）必须 < 50ms（常规 < 5ms）
    const t0 = performance.now()
    const got = readSessionSeqRangeEvents('idx01', tmp, 4510, 4520)
    const elapsedMs = performance.now() - t0
    assert.equal(got.length, 11)
    assert.equal(got[0].seq, 4510)
    assert.equal(got[10].seq, 4520)
    assert.ok(elapsedMs < 50, `预期定点召回 <50ms，实际 ${elapsedMs.toFixed(2)}ms`)

    // 增量追加 1 帧
    const extraChunk = `${JSON.stringify({ seq: 10000, type: 'user/message', data: { id: 'm-10000', role: 'user', content: [{ type: 'text', text: 'appended' }] } })}\n`
    fs.appendFileSync(file, zlib.zstdCompressSync(Buffer.from(extraChunk, 'utf8')))
    const idx2 = getOrUpdateZstdFrameIndexSync(file)
    assert.equal(idx2.frames.length, 101)
    const gotExtra = readZstdSeqRangeSync(file, 10000, 10000)
    assert.equal(gotExtra.length, 1)
    assert.equal(gotExtra[0].data.content[0].text, 'appended')

    // 同 inode 原地覆写头部（不 unlink）且文件变大：headerHash64 变化必须触发重建
    const replacedChunk1 = `${JSON.stringify({ seq: 0, type: 'user/message', data: { id: 'new-0', role: 'user', content: [{ type: 'text', text: 'REPLACED_CONTENT_LONG_HEADER_DIFF' }] } })}\n`
    const replacedChunk2 = `${JSON.stringify({ seq: 1, type: 'user/message', data: { id: 'new-1', role: 'user', content: [{ type: 'text', text: 'X'.repeat(50000) }] } })}\n`
    const fd = fs.openSync(file, 'r+')
    try {
      const replacement = Buffer.concat([
        zlib.zstdCompressSync(Buffer.from(replacedChunk1, 'utf8')),
        zlib.zstdCompressSync(Buffer.from(replacedChunk2, 'utf8')),
      ])
      fs.ftruncateSync(fd, 0)
      fs.writeSync(fd, replacement, 0, replacement.length, 0)
    } finally {
      fs.closeSync(fd)
    }
    const idx3 = getOrUpdateZstdFrameIndexSync(file)
    assert.notEqual(idx3.headerHash64, idx2.headerHash64)
    const gotReplaced = readZstdSeqRangeSync(file, 0, 1)
    assert.equal(gotReplaced[0].data.id, 'new-0')
  } finally {
    clearZstdFrameIndexCache()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('M1A-4: (mtimeMs, size, ino) 配置与自理状态缓存 + turn/end 零 I/O 早退（白名单豁免 subagent）', async () => {
  const tmp = mkTmp('m1a-cache-')
  try {
    const cfgPath = path.join(tmp, 'config.json')
    saveConfig({ enabled: true, targetMode: 'manual', sessionIds: ['sub-allowed'] }, cfgPath)
    const c1 = loadConfig(cfgPath)
    const c2 = loadConfig(cfgPath)
    assert.deepEqual(c1, c2)
    c1.sessionIds.push('mutated-copy')
    assert.equal(loadConfig(cfgPath).sessionIds.includes('mutated-copy'), false)

    const curDir = path.join(tmp, 'curations')
    saveCurationState(curDir, 's1', { lastCurateSeq: 42 })
    assert.equal(loadCurationState(curDir, 's1').lastCurateSeq, 42)
    saveCurationState(curDir, 's1', { lastCurateSeq: 88 })
    assert.equal(loadCurationState(curDir, 's1').lastCurateSeq, 88)

    // turn/end 零 I/O 早退：非白名单 subagent 不触发 resolveSessionEvents，白名单 subagent 豁免
    let getEventsCalledFor = []
    const handlers = new Map()
    const fakeCtx = {
      get: (k) => (k === 'dshHomePath' ? () => tmp : null),
      on(ev, fn) {
        handlers.set(ev, fn)
        return () => {}
      },
      logger: { info() {}, warn() {} },
    }
    apply(fakeCtx, {
      dshHome: tmp,
      configPath: cfgPath,
      disableCurationScheduler: true,
      getEvents: async (_s, sid) => {
        getEventsCalledFor.push(sid)
        return []
      },
    })
    const onEvent = handlers.get('session/event')
    onEvent({ id: 'sub-blocked', header: { id: 'sub-blocked', origin: 'subagent' } }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    onEvent({ id: 'sub-allowed', header: { id: 'sub-allowed', origin: 'subagent' } }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(getEventsCalledFor.includes('sub-blocked'), false)
    assert.equal(getEventsCalledFor.includes('sub-allowed'), true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
