import path from 'node:path'
import zlib from 'node:zlib'
import {
  getConfigCorruptionState,
  loadConfig,
  maskDisplayPath,
  resolveConfigPath,
  resolveDshHome,
  resolveSummaryConfigPriority,
} from './config.mjs'
import {
  buildDropTombstoneEvent,
  extractAssistantReasoningText,
  getEventCharLength,
  inspectTailSurface,
  isDropTombstone,
  isWakeSource,
  planCompaction,
  planTailPrune,
  summarizeRunLocally,
} from './planner.mjs'
import { decompressZstdBufferResilient } from './zstd.mjs'

/**
 * 只读、零 Token 开销的插件健康自检（验证配置优先级、多帧 .zstd 解析、唤醒/桥过滤与本地代码块折叠）。
 */
export function runSelfCheck(ctx = null, options = {}) {
  const startedAt = Date.now()
  const dshHome = resolveDshHome(ctx, options?.dshHome)
  const configPath = resolveConfigPath(ctx, { ...options, dshHome })
  const config = loadConfig(configPath)
  const corruption = getConfigCorruptionState(configPath)
  const priority = resolveSummaryConfigPriority(config)
  const effectiveMode = priority.mode
  const checks = []
  const warnings = [...(priority.warnings || [])]
  if (corruption) {
    warnings.push(`配置文件已损坏并已备份为 ${path.basename(corruption.backupPath)}`)
  }

  // 1. 配置与生效链路检查
  const configOk =
    !corruption &&
    Number.isFinite(config.thresholdChars) &&
    config.thresholdChars >= 100 &&
    Number.isFinite(config.keepRecentTurns) &&
    config.keepRecentTurns >= 0 &&
    Number.isFinite(config.maxSummaryChars) &&
    config.maxSummaryChars >= 100 &&
    Number.isFinite(config.replyMaxChars) &&
    config.replyMaxChars >= 40 &&
    Number.isFinite(config.replySentenceLimit) &&
    config.replySentenceLimit >= 1
  checks.push({
    id: 'config_and_priority',
    label: '配置加载与优先级仲裁',
    ok: configOk,
    detail: corruption
      ? `配置文件损坏，已隔离备份至 ${path.basename(corruption.backupPath)}`
      : configOk
        ? `${effectiveMode === 'llm' ? '模型+本地兜底' : '纯本地规则'} | 阈值=${config.thresholdChars} | 保留=${config.keepRecentTurns}轮 | 上限=${config.maxSummaryChars}字 | 回复=${config.replyMaxChars}字/${config.replySentenceLimit}句`
        : '核心数值参数超出有效范围',
  })

  // 2. 多帧 .zstd 解压检查
  let zstdOk = false
  let zstdDetail = '当前 Node 运行时不支持内置 zstd 解压'
  if (typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function') {
    try {
      const f1 = zlib.zstdCompressSync(Buffer.from('{"seq":1,"type":"user/message"}\n', 'utf8'))
      const f2 = zlib.zstdCompressSync(Buffer.from('{"seq":2,"type":"assistant/message"}\n', 'utf8'))
      const combined = Buffer.concat([f1, f2])
      const decoded = decompressZstdBufferResilient(combined)
      zstdOk = decoded.includes('"seq":1') && decoded.includes('"seq":2')
      zstdDetail = zstdOk
        ? `双帧拼接解码通过 (${combined.length}B)`
        : `双帧解码缺失后续帧: ${decoded.slice(0, 60)}`
    } catch (err) {
      zstdOk = false
      zstdDetail = `解码异常: ${String(err?.message ?? err).slice(0, 80)}`
    }
  }
  checks.push({
    id: 'zstd_multiframe',
    label: '多帧 .zstd 会话底稿解析',
    ok: zstdOk,
    detail: zstdDetail,
  })

  // 3. 唤醒 / 跨会话桥过滤与白名单覆盖检查
  const wakeHitBuiltin = isWakeSource({ kind: 'fish-wake' }) === true
  const wakeHitBareBridge =
    isWakeSource({ kind: 'prompt', rpcId: 'bridge-selfcheck-1' }) === true
  const keepHumanBridge =
    isWakeSource({ kind: 'plugin:dsh-onebot-qq', bridge: true }) === false
  const ignoreOverridesBridge =
    isWakeSource({ kind: 'plugin:dsh-onebot-qq', bridge: true }, ['plugin:dsh-onebot-qq']) === true
  const wakeOk = wakeHitBuiltin && wakeHitBareBridge && keepHumanBridge && ignoreOverridesBridge
  checks.push({
    id: 'wake_and_bridge_filter',
    label: '唤醒与跨会话桥过滤',
    ok: wakeOk,
    detail: wakeOk
      ? '已过滤插件唤醒与裸 bridge-* 唤醒；保留聊天桥；ignoreSourceKinds 可覆盖放行'
      : `过滤断言失败 (${JSON.stringify({
          wakeHitBuiltin,
          wakeHitBareBridge,
          keepHumanBridge,
          ignoreOverridesBridge,
        })})`,
  })

  // 4. 代码块安全折叠与本地摘要输出检查
  const syntheticRun = {
    startSeq: 1,
    endSeq: 5,
    events: [
      {
        seq: 1,
        type: 'user/message',
        data: {
          content: [{ type: 'text', text: '定时唤醒，检查状态。' }],
          source: { kind: 'prompt', rpcId: 'bridge-selfcheck-wake' },
        },
      },
      {
        seq: 2,
        type: 'user/message',
        data: {
          content: [
            {
              type: 'text',
              text: "排查正则 `t.replace(/```[\\s\\S]*?```/g, '[代码]')` 别误伤正文\n```js\nconst demo = 1\n```",
            },
          ],
          source: { kind: 'user' },
        },
      },
      {
        seq: 3,
        type: 'assistant/message',
        data: {
          content: [{ type: 'text', text: '好的，已经改成按行围栏匹配了。' }],
        },
      },
    ],
  }
  const localText = summarizeRunLocally(syntheticRun, {
    maxSummaryChars: Math.max(400, config.maxSummaryChars),
    userName: config.userName,
    ignoreSourceKinds: config.ignoreSourceKinds,
  })
  const proseSafe =
    localText.includes("t.replace(/```[\\s\\S]*?```/g, '[代码]')") &&
    !localText.includes("[代码]'))")
  const fenceFolded = localText.includes('[代码]') && !localText.includes('const demo = 1')
  const wakeDropped = !localText.includes('定时唤醒，检查状态')
  const localOk = proseSafe && fenceFolded && wakeDropped
  checks.push({
    id: 'code_fence_and_local_summary',
    label: '代码块安全折叠与本地摘要',
    ok: localOk,
    detail: localOk
      ? `引用正则未被误伤，围栏代码块已折叠，长度=${localText.length}字`
      : `异常: proseSafe=${proseSafe}, fenceFolded=${fenceFolded}, wakeDropped=${wakeDropped}`,
  })

  // 5. 尾巴排毒与工具配对护栏检查
  const tailTestEvents = [
    {
      seq: 0,
      type: 'system/message',
      surfaceOp: 'append',
      data: {
        message: {
          id: 'sc-sys',
          role: 'system',
          content: [{ type: 'text', text: 'sys' }],
          source: { kind: 'system-prompt' },
        },
      },
    },
    { seq: 1, type: 'turn/start' },
    {
      seq: 2,
      type: 'user/message',
      surfaceOp: 'append',
      data: {
        id: 'sc-u1',
        role: 'user',
        content: [{ type: 'text', text: '你好' }],
        source: { kind: 'user' },
      },
    },
    {
      seq: 3,
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        message: {
          id: 'sc-a1',
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'sc-call-1', name: 'demo', arguments: '{}' }],
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
        },
      },
    },
    {
      seq: 4,
      type: 'tool/result',
      surfaceOp: 'append',
      data: {
        message: {
          id: 'sc-tr-1',
          role: 'tool',
          toolCallId: 'sc-call-1',
          content: [{ type: 'text', text: 'ok' }],
          source: { kind: 'tool', callId: 'sc-call-1' },
        },
      },
    },
    {
      seq: 5,
      type: 'assistant/message',
      surfaceOp: 'append',
      data: {
        message: {
          id: 'sc-a2',
          role: 'assistant',
          content: [{ type: 'reasoning', text: '循环复读思考片段'.repeat(40) }],
          source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' },
        },
      },
    },
    { seq: 6, type: 'turn/end' },
  ]
  const reasoningExcluded =
    getEventCharLength(tailTestEvents[5]) === 0 &&
    extractAssistantReasoningText(tailTestEvents[5]).length > 200
  const tailScan = inspectTailSurface(tailTestEvents, config, { turns: 10 })
  const sysNode = tailScan.turns.flatMap((t) => t.nodes).find((n) => n.seq === 0)
  const loopNode = tailScan.turns.flatMap((t) => t.nodes).find((n) => n.seq === 5)
  const loopFlagged = Boolean(
    loopNode?.riskFlags?.some((f) => f.code === 'empty_assistant') &&
      loopNode?.riskFlags?.some((f) => f.code === 'reasoning_loop') &&
      sysNode?.deletable === false
  )
  const pairPlan = planTailPrune(tailTestEvents, [4], config)
  const pairExpanded =
    pairPlan.ok === true &&
    pairPlan.segments.length === 1 &&
    pairPlan.segments[0].startSeq === 3 &&
    pairPlan.segments[0].endSeq === 4 &&
    pairPlan.autoExpandedSeqs.includes(3)
  let dropOk = false
  if (pairExpanded) {
    const dropEv = buildDropTombstoneEvent(pairPlan.segments[0])
    dropOk =
      isDropTombstone(dropEv) === true &&
      Array.isArray(dropEv.content) &&
      dropEv.content.length === 0 &&
      planCompaction([...tailTestEvents, { ...dropEv, seq: 7 }], {
        ...config,
        enabled: true,
        thresholdChars: 999999,
      }).runs.length === 0
  }
  const tailDetoxOk = reasoningExcluded && loopFlagged && pairExpanded && dropOk
  checks.push({
    id: 'tail_detox_and_drop_guard',
    label: '尾巴排毒与工具配对护栏',
    ok: tailDetoxOk,
    detail: tailDetoxOk
      ? '思考链已从字数统计剥离；空思考循环精准标红；工具配对自动连选；0 Token 占位不回弹'
      : `异常: ${JSON.stringify({ reasoningExcluded, loopFlagged, pairExpanded, dropOk })}`,
  })

  // 6. 只读回查结构与配置提示检查
  const configExistsCheck = {
    id: 'summary_mode_hint',
    label: '摘要模式与生效旋钮匹配',
    ok: true,
    detail:
      effectiveMode === 'local'
        ? '当前为纯本地规则模式：maxSummaryChars 控制条数/字数；自定义 summaryPrompt 仅在 useLlm=true 时生效'
        : `当前已启用模型摘要（maxSummaryChars=${config.maxSummaryChars}），失败时自动回退本地规则`,
  }
  checks.push(configExistsCheck)

  const passed = checks.filter((c) => c.ok).length
  const total = checks.length
  const ok = passed === total
  const durationMs = Math.max(0, Date.now() - startedAt)

  return {
    ok,
    passed,
    total,
    durationMs,
    effectiveMode,
    configPath: maskDisplayPath(configPath, dshHome),
    summary: ok
      ? `${passed}/${total} 项自检通过（${effectiveMode === 'llm' ? '模型+本地兜底' : '纯本地规则'}，多帧 .zstd / 桥唤醒过滤 / 代码块安全折叠正常）`
      : `${passed}/${total} 项自检通过，存在 ${total - passed} 项异常，请查看明细`,
    checks,
    warnings,
  }
}
