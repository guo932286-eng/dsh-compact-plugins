import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  COMPACT_PROFILES,
  DEFAULT_CONFIG,
  loadConfig,
  normalizeConfig,
  saveConfig,
} from '../lib/core/config.mjs'
import {
  PLUGIN_NAME,
  TOMBSTONE_SOURCE_KIND,
  appendMissingWorkAnchors,
  buildSummaryDetailed,
  extractToolCallsInfo,
  extractWorkAnchors,
  formatRunForLlm,
  hasDialogueContent,
  inspectSessionSurface,
  isRollupTombstone,
  planCompaction,
  recallRawEvents,
  summarizeRunLocally,
  summarizeToolResultSignal,
} from '../lib/core/planner.mjs'
import { createHostLlmSummarizer } from '../lib/core/llm-summarizer.mjs'
import { createNativePanel } from '../lib/core/native-panel.mjs'
import { createHandler } from '../lib/web-api.mjs'
import {
  WORKFISH_COMPACT_CONFIG_SCHEMA,
  WORKFISH_COMPACT_OUTPUT_SCHEMA,
  createConfigToolDefinition,
  runCompactionForSession,
} from '../lib/index.js'

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-workfish-compact-'))
}

function makeWorkTurn(startSeq) {
  return [
    { seq: startSeq, type: 'turn/start' },
    {
      seq: startSeq + 1,
      type: 'user/message',
      time: 1796810000000,
      content: '帮我修一下登录超时重试的 bug，顺便晚上记得提醒我早点睡。',
      surfaceOp: 'append',
    },
    {
      seq: startSeq + 2,
      type: 'assistant/message',
      time: 1796810005000,
      content: [
        { type: 'tool-call', id: 'c-read-1', name: 'read_file', arguments: JSON.stringify({ Path: '/repo/src/auth.mjs' }) },
        { type: 'tool-call', id: 'c-read-2', name: 'read_file', arguments: JSON.stringify({ Path: '/repo/src/retry.mjs' }) },
      ],
      surfaceOp: 'append',
    },
    {
      seq: startSeq + 3,
      type: 'tool/result',
      time: 1796810006000,
      data: { message: { role: 'tool', toolCallId: 'c-read-1', content: 'export function login() {\n'.repeat(40) } },
      surfaceOp: 'append',
    },
    {
      seq: startSeq + 4,
      type: 'tool/result',
      time: 1796810007000,
      data: { message: { role: 'tool', toolCallId: 'c-read-2', content: 'export function retry() {\n'.repeat(40) } },
      surfaceOp: 'append',
    },
    {
      seq: startSeq + 5,
      type: 'assistant/message',
      time: 1796810010000,
      content: [
        { type: 'tool-call', id: 'c-edit-1', name: 'edit_file', arguments: JSON.stringify({ Path: '/repo/src/auth.mjs' }) },
        { type: 'tool-call', id: 'c-cmd-1', name: 'run_command', arguments: JSON.stringify({ CommandLine: 'npm test' }) },
      ],
      surfaceOp: 'append',
    },
    {
      seq: startSeq + 6,
      type: 'tool/result',
      time: 1796810012000,
      data: { message: { role: 'tool', toolCallId: 'c-edit-1', content: 'Made 1 replacement in /repo/src/auth.mjs' } },
      surfaceOp: 'append',
    },
    {
      seq: startSeq + 7,
      type: 'tool/result',
      time: 1796810015000,
      data: {
        message: {
          role: 'tool',
          toolCallId: 'c-cmd-1',
          content: 'Command exited with code 1\nAssertionError: timeout 5000ms exceeded on retry',
        },
      },
      surfaceOp: 'append',
    },
    {
      seq: startSeq + 8,
      type: 'assistant/message',
      time: 1796810020000,
      content: '已修改 auth.mjs，跑测试发现超时阈值 5000ms 过短，下一步放宽到 15000ms；晚上也记着提醒你早睡。',
      surfaceOp: 'append',
    },
    { seq: startSeq + 9, type: 'turn/end' },
  ]
}

test('1. 工具输出精华提取：连续读文件自动折叠，写入/命令/报错证据精准保留', () => {
  const events = makeWorkTurn(1)
  const run = { kind: 'summarize', startSeq: 2, endSeq: 9, rawChars: 3000, events: events.slice(1, 9) }

  const calls = extractToolCallsInfo(events[5])
  assert.equal(calls.length, 2)
  assert.equal(calls[0].isWrite, true)
  assert.equal(calls[0].shortPath, 'src/auth.mjs')
  assert.equal(calls[1].isExec, true)

  const errSig = summarizeToolResultSignal(events[7], calls[1])
  assert.equal(errSig.hasError, true)
  assert.match(errSig.text, /AssertionError/)

  const anchors = extractWorkAnchors(run)
  assert.equal(anchors.hasWorkSignals, true)
  assert.ok(anchors.modifiedFiles.includes('src/auth.mjs'))
  assert.ok(anchors.commands.includes('npm test'))
  assert.ok(anchors.errors.some((e) => e.includes('AssertionError')))

  // hybrid 双轨抄本：读文件折叠成一行，写入与报错保留精华，原话也完整保留
  const hybridText = formatRunForLlm(run, undefined, { compactProfile: 'hybrid', includeToolDigest: true })
  assert.match(hybridText, /登录超时重试/)
  assert.match(hybridText, /\[读取\/检索 ×2/)
  assert.match(hybridText, /\[工具结果 edit_file\(src\/auth\.mjs\)\]/)
  assert.match(hybridText, /\[工具报错 run_command\(npm test\)\]/)
  assert.equal(hybridText.includes('export function login()'), false)

  // companion 模式：工具返回全部压成计数占位
  const compText = formatRunForLlm(run, undefined, { compactProfile: 'companion' })
  assert.match(compText, /工具调用返回 ×2/)
  assert.equal(compText.includes('[工具报错'), false)
})

test('2. 折后工程锚点自动补漏 + 本地双轨兜底 + 纯工程执行段识别', async () => {
  const events = makeWorkTurn(1)
  const run = { kind: 'summarize', startSeq: 2, endSeq: 9, rawChars: 3000, events: events.slice(1, 9) }
  const cfg = normalizeConfig({ compactProfile: 'hybrid', maxSummaryChars: 900 })

  // 模型摘要故意漏写了改动文件名与报错，折后应自动补齐 [工程锚点]
  const detailed = await buildSummaryDetailed(run, cfg, async () => ({
    text: '- 对方让我排查登录重试问题，并提醒晚上早点睡。',
    model: 'deepseek/chat',
    summarizer: 'llm',
  }))
  assert.equal(detailed.origin, 'llm')
  assert.match(detailed.text, /\[工程锚点\]/)
  assert.match(detailed.text, /src\/auth\.mjs/)
  assert.match(detailed.text, /AssertionError/)

  // 关闭 appendMissingAnchors 时不追加
  const noAppend = appendMissingWorkAnchors(
    '- 对方让我排查登录重试问题。',
    run,
    { ...cfg, appendMissingAnchors: false },
    900
  )
  assert.equal(noAppend.includes('[工程锚点]'), false)

  // 本地兜底双轨摘要：同时保留用户原话 + 改动文件/命令/报错
  const localText = summarizeRunLocally(run, cfg)
  assert.match(localText, /登录超时重试/)
  assert.match(localText, /\[改动文件\] src\/auth\.mjs/)
  assert.match(localText, /\[报错\]/)

  // 报错行与命令中的敏感凭据应被自动脱敏
  const secretErrSig = summarizeToolResultSignal(
    {
      seq: 99,
      type: 'tool/result',
      content: 'HTTP 401 Error: Authorization: Bearer secret_token_1234567890 api_key=sk-abcdef1234567890',
    },
    { name: 'run_command', isExec: true }
  )
  assert.equal(secretErrSig.hasError, true)
  assert.equal(secretErrSig.text.includes('secret_token_1234567890'), false)
  assert.equal(secretErrSig.text.includes('sk-abcdef1234567890'), false)
  assert.match(secretErrSig.text, /\[REDACTED\]/)

  // 纯工程干活段（无聊天文字，仅有写文件和报错）：hybrid 模式应判为有实质内容，companion 判为无
  const pureWorkOnly = [events[5], events[6], events[7]]
  assert.equal(hasDialogueContent(pureWorkOnly, { compactProfile: 'hybrid' }), true)
  assert.equal(hasDialogueContent(pureWorkOnly, { compactProfile: 'companion' }), false)
})

test('3. 工具层 workfish_compact_config、只读 recall、Web API、二级合拢与 client.js 独立挂载', async () => {
  const tmpDir = createTempDir()
  const dshHome = path.join(tmpDir, '.dsh')
  const configPath = path.join(dshHome, 'workfish-compact', 'config.json')
  fs.mkdirSync(path.dirname(configPath), { recursive: true })

  // 确认配置隔离和 Schema 合规
  assert.equal(PLUGIN_NAME, 'dsh-workfish-compact')
  assert.equal(TOMBSTONE_SOURCE_KIND, 'plugin:dsh-workfish-compact')
  assert.deepEqual(COMPACT_PROFILES, ['hybrid', 'work', 'companion'])
  assert.equal(JSON.stringify(WORKFISH_COMPACT_CONFIG_SCHEMA).includes('anyOf'), false)
  assert.equal(JSON.stringify(WORKFISH_COMPACT_OUTPUT_SCHEMA).includes('anyOf'), false)

  const sid = 'session-workfish-01'
  saveConfig(
    {
      enabled: true,
      compactProfile: 'hybrid',
      targetMode: 'manual',
      sessionIds: [sid],
      thresholdChars: 200,
      keepRecentTurns: 1,
      rollupEnabled: true,
      rollupMinTombstones: 10,
      rollupKeepRecentTombstones: 6,
      rollupBatchSize: 4,
      rollupMaxSummaryChars: 900,
    },
    configPath
  )

  // 构建 12 条一级摘要 + 1 轮工作段 + 1 轮最新保护段
  const events = []
  let seq = 1
  for (let i = 0; i < 12; i += 1) {
    events.push({ seq: seq++, type: 'turn/start' })
    const rawStart = seq
    events.push({
      seq: seq++,
      type: 'user/message',
      time: 1796800000000 + i * 60000,
      content: `第${i + 1}次工单：把模块 mod_${i + 1}.mjs 的缓存失效时间改成 10 分钟。`,
      surfaceOp: 'append',
    })
    const rawEnd = seq
    events.push({
      seq: seq++,
      type: 'assistant/message',
      time: 1796800005000 + i * 60000,
      content: `已改完 mod_${i + 1}.mjs，测试通过。`,
      surfaceOp: 'append',
    })
    events.push({ seq: seq++, type: 'turn/end' })
    events.push({
      seq: seq++,
      type: 'user/message',
      content: `[短期记忆摘要 seq ${rawStart}-${rawEnd} · 模型]\n- 改动文件 mod_${i + 1}.mjs，缓存 TTL 改为 10 分钟。`,
      surfaceOp: { op: 'replace', startSeq: rawStart, endSeq: rawEnd },
      source: { kind: TOMBSTONE_SOURCE_KIND, origin: 'llm', model: 'deepseek/chat' },
    })
  }
  events.push({ seq: seq++, type: 'turn/start' })
  events.push({ seq: seq++, type: 'user/message', content: '最新一轮测试', surfaceOp: 'append' })
  events.push({ seq: seq++, type: 'assistant/message', content: '最新回复', surfaceOp: 'append' })
  events.push({ seq: seq++, type: 'turn/end' })

  const liveSession = {
    id: sid,
    header: { id: sid, title: '工具鱼工作台' },
    log: events,
    appendEvent: (ev) => {
      events.push({ ...ev, seq: seq++ })
    },
  }
  const fakeCtx = {
    get: (k) => {
      if (k === 'agents') return { get: (id) => (id === sid ? { session: liveSession } : null) }
      if (k === 'connection') return { requestRejection: () => null }
      return null
    },
  }

  // 1. 工具 set 档位 + recall 隔离与回查
  const tool = createConfigToolDefinition({ configPath, dshHome, getEvents: async () => events })
  const setRes = await tool.execute({ action: 'set', compactProfile: 'work', includeToolDigest: true })
  assert.equal(setRes.ok, true)
  assert.equal(setRes.config.compactProfile, 'work')

  const crossDenied = await tool.execute(
    { action: 'recall', sessionId: 'other-room', startSeq: 2, endSeq: 3 },
    { agent: { session: { id: sid } } }
  )
  assert.equal(crossDenied.ok, false)

  const recallOk = await tool.execute(
    { action: 'recall', startSeq: 2, endSeq: 3 },
    { agent: { session: { id: sid } } }
  )
  assert.equal(recallOk.ok, true)
  assert.match(recallOk.recall.text, /mod_1\.mjs/)

  // 2. Web API /workfish-compact/api/config & /session/recall
  const handler = createHandler(fakeCtx, { configPath, dshHome })
  const invoke = async (method, urlPath, bodyObj = null) => {
    const req = new EventEmitter()
    req.method = method
    req.url = urlPath
    req.headers = { host: '127.0.0.1' }
    let statusCode = 0
    let rawBody = ''
    const res = {
      writableEnded: false,
      writeHead(code) {
        statusCode = code
      },
      end(chunk) {
        rawBody += String(chunk || '')
        this.writableEnded = true
      },
    }
    const p = handler(req, res)
    if (bodyObj !== null) {
      req.emit('data', Buffer.from(JSON.stringify(bodyObj)))
    }
    req.emit('end')
    await p
    return { statusCode, body: JSON.parse(rawBody || '{}') }
  }

  const webSet = await invoke('POST', '/workfish-compact/api/config', {
    compactProfile: 'hybrid',
    appendMissingAnchors: true,
  })
  assert.equal(webSet.statusCode, 200)
  assert.equal(webSet.body.data.config.compactProfile, 'hybrid')

  const webRecall = await invoke(
    'GET',
    `/workfish-compact/api/session/recall?sessionId=${encodeURIComponent(sid)}&query=${encodeURIComponent('mod_7.mjs')}`
  )
  assert.equal(webRecall.statusCode, 200)
  assert.match(webRecall.body.data.text, /mod_7\.mjs/)

  // 3. 二级合拢 + 不套娃
  const compRes = await runCompactionForSession(fakeCtx, liveSession, {
    configPath,
    dshHome,
    summarizer: async ({ isRollup }) => {
      assert.equal(isRollup, true)
      return {
        text: '- 阶段完成：mod_1.mjs ~ mod_4.mjs 缓存 TTL 统一改为 10 分钟并验收通过。',
        model: 'deepseek/chat',
        summarizer: 'llm',
      }
    },
  })
  assert.equal(compRes.executed, true)
  assert.equal(isRollupTombstone(compRes.tombstones[0]), true)
  assert.equal(
    planCompaction(events, loadConfig(configPath)).runs.some((r) => r.kind === 'rollup'),
    false
  )

  // 4. LLM summarizer 在 work / hybrid 档位下正常构造 16k 预算请求
  const llmCalls = []
  const summ = createHostLlmSummarizer({
    llm: {
      async *stream(opts) {
        llmCalls.push(opts)
        yield { type: 'text-delta', index: 0, text: '- 改动 auth.mjs，修复超时问题。' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    session: { header: { id: sid } },
    events: [],
    config: {
      compactProfile: 'work',
      useLlm: true,
      summarizationProvider: 'deepseek',
      summarizationModel: 'deepseek-chat',
    },
  })
  const wEvents = makeWorkTurn(1)
  const wRes = await summ({
    run: { kind: 'summarize', startSeq: 2, endSeq: 9, rawChars: 2000, events: wEvents.slice(1, 9) },
    prompt: DEFAULT_CONFIG.summaryPrompt,
    maxSummaryChars: 900,
  })
  assert.equal(wRes.summarizer, 'llm')
  assert.match(llmCalls[0].messages[0].content[0].text, /Open TODO/)

  // 5. 原生面板支持切换档位
  const panel = createNativePanel(fakeCtx, { configPath, dshHome })
  const viewRes = panel.view({ sessionId: sid }, { locale: 'zh-CN' })
  assert.equal(viewRes.title, '工具鱼记忆压缩')
  const cyc = panel.actions['cycle-profile']({ sessionId: sid }, { locale: 'zh-CN' })
  assert.match(cyc.toast, /偏工程干活/)

  // 6. client.js 独立挂载为 dsh-workfish-compact（不与 dsh-companion-compact 冲突）
  const clientSrc = fs.readFileSync(
    new URL('../lib/client.js', import.meta.url),
    'utf8'
  )
  const loaded = []
  const origWin = globalThis.window
  globalThis.window = { __ModuleLoader__: { load: (entry) => loaded.push(entry) } }
  try {
    new Function(clientSrc)()
  } finally {
    if (origWin === undefined) delete globalThis.window
    else globalThis.window = origWin
  }
  assert.equal(loaded.length, 1)
  assert.equal(loaded[0].id, 'dsh-workfish-compact')
  const hookReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (init) => ({ current: init }),
  }
  const mod = loaded[0].factory((id) => (id === 'react' ? hookReact : {}))
  assert.equal(mod.sectionId, 'dsh-workfish-compact')
  assert.equal(mod.order, 13)
  assert.equal(mod.WorkfishCompactSection().props.className, 'dcc')

  // inspectSessionSurface 透出 workAnchors
  const insp = inspectSessionSurface(makeWorkTurn(1), { compactProfile: 'hybrid', keepRecentTurns: 0 })
  assert.ok(insp.metrics.totalEvents > 0)

  fs.rmSync(tmpDir, { recursive: true, force: true })
})
