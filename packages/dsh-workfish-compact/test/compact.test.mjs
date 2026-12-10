import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  COMPACT_PROFILES,
  DEFAULT_CONFIG,
  PROFILE_PROMPTS,
  loadConfig,
  normalizeConfig,
  resolveSummaryConfigPriority,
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
  isWakeSource,
  isWakeUserEvent,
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
  runSelfCheck,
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

test('4. 工具鱼版：摘要配置优先级、useLlm=false 提示、profile 联动与跨对话桥唤醒排除', async () => {
  const tmpDir = createTempDir()
  const dshHome = path.join(tmpDir, '.dsh')
  const configPath = path.join(dshHome, 'workfish-compact', 'config.json')

  // 1. 跨对话桥唤醒过滤 + ignoreSourceKinds 优先于 bridge: true
  const bridgeWakeEvent = {
    seq: 10,
    type: 'user/message',
    data: {
      content: [
        {
          type: 'text',
          text:
            '[跨对话联动 · 第 1/5 轮 · 来自 Gemini (cs_abc123)]\n' +
            '同步一下排障进度，这段噪音不应该占本地摘要配额。'.repeat(6),
        },
      ],
      source: { kind: 'user' },
    },
  }
  assert.equal(isWakeUserEvent(bridgeWakeEvent), true)
  assert.equal(isWakeSource({ kind: 'agy-bridge' }), true)
  const qqBridge = {
    seq: 11,
    type: 'user/message',
    data: {
      content: [{ type: 'text', text: '[跨对话联动] 群友贴的日志' }],
      source: { kind: 'plugin:qq', bridge: true },
    },
  }
  assert.equal(isWakeUserEvent(qqBridge), false)
  assert.equal(isWakeUserEvent(qqBridge, ['plugin:qq']), true)

  const localSummary = summarizeRunLocally(
    {
      startSeq: 10,
      endSeq: 15,
      rawChars: 1200,
      events: [
        bridgeWakeEvent,
        { seq: 12, type: 'user/message', content: '改用方案 B，先把缓存 TTL 改成 10 分钟。' },
        { seq: 13, type: 'assistant/message', content: '已改为方案 B 并更新了配置。' },
      ],
    },
    { useLlm: false, maxSummaryChars: 900, compactProfile: 'hybrid' }
  )
  assert.equal(localSummary.includes('跨对话联动'), false)
  assert.match(localSummary, /改用方案 B/)

  // 2. normalizeConfig 按 compactProfile 填充默认提示词，且自定义 summaryPrompt 优先于 profile 默认
  const workNorm = normalizeConfig({ compactProfile: 'work' })
  assert.equal(workNorm.summaryPrompt, PROFILE_PROMPTS.work)
  const customNorm = normalizeConfig({
    compactProfile: 'work',
    summaryPrompt: '改过主意必须单独写一条',
  })
  assert.equal(customNorm.summaryPrompt, '改过主意必须单独写一条')

  // 3. resolveSummaryConfigPriority 显式标出 useLlm=false 时哪些项不生效
  const localPriority = resolveSummaryConfigPriority({
    useLlm: false,
    compactProfile: 'work',
    maxSummaryChars: 1200,
    summaryPrompt: '不要压成一句查过了',
  })
  assert.equal(localPriority.mode, 'local')
  assert.equal(localPriority.isCustomSummaryPrompt, true)
  assert.ok(localPriority.activeControls.includes('maxSummaryChars'))
  assert.ok(localPriority.activeControls.includes('compactProfile'))
  assert.ok(localPriority.activeControls.includes('includeToolDigest'))
  assert.ok(localPriority.inactiveControls.includes('summaryPrompt'))
  assert.equal(localPriority.inactiveControls.includes('includeToolDigest'), false)
  assert.ok(localPriority.warnings.some((w) => w.includes('summaryPrompt')))

  // 4. 工具 set 在 useLlm=false 修改 summaryPrompt 时透出 warnings 与 summaryPriority
  const toolDef = createConfigToolDefinition({ configPath, dshHome })
  const setRes = await toolDef.execute(
    { action: 'set', useLlm: false, summaryPrompt: '没想清楚就写没想清楚' },
    { sessionId: 'session-wf-prio-1' }
  )
  assert.equal(setRes.ok, true)
  assert.equal(setRes.summaryPriority.mode, 'local')
  assert.ok(Array.isArray(setRes.warnings) && setRes.warnings.length > 0)

  // 5. LLM 提示词优先级：用户自定义 summaryPrompt 位于 P1，高于 compactProfile 默认规则 P2
  const promptsSeen = []
  const summ = createHostLlmSummarizer({
    llm: {
      async *stream(opts) {
        promptsSeen.push(opts.messages[0].content[0].text)
        yield { type: 'text-delta', index: 0, text: '- 改过主意：改用方案 B。' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    session: { header: { id: 'session-wf-prio-1' } },
    events: [],
    config: {
      compactProfile: 'work',
      useLlm: true,
      summarizationProvider: 'deepseek',
      summarizationModel: 'deepseek-chat',
    },
  })
  const wEvents = makeWorkTurn(1)
  await summ({
    run: { kind: 'summarize', startSeq: 2, endSeq: 9, rawChars: 2000, events: wEvents.slice(1, 9) },
    prompt: '改过主意必须单独写一条',
    maxSummaryChars: 900,
  })
  assert.match(promptsSeen[0], /【P0 硬约束（不可突破）】/)
  assert.match(promptsSeen[0], /【P1 最高业务优先级 · 用户自定义摘要要求】/)
  assert.match(promptsSeen[0], /改过主意必须单独写一条/)
  assert.match(promptsSeen[0], /【P2 默认摘要侧重点（work 档，未与 P1 冲突时生效）】/)
  assert.ok(
    promptsSeen[0].indexOf('【P1 最高业务优先级') < promptsSeen[0].indexOf('【P2 默认摘要侧重点')
  )

  fs.rmSync(tmpDir, { recursive: true, force: true })
})

test('5. 工具鱼版：不把源码当报错、脱敏用户目录与内部陪伴路径、includeToolDigest=false 全链路一致、bridge-<uuid> 与桥降权', () => {
  // 1. 不把源码/只读检索结果误判为报错
  const readSourceRes = summarizeToolResultSignal(
    {
      seq: 10,
      type: 'tool/result',
      content: [
        'Showing lines 1-30 of 80',
        "12: const err = new Error('fail')",
        "13: throw new TypeError('token expired')",
        '14: AssertionError: should not trigger from file read',
      ].join('\n'),
    },
    { name: 'read_file', shortPath: 'src/auth.mjs', isRead: true, isWrite: false, isExec: false }
  )
  assert.equal(readSourceRes.kind, 'read')
  assert.equal(readSourceRes.hasError, false)

  const grepRes = summarizeToolResultSignal(
    {
      seq: 11,
      type: 'tool/result',
      content: 'Command exited with code 0\nsrc/a.mjs:5: Error: test\nsrc/b.mjs:9: throw new Error("boom")',
    },
    { name: 'run_command', command: 'grep -rn "Error" src/', isRead: false, isWrite: false, isExec: true }
  )
  assert.equal(grepRes.kind, 'read')
  assert.equal(grepRes.hasError, false)

  // 1b. 零失败/空报错回执不误判为报错，非零 fail N 与 failed: N 仍正确识别为报错
  for (const okReceipt of [
    '{"ok":true,"sent":1,"failed":0}',
    '{"ok":true,"error":null,"errors":[],"isError":false,"errno":0}',
    'Tests: 0 failed, 12 passed, 12 total',
    'ℹ pass 14\nℹ fail 0',
    'Found 0 errors.',
  ]) {
    const res = summarizeToolResultSignal({ seq: 12, type: 'tool/result', content: okReceipt })
    assert.equal(res.hasError, false, `零错误成功回执不应判为报错: ${okReceipt}`)
  }
  const okAnchors = extractWorkAnchors({
    events: [{ seq: 12, type: 'tool/result', content: '{"ok":true,"sent":1,"failed":0}' }],
  })
  assert.equal(okAnchors.errors.length, 0)

  for (const realFail of [
    '{"ok":false,"failed":2}',
    'Tests: 10 failed, 2 passed',
    'ℹ fail 2',
    'Found 3 errors.',
  ]) {
    const res = summarizeToolResultSignal({ seq: 13, type: 'tool/result', content: realFail })
    assert.equal(res.hasError, true, `真实非零失败应识别为报错: ${realFail}`)
  }

  // 2. 排除伴生插件内部状态路径，且脱敏宿主个人目录前缀
  const pathTestRun = {
    kind: 'summarize',
    startSeq: 1,
    endSeq: 9,
    rawChars: 2400,
    events: [
      { seq: 1, type: 'user/message', content: '帮我查下报错，顺便写今天日记。' },
      {
        seq: 2,
        type: 'assistant/message',
        content: [
          { type: 'tool-call', id: 'w-diary', name: 'write_file', arguments: JSON.stringify({ Path: '/Users/alice/.dsh-fish/home/diary/2026-12-10.md' }) },
          { type: 'tool-call', id: 'r-src', name: 'read_file', arguments: JSON.stringify({ Path: '/Users/alice/project/src/app.mjs' }) },
          { type: 'tool-call', id: 'cmd-ro', name: 'run_command', arguments: JSON.stringify({ CommandLine: 'grep -rn "Error" /Users/alice/project/src/' }) },
          { type: 'tool-call', id: 'cmd-fail', name: 'run_command', arguments: JSON.stringify({ CommandLine: 'node /Users/alice/project/src/app.mjs' }) },
        ],
      },
      {
        seq: 3,
        type: 'tool/result',
        data: { message: { role: 'tool', toolCallId: 'w-diary', content: 'Wrote /Users/alice/.dsh-fish/home/diary/2026-12-10.md' } },
      },
      {
        seq: 4,
        type: 'tool/result',
        data: {
          message: {
            role: 'tool',
            toolCallId: 'r-src',
            content: "Showing lines 1-20 of 50\n12: const err = new Error('fail')\n13: throw new TypeError('token expired')",
          },
        },
      },
      {
        seq: 5,
        type: 'tool/result',
        data: {
          message: {
            role: 'tool',
            toolCallId: 'cmd-ro',
            content: 'Command exited with code 0\nsrc/app.mjs:12: const err = new Error("fail")',
          },
        },
      },
      {
        seq: 6,
        type: 'tool/result',
        data: {
          message: {
            role: 'tool',
            toolCallId: 'cmd-fail',
            content: 'Command exited with code 1\nError: ENOENT open /home/bob/app/index.js',
          },
        },
      },
    ],
  }

  const anchors = extractWorkAnchors(pathTestRun)
  assert.equal(anchors.modifiedFiles.some((f) => f.includes('diary') || f.includes('.dsh-fish')), false)
  assert.ok(anchors.commands.every((c) => !c.includes('/Users/alice')))
  assert.ok(anchors.commands.some((c) => c.includes('~/project/src/app.mjs')))
  assert.equal(anchors.errors.length, 1)
  assert.equal(anchors.errors[0].includes('token expired'), false)
  assert.equal(anchors.errors[0].includes('/home/bob'), false)
  assert.match(anchors.errors[0], /~\/app\/index\.js/)

  const transcript = formatRunForLlm(pathTestRun, 6000, { compactProfile: 'hybrid', includeToolDigest: true })
  assert.match(transcript, /\[工具报错 run_command/)
  assert.equal(transcript.includes('token expired'), false)
  assert.equal(transcript.includes('Error: test'), false)
  assert.equal(transcript.includes('/home/bob'), false)

  // 3. includeToolDigest: false 在本地摘要与折后补漏路径上均生效
  const workTurn = makeWorkTurn(1)
  const workRun = { kind: 'summarize', startSeq: 2, endSeq: 9, rawChars: 3000, events: workTurn.slice(1, 9) }
  const localNoDigest = summarizeRunLocally(workRun, {
    useLlm: false,
    compactProfile: 'hybrid',
    includeToolDigest: false,
    maxSummaryChars: 900,
  })
  assert.equal(localNoDigest.includes('[改动文件]'), false)
  assert.equal(localNoDigest.includes('[命令]'), false)
  assert.equal(localNoDigest.includes('[报错]'), false)

  const postNoDigest = appendMissingWorkAnchors(
    '- 对方让我排查登录重试问题。',
    workRun,
    { compactProfile: 'hybrid', includeToolDigest: false, appendMissingAnchors: true },
    900
  )
  assert.equal(postNoDigest.includes('[工程锚点]'), false)

  // 4. 泛化 bridge-<uuid> 唤醒识别与 bridge: true 降权
  assert.equal(
    isWakeSource({ kind: 'user', rpcId: 'bridge-550e8400-e29b-41d4-a716-446655440000' }),
    true
  )
  assert.equal(
    isWakeSource({
      kind: 'plugin:qq',
      bridge: true,
      rpcId: 'bridge-550e8400-e29b-41d4-a716-446655440000',
    }),
    false
  )
  const bridgedRun = {
    startSeq: 1,
    endSeq: 4,
    rawChars: 900,
    events: [
      {
        seq: 1,
        type: 'user/message',
        data: {
          content: [{ type: 'text', text: '桥唤醒噪音，不应进入摘要。' }],
          source: { kind: 'user', rpcId: 'bridge-550e8400-e29b-41d4-a716-446655440000' },
        },
      },
      {
        seq: 2,
        type: 'user/message',
        data: {
          content: [{ type: 'text', text: '群友贴过来的长段测试反馈信息，用于验证降权顺序。' }],
          source: { kind: 'plugin:qq', bridge: true, rpcId: 'bridge-550e8400-e29b-41d4-a716-446655440000' },
        },
      },
      {
        seq: 3,
        type: 'user/message',
        data: {
          content: [{ type: 'text', text: '今天先把工具鱼的报错误判修掉。' }],
          source: { kind: 'user', clientTimeZone: 'Asia/Shanghai' },
        },
      },
      { seq: 4, type: 'assistant/message', content: '好，这就动手修改判断顺序。' },
    ],
  }
  const localBridged = summarizeRunLocally(bridgedRun, {
    useLlm: false,
    compactProfile: 'hybrid',
    maxSummaryChars: 900,
  })
  assert.equal(localBridged.includes('桥唤醒噪音'), false)
  assert.match(localBridged, /- 用户：今天先把工具鱼/)
  assert.ok(localBridged.indexOf('- 回复：') < localBridged.indexOf('- 桥接：'))
})

test('6. v0.1.4 本地三档分化（work/hybrid/companion）、代码块安全折叠、严格 OUTPUT_SCHEMA 与一键自检', async () => {
  const tmpDir = createTempDir()
  const dshHome = path.join(tmpDir, '.dsh')
  const configPath = path.join(dshHome, 'workfish-compact', 'config.json')
  saveConfig({ useLlm: false, summaryPrompt: '自定义规则测试', debug: false }, configPath)

  // 1. 同一段 run 下 work / hybrid / companion 三档在本地模式下输出明显分化，且行内反引号正则不被误伤
  const workAndChatRun = {
    startSeq: 1,
    endSeq: 6,
    events: [
      {
        seq: 1,
        type: 'user/message',
        data: {
          content: [
            {
              type: 'text',
              text: "排查 `t.replace(/```[\\s\\S]*?```/g, '[代码]')` 别误伤正文，然后把三档策略也拆分清楚\n```js\nconst innerFence = 'should_fold'\n```",
            },
          ],
          source: { kind: 'user' },
        },
      },
      {
        seq: 2,
        type: 'assistant/message',
        data: {
          content: [
            {
              type: 'tool_use',
              id: 'call_wf_1',
              name: 'edit_file',
              input: { Path: '/tmp/demo/src/planner.mjs' },
            },
          ],
        },
      },
      {
        seq: 3,
        type: 'tool/result',
        data: {
          toolCallId: 'call_wf_1',
          content: [{ type: 'text', text: 'Applied 1 edit to /tmp/demo/src/planner.mjs' }],
        },
      },
      {
        seq: 4,
        type: 'assistant/message',
        data: {
          content: [
            {
              type: 'text',
              text: '我已经改成了按行围栏匹配，正文里复述的正则不会被误折叠。同时把 work、hybrid、companion 的锚点顺位和回复配额拉开了差距，避免三档输出完全相同。',
            },
          ],
        },
      },
    ],
  }

  const workOut = summarizeRunLocally(workAndChatRun, {
    useLlm: false,
    compactProfile: 'work',
    includeToolDigest: true,
    maxSummaryChars: 900,
  })
  const hybridOut = summarizeRunLocally(workAndChatRun, {
    useLlm: false,
    compactProfile: 'hybrid',
    includeToolDigest: true,
    maxSummaryChars: 900,
  })
  const companionOut = summarizeRunLocally(workAndChatRun, {
    useLlm: false,
    compactProfile: 'companion',
    includeToolDigest: true,
    maxSummaryChars: 900,
  })

  assert.notEqual(workOut, hybridOut)
  assert.notEqual(hybridOut, companionOut)
  assert.notEqual(workOut, companionOut)
  assert.ok(workOut.indexOf('- [改动文件]') >= 0 && workOut.indexOf('- [改动文件]') < workOut.indexOf('- 用户：'))
  assert.ok(hybridOut.indexOf('- 用户：') >= 0 && hybridOut.indexOf('- 用户：') < hybridOut.indexOf('- [改动文件]'))
  assert.equal(companionOut.includes('- [改动文件]'), false)
  assert.ok(workOut.includes('同时把 work'), 'work 档应保留最多 2 句技术回复')
  assert.equal(hybridOut.includes('同时把 work'), false, 'hybrid 档只取第 1 句回复')
  assert.ok(hybridOut.includes("t.replace(/```[\\s\\S]*?```/g, '[代码]')"))
  assert.equal(hybridOut.includes('should_fold'), false)

  // 2. 严格 OUTPUT_SCHEMA 无禁忌字段，且覆盖 status / set / self_check 返回键
  const schemaJson = JSON.stringify(WORKFISH_COMPACT_OUTPUT_SCHEMA)
  for (const forbidden of ['anyOf', 'oneOf', 'allOf']) {
    assert.equal(schemaJson.includes(`"${forbidden}"`), false)
  }
  const assertMatchesStrictSchema = (val, schema, pathLabel = 'root') => {
    if (!schema || typeof val !== 'object' || val === null) return
    if (schema.type === 'array' && Array.isArray(val) && schema.items) {
      val.forEach((item, idx) => assertMatchesStrictSchema(item, schema.items, `${pathLabel}[${idx}]`))
      return
    }
    if (schema.type === 'object' && schema.additionalProperties === false) {
      const props = schema.properties || {}
      for (const k of Object.keys(val)) {
        assert.ok(Object.hasOwn(props, k), `${pathLabel}.${k} 未在 OUTPUT_SCHEMA 中声明`)
        assertMatchesStrictSchema(val[k], props[k], `${pathLabel}.${k}`)
      }
    }
  }

  const fakeCtx = {
    get(key) {
      if (key === 'connection') return { requestRejection: () => 0 }
      if (key === 'dshHomePath') return () => dshHome
      return null
    },
  }
  const tool = createConfigToolDefinition({ ctx: fakeCtx, configPath, dshHome })
  const statusOut = await tool.execute({ action: 'status' }, {})
  const setOut = await tool.execute({ action: 'set', useLlm: false, summaryPrompt: '测试提示词' }, {})
  const selfCheckOut = await tool.execute({ action: 'self_check' }, {})

  assertMatchesStrictSchema(statusOut, WORKFISH_COMPACT_OUTPUT_SCHEMA, 'status')
  assertMatchesStrictSchema(setOut, WORKFISH_COMPACT_OUTPUT_SCHEMA, 'set')
  assertMatchesStrictSchema(selfCheckOut, WORKFISH_COMPACT_OUTPUT_SCHEMA, 'self_check')
  assert.equal(selfCheckOut.ok, true)
  assert.equal(selfCheckOut.selfCheck.ok, true)
  assert.equal(selfCheckOut.selfCheck.passed, 6)

  // 3. runSelfCheck + Web API GET /self-check + 原生面板 2k_2 / self-check
  const directCheck = runSelfCheck(fakeCtx, { configPath, dshHome })
  assert.equal(directCheck.ok, true)
  assert.equal(directCheck.total, 6)

  const handler = createHandler(fakeCtx, { configPath, dshHome })
  const req = new EventEmitter()
  req.method = 'GET'
  req.url = '/workfish-compact/api/self-check'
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
  req.emit('end')
  await p
  const parsed = JSON.parse(rawBody || '{}')
  assert.equal(statusCode, 200)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.data.ok, true)
  assert.equal(parsed.data.passed, 6)

  const panel = createNativePanel(fakeCtx, { configPath, dshHome })
  const preset2k = panel.actions.preset({ sessionId: 'wf-1' }, { locale: 'zh-CN', value: '2k_2' })
  assert.equal(loadConfig(configPath).thresholdChars, 2000)
  assert.equal(loadConfig(configPath).keepRecentTurns, 2)
  assert.match(preset2k.toast, /2k/)

  const panelCheck = panel.actions['self-check']({ sessionId: 'wf-1' }, { locale: 'zh-CN' })
  assert.match(panelCheck.toast, /自检通过/)
  assert.match(panelCheck.patch.calloutText, /6\/6 项自检通过/)

  fs.rmSync(tmpDir, { recursive: true, force: true })
})
