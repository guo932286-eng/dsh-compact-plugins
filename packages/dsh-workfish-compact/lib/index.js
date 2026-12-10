import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import {
  COMPACT_PROFILES,
  TARGET_MODES,
  bindSessionInConfig,
  discoverCompanionSessions,
  isPathInside,
  loadConfig,
  matchTargetSession,
  normalizeConfig,
  normalizeDirForCompare,
  normalizeDirPath,
  normalizeSid,
  resolveConfigPath,
  resolveDebugLogPath,
  resolveDshHome,
  resolveSummaryConfigPriority,
  saveConfig,
  unbindSessionInConfig,
} from './core/config.mjs'
import { createHostLlmSummarizer } from './core/llm-summarizer.mjs'
import { createNativePanel } from './core/native-panel.mjs'
import {
  buildSummaryDetailed,
  buildTombstoneEvent,
  planCompaction,
  recallRawEvents,
  selectRunsForRange,
} from './core/planner.mjs'
import { registerWebApi } from './web-api.mjs'

export const name = 'dsh-workfish-compact'

const MAX_DEBUG_LOG_BYTES = 2 * 1024 * 1024
const MAX_NOISE_RUNS_PER_TURN = 45
const MANUAL_COMPACT_TTL_MS = 5 * 60 * 1000
const ZSTD_MAGIC = 0xfd2fb528

function createLogger(debugLogPath) {
  return (msg) => {
    if (!debugLogPath) return
    try {
      fs.mkdirSync(path.dirname(debugLogPath), { recursive: true })
      try {
        const st = fs.statSync(debugLogPath)
        if (st.size >= MAX_DEBUG_LOG_BYTES) {
          fs.renameSync(debugLogPath, `${debugLogPath}.1`)
        }
      } catch {
        // 日志文件尚不存在时不需轮转
      }
      fs.appendFileSync(debugLogPath, `${new Date().toISOString()} ${msg}\n`)
    } catch {
      // 日志写入失败不影响主流程
    }
  }
}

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
      ],
      description:
        '操作类型：status 查看状态，on/off 开关，bind/unbind 绑定或排除会话，bind_workdir/unbind_workdir 绑定或移除目录，set 修改参数（含干活/陪伴档位），compact_now 排队立即压缩当前会话，recall 按 seq 区间或关键词只读回查当前会话被折叠的历史原话。',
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
    targetMode: {
      type: 'string',
      enum: TARGET_MODES,
      description: '匹配模式：auto（自动识别养鱼插件+绑定）/ manual（仅手动绑定）/ all（全部会话）。',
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
        '单段摘要的最大字数上限（模型与本地规则模式均生效，也是 useLlm: false 时的核心信息量旋钮；默认 900，最小 100）。',
    },
    assistantName: {
      type: 'string',
      description: '可选：角色在内部抄本中的自称名称。',
    },
    userName: {
      type: 'string',
      description: '可选：对用户（主人）的称呼，如「主人」「老大」。',
    },
    summaryPrompt: {
      type: 'string',
      description:
        '自定义摘要提示词（仅在 useLlm: true 模型模式下生效，优先级高于 compactProfile 默认风格；useLlm: false 本地规则模式不读取此项，请改调 maxSummaryChars）。',
    },
    useLlm: {
      type: 'boolean',
      description:
        '摘要路径总控开关：是否启用原生模型生成摘要（默认 true；设为 false 时直接走本地规则，summaryPrompt、工具精华/锚点补漏与模型路由项不生效，本地摘要信息量改由 maxSummaryChars 控制）。',
    },
    summarizationProvider: {
      type: 'string',
      description: '可选（仅 useLlm: true 生效）：指定摘要专用 provider（优先级高于当前会话模型，留空则自动复用会话模型）。',
    },
    summarizationModel: {
      type: 'string',
      description: '可选（仅 useLlm: true 生效）：指定摘要专用 model（优先级高于当前会话模型，留空则自动复用会话模型）。',
    },
    maxRunsPerTurn: {
      type: 'integer',
      description: '每轮最多连续压缩的片段数（默认 2，范围 1 到 10）。',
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
      description: '单条阶段记忆总览的最大字数（默认 1600，范围 300 到 4000）。',
    },
    ignoreSourceKinds: {
      type: 'array',
      items: { type: 'string' },
      description:
        '可选：额外忽略的唤醒来源列表（过滤优先级最高，优先于 bridge: true 默认放行与内置规则；支持 kind 精确/末尾 * 通配及 rpc:前缀*，禁止 user）。',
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
        assistantName: { type: 'string' },
        userName: { type: 'string' },
        summaryPrompt: { type: 'string' },
        useLlm: { type: 'boolean' },
        summarizationProvider: { type: 'string' },
        summarizationModel: { type: 'string' },
        maxRunsPerTurn: { type: 'integer' },
        llmTimeoutMs: { type: 'integer' },
        rollupEnabled: { type: 'boolean' },
        rollupMinTombstones: { type: 'integer' },
        rollupKeepRecentTombstones: { type: 'integer' },
        rollupBatchSize: { type: 'integer' },
        rollupMaxSummaryChars: { type: 'integer' },
        ignoreSourceKinds: { type: 'array', items: { type: 'string' } },
        debug: { type: 'boolean' },
      },
    },
  },
})

function expandSeqRanges(raw) {
  if (!Array.isArray(raw)) return undefined
  const expanded = []
  for (const item of raw) {
    if (typeof item === 'number') {
      expanded.push(item)
    } else if (Array.isArray(item) && item.length === 2) {
      const [start, end] = item
      if (typeof start === 'number' && typeof end === 'number' && end >= start) {
        for (let s = start; s <= end; s += 1) {
          expanded.push(s)
        }
      }
    }
  }
  return expanded
}

export function scanCompleteZstdFrames(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return []
  const frames = []
  let offset = 0

  while (offset + 4 <= buf.length) {
    const start = offset
    const magic = buf.readUInt32LE(offset)

    // RFC 8878 Skippable frame: 0x184D2A50..0x184D2A5F
    if ((magic >>> 4) === 0x0184d2a5) {
      if (offset + 8 > buf.length) break
      const frameSize = buf.readUInt32LE(offset + 4)
      if (offset + 8 + frameSize > buf.length) break
      offset += 8 + frameSize
      continue
    }

    if (magic !== ZSTD_MAGIC) break
    if (offset + 5 > buf.length) break

    const descriptor = buf.readUInt8(offset + 4)
    if ((descriptor & 0x18) !== 0) break

    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictFlag = descriptor & 0x03
    const dictBytes = dictFlag === 3 ? 4 : dictFlag
    const fcsBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const hdrBytes = 5 + (singleSegment ? 0 : 1) + dictBytes + fcsBytes
    if (offset + hdrBytes > buf.length) break

    let pos = offset + hdrBytes
    let ok = true
    for (;;) {
      if (pos + 3 > buf.length) {
        ok = false
        break
      }
      const blockHeader = buf.readUIntLE(pos, 3)
      pos += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) {
        ok = false
        break
      }
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (pos + payloadBytes > buf.length) {
        ok = false
        break
      }
      pos += payloadBytes
      if (lastBlock) break
    }
    if (!ok) break

    if (checksum) {
      if (pos + 4 > buf.length) break
      pos += 4
    }

    frames.push({ start, end: pos })
    offset = pos
  }

  return frames
}

export function decompressZstdBufferResilient(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return ''
  // 一律先按 RFC 8878 拆帧逐帧解压：既能跳过尾部半截未落盘帧，也能规避 Node 22 下
  // zlib.zstdDecompressSync 对多帧拼接文件只解第一帧就提前返回的静默截断行为。
  const frames = scanCompleteZstdFrames(buf)
  if (frames.length > 0) {
    const parts = []
    for (const frame of frames) {
      try {
        parts.push(zlib.zstdDecompressSync(buf.subarray(frame.start, frame.end)))
      } catch {
        // 跳过异常单帧，保留其余完整历史事件
      }
    }
    if (parts.length > 0) {
      return Buffer.concat(parts).toString('utf8')
    }
  }
  try {
    return zlib.zstdDecompressSync(buf).toString('utf8')
  } catch {
    return ''
  }
}

export function readSessionFileEvents(sessionId, dshHome) {
  try {
    if (!sessionId || !dshHome) return null
    const sid = normalizeSid(sessionId)
    if (!/^[0-9a-zA-Z-]+$/.test(sid)) return null
    if (typeof zlib.zstdDecompressSync !== 'function') return null

    const sessionsRoot = path.join(dshHome, 'sessions')
    if (!fs.existsSync(sessionsRoot)) return null

    const candidateFiles = [
      path.join(sessionsRoot, `session-${sid}`, 'session.v4.jsonl.zstd'),
      path.join(sessionsRoot, sid, 'session.v4.jsonl.zstd'),
    ]
    const entries = fs.readdirSync(sessionsRoot, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink?.()) continue
      candidateFiles.push(path.join(sessionsRoot, entry.name, `session-${sid}`, 'session.v4.jsonl.zstd'))
      candidateFiles.push(path.join(sessionsRoot, entry.name, sid, 'session.v4.jsonl.zstd'))
    }

    let targetFile = null
    for (const candidate of candidateFiles) {
      if (fs.existsSync(candidate)) {
        targetFile = candidate
        break
      }
    }
    if (!targetFile) return null

    const buf = fs.readFileSync(targetFile)
    const text = decompressZstdBufferResilient(buf)
    if (!text) return null
    const events = []
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const parsed = JSON.parse(line)
        if (parsed && parsed.type !== 'session') {
          if (parsed.sourceEventSeqs !== undefined) {
            parsed.sourceEventSeqs = expandSeqRanges(parsed.sourceEventSeqs)
          }
          events.push(parsed)
        }
      } catch {
        // 跳过坏行
      }
    }
    return events.length ? events : null
  } catch {
    return null
  }
}

function resolveSessionId(session, event) {
  return session?.header?.id ?? session?.id ?? session?.sessionId ?? event?.sessionId ?? null
}

function resolveSessionCwd(session) {
  const cwd = session?.header?.cwd ?? session?.cwd ?? ''
  return typeof cwd === 'string' ? cwd.trim() : ''
}

export async function resolveSessionEvents(ctx, session, sessionId, customGetEvents, dshHome) {
  if (typeof customGetEvents === 'function') {
    return await customGetEvents(session, sessionId)
  }

  // 优先读取 DSH 0.2 原生 snapshotEvents（返回只读冻结快照，只做浅数组拷贝不修改原对象）
  if (typeof session?.snapshotEvents === 'function') {
    try {
      const snap = session.snapshotEvents()
      if (Array.isArray(snap) && snap.length > 0) {
        return [...snap]
      }
    } catch {
      // 回落到其余读取路径
    }
  }

  if (Array.isArray(session?.log) && session.log.length > 0) {
    const firstSeq = session.log[0]?.seq
    if (firstSeq === 0) {
      return [...session.log]
    }
    if (typeof firstSeq === 'number' && firstSeq > 0) {
      const diskEvents = readSessionFileEvents(sessionId, dshHome)
      if (Array.isArray(diskEvents) && diskEvents.length > 0) {
        const prefix = diskEvents.filter((e) => typeof e?.seq === 'number' && e.seq < firstSeq)
        return [...prefix, ...session.log]
      }
    }
    return [...session.log]
  }

  if (typeof session?.getEvents === 'function') {
    return await session.getEvents()
  }
  if (typeof session?.listEvents === 'function') {
    return await session.listEvents()
  }
  if (Array.isArray(session?.events)) {
    return session.events
  }
  if (typeof ctx?.sessions?.getEvents === 'function') {
    return await ctx.sessions.getEvents(sessionId)
  }

  const fromFile = readSessionFileEvents(sessionId, dshHome)
  if (Array.isArray(fromFile) && fromFile.length > 0) {
    return fromFile
  }

  return null
}

export function createConfigToolDefinition({
  ctx = null,
  configPath = undefined,
  dshHome = undefined,
  pendingManualCompactions = new Map(),
  getEvents = null,
} = {}) {
  const getPaths = () => {
    const effectiveDshHome = resolveDshHome(ctx, dshHome)
    const effectiveConfigPath = resolveConfigPath(ctx, { configPath, dshHome: effectiveDshHome })
    return { dshHome: effectiveDshHome, configPath: effectiveConfigPath }
  }

  return {
    name: 'workfish_compact_config',
    description:
      '管理工具鱼（干活+陪伴双轨）短期记忆压缩插件（dsh-workfish-compact）并支持回查原话：当上下文里的 [短期记忆摘要 seq A-B] 或 [阶段记忆总览 seq A-B] 太简略时，可调用 action="recall"（传 startSeq/endSeq 或 query）只读翻回本会话原始对话；也支持切换 hybrid/work/companion 档位、状态查询、绑定/排除当前会话与目录及排队立即压缩。',
    parameters: WORKFISH_COMPACT_CONFIG_SCHEMA,
    output: {
      schema: WORKFISH_COMPACT_OUTPUT_SCHEMA,
      render: (_args, out) => {
        if (out?.action === 'recall' && out?.ok && typeof out?.recall?.text === 'string') {
          return [{ type: 'text', text: out.recall.text }]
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
        }
      }

      if (action === 'on') {
        const config = saveConfig({ enabled: true }, effConfigPath)
        return { ok: true, action: 'on', config }
      }

      if (action === 'off') {
        const config = saveConfig({ enabled: false }, effConfigPath)
        return { ok: true, action: 'off', config }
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
        const config = bindSessionInConfig(normCallerSid, effConfigPath)
        return {
          ok: true,
          action: 'bind',
          currentSessionId: normCallerSid,
          matched: true,
          config,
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
        const config = unbindSessionInConfig(normCallerSid, effConfigPath, { addToExclude: true })
        return {
          ok: true,
          action: 'unbind',
          currentSessionId: normCallerSid,
          matched: false,
          config,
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
        const cur = loadConfig(effConfigPath)
        const targetCmp = normalizeDirForCompare(normCallerDir)
        const workdirs = cur.workdirs.some((d) => normalizeDirForCompare(d) === targetCmp)
          ? cur.workdirs
          : [...cur.workdirs, normCallerDir]
        const config = saveConfig({ workdirs }, effConfigPath)
        return { ok: true, action: 'bind_workdir', currentWorkdir: normCallerDir, config }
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
        const cur = loadConfig(effConfigPath)
        const targetCmp = normalizeDirForCompare(normCallerDir)
        const workdirs = cur.workdirs.filter((d) => normalizeDirForCompare(d) !== targetCmp)
        const config = saveConfig({ workdirs }, effConfigPath)
        return { ok: true, action: 'unbind_workdir', currentWorkdir: normCallerDir, config }
      }

      if (action === 'set') {
        const patch = {}
        if (args.compactProfile !== undefined) patch.compactProfile = args.compactProfile
        if (args.includeToolDigest !== undefined) patch.includeToolDigest = args.includeToolDigest
        if (args.appendMissingAnchors !== undefined) {
          patch.appendMissingAnchors = args.appendMissingAnchors
        }
        if (args.targetMode !== undefined) patch.targetMode = args.targetMode
        if (args.autoDetectPlugins !== undefined) patch.autoDetectPlugins = args.autoDetectPlugins
        if (args.autoCompact !== undefined) patch.autoCompact = args.autoCompact
        if (args.thresholdChars !== undefined) patch.thresholdChars = args.thresholdChars
        if (args.keepRecentTurns !== undefined) patch.keepRecentTurns = args.keepRecentTurns
        if (args.maxSummaryChars !== undefined) patch.maxSummaryChars = args.maxSummaryChars
        if (args.assistantName !== undefined) patch.assistantName = args.assistantName
        if (args.userName !== undefined) patch.userName = args.userName
        if (args.summaryPrompt !== undefined) patch.summaryPrompt = args.summaryPrompt
        if (args.useLlm !== undefined) patch.useLlm = args.useLlm
        if (args.summarizationProvider !== undefined) {
          patch.summarizationProvider = args.summarizationProvider
        }
        if (args.summarizationModel !== undefined) {
          patch.summarizationModel = args.summarizationModel
        }
        if (args.maxRunsPerTurn !== undefined) patch.maxRunsPerTurn = args.maxRunsPerTurn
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
        if (args.ignoreSourceKinds !== undefined) patch.ignoreSourceKinds = args.ignoreSourceKinds
        if (args.debug !== undefined) patch.debug = args.debug

        const config = saveConfig(patch, effConfigPath)
        const summaryPriority = resolveSummaryConfigPriority(config)
        const warnings = [...summaryPriority.warnings]
        if (
          args.summaryPrompt !== undefined &&
          !config.useLlm &&
          !warnings.some((w) => w.includes('summaryPrompt'))
        ) {
          warnings.push(
            '本次修改了 summaryPrompt，但当前 useLlm=false（仅本地规则模式），该提示词暂不会生效；请改调 maxSummaryChars 或开启 useLlm=true。'
          )
        }
        return {
          ok: true,
          action: 'set',
          config,
          summaryPriority,
          ...(warnings.length > 0 ? { warnings } : {}),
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
        error: `不支持的 action: ${String(action)}，请使用 status / on / off / bind / unbind / bind_workdir / unbind_workdir / set / compact_now。`,
      }
    },
  }
}

function isRunStillOnSurface(session, run) {
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes)) return true
  const expected =
    Array.isArray(run.surfaceNodes) && run.surfaceNodes.length > 0
      ? run.surfaceNodes
      : run.sourceEventSeqs
  const startIdx = nodes.indexOf(run.startSeq)
  const endIdx = nodes.indexOf(run.endSeq)
  if (startIdx === -1 || endIdx === -1 || startIdx > endIdx) {
    return false
  }
  const slice = nodes.slice(startIdx, endIdx + 1)
  if (slice.length !== expected.length) {
    return false
  }
  for (let i = 0; i < slice.length; i += 1) {
    if (slice[i] !== expected[i]) {
      return false
    }
  }
  return true
}

async function appendTombstoneToSession(ctx, session, sessionId, tombstone, customAppendEvent) {
  if (typeof customAppendEvent === 'function') {
    await customAppendEvent(session, tombstone, sessionId)
    return { appended: true }
  }
  if (typeof session?.appendEvent === 'function') {
    await session.appendEvent(tombstone)
    return { appended: true }
  }
  if (typeof session?.append === 'function') {
    // 兼容 DSH 0.2.x 原生三参签名 session.append('user/message', data, opts) 与单参 mock
    if (session.append.length >= 2) {
      await session.append(
        tombstone.type,
        {
          id: tombstone.id,
          role: 'user',
          content: tombstone.content,
          source: tombstone.source,
        },
        { surfaceOp: tombstone.surfaceOp, sourceEventSeqs: tombstone.sourceEventSeqs }
      )
    } else {
      await session.append(tombstone)
    }
    return { appended: true }
  }
  if (typeof session?.controller?.appendEvent === 'function') {
    await session.controller.appendEvent(tombstone)
    return { appended: true }
  }
  if (typeof ctx?.sessions?.appendEvent === 'function') {
    await ctx.sessions.appendEvent(sessionId, tombstone)
    return { appended: true }
  }
  return {
    appended: false,
    reason: 'host_append_api_unavailable',
  }
}

function logWarn(ctx, message) {
  if (typeof ctx?.logger?.warn === 'function') {
    ctx.logger.warn(message)
  } else {
    console.warn(`[${name}] ${message}`)
  }
}

export function hasActiveHostCompaction(events = []) {
  if (!Array.isArray(events)) return false
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const t = events[i]?.type
    if (t === 'compaction/start') return true
    if (t === 'compaction/end') return false
  }
  return false
}

export async function runCompactionForSession(ctx, session, options = {}) {
  const dshHome = resolveDshHome(ctx, options.dshHome)
  const configPath = resolveConfigPath(ctx, { configPath: options.configPath, dshHome })
  const config = loadConfig(configPath)
  const effectiveConfig = normalizeConfig({
    ...config,
    ...(Number.isFinite(options.keepRecentTurns)
      ? { keepRecentTurns: Math.max(0, Math.floor(options.keepRecentTurns)) }
      : {}),
    ...(typeof options.useLlm === 'boolean' ? { useLlm: options.useLlm } : {}),
  })
  const dbg = createLogger(
    resolveDebugLogPath(ctx, effectiveConfig, { ...options, configPath, dshHome })
  )

  if (!effectiveConfig.enabled && !options.forceRun) {
    return { executed: false, reason: 'disabled', tombstones: [] }
  }

  const sessionId = resolveSessionId(session)
  const cwd = resolveSessionCwd(session)
  const normSid = normalizeSid(sessionId)
  if (!normSid) {
    return {
      executed: false,
      reason: 'not_target_session',
      matchReason: 'missing_session_id',
      tombstones: [],
    }
  }

  let matchReason = 'forced'
  if (!options.forceTargetMatch) {
    if (options.manualTrigger) {
      if (effectiveConfig.excludeSessionIds.includes(normSid)) {
        dbg(`手动触发被拒：会话 ${normSid} 处于排除列表`)
        return { executed: false, reason: 'not_target_session', matchReason: 'excluded', tombstones: [] }
      }
      if (
        !effectiveConfig.sessionIds.includes(normSid) &&
        cwd &&
        isPathInside(cwd, path.join(dshHome, 'fishbowl-town'))
      ) {
        dbg(`手动触发跳过：会话 ${normSid} 为鱼缸小镇临时会话`)
        return {
          executed: false,
          reason: 'not_target_session',
          matchReason: 'ephemeral_town_session',
          tombstones: [],
        }
      }
      matchReason = 'manual_trigger'
    } else {
      const match = matchTargetSession(
        { sessionId, cwd },
        effectiveConfig,
        {
          ctx,
          dshHome,
          fishHomeDir: options.fishHomeDir,
          perchHomeDir: options.perchHomeDir,
          homeJsonPath: options.homeJsonPath,
          lockJsonPath: options.lockJsonPath,
        }
      )
      matchReason = match.reason
      if (!match.matched) {
        dbg(`跳过非目标会话 ${normSid} reason=${match.reason}`)
        return { executed: false, reason: 'not_target_session', matchReason: match.reason, tombstones: [] }
      }
    }
  }

  const events = await resolveSessionEvents(ctx, session, sessionId, options.getEvents, dshHome)
  dbg(`会话 ${normSid} 读到事件 ${Array.isArray(events) ? events.length : 'null'} 条`)
  if (!Array.isArray(events) || events.length === 0) {
    return { executed: false, reason: 'no_events', tombstones: [] }
  }

  if (!options.dryRun && hasActiveHostCompaction(events)) {
    dbg(`跳过会话 ${normSid}：检测到宿主原生压缩正在进行（compaction/start 未闭合）`)
    return { executed: false, reason: 'host_compaction_active', tombstones: [] }
  }

  const plan = planCompaction(events, effectiveConfig, {
    ignoreThreshold: Boolean(options.ignoreThreshold),
    ignoreDisabled: Boolean(options.forceRun),
  })
  dbg(
    `计划: shouldCompact=${plan.shouldCompact} reason=${plan.reason} activeChars=${plan.activeChars ?? '-'} runs=${plan.runs?.length ?? 0} match=${matchReason}`
  )
  if (!plan.shouldCompact) {
    return { executed: false, reason: plan.reason, plan, tombstones: [] }
  }

  const hasSelectionFilter =
    options.selectedRanges !== undefined ||
    Number.isFinite(options.seqStart) ||
    Number.isFinite(options.seqEnd)
  const selectedRuns = hasSelectionFilter
    ? selectRunsForRange(
        plan.runs,
        {
          selectedRanges: options.selectedRanges,
          seqStart: options.seqStart,
          seqEnd: options.seqEnd,
        },
        effectiveConfig
      )
    : plan.runs

  if (hasSelectionFilter && selectedRuns.length === 0) {
    return {
      executed: false,
      reason: 'selection_stale_or_empty',
      plan,
      tombstones: [],
    }
  }

  const llm = options.llm ?? ctx?.llm ?? null
  let effectiveSummarizer = null
  if (typeof options.summarizer === 'function') {
    effectiveSummarizer = options.summarizer
  } else if (effectiveConfig.useLlm && llm) {
    effectiveSummarizer = createHostLlmSummarizer({
      llm,
      session,
      events,
      config: effectiveConfig,
      sessionId,
      log: (msg) => dbg(msg),
    })
  }

  const tombstones = []
  const maxContentRuns = hasSelectionFilter
    ? Number.isFinite(options.maxRunsLimit)
      ? options.maxRunsLimit
      : 20
    : Number.isFinite(options.maxRunsPerTurn)
      ? options.maxRunsPerTurn
      : effectiveConfig.maxRunsPerTurn
  const maxNoiseRuns = hasSelectionFilter
    ? Math.max(MAX_NOISE_RUNS_PER_TURN, maxContentRuns)
    : MAX_NOISE_RUNS_PER_TURN
  const noiseRuns = selectedRuns
    .filter((r) => r.kind === 'scrub' || r.kind === 'coalesce' || r.isNoiseOnly === true)
    .slice(0, maxNoiseRuns)
  const contentRuns = selectedRuns
    .filter(
      (r) =>
        r.kind !== 'scrub' && r.kind !== 'coalesce' && r.kind !== 'rollup' && r.isNoiseOnly !== true
    )
    .slice(0, maxContentRuns)
  const rollupRuns = selectedRuns
    .filter((r) => r.kind === 'rollup')
    .slice(0, hasSelectionFilter ? maxContentRuns : 1)
  const runsToDo = [...noiseRuns, ...contentRuns, ...rollupRuns]
  dbg(
    `本轮处理 ${runsToDo.length}/${selectedRuns.length} 段（噪音/快照清理=${noiseRuns.length}, 对话摘要=${contentRuns.length}, 二级合拢=${rollupRuns.length}）`
  )

  if (options.dryRun) {
    const previews = []
    for (const run of runsToDo) {
      let summaryResult
      if (
        (run.kind === 'coalesce' || run.kind === 'scrub') &&
        typeof run.preservedSummaryText === 'string' &&
        run.preservedSummaryText.trim().length > 0
      ) {
        summaryResult = {
          text: run.preservedSummaryText.trim(),
          summarizer: run.kind,
          ...(run.origin ? { origin: run.origin } : {}),
          ...(run.model ? { model: run.model } : {}),
          ...(run.fallbackReason ? { fallbackReason: run.fallbackReason } : {}),
        }
      } else {
        summaryResult = await buildSummaryDetailed(run, effectiveConfig, effectiveSummarizer)
      }
      previews.push({
        startSeq: run.startSeq,
        endSeq: run.endSeq,
        kind: run.kind,
        rawChars: run.rawChars,
        summaryChars: summaryResult.text.length,
        savedChars: Math.max(0, run.rawChars - summaryResult.text.length),
        summarizer: summaryResult.summarizer || 'local',
        origin: summaryResult.origin || 'local',
        ...(summaryResult.model ? { model: summaryResult.model } : {}),
        ...(summaryResult.fallbackReason ? { fallbackReason: summaryResult.fallbackReason } : {}),
        wouldSkipNotShorter:
          !(run.kind === 'coalesce' || run.kind === 'scrub') &&
          summaryResult.text.length >= run.rawChars,
        text: summaryResult.text,
      })
    }
    return {
      executed: false,
      dryRun: true,
      reason: 'dry_run',
      plan,
      previews,
      tombstones: [],
    }
  }

  for (const [i, run] of runsToDo.entries()) {
    dbg(`第 ${i + 1}/${runsToDo.length} 段开始 seq ${run.startSeq}-${run.endSeq} (${run.kind})`)
    let summaryResult
    if (
      (run.kind === 'coalesce' || run.kind === 'scrub') &&
      typeof run.preservedSummaryText === 'string' &&
      run.preservedSummaryText.trim().length > 0
    ) {
      summaryResult = {
        text: run.preservedSummaryText.trim(),
        summarizer: run.kind,
        ...(run.origin ? { origin: run.origin } : {}),
        ...(run.model ? { model: run.model } : {}),
        ...(run.fallbackReason ? { fallbackReason: run.fallbackReason } : {}),
      }
    } else {
      summaryResult = await buildSummaryDetailed(run, effectiveConfig, effectiveSummarizer)
      if (summaryResult.text.length >= run.rawChars) {
        dbg(
          `跳过 seq ${run.startSeq}-${run.endSeq}：摘要(${summaryResult.text.length}字)未短于原文(${run.rawChars}字)`
        )
        continue
      }
    }

    const tombstone = buildTombstoneEvent(run, summaryResult.text, {
      summarizer: summaryResult.summarizer,
      origin: summaryResult.origin,
      model: summaryResult.model,
      fallbackReason: summaryResult.fallbackReason,
    })

    let liveEvents = null
    try {
      if (typeof session?.snapshotEvents === 'function') {
        liveEvents = session.snapshotEvents()
      } else if (Array.isArray(session?.log)) {
        liveEvents = session.log
      }
    } catch {
      liveEvents = null
    }
    if (Array.isArray(liveEvents) && hasActiveHostCompaction(liveEvents)) {
      dbg(`中止后续写入：异步摘要期间宿主启动了原生压缩（compaction/start）`)
      return {
        executed: tombstones.length > 0,
        reason: tombstones.length > 0 ? 'compacted_partial' : 'host_compaction_active',
        plan,
        tombstones,
      }
    }

    if (!isRunStillOnSurface(session, run)) {
      dbg(`跳过 seq ${run.startSeq}-${run.endSeq}：异步摘要期间 surface 已发生变化`)
      continue
    }

    let res
    try {
      res = await appendTombstoneToSession(ctx, session, sessionId, tombstone, options.appendEvent)
    } catch (err) {
      dbg(`写入 seq ${run.startSeq}-${run.endSeq} 冲突跳过: ${err?.message ?? String(err)}`)
      continue
    }

    dbg(
      `写入结果: appended=${res.appended} reason=${res.reason ?? '-'} 摘要器=${summaryResult.summarizer} 长度=${summaryResult.text.length}`
    )
    if (!res.appended) {
      logWarn(
        ctx,
        '宿主未暴露会话事件写入接口（appendEvent），已优雅降级跳过写入，不影响主对话。'
      )
      return {
        executed: tombstones.length > 0,
        reason: res.reason,
        plan,
        tombstones,
      }
    }

    tombstones.push(tombstone)
    dbg(`第 ${i + 1} 段写入成功，摘要 ${summaryResult.text.length} 字`)
  }

  if (tombstones.length === 0) {
    return {
      executed: false,
      reason: 'skipped_contended_or_changed',
      plan,
      tombstones,
    }
  }

  return {
    executed: true,
    reason: runsToDo.length < selectedRuns.length ? 'compacted_partial' : 'compacted',
    plan,
    tombstones,
  }
}

export function apply(ctx, options = {}) {
  const pendingManualCompactions = new Map()
  const llmRef = { current: null }
  const inFlightSessions = new Set()

  if (typeof ctx?.inject === 'function') {
    const toolDef = createConfigToolDefinition({
      ctx,
      configPath: options.configPath,
      dshHome: options.dshHome,
      pendingManualCompactions,
      getEvents: options.getEvents,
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
        logWarn(injectedCtx, '未检测到 tools.register 接口，跳过注册 companion_compact_config 工具。')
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
        if (!cfg.enabled || cfg.autoCompact === false) return
      }

      inFlightSessions.add(normSid)

      Promise.resolve()
        .then(() =>
          runCompactionForSession(ctx, session, {
            ...options,
            llm: options.llm ?? llmRef.current,
            ...(manual
              ? { manualTrigger: true, ignoreThreshold: Boolean(manual.force) }
              : {}),
          })
        )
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
