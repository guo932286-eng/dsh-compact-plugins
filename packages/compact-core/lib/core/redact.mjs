// redact.mjs — 敏感凭据/本机路径脱敏、元数据噪音剥离、代码块安全折叠与文本工具

export const METADATA_NOISE_LINE_RE =
  /^\s*(?:Time sampled while preparing\b|Browser time zone for this request\b|Elapsed since the preceding\b|Current runtime context\b|Today's date\b|Current time zone\b)/i

const MEMU_INJECTED_BLOCK_RE =
  /<(memory-(?:context|anchor|freshness|texture|due|anniversary|lexicon|cue|media|guide|working|continuity|recall))(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi

/**
 * 剥离宿主拼进消息正文的元数据噪音行（如 Time sampled / Browser time zone / <system-reminder>），
 * 保留其后的真实对话正文。
 */
export function stripMetadataNoise(raw) {
  let text = String(raw ?? '')
  if (!text.trim()) return ''

  text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '\n')
  // dsh-memu-memory 注入块（<memory-context> / <memory-guide> / <memory-anchor> 等）不进短期摘要
  text = text.replace(MEMU_INJECTED_BLOCK_RE, '\n')
  if (/^\s*<system-reminder>/i.test(text)) {
    return ''
  }

  const keptLines = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (METADATA_NOISE_LINE_RE.test(trimmed)) continue
    if (
      trimmed.includes('available_skills') ||
      trimmed.includes('phone-import-lorebook') ||
      trimmed.includes('phone-check-app-display')
    ) {
      continue
    }
    keptLines.push(trimmed)
  }

  return keptLines.join('\n').trim()
}


function clampText(text, maxChars) {
  const normalized = String(text ?? '').trim()
  if (normalized.length <= maxChars) return normalized
  if (maxChars <= 1) return normalized.slice(0, maxChars)

  const budget = maxChars - 1
  const slice = normalized.slice(0, budget)
  const minCut = Math.floor(budget * 0.72)

  for (let i = slice.length - 1; i >= minCut; i -= 1) {
    const ch = slice[i]
    if (ch === '\n' || ch === '。' || ch === '！' || ch === '？') {
      const candidate = slice.slice(0, ch === '\n' ? i : i + 1).trimEnd()
      if (candidate.length >= minCut) {
        return candidate
      }
    }
  }
  return `${slice.trimEnd()}…`
}

function formatTimePlus8(timeMs) {
  if (typeof timeMs !== 'number' || !Number.isFinite(timeMs) || timeMs <= 0) return ''
  const d = new Date(timeMs + 8 * 3600 * 1000)
  const yyyy = d.getUTCFullYear()
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mi = String(d.getUTCMinutes()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`
}

const FENCE_OPEN_RE = /^[ \t]*```[^\r\n`]*$/
const FENCE_CLOSE_RE = /^[ \t]*```[ \t]*$/
const SINGLELINE_FENCED_LINE_RE = /^([ \t]*```[^\r\n`]+```)([ \t]*)$/

/**
 * 线性 O(n) 围栏代码块替换，彻底避免大量未闭合 ``` 引发正则 O(n²) 回溯。
 */
function replaceFencedCodeBlocks(raw, replacer) {
  const input = String(raw ?? '')
  if (!input.includes('```')) return input
  const lines = input.split('\n')
  // 预扫所有可能的闭合围栏行号，避免无闭合时反复前向扫到末尾（严格 O(n)）
  const closeIndices = []
  for (let k = 0; k < lines.length; k += 1) {
    const c = lines[k].endsWith('\r') ? lines[k].slice(0, -1) : lines[k]
    if (FENCE_CLOSE_RE.test(c)) closeIndices.push(k)
  }
  let closePtr = 0
  const out = []
  let i = 0
  while (i < lines.length) {
    const rawLine = lines[i]
    const hasCr = rawLine.endsWith('\r')
    const cleanLine = hasCr ? rawLine.slice(0, -1) : rawLine
    const singleMatch = cleanLine.match(SINGLELINE_FENCED_LINE_RE)
    if (singleMatch) {
      out.push(`${replacer(singleMatch[1])}${singleMatch[2]}${hasCr ? '\r' : ''}`)
      i += 1
      continue
    }
    if (FENCE_OPEN_RE.test(cleanLine)) {
      while (closePtr < closeIndices.length && closeIndices[closePtr] <= i) {
        closePtr += 1
      }
      if (closePtr < closeIndices.length) {
        const closeIdx = closeIndices[closePtr]
        const block = lines.slice(i, closeIdx + 1).join('\n')
        out.push(replacer(block))
        i = closeIdx + 1
        continue
      }
    }
    out.push(rawLine)
    i += 1
  }
  return out.join('\n')
}

function sanitizeTranscriptText(raw, { preserveCodeHead = false } = {}) {
  let t = stripMetadataNoise(raw)
  if (!t) return ''
  const compactCheck = t.replace(/\s+/g, ' ').trim()
  if (
    compactCheck.includes('"attachmentId"') ||
    compactCheck.includes('"mediaType"') ||
    /^\{.*"type"\s*:/.test(compactCheck)
  ) {
    return '[图片/附件]'
  }
  t = redactSensitiveText(t)
  t = replaceFencedCodeBlocks(t, (block) => {
    const threshold = preserveCodeHead ? 300 : 200
    if (block.length <= threshold) return block
    if (!preserveCodeHead) return '[代码块]'
    const inner = block.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '')
    const lines = inner.split('\n').map((l) => l.trim()).filter(Boolean)
    const first = lines[0] ? lines[0].slice(0, 64) : ''
    return first ? `[代码块(${first}… · ${lines.length}行)]` : `[代码块 · ${lines.length}行]`
  })
  t = t.replace(/\s+/g, ' ').trim()
  return t
}


const HOST_HOME_PREFIX_RE =
  /(^|[\s"'`(=:@])\/(?:r[o]ot|home\/[^/\s"'`):]+|Users\/[^/\s"'`):]+|sdcard|storage\/emulated\/\d+)(?=\/)/g
const WIN_HOME_PREFIX_RE = /\b[A-Za-z]:\\Users\\[^\\\s"'`):]+(?=\\)/g
const FILE_URI_HOME_RE =
  /file:\/\/\/(?:r[o]ot|home\/[^/\s"'`):]+|Users\/[^/\s"'`):]+|sdcard|storage\/emulated\/\d+)(?=\/)/g
const INTERNAL_COMPANION_PATH_RE =
  /(?:^|\/)(?:\.dsh-fish|\.dsh-perch|\.dsh|fishbowl-town|bili-duty|bili-whale|agy-memory|agy-bili|agy-bridge|companion-compact|workfish-compact)(?:\/|$)/i

function isInternalCompanionStatePath(rawPath) {
  const norm = String(rawPath ?? '').trim().replace(/\\/g, '/')
  if (!norm) return false
  return INTERNAL_COMPANION_PATH_RE.test(norm)
}


function redactPemBlocks(input) {
  if (!input.includes('PRIVATE KEY-----')) return input
  let out = ''
  let cursor = 0
  const startRe = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g
  startRe.lastIndex = 0
  let m
  while ((m = startRe.exec(input)) !== null) {
    out += input.slice(cursor, m.index)
    const afterStart = m.index + m[0].length
    const endTagIdx = input.indexOf('-----END ', afterStart)
    if (endTagIdx !== -1 && endTagIdx - afterStart <= 32768) {
      const endClose = input.indexOf('-----', endTagIdx + 9)
      if (endClose !== -1 && endClose - endTagIdx <= 80) {
        out += '[REDACTED_PRIVATE_KEY]'
        cursor = endClose + 5
        startRe.lastIndex = cursor
        continue
      }
    }
    const nl = input.indexOf('\n', afterStart)
    out += '[REDACTED_PRIVATE_KEY]'
    cursor = nl === -1 ? input.length : nl
    startRe.lastIndex = cursor
  }
  out += input.slice(cursor)
  return out
}

const BENIGN_TOKEN_KEY_RE =
  /^(?:max[_-]?token|min[_-]?token|total[_-]?token|input[_-]?token|output[_-]?token|prompt[_-]?token|completion[_-]?token|reasoning[_-]?token|cached[_-]?token|next[_-]?page[_-]?token|page[_-]?token|cancel(?:lation)?[_-]?token|token[_-]?(?:count|limit|budget|usage|length|size|id|index|pos|offset|type))$/i
const BENIGN_SECRET_VAL_RE =
  /^(?:true|false|null|undefined|none|\d+|\[\]|\{\}|\[REDACTED[^\]]*\]|<[^>]+>|\$\{\{[^}]+\}\}|\$[A-Za-z_][A-Za-z0-9_]*|process\.env\.[A-Za-z0-9_]+)$/i
const AUTH_HEADER_RE =
  /(?<![A-Za-z0-9_-])(["']?authorization["']?\s*[:=]\s*["']?)(?:(Basic|Bearer|Digest|Token|ApiKey)\s+([^\s"',;}`&\r\n]{2,})|(?!(?:Basic|Bearer|Digest|Token|ApiKey)(?:\s|$))([^\s"',;}`&\r\n]{3,}))/gi
const URL_CRED_RE =
  /(?<![A-Za-z0-9])([a-zA-Z][a-zA-Z0-9+.-]{0,31}:\/\/[^/\s:@"'`<>]{0,256}:)([^@\s/"'`<>]{1,512})(@)/g
const SECRET_KV_RE =
  /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{0,64}(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?key|signing[_-]?key|auth[_-]?key|credential|sessdata|bili_jct|cookie)[A-Za-z0-9_-]{0,64}|[A-Za-z0-9_-]{0,64}token(?![sS]\b)[A-Za-z0-9_-]{0,64})(["']?\s*[:=]\s*)(?:(["'])([^"'\r\n]{3,})\3|([^\s,;'"`&})\]]{3,}))/gi

const REDACT_CHUNK_LIMIT = 200_000
const REDACT_SAFE_BOUNDARY_LOOKBACK = 4096

function redactSensitiveTextChunk(input) {
  let s = input
  if (s.includes('://')) {
    s = s.replace(URL_CRED_RE, '$1[REDACTED]$3')
  }
  s = s
    .replace(AUTH_HEADER_RE, (_full, prefix, scheme, schemeVal, rawVal) => {
      const val = schemeVal ?? rawVal ?? ''
      if (BENIGN_SECRET_VAL_RE.test(val)) return _full
      return scheme ? `${prefix}${scheme} [REDACTED]` : `${prefix}[REDACTED]`
    })
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[REDACTED]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{35,}\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g, '[REDACTED]')
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{8,}|sk_(?:live|test)_[A-Za-z0-9]{8,}|(?:ghp|gho|ghu|ghs|ghr)[_-][A-Za-z0-9_-]{8,}|github_pat_[A-Za-z0-9_]{12,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|npm_[A-Za-z0-9]{8,}|hf_[A-Za-z0-9]{8,}|fbo[_-][A-Za-z0-9_-]{6,})\b/g,
      '[REDACTED]'
    )
    .replace(SECRET_KV_RE, (full, keyName, sep, quote, quotedVal, bareVal) => {
      if (BENIGN_TOKEN_KEY_RE.test(keyName)) return full
      const val = quotedVal ?? bareVal ?? ''
      if (!val || BENIGN_SECRET_VAL_RE.test(val)) return full
      return quote ? `${keyName}${sep}${quote}[REDACTED]${quote}` : `${keyName}${sep}[REDACTED]`
    })
    .replace(FILE_URI_HOME_RE, 'file://~')
    .replace(HOST_HOME_PREFIX_RE, '$1~')
    .replace(WIN_HOME_PREFIX_RE, '~')
  return s
}

function findSafeChunkBreak(s, pos, targetEnd) {
  if (targetEnd >= s.length) return s.length
  const minPos = Math.max(pos + 1, targetEnd - REDACT_SAFE_BOUNDARY_LOOKBACK)
  const nl = s.lastIndexOf('\n', targetEnd)
  if (nl >= minPos) return nl + 1
  // 无换行超长行：向前回退至空白或 JSON/CSV 分隔符，避免截断跨界 token
  for (let i = targetEnd; i >= minPos; i -= 1) {
    const ch = s[i]
    if (ch === ' ' || ch === '\t' || ch === ',' || ch === ';' || ch === '}' || ch === ']') {
      return i + 1
    }
  }
  return targetEnd
}

export function redactSensitiveText(raw) {
  const initial = String(raw ?? '')
  if (!initial) return ''
  // 先整串线性脱敏 PEM 块（O(n) indexOf，跨任意 200KB 边界绝不漏泄）
  const s = redactPemBlocks(initial)
  if (s.length <= REDACT_CHUNK_LIMIT) {
    return redactSensitiveTextChunk(s)
  }
  const out = []
  let pos = 0
  while (pos < s.length) {
    const end = findSafeChunkBreak(s, pos, Math.min(pos + REDACT_CHUNK_LIMIT, s.length))
    out.push(redactSensitiveTextChunk(s.slice(pos, end)))
    pos = end
  }
  const joined = out.join('')
  // 若超长无分隔符行在硬切边界仍有极小概率拆断 token，对每个切点前后 512B 窗口复扫一次
  if (out.length > 1) {
    let cursor = 0
    let result = joined
    let offsetDelta = 0
    for (let k = 0; k < out.length - 1; k += 1) {
      cursor += out[k].length
      const center = cursor + offsetDelta
      const wStart = Math.max(0, center - 512)
      const wEnd = Math.min(result.length, center + 512)
      const slice = result.slice(wStart, wEnd)
      const cleaned = redactSensitiveTextChunk(slice)
      if (cleaned !== slice) {
        result = result.slice(0, wStart) + cleaned + result.slice(wEnd)
        offsetDelta += cleaned.length - slice.length
      }
    }
    return result
  }
  return joined
}


export {
  HOST_HOME_PREFIX_RE,
  WIN_HOME_PREFIX_RE,
  FILE_URI_HOME_RE,
  INTERNAL_COMPANION_PATH_RE,
  clampText,
  formatTimePlus8,
  replaceFencedCodeBlocks,
  sanitizeTranscriptText,
  isInternalCompanionStatePath,
}
