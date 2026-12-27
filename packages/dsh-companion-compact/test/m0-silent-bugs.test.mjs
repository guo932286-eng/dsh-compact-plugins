import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  isSafeIdentifier,
  normalizeRequestFailurePayload,
  onAgentRequestFailure,
  rememberBoundedEntry,
  resolveUnscopedTool,
  safeGetService,
} from '../lib/contracts/host-compat.mjs'
import {
  atomicWriteUtf8Sync,
  validateSafeArchiveDir,
  withFileLockSync,
} from '../lib/storage/file-lock.mjs'
import {
  hasOpenTurn,
  isDshMultiArgSession,
  isSafeSurfaceEventForTurnState,
  resolveSessionEvents,
} from '../lib/application/runtime.mjs'
import {
  buildColdArchiveImpressionDetailed,
  buildLocalColdArchiveImpression,
  cleanLlmSummaryText,
} from '../lib/core/planner.mjs'
import { estimateMessageTokens } from '../lib/core/observation-masking.mjs'
import {
  safeSessionArchiveDirName,
  writeColdArchiveBatch,
  listColdArchives,
  removeColdArchiveBatch,
} from '../lib/storage/cold-archive.mjs'
import {
  loadCurationState,
  pinRange,
  probeCurationExecutionMode,
  resolveHostAgentForWake,
  updateCurationState,
} from '../lib/host/curation.mjs'
import { createHandler, API_PREFIX } from '../lib/web-api.mjs'

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

async function invokeWebApi(handler, { method = 'GET', subPath = '/status', body = null, peer = null } = {}) {
  const payload = body !== null ? JSON.stringify(body) : ''
  const req = {
    method,
    url: `${API_PREFIX}${subPath}`,
    headers: {
      host: '127.0.0.1:3000',
      ...(body !== null ? { 'content-type': 'application/json' } : {}),
    },
    async *[Symbol.asyncIterator]() {
      if (payload) yield Buffer.from(payload, 'utf8')
    },
  }
  const res = {
    statusCode: 200,
    headers: {},
    body: '',
    writableEnded: false,
    writeHead(code, hdrs) {
      this.statusCode = code
      Object.assign(this.headers, hdrs || {})
    },
    end(chunk) {
      if (chunk) this.body += String(chunk)
      this.writableEnded = true
    },
  }
  await handler(req, res, peer)
  let json = null
  try {
    json = JSON.parse(res.body)
  } catch {
    json = null
  }
  return { status: res.statusCode, json }
}

test('M0-1: host-compat 双栈能力探测（0.3.x registered vs 0.4.x getRegistration，request-error vs request-finish）', async () => {
  // 1) resolveUnscopedTool
  const reg04 = { name: 'her_note', v: 4 }
  const reg03 = { name: 'her_note', v: 3 }
  assert.equal(
    resolveUnscopedTool({ getRegistration: (n) => (n === 'her_note' ? reg04 : null) }, 'her_note'),
    reg04
  )
  assert.equal(
    resolveUnscopedTool({ registered: (n) => (n === 'her_note' ? reg03 : null) }, 'her_note'),
    reg03
  )
  assert.equal(resolveUnscopedTool(null, 'her_note'), null)

  // 2) normalizeRequestFailurePayload: 正常 stop/tool-calls 绝不误触发
  assert.equal(
    normalizeRequestFailurePayload('agent/request-finish', { reason: { kind: 'stop' } }),
    null
  )
  assert.equal(
    normalizeRequestFailurePayload('agent/request-finish', { reason: { kind: 'tool-calls' } }),
    null
  )
  const normErr04 = normalizeRequestFailurePayload('agent/request-finish', {
    attemptId: 'att-1',
    config: { provider: 'deepseek' },
    reason: { kind: 'error', failure: { code: 'CONTEXT_OVERFLOW' } },
  })
  assert.equal(normErr04?.failure?.code, 'CONTEXT_OVERFLOW')
  assert.equal(normErr04?.provider, 'deepseek')

  // 3) onAgentRequestFailure 双监听 + attemptId 去重 + 完整释放
  const listeners = new Map()
  const mockCtx = {
    on(evt, fn) {
      if (!listeners.has(evt)) listeners.set(evt, new Set())
      listeners.get(evt).add(fn)
      return () => listeners.get(evt)?.delete(fn)
    },
  }
  const seen = []
  const dispose = onAgentRequestFailure(mockCtx, async (norm, invokeNext) => {
    seen.push(norm)
    return { kind: 'retry', via: norm.eventName }
  })

  assert.equal(listeners.get('agent/request-error')?.size, 1)
  assert.equal(listeners.get('agent/request-finish')?.size, 1)

  const finishFn = [...listeners.get('agent/request-finish')][0]
  const errorFn = [...listeners.get('agent/request-error')][0]

  // 正常完成必须透传 next()
  let nextCalled = 0
  await finishFn({ reason: { kind: 'stop' } }, () => {
    nextCalled += 1
    return 'ok'
  })
  assert.equal(nextCalled, 1)
  assert.equal(seen.length, 0)

  // 0.4.x 错误触发
  const res1 = await finishFn(
    { attemptId: 'dup-1', reason: { kind: 'error', failure: { message: 'too long' } } },
    () => 'passthrough'
  )
  assert.equal(res1?.kind, 'retry')
  assert.equal(seen.length, 1)

  // 同 attemptId 在另一个事件上重复派发必须去重
  const res2 = await errorFn(
    { attemptId: 'dup-1', failure: { message: 'too long' } },
    () => 'passthrough'
  )
  assert.equal(res2, 'passthrough')
  assert.equal(seen.length, 1)

  dispose()
  assert.equal(listeners.get('agent/request-error')?.size, 0)
  assert.equal(listeners.get('agent/request-finish')?.size, 0)
})

test('M0-2: DSH v4 写事件红线（hasOpenTurn / isSafeSurfaceEventForTurnState / isDshMultiArgSession）', () => {
  // (...args) 包装后的 session.append 长度是 0，带 surfaceManager 或 readEvents+deriveMessages 仍必须识别为多参宿主会话
  const wrappedSession = {
    append: (...args) => args,
    surfaceManager: {},
  }
  assert.equal(wrappedSession.append.length, 0)
  assert.equal(isDshMultiArgSession(wrappedSession), true)
  assert.equal(isDshMultiArgSession({ append: (ev) => ev }), false)

  // hasOpenTurn
  assert.equal(hasOpenTurn([{ seq: 1, type: 'turn/start' }]), true)
  assert.equal(
    hasOpenTurn([
      { seq: 1, type: 'turn/start' },
      { seq: 2, type: 'turn/end' },
    ]),
    false
  )

  // 非 open turn 时禁止 turn-scoped 事件，允许普通 user/message replace 与 compaction/prune
  assert.equal(isSafeSurfaceEventForTurnState({ type: 'tool/result' }, false), false)
  assert.equal(isSafeSurfaceEventForTurnState({ type: 'system/message' }, false), false)
  assert.equal(isSafeSurfaceEventForTurnState({ type: 'developer/message' }, false), false)
  assert.equal(isSafeSurfaceEventForTurnState({ type: 'assistant/message' }, false), false)
  assert.equal(
    isSafeSurfaceEventForTurnState(
      { type: 'user/message', source: { kind: 'compact-checkpoint' } },
      false
    ),
    false
  )
  assert.equal(
    isSafeSurfaceEventForTurnState(
      { type: 'user/message', source: { kind: 'dsh-companion-compact' } },
      false
    ),
    true
  )
  assert.equal(isSafeSurfaceEventForTurnState({ type: 'compaction/prune' }, false), true)
  assert.equal(isSafeSurfaceEventForTurnState({ type: 'tool/result' }, true), true)
})

test('M0-3: 文件锁、冷归档与自理状态并发安全 + 原型链键拦截', () => {
  assert.equal(isSafeIdentifier('__proto__'), false)
  assert.equal(isSafeIdentifier('constructor'), false)
  assert.equal(isSafeIdentifier('prototype'), false)
  assert.equal(isSafeIdentifier('sess_abc123'), true)
  assert.equal(safeSessionArchiveDirName('__proto__'), '')

  const tmp = mkTmp('m0-lock-')
  try {
    const file = path.join(tmp, 'data.json')
    withFileLockSync(file, () => {
      atomicWriteUtf8Sync(file, '{"ok":true}\n')
    })
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).ok, true)
    assert.equal(fs.existsSync(`${file}.lock`), false)

    // 模拟崩溃残留锁自动清理
    const deadLock = `${file}.lock`
    fs.writeFileSync(deadLock, JSON.stringify({ pid: 99999999, time: Date.now() - 60000 }), 'utf8')
    const oldTime = new Date(Date.now() - 20000)
    fs.utimesSync(deadLock, oldTime, oldTime)
    let entered = false
    withFileLockSync(file, () => {
      entered = true
    })
    assert.equal(entered, true)

    // 冷归档读写索引走锁且不留 .lock
    const archiveRoot = path.join(tmp, 'archives')
    const b1 = writeColdArchiveBatch({
      rootDir: archiveRoot,
      sessionId: 'sess_01',
      run: {
        startSeq: 1,
        endSeq: 4,
        rawChars: 100,
        events: [{ seq: 1, type: 'user/message', data: { content: '你好世界' } }],
      },
      impressionText: '简短印象1',
    })
    const b2 = writeColdArchiveBatch({
      rootDir: archiveRoot,
      sessionId: 'sess_01',
      run: {
        startSeq: 5,
        endSeq: 8,
        rawChars: 120,
        events: [{ seq: 5, type: 'user/message', data: { content: '第二批内容' } }],
      },
      impressionText: '简短印象2',
    })
    const listed = listColdArchives(archiveRoot, 'sess_01')
    assert.equal(listed.totalCount, 2)
    assert.equal(removeColdArchiveBatch(archiveRoot, 'sess_01', b1.archiveId), true)
    assert.equal(listColdArchives(archiveRoot, 'sess_01').totalCount, 1)
    assert.equal(b2.archiveId.startsWith('arc-'), true)

    // curation updateCurationState 原子锁
    const curDir = path.join(tmp, 'curations')
    const evs = [
      { seq: 1, type: 'turn/start' },
      { seq: 2, type: 'user/message', surfaceOp: { op: 'append' }, data: { content: '记住这句话' } },
      { seq: 3, type: 'turn/end' },
    ]
    const pinRes = pinRange(curDir, 'sess_01', evs, { curatePolicy: 'auto' }, { startSeq: 2, endSeq: 2, label: '重点' })
    assert.equal(pinRes.ok, true)
    updateCurationState(curDir, 'sess_01', (st) => {
      st.lastCurateSeq = 99
      return { save: true }
    })
    const loaded = loadCurationState(curDir, 'sess_01')
    assert.equal(loaded.pins.length, 1)
    assert.equal(loaded.lastCurateSeq, 99)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('M0-4: WebAPI 边界守卫（peer.disposed / 只读 peer 拒写 / coldArchiveDir 禁系统与宿主目录）与 LRU 有界 Map', async () => {
  const tmp = mkTmp('m0-web-')
  try {
    const dshHome = path.join(tmp, 'dsh-home')
    fs.mkdirSync(path.join(dshHome, 'sessions'), { recursive: true })
    fs.mkdirSync(path.join(dshHome, 'profiles', 'web', 'sessions'), { recursive: true })

    assert.equal(validateSafeArchiveDir('/etc/passwd', { dshHome }).ok, false)
    assert.equal(validateSafeArchiveDir('/', { dshHome }).ok, false)
    assert.equal(validateSafeArchiveDir(path.join(dshHome, 'sessions'), { dshHome }).ok, false)
    assert.equal(
      validateSafeArchiveDir(path.join(dshHome, 'profiles', 'web', 'sessions', 'sub'), { dshHome }).ok,
      false
    )
    assert.equal(validateSafeArchiveDir(path.join(tmp, 'my-archives'), { dshHome }).ok, true)

    const handler = createHandler(
      {},
      {
        dshHome,
        configPath: path.join(tmp, 'config.json'),
      }
    )

    // disposed peer 被 401 拒绝
    const rDisposed = await invokeWebApi(handler, {
      method: 'GET',
      subPath: '/status',
      peer: { disposed: true },
    })
    assert.equal(rDisposed.status, 401)

    // 只读 peer 读允许、写拒绝 (403)
    const rReadOk = await invokeWebApi(handler, {
      method: 'GET',
      subPath: '/status',
      peer: { readonly: true },
    })
    assert.equal(rReadOk.status, 200)

    const rWriteDenied = await invokeWebApi(handler, {
      method: 'POST',
      subPath: '/config',
      body: { enabled: false },
      peer: { readonly: true },
    })
    assert.equal(rWriteDenied.status, 403)

    // 正常 peer 提交敏感 coldArchiveDir 被 400 拦截
    const rBadDir = await invokeWebApi(handler, {
      method: 'POST',
      subPath: '/config',
      body: { coldArchiveDir: path.join(dshHome, 'sessions') },
      peer: { id: 'ok-peer' },
    })
    assert.equal(rBadDir.status, 400)

    // __proto__ sessionId 被 400 拦截
    const rProto = await invokeWebApi(handler, {
      method: 'POST',
      subPath: '/session',
      body: { sessionId: '__proto__', op: 'bind' },
      peer: { id: 'ok-peer' },
    })
    assert.equal(rProto.status, 400)

    // 有界 LRU Map 验证
    const lru = new Map()
    for (let i = 1; i <= 70; i += 1) {
      rememberBoundedEntry(lru, `s${i}`, { id: i }, 64)
    }
    assert.equal(lru.size, 64)
    assert.equal(lru.has('s1'), false)
    assert.equal(lru.has('s70'), true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('M0-5: Cordis 4.2.1 未 inject 服务属性直读零崩溃（含 observation-masking 与真实 Cordis 探针）', async () => {
  const makeStrictCtx = (map) =>
    new Proxy(
      { get: (name) => map.get(name) },
      {
        get(target, prop, receiver) {
          if (prop === 'get' || typeof prop === 'symbol') return Reflect.get(target, prop, receiver)
          if (
            ['sessions', 'agents', 'tokenMeter', 'typert', 'sessionController', 'tools', 'llm'].includes(
              String(prop)
            )
          ) {
            throw new Error(`cannot get property "${String(prop)}" without inject`)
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
    id: 'sid-strict-m0',
    followup: async () => ({ ok: true }),
    ctx: makeStrictCtx(new Map([['tools', { get: (n) => (n === 'test_tool' ? { name: n } : undefined) }]])),
  }
  const strictCtx = makeStrictCtx(
    new Map([
      ['sessions', { getEvents: async () => sampleEvents }],
      ['agents', { get: () => fakeAgent }],
      ['tokenMeter', { estimateMessage: () => 42, contextPressure: () => ({ pressureTokens: 1000, contextWindow: 128000 }) }],
      ['llm', { complete: async () => 'ok' }],
    ])
  )

  assert.throws(() => strictCtx.sessions, /without inject/)
  assert.equal(safeGetService(strictCtx, 'sessions') !== null, true)
  assert.equal(safeGetService(strictCtx, 'nonexistent'), null)
  assert.equal((await resolveSessionEvents(strictCtx, null, 'sid-strict-m0', null, '')).length, 4)
  assert.equal(await resolveHostAgentForWake(strictCtx, 'sid-strict-m0'), fakeAgent)
  assert.equal(
    estimateMessageTokens(strictCtx, { role: 'user', content: [{ type: 'text', text: 'hello' }] }),
    42
  )
  const probe = await probeCurationExecutionMode({
    ctx: strictCtx,
    sessionId: 'sid-strict-m0',
    events: sampleEvents,
    config: { curatePolicy: 'auto' },
    toolName: 'test_tool',
    state: { lastProbe: null },
  })
  assert.equal(probe.mode, 'wake')

  const cordisPath = ['/opt/dsh/node_modules/cordis/lib/index.js'].find((p) => fs.existsSync(p))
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
    assert.equal((await resolveSessionEvents(childCtx, null, 'sid-strict-m0', null, '')).length, 4)
    assert.equal(await resolveHostAgentForWake(childCtx, 'sid-strict-m0'), fakeAgent)
  }
})

test('M0-6: 冷归档 LLM 印象零 ReferenceError（cleanLlmSummaryText）与本地标题/日期清洗', async () => {
  const run = {
    startSeq: 1,
    endSeq: 20,
    events: [
      { seq: 1, type: 'user/message', content: '### \n2026-12-01\n- 1. 完成了核心协议改造并上线' },
      { seq: 2, type: 'user/message', content: '## 2026/12/02\n- 修复了冷归档印象清洗缺陷' },
    ],
  }
  const localImp = buildLocalColdArchiveImpression(run, {})
  assert.ok(localImp.includes('完成了核心协议改造并上线'))
  assert.equal(localImp.includes('- ###'), false)
  assert.equal(localImp.includes('- 2026-12-01'), false)

  const cleaned = cleanLlmSummaryText('```markdown\n好的，以下是摘要：\n- 核心任务已完成，无遗留缺陷。\n```', {}, 200)
  assert.equal(cleaned, '- 核心任务已完成，无遗留缺陷。')

  const logs = []
  const llmImp = await buildColdArchiveImpressionDetailed(
    run,
    { useLlm: true, coldArchiveMaxImpressionChars: 300 },
    async () => ({ text: '```text\n- 早期完成了核心协议重构与冷归档缺陷修复。\n```', model: 'mock-fast' }),
    { log: (m) => logs.push(m) }
  )
  assert.equal(llmImp.summarizer, 'llm')
  assert.equal(llmImp.origin, 'llm')
  assert.equal(llmImp.model, 'mock-fast')
  assert.ok(llmImp.text.includes('早期完成了核心协议重构'))
  assert.equal(logs.length, 0)

  const failImp = await buildColdArchiveImpressionDetailed(
    run,
    { useLlm: true },
    async () => {
      throw new Error('upstream_timeout')
    },
    { log: (m) => logs.push(m) }
  )
  assert.equal(failImp.summarizer, 'local')
  assert.equal(failImp.fallbackReason, 'upstream_timeout')
  assert.equal(logs.length, 1)
})
