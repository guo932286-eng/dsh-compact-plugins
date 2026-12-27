// work-anchors.mjs — 工具调用分类、工具结果信号提炼与工程锚点提取/补漏

import { normalizeConfig } from "../contracts/config-normalize.mjs"
import {
  contentOf,
  extractAssistantText,
  extractEventText,
  messageRecordOf,
  toolResultCallIdOf,
} from "./event-model.mjs"
import { PRESET } from "../contracts/preset.mjs"
import {
  clampText,
  isInternalCompanionStatePath,
  redactSensitiveText,
  sanitizeTranscriptText,
} from "./redact.mjs"
import {
  isAnyTombstone,
  isMachineNoiseUserEvent,
  isToolUpdateDeveloperEvent,
  isWakeUserEvent,
} from "./rules.mjs"

const WRITE_TOOL_RE = /^(?:write|edit|patch|create|save|update|delete|remove|apply|str_replace|replace_file|multi_replace)/i
const READ_TOOL_RE = /^(?:read|view|open|cat|list|ls|glob|find|grep|search|stat|inspect)/i
const EXEC_TOOL_RE = /^(?:run_command|bash|sh|shell|exec|terminal|command|cmd|python|node)/i


function shortPathLabel(rawPath) {
  let s = redactSensitiveText(String(rawPath ?? '').trim())
    .replace(/\\/g, '/')
    .replace(/^file:\/\/\/?/i, '')
    .replace(/:\d+(?:-\d+)?$/, '')
  if (!s) return ''
  s = s.replace(/^~\/+/, '')
  const parts = s.split('/').filter(Boolean)
  while (
    parts.length > 1 &&
    /^(?:~|r[o]ot|home|Users|sdcard|storage|emulated|\d+|workspace|repo|projects)$/i.test(parts[0])
  ) {
    parts.shift()
  }
  if (parts.length === 0) return ''
  if (parts.length <= 2) return parts.join('/')
  return parts.slice(-2).join('/')
}

function parseToolArgsObject(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object') return rawArgs
  if (typeof rawArgs === 'string' && rawArgs.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawArgs)
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }
  return {}
}

/**
 * 从 assistant/message 中提取结构化工具调用信息（名称、目标路径、命令、读写分类）。
 */
export function extractToolCallsInfo(event) {
  if (!event || event.type !== 'assistant/message') return []
  const content = contentOf(event)
  if (!Array.isArray(content)) return []
  const out = []
  for (const part of content) {
    if (!part || (part.type !== 'tool-call' && part.type !== 'tool_use')) continue
    const toolName = String(part.name ?? '').trim() || 'tool'
    const callId = String(part.id ?? part.callId ?? part.toolCallId ?? '').trim()
    const args = parseToolArgsObject(part.input ?? part.arguments)
    const rawPath =
      args.Path ??
      args.path ??
      args.filePath ??
      args.file_path ??
      args.TargetFile ??
      args.AbsolutePath ??
      args.file ??
      ''
    const rawCmd =
      args.CommandLine ?? args.command ?? args.cmd ?? args.script ?? args.Query ?? args.query ?? ''
    const isWrite = WRITE_TOOL_RE.test(toolName)
    const isExec = EXEC_TOOL_RE.test(toolName)
    const isRead = !isWrite && !isExec && READ_TOOL_RE.test(toolName)
    out.push({
      id: callId,
      name: toolName,
      targetPath: typeof rawPath === 'string' ? rawPath.trim() : '',
      shortPath: shortPathLabel(rawPath),
      command:
        typeof rawCmd === 'string'
          ? redactSensitiveText(rawCmd.trim().replace(/\s+/g, ' ')).slice(0, 110)
          : '',
      isWrite,
      isRead,
      isExec,
    })
  }
  return out
}

const BENIGN_ZERO_ERROR_RE = new RegExp(
  [
    `["']?(?:is_?error|has_?error|errors?|error_?count|err_?count|err_?code|errno|err|failed|failing|failures?|fails?|fail_?count|fatal(?:_?count)?)["']?\\s*[:=]\\s*(?:0+(?![0-9.])|false\\b|null\\b|none\\b|""|''|\\[\\s*\\]|\\{\\s*\\})`,
    `\\b0+\\s+(?:failed|failing|failures?|errors?(?:\\(s\\))?|fatal)\\b`,
    `\\b(?:fail|failed|failing|failures?|errors?)\\s+0+(?![0-9.])\\b`,
    `\\b(?:no|without)\\s+(?:errors?|failures?)\\b`,
  ].join('|'),
  'gi'
)
const ERROR_SIGNAL_RE =
  /(?:^|\b)(?:errors?|typeerror|referenceerror|syntaxerror|assertionerror|rangeerror|enoent|eacces|eperm|ebusy|econnrefused|etimedout|exception|traceback|fatal|failed|failing|fail\s+[1-9]\d*|err_assertion|http\s+[45]\d\d|exited with code [1-9]\d*)(?:\b|:)/i
const SUCCESS_SIGNAL_RE =
  /(?:exited with code 0|\bpass(?:ed)?\s+\d+|\bfail(?:ed|ing|ures?)?\s+0+(?![0-9.])\b|\b0+\s+(?:failed|failing|failures?)\b|\b\d+\s+passed\b|\btests?\s+\d+|applied\s+\d+\s+edit|made\s+\d+\s+replacement|created file|files?\s+changed|\[(?:main|master|dev)[^\]]*\s+[0-9a-f]{7,12}\]|packed|tarball)/i
const COMMIT_SHA_RE = /\[[a-zA-Z0-9._/-]+\s+([0-9a-f]{7,12})\]/g
const FILE_PATH_INLINE_RE =
  /(?:^|[\s(`"'[])((?:\/[A-Za-z0-9._-]+){2,}(?:\.[A-Za-z0-9]{1,8})?|(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,8}(?::\d+(?:-\d+)?)?)/g


function looksLikeFileReadOutput(raw) {
  if (/^Showing lines \d+-\d+ of \d+\b/m.test(raw)) return true
  const numberedLines = raw.split(/\r?\n/).filter((l) => /^\s*\d+\s*[:→|]\s/.test(l)).length
  return numberedLines >= 3
}

function isReadOnlyExecCommand(cmd) {
  const rawCmd = String(cmd ?? '').trim()
  if (!rawCmd) return false
  if (/(?:^|\s)(?:sed\s+-i|tee\b|rm\b|mv\b|cp\b)|(?<![2=])>>?(?!&)/.test(rawCmd)) return false
  const segments = rawCmd
    .split(/\s*(?:&&|\|\||;|\|)\s*/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (segments.length === 0) return false
  let hasMeaningful = false
  for (const seg of segments) {
    const cleaned = seg
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s*)*/, '')
      .trim()
    if (!cleaned || /^cd(?:\s+|$)/.test(cleaned)) continue
    hasMeaningful = true
    if (
      !/^(?:cat|head|tail|sed|awk|grep|egrep|fgrep|rg|find|ls|tree|stat|wc|pwd|which|type|file|git\s+(?:status|log|diff|show|branch))\b/.test(
        cleaned
      )
    ) {
      return false
    }
  }
  return hasMeaningful
}

function isLikelySourceCodeLine(line) {
  return (
    /^\s*(?:[A-Za-z0-9._/-]+\.[A-Za-z0-9]{1,8}:\d+(?::\d+)?:|\d+\s*[:→|])\s/.test(line) ||
    /^(?:[+-]{1,3}\s|@@\s)/.test(line) ||
    /^\s*(?:const|let|var|function|async\s+function|export\s+|import\s+|return\b|throw\s+new\b|if\s*\(|else\s+if\s*\(|}\s*catch\b|catch\s*\(|\/\/|\/\*|\*\s|class\s+|def\s+|assert\.|it\s*\(|test\s*\(|describe\s*\()/.test(
      line
    )
  )
}

/**
 * 从 tool/result 正文中提取高价值工程信号（退出码、测试统计、报错首行、写入确认等），
 * 过滤掉冗长源码全文、只读检索命中或大段无关输出，并对凭据与宿主用户目录做脱敏保护。
 */
export function summarizeToolResultSignal(event, callInfo = null, maxChars = 220) {
  const raw = redactSensitiveText(String(extractEventText(event) ?? '').trim())
  if (!raw) return { kind: 'empty', hasError: false, text: '' }

  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)

  const explicitError = Boolean(event?.data?.isError || messageRecordOf(event)?.isError)
  const hasNonZeroExit = /\bCommand exited with code [1-9]\d*\b/i.test(raw)
  const isReadOutput = Boolean(
    callInfo?.isRead ||
      (!callInfo?.isWrite && !hasNonZeroExit && !explicitError && looksLikeFileReadOutput(raw))
  )
  if (isReadOutput) {
    const readFailed =
      explicitError ||
      (!/^Showing lines \d+/i.test(lines[0] || '') &&
        lines.length <= 6 &&
        /^(?:Error:|Encountered error\b|ENOENT\b|EACCES\b|EPERM\b|Failed to read\b|No such file or directory\b)/i.test(
          lines[0] || ''
        ))
    if (!readFailed) {
      return {
        kind: 'read',
        hasError: false,
        text: callInfo?.shortPath || callInfo?.name || '文件',
      }
    }
  }

  if (
    callInfo?.isExec &&
    !explicitError &&
    /\bCommand exited with code 0\b/i.test(raw) &&
    isReadOnlyExecCommand(callInfo.command)
  ) {
    return {
      kind: 'read',
      hasError: false,
      text: callInfo.shortPath || '检索',
    }
  }

  const errorLines = []
  const signalLines = []
  for (const line of lines) {
    if (isLikelySourceCodeLine(line)) continue
    const checkLine = line.replace(BENIGN_ZERO_ERROR_RE, ' ')
    if (ERROR_SIGNAL_RE.test(checkLine)) {
      if (errorLines.length < 2) errorLines.push(line.slice(0, 140))
    } else if (SUCCESS_SIGNAL_RE.test(line)) {
      if (signalLines.length < 3) signalLines.push(line.slice(0, 140))
    }
  }

  const hasError = errorLines.length > 0
  if (hasError) {
    const joined = [...errorLines, ...signalLines.slice(0, 1)].join(' | ')
    return { kind: 'error', hasError: true, text: clampText(joined, maxChars) }
  }

  if (callInfo?.isRead && !hasError) {
    return {
      kind: 'read',
      hasError: false,
      text: callInfo.shortPath || callInfo.name,
    }
  }

  if (signalLines.length > 0) {
    return {
      kind: callInfo?.isWrite ? 'write' : callInfo?.isExec ? 'exec' : 'signal',
      hasError: false,
      text: clampText(signalLines.join(' | '), maxChars),
    }
  }

  if (callInfo?.isWrite) {
    const first = lines[0] ? lines[0].slice(0, 120) : '已写入'
    return { kind: 'write', hasError: false, text: clampText(first, maxChars) }
  }

  if (callInfo?.isExec) {
    const head = lines.slice(0, 2).join(' | ')
    return { kind: 'exec', hasError: false, text: clampText(head, maxChars) }
  }

  return { kind: 'noise', hasError: false, text: '' }
}

/**
 * 扫描整段事件，提取硬工程锚点（改动文件、执行命令、报错首行、git sha），
 * 用于工作台预览、超长抄本中段保底与折后自动补漏核对。
 */
export function extractWorkAnchors(run) {
  const events = Array.isArray(run?.events) ? run.events : []
  const callById = new Map()
  const modifiedFiles = []
  const modifiedSeen = new Set()
  const commands = []
  const cmdSeen = new Set()
  const errors = []
  const errSeen = new Set()
  const commits = []
  const commitSeen = new Set()

  const addFile = (p) => {
    if (!p || isInternalCompanionStatePath(p)) return
    const label = shortPathLabel(p)
    if (!label || modifiedSeen.has(label) || modifiedFiles.length >= 8) return
    modifiedSeen.add(label)
    modifiedFiles.push(label)
  }

  const addCmd = (c) => {
    const s = redactSensitiveText(String(c ?? '').trim()).slice(0, 90)
    if (!s || cmdSeen.has(s) || commands.length >= 4) return
    cmdSeen.add(s)
    commands.push(s)
  }

  const addErr = (e) => {
    const s = redactSensitiveText(String(e ?? '').trim()).slice(0, 120)
    if (!s || errSeen.has(s) || errors.length >= 3) return
    errSeen.add(s)
    errors.push(s)
  }

  const addCommit = (sha) => {
    const s = String(sha ?? '').trim()
    if (!s || commitSeen.has(s) || commits.length >= 4) return
    commitSeen.add(s)
    commits.push(s)
  }

  for (const ev of events) {
    if (!ev) continue
    if (ev.type === 'assistant/message') {
      const calls = extractToolCallsInfo(ev)
      for (const c of calls) {
        if (c.id) callById.set(c.id, c)
        if (c.isWrite && c.targetPath) addFile(c.targetPath)
        if (c.isExec && c.command) addCmd(c.command)
      }
    } else if (ev.type === 'tool/result') {
      const callId = toolResultCallIdOf(ev)
      const callInfo = callId ? callById.get(callId) ?? null : null
      const raw = String(extractEventText(ev) ?? '')
      const sig = summarizeToolResultSignal(ev, callInfo, 160)
      if (sig.kind !== 'read') {
        for (const m of raw.matchAll(COMMIT_SHA_RE)) {
          addCommit(m[1])
        }
      }
      if (sig.hasError && sig.text) {
        addErr(sig.text)
      }
      if (sig.kind === 'write' && !callInfo?.targetPath) {
        for (const m of raw.matchAll(FILE_PATH_INLINE_RE)) {
          if (m[1]) addFile(m[1])
        }
      }
    }
  }

  const hasWorkSignals =
    modifiedFiles.length > 0 || commands.length > 0 || errors.length > 0 || commits.length > 0
  return {
    modifiedFiles,
    commands,
    errors,
    commits,
    hasWorkSignals,
  }
}

/**
 * 折后工程锚点补漏：若模型摘要漏掉了本段修改过的关键文件或报错证据，
 * 自动在正文末尾追加一行精炼的 [工程锚点] 补齐，绝不丢失干活线索。
 */
export function appendMissingWorkAnchors(summaryText, run, rawConfig = {}, maxChars = 900) {
  const config = normalizeConfig(rawConfig)
  if (
    !PRESET.supportProfiles ||
    config.includeToolDigest === false ||
    config.appendMissingAnchors === false ||
    config.compactProfile === 'companion' ||
    run?.kind === 'rollup'
  ) {
    return summaryText
  }

  const anchors = extractWorkAnchors(run)
  if (!anchors.hasWorkSignals) return summaryText

  const lower = String(summaryText ?? '').toLowerCase()
  const missingFiles = anchors.modifiedFiles.filter((f) => {
    const base = f.split('/').pop() || f
    return !lower.includes(f.toLowerCase()) && !lower.includes(base.toLowerCase())
  })
  const missingCommits = anchors.commits.filter((c) => !lower.includes(c.toLowerCase()))
  const needsErrorHint =
    anchors.errors.length > 0 &&
    !/(?:报错|错误|失败|error|fail|exception|修复|修正|已解决|已调通|bug|fixed|resolved)/i.test(
      summaryText
    )

  const extras = []
  if (missingFiles.length > 0) {
    extras.push(`改动文件：${missingFiles.slice(0, 5).join(', ')}`)
  }
  if (missingCommits.length > 0) {
    extras.push(`提交：${missingCommits.slice(0, 3).join(', ')}`)
  }
  if (needsErrorHint) {
    extras.push(`关键报错：${clampText(anchors.errors[0], 90)}`)
  }
  if (extras.length === 0) return summaryText

  const suffix = `- [工程锚点] ${extras.join('；')}`
  const combined = `${String(summaryText).trim()}\n${suffix}`
  if (combined.length <= maxChars) return combined

  // 给工程锚点留出末尾位置，温和截短正文头部
  const bodyBudget = Math.max(120, maxChars - suffix.length - 1)
  return `${clampText(String(summaryText).trim(), bodyBudget)}\n${suffix}`
}

/**
 * 将一段待压缩的历史事件整理成按时间排序的「双轨抄本」（支持 hybrid / work / companion 三档）：
 * - hybrid/work：保留对方原话 + 放宽回复配额 + 工具调用与执行精华（读操作合并、写/命令/报错留证据）；
 * - companion：回归轻陪伴配额，工具返回压成计数占位。
 */

export function hasDialogueContent(events = [], rawConfig = {}) {
  if (!Array.isArray(events)) return false
  const config = normalizeConfig(rawConfig)
  const ignoreSourceKinds = config.ignoreSourceKinds
  for (const event of events) {
    if (!event) continue
    if (event.type === 'user/message') {
      if (isMachineNoiseUserEvent(event)) continue
      if (isWakeUserEvent(event, ignoreSourceKinds)) continue
      if (sanitizeTranscriptText(extractEventText(event)).length > 0) return true
    } else if (event.type === 'assistant/message') {
      if (sanitizeTranscriptText(extractAssistantText(event)).length > 0) return true
    } else if (event.type === 'developer/message') {
      if (isToolUpdateDeveloperEvent(event)) continue
      if (sanitizeTranscriptText(extractEventText(event)).length > 0) return true
    }
  }
  if (PRESET.supportProfiles && config.compactProfile !== 'companion' && config.includeToolDigest !== false) {
    const anchors = extractWorkAnchors({ events })
    if (anchors.hasWorkSignals) return true
  }
  return false
}

