import path from 'node:path'
import {
  COMPACT_PROFILES,
  bindSessionInConfig,
  discoverCompanionSessions,
  isPathInside,
  loadConfig,
  matchTargetSession,
  normalizeDirForCompare,
  normalizeDirPath,
  normalizeSid,
  resolveConfigPath,
  resolveDefaultColdArchiveRoot,
  resolveDshHome,
  resolveSummaryConfigPriority,
  saveConfig,
  unbindSessionInConfig,
} from './core/config.mjs'
import {
  listColdArchives,
  readColdArchive,
  resolveColdArchiveRoot,
} from './core/cold-archive.mjs'
import { createNativePanel } from './core/native-panel.mjs'
import {
  buildDropTombstoneEvent,
  extractAssistantReasoningText,
  inspectTailSurface,
  isColdArchiveTombstone,
  isDropTombstone,
  planColdArchive,
  planCompaction,
  planTailPrune,
  recallRawEvents,
} from './core/planner.mjs'
import {
  expandSeqRanges,
  getInFlightSet,
  hasActiveHostCompaction,
  isRunStillOnSurface,
  logWarn,
  readSessionFileEvents,
  resolveSessionCwd,
  resolveSessionEvents,
  resolveSessionId,
  runColdArchiveForSession,
  runCompactionForSession,
  runTailPruneForSession,
} from './core/runtime.mjs'
import { runSelfCheck } from './core/self-check.mjs'
import {
  MEMU_COORDINATION_SERVICE,
  attachMemuService,
  describeMemuLinkage,
  detachMemuService,
  getDefaultMemuLink,
  getMemuSyncState,
} from './core/memu-coordination.mjs'
import {
  decompressZstdBufferDetailed,
  decompressZstdBufferResilient,
  scanCompleteZstdFrames,
  streamZstdFileLinesSync,
} from './core/zstd.mjs'
import { registerWebApi } from './web-api.mjs'

export {
  buildDropTombstoneEvent,
  decompressZstdBufferDetailed,
  decompressZstdBufferResilient,
  expandSeqRanges,
  extractAssistantReasoningText,
  hasActiveHostCompaction,
  inspectTailSurface,
  isColdArchiveTombstone,
  isDropTombstone,
  isRunStillOnSurface,
  planColdArchive,
  planTailPrune,
  readSessionFileEvents,
  resolveSessionEvents,
  runColdArchiveForSession,
  runCompactionForSession,
  runSelfCheck,
  runTailPruneForSession,
  scanCompleteZstdFrames,
  streamZstdFileLinesSync,
}

export const name = 'dsh-workfish-compact'

const MANUAL_COMPACT_TTL_MS = 5 * 60 * 1000
const RESTRICTED_TOOL_CONFIG_KEYS = Object.freeze([
  'targetMode',
  'summaryPrompt',
  'summarizationProvider',
  'summarizationModel',
  'ignoreSourceKinds',
  'coldArchiveDir',
])

export const WORKFISH_COMPACT_CONFIG_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: [
        'status',
        'on',
        'off',
        'bind',
        'unbind',
        'bind_workdir',
        'unbind_workdir',
        'set',
        'compact_now',
        'recall',
        'archive_list',
        'archive_read',
        'self_check',
      ],
      description:
        '操作类型：status 查看状态，on/off 开关，bind/unbind 绑定或排除会话，bind_workdir/unbind_workdir 绑定或移除目录，set 修改参数（含干活/陪伴档位），compact_now 排队立即压缩当前会话，recall 按 seq 区间或关键词只读回查当前会话被折叠的历史原话，archive_list 列出本会话冷归档目录与短印象，archive_read 按 archiveId 或关键词翻读独立冷归档文件夹里的远期摘要全文，self_check 只读无 Token 消耗的插件体检。',
    },
    compactProfile: {
      type: 'string',
      enum: COMPACT_PROFILES,
      description: '压缩风格档位：hybrid（干活+陪伴双轨，默认）/ work（偏工程干活）/ companion（偏日常陪伴）。',
    },
    includeToolDigest: {
      type: 'boolean',
      description:
        '是否在模型抄本、本地摘要与折后工程锚点中保留工具调用/改动文件/报错精华（模型与本地规则均生效；设为 false 同时关闭本地工程锚点与折后补漏；默认 true）。',
    },
    appendMissingAnchors: {
      type: 'boolean',
      description: '是否在折后自动核对并补齐模型漏掉的改动文件/提交/报错锚点（默认 true）。',
    },
    sessionId: {
      type: 'string',
      description: '可选：目标会话 ID（留空时自动取当前对话会话）。',
    },
    workdir: {
      type: 'string',
      description: '可选：工作区目录路径（留空时自动取当前对话目录）。',
    },
    autoDetectPlugins: {
      type: 'boolean',
      description: '是否自动识别 dsh-fish / dsh-dafeiyu-life / bili-whale / dsh-perch 主会话（默认 true）。',
    },
    autoCompact: {
      type: 'boolean',
      description: '是否开启对话结束后的后台自动压缩（默认 true；关闭后仅响应手动操作与 compact_now）。',
    },
    thresholdChars: {
      type: 'integer',
      description: '触发折叠的活跃 surface 字符数阈值（默认 70000，最小 100）。',
    },
    keepRecentTurns: {
      type: 'integer',
      description: '保留最近多少轮原始对话不折叠（默认 8，最小 0）。',
    },
    maxSummaryChars: {
      type: 'integer',
      description:
        '单段摘要的最大字数上限（模型与本地规则模式均生效，也是 useLlm: false 时的核心信息量旋钮；默认 4000，最小 100）。',
    },
    replyMaxChars: {
      type: 'integer',
      description:
        '本地摘要与模型回退兜底时，单条助手回复保留的最大字数（默认 300，范围 40 到 2000）。',
    },
    replySentenceLimit: {
      type: 'integer',
      description:
        '本地摘要与模型回退兜底时，单条助手回复最多保留的完整句数（默认 2，范围 1 到 10）。',
    },
    assistantName: {
      type: 'string',
      description: '可选：角色在内部抄本中的自称名称。',
    },
    userName: {
      type: 'string',
      description: '可选：对用户（主人）的称呼，如「主人」「老大」。',
    },
    useLlm: {
      type: 'boolean',
      description:
        '摘要路径总控开关：是否启用原生模型生成摘要（默认 true；设为 false 时直接走本地规则，summaryPrompt、工具精华/锚点补漏与模型路由项不生效，本地摘要信息量改由 maxSummaryChars 控制）。',
    },
    maxRunsPerTurn: {
      type: 'integer',
      description: '每轮最多连续压缩的片段数（默认 2，范围 1 到 10）。',
    },
    minBatchChars: {
      type: 'integer',
      description: '自动批量积攒字数门禁（默认 24000，范围 0 到 500000；0 表示关闭）。防止每轮挤牙膏式替换破坏 Prompt Cache 并导致宿主反复重写工具表。',
    },
    minBatchTurns: {
      type: 'integer',
      description: '自动压缩最小轮次冷却间隔（默认 6，范围 0 到 100；0 表示关闭）。距上次自动压缩未满该轮数时不重复触发（单批暴涨超紧急水位除外）。',
    },
    rollupEnabled: {
      type: 'boolean',
      description: '是否启用旧摘要二级合拢（将较老的一批小摘要合拢为 1 条阶段记忆总览，默认 true）。',
    },
    rollupMinTombstones: {
      type: 'integer',
      description: '触发二级合拢所需的一级有效摘要最少条数（默认 12，范围 4 到 200）。',
    },
    rollupKeepRecentTombstones: {
      type: 'integer',
      description: '二级合拢时始终保留最近多少条一级摘要不动（默认 8，范围 0 到 100）。',
    },
    rollupBatchSize: {
      type: 'integer',
      description: '单次二级合拢最多合并多少条早期摘要（默认 8，范围 3 到 20）。',
    },
    rollupMaxSummaryChars: {
      type: 'integer',
      description: '单条阶段记忆总览的最大字数（默认 5000，范围 300 到 16000）。',
    },
    coldArchiveEnabled: {
      type: 'boolean',
      description: '是否开启自动冷归档减重（默认 false=仅手动；开启后当旧摘要底座超阈值时自动外存到独立冷归档文件夹并在对话里留短印象）。',
    },
    coldArchiveTriggerChars: {
      type: 'integer',
      description: '自动冷归档触发水位：保护线前温摘要总字数阈值（默认 150000，范围 10000 到 2000000）。',
    },
    coldArchiveKeepRecent: {
      type: 'integer',
      description: '冷归档时在上下文中保留最近多少条温摘要不移出（默认 16，范围 2 到 100）。',
    },
    coldArchiveBatchSize: {
      type: 'integer',
      description: '单次冷归档打包外存的连续温摘要条数（默认 20，范围 3 到 80）。',
    },
    coldArchiveMaxImpressionChars: {
      type: 'integer',
      description: '冷归档后留在对话里的短印象字数上限（默认 500，范围 120 到 2000）。',
    },
    memuCoordination: {
      type: 'string',
      enum: ['auto', 'off'],
      description: '与 dsh-memu-memory 的协同（默认 auto：有 memuCoordination 服务走官方协议，旧版只读兜底，未安装零开销；off 完全关闭）。',
    },
    memuRespectCursor: {
      type: 'boolean',
      description: '非紧急自动压缩只折叠 MemU 已整理入库的部分（默认 true；超紧急水位或手动压缩可穿透）。',
    },
    memuProtectNodes: {
      type: 'boolean',
      description: '原地保留 MemU 最新一条 <memory-guide> 与 Memory Anchor（默认 true）。',
    },
    memuEmergencyPercent: {
      type: 'integer',
      description: '超紧急水位（thresholdChars 的百分比，默认 150，范围 100 到 500）：超过后自动压缩可穿透 MemU 游标与整理让路。',
    },
    memuUnknownMaxYieldMin: {
      type: 'integer',
      description: 'MemU 状态无法确认时自动压缩最多让路的分钟数（默认 20，范围 1 到 240，仅作防死锁保护）。',
    },
    archiveId: {
      type: 'string',
      description: '仅 archive_read 使用：要翻读的冷归档 ID（如 arc-20261214-seq10-6579-ab12）。',
    },
    debug: {
      type: 'boolean',
      description: '是否开启调试日志（默认 false）。',
    },
    force: {
      type: 'boolean',
      description: '仅 compact_now 使用：是否忽略字符数阈值强制折叠当前可压片段。',
    },
    startSeq: {
      type: 'integer',
      description: '仅 recall 使用：要回查的起始 seq 编号（对应摘要头中的 seq A-B）。',
    },
    endSeq: {
      type: 'integer',
      description: '仅 recall 使用：要回查的结束 seq 编号。',
    },
    query: {
      type: 'string',
      description: '仅 recall 使用：未指定 seq 区间时，按关键词在历史原话中检索相关 seq。',
    },
    includeTools: {
      type: 'boolean',
      description: '仅 recall 使用：是否附带工具调用返回摘要（默认 false）。',
    },
    maxChars: {
      type: 'integer',
      description: '仅 recall 使用：本次回查返回的最大字数（默认 6000，上限 12000）。',
    },
  },
})

export const WORKFISH_COMPACT_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['ok'],
  properties: {
    ok: { type: 'boolean' },
    action: { type: 'string' },
    error: { type: 'string' },
    message: { type: 'string' },
    currentSessionId: { type: 'string' },
    currentWorkdir: { type: 'string' },
    matched: { type: 'boolean' },
    matchReason: { type: 'string' },
    autoDetectedCount: { type: 'integer' },
    memuLinkage: {
      type: 'object',
      additionalProperties: false,
      properties: {
        channel: { type: 'string' },
        protocolMismatch: { type: 'boolean' },
        known: { type: 'boolean' },
        bound: { type: 'boolean' },
        internal: { type: 'boolean' },
        checkedThroughSeq: { type: 'integer' },
        pendingThroughSeq: { type: 'integer' },
        consolidating: { type: 'boolean' },
        externalFold: { type: 'boolean' },
        degraded: { type: 'string' },
      },
    },
    queuedSessionId: { type: 'string' },
    force: { type: 'boolean' },
    recall: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: { type: 'string' },
        startSeq: { type: 'integer' },
        endSeq: { type: 'integer' },
        query: { type: 'string' },
        matchedCount: { type: 'integer' },
        truncated: { type: 'boolean' },
        lastIncludedSeq: { type: 'integer' },
        text: { type: 'string' },
      },
    },
    archive: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: { type: 'string' },
        archiveId: { type: 'string' },
        query: { type: 'string' },
        totalCount: { type: 'integer' },
        matchedCount: { type: 'integer' },
        totalRawChars: { type: 'integer' },
        truncated: { type: 'boolean' },
        text: { type: 'string' },
      },
    },
    preview: {
      type: 'object',
      additionalProperties: false,
      properties: {
        shouldCompact: { type: 'boolean' },
        reason: { type: 'string' },
        activeChars: { type: 'integer' },
        candidateRuns: { type: 'integer' },
      },
    },
    config: {
      type: 'object',
      additionalProperties: false,
      properties: {
        enabled: { type: 'boolean' },
        autoCompact: { type: 'boolean' },
        compactProfile: { type: 'string' },
        includeToolDigest: { type: 'boolean' },
        appendMissingAnchors: { type: 'boolean' },
        targetMode: { type: 'string' },
        autoDetectPlugins: { type: 'boolean' },
        sessionIds: { type: 'array', items: { type: 'string' } },
        excludeSessionIds: { type: 'array', items: { type: 'string' } },
        workdirs: { type: 'array', items: { type: 'string' } },
        thresholdChars: { type: 'integer' },
        keepRecentTurns: { type: 'integer' },
        maxSummaryChars: { type: 'integer' },
        replyMaxChars: { type: 'integer' },
        replySentenceLimit: { type: 'integer' },
        assistantName: { type: 'string' },
        userName: { type: 'string' },
        summaryPrompt: { type: 'string' },
        useLlm: { type: 'boolean' },
        summarizationProvider: { type: 'string' },
        summarizationModel: { type: 'string' },
        maxRunsPerTurn: { type: 'integer' },
        minBatchChars: { type: 'integer' },
        minBatchTurns: { type: 'integer' },
        llmTimeoutMs: { type: 'integer' },
        rollupEnabled: { type: 'boolean' },
        rollupMinTombstones: { type: 'integer' },
        rollupKeepRecentTombstones: { type: 'integer' },
        rollupBatchSize: { type: 'integer' },
        rollupMaxSummaryChars: { type: 'integer' },
        coldArchiveEnabled: { type: 'boolean' },
        coldArchiveTriggerChars: { type: 'integer' },
        coldArchiveKeepRecent: { type: 'integer' },
        coldArchiveBatchSize: { type: 'integer' },
        coldArchiveMaxImpressionChars: { type: 'integer' },
        coldArchiveDir: { type: 'string' },
        memuCoordination: { type: 'string' },
        memuRespectCursor: { type: 'boolean' },
        memuProtectNodes: { type: 'boolean' },
        memuEmergencyPercent: { type: 'integer' },
        memuUnknownMaxYieldMin: { type: 'integer' },
        ignoreSourceKinds: { type: 'array', items: { type: 'string' } },
        debug: { type: 'boolean' },
      },
    },
    warnings: { type: 'array', items: { type: 'string' } },
    summaryPriority: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mode: { type: 'string' },
        useLlm: { type: 'boolean' },
        compactProfile: { type: 'string' },
        maxSummaryChars: { type: 'integer' },
        rollupMaxSummaryChars: { type: 'integer' },
        isCustomSummaryPrompt: { type: 'boolean' },
        activeControls: { type: 'array', items: { type: 'string' } },
        inactiveControls: { type: 'array', items: { type: 'string' } },
        precedence: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              level: { type: 'string' },
              scope: { type: 'string' },
              rule: { type: 'string' },
            },
          },
        },
        warnings: { type: 'array', items: { type: 'string' } },
      },
    },
    selfCheck: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean' },
        passed: { type: 'integer' },
        total: { type: 'integer' },
        durationMs: { type: 'integer' },
        effectiveMode: { type: 'string' },
        configPath: { type: 'string' },
        summary: { type: 'string' },
        checks: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              ok: { type: 'boolean' },
              detail: { type: 'string' },
            },
          },
        },
        warnings: { type: 'array', items: { type: 'string' } },
      },
    },
  },
})

export function createConfigToolDefinition({
  ctx = null,
  configPath = undefined,
  dshHome = undefined,
  pendingManualCompactions = new Map(),
  getEvents = null,
  memuLink = null,
} = {}) {
  const getPaths = () => {
    const effectiveDshHome = resolveDshHome(ctx, dshHome)
    const effectiveConfigPath = resolveConfigPath(ctx, { configPath, dshHome: effectiveDshHome })
    return { dshHome: effectiveDshHome, configPath: effectiveConfigPath }
  }

  return {
    name: 'workfish_compact_config',
    host: 'independent',
    description:
      '管理工具鱼（干活+陪伴双轨）短期记忆压缩插件（dsh-workfish-compact）并支持回查原话：当上下文里的 [短期记忆摘要 seq A-B] 或 [阶段记忆总览 seq A-B] 太简略时，可调用 action="recall"（传 startSeq/endSeq 或 query）只读翻回本会话原始对话；也支持只读健康自检（self_check）、切换 hybrid/work/companion 档位、状态查询、绑定/排除当前会话与目录及排队立即压缩。',
    parameters: WORKFISH_COMPACT_CONFIG_SCHEMA,
    output: {
      schema: WORKFISH_COMPACT_OUTPUT_SCHEMA,
      render: (_args, out) => {
        if (out?.action === 'recall' && out?.ok && typeof out?.recall?.text === 'string') {
          return [{ type: 'text', text: out.recall.text }]
        }
        if (
          (out?.action === 'archive_list' || out?.action === 'archive_read') &&
          out?.ok &&
          typeof out?.archive?.text === 'string'
        ) {
          return [{ type: 'text', text: out.archive.text }]
        }
        return [{ type: 'text', text: JSON.stringify(out ?? {}, null, 2) }]
      },
    },
    async execute(args = {}, exec = {}) {
      const action = args?.action
      const { dshHome: effDshHome, configPath: effConfigPath } = getPaths()
      const callerSession = exec?.agent?.session ?? null
      const callerSid = resolveSessionId(callerSession)
      const callerCwd = resolveSessionCwd(callerSession)

      if (action === 'status') {
        const config = loadConfig(effConfigPath)
        const discovery = discoverCompanionSessions({ ctx, dshHome: effDshHome })
        const match = callerSid
          ? matchTargetSession(
              { sessionId: callerSid, cwd: callerCwd },
              config,
              { ctx, dshHome: effDshHome, discovery }
            )
          : null
        return {
          ok: true,
          action: 'status',
          config,
          summaryPriority: resolveSummaryConfigPriority(config),
          currentSessionId: callerSid ? normalizeSid(callerSid) : '',
          currentWorkdir: callerCwd,
          matched: Boolean(match?.matched),
          matchReason: match?.reason ?? '',
          autoDetectedCount: discovery.bySessionId.size,
          memuLinkage: (() => {
            const link = memuLink ?? getDefaultMemuLink()
            try {
              const sync = callerSid
                ? getMemuSyncState(link, callerSid, { config, dshHome: effDshHome })
                : null
              return describeMemuLinkage(link, sync)
            } catch {
              return describeMemuLinkage(link, null)
            }
          })(),
        }
      }

      if (action === 'self_check') {
        const config = loadConfig(effConfigPath)
        const summaryPriority = resolveSummaryConfigPriority(config)
        const selfCheck = runSelfCheck(ctx, { configPath: effConfigPath, dshHome: effDshHome })
        return {
          ok: selfCheck.ok,
          action: 'self_check',
          config,
          summaryPriority,
          ...(selfCheck.warnings.length > 0 ? { warnings: selfCheck.warnings } : {}),
          selfCheck,
        }
      }

      if (action === 'on') {
        try {
          const config = saveConfig({ enabled: true }, effConfigPath)
          return { ok: true, action: 'on', config }
        } catch (err) {
          return { ok: false, action: 'on', error: err?.message ?? String(err) }
        }
      }

      if (action === 'off') {
        try {
          const config = saveConfig({ enabled: false }, effConfigPath)
          return { ok: true, action: 'off', config }
        } catch (err) {
          return { ok: false, action: 'off', error: err?.message ?? String(err) }
        }
      }

      if (action === 'bind') {
        const normCallerSid = normalizeSid(callerSid)
        if (!normCallerSid) {
          return {
            ok: false,
            action: 'bind',
            error: '当前上下文无法识别对话会话 ID；跨会话管理请前往网页设置页操作。',
          }
        }
        if (args.sessionId && normalizeSid(args.sessionId) !== normCallerSid) {
          return {
            ok: false,
            action: 'bind',
            error: '工具调用仅允许操作当前对话会话；跨会话管理请前往网页设置页操作。',
          }
        }
        try {
          const config = bindSessionInConfig(normCallerSid, effConfigPath)
          return {
            ok: true,
            action: 'bind',
            currentSessionId: normCallerSid,
            matched: true,
            config,
          }
        } catch (err) {
          return { ok: false, action: 'bind', error: err?.message ?? String(err) }
        }
      }

      if (action === 'unbind') {
        const normCallerSid = normalizeSid(callerSid)
        if (!normCallerSid) {
          return {
            ok: false,
            action: 'unbind',
            error: '当前上下文无法识别对话会话 ID；跨会话管理请前往网页设置页操作。',
          }
        }
        if (args.sessionId && normalizeSid(args.sessionId) !== normCallerSid) {
          return {
            ok: false,
            action: 'unbind',
            error: '工具调用仅允许操作当前对话会话；跨会话管理请前往网页设置页操作。',
          }
        }
        try {
          const config = unbindSessionInConfig(normCallerSid, effConfigPath, { addToExclude: true })
          return {
            ok: true,
            action: 'unbind',
            currentSessionId: normCallerSid,
            matched: false,
            config,
          }
        } catch (err) {
          return { ok: false, action: 'unbind', error: err?.message ?? String(err) }
        }
      }

      if (action === 'bind_workdir') {
        const normCallerDir = normalizeDirPath(callerCwd)
        if (!normCallerDir) {
          return {
            ok: false,
            action: 'bind_workdir',
            error: '当前会话未提供工作区路径；其他目录请前往网页设置页管理。',
          }
        }
        if (
          args.workdir &&
          normalizeDirForCompare(normalizeDirPath(args.workdir)) !==
            normalizeDirForCompare(normCallerDir)
        ) {
          return {
            ok: false,
            action: 'bind_workdir',
            error: '工具调用仅允许操作当前会话所属的工作区目录；其他目录请前往网页设置页管理。',
          }
        }
        try {
          const targetCmp = normalizeDirForCompare(normCallerDir)
          const config = saveConfig((cur) => {
            const workdirs = cur.workdirs.some((d) => normalizeDirForCompare(d) === targetCmp)
              ? cur.workdirs
              : [...cur.workdirs, normCallerDir]
            return { workdirs }
          }, effConfigPath)
          return { ok: true, action: 'bind_workdir', currentWorkdir: normCallerDir, config }
        } catch (err) {
          return { ok: false, action: 'bind_workdir', error: err?.message ?? String(err) }
        }
      }

      if (action === 'unbind_workdir') {
        const normCallerDir = normalizeDirPath(callerCwd)
        if (!normCallerDir) {
          return {
            ok: false,
            action: 'unbind_workdir',
            error: '当前会话未提供工作区路径；其他目录请前往网页设置页管理。',
          }
        }
        if (
          args.workdir &&
          normalizeDirForCompare(normalizeDirPath(args.workdir)) !==
            normalizeDirForCompare(normCallerDir)
        ) {
          return {
            ok: false,
            action: 'unbind_workdir',
            error: '工具调用仅允许操作当前会话所属的工作区目录；其他目录请前往网页设置页管理。',
          }
        }
        try {
          const targetCmp = normalizeDirForCompare(normCallerDir)
          const config = saveConfig((cur) => {
            const workdirs = cur.workdirs.filter((d) => normalizeDirForCompare(d) !== targetCmp)
            return { workdirs }
          }, effConfigPath)
          return { ok: true, action: 'unbind_workdir', currentWorkdir: normCallerDir, config }
        } catch (err) {
          return { ok: false, action: 'unbind_workdir', error: err?.message ?? String(err) }
        }
      }

      if (action === 'set') {
        const blockedKeys = RESTRICTED_TOOL_CONFIG_KEYS.filter((k) => args?.[k] !== undefined)
        if (blockedKeys.length > 0) {
          return {
            ok: false,
            action: 'set',
            error: `安全限制：模型工具禁止修改高敏感路由或提示词配置（${blockedKeys.join(' / ')}），请在 DSH 网页设置面板中修改。`,
          }
        }
        const patch = {}
        if (args.compactProfile !== undefined) patch.compactProfile = args.compactProfile
        if (args.includeToolDigest !== undefined) patch.includeToolDigest = args.includeToolDigest
        if (args.appendMissingAnchors !== undefined) {
          patch.appendMissingAnchors = args.appendMissingAnchors
        }
        if (args.autoDetectPlugins !== undefined) patch.autoDetectPlugins = args.autoDetectPlugins
        if (args.autoCompact !== undefined) patch.autoCompact = args.autoCompact
        if (args.thresholdChars !== undefined) patch.thresholdChars = args.thresholdChars
        if (args.keepRecentTurns !== undefined) patch.keepRecentTurns = args.keepRecentTurns
        if (args.maxSummaryChars !== undefined) patch.maxSummaryChars = args.maxSummaryChars
        if (args.replyMaxChars !== undefined) patch.replyMaxChars = args.replyMaxChars
        if (args.replySentenceLimit !== undefined) {
          patch.replySentenceLimit = args.replySentenceLimit
        }
        if (args.assistantName !== undefined) patch.assistantName = args.assistantName
        if (args.userName !== undefined) patch.userName = args.userName
        if (args.useLlm !== undefined) patch.useLlm = args.useLlm
        if (args.maxRunsPerTurn !== undefined) patch.maxRunsPerTurn = args.maxRunsPerTurn
        if (args.minBatchChars !== undefined) patch.minBatchChars = args.minBatchChars
        if (args.minBatchTurns !== undefined) patch.minBatchTurns = args.minBatchTurns
        if (args.rollupEnabled !== undefined) patch.rollupEnabled = args.rollupEnabled
        if (args.rollupMinTombstones !== undefined) {
          patch.rollupMinTombstones = args.rollupMinTombstones
        }
        if (args.rollupKeepRecentTombstones !== undefined) {
          patch.rollupKeepRecentTombstones = args.rollupKeepRecentTombstones
        }
        if (args.rollupBatchSize !== undefined) patch.rollupBatchSize = args.rollupBatchSize
        if (args.rollupMaxSummaryChars !== undefined) {
          patch.rollupMaxSummaryChars = args.rollupMaxSummaryChars
        }
        if (args.coldArchiveEnabled !== undefined) patch.coldArchiveEnabled = args.coldArchiveEnabled
        if (args.coldArchiveTriggerChars !== undefined) {
          patch.coldArchiveTriggerChars = args.coldArchiveTriggerChars
        }
        if (args.coldArchiveKeepRecent !== undefined) {
          patch.coldArchiveKeepRecent = args.coldArchiveKeepRecent
        }
        if (args.coldArchiveBatchSize !== undefined) {
          patch.coldArchiveBatchSize = args.coldArchiveBatchSize
        }
        if (args.coldArchiveMaxImpressionChars !== undefined) {
          patch.coldArchiveMaxImpressionChars = args.coldArchiveMaxImpressionChars
        }
        if (args.memuCoordination !== undefined) patch.memuCoordination = args.memuCoordination
        if (args.memuRespectCursor !== undefined) patch.memuRespectCursor = args.memuRespectCursor
        if (args.memuProtectNodes !== undefined) patch.memuProtectNodes = args.memuProtectNodes
        if (args.memuEmergencyPercent !== undefined) patch.memuEmergencyPercent = args.memuEmergencyPercent
        if (args.memuUnknownMaxYieldMin !== undefined) {
          patch.memuUnknownMaxYieldMin = args.memuUnknownMaxYieldMin
        }
        if (args.debug !== undefined) patch.debug = args.debug

        try {
          const config = saveConfig(patch, effConfigPath)
          const summaryPriority = resolveSummaryConfigPriority(config)
          const warnings = [...summaryPriority.warnings]
          return {
            ok: true,
            action: 'set',
            config,
            summaryPriority,
            ...(warnings.length > 0 ? { warnings } : {}),
          }
        } catch (err) {
          return { ok: false, action: 'set', error: err?.message ?? String(err) }
        }
      }

      if (action === 'archive_list') {
        const normCallerSid = normalizeSid(callerSid)
        if (!normCallerSid) {
          return {
            ok: false,
            action: 'archive_list',
            error: '无法识别当前调用会话，拒绝列出冷归档目录。',
          }
        }
        const config = loadConfig(effConfigPath)
        const defaultRoot = resolveDefaultColdArchiveRoot(ctx, {
          configPath: effConfigPath,
          dshHome: effDshHome,
        })
        const rootDir = resolveColdArchiveRoot(defaultRoot, config)
        const listed = listColdArchives(rootDir, callerSid, { query: args.query })
        const lines =
          listed.entries.length === 0
            ? [
                args.query
                  ? `未找到包含「${args.query}」的冷归档（当前会话共有 ${listed.totalCount} 份冷归档）。`
                  : '当前会话尚无外存的冷归档记录。',
              ]
            : [
                `当前会话共有 ${listed.totalCount} 份冷归档（累计外存 ${listed.totalRawChars} 字）：`,
                ...listed.entries.map(
                  (e) =>
                    `- ${e.archiveId}（seq ${e.displayStartSeq ?? '?'}-${e.displayEndSeq ?? '?'} · ${e.itemCount} 条/${e.rawChars}字 · ${e.createdAtDisplay || e.createdAt || ''}）\n  印象：${String(e.impression || '').replace(/\n+/g, ' / ').slice(0, 180)}`
                ),
              ]
        return {
          ok: true,
          action: 'archive_list',
          archive: {
            mode: 'list',
            ...(typeof args.query === 'string' && args.query.trim() ? { query: args.query.trim() } : {}),
            totalCount: listed.totalCount,
            matchedCount: listed.matchedCount ?? listed.entries.length,
            totalRawChars: listed.totalRawChars,
            truncated: false,
            text: lines.join('\n'),
          },
        }
      }

      if (action === 'archive_read') {
        const normCallerSid = normalizeSid(callerSid)
        if (!normCallerSid) {
          return {
            ok: false,
            action: 'archive_read',
            error: '无法识别当前调用会话，拒绝读取冷归档文件。',
          }
        }
        const config = loadConfig(effConfigPath)
        const defaultRoot = resolveDefaultColdArchiveRoot(ctx, {
          configPath: effConfigPath,
          dshHome: effDshHome,
        })
        const rootDir = resolveColdArchiveRoot(defaultRoot, config)
        const res = readColdArchive(rootDir, callerSid, {
          archiveId: args.archiveId,
          query: args.query,
          maxChars: args.maxChars,
        })
        if (!res.ok) {
          return { ok: false, action: 'archive_read', error: res.error }
        }
        return {
          ok: true,
          action: 'archive_read',
          archive: {
            mode: res.mode,
            ...(res.archiveId ? { archiveId: res.archiveId } : {}),
            ...(res.query ? { query: res.query } : {}),
            ...(Number.isFinite(res.matchedCount) ? { matchedCount: res.matchedCount } : {}),
            truncated: Boolean(res.truncated),
            text: res.text,
          },
        }
      }

      if (action === 'recall') {
        const normCallerSid = normalizeSid(callerSid)
        if (!normCallerSid) {
          return {
            ok: false,
            action: 'recall',
            error: '无法识别当前对话会话 ID，拒绝回查历史原话。',
          }
        }
        if (args.sessionId && normalizeSid(args.sessionId) !== normCallerSid) {
          return {
            ok: false,
            action: 'recall',
            error: '安全限制：recall 仅允许回查当前对话会话的历史原话，禁止跨会话读取。',
          }
        }
        const config = loadConfig(effConfigPath)
        const events = await resolveSessionEvents(
          ctx,
          callerSession,
          callerSid,
          getEvents,
          effDshHome
        )
        if (!Array.isArray(events) || events.length === 0) {
          return {
            ok: false,
            action: 'recall',
            error: '未读取到当前会话的底层历史事件。',
          }
        }
        const recalled = recallRawEvents(events, {
          startSeq: args.startSeq,
          endSeq: args.endSeq,
          query: args.query,
          includeTools: Boolean(args.includeTools),
          maxChars: args.maxChars,
          config,
        })
        if (!recalled.ok) {
          return { ok: false, action: 'recall', error: recalled.error }
        }
        return {
          ok: true,
          action: 'recall',
          currentSessionId: normCallerSid,
          recall: {
            mode: recalled.mode,
            ...(Number.isFinite(recalled.startSeq) ? { startSeq: recalled.startSeq } : {}),
            ...(Number.isFinite(recalled.endSeq) ? { endSeq: recalled.endSeq } : {}),
            ...(typeof recalled.query === 'string' ? { query: recalled.query } : {}),
            matchedCount: recalled.matchedCount,
            truncated: recalled.truncated,
            ...(Number.isFinite(recalled.lastIncludedSeq)
              ? { lastIncludedSeq: recalled.lastIncludedSeq }
              : {}),
            text: recalled.text,
          },
        }
      }

      if (action === 'compact_now') {
        const normCallerSid = normalizeSid(callerSid)
        if (!normCallerSid) {
          return {
            ok: false,
            action: 'compact_now',
            error: '无法识别当前对话会话 ID，拒绝执行手动压缩。',
          }
        }
        if (args.sessionId && normalizeSid(args.sessionId) !== normCallerSid) {
          return {
            ok: false,
            action: 'compact_now',
            error: '安全限制：compact_now 仅允许压缩当前对话会话，禁止跨会话触发；其他会话请前往网页设置页操作。',
          }
        }

        const config = loadConfig(effConfigPath)
        if (!config.enabled) {
          return {
            ok: false,
            action: 'compact_now',
            error:
              '全局记忆压缩总开关已停用（enabled=false）。若只需关闭后台自动压缩并保留手动压缩，请开启总开关并将 autoCompact 设为 false。',
          }
        }
        if (config.excludeSessionIds.includes(normCallerSid)) {
          return {
            ok: false,
            action: 'compact_now',
            error: '当前会话已被排除（excludeSessionIds），请先绑定或取消排除后再执行手动压缩。',
          }
        }
        if (
          !config.sessionIds.includes(normCallerSid) &&
          callerCwd &&
          isPathInside(callerCwd, path.join(effDshHome, 'fishbowl-town'))
        ) {
          return {
            ok: false,
            action: 'compact_now',
            error: '当前会话为鱼缸小镇临时会话，默认跳过压缩。',
          }
        }

        const force = Boolean(args.force)
        pendingManualCompactions.set(normCallerSid, { force, queuedAt: Date.now() })

        let preview = null
        if (callerSession) {
          try {
            const events = await resolveSessionEvents(
              ctx,
              callerSession,
              callerSid,
              getEvents,
              effDshHome
            )
            if (Array.isArray(events) && events.length > 0) {
              const plan = planCompaction(events, config, {
                ignoreThreshold: force,
                ignoreDisabled: false,
              })
              preview = {
                shouldCompact: Boolean(plan.shouldCompact),
                reason: String(plan.reason || ''),
                activeChars: Number(plan.activeChars || 0),
                candidateRuns: Array.isArray(plan.runs) ? plan.runs.length : 0,
              }
            }
          } catch {
            // 预览失败不影响排队标记
          }
        }

        return {
          ok: true,
          action: 'compact_now',
          queuedSessionId: normCallerSid,
          force,
          ...(preview ? { preview } : {}),
          message: '已登记本轮结束后执行记忆压缩。',
        }
      }

      return {
        ok: false,
        error: `不支持的 action: ${String(action || '空')}（可选：${WORKFISH_COMPACT_CONFIG_SCHEMA.properties.action.enum.join(' / ')}）。`,
      }
    },
  }
}

export function apply(ctx, options = {}) {
  const pendingManualCompactions = new Map()
  const llmRef = { current: null }
  const inFlightSessions = getInFlightSet(options)

  if (typeof ctx?.inject === 'function') {
    const toolDef = createConfigToolDefinition({
      ctx,
      configPath: options.configPath,
      dshHome: options.dshHome,
      pendingManualCompactions,
      getEvents: options.getEvents,
      memuLink: options.memuLink ?? null,
    })

    ctx.inject(['tools'], (injectedCtx) => {
      if (typeof injectedCtx?.tools?.register === 'function') {
        const dispose = injectedCtx.tools.register(toolDef)
        if (typeof dispose === 'function') {
          if (typeof injectedCtx.effect === 'function') {
            injectedCtx.effect(() => dispose)
          } else if (typeof injectedCtx.on === 'function') {
            injectedCtx.on('dispose', () => dispose())
          }
        }
      } else if (typeof injectedCtx?.tools?.add === 'function') {
        injectedCtx.tools.add(toolDef)
      } else {
        logWarn(injectedCtx, '未检测到 tools.register 接口，跳过注册 workfish_compact_config 工具。')
      }
    })

    // dsh-memu-memory 协同服务（可选）：装了带 memuCoordination 的 MemU 时自动走官方协议
    ctx.inject([MEMU_COORDINATION_SERVICE], (injectedCtx) => {
      const link = options.memuLink ?? getDefaultMemuLink()
      let service = null
      try {
        service =
          injectedCtx?.[MEMU_COORDINATION_SERVICE] ??
          (typeof injectedCtx?.get === 'function' ? injectedCtx.get(MEMU_COORDINATION_SERVICE) : null)
      } catch {
        service = null
      }
      if (!attachMemuService(link, service)) {
        logWarn(injectedCtx, 'dsh-memu-memory 协同服务协议版本不匹配，继续使用只读兜底。')
        return
      }
      const clear = () => detachMemuService(link, service)
      if (typeof injectedCtx?.effect === 'function') {
        injectedCtx.effect(() => clear)
      } else if (typeof injectedCtx?.on === 'function') {
        injectedCtx.on('dispose', clear)
      }
    })

    ctx.inject(['llm'], (injectedCtx) => {
      llmRef.current = injectedCtx?.llm ?? null
      const clearLlm = () => {
        llmRef.current = null
      }
      if (typeof injectedCtx?.effect === 'function') {
        injectedCtx.effect(() => clearLlm)
      } else if (typeof injectedCtx?.on === 'function') {
        injectedCtx.on('dispose', clearLlm)
      }
    })

    ctx.inject(['dshGo'], (injectedCtx) => {
      try {
        const panel = createNativePanel(injectedCtx, options)
        injectedCtx.dshGo.panel('workfish-compact', {
          view: (scope, caps) => panel.view(scope, caps),
          data: (scope, emit, caps) => panel.data(scope, emit, caps),
          actions: panel.actions,
        })
      } catch {
        // 原生面板不可用时不阻塞宿主
      }
    })

    ctx.inject(['webServer', 'connection'], (injectedCtx) => {
      try {
        registerWebApi(injectedCtx, { ...options, llmRef, inFlightSessions })
      } catch {
        // 网页路由注册失败不影响主功能
      }
    })
  }

  if (typeof ctx?.on === 'function') {
    const offEvent = ctx.on('session/event', (session, event) => {
      if (event?.type !== 'turn/end') return

      const sessionId = resolveSessionId(session, event)
      const normSid = normalizeSid(sessionId)
      const endReason = event?.data?.reason?.kind
      if (endReason === 'error' || endReason === 'aborted') {
        if (normSid) pendingManualCompactions.delete(normSid)
        return
      }
      if (!normSid || inFlightSessions.has(normSid)) return

      const rawManual = pendingManualCompactions.get(normSid) ?? null
      if (rawManual) {
        pendingManualCompactions.delete(normSid)
      }
      const manual =
        rawManual && Date.now() - (rawManual.queuedAt || 0) <= MANUAL_COMPACT_TTL_MS
          ? rawManual
          : null

      if (!manual) {
        const effConfigPath = resolveConfigPath(ctx, options)
        const cfg = loadConfig(effConfigPath)
        if (!cfg.enabled || (cfg.autoCompact === false && !cfg.coldArchiveEnabled)) return
      }

      inFlightSessions.add(normSid)

      Promise.resolve()
        .then(async () => {
          const effConfigPath = resolveConfigPath(ctx, options)
          const cfg = loadConfig(effConfigPath)
          let compactExecuted = false
          if (manual || cfg.autoCompact !== false) {
            const compactRes = await runCompactionForSession(ctx, session, {
              ...options,
              inFlightSessions,
              lockHeldByCaller: true,
              llm: options.llm ?? llmRef.current,
              ...(manual
                ? { manualTrigger: true, ignoreThreshold: Boolean(manual.force) }
                : { autoTrigger: true }),
            })
            compactExecuted = Boolean(compactRes?.executed)
          }
          if (!manual && cfg.coldArchiveEnabled === true) {
            await runColdArchiveForSession(ctx, session, {
              ...options,
              inFlightSessions,
              autoTrigger: true,
              sameTurnAfterCompact: compactExecuted,
              lockHeldByCaller: true,
              llm: options.llm ?? llmRef.current,
            })
          }
        })
        .catch((err) => {
          logWarn(ctx, `异步折叠执行异常（已捕获降级）：${err?.message ?? String(err)}`)
        })
        .finally(() => {
          inFlightSessions.delete(normSid)
        })
    })
    if (typeof offEvent === 'function') {
      if (typeof ctx?.effect === 'function') {
        ctx.effect(() => offEvent)
      } else if (typeof ctx?.on === 'function') {
        ctx.on('dispose', () => offEvent())
      }
    }
  }
}

export default { name, apply }
