import path from 'node:path'
import {
  COMPACT_PROFILES,
  bindSessionInConfig,
  discoverCompanionSessions,
  isMemuInternalSession,
  isPathInside,
  loadConfig,
  matchTargetSession,
  normalizeDirForCompare,
  normalizeDirPath,
  normalizeSid,
  resolveConfigPath,
  resolveCurationDir,
  resolveDefaultColdArchiveRoot,
  resolveDshHome,
  resolveSummaryConfigPriority,
  saveConfig,
  unbindSessionInConfig,
} from '../storage/config.mjs'
import {
  addFoldHint,
  buildCurationCatalog,
  consumeArmedIdentityHeadSync,
  loadCurationState,
  pinRange,
  queueRewriteSummary,
  requestSyncIdentityHead,
  shouldRunScheduledCuration,
  unpinRange,
} from '../host/curation.mjs'
import {
  listColdArchives,
  readColdArchive,
  resolveColdArchiveRoot,
} from '../storage/cold-archive.mjs'
import {
  onAgentRequestFailure,
  rememberBoundedEntry,
  safeGetService,
} from '../contracts/host-compat.mjs'
import { createNativePanel } from '../host/native-panel.mjs'
import { PRESET } from '../contracts/preset.mjs'
import {
  RESTRICTED_TOOL_CONFIG_KEYS,
  buildToolConfigOutputProperties,
} from '../contracts/settings-schema.mjs'
import {
  buildDropTombstoneEvent,
  evaluateContextWatermark,
  extractAssistantReasoningText,
  inspectTailSurface,
  isColdArchiveTombstone,
  isDropTombstone,
  planColdArchive,
  planCompaction,
  planTailPrune,
  recallRawEvents,
} from '../core/planner.mjs'
import {
  commitPendingCurationsOnTurnEnd,
  expandSeqRanges,
  getInFlightSet,
  hasActiveHostCompaction,
  isRunStillOnSurface,
  logWarn,
  readSessionFileEvents,
  readSessionSeqRangeEvents,
  resolveSessionCwd,
  resolveSessionEvents,
  resolveSessionId,
  runColdArchiveForSession,
  runCompactionForSession,
  runCurationCycleForSession,
  runInTurnObservationMaskingForSession,
  runObservationMaskAndCleanForSession,
  runTailPruneForSession,
} from './runtime.mjs'
import { supportsFastSessionSurface } from '../core/session-surface-adapter.mjs'
import { runSelfCheck } from '../host/self-check.mjs'
import {
  MEMU_COORDINATION_SERVICE,
  attachMemuService,
  describeMemuLinkage,
  detachMemuService,
  getDefaultMemuLink,
  getMemuSyncState,
} from '../host/memu-coordination.mjs'
import {
  decompressZstdBufferDetailed,
  decompressZstdBufferResilient,
  scanCompleteZstdFrames,
  streamZstdFileLinesSync,
} from '../storage/zstd.mjs'
import { registerWebApi } from './web-api.mjs'

export {
  buildDropTombstoneEvent,
  commitPendingCurationsOnTurnEnd,
  decompressZstdBufferDetailed,
  decompressZstdBufferResilient,
  evaluateContextWatermark,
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
  runCurationCycleForSession,
  runInTurnObservationMaskingForSession,
  runObservationMaskAndCleanForSession,
  runSelfCheck,
  runTailPruneForSession,
  scanCompleteZstdFrames,
  streamZstdFileLinesSync,
}

export const name = PRESET.packageName

const MANUAL_COMPACT_TTL_MS = 5 * 60 * 1000

export const COMPACT_CONFIG_SCHEMA = Object.freeze({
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
        'mask_now',
        'recall',
        'archive_list',
        'archive_read',
        'curate_list',
        'pin',
        'unpin',
        'rewrite_summary',
        'mark_foldable',
        'sync_identity_head',
        'self_check',
      ],
      description:
        '操作类型：status 查看状态，on/off 开关，bind/unbind 绑定或排除会话，bind_workdir/unbind_workdir 绑定或移除目录，set 修改参数，compact_now 排队立即压缩当前会话，mask_now 立即执行 0-Token 观察遮蔽与历史 phone-skills 剥离，recall 按 seq 区间或关键词只读回查当前会话被折叠的历史原话，archive_list/archive_read 查阅冷归档，curate_list 查看当前钉住的原话、旧摘要目录与开头身份快照漂移状态，pin/unpin 钉住或松开想保留原文的对话区间，rewrite_summary 用自然平实口吻重写某条旧摘要墓碑（禁止改动真人原话），mark_foldable 标记已翻篇片段并附 summaryHint 指导压缩，sync_identity_head 申请在下一轮由宿主将最新身份同步覆写至开头 node 0，self_check 只读无 Token 消耗的插件体检。',
    },
    ...(PRESET.supportProfiles
      ? {
          compactProfile: {
            type: 'string',
            enum: COMPACT_PROFILES,
            description:
              '压缩风格档位：hybrid（干活+陪伴双轨，默认）/ work（偏工程干活）/ companion（偏日常陪伴）。',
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
        }
      : {}),
    observationMaskingEnabled: {
      type: 'boolean',
      description: '是否启用 0-Token 观察遮蔽（保护线前与步间双作用域遮蔽旧长工具输出，支持 mask_now 立即触发）。',
    },
    observationMaskMinChars: {
      type: 'integer',
      description: '触发 0-Token 观察遮蔽的单条工具输出最小字符数（默认 1200）。',
    },
    phoneSkillsStripEnabled: {
      type: 'boolean',
      description: '是否剥离历史 runtime-context 快照中的冗余 dsh-go:phone-skills（绝不碰最新一条）。',
    },
    anchoredSummaryEnabled: {
      type: 'boolean',
      description: '是否启用五段式增量锚定摘要（work 档默认开启，hybrid / companion 档默认关闭，可按需手动切换）。',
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
      description: `触发折叠的活跃 surface 字符数阈值（默认 ${PRESET.defaultThresholdChars}，最小 100；当开启百分比水位且具备真实窗口采样时作为兜底）。`,
    },
    thresholdContextPercent: {
      type: 'integer',
      description: '上下文窗口占比基准线（默认 18，即 18%；设为 0 关闭并改用纯字符数阈值）。达到该占比后开始计轮，再聊 contextPercentGraceTurns 轮触发压缩并压回该占比。',
    },
    contextPercentGraceTurns: {
      type: 'integer',
      description: '达到 thresholdContextPercent 后继续聊多少轮才触发压缩（默认 15，范围 0 到 100，常用 15 到 20）。',
    },
    curatePolicy: {
      type: 'string',
      enum: ['off', 'pin_only', 'auto', 'draft'],
      description: '角色记忆自理权限：off 关闭，pin_only 仅允许钉住，auto 允许全套自理并在网页保留一键撤销，draft 仅存提案待主人确认。',
    },
    curateMode: {
      type: 'string',
      enum: ['auto', 'wake', 'background'],
      description: '定时反思整理执行模式：auto 自动探测（能用方案 B 主会话静默唤醒就用 B，否则自动切方案 A 后台静默），wake 强制 B，background 强制 A。',
    },
    curateScheduleEnabled: {
      type: 'boolean',
      description: '是否开启定时自我反思整理兜底（默认 false）。',
    },
    curateWindowStart: {
      type: 'string',
      description: '定时反思整理开始时间（HH:MM，默认 03:00）。',
    },
    curateWindowEnd: {
      type: 'string',
      description: '定时反思整理结束时间（HH:MM，默认 05:00）。',
    },
    curateIdleMinutes: {
      type: 'integer',
      description: '触发定时反思整理前需连续空闲的分钟数（默认 30，范围 5 到 720）。',
    },
    curateCooldownHours: {
      type: 'integer',
      description: '两次定时反思整理的最小冷却小时数（默认 24，范围 1 到 168）。',
    },
    curateMaxPins: {
      type: 'integer',
      description: '最多同时钉住的原话片段数（默认 6，范围 0 到 20）。',
    },
    curateMaxPinPercent: {
      type: 'integer',
      description: '钉住原话允许占用的最大字符比例百分比（默认 20，范围 0 到 50）。',
    },
    curateMaxRewritesPerPass: {
      type: 'integer',
      description: '单轮最多重写旧摘要墓碑的条数上限（默认 3，范围 1 到 10）。',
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
      description: PRESET.useLlmDescription,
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
      description: '超紧急水位（thresholdChars 的百分比，默认 150，范围 100 到 500）：超过后自动压缩可穿透 MemU 游标限制（仍严格遵守整理中/外部折叠互斥红线）。',
    },
    memuEmergencyContextPercent: {
      type: 'integer',
      description: '可选：覆盖按模型窗口动态计算的 MemU 紧急穿透上下文占比（0 表示自动公式，20-95 表示手动百分比上限）。',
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
    pinId: {
      type: 'string',
      description: '仅 unpin 使用：要释放的钉住书签 ID（pin_...）。',
    },
    label: {
      type: 'string',
      description: '仅 pin 使用：给钉住原话起的简短标签（最多 60 字）。',
    },
    reason: {
      type: 'string',
      description: '用于 pin / unpin / rewrite_summary / mark_foldable / sync_identity_head 的简短理由说明。',
    },
    ttlTurns: {
      type: 'integer',
      description: '仅 pin 使用：书签有效轮数（默认 40 轮，0 表示不过期）。',
    },
    targetSeq: {
      type: 'integer',
      description: '仅 rewrite_summary 使用：要重写的已有旧摘要墓碑的 seq 序号（严禁填真人原话 seq）。',
    },
    newText: {
      type: 'string',
      description: '仅 rewrite_summary 使用：重写后的自然平实客观备忘正文。',
    },
    summaryHint: {
      type: 'string',
      description: '仅 mark_foldable 使用：指导下次压缩该翻篇片段时应重点保留/略去什么的提示（最多 200 字）。',
    },
  },
})

export const COMPACT_OUTPUT_SCHEMA = Object.freeze({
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
        memoryActive: { type: 'boolean' },
        consolidationEligible: { type: 'boolean' },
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
    curation: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string' },
        pinId: { type: 'string' },
        rewriteId: { type: 'string' },
        hintId: { type: 'string' },
        removedCount: { type: 'integer' },
        pinCount: { type: 'integer' },
        summaryCount: { type: 'integer' },
        hasIdentityDrift: { type: 'boolean' },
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
    mask: {
      type: 'object',
      additionalProperties: false,
      properties: {
        executed: { type: 'boolean' },
        reason: { type: 'string' },
        maskedCount: { type: 'integer' },
        phoneStrippedCount: { type: 'integer' },
        savedChars: { type: 'integer' },
      },
    },
    config: {
      type: 'object',
      additionalProperties: false,
      properties: buildToolConfigOutputProperties({ supportProfiles: PRESET.supportProfiles }),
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
  memuDataDir = undefined,
} = {}) {
  const getPaths = () => {
    const effectiveDshHome = resolveDshHome(ctx, dshHome)
    const effectiveConfigPath = resolveConfigPath(ctx, { configPath, dshHome: effectiveDshHome })
    return { dshHome: effectiveDshHome, configPath: effectiveConfigPath }
  }

  return {
    name: PRESET.toolName,
    host: 'independent',
    description: PRESET.toolDescription,
    parameters: COMPACT_CONFIG_SCHEMA,
    output: {
      schema: COMPACT_OUTPUT_SCHEMA,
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
        if (out?.action === 'curate_list' && out?.ok && typeof out?.curation?.text === 'string') {
          return [{ type: 'text', text: out.curation.text }]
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
              {
                sessionId: callerSid,
                cwd: callerCwd,
                header: callerSession?.header,
                agentPreset: callerSession?.agentPreset,
              },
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
                ? getMemuSyncState(link, callerSid, {
                    config,
                    dshHome: effDshHome,
                    memuDataDir,
                  })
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
        if (PRESET.supportProfiles) {
          if (args.compactProfile !== undefined) patch.compactProfile = args.compactProfile
          if (args.includeToolDigest !== undefined) patch.includeToolDigest = args.includeToolDigest
          if (args.appendMissingAnchors !== undefined) {
            patch.appendMissingAnchors = args.appendMissingAnchors
          }
        }
        if (args.observationMaskingEnabled !== undefined) {
          patch.observationMaskingEnabled = args.observationMaskingEnabled
        }
        if (args.observationMaskMinChars !== undefined) {
          patch.observationMaskMinChars = args.observationMaskMinChars
        }
        if (args.phoneSkillsStripEnabled !== undefined) {
          patch.phoneSkillsStripEnabled = args.phoneSkillsStripEnabled
        }
        if (args.anchoredSummaryEnabled !== undefined) {
          patch.anchoredSummaryEnabled = args.anchoredSummaryEnabled
        }
        if (args.autoDetectPlugins !== undefined) patch.autoDetectPlugins = args.autoDetectPlugins
        if (args.autoCompact !== undefined) patch.autoCompact = args.autoCompact
        if (args.thresholdChars !== undefined) patch.thresholdChars = args.thresholdChars
        if (args.thresholdContextPercent !== undefined) {
          patch.thresholdContextPercent = args.thresholdContextPercent
        }
        if (args.contextPercentGraceTurns !== undefined) {
          patch.contextPercentGraceTurns = args.contextPercentGraceTurns
        }
        if (args.curatePolicy !== undefined) patch.curatePolicy = args.curatePolicy
        if (args.curateMode !== undefined) patch.curateMode = args.curateMode
        if (args.curateScheduleEnabled !== undefined) {
          patch.curateScheduleEnabled = args.curateScheduleEnabled
        }
        if (args.curateWindowStart !== undefined) patch.curateWindowStart = args.curateWindowStart
        if (args.curateWindowEnd !== undefined) patch.curateWindowEnd = args.curateWindowEnd
        if (args.curateIdleMinutes !== undefined) patch.curateIdleMinutes = args.curateIdleMinutes
        if (args.curateCooldownHours !== undefined) {
          patch.curateCooldownHours = args.curateCooldownHours
        }
        if (args.curateMaxPins !== undefined) patch.curateMaxPins = args.curateMaxPins
        if (args.curateMaxPinPercent !== undefined) {
          patch.curateMaxPinPercent = args.curateMaxPinPercent
        }
        if (args.curateMaxRewritesPerPass !== undefined) {
          patch.curateMaxRewritesPerPass = args.curateMaxRewritesPerPass
        }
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
        if (args.memuEmergencyContextPercent !== undefined) {
          patch.memuEmergencyContextPercent = args.memuEmergencyContextPercent
        }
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
        let events = null
        const hasRange = Number.isFinite(args.startSeq) && Number.isFinite(args.endSeq)
        if (hasRange && typeof getEvents !== 'function') {
          const lo = Math.max(0, Math.min(Math.floor(args.startSeq), Math.floor(args.endSeq)))
          const hi = Math.max(lo, Math.max(Math.floor(args.startSeq), Math.floor(args.endSeq)))
          if (supportsFastSessionSurface(callerSession) && hi < callerSession.seq && hi - lo <= 10000) {
            const sliced = []
            for (let s = lo; s <= hi; s += 1) {
              try {
                const ev = callerSession.eventAt(s)
                if (ev) sliced.push(ev)
              } catch {
                break
              }
            }
            if (sliced.length > 0) events = sliced
          }
          if (!events) {
            events = readSessionSeqRangeEvents(callerSid, effDshHome, lo, hi, { ctx })
          }
        }
        if (!Array.isArray(events) || events.length === 0) {
          events = await resolveSessionEvents(
            ctx,
            callerSession,
            callerSid,
            getEvents,
            effDshHome,
            { preferFastSurface: false }
          )
        }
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

      if (
        action === 'curate_list' ||
        action === 'pin' ||
        action === 'unpin' ||
        action === 'rewrite_summary' ||
        action === 'mark_foldable' ||
        action === 'sync_identity_head'
      ) {
        const normCallerSid = normalizeSid(callerSid)
        if (!normCallerSid) {
          return {
            ok: false,
            action,
            error: '无法识别当前对话会话 ID，拒绝执行记忆自理操作。',
          }
        }
        if (args.sessionId && normalizeSid(args.sessionId) !== normCallerSid) {
          return {
            ok: false,
            action,
            error: '安全限制：记忆自理工具仅允许操作当前对话会话，禁止跨会话修改。',
          }
        }
        const config = loadConfig(effConfigPath)
        const curationDir = resolveCurationDir(ctx, { configPath: effConfigPath, dshHome: effDshHome })
        const events =
          (await resolveSessionEvents(ctx, callerSession, callerSid, getEvents, effDshHome, {
            keepRecentTurns: config.keepRecentTurns,
            contextPercentGraceTurns: config.contextPercentGraceTurns,
          })) || []

        if (action === 'curate_list') {
          const state = loadCurationState(curationDir, callerSid)
          const catalog = buildCurationCatalog(events, state, config)
          return {
            ok: true,
            action: 'curate_list',
            currentSessionId: normCallerSid,
            curation: {
              action: 'curate_list',
              pinCount: catalog.pins.length,
              summaryCount: catalog.summaries.length,
              hasIdentityDrift: Boolean(catalog.identityHeadDrift.hasDrift),
              text: catalog.text,
            },
          }
        }

        if (action === 'pin') {
          const res = pinRange(curationDir, callerSid, events, config, {
            startSeq: args.startSeq,
            endSeq: args.endSeq,
            label: args.label,
            reason: args.reason,
            ttlTurns: args.ttlTurns,
            origin: 'fish',
            mode: 'instant',
          })
          if (!res.ok) return { ok: false, action: 'pin', error: res.error }
          return {
            ok: true,
            action: 'pin',
            currentSessionId: normCallerSid,
            message: res.message,
            curation: { action: 'pin', pinId: res.pin.id },
          }
        }

        if (action === 'unpin') {
          const res = unpinRange(curationDir, callerSid, {
            pinId: args.pinId,
            startSeq: args.startSeq,
            endSeq: args.endSeq,
            reason: args.reason,
            origin: 'fish',
            mode: 'instant',
          })
          if (!res.ok) return { ok: false, action: 'unpin', error: res.error }
          return {
            ok: true,
            action: 'unpin',
            currentSessionId: normCallerSid,
            message: res.message,
            curation: { action: 'unpin', removedCount: res.removedCount },
          }
        }

        if (action === 'rewrite_summary') {
          const res = queueRewriteSummary(curationDir, callerSid, events, config, {
            targetSeq: args.targetSeq,
            newText: args.newText,
            reason: args.reason,
            origin: 'fish',
            mode: 'instant',
          })
          if (!res.ok) return { ok: false, action: 'rewrite_summary', error: res.error }
          return {
            ok: true,
            action: 'rewrite_summary',
            currentSessionId: normCallerSid,
            message: res.message,
            curation: { action: 'rewrite_summary', rewriteId: res.rewrite.id },
          }
        }

        if (action === 'mark_foldable') {
          const res = addFoldHint(curationDir, callerSid, events, config, {
            startSeq: args.startSeq,
            endSeq: args.endSeq,
            summaryHint: args.summaryHint,
            reason: args.reason,
            origin: 'fish',
            mode: 'instant',
          })
          if (!res.ok) return { ok: false, action: 'mark_foldable', error: res.error }
          return {
            ok: true,
            action: 'mark_foldable',
            currentSessionId: normCallerSid,
            message: res.message,
            curation: { action: 'mark_foldable', hintId: res.foldHint.id },
          }
        }

        if (action === 'sync_identity_head') {
          const res = requestSyncIdentityHead(curationDir, callerSid, events, config, {
            reason: args.reason,
            origin: 'fish',
            mode: 'instant',
          })
          if (!res.ok) return { ok: false, action: 'sync_identity_head', error: res.error }
          return {
            ok: true,
            action: 'sync_identity_head',
            currentSessionId: normCallerSid,
            message: res.message,
            curation: {
              action: 'sync_identity_head',
              hasIdentityDrift: Boolean(res.identityHeadDrift?.hasDrift),
            },
          }
        }
      }

      if (action === 'mask_now') {
        const normCallerSid = normalizeSid(callerSid)
        if (!normCallerSid || !callerSession) {
          return {
            ok: false,
            action: 'mask_now',
            error: '无法识别当前对话会话，拒绝执行即时观察遮蔽。',
          }
        }
        const force = Boolean(args.force)
        const res = await runObservationMaskAndCleanForSession(ctx, callerSession, {
          configPath: effConfigPath,
          dshHome: effDshHome,
          getEvents,
          memuLink,
          force,
        })
        return {
          ok: true,
          action: 'mask_now',
          currentSessionId: normCallerSid,
          mask: {
            executed: Boolean(res?.executed),
            reason: String(res?.reason || ''),
            maskedCount: Number(res?.maskedCount || 0),
            phoneStrippedCount: Number(res?.phoneStrippedCount || 0),
            savedChars: Number(res?.savedChars || 0),
          },
          message: `观察遮蔽完成：phone-skills 剥离 ${Number(res?.phoneStrippedCount || 0)} 条，工具遮蔽 ${Number(res?.maskedCount || 0)} 条，净省 ${Number(res?.savedChars || 0)} 字（${String(res?.reason || '')}）。`,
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
              effDshHome,
              {
                keepRecentTurns: config.keepRecentTurns,
                contextPercentGraceTurns: config.contextPercentGraceTurns,
              }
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
        error: `不支持的 action: ${String(action || '空')}（可选：${COMPACT_CONFIG_SCHEMA.properties.action.enum.join(' / ')}）。`,
      }
    },
  }
}

export function apply(ctx, options = {}) {
  const pendingManualCompactions = new Map()
  const activeWakeTurns = new Map()
  const llmRef = { current: options.llm ?? null }
  const inFlightSessions = getInFlightSet(options)

  if (typeof ctx?.inject === 'function') {
    const toolDef = createConfigToolDefinition({
      ctx,
      configPath: options.configPath,
      dshHome: options.dshHome,
      pendingManualCompactions,
      getEvents: options.getEvents,
      memuLink: options.memuLink ?? null,
      memuDataDir: options.memuDataDir,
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
        logWarn(injectedCtx, `未检测到 tools.register 接口，跳过注册 ${PRESET.toolName} 工具。`)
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
        injectedCtx.dshGo.panel(PRESET.panelId, {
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
        registerWebApi(injectedCtx, { ...options, llmRef, inFlightSessions, activeWakeTurns })
      } catch {
        // 网页路由注册失败不影响主功能
      }
    })
  }

  if (typeof ctx?.on === 'function') {
    const overflowRecoveries = new Map()
    const inTurnMaskState = new Map()
    const isContextOverflowFailure = (failure) => {
      const code = String(failure?.code || '').trim().toUpperCase()
      return code === 'CONTEXT_WINDOW_EXCEEDED' || code === 'CONTEXT_LENGTH_EXCEEDED'
    }

    const offPreStep = ctx.on('agent/pre-step', async (payload, next) => {
      // 在 await next() 之前（与宿主 compaction-basic 同侧）执行步间防爆观察遮蔽：
      // 每 open turn 最多 2 次，至少间隔 4 步，单次最多 20 条，严格 fail-open
      try {
        if (!payload?.signal?.aborted) {
          const step = Number(payload?.step)
          const turn = Number(payload?.turn)
          const sess = payload?.agent?.session ?? payload?.session ?? null
          const sid = resolveSessionId(sess) || String(payload?.sessionId ?? '').trim()
          const normSid = normalizeSid(sid)
          if (
            sess &&
            normSid &&
            Number.isFinite(step) &&
            step > 3 &&
            !isMemuInternalSession(sid, sess)
          ) {
            const effDshHome = resolveDshHome(ctx, options.dshHome)
            const effConfigPath = resolveConfigPath(ctx, { ...options, dshHome: effDshHome })
            const cfg = loadConfig(effConfigPath)
            const isBlockedSubagent =
              sess?.header?.origin === 'subagent' && !cfg.sessionIds.includes(normSid)
            if (cfg.enabled && cfg.observationMaskingEnabled === true && !isBlockedSubagent) {
              const prevState = inTurnMaskState.get(normSid)
              const turnState =
                prevState && prevState.turn === turn
                  ? prevState
                  : { turn, count: 0, lastStep: 0 }
              if (turnState.count < 2 && step - turnState.lastStep >= 4) {
                const matched =
                  options.forceTargetMatch ||
                  matchTargetSession(
                    {
                      sessionId: sid,
                      cwd: resolveSessionCwd(sess),
                      header: sess?.header,
                      agentPreset: sess?.agentPreset,
                    },
                    cfg,
                    { ctx, dshHome: effDshHome }
                  ).matched
                if (matched) {
                  const maskRes = await runInTurnObservationMaskingForSession(ctx, sess, {
                    ...options,
                    inFlightSessions,
                    step,
                    minStepsBehind: 3,
                    maxItems: 20,
                    llm: options.llm ?? llmRef.current,
                  })
                  if (maskRes?.executed) {
                    turnState.count += 1
                    turnState.lastStep = step
                    inTurnMaskState.set(normSid, turnState)
                  }
                }
              }
            }
          }
        }
      } catch {
        // 步间防爆断路器严格 fail-open，绝不阻塞正常对话步进
      }

      const decision = typeof next === 'function' ? await next() : payload
      if (
        !decision ||
        typeof decision !== 'object' ||
        decision.kind === 'reject' ||
        payload?.signal?.aborted
      ) {
        return decision
      }
      try {
        const agent = payload?.agent
        const sid =
          agent?.session?.header?.id ??
          agent?.session?.id ??
          payload?.session?.header?.id ??
          payload?.session?.id ??
          payload?.sessionId ??
          agent?.id ??
          ''
        if (!sid) return decision
        const dshHome = resolveDshHome(ctx, options.dshHome)
        const curationDir = resolveCurationDir(ctx, { ...options, dshHome })
        if (consumeArmedIdentityHeadSync(curationDir, sid)) {
          return { ...decision, startsRequestSeries: true }
        }
      } catch {
        // 绝不阻塞正常对话步进
      }
      return decision
    })
    if (typeof offPreStep === 'function') {
      if (typeof ctx?.effect === 'function') {
        ctx.effect(() => offPreStep)
      } else {
        ctx.on('dispose', () => offPreStep())
      }
    }

    const liveSessions = new Map()
    const MAX_LIVE_SESSIONS = 64
    const offEvent = ctx.on('session/event', (session, event) => {
      const seenSid = resolveSessionId(session, event)
      if (seenSid && isMemuInternalSession(seenSid, session)) return
      if (seenSid && session) {
        rememberBoundedEntry(liveSessions, normalizeSid(seenSid), session, MAX_LIVE_SESSIONS)
      }
      if (event?.type === 'assistant/message' && seenSid) {
        overflowRecoveries.delete(normalizeSid(seenSid))
        return
      }
      if (event?.type !== 'turn/end') return

      const sessionId = resolveSessionId(session, event)
      const normSid = normalizeSid(sessionId)
      if (normSid) {
        overflowRecoveries.delete(normSid)
        inTurnMaskState.delete(normSid)
      }
      const endReason = event?.data?.reason?.kind
      if (endReason === 'error' || endReason === 'aborted') {
        if (normSid) {
          pendingManualCompactions.delete(normSid)
          activeWakeTurns.delete(normSid)
        }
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

      const wakeMeta = activeWakeTurns.get(normSid) ?? null
      if (wakeMeta) {
        activeWakeTurns.delete(normSid)
      }

      const effDshHome = resolveDshHome(ctx, options.dshHome)
      const effConfigPath = resolveConfigPath(ctx, { ...options, dshHome: effDshHome })
      const cfg = loadConfig(effConfigPath)

      // 零 I/O 早退：秒拒 subagent（白名单 sessionIds 豁免）与非目标会话，未命中前不读 curation/日志
      if (!manual && !wakeMeta) {
        const sessOrigin = session?.header?.origin
        if (sessOrigin === 'subagent' && !cfg.sessionIds.includes(normSid)) return
        if (!options.forceTargetMatch) {
          const targetMatch = matchTargetSession(
            {
              sessionId,
              cwd: resolveSessionCwd(session),
              header: session?.header,
              agentPreset: session?.agentPreset,
            },
            cfg,
            {
              ctx,
              dshHome: effDshHome,
              fishHomeDir: options.fishHomeDir,
              perchHomeDir: options.perchHomeDir,
              homeJsonPath: options.homeJsonPath,
              lockJsonPath: options.lockJsonPath,
            }
          )
          if (!targetMatch.matched) return
        }
      }

      const effCurationDir = resolveCurationDir(ctx, { ...options, dshHome: effDshHome })
      const curState = loadCurationState(effCurationDir, sessionId)
      const hasPendingCurations =
        Boolean(wakeMeta) ||
        curState.pendingRewrites.some((r) => r.status === 'pending') ||
        curState.pendingSyncIdentityHead?.status === 'pending'

      if (!manual && !hasPendingCurations) {
        if (!cfg.enabled || (cfg.autoCompact === false && !cfg.coldArchiveEnabled)) return
      }

      inFlightSessions.add(normSid)

      Promise.resolve()
        .then(async () => {
          // 单回合仅解析一次轻量快照，供自理 + L1/L2 + L3 共享，避免重复全扫
          const preloadedEvents = await resolveSessionEvents(
            ctx,
            session,
            sessionId,
            options.getEvents,
            effDshHome,
            {
              ...options,
              keepRecentTurns: cfg.keepRecentTurns,
              contextPercentGraceTurns: cfg.contextPercentGraceTurns,
            }
          )
          let snapshotChanged = false
          if (hasPendingCurations) {
            const curRes = await commitPendingCurationsOnTurnEnd(ctx, session, {
              ...options,
              inFlightSessions,
              lockHeldByCaller: true,
              autoTrigger: !manual,
              wakeMeta,
              preloadedEvents,
              llm: options.llm ?? llmRef.current,
            })
            if (curRes?.executed) snapshotChanged = true
          }
          let compactExecuted = false
          if (manual || (cfg.enabled && cfg.autoCompact !== false)) {
            const compactRes = await runCompactionForSession(ctx, session, {
              ...options,
              inFlightSessions,
              lockHeldByCaller: true,
              preloadedEvents: snapshotChanged ? undefined : preloadedEvents,
              llm: options.llm ?? llmRef.current,
              ...(manual
                ? { manualTrigger: true, ignoreThreshold: Boolean(manual.force), force: Boolean(manual.force) }
                : { autoTrigger: true }),
            })
            compactExecuted = Boolean(compactRes?.executed)
            if (compactExecuted) snapshotChanged = true
          }
          if (!manual && cfg.enabled && cfg.coldArchiveEnabled === true) {
            await runColdArchiveForSession(ctx, session, {
              ...options,
              inFlightSessions,
              autoTrigger: true,
              sameTurnAfterCompact: compactExecuted,
              lockHeldByCaller: true,
              preloadedEvents: snapshotChanged ? undefined : preloadedEvents,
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
    const offOverflow = onAgentRequestFailure(ctx, async (norm, invokeNext) => {
      if (!isContextOverflowFailure(norm?.failure) || norm?.signal?.aborted) return invokeNext()
      const session = norm?.agent?.session ?? null
      const sid = resolveSessionId(session)
      const normSid = normalizeSid(sid)
      if (!normSid || isMemuInternalSession(sid, session)) return invokeNext()
      if ((overflowRecoveries.get(normSid) ?? 0) >= 1) return invokeNext()
      const effDshHome = resolveDshHome(ctx, options.dshHome)
      const effConfigPath = resolveConfigPath(ctx, { ...options, dshHome: effDshHome })
      const cfg = loadConfig(effConfigPath)
      if (!cfg.enabled || cfg.autoCompact === false) return invokeNext()
      // 严守目标作用域：绝不越权改写排除会话、非目标会话或未显式白名单的 subagent
      if (cfg.excludeSessionIds.includes(normSid)) return invokeNext()
      const sessOrigin = session?.header?.origin
      if (sessOrigin === 'subagent' && !cfg.sessionIds.includes(normSid)) return invokeNext()
      if (!options.forceTargetMatch) {
        const targetMatch = matchTargetSession(
          {
            sessionId: sid,
            cwd: resolveSessionCwd(session),
            header: session?.header,
            agentPreset: session?.agentPreset,
          },
          cfg,
          {
            ctx,
            dshHome: effDshHome,
            fishHomeDir: options.fishHomeDir,
            perchHomeDir: options.perchHomeDir,
            homeJsonPath: options.homeJsonPath,
            lockJsonPath: options.lockJsonPath,
          }
        )
        if (!targetMatch.matched) return invokeNext()
      }
      if (inFlightSessions.has(normSid)) return invokeNext()
      inFlightSessions.add(normSid)
      try {
        // 1) 若当前处于少轮长工具链爆窗，先尝试 0-Token 观察遮蔽减压（保护线前）
        let freedByMask = false
        if (cfg.observationMaskingEnabled === true) {
          try {
            const maskRes = await runObservationMaskAndCleanForSession(ctx, session, {
              ...options,
              inFlightSessions,
              force: true,
              lockHeldByCaller: true,
              keepRecentTurns: 0,
            })
            if (maskRes?.executed && Number(maskRes?.savedChars) >= 4000) {
              freedByMask = true
            }
          } catch {
            // fail-open
          }
        }
        let res = await runCompactionForSession(ctx, session, {
          ...options,
          inFlightSessions,
          autoTrigger: true,
          emergency: true,
          ignoreBatchGate: true,
          ignoreThreshold: true,
          keepRecentTurns: Math.min(cfg.keepRecentTurns, 4),
          lockHeldByCaller: true,
          signal: norm?.signal,
          llm: options.llm ?? llmRef.current,
        })
        // 少于 4 轮即爆窗时，退一步压缩保留 0 历史轮（仍硬保护当前未闭合 open turn）
        if (!norm?.signal?.aborted && !res?.executed && res?.reason === 'insufficient_turns') {
          res = await runCompactionForSession(ctx, session, {
            ...options,
            inFlightSessions,
            autoTrigger: true,
            emergency: true,
            ignoreBatchGate: true,
            ignoreThreshold: true,
            keepRecentTurns: 0,
            lockHeldByCaller: true,
            signal: norm?.signal,
            llm: options.llm ?? llmRef.current,
          })
        }
        // 单轮（仅 1 个 open turn）爆窗时常规压缩无历史轮可折，回落至步间 0-Token 观察遮蔽自救
        if (!norm?.signal?.aborted && !res?.executed && !freedByMask && cfg.observationMaskingEnabled === true) {
          try {
            const inTurnRes = await runInTurnObservationMaskingForSession(ctx, session, {
              ...options,
              inFlightSessions,
              lockHeldByCaller: true,
              forceTrigger: true,
              minStepsBehind: 0,
              protectRecentErrors: 1,
            })
            if (inTurnRes?.executed && Number(inTurnRes?.savedChars) >= 2000) {
              freedByMask = true
            }
          } catch {
            // fail-open
          }
        }
        if (!norm?.signal?.aborted && (res?.executed === true || freedByMask)) {
          overflowRecoveries.set(normSid, (overflowRecoveries.get(normSid) ?? 0) + 1)
          return { kind: 'retry' }
        }
      } catch (err) {
        if (norm?.signal?.aborted) throw err
        logWarn(ctx, `爆窗溢出自救压缩失败（已放行）：${err?.message ?? String(err)}`)
      } finally {
        inFlightSessions.delete(normSid)
      }
      return invokeNext()
    })
    const offAgentStatus = ctx.on('agent/status', (payload) => {
      if (payload?.status !== 'idle') return
      const sid = resolveSessionId(payload?.agent?.session)
      if (sid) {
        const norm = normalizeSid(sid)
        overflowRecoveries.delete(norm)
        inTurnMaskState.delete(norm)
      }
    })
    const disposeEventAndCache = () => {
      if (typeof offEvent === 'function') offEvent()
      if (typeof offOverflow === 'function') offOverflow()
      if (typeof offAgentStatus === 'function') offAgentStatus()
      overflowRecoveries.clear()
      inTurnMaskState.clear()
      liveSessions.clear()
    }
    if (typeof ctx?.effect === 'function') {
      ctx.effect(() => disposeEventAndCache)
    } else if (typeof ctx?.on === 'function') {
      ctx.on('dispose', disposeEventAndCache)
    }

    const schedIntervalMs =
      Number.isFinite(options.curationScheduleIntervalMs) && options.curationScheduleIntervalMs >= 1000
        ? options.curationScheduleIntervalMs
        : 5 * 60 * 1000
    if (options.disableCurationScheduler !== true) {
      const runSchedulerTick = () => {
        Promise.resolve()
          .then(async () => {
            const effDshHome = resolveDshHome(ctx, options.dshHome)
            const effConfigPath = resolveConfigPath(ctx, { ...options, dshHome: effDshHome })
            const cfg = loadConfig(effConfigPath)
            if (!cfg.enabled || !cfg.curateScheduleEnabled || cfg.curatePolicy === 'off') return
            const candidateSessions = new Map(liveSessions)
            const agentsSvc = safeGetService(ctx, 'agents')
            const liveAgents =
              agentsSvc && typeof agentsSvc.list === 'function'
                ? agentsSvc.list()
                : agentsSvc && typeof agentsSvc.values === 'function'
                  ? [...agentsSvc.values()]
                  : []
            for (const ag of liveAgents) {
              const sess = ag?.session ?? ag
              const sid = resolveSessionId(sess)
              const norm = normalizeSid(sid)
              if (norm && sess && !candidateSessions.has(norm)) {
                candidateSessions.set(norm, sess)
              }
            }
            const curationDir = resolveCurationDir(ctx, { ...options, dshHome: effDshHome })
            const link = options.memuLink ?? getDefaultMemuLink()
            for (const [normSid, sess] of candidateSessions.entries()) {
              const sid = resolveSessionId(sess) || normSid
              if (!normSid || inFlightSessions.has(normSid) || activeWakeTurns.has(normSid)) continue
              const match = matchTargetSession(
                {
                  sessionId: sid,
                  cwd: resolveSessionCwd(sess),
                  header: sess?.header,
                  agentPreset: sess?.agentPreset,
                },
                cfg,
                { ctx, dshHome: effDshHome }
              )
              if (!match.matched) continue
              const events = await resolveSessionEvents(
                ctx,
                sess,
                sid,
                options.getEvents,
                effDshHome,
                options
              )
              if (!Array.isArray(events) || events.length === 0) continue
              const state = loadCurationState(curationDir, sid)
              const memuSync = getMemuSyncState(link, sid, { config: cfg, dshHome: effDshHome })
              const check = shouldRunScheduledCuration({
                events,
                state,
                config: cfg,
                memuSync,
              })
              if (!check.shouldRun) continue
              await runCurationCycleForSession(ctx, sess, {
                ...options,
                inFlightSessions,
                activeWakeTurns,
                llm: options.llm ?? llmRef.current,
              })
            }
          })
          .catch((err) => {
            logWarn(ctx, `定时记忆自理巡检异常（已捕获降级）：${err?.message ?? String(err)}`)
          })
      }
      const timerSvc = safeGetService(ctx, 'timer')
      if (typeof timerSvc?.setInterval === 'function') {
        const stopTimer = timerSvc.setInterval(runSchedulerTick, schedIntervalMs)
        if (typeof stopTimer === 'function') {
          if (typeof ctx?.effect === 'function') {
            ctx.effect(() => stopTimer)
          } else if (typeof ctx?.on === 'function') {
            ctx.on('dispose', stopTimer)
          }
        }
      } else {
        const timer = setInterval(runSchedulerTick, schedIntervalMs)
        if (typeof timer.unref === 'function') timer.unref()
        const stopTimer = () => clearInterval(timer)
        if (typeof ctx?.effect === 'function') {
          ctx.effect(() => stopTimer)
        } else if (typeof ctx?.on === 'function') {
          ctx.on('dispose', stopTimer)
        }
      }
    }
  }
}

export default { name, apply }
