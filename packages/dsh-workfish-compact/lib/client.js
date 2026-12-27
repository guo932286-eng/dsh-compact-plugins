;(function boot() {
  const UI_PRESET = /*__COMPACT_UI_PRESET__*/ {
    "ns": "dsh-workfish-compact",
    "apiPrefix": "/workfish-compact/api",
    "styleId": "dsh-workfish-compact-style",
    "dismissKey": "dwc_dismissed_update_ver",
    "sectionName": "WorkfishCompactSection",
    "sectionLabel": "工具鱼记忆压缩",
    "order": 13,
    "title": "工具鱼记忆压缩 · 干活+陪伴双轨工作台",
    "subtitle": "同时兼顾日常原话与工程干活：提取工具改动/报错精华、折后自动补齐漏掉的改动文件锚点、支持按 seq/关键词只读回查原话与旧摘要二级合拢。",
    "manualInstallCmd": "dsh plugin --profile web add ./dsh-workfish-compact-<版本>.tgz",
    "defaultThresholdChars": 70000,
    "supportProfiles": true
  }
  const loader = typeof window !== 'undefined' ? window.__ModuleLoader__ : null
  if (!loader || typeof loader.load !== 'function') return

  loader.load({
    id: UI_PRESET.ns,
    factory: (require) => {
      const module = { exports: {} }
      const exports = module.exports
      Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

      const React = require('react')
      const { createElement: h, useCallback, useEffect, useMemo, useRef, useState } = React

      const NS = UI_PRESET.ns
      const API = UI_PRESET.apiPrefix
      const STYLE_ID = UI_PRESET.styleId
      const SUPPORT_PROFILES = Boolean(UI_PRESET.supportProfiles)

      const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v)
      const rangeKey = (r) => r.startSeq + '-' + r.endSeq

      function ensureStyle() {
        if (typeof document === 'undefined' || !document.head) return
        if (document.getElementById(STYLE_ID)) return
        const el = document.createElement('style')
        el.id = STYLE_ID
        el.textContent = [
          '.dcc{--dcc-bg:#fff;--dcc-fg:#1c1f24;--dcc-muted:#6b7280;--dcc-line:#e5e7eb;--dcc-soft:#f6f7f9;--dcc-accent:#2f6fed;--dcc-warn:#b45309;--dcc-bad:#c0392b;--dcc-good:#137a4b;color:var(--dcc-fg);font-size:14px;line-height:1.5;display:flex;flex-direction:column;gap:12px;max-width:900px;padding:4px 2px 28px}',
          '@media (prefers-color-scheme:dark){.dcc{--dcc-bg:#191c21;--dcc-fg:#e7e9ee;--dcc-muted:#9aa2b1;--dcc-line:#2c313a;--dcc-soft:#21262d;--dcc-accent:#7aa2ff;--dcc-warn:#f0b35b;--dcc-bad:#ff8a80;--dcc-good:#6fd6a3}}',
          '.dcc-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}',
          '.dcc-title{font-size:16px;font-weight:600}',
          '.dcc-sub{color:var(--dcc-muted);font-size:12px;margin:0}',
          '.dcc-card{background:var(--dcc-bg);border:1px solid var(--dcc-line);border-radius:12px;padding:14px 16px;box-shadow:0 1px 2px rgba(16,24,40,.04);display:flex;flex-direction:column;gap:10px}',
          '.dcc-card h3{margin:0;font-size:13px;font-weight:600;color:var(--dcc-muted);letter-spacing:.02em}',
          '.dcc-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
          '.dcc-between{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
          '.dcc-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(195px,1fr));gap:10px}',
          '.dcc-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px}',
          '.dcc-stat{border:1px solid var(--dcc-line);background:var(--dcc-soft);border-radius:10px;padding:8px 10px}',
          '.dcc-stat-k{font-size:11px;color:var(--dcc-muted)}',
          '.dcc-stat-v{font-size:14px;font-weight:600;margin-top:2px}',
          '.dcc-field{display:flex;flex-direction:column;gap:4px}',
          '.dcc-field label{font-size:12px;color:var(--dcc-muted);font-weight:500}',
          '.dcc-input,.dcc-select,.dcc-textarea{width:100%;box-sizing:border-box;border:1px solid var(--dcc-line);background:var(--dcc-soft);color:var(--dcc-fg);border-radius:8px;padding:7px 10px;font:inherit;font-size:13px}',
          '.dcc-textarea{min-height:110px;resize:vertical;line-height:1.45}',
          '.dcc-btn{border:1px solid var(--dcc-line);background:var(--dcc-soft);color:var(--dcc-fg);border-radius:8px;padding:6px 12px;font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}',
          '.dcc-btn:hover:not(:disabled){border-color:var(--dcc-accent)}',
          '.dcc-btn.primary{background:var(--dcc-accent);border-color:var(--dcc-accent);color:#fff}',
          '.dcc-btn.warn{color:var(--dcc-warn);border-color:rgba(180,83,9,.45)}',
          '.dcc-btn.danger{color:var(--dcc-bad);border-color:rgba(192,57,43,.4)}',
          '.dcc-btn:disabled{opacity:.55;cursor:not-allowed}',
          '.dcc-btn.sm{padding:4px 9px;font-size:12px}',
          '.dcc-btn.on{border-color:var(--dcc-accent);color:var(--dcc-accent);font-weight:600}',
          '.dcc-link-btn{display:inline-flex;align-items:center;gap:4px;text-decoration:none}',
          '.dcc-pill{display:inline-flex;align-items:center;gap:6px;font-size:12px;border:1px solid var(--dcc-line);background:var(--dcc-soft);border-radius:999px;padding:3px 10px}',
          '.dcc-pill.good{color:var(--dcc-good);border-color:rgba(19,122,75,.4)}',
          '.dcc-pill.warn{color:var(--dcc-warn);border-color:rgba(180,83,9,.4)}',
          '.dcc-pill.bad{color:var(--dcc-bad);border-color:rgba(192,57,43,.4)}',
          '.dcc-list{display:flex;flex-direction:column;gap:8px;max-height:340px;overflow:auto}',
          '.dcc-item{display:flex;align-items:center;justify-content:space-between;gap:10px;border:1px solid var(--dcc-line);background:var(--dcc-soft);border-radius:10px;padding:9px 11px}',
          '.dcc-item.selected{border-color:var(--dcc-accent);box-shadow:0 0 0 1px var(--dcc-accent) inset}',
          '.dcc-item-main{min-width:0;flex:1 1 auto}',
          '.dcc-item-title{font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
          '.dcc-item-meta{font-size:12px;color:var(--dcc-muted);word-break:break-all}',
          '.dcc-run{border:1px solid var(--dcc-line);background:var(--dcc-soft);border-radius:10px;padding:9px 11px;display:flex;gap:10px;align-items:flex-start;cursor:pointer}',
          '.dcc-run.checked{border-color:var(--dcc-accent);background:var(--dcc-bg)}',
          '.dcc-run input[type="checkbox"]{margin-top:3px;flex:0 0 auto}',
          '.dcc-run-body{min-width:0;flex:1 1 auto;display:flex;flex-direction:column;gap:4px}',
          '.dcc-quote{font-size:12px;color:var(--dcc-fg);margin:0;padding-left:8px;border-left:2px solid var(--dcc-line);word-break:break-word}',
          '.dcc-quote.muted{color:var(--dcc-muted)}',
          '.dcc-banner{border:1px solid var(--dcc-line);background:var(--dcc-soft);border-radius:10px;padding:9px 12px;font-size:12.5px}',
          '.dcc-banner.warn{border-color:rgba(180,83,9,.45);color:var(--dcc-warn);background:rgba(180,83,9,.07)}',
          '.dcc-banner.good{border-color:rgba(19,122,75,.45);color:var(--dcc-good);background:rgba(19,122,75,.07)}',
          '.dcc-confirm{border:1px dashed var(--dcc-warn);border-radius:10px;padding:10px 12px;display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap;background:rgba(180,83,9,.07)}',
          '.dcc-pre{margin:0;padding:10px;border:1px solid var(--dcc-line);border-radius:8px;background:var(--dcc-soft);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:1.45;white-space:pre-wrap;word-break:break-word;max-height:240px;overflow:auto}',
          '.dcc-note{font-size:12.5px;margin:0}',
          '.dcc-note.ok{color:var(--dcc-good)}',
          '.dcc-note.bad{color:var(--dcc-bad)}',
          '.dcc-field.muted{opacity:.58}',
          '.dcc-tabs{display:flex;gap:6px;flex-wrap:wrap;border-bottom:1px solid var(--dcc-line);padding-bottom:8px}',
          '.dcc-tab{border:1px solid var(--dcc-line);background:var(--dcc-soft);color:var(--dcc-fg);border-radius:8px;padding:6px 12px;font:inherit;font-size:13px;cursor:pointer;display:inline-flex;align-items:center;gap:6px}',
          '.dcc-tab.on{background:var(--dcc-accent);border-color:var(--dcc-accent);color:#fff;font-weight:600}',
          '.dcc-pill.purple{color:#6d28d9;border-color:rgba(109,40,217,.35)}',
          '.dcc-pill.lock{color:var(--dcc-muted);border-style:dashed}',
          '.dcc-mode-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:8px}',
          '.dcc-mode-box{border:1px solid var(--dcc-line);background:var(--dcc-soft);border-radius:10px;padding:10px 12px;cursor:pointer;text-align:left;color:var(--dcc-fg);font:inherit;display:flex;flex-direction:column;gap:4px}',
          '.dcc-mode-box.on{border-color:var(--dcc-accent);background:var(--dcc-bg);box-shadow:0 0 0 1px var(--dcc-accent) inset}',
          '.dcc-turn-list{display:flex;flex-direction:column;gap:8px;max-height:460px;overflow:auto}',
          '.dcc-turn{border:1px solid var(--dcc-line);background:var(--dcc-soft);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:7px}',
          '.dcc-turn-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}',
          '.dcc-node{border:1px solid var(--dcc-line);background:var(--dcc-bg);border-radius:8px;padding:7px 9px;display:flex;gap:8px;align-items:flex-start;cursor:pointer}',
          '.dcc-node.checked{border-color:var(--dcc-accent);box-shadow:0 0 0 1px var(--dcc-accent) inset}',
          '.dcc-node.locked{opacity:.68;cursor:not-allowed;background:var(--dcc-soft)}',
          '.dcc-node input[type="checkbox"]{margin-top:3px;flex:0 0 auto}',
          '.dcc-thought{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px;color:var(--dcc-muted);background:var(--dcc-soft);border:1px dashed var(--dcc-line);border-radius:6px;padding:5px 7px;word-break:break-word}',
          '.dcc-update-banner{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:12px 14px;border-radius:10px;border:1px solid rgba(217,119,6,.45);background:rgba(217,119,6,.10)}',
          '.dcc-update-banner-main{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1}',
          '.dcc-update-banner-title{font-size:13.5px;font-weight:600;color:var(--dcc-fg)}',
          '.dcc-update-banner-sub{font-size:12px;color:var(--dcc-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
          '@media (prefers-color-scheme:dark){.dcc-pill.purple{color:#c4b5fd;border-color:rgba(196,181,253,.35)}}',
          '.dcc-adv{border:1px solid var(--dcc-line);border-radius:10px;padding:8px 12px;background:var(--dcc-soft)}',
          '.dcc-adv > summary{cursor:pointer;font-size:12.5px;font-weight:600;color:var(--dcc-fg);user-select:none}',
          '@media (max-width:640px){.dcc-item{flex-direction:column;align-items:flex-start}.dcc-grid{grid-template-columns:1fr}.dcc-mode-grid{grid-template-columns:1fr}.dcc-stats{grid-template-columns:repeat(2,minmax(0,1fr))}}',
        ].join('\n')
        document.head.appendChild(el)
      }

      async function http(method, path, body) {
        const init = {
          method,
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
        }
        if (body !== undefined) init.body = JSON.stringify(body)
        const res = await globalThis.fetch(API + path, init)
        let json = null
        try {
          json = await res.json()
        } catch {
          json = null
        }
        if (!res.ok || !isObj(json) || json.ok !== true) {
          const error = new Error((isObj(json) && json.error) || 'HTTP ' + res.status)
          error.status = res.status
          error.code = isObj(json) ? json.code : ''
          throw error
        }
        return json.data
      }

      function matchBadgeText(s) {
        switch (s.matchReason) {
          case 'bound_session':
            return '已手动绑定'
          case 'auto_detected':
            return '自动识别 (' + (s.matchSources || []).join(', ') + ')'
          case 'matched_workdir':
            return '工作区目录命中'
          case 'mode_all':
            return '全部会话模式'
          case 'excluded':
            return '已排除'
          case 'ephemeral_town_session':
            return '临时小镇已跳过'
          default:
            return '未纳入'
        }
      }

      function runKindLabel(run) {
        if (run.kind === 'rollup') return '二级合拢'
        if (run.kind === 'coalesce') return '摘要合并'
        if (run.kind === 'scrub') return '噪音清洗'
        if (run.isNoiseOnly || run.isProcessOnly) return '纯过程/唤醒'
        return '对话摘要'
      }

      function optInt(str) {
        const t = String(str ?? '').trim()
        if (!t) return undefined
        const n = Number(t)
        return Number.isFinite(n) ? Math.floor(n) : undefined
      }

      function riskPillClass(level) {
        if (level === 'high') return 'bad'
        if (level === 'medium') return 'warn'
        if (level === 'info') return 'purple'
        if (level === 'lock') return 'lock'
        return ''
      }

      function riskBadgePrefix(code) {
        if (code === 'empty_assistant') return '🔴 '
        if (code === 'reasoning_loop' || code === 'text_loop') return '🟠 '
        if (code === 'tool_error' || code === 'large_tool_payload') return '🟡 '
        if (code === 'tombstone') return '🟣 '
        if (code === 'protected') return '🔒 '
        return ''
      }

      const REACT_MAJOR = parseInt(String(React?.version || "18").split(".")[0], 10) || 18
      function inertProps(disabled) {
        if (!disabled) return {}
        return REACT_MAJOR >= 19 ? { inert: true } : { inert: "" }
      }

      function CommaListInput({ value, onChange, className, placeholder, disabled }) {
        const [localText, setLocalText] = useState(String(value ?? ""))
        const focusedRef = useRef(false)
        useEffect(() => {
          if (!focusedRef.current) {
            setLocalText(String(value ?? ""))
          }
        }, [value])
        return h("input", {
          className: className || "dcc-input",
          placeholder,
          disabled,
          value: localText,
          onFocus: () => {
            focusedRef.current = true
          },
          onBlur: () => {
            focusedRef.current = false
            onChange?.(localText)
          },
          onChange: (e) => {
            const next = e.target.value
            setLocalText(next)
            onChange?.(next)
          },
        })
      }

      function WorkfishCompactSection() {
        ensureStyle()
        const [data, setData] = useState(null)
        const [busy, setBusy] = useState('')
        const [err, setErr] = useState('')
        const [note, setNote] = useState('')
        const [workdirInput, setWorkdirInput] = useState('')
        const [sessionSearch, setSessionSearch] = useState('')
        const [sessionFilter, setSessionFilter] = useState('all')
        const [draft, setDraft] = useState(null)

        // 工作台状态
        const [selectedSid, setSelectedSid] = useState('')
        const [inspectData, setInspectData] = useState(null)
        const [wbKeepTurns, setWbKeepTurns] = useState('')
        const [wbSeqStart, setWbSeqStart] = useState('')
        const [wbSeqEnd, setWbSeqEnd] = useState('')
        const [wbModeLlm, setWbModeLlm] = useState('follow')
        const [checkedMap, setCheckedMap] = useState({})
        const [previewData, setPreviewData] = useState(null)
        const [compactReceipt, setCompactReceipt] = useState(null)
        const [confirmCompact, setConfirmCompact] = useState(false)
        const [showSummaries, setShowSummaries] = useState(false)
        const [expandedSummarySeq, setExpandedSummarySeq] = useState(null)
        const [recallData, setRecallData] = useState(null)
        const [recallQuery, setRecallQuery] = useState('')
        const [recallIncludeTools, setRecallIncludeTools] = useState(false)

        // 尾巴筛查 / 防循环排毒状态
        const [wbTab, setWbTab] = useState('compact')
        const [tailData, setTailData] = useState(null)
        const [tailTurnsLimit, setTailTurnsLimit] = useState('20')
        const [tailNewestFirst, setTailNewestFirst] = useState(true)
        const [tailCheckedSeqs, setTailCheckedSeqs] = useState({})
        const [pruneMode, setPruneMode] = useState('drop')
        const [pruneCompactLlm, setPruneCompactLlm] = useState('follow')
        const [prunePreviewData, setPrunePreviewData] = useState(null)
        const [confirmPrune, setConfirmPrune] = useState(false)
        const [pruneReceipt, setPruneReceipt] = useState(null)

        // 冷归档减重状态
        const [archiveData, setArchiveData] = useState(null)
        const [archiveQuery, setArchiveQuery] = useState('')
        const [archiveMaxBatches, setArchiveMaxBatches] = useState('3')
        const [archiveModeLlm, setArchiveModeLlm] = useState('follow')
        const [archivePreviewData, setArchivePreviewData] = useState(null)
        const [confirmArchive, setConfirmArchive] = useState(false)
        const [archiveReceipt, setArchiveReceipt] = useState(null)
        const [expandedArchiveId, setExpandedArchiveId] = useState('')
        const [archiveReadData, setArchiveReadData] = useState(null)

        // 日志与自检状态
        const [showLogs, setShowLogs] = useState(false)
        const [logData, setLogData] = useState(null)
        const [confirmClearLog, setConfirmClearLog] = useState(false)
        const [selfCheckData, setSelfCheckData] = useState(null)

        // 插件自更新与手动下载状态
        const DISMISS_KEY = UI_PRESET.dismissKey
        const [updateData, setUpdateData] = useState(null)
        const [showUpdateCard, setShowUpdateCard] = useState(false)
        const [updateBusy, setUpdateBusy] = useState('')
        const [confirmInstallUpdate, setConfirmInstallUpdate] = useState(false)
        const [updateNote, setUpdateNote] = useState('')
        const [updateErr, setUpdateErr] = useState('')
        const [dismissedUpdateVer, setDismissedUpdateVer] = useState(() => {
          try {
            return String(globalThis.localStorage?.getItem(DISMISS_KEY) || '')
          } catch {
            return ''
          }
        })

        const dismissUpdateVersion = (ver) => {
          const v = String(ver || '').trim()
          setDismissedUpdateVer(v)
          try {
            if (v) globalThis.localStorage?.setItem(DISMISS_KEY, v)
            else globalThis.localStorage?.removeItem(DISMISS_KEY)
          } catch {}
        }

        const alive = useRef(true)
        const workbenchRef = useRef(null)
        useEffect(() => {
          alive.current = true
          return () => {
            alive.current = false
          }
        }, [])

        const syncDraft = useCallback((nextData) => {
          const cfg = nextData?.config
          if (!cfg) return
          setDraft({
            compactProfile: cfg.compactProfile || 'hybrid',
            includeToolDigest: cfg.includeToolDigest !== false,
            appendMissingAnchors: cfg.appendMissingAnchors !== false,
            observationMaskingEnabled: cfg.observationMaskingEnabled === true,
            phoneSkillsStripEnabled: cfg.phoneSkillsStripEnabled !== false,
            thresholdChars: String(cfg.thresholdChars ?? UI_PRESET.defaultThresholdChars),
            thresholdContextPercent: String(cfg.thresholdContextPercent ?? 18),
            contextPercentGraceTurns: String(cfg.contextPercentGraceTurns ?? 15),
            curatePolicy: cfg.curatePolicy ?? 'auto',
            curateMode: cfg.curateMode ?? 'auto',
            curateScheduleEnabled: cfg.curateScheduleEnabled === true,
            curateWindowStart: cfg.curateWindowStart ?? '03:00',
            curateWindowEnd: cfg.curateWindowEnd ?? '05:00',
            curateIdleMinutes: String(cfg.curateIdleMinutes ?? 30),
            curateCooldownHours: String(cfg.curateCooldownHours ?? 24),
            curateMaxPins: String(cfg.curateMaxPins ?? 6),
            curateMaxPinPercent: String(cfg.curateMaxPinPercent ?? 20),
            curateMaxRewritesPerPass: String(cfg.curateMaxRewritesPerPass ?? 3),
            keepRecentTurns: String(cfg.keepRecentTurns ?? 8),
            maxSummaryChars: String(cfg.maxSummaryChars ?? 4000),
            replyMaxChars: String(cfg.replyMaxChars ?? 300),
            replySentenceLimit: String(cfg.replySentenceLimit ?? 2),
            assistantName: cfg.assistantName ?? '',
            userName: cfg.userName ?? '',
            useLlm: cfg.useLlm !== false,
            summarizationProvider: cfg.summarizationProvider ?? '',
            summarizationModel: cfg.summarizationModel ?? '',
            maxRunsPerTurn: String(cfg.maxRunsPerTurn ?? 2),
            minBatchChars: String(cfg.minBatchChars ?? 24000),
            minBatchTurns: String(cfg.minBatchTurns ?? 6),
            llmTimeoutMs: String(cfg.llmTimeoutMs ?? 45000),
            rollupEnabled: cfg.rollupEnabled !== false,
            rollupMinTombstones: String(cfg.rollupMinTombstones ?? 12),
            rollupKeepRecentTombstones: String(cfg.rollupKeepRecentTombstones ?? 8),
            rollupBatchSize: String(cfg.rollupBatchSize ?? 8),
            rollupMaxSummaryChars: String(cfg.rollupMaxSummaryChars ?? 5000),
            coldArchiveEnabled: cfg.coldArchiveEnabled === true,
            coldArchiveTriggerChars: String(cfg.coldArchiveTriggerChars ?? 150000),
            coldArchiveKeepRecent: String(cfg.coldArchiveKeepRecent ?? 16),
            coldArchiveBatchSize: String(cfg.coldArchiveBatchSize ?? 20),
            coldArchiveMaxImpressionChars: String(cfg.coldArchiveMaxImpressionChars ?? 500),
            coldArchiveDir: cfg.coldArchiveDir ?? '',
            ignoreSourceKinds: Array.isArray(cfg.ignoreSourceKinds)
              ? cfg.ignoreSourceKinds.join(', ')
              : '',
            debug: cfg.debug === true,
            summaryPrompt: cfg.summaryPrompt ?? '',
          })
          setWbKeepTurns((prev) => (prev === '' ? String(cfg.keepRecentTurns ?? 8) : prev))
        }, [])

        const applyInspection = useCallback((nextInspect) => {
          setInspectData(nextInspect)
          const nextChecked = {}
          const runs = Array.isArray(nextInspect?.candidateRuns) ? nextInspect.candidateRuns : []
          for (const run of runs) {
            nextChecked[rangeKey(run)] = true
          }
          setCheckedMap(nextChecked)
        }, [])

        const loadTailSession = useCallback(
          async (sid, turnsOverride) => {
            if (!sid) return
            setBusy('tail')
            setErr('')
            setPrunePreviewData(null)
            setConfirmPrune(false)
            try {
              const params = new URLSearchParams()
              params.set('sessionId', sid)
              const tVal =
                turnsOverride !== undefined ? turnsOverride : optInt(tailTurnsLimit) || 20
              params.set('turns', String(tVal))
              const res = await http('GET', '/session/tail?' + params.toString())
              if (!alive.current) return
              setTailData(res)
            } catch (e) {
              if (alive.current) setErr(String(e?.message || e || '尾巴筛查读取失败'))
            } finally {
              if (alive.current) setBusy('')
            }
          },
          [tailTurnsLimit]
        )

        const inspectSession = useCallback(
          async (sid, overrides = {}) => {
            if (!sid) return
            setBusy('inspect')
            setErr('')
            setPreviewData(null)
            setConfirmCompact(false)
            setPrunePreviewData(null)
            setConfirmPrune(false)
            try {
              const params = new URLSearchParams()
              params.set('sessionId', sid)
              const keepVal =
                overrides.keepTurns !== undefined ? overrides.keepTurns : optInt(wbKeepTurns)
              const startVal =
                overrides.seqStart !== undefined ? overrides.seqStart : optInt(wbSeqStart)
              const endVal = overrides.seqEnd !== undefined ? overrides.seqEnd : optInt(wbSeqEnd)
              if (keepVal !== undefined) params.set('keepRecentTurns', String(keepVal))
              if (startVal !== undefined) params.set('seqStart', String(startVal))
              if (endVal !== undefined) params.set('seqEnd', String(endVal))
              const tailParams = new URLSearchParams()
              tailParams.set('sessionId', sid)
              tailParams.set('turns', String(optInt(tailTurnsLimit) || 20))
              if (keepVal !== undefined) tailParams.set('keepRecentTurns', String(keepVal))
              const [res, tailRes] = await Promise.all([
                http('GET', '/session/inspect?' + params.toString()),
                http('GET', '/session/tail?' + tailParams.toString()),
              ])
              if (!alive.current) return
              applyInspection(res)
              setTailData(tailRes)
            } catch (e) {
              if (alive.current) setErr(String(e?.message || e || '会话检视失败'))
            } finally {
              if (alive.current) setBusy('')
            }
          },
          [applyInspection, wbKeepTurns, wbSeqStart, wbSeqEnd, tailTurnsLimit]
        )

        const refresh = useCallback(async () => {
          setBusy('load')
          setErr('')
          try {
            const [next, upd] = await Promise.all([
              http('GET', '/status'),
              http('GET', '/update/status').catch(() => null),
            ])
            if (!alive.current) return
            setData(next)
            if (upd) setUpdateData(upd)
            syncDraft(next)
            const list = Array.isArray(next?.sessions) ? next.sessions : []
            if (!selectedSid && list.length > 0) {
              const firstSid = list[0].sessionId
              setSelectedSid(firstSid)
              setWbKeepTurns(String(next?.config?.keepRecentTurns ?? 8))
              const [ins, tailRes] = await Promise.all([
                http('GET', '/session/inspect?sessionId=' + encodeURIComponent(firstSid)),
                http(
                  'GET',
                  '/session/tail?sessionId=' +
                    encodeURIComponent(firstSid) +
                    '&turns=' +
                    encodeURIComponent(tailTurnsLimit || '20')
                ),
              ])
              if (alive.current) {
                applyInspection(ins)
                setTailData(tailRes)
              }
            }
          } catch (e) {
            if (alive.current) setErr(String(e?.message || e || '加载失败'))
          } finally {
            if (alive.current) setBusy('')
          }
        }, [applyInspection, selectedSid, syncDraft, tailTurnsLimit])

        useEffect(() => {
          refresh()
          // 打开设置页时自动静默检查更新（后端 24h 缓存，不阻塞首屏、失败不打扰）
          http('POST', '/update/check', { silent: true })
            .then((res) => {
              if (alive.current && res) setUpdateData(res)
            })
            .catch(() => {})
        }, []) // eslint-disable-line react-hooks/exhaustive-deps

        useEffect(() => {
          const phase = updateData?.phase
          if (phase !== 'downloading' && phase !== 'installing') return undefined
          const timer = setInterval(async () => {
            try {
              const st = await http('GET', '/update/status')
              if (!alive.current) return
              setUpdateData(st)
              if (st?.phase === 'prepared' && st?.note) setUpdateNote(st.note)
              if (st?.phase === 'installed_restart_required' && st?.note) setUpdateNote(st.note)
              if (st?.phase === 'failed' && st?.error) setUpdateErr(st.error)
            } catch {
              // 宿主重启期间短暂断连属正常现象
            }
          }, 1000)
          return () => clearInterval(timer)
        }, [updateData?.phase])

        const handleCheckUpdate = async () => {
          dismissUpdateVersion('')
          setShowUpdateCard(true)
          setUpdateBusy('check')
          setUpdateErr('')
          setUpdateNote('')
          setConfirmInstallUpdate(false)
          try {
            const res = await http('POST', '/update/check', { force: true })
            if (!alive.current) return
            setUpdateData(res)
            const ck = res?.checkResult || res?.lastCheck
            if (ck && ck.ok === false) {
              setUpdateErr(ck.error || '检查更新失败，可直接点击下方手动下载链接')
            } else if (ck?.hasUpdate) {
              setUpdateNote(
                '发现新版本 v' + ck.latestVersion + '（来源：' + (ck.source || '官方 Release') + '）'
              )
            } else if (ck?.latestVersion) {
              setUpdateNote('当前已是最新版本（v' + (res.currentVersion || ck.latestVersion) + '）')
            }
          } catch (e) {
            if (alive.current) setUpdateErr(String(e?.message || e || '检查更新失败'))
          } finally {
            if (alive.current) setUpdateBusy('')
          }
        }

        const handleDownloadUpdate = async () => {
          const ver = updateData?.lastCheck?.latestVersion || ''
          if (!ver) return
          setUpdateBusy('download')
          setUpdateErr('')
          setUpdateNote('')
          setConfirmInstallUpdate(false)
          try {
            const res = await http('POST', '/update/download', { version: ver })
            if (!alive.current) return
            setUpdateData(res)
            setUpdateNote('已开始从官方源下载并校验 v' + ver + '…')
          } catch (e) {
            if (alive.current) setUpdateErr(String(e?.message || e || '开始下载失败'))
          } finally {
            if (alive.current) setUpdateBusy('')
          }
        }

        const handleInstallUpdate = async () => {
          const ver = updateData?.targetVersion || updateData?.lastCheck?.latestVersion || ''
          if (!ver) return
          setUpdateBusy('install')
          setUpdateErr('')
          setUpdateNote('')
          try {
            const res = await http('POST', '/update/install', { version: ver, confirm: true })
            if (!alive.current) return
            setUpdateData(res)
            setConfirmInstallUpdate(false)
            setUpdateNote(res?.install?.note || res?.note || '升级安装已启动')
          } catch (e) {
            if (alive.current) setUpdateErr(String(e?.message || e || '升级安装失败'))
          } finally {
            if (alive.current) setUpdateBusy('')
          }
        }

        const handleCopyInstallCmd = async () => {
          const cmd = updateData?.manualLinks?.manualInstallCmd || ''
          if (!cmd) return
          try {
            if (globalThis.navigator?.clipboard?.writeText) {
              await globalThis.navigator.clipboard.writeText(cmd)
              setUpdateNote('已复制手动安装命令：' + cmd)
              return
            }
          } catch {
            // 降级提示
          }
          setUpdateNote('请手动复制执行：' + cmd)
        }

        const runAction = async (label, path, body, okMsg) => {
          setBusy(label)
          setErr('')
          setNote('')
          try {
            const next = await http('POST', path, body)
            if (!alive.current) return
            setData(next)
            syncDraft(next)
            if (okMsg) setNote(okMsg)
          } catch (e) {
            if (alive.current) setErr(String(e?.message || e || '操作失败'))
          } finally {
            if (alive.current) setBusy('')
          }
        }

        const loadArchives = useCallback(async (sid, q = '') => {
          if (!sid) return
          setBusy('archive-load')
          setErr('')
          try {
            const qs =
              '?sessionId=' +
              encodeURIComponent(sid) +
              (q ? '&query=' + encodeURIComponent(q) : '')
            const res = await http('GET', '/session/archives' + qs)
            if (alive.current) setArchiveData(res)
          } catch (e) {
            if (alive.current) setErr(String(e?.message || e || '冷归档列表读取失败'))
          } finally {
            if (alive.current) setBusy('')
          }
        }, [])

        const handlePreviewArchive = async () => {
          if (!selectedSid) return
          setBusy('archive-preview')
          setErr('')
          setNote('')
          setConfirmArchive(false)
          setArchiveReceipt(null)
          try {
            const body = {
              sessionId: selectedSid,
              dryRun: true,
              maxBatches: Math.max(1, Number(archiveMaxBatches) || 3),
            }
            if (archiveModeLlm === 'local') body.useLlm = false
            else if (archiveModeLlm === 'llm') body.useLlm = true
            const res = await http('POST', '/session/archive', body)
            if (alive.current) setArchivePreviewData(res)
          } catch (e) {
            if (alive.current) setErr(String(e?.message || e || '预览冷归档失败'))
          } finally {
            if (alive.current) setBusy('')
          }
        }

        const handleExecuteArchive = async () => {
          if (!selectedSid) return
          setBusy('archive-exec')
          setErr('')
          setNote('')
          try {
            const body = {
              sessionId: selectedSid,
              dryRun: false,
              confirm: true,
              maxBatches: Math.max(1, Number(archiveMaxBatches) || 3),
            }
            if (archiveModeLlm === 'local') body.useLlm = false
            else if (archiveModeLlm === 'llm') body.useLlm = true
            const res = await http('POST', '/session/archive', body)
            if (!alive.current) return
            setConfirmArchive(false)
            setArchivePreviewData(null)
            setArchiveReceipt(res.result || null)
            if (res.inspection) applyInspection(res.inspection)
            if (res.status) setData(res.status)
            await loadArchives(selectedSid, archiveQuery)
            setNote(
              '冷归档减重完成：已外存 ' +
                (res.result?.count || 0) +
                ' 批历史摘要，释放约 ' +
                Number(res.result?.releasedChars || 0).toLocaleString() +
                ' 字上下文。'
            )
          } catch (e) {
            if (alive.current) setErr(String(e?.message || e || '执行冷归档减重失败'))
          } finally {
            if (alive.current) setBusy('')
          }
        }

        const handleReadArchive = async (archiveId) => {
          if (!selectedSid || !archiveId) return
          if (expandedArchiveId === archiveId && archiveReadData?.archiveId === archiveId) {
            setExpandedArchiveId('')
            return
          }
          setExpandedArchiveId(archiveId)
          setArchiveReadData(null)
          try {
            const res = await http(
              'GET',
              '/session/archive/read?sessionId=' +
                encodeURIComponent(selectedSid) +
                '&archiveId=' +
                encodeURIComponent(archiveId)
            )
            if (alive.current) setArchiveReadData(res)
          } catch (e) {
            if (alive.current) setErr(String(e?.message || e || '读取冷归档原文失败'))
          }
        }

        const selectAndInspect = async (sid, targetTab) => {
          if (targetTab === 'tail' || targetTab === 'compact' || targetTab === 'archive') {
            setWbTab(targetTab)
          }
          setSelectedSid(sid)
          setCompactReceipt(null)
          setPreviewData(null)
          setRecallData(null)
          setConfirmCompact(false)
          setTailCheckedSeqs({})
          setPrunePreviewData(null)
          setConfirmPrune(false)
          setPruneReceipt(null)
          setArchiveData(null)
          setArchivePreviewData(null)
          setConfirmArchive(false)
          setArchiveReceipt(null)
          setExpandedArchiveId('')
          setArchiveReadData(null)
          if (targetTab === 'archive' || wbTab === 'archive') {
            loadArchives(sid, '')
          }
          if (sid) {
            await inspectSession(sid)
            try {
              workbenchRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
            } catch {
              // ignore
            }
          } else {
            setInspectData(null)
            setTailData(null)
          }
        }

        const runRecall = async ({ startSeq, endSeq, query, includeTools } = {}) => {
          if (!selectedSid) return
          setBusy('recall')
          setErr('')
          try {
            const qs = ['sessionId=' + encodeURIComponent(selectedSid)]
            if (Number.isFinite(startSeq) && Number.isFinite(endSeq)) {
              qs.push('startSeq=' + startSeq, 'endSeq=' + endSeq)
            } else if (typeof query === 'string' && query.trim()) {
              qs.push('query=' + encodeURIComponent(query.trim()))
            }
            if (includeTools) qs.push('includeTools=true')
            const res = await http('GET', '/session/recall?' + qs.join('&'))
            if (alive.current) setRecallData(res)
          } catch (e) {
            if (alive.current) setErr(String(e?.message || e || '回查原话失败'))
          } finally {
            if (alive.current) setBusy('')
          }
        }

        const cfg = data?.config || {}
        const auto = data?.autoDetected || {}
        const sessions = Array.isArray(data?.sessions) ? data.sessions : []

        const filteredSessions = useMemo(() => {
          const q = sessionSearch.trim().toLowerCase()
          return sessions.filter((s) => {
            if (sessionFilter === 'matched' && !s.matched) return false
            if (sessionFilter === 'unmatched' && s.matched) return false
            if (!q) return true
            const hay = [s.title, s.sessionId, s.alias, s.cwd, s.model, s.provider]
              .filter(Boolean)
              .join(' ')
              .toLowerCase()
            return hay.includes(q)
          })
        }, [sessions, sessionSearch, sessionFilter])

        const candidateRuns = Array.isArray(inspectData?.candidateRuns)
          ? inspectData.candidateRuns
          : []
        const selectedRuns = useMemo(
          () => candidateRuns.filter((r) => Boolean(checkedMap[rangeKey(r)])),
          [candidateRuns, checkedMap]
        )
        const selectedRawChars = useMemo(
          () => selectedRuns.reduce((sum, r) => sum + Number(r.rawChars || 0), 0),
          [selectedRuns]
        )

        const tailTurns = Array.isArray(tailData?.turns) ? tailData.turns : []
        const tailNodeBySeq = useMemo(() => {
          const map = {}
          for (const t of tailTurns) {
            for (const n of t.nodes || []) {
              map[n.seq] = n
            }
          }
          return map
        }, [tailTurns])

        const displayedTailTurns = useMemo(
          () => (tailNewestFirst ? [...tailTurns].reverse() : tailTurns),
          [tailTurns, tailNewestFirst]
        )

        const selectedTailSeqs = useMemo(() => {
          const out = []
          for (const [k, v] of Object.entries(tailCheckedSeqs)) {
            if (!v) continue
            const seq = Number(k)
            const node = tailNodeBySeq[seq]
            if (node && node.deletable) out.push(seq)
          }
          return out.sort((a, b) => a - b)
        }, [tailCheckedSeqs, tailNodeBySeq])

        const selectedTailStats = useMemo(() => {
          let textChars = 0
          let reasoningChars = 0
          for (const seq of selectedTailSeqs) {
            const node = tailNodeBySeq[seq]
            if (!node) continue
            textChars += Number(node.textChars || 0)
            reasoningChars += Number(node.reasoningChars || 0)
          }
          return { count: selectedTailSeqs.length, textChars, reasoningChars }
        }, [selectedTailSeqs, tailNodeBySeq])

        const toggleTailSeqs = (seqs, forceVal) => {
          const expanded = new Set()
          for (const s of seqs) {
            const node = tailNodeBySeq[s]
            if (!node || !node.deletable) continue
            expanded.add(s)
            for (const ps of node.pairSeqs || []) {
              const pn = tailNodeBySeq[ps]
              if (pn && pn.deletable) expanded.add(ps)
            }
          }
          if (expanded.size === 0) return
          setTailCheckedSeqs((prev) => {
            const next = { ...prev }
            const targetState =
              forceVal !== undefined ? forceVal : ![...expanded].every((s) => Boolean(prev[s]))
            for (const s of expanded) {
              next[s] = targetState
            }
            return next
          })
          setPrunePreviewData(null)
          setConfirmPrune(false)
        }

        const buildPrunePayload = (extra = {}) => {
          const useLlm =
            pruneCompactLlm === 'llm' ? true : pruneCompactLlm === 'local' ? false : undefined
          return {
            sessionId: selectedSid,
            seqs: selectedTailSeqs,
            mode: pruneMode,
            turns: optInt(tailTurnsLimit) || 20,
            ...(pruneMode === 'compact' && useLlm !== undefined ? { useLlm } : {}),
            ...extra,
          }
        }

        const handlePrunePreview = async (openConfirmAfter = false) => {
          if (!selectedSid || selectedTailSeqs.length === 0) return null
          setBusy('prune-preview')
          setErr('')
          setNote('')
          setPruneReceipt(null)
          try {
            const res = await http('POST', '/session/prune', buildPrunePayload({ dryRun: true }))
            if (!alive.current) return null
            setPrunePreviewData(res)
            if (openConfirmAfter) setConfirmPrune(true)
            return res
          } catch (e) {
            if (alive.current) setErr(String(e?.message || e || '排毒预览失败'))
            return null
          } finally {
            if (alive.current) setBusy('')
          }
        }

        const handlePruneExecute = async () => {
          if (!selectedSid || selectedTailSeqs.length === 0) return
          setBusy('prune')
          setErr('')
          setNote('')
          try {
            const res = await http(
              'POST',
              '/session/prune',
              buildPrunePayload({ dryRun: false, confirm: true })
            )
            if (!alive.current) return
            setConfirmPrune(false)
            setPrunePreviewData(null)
            setTailCheckedSeqs({})
            setPruneReceipt(res.result)
            if (res.tail) setTailData(res.tail)
            if (res.inspection) applyInspection(res.inspection)
            if (res.status) {
              setData(res.status)
              syncDraft(res.status)
            }
            if (res.result?.executed) {
              setNote(
                (res.result.mode === 'compact' ? '已强压选中尾巴并写入 ' : '已彻底移除 ') +
                  (res.result.prunedNodes || 0) +
                  ' 个节点（仅作用模型上下文，聊天记录原件已完整保留）'
              )
            } else {
              setNote('本次未写入：' + (res.result?.reason || '表面状态已变化'))
            }
          } catch (e) {
            if (alive.current) setErr(String(e?.message || e || '执行尾巴排毒失败'))
          } finally {
            if (alive.current) setBusy('')
          }
        }

        const buildWorkbenchPayload = (extra = {}) => {
          const useLlm =
            wbModeLlm === 'llm' ? true : wbModeLlm === 'local' ? false : undefined
          return {
            sessionId: selectedSid,
            selectedRanges: selectedRuns.map((r) => ({
              startSeq: r.startSeq,
              endSeq: r.endSeq,
            })),
            keepRecentTurns: optInt(wbKeepTurns),
            seqStart: optInt(wbSeqStart),
            seqEnd: optInt(wbSeqEnd),
            ...(useLlm !== undefined ? { useLlm } : {}),
            ...extra,
          }
        }

        const handlePreview = async () => {
          if (!selectedSid || selectedRuns.length === 0) return
          setBusy('preview')
          setErr('')
          setNote('')
          setCompactReceipt(null)
          try {
            const res = await http('POST', '/session/preview', buildWorkbenchPayload())
            if (!alive.current) return
            setPreviewData(res)
          } catch (e) {
            if (alive.current) setErr(String(e?.message || e || '预览生成失败'))
          } finally {
            if (alive.current) setBusy('')
          }
        }

        const handleCompactExecute = async () => {
          if (!selectedSid || selectedRuns.length === 0) return
          setBusy('compact')
          setErr('')
          setNote('')
          try {
            const res = await http(
              'POST',
              '/session/compact',
              buildWorkbenchPayload({ force: true, confirm: true })
            )
            if (!alive.current) return
            setConfirmCompact(false)
            setPreviewData(null)
            setCompactReceipt(res.result)
            if (res.inspection) applyInspection(res.inspection)
            if (res.status) {
              setData(res.status)
              syncDraft(res.status)
            }
            if (res.result?.executed) {
              setNote('已写入 ' + (res.result.count || 0) + ' 条短期记忆摘要到该会话')
            } else {
              setNote('本次未写入：' + (res.result?.reason || '无需折叠'))
            }
          } catch (e) {
            if (alive.current) setErr(String(e?.message || e || '执行压缩失败'))
          } finally {
            if (alive.current) setBusy('')
          }
        }

        const loadLogs = async () => {
          setBusy('logs')
          setErr('')
          try {
            const res = await http('GET', '/logs')
            if (alive.current) setLogData(res)
          } catch (e) {
            if (alive.current) setErr(String(e?.message || e || '读取日志失败'))
          } finally {
            if (alive.current) setBusy('')
          }
        }

        const clearLogs = async () => {
          setBusy('clear-logs')
          setErr('')
          try {
            await http('POST', '/logs/clear', { confirm: true })
            if (!alive.current) return
            setConfirmClearLog(false)
            setLogData((prev) => ({ ...(prev || {}), lines: [] }))
            setNote('已清空调试日志')
          } catch (e) {
            if (alive.current) setErr(String(e?.message || e || '清空日志失败'))
          } finally {
            if (alive.current) setBusy('')
          }
        }

        const runSelfCheckUi = async () => {
          setBusy('self-check')
          setErr('')
          setNote('')
          try {
            const res = await http('GET', '/self-check')
            if (!alive.current) return
            setSelfCheckData(res)
            setNote(res?.summary || (res?.ok ? '自检通过' : '自检完成，请查看异常项'))
          } catch (e) {
            if (alive.current) setErr(String(e?.message || e || '运行自检失败'))
          } finally {
            if (alive.current) setBusy('')
          }
        }

        const m = inspectData?.metrics || null
        const existingSummaries = Array.isArray(inspectData?.existingSummaries)
          ? inspectData.existingSummaries
          : []
        const isAutoOn = cfg.autoCompact !== false
        const isMasterOn = cfg.enabled !== false

        const updLinks = updateData?.manualLinks || {
          giteeReleasesUrl: 'https://gitee.com/guo-yuxuan123456/dsh-compact-plugins/releases',
          githubReleasesUrl: 'https://github.com/guo932286-eng/dsh-compact-plugins/releases',
          giteeTagUrl: 'https://gitee.com/guo-yuxuan123456/dsh-compact-plugins/releases',
          githubTagUrl: 'https://github.com/guo932286-eng/dsh-compact-plugins/releases',
          giteeDownloadUrl: '',
          githubDownloadUrl: '',
          manualInstallCmd: UI_PRESET.manualInstallCmd,
        }
        const updCheck = updateData?.lastCheck || null
        const updPhase = updateData?.phase || 'idle'
        const updHasNew = Boolean(updCheck?.ok && updCheck?.hasUpdate)
        const updVisible = showUpdateCard
        const updBannerVisible =
          updHasNew && !updVisible && dismissedUpdateVer !== String(updCheck?.latestVersion || '')
        const updFirstNoteLine = String(updCheck?.releaseNotes || '')
          .split(/\r?\n/)
          .map((l) => l.trim().replace(/^[#*\-\s]+/, ''))
          .find((l) => l.length > 0 && !l.startsWith('http')) || ''

        return h('div', { className: 'dcc' }, [
          h('div', { className: 'dcc-head', key: 'head' }, [
            h('div', { key: 't' }, [
              h('div', { className: 'dcc-row', key: 'ht' }, [
                h('div', { className: 'dcc-title', key: 'h' }, UI_PRESET.title),
                updateData?.currentVersion
                  ? h(
                      'span',
                      {
                        className: 'dcc-pill ' + (updHasNew ? 'warn' : ''),
                        key: 'ver',
                      },
                      updHasNew
                        ? 'v' + updateData.currentVersion + ' → 新版 v' + updCheck.latestVersion
                        : 'v' + updateData.currentVersion
                    )
                  : null,
              ]),
              h(
                'p',
                { className: 'dcc-sub', key: 's' },
                UI_PRESET.subtitle
              ),
            ]),
            h('div', { className: 'dcc-row', key: 'head-acts' }, [
              h(
                'button',
                {
                  key: 'upd-chk',
                  type: 'button',
                  className: 'dcc-btn sm ' + (updHasNew ? 'primary' : ''),
                  disabled: Boolean(updateBusy),
                  onClick: handleCheckUpdate,
                },
                updateBusy === 'check' ? '检查中…' : '检查更新'
              ),
              h(
                'a',
                {
                  key: 'upd-man',
                  className: 'dcc-btn sm dcc-link-btn',
                  href: updLinks.giteeTagUrl || updLinks.giteeReleasesUrl,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                  title: '打开 Gitee 国内免梯子发行版页面手动下载',
                },
                '手动下载 ↗'
              ),
              h(
                'button',
                {
                  key: 'upd-tog',
                  type: 'button',
                  className: 'dcc-btn sm',
                  onClick: () => setShowUpdateCard((v) => !v),
                },
                updVisible ? '收起升级' : '版本/升级'
              ),
              h(
                'button',
                {
                  key: 'ref',
                  type: 'button',
                  className: 'dcc-btn sm',
                  disabled: Boolean(busy),
                  onClick: refresh,
                },
                busy === 'load' ? '刷新中…' : '刷新全局状态'
              ),
            ]),
          ]),

          updBannerVisible
            ? h('div', { className: 'dcc-update-banner', key: 'update-banner' }, [
                h('div', { className: 'dcc-update-banner-main', key: 'bm' }, [
                  h(
                    'div',
                    { className: 'dcc-update-banner-title', key: 'bt' },
                    '发现新版本 v' +
                      updCheck.latestVersion +
                      '（当前 v' +
                      (updateData?.currentVersion || '?') +
                      ' · 来源：' +
                      (updCheck.source || '官方 Release') +
                      '）'
                  ),
                  updFirstNoteLine
                    ? h('div', { className: 'dcc-update-banner-sub', key: 'bs' }, updFirstNoteLine)
                    : null,
                ]),
                h('div', { className: 'dcc-row', key: 'ba' }, [
                  h(
                    'button',
                    {
                      key: 'b-go',
                      type: 'button',
                      className: 'dcc-btn sm primary',
                      onClick: () => setShowUpdateCard(true),
                    },
                    '查看并升级'
                  ),
                  h(
                    'a',
                    {
                      key: 'b-dl',
                      className: 'dcc-btn sm dcc-link-btn',
                      href: updLinks.giteeTagUrl || updLinks.giteeReleasesUrl,
                      target: '_blank',
                      rel: 'noopener noreferrer',
                    },
                    '手动下载 ↗'
                  ),
                  h(
                    'button',
                    {
                      key: 'b-ign',
                      type: 'button',
                      className: 'dcc-btn sm',
                      onClick: () => dismissUpdateVersion(updCheck.latestVersion),
                    },
                    '忽略此版本'
                  ),
                ]),
              ])
            : null,

          updVisible
            ? h('div', { className: 'dcc-card', key: 'update-card' }, [
                h('div', { className: 'dcc-between', key: 'uh' }, [
                  h('h3', { key: 't' }, '插件版本、在线升级与手动跳转下载'),
                  h('div', { className: 'dcc-row', key: 'pills' }, [
                    h(
                      'span',
                      { className: 'dcc-pill', key: 'cur' },
                      '当前版本：v' + (updateData?.currentVersion || '未知')
                    ),
                    updCheck?.ok && updCheck?.latestVersion
                      ? h(
                          'span',
                          {
                            className: 'dcc-pill ' + (updHasNew ? 'warn' : 'good'),
                            key: 'lat',
                          },
                          updHasNew
                            ? '最新：v' + updCheck.latestVersion + '（可升级）'
                            : '已是最新（v' + updCheck.latestVersion + '）'
                        )
                      : null,
                    updateData?.installMode
                      ? h(
                          'span',
                          { className: 'dcc-pill', key: 'mode' },
                          updateData.installMode === 'windows-auto-restart'
                            ? 'Windows 一键重启升级'
                            : updateData.installMode === 'posix-inplace'
                              ? '在线安装（装完需重启）'
                              : '仅手动安装模式'
                        )
                      : null,
                  ]),
                ]),

                updateData?.installReason
                  ? h('p', { className: 'dcc-sub', key: 'reason' }, updateData.installReason)
                  : null,

                h('div', { className: 'dcc-row', key: 'acts' }, [
                  h(
                    'button',
                    {
                      key: 'chk2',
                      type: 'button',
                      className: 'dcc-btn sm',
                      disabled: Boolean(updateBusy) || updPhase === 'downloading' || updPhase === 'installing',
                      onClick: handleCheckUpdate,
                    },
                    updateBusy === 'check' ? '检查中…' : '检查最新版本'
                  ),
                  updCheck?.ok && updCheck?.latestVersion
                    ? h(
                        'button',
                        {
                          key: 'dl',
                          type: 'button',
                          className: 'dcc-btn sm ' + (updHasNew && updPhase !== 'prepared' ? 'primary' : ''),
                          disabled:
                            Boolean(updateBusy) ||
                            updPhase === 'downloading' ||
                            updPhase === 'installing',
                          onClick: handleDownloadUpdate,
                        },
                        updPhase === 'downloading'
                          ? '下载校验中…' +
                              (updateData?.total > 0
                                ? ' (' + Math.min(100, Math.round((updateData.bytes * 100) / updateData.total)) + '%)'
                                : updateData?.bytes > 0
                                  ? ' (' + Math.round(updateData.bytes / 1024) + ' KB)'
                                  : '')
                          : updPhase === 'prepared' && updateData?.targetVersion === updCheck.latestVersion
                            ? '重新下载 v' + updCheck.latestVersion
                            : '下载并校验 v' + updCheck.latestVersion
                      )
                    : null,
                  updPhase === 'prepared' && updateData?.canInstall
                    ? h(
                        'button',
                        {
                          key: 'inst',
                          type: 'button',
                          className: 'dcc-btn sm primary',
                          disabled: Boolean(updateBusy),
                          onClick: () => setConfirmInstallUpdate(true),
                        },
                        '一键安装升级 v' + updateData.targetVersion
                      )
                    : null,
                ]),

                confirmInstallUpdate && updPhase === 'prepared'
                  ? h('div', { className: 'dcc-confirm', key: 'inst-cf' }, [
                      h(
                        'div',
                        { key: 'txt', style: { fontSize: '12.5px' } },
                        updateData?.installMode === 'windows-auto-restart'
                          ? '确认升级到 v' +
                              updateData.targetVersion +
                              '？将自动关闭当前 DSH、安装已通过校验的新包并在完成后重新启动（若失败会自动回滚旧版）。'
                          : '确认升级到 v' +
                              updateData.targetVersion +
                              '？将更新当前 profile 中的已校验插件包（失败自动回滚），完成后请重启 DSH 生效。'
                      ),
                      h('div', { className: 'dcc-row', key: 'btns' }, [
                        h(
                          'button',
                          {
                            key: 'ok',
                            type: 'button',
                            className: 'dcc-btn sm primary',
                            disabled: Boolean(updateBusy),
                            onClick: handleInstallUpdate,
                          },
                          updateBusy === 'install' ? '正在启动安装…' : '确认立即升级'
                        ),
                        h(
                          'button',
                          {
                            key: 'cancel',
                            type: 'button',
                            className: 'dcc-btn sm',
                            disabled: Boolean(updateBusy),
                            onClick: () => setConfirmInstallUpdate(false),
                          },
                          '取消'
                        ),
                      ]),
                    ])
                  : null,

                updPhase === 'prepared'
                  ? h(
                      'div',
                      { className: 'dcc-banner good', key: 'prep' },
                      '✅ v' +
                        updateData.targetVersion +
                        ' 已下载并校验通过（来源：' +
                        (updateData.source || '官方源') +
                        (updateData.sha256Verified ? ' · SHA256 + 解包双校验通过' : ' · 解包结构校验通过') +
                        '）。' +
                        (updateData.canInstall
                          ? ' 点击上方「一键安装升级」即可完成更新。'
                          : ' 当前环境不支持原地自动替换，已存至 ' + (updateData.file || 'updates 目录') + '，可手动执行安装命令。')
                    )
                  : null,

                updPhase === 'installing' || updPhase === 'installed_restart_required'
                  ? h(
                      'div',
                      {
                        className:
                          'dcc-banner ' + (updPhase === 'installed_restart_required' ? 'good' : 'warn'),
                        key: 'inst-st',
                      },
                      updateData?.note || '正在执行升级安装…'
                    )
                  : null,

                updateNote ? h('p', { className: 'dcc-note ok', key: 'unote' }, updateNote) : null,
                updateErr || (updPhase === 'failed' && updateData?.error)
                  ? h(
                      'p',
                      { className: 'dcc-note bad', key: 'uerr' },
                      updateErr || updateData?.error
                    )
                  : null,

                // 手动跳转下载区（始终显示）
                h('div', { className: 'dcc-banner', key: 'manual-box' }, [
                  h(
                    'div',
                    { className: 'dcc-sub', key: 'ml', style: { marginBottom: '6px' } },
                    '手动跳转下载（若网络受限、处于开发版或想手动留存 .tgz 包，可直接跳转下载后运行安装命令）：'
                  ),
                  h('div', { className: 'dcc-row', key: 'mlinks' }, [
                    h(
                      'a',
                      {
                        key: 'gitee-page',
                        className: 'dcc-btn sm dcc-link-btn',
                        href: updLinks.giteeTagUrl || updLinks.giteeReleasesUrl,
                        target: '_blank',
                        rel: 'noopener noreferrer',
                      },
                      'Gitee 发行版（国内免梯子）↗'
                    ),
                    h(
                      'a',
                      {
                        key: 'github-page',
                        className: 'dcc-btn sm dcc-link-btn',
                        href: updLinks.githubTagUrl || updLinks.githubReleasesUrl,
                        target: '_blank',
                        rel: 'noopener noreferrer',
                      },
                      'GitHub Releases ↗'
                    ),
                    updLinks.giteeDownloadUrl
                      ? h(
                          'a',
                          {
                            key: 'gitee-tgz',
                            className: 'dcc-btn sm on dcc-link-btn',
                            href: updLinks.giteeDownloadUrl,
                            target: '_blank',
                            rel: 'noopener noreferrer',
                          },
                          '直链下载 .tgz（Gitee）↗'
                        )
                      : null,
                    updLinks.githubDownloadUrl
                      ? h(
                          'a',
                          {
                            key: 'github-tgz',
                            className: 'dcc-btn sm dcc-link-btn',
                            href: updLinks.githubDownloadUrl,
                            target: '_blank',
                            rel: 'noopener noreferrer',
                          },
                          '直链下载 .tgz（GitHub）↗'
                        )
                      : null,
                    updLinks.manualInstallCmd
                      ? h(
                          'button',
                          {
                            key: 'copy-cmd',
                            type: 'button',
                            className: 'dcc-btn sm',
                            onClick: handleCopyInstallCmd,
                          },
                          '复制安装命令'
                        )
                      : null,
                  ]),
                  updLinks.manualInstallCmd
                    ? h(
                        'div',
                        {
                          key: 'mcmd',
                          className: 'dcc-item-meta',
                          style: { marginTop: '6px', fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace' },
                        },
                        '手动安装命令：' + updLinks.manualInstallCmd
                      )
                    : null,
                ]),

                updCheck?.releaseNotes
                  ? h('details', { key: 'rnotes' }, [
                      h(
                        'summary',
                        { style: { cursor: 'pointer', fontSize: '12px', color: 'var(--dcc-muted)' } },
                        '查看最新发行版更新说明（' + (updCheck.releaseTag || 'v' + updCheck.latestVersion) + '）'
                      ),
                      h('pre', { className: 'dcc-pre', style: { marginTop: '6px' } }, updCheck.releaseNotes),
                    ])
                  : null,

                updateData?.lastLog
                  ? h('details', { key: 'ulog' }, [
                      h(
                        'summary',
                        { style: { cursor: 'pointer', fontSize: '12px', color: 'var(--dcc-muted)' } },
                        '查看最近一次升级脚本日志'
                      ),
                      h('pre', { className: 'dcc-pre', style: { marginTop: '6px' } }, updateData.lastLog),
                    ])
                  : null,
              ])
            : null,

          // 1. 总开关、自动触发开关与匹配策略
          h('div', { className: 'dcc-card', key: 'strategy' }, [
            h('h3', { key: 'h3' }, '1. 总开关、自动触发与匹配策略'),
            h('div', { className: 'dcc-row', key: 'toggles' }, [
              h(
                'button',
                {
                  key: 'en',
                  type: 'button',
                  className: 'dcc-btn ' + (isMasterOn ? 'primary' : ''),
                  disabled: Boolean(busy),
                  onClick: () =>
                    runAction(
                      'toggle',
                      '/config',
                      { enabled: !isMasterOn },
                      isMasterOn ? '已停用记忆压缩总开关' : '已开启记忆压缩总开关'
                    ),
                },
                isMasterOn ? '总开关：已开启' : '总开关：已停用'
              ),
              h(
                'button',
                {
                  key: 'auto',
                  type: 'button',
                  className: 'dcc-btn ' + (isAutoOn ? 'on' : 'warn'),
                  disabled: Boolean(busy),
                  onClick: () =>
                    runAction(
                      'toggle-auto',
                      '/config',
                      { autoCompact: !isAutoOn },
                      isAutoOn
                        ? '已关闭后台自动压缩（切为纯手动操作模式）'
                        : '已开启对话结束后的后台自动压缩'
                    ),
                },
                isAutoOn
                  ? '后台自动压缩：已开启（对话结束自动折叠）'
                  : '后台自动压缩：已关闭（仅手动操作）'
              ),
              h(
                'button',
                {
                  key: 'ad',
                  type: 'button',
                  className: 'dcc-btn',
                  disabled: Boolean(busy),
                  onClick: () =>
                    runAction(
                      'detect',
                      '/config',
                      { autoDetectPlugins: !(cfg.autoDetectPlugins !== false) },
                      '已更新自动识别设置'
                    ),
                },
                '自动识别养鱼插件：' + (cfg.autoDetectPlugins !== false ? '开' : '关')
              ),
              SUPPORT_PROFILES
                ? h('div', { className: 'dcc-field', key: 'prof', style: { minWidth: '215px' } }, [
                    h(
                      'select',
                      {
                        className: 'dcc-select',
                        value: cfg.compactProfile || 'hybrid',
                        disabled: Boolean(busy),
                        onChange: (e) =>
                          runAction(
                            'profile',
                            '/config',
                            { compactProfile: e.target.value },
                            '已切换压缩风格档位'
                          ),
                      },
                      [
                        h('option', { value: 'hybrid', key: 'hy' }, '风格：干活+陪伴双轨（推荐）'),
                        h('option', { value: 'work', key: 'wk' }, '风格：偏工程干活（判决/文件/报错）'),
                        h('option', { value: 'companion', key: 'cp' }, '风格：偏日常陪伴（纯原话优先）'),
                      ]
                    ),
                  ])
                : null,
              h(
                'button',
                {
                  key: 'btn-anchored',
                  type: 'button',
                  className: 'dcc-btn ' + (cfg.anchoredSummaryEnabled === true ? 'primary' : ''),
                  disabled: Boolean(busy),
                  title: '五段式增量锚定摘要（work 档默认开，hybrid/companion 默认关）',
                  onClick: () =>
                    runAction(
                      'anchored',
                      '/config',
                      { anchoredSummaryEnabled: !(cfg.anchoredSummaryEnabled === true) },
                      '已更新五段式锚定摘要开关'
                    ),
                },
                '五段式锚定摘要：' + (cfg.anchoredSummaryEnabled === true ? '开' : '关')
              ),
              h('div', { className: 'dcc-field', key: 'mode', style: { minWidth: '215px' } }, [
                h(
                  'select',
                  {
                    className: 'dcc-select',
                    value: cfg.targetMode || 'auto',
                    disabled: Boolean(busy),
                    onChange: (e) =>
                      runAction(
                        'mode',
                        '/config',
                        { targetMode: e.target.value },
                        '已切换匹配模式'
                      ),
                  },
                  [
                    h('option', { value: 'auto', key: 'auto' }, '自动识别陪伴插件 + 手动绑定'),
                    h('option', { value: 'manual', key: 'manual' }, '仅手动绑定的会话与目录'),
                    h('option', { value: 'all', key: 'all' }, '全部会话（自动跳过小镇临时房）'),
                  ]
                ),
              ]),
            ]),
            !isAutoOn
              ? h(
                  'div',
                  { className: 'dcc-banner warn', key: 'manual-tip' },
                  '当前处于「纯手动操作模式」：任何对话结束都不会在后台自动触发压缩；你可以完全依靠下方「3. 会话检视与选区压缩工作台」或在当前对话里主动触发。'
                )
              : null,
            h('div', { className: 'dcc-row', key: 'auto-summary' }, [
              h(
                'span',
                { className: 'dcc-pill ' + ((auto.dshFish?.length || 0) > 0 ? 'good' : ''), key: 'f' },
                'dsh-fish：' + (auto.dshFish?.length || 0)
              ),
              h(
                'span',
                { className: 'dcc-pill ' + ((auto.dafeiyuLife?.length || 0) > 0 ? 'good' : ''), key: 'd' },
                'dafeiyu-life：' + (auto.dafeiyuLife?.length || 0)
              ),
              h(
                'span',
                { className: 'dcc-pill ' + ((auto.biliWhale?.length || 0) > 0 ? 'good' : ''), key: 'w' },
                'bili-whale：' + (auto.biliWhale?.length || 0)
              ),
              h(
                'span',
                { className: 'dcc-pill ' + ((auto.dshPerch?.length || 0) > 0 ? 'good' : ''), key: 'p' },
                'dsh-perch：' + (auto.dshPerch?.length || 0)
              ),
            ]),
            data?.configPath
              ? h('p', { className: 'dcc-sub', key: 'cfgp' }, '配置文件：' + data.configPath)
              : null,
          ]),

          // 2. 会话列表与工作区目录管理
          h('div', { className: 'dcc-card', key: 'bindings' }, [
            h('h3', { key: 'h3' }, '2. 会话列表与工作区目录管理'),
            h('div', { className: 'dcc-row', key: 'wd-add' }, [
              h('input', {
                key: 'wd-in',
                className: 'dcc-input',
                style: { flex: '1 1 240px' },
                placeholder: '输入工作区目录路径（该目录下所有对话自动开启压缩）',
                value: workdirInput,
                onChange: (e) => setWorkdirInput(e.target.value),
              }),
              h(
                'button',
                {
                  key: 'wd-btn',
                  type: 'button',
                  className: 'dcc-btn',
                  disabled: Boolean(busy) || !workdirInput.trim(),
                  onClick: () => {
                    const dir = workdirInput.trim()
                    setWorkdirInput('')
                    runAction('wd-add', '/workdir', { op: 'add', workdir: dir }, '已添加绑定目录')
                  },
                },
                '绑定目录'
              ),
            ]),
            Array.isArray(cfg.workdirs) && cfg.workdirs.length > 0
              ? h(
                  'div',
                  { className: 'dcc-row', key: 'wd-list' },
                  cfg.workdirs.map((dir) =>
                    h('span', { className: 'dcc-pill good', key: dir }, [
                      h('span', { key: 't' }, dir),
                      h(
                        'button',
                        {
                          key: 'rm',
                          type: 'button',
                          className: 'dcc-btn sm danger',
                          disabled: Boolean(busy),
                          onClick: () =>
                            runAction('wd-rm', '/workdir', { op: 'remove', workdir: dir }, '已移除目录'),
                        },
                        '移除'
                      ),
                    ])
                  )
                )
              : h('p', { className: 'dcc-sub', key: 'wd-empty' }, '暂未绑定固定工作区目录。'),

            h('div', { className: 'dcc-between', key: 's-filter' }, [
              h('input', {
                key: 'q',
                className: 'dcc-input',
                style: { flex: '1 1 220px', maxWidth: '380px' },
                placeholder: '搜索会话标题 / ID / 目录 / 模型…',
                value: sessionSearch,
                onChange: (e) => setSessionSearch(e.target.value),
              }),
              h('div', { className: 'dcc-row', key: 'tabs' }, [
                ['all', '全部 (' + sessions.length + ')'],
                ['matched', '已纳入'],
                ['unmatched', '未纳入'],
              ].map(([key, label]) =>
                h(
                  'button',
                  {
                    key,
                    type: 'button',
                    className: 'dcc-btn sm ' + (sessionFilter === key ? 'on' : ''),
                    onClick: () => setSessionFilter(key),
                  },
                  label
                )
              )),
            ]),

            filteredSessions.length === 0
              ? h(
                  'p',
                  { className: 'dcc-sub', key: 'no-s' },
                  data?.listError
                    ? '会话列表读取失败：' + data.listError
                    : sessions.length === 0
                      ? '当前暂无未归档会话。'
                      : '没有符合筛选条件的会话。'
                )
              : h(
                  'div',
                  { className: 'dcc-list', key: 's-list' },
                  filteredSessions.map((s) =>
                    h(
                      'div',
                      {
                        className: 'dcc-item ' + (selectedSid === s.sessionId ? 'selected' : ''),
                        key: s.sessionId,
                      },
                      [
                        h('div', { className: 'dcc-item-main', key: 'm' }, [
                          h(
                            'div',
                            { className: 'dcc-item-title', key: 'tt' },
                            (s.title || '未命名会话') + ' (' + s.alias + ')'
                          ),
                          h(
                            'div',
                            { className: 'dcc-item-meta', key: 'mt' },
                            [s.model || s.provider, s.cwd, matchBadgeText(s)].filter(Boolean).join(' · ')
                          ),
                        ]),
                        h('div', { className: 'dcc-row', key: 'ops' }, [
                          h(
                            'button',
                            {
                              key: 'ins',
                              type: 'button',
                              className:
                                'dcc-btn sm ' +
                                (selectedSid === s.sessionId && wbTab === 'compact' ? 'on' : ''),
                              disabled: Boolean(busy),
                              onClick: () => selectAndInspect(s.sessionId, 'compact'),
                            },
                            '检视 / 选区压缩'
                          ),
                          h(
                            'button',
                            {
                              key: 'tail',
                              type: 'button',
                              className:
                                'dcc-btn sm ' +
                                (selectedSid === s.sessionId && wbTab === 'tail' ? 'on' : 'warn'),
                              disabled: Boolean(busy),
                              onClick: () => selectAndInspect(s.sessionId, 'tail'),
                            },
                            '尾巴排毒'
                          ),
                          !s.isExplicitlyBound
                            ? h(
                                'button',
                                {
                                  key: 'b',
                                  type: 'button',
                                  className: 'dcc-btn sm primary',
                                  disabled: Boolean(busy),
                                  onClick: () =>
                                    runAction(
                                      'bind',
                                      '/session',
                                      { op: 'bind', sessionId: s.sessionId },
                                      '已绑定会话'
                                    ),
                                },
                                '绑定'
                              )
                            : null,
                          !s.isExplicitlyExcluded
                            ? h(
                                'button',
                                {
                                  key: 'u',
                                  type: 'button',
                                  className: 'dcc-btn sm danger',
                                  disabled: Boolean(busy),
                                  onClick: () =>
                                    runAction(
                                      'unbind',
                                      '/session',
                                      { op: 'unbind', sessionId: s.sessionId },
                                      '已排除会话'
                                    ),
                                },
                                '排除'
                              )
                            : null,
                          s.isExplicitlyBound || s.isExplicitlyExcluded
                            ? h(
                                'button',
                                {
                                  key: 'r',
                                  type: 'button',
                                  className: 'dcc-btn sm',
                                  disabled: Boolean(busy),
                                  onClick: () =>
                                    runAction(
                                      'reset',
                                      '/session',
                                      { op: 'reset', sessionId: s.sessionId },
                                      '已恢复自动规则'
                                    ),
                                },
                                '恢复自动'
                              )
                            : null,
                        ]),
                      ]
                    )
                  )
                ),
          ]),

          // 3. 会话检视与选区手动压缩工作台
          h('div', { className: 'dcc-card', key: 'workbench', ref: workbenchRef }, [
            h('div', { className: 'dcc-between', key: 'wb-head' }, [
              h('h3', { key: 'h3' }, '3. 会话检视与选区手动压缩工作台'),
              h('div', { className: 'dcc-row', key: 'wb-pick' }, [
                h(
                  'select',
                  {
                    className: 'dcc-select',
                    style: { minWidth: '230px', maxWidth: '340px' },
                    value: selectedSid,
                    disabled: Boolean(busy),
                    onChange: (e) => selectAndInspect(e.target.value),
                  },
                  [
                    h('option', { value: '', key: '_empty' }, '— 选择要检视的会话 —'),
                    ...sessions.map((s) =>
                      h(
                        'option',
                        { value: s.sessionId, key: s.sessionId },
                        (s.title || '未命名会话') + ' (' + s.alias + ')'
                      )
                    ),
                  ]
                ),
                h(
                  'button',
                  {
                    key: 'wb-ref',
                    type: 'button',
                    className: 'dcc-btn sm',
                    disabled: Boolean(busy) || !selectedSid,
                    onClick: () => inspectSession(selectedSid),
                  },
                  busy === 'inspect' ? '检视中…' : '刷新检视'
                ),
              ]),
            ]),

            !selectedSid
              ? h('p', { className: 'dcc-sub', key: 'wb-none' }, '请在上方会话列表点击「检视 / 选区压缩」或从下拉框选择会话。')
              : !inspectData
                ? h('p', { className: 'dcc-sub', key: 'wb-loading' }, '正在读取会话表面状态…')
                : [
                    h('div', { className: 'dcc-row', key: 'wb-badges' }, [
                      h(
                        'span',
                        { className: 'dcc-pill ' + (inspectData.isLive ? 'good' : ''), key: 'live' },
                        inspectData.isLive ? '内存活跃会话' : '磁盘冷会话（.zstd 只读检视）'
                      ),
                      h(
                        'span',
                        { className: 'dcc-pill ' + (inspectData.match?.matched ? 'good' : ''), key: 'match' },
                        matchBadgeText({
                          matchReason: inspectData.match?.reason,
                          matchSources: inspectData.match?.sources,
                        })
                      ),
                      inspectData.inFlight
                        ? h('span', { className: 'dcc-pill warn', key: 'fly' }, '压缩执行中')
                        : null,
                    ]),

                    m
                      ? h('div', { className: 'dcc-stats', key: 'stats' }, [
                          h('div', { className: 'dcc-stat', key: 'chars' }, [
                            h('div', { className: 'dcc-stat-k', key: 'k' }, '活跃上下文 / 阈值'),
                            h(
                              'div',
                              { className: 'dcc-stat-v', key: 'v' },
                              m.activeChars.toLocaleString() + ' / ' + m.thresholdChars.toLocaleString() + ' 字'
                            ),
                          ]),
                          h('div', { className: 'dcc-stat', key: 'nodes' }, [
                            h('div', { className: 'dcc-stat-k', key: 'k' }, '总事件 / 活跃节点'),
                            h('div', { className: 'dcc-stat-v', key: 'v' }, m.totalEvents + ' 条 / ' + m.activeNodes + ' 个'),
                          ]),
                          h('div', { className: 'dcc-stat', key: 'turns' }, [
                            h('div', { className: 'dcc-stat-k', key: 'k' }, '总轮数 / 保护线'),
                            h(
                              'div',
                              { className: 'dcc-stat-v', key: 'v' },
                              m.totalTurns + ' 轮 / 留近 ' + m.keepRecentTurns + ' 轮'
                            ),
                          ]),
                          h('div', { className: 'dcc-stat', key: 'sum' }, [
                            h('div', { className: 'dcc-stat-k', key: 'k' }, '已有摘要 / 候选片段'),
                            h(
                              'div',
                              { className: 'dcc-stat-v', key: 'v' },
                              m.existingSummaryCount + ' 条 / ' + m.candidateRunCount + ' 段'
                            ),
                          ]),
                        ])
                      : null,

                    !isMasterOn
                      ? h('div', { className: 'dcc-banner warn', key: 'w-off' }, '全局总开关已停用（enabled=false），仅可预览草稿；如需执行写入请先开启总开关。')
                      : null,
                    inspectData.match?.reason === 'excluded'
                      ? h('div', { className: 'dcc-banner warn', key: 'w-ex' }, '该会话处于排除列表，无法执行压缩写入；如需压缩请先在上方点击「恢复自动」或「绑定」。')
                      : null,
                    m?.hasOpenTurn
                      ? h('div', { className: 'dcc-banner', key: 'w-open' }, '检测到当前有一轮尚未结束的对话，已自动纳入末尾保护线，不会被折叠。')
                      : null,
                    m?.hasActiveCompaction
                      ? h('div', { className: 'dcc-banner warn', key: 'w-hc' }, '宿主原生压缩（compaction/start）正在运行，此时写入将自动让路避免冲突。')
                      : null,
                    m?.hasDshWorldActivity
                      ? h('div', { className: 'dcc-banner warn', key: 'w-world' }, '检测到 dsh-world 世界线活动（其自带免工具压缩引擎），不建议在同一会话重复混用两套压缩。')
                      : null,

                    h('div', { className: 'dcc-tabs', key: 'wb-tabs' }, [
                      h(
                        'button',
                        {
                          key: 'tab-compact',
                          type: 'button',
                          className: 'dcc-tab ' + (wbTab === 'compact' ? 'on' : ''),
                          onClick: () => setWbTab('compact'),
                        },
                        '早期选区压缩'
                      ),
                      h(
                        'button',
                        {
                          key: 'tab-tail',
                          type: 'button',
                          className: 'dcc-tab ' + (wbTab === 'tail' ? 'on' : ''),
                          onClick: () => setWbTab('tail'),
                        },
                        [
                          h('span', { key: 'lb' }, '🛡️ 尾巴筛查 / 防循环排毒'),
                          tailData?.metrics?.anomalyCount > 0
                            ? h(
                                'span',
                                {
                                  key: 'bdg',
                                  className: 'dcc-pill bad',
                                  style: { padding: '1px 7px', fontSize: '11px' },
                                },
                                '异常 ×' + tailData.metrics.anomalyCount
                              )
                            : null,
                        ]
                      ),
                      h(
                        'button',
                        {
                          key: 'tab-archive',
                          type: 'button',
                          className: 'dcc-tab ' + (wbTab === 'archive' ? 'on' : ''),
                          onClick: () => {
                            setWbTab('archive')
                            if (selectedSid) loadArchives(selectedSid, archiveQuery)
                          },
                        },
                        [
                          h('span', { key: 'lb' }, '📦 冷归档减重'),
                          archiveData?.plan?.batchCount > 0
                            ? h(
                                'span',
                                {
                                  key: 'abdg',
                                  className: 'dcc-pill warn',
                                  style: { padding: '1px 7px', fontSize: '11px' },
                                },
                                '可外存 ' + archiveData.plan.batchCount + ' 批'
                              )
                            : null,
                        ]
                      ),
                    ]),

                    ...(wbTab === 'archive'
                      ? [
                          h('div', { key: 'arc-box', style: { display: 'flex', flexDirection: 'column', gap: '10px' } }, [
                            !archiveData
                              ? h('p', { className: 'dcc-sub', key: 'al-load' }, '正在读取冷归档目录与温摘要底座…')
                              : [
                                  h('div', { className: 'dcc-stats', key: 'al-stats' }, [
                                    h('div', { className: 'dcc-stat', key: 'as1' }, [
                                      h('div', { className: 'dcc-stat-k', key: 'k' }, '温摘要底座（条 / 字）'),
                                      h(
                                        'div',
                                        { className: 'dcc-stat-v', key: 'v' },
                                        (archiveData.plan?.warmSummaryCount || 0) +
                                          ' 条 / ' +
                                          Number(archiveData.plan?.warmSummaryChars || 0).toLocaleString()
                                      ),
                                    ]),
                                    h('div', { className: 'dcc-stat', key: 'as2' }, [
                                      h('div', { className: 'dcc-stat-k', key: 'k' }, '本次可外存批次 / 预计减重'),
                                      h(
                                        'div',
                                        { className: 'dcc-stat-v', key: 'v' },
                                        (archiveData.plan?.batchCount || 0) +
                                          ' 批 / ~' +
                                          Number(archiveData.plan?.totalCandidateChars || 0).toLocaleString() +
                                          ' 字'
                                      ),
                                    ]),
                                    h('div', { className: 'dcc-stat', key: 'as3' }, [
                                      h('div', { className: 'dcc-stat-k', key: 'k' }, '已存冷归档（份 / 原字数）'),
                                      h(
                                        'div',
                                        { className: 'dcc-stat-v', key: 'v' },
                                        (archiveData.totalCount || 0) +
                                          ' 份 / ' +
                                          Number(archiveData.totalRawChars || 0).toLocaleString()
                                      ),
                                    ]),
                                    h('div', { className: 'dcc-stat', key: 'as4' }, [
                                      h('div', { className: 'dcc-stat-k', key: 'k' }, '自动减重水位'),
                                      h(
                                        'div',
                                        { className: 'dcc-stat-v', key: 'v' },
                                        (data?.config?.coldArchiveEnabled ? '自动开 · ' : '仅手动 · ') +
                                          Number(archiveData.plan?.triggerChars || 150000).toLocaleString() +
                                          ' 字'
                                      ),
                                    ]),
                                  ]),
                                  h(
                                    'div',
                                    { className: 'dcc-banner', key: 'al-dir' },
                                    '独立归档文件夹：' +
                                      (archiveData.archiveDir || '默认目录') +
                                      '（每批存为独立 Markdown，对话里仅留极短远期印象，AI 可调 archive_read 随时回翻）'
                                  ),
                                  h('div', { className: 'dcc-row', key: 'al-ctrl' }, [
                                    h(
                                      'select',
                                      {
                                        key: 'mb',
                                        className: 'dcc-select',
                                        value: archiveMaxBatches,
                                        onChange: (e) => setArchiveMaxBatches(e.target.value),
                                      },
                                      [
                                        h('option', { key: '1', value: '1' }, '单次归档最多 1 批'),
                                        h('option', { key: '3', value: '3' }, '单次归档最多 3 批'),
                                        h('option', { key: '5', value: '5' }, '单次归档最多 5 批'),
                                        h('option', { key: '15', value: '15' }, '单次归档最多 15 批（深度减重）'),
                                      ]
                                    ),
                                    h(
                                      'select',
                                      {
                                        key: 'ml',
                                        className: 'dcc-select',
                                        value: archiveModeLlm,
                                        onChange: (e) => setArchiveModeLlm(e.target.value),
                                      },
                                      [
                                        h('option', { key: 'f', value: 'follow' }, '短印象：跟随全局摘要模式'),
                                        h('option', { key: 'l', value: 'local' }, '短印象：仅本地规则（0 Token / 秒完成）'),
                                        h('option', { key: 'm', value: 'llm' }, '短印象：强制使用模型浓缩'),
                                      ]
                                    ),
                                    h(
                                      'button',
                                      {
                                        key: 'pv',
                                        type: 'button',
                                        className: 'dcc-btn sm primary',
                                        disabled: Boolean(busy) || !(archiveData.plan?.batchCount > 0),
                                        onClick: handlePreviewArchive,
                                      },
                                      busy === 'archive-preview' ? '生成预览中…' : '预览短印象草稿'
                                    ),
                                    h(
                                      'button',
                                      {
                                        key: 'rf',
                                        type: 'button',
                                        className: 'dcc-btn sm',
                                        disabled: Boolean(busy),
                                        onClick: () => loadArchives(selectedSid, archiveQuery),
                                      },
                                      '刷新归档列表'
                                    ),
                                  ]),
                                  archivePreviewData && archivePreviewData.previews?.length > 0
                                    ? h('div', { className: 'dcc-card', key: 'al-pv' }, [
                                        h('div', { className: 'dcc-between', key: 'h' }, [
                                          h(
                                            'strong',
                                            { key: 't' },
                                            '冷归档短印象预览（' + archivePreviewData.previews.length + ' 批，尚未写入）'
                                          ),
                                          !confirmArchive
                                            ? h(
                                                'button',
                                                {
                                                  key: 'ask',
                                                  type: 'button',
                                                  className: 'dcc-btn sm warn',
                                                  disabled: Boolean(busy),
                                                  onClick: () => setConfirmArchive(true),
                                                },
                                                '外存归档并减重…'
                                              )
                                            : h('div', { className: 'dcc-row', key: 'cf' }, [
                                                h(
                                                  'button',
                                                  {
                                                    key: 'yes',
                                                    type: 'button',
                                                    className: 'dcc-btn sm primary',
                                                    disabled: Boolean(busy),
                                                    onClick: handleExecuteArchive,
                                                  },
                                                  busy === 'archive-exec' ? '写入归档中…' : '确认写入归档并替换'
                                                ),
                                                h(
                                                  'button',
                                                  {
                                                    key: 'no',
                                                    type: 'button',
                                                    className: 'dcc-btn sm',
                                                    onClick: () => setConfirmArchive(false),
                                                  },
                                                  '取消'
                                                ),
                                              ]),
                                        ]),
                                        ...archivePreviewData.previews.map((p, idx) =>
                                          h('div', { key: 'ap-' + idx, style: { marginTop: '8px' } }, [
                                            h(
                                              'div',
                                              { className: 'dcc-sub', key: 'm' },
                                              '批次 #' +
                                                (idx + 1) +
                                                ' · seq ' +
                                                p.displayStartSeq +
                                                '-' +
                                                p.displayEndSeq +
                                                ' · 外存 ' +
                                                p.itemCount +
                                                ' 条（' +
                                                p.rawChars +
                                                ' 字 → 短印象 ' +
                                                p.impressionChars +
                                                ' 字，预计省 ~' +
                                                p.savedChars +
                                                ' 字）'
                                            ),
                                            h('pre', { className: 'dcc-pre', key: 'tx' }, p.impression),
                                          ])
                                        ),
                                      ])
                                    : null,
                                  archiveReceipt && archiveReceipt.archives?.length > 0
                                    ? h(
                                        'div',
                                        { className: 'dcc-banner good', key: 'al-rcpt' },
                                        '已外存 ' +
                                          archiveReceipt.count +
                                          ' 批冷归档至 ' +
                                          (archiveReceipt.archiveDir || '归档目录') +
                                          '，共释放约 ' +
                                          Number(archiveReceipt.releasedChars || 0).toLocaleString() +
                                          ' 字上下文。'
                                      )
                                    : null,
                                  h('div', { className: 'dcc-row', key: 'al-search', style: { marginTop: '6px' } }, [
                                    h('input', {
                                      key: 'sq',
                                      className: 'dcc-input',
                                      style: { flex: 1 },
                                      placeholder: '按关键词搜索已外存的冷归档文件…',
                                      value: archiveQuery,
                                      onChange: (e) => setArchiveQuery(e.target.value),
                                    }),
                                    h(
                                      'button',
                                      {
                                        key: 'sb',
                                        type: 'button',
                                        className: 'dcc-btn sm',
                                        onClick: () => loadArchives(selectedSid, archiveQuery),
                                      },
                                      '检索归档'
                                    ),
                                  ]),
                                  archiveData.entries?.length > 0
                                    ? h(
                                        'div',
                                        { key: 'al-list', style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                                        archiveData.entries.map((item) =>
                                          h('div', { className: 'dcc-item', key: item.archiveId, style: { flexDirection: 'column', alignItems: 'stretch' } }, [
                                            h('div', { className: 'dcc-between', key: 'h' }, [
                                              h(
                                                'strong',
                                                { key: 'id', style: { fontSize: '12.5px' } },
                                                item.archiveId +
                                                  '（seq ' +
                                                  (item.displayStartSeq ?? '?') +
                                                  '-' +
                                                  (item.displayEndSeq ?? '?') +
                                                  ' · ' +
                                                  (item.itemCount || 0) +
                                                  ' 条 / ' +
                                                  Number(item.rawChars || 0).toLocaleString() +
                                                  ' 字）'
                                              ),
                                              h(
                                                'button',
                                                {
                                                  key: 'rd',
                                                  type: 'button',
                                                  className: 'dcc-btn sm',
                                                  onClick: () => handleReadArchive(item.archiveId),
                                                },
                                                expandedArchiveId === item.archiveId ? '收起全文' : '翻阅原文'
                                              ),
                                            ]),
                                            item.impression
                                              ? h('div', { className: 'dcc-sub', key: 'im', style: { whiteSpace: 'pre-wrap' } }, item.impression)
                                              : null,
                                            expandedArchiveId === item.archiveId
                                              ? h(
                                                  'pre',
                                                  { className: 'dcc-pre', key: 'full', style: { maxHeight: '320px', overflow: 'auto' } },
                                                  archiveReadData?.archiveId === item.archiveId
                                                    ? archiveReadData.text
                                                    : '正在读取冷归档文件…'
                                                )
                                              : null,
                                          ])
                                        )
                                      )
                                    : h('p', { className: 'dcc-sub', key: 'al-empty' }, '当前会话尚无外存冷归档文件。'),
                                ],
                          ]),
                        ]
                      : wbTab === 'tail'
                      ? [
                          h('div', { key: 'tail-box', style: { display: 'flex', flexDirection: 'column', gap: '10px' } }, [
                            !tailData
                              ? h('p', { className: 'dcc-sub', key: 'tl-load' }, '正在扫描活跃尾巴与风险信号…')
                              : [
                                  h('div', { className: 'dcc-stats', key: 'tl-stats' }, [
                                    h('div', { className: 'dcc-stat', key: 'st-t' }, [
                                      h('div', { className: 'dcc-stat-k', key: 'k' }, '展示轮数 / 总轮数'),
                                      h(
                                        'div',
                                        { className: 'dcc-stat-v', key: 'v' },
                                        (tailData.metrics?.shownTurns ?? 0) +
                                          ' / ' +
                                          (tailData.metrics?.totalTurns ?? 0) +
                                          ' 轮'
                                      ),
                                    ]),
                                    h('div', { className: 'dcc-stat', key: 'st-c' }, [
                                      h('div', { className: 'dcc-stat-k', key: 'k' }, '活跃正文 / 思考链'),
                                      h(
                                        'div',
                                        { className: 'dcc-stat-v', key: 'v' },
                                        (tailData.metrics?.activeChars ?? 0).toLocaleString() +
                                          ' / ' +
                                          (tailData.metrics?.activeReasoningChars ?? 0).toLocaleString() +
                                          ' 字'
                                      ),
                                    ]),
                                    h('div', { className: 'dcc-stat', key: 'st-a' }, [
                                      h('div', { className: 'dcc-stat-k', key: 'k' }, '空正文 / 疑似复读'),
                                      h(
                                        'div',
                                        { className: 'dcc-stat-v', key: 'v' },
                                        (tailData.metrics?.anomalyCount ?? 0) + ' 处'
                                      ),
                                    ]),
                                    h('div', { className: 'dcc-stat', key: 'st-h' }, [
                                      h('div', { className: 'dcc-stat-k', key: 'k' }, '工具报错 / 大载荷'),
                                      h(
                                        'div',
                                        { className: 'dcc-stat-v', key: 'v' },
                                        (tailData.metrics?.toolErrorCount ?? 0) +
                                          ' 错 / ' +
                                          (tailData.metrics?.largeToolCount ?? 0) +
                                          ' 大'
                                      ),
                                    ]),
                                  ]),

                                  tailData.metrics?.hasOpenTurn
                                    ? h(
                                        'div',
                                        { className: 'dcc-banner warn', key: 'tl-open' },
                                        '当前会话有一轮对话正在生成中，该活跃轮次已自动锁定保护；建议等生成结束或先停止生成后再执行清理。'
                                      )
                                    : null,

                                  h('div', { className: 'dcc-between', key: 'tl-ctrl' }, [
                                    h('div', { className: 'dcc-row', key: 'l' }, [
                                      h('span', { className: 'dcc-sub', key: 'lb' }, '拉取范围：'),
                                      h(
                                        'select',
                                        {
                                          key: 'sel',
                                          className: 'dcc-select',
                                          style: { width: 'auto', minWidth: '140px' },
                                          value: tailTurnsLimit,
                                          disabled: Boolean(busy),
                                          onChange: (e) => {
                                            const v = e.target.value
                                            setTailTurnsLimit(v)
                                            loadTailSession(selectedSid, Number(v) || 20)
                                          },
                                        },
                                        [
                                          h('option', { value: '12', key: '12' }, '最近 12 轮'),
                                          h('option', { value: '20', key: '20' }, '最近 20 轮'),
                                          h('option', { value: '50', key: '50' }, '最近 50 轮'),
                                          h('option', { value: '200', key: '200' }, '全部活跃轮次 (≤200)'),
                                        ]
                                      ),
                                      h(
                                        'button',
                                        {
                                          key: 'ord',
                                          type: 'button',
                                          className: 'dcc-btn sm',
                                          onClick: () => setTailNewestFirst((v) => !v),
                                        },
                                        tailNewestFirst ? '排序：最新轮次在上 ⇅' : '排序：按时间正序 ⇅'
                                      ),
                                    ]),
                                    h(
                                      'button',
                                      {
                                        key: 'ref',
                                        type: 'button',
                                        className: 'dcc-btn sm',
                                        disabled: Boolean(busy),
                                        onClick: () => loadTailSession(selectedSid),
                                      },
                                      busy === 'tail' ? '筛查中…' : '刷新尾巴筛查'
                                    ),
                                  ]),

                                  h('div', { className: 'dcc-field', key: 'tl-modes' }, [
                                    h('label', null, '处理模式（两种均仅修改模型上下文，人类聊天记录原件一字不删）'),
                                    h('div', { className: 'dcc-mode-grid' }, [
                                      h(
                                        'button',
                                        {
                                          key: 'm-drop',
                                          type: 'button',
                                          className: 'dcc-mode-box ' + (pruneMode === 'drop' ? 'on' : ''),
                                          onClick: () => {
                                            setPruneMode('drop')
                                            setPrunePreviewData(null)
                                            setConfirmPrune(false)
                                          },
                                        },
                                        [
                                          h(
                                            'strong',
                                            { style: { fontSize: '13px' }, key: 't' },
                                            '🗑️ 模式一：彻底移除（0 Token 蒸发 · 推荐清循环）'
                                          ),
                                          h(
                                            'span',
                                            { className: 'dcc-sub', key: 'd' },
                                            '写入空替换节点，模型视野彻底抹除不留痕；工具调用与返回自动成对连选。'
                                          ),
                                        ]
                                      ),
                                      h(
                                        'button',
                                        {
                                          key: 'm-compact',
                                          type: 'button',
                                          className: 'dcc-mode-box ' + (pruneMode === 'compact' ? 'on' : ''),
                                          onClick: () => {
                                            setPruneMode('compact')
                                            setPrunePreviewData(null)
                                            setConfirmPrune(false)
                                          },
                                        },
                                        [
                                          h(
                                            'strong',
                                            { style: { fontSize: '13px' }, key: 't' },
                                            '📦 模式二：强压选中尾巴（绕过保护线压成备忘）'
                                          ),
                                          h(
                                            'span',
                                            { className: 'dcc-sub', key: 'd' },
                                            '绕过 keepRecentTurns 保护线，剥离思考链与大段工具输出，强压为简短备忘。'
                                          ),
                                        ]
                                      ),
                                    ]),
                                  ]),

                                  pruneMode === 'compact'
                                    ? h('div', { className: 'dcc-row', key: 'tl-llm' }, [
                                        h('span', { className: 'dcc-sub', key: 'lb' }, '强压摘要方式：'),
                                        h(
                                          'select',
                                          {
                                            key: 'sel',
                                            className: 'dcc-select',
                                            style: { width: 'auto', minWidth: '185px' },
                                            value: pruneCompactLlm,
                                            onChange: (e) => {
                                              setPruneCompactLlm(e.target.value)
                                              setPrunePreviewData(null)
                                              setConfirmPrune(false)
                                            },
                                          },
                                          [
                                            h('option', { value: 'follow', key: 'follow' }, '跟随全局设置'),
                                            h('option', { value: 'llm', key: 'llm' }, '模型生成摘要 (LLM)'),
                                            h('option', { value: 'local', key: 'local' }, '仅本地规则（零额度）'),
                                          ]
                                        ),
                                      ])
                                    : null,

                                  h('div', { className: 'dcc-between', key: 'tl-selbar' }, [
                                    h('div', { className: 'dcc-row', key: 'btns' }, [
                                      h(
                                        'button',
                                        {
                                          key: 'anom',
                                          type: 'button',
                                          className: 'dcc-btn sm danger',
                                          disabled: !(tailData.anomalySeqs?.length > 0),
                                          onClick: () => toggleTailSeqs(tailData.anomalySeqs || [], true),
                                        },
                                        '🔴 一键勾选异常项 (' + (tailData.anomalySeqs?.length || 0) + ')'
                                      ),
                                      h(
                                        'button',
                                        {
                                          key: 'heavy',
                                          type: 'button',
                                          className: 'dcc-btn sm warn',
                                          disabled: !(tailData.heavyToolSeqs?.length > 0),
                                          onClick: () => toggleTailSeqs(tailData.heavyToolSeqs || [], true),
                                        },
                                        '🟡 勾选报错/大载荷工具 (' + (tailData.heavyToolSeqs?.length || 0) + ')'
                                      ),
                                      h(
                                        'button',
                                        {
                                          key: 'all',
                                          type: 'button',
                                          className: 'dcc-btn sm',
                                          disabled: tailTurns.length === 0,
                                          onClick: () => {
                                            const allSeqs = []
                                            for (const t of tailTurns) {
                                              for (const s of t.deletableSeqs || []) allSeqs.push(s)
                                            }
                                            toggleTailSeqs(allSeqs, true)
                                          },
                                        },
                                        '全选可删项'
                                      ),
                                      h(
                                        'button',
                                        {
                                          key: 'clr',
                                          type: 'button',
                                          className: 'dcc-btn sm',
                                          disabled: selectedTailStats.count === 0,
                                          onClick: () => {
                                            setTailCheckedSeqs({})
                                            setPrunePreviewData(null)
                                            setConfirmPrune(false)
                                          },
                                        },
                                        '清空勾选'
                                      ),
                                    ]),
                                    h(
                                      'span',
                                      { className: 'dcc-sub', key: 'cnt' },
                                      '已选 ' +
                                        selectedTailStats.count +
                                        ' 个节点 · 预计释放正文 ' +
                                        selectedTailStats.textChars.toLocaleString() +
                                        ' 字 / 思考链 ' +
                                        selectedTailStats.reasoningChars.toLocaleString() +
                                        ' 字'
                                    ),
                                  ]),

                                  displayedTailTurns.length === 0
                                    ? h('p', { className: 'dcc-sub', key: 'tl-empty' }, '暂无可展示的活跃尾巴节点。')
                                    : h(
                                        'div',
                                        { className: 'dcc-turn-list', key: 'tl-turns' },
                                        displayedTailTurns.map((turn) => {
                                          const deletable = turn.deletableSeqs || []
                                          const turnAllChecked =
                                            deletable.length > 0 &&
                                            deletable.every((s) => Boolean(tailCheckedSeqs[s]))
                                          return h('div', { className: 'dcc-turn', key: 'turn-' + turn.turnIndex }, [
                                            h('div', { className: 'dcc-turn-head', key: 'hd' }, [
                                              h('label', { className: 'dcc-row', style: { cursor: deletable.length > 0 ? 'pointer' : 'default' }, key: 'lb' }, [
                                                h('input', {
                                                  key: 'cb',
                                                  type: 'checkbox',
                                                  disabled: deletable.length === 0,
                                                  checked: turnAllChecked,
                                                  onChange: () => toggleTailSeqs(deletable, !turnAllChecked),
                                                }),
                                                h(
                                                  'strong',
                                                  { style: { fontSize: '13px' }, key: 'tt' },
                                                  (turn.turnIndex === 0
                                                    ? '前置系统/初始化'
                                                    : '第 ' + turn.turnIndex + ' 轮') +
                                                    ' · seq ' +
                                                    turn.startSeq +
                                                    '-' +
                                                    turn.endSeq
                                                ),
                                                turn.inProtectedTail
                                                  ? h('span', { className: 'dcc-pill', key: 'pt', style: { padding: '1px 7px', fontSize: '11px' } }, '保护区尾巴')
                                                  : null,
                                                turn.isOpenTurn
                                                  ? h('span', { className: 'dcc-pill warn', key: 'op', style: { padding: '1px 7px', fontSize: '11px' } }, '生成中(锁定)')
                                                  : null,
                                              ]),
                                              h(
                                                'span',
                                                { className: 'dcc-sub', key: 'mt' },
                                                '正文 ' +
                                                  (turn.totalTextChars || 0).toLocaleString() +
                                                  ' 字 · 思考 ' +
                                                  (turn.totalReasoningChars || 0).toLocaleString() +
                                                  ' 字 · ' +
                                                  (turn.nodes?.length || 0) +
                                                  ' 节点'
                                              ),
                                            ]),
                                            ...(turn.nodes || []).map((node) => {
                                              const isChecked = node.deletable && Boolean(tailCheckedSeqs[node.seq])
                                              const onNodeToggle = () => {
                                                if (!node.deletable) return
                                                const targets =
                                                  node.pairSeqs && node.pairSeqs.length > 0
                                                    ? node.pairSeqs
                                                    : [node.seq]
                                                toggleTailSeqs(targets)
                                              }
                                              return h(
                                                'div',
                                                {
                                                  key: 'n-' + node.seq,
                                                  className:
                                                    'dcc-node ' +
                                                    (isChecked ? 'checked ' : '') +
                                                    (!node.deletable ? 'locked' : ''),
                                                  onClick: onNodeToggle,
                                                },
                                                [
                                                  h('input', {
                                                    key: 'cb',
                                                    type: 'checkbox',
                                                    disabled: !node.deletable,
                                                    checked: isChecked,
                                                    onChange: onNodeToggle,
                                                    onClick: (e) => e.stopPropagation(),
                                                  }),
                                                  h('div', { className: 'dcc-run-body', key: 'bd' }, [
                                                    h('div', { className: 'dcc-between', key: 'top' }, [
                                                      h('div', { className: 'dcc-row', key: 'l', style: { gap: '6px' } }, [
                                                        h(
                                                          'strong',
                                                          { style: { fontSize: '12.5px' }, key: 'rl' },
                                                          '#' + node.seq + ' · ' + node.roleLabel
                                                        ),
                                                        ...(node.riskFlags || []).map((f, fi) =>
                                                          h(
                                                            'span',
                                                            {
                                                              key: 'rf-' + fi,
                                                              className: 'dcc-pill ' + riskPillClass(f.level),
                                                              style: { padding: '1px 7px', fontSize: '11px' },
                                                            },
                                                            riskBadgePrefix(f.code) + f.label
                                                          )
                                                        ),
                                                        node.pairSeqs && node.pairSeqs.length > 1
                                                          ? h(
                                                              'span',
                                                              {
                                                                key: 'pr',
                                                                className: 'dcc-sub',
                                                              },
                                                              '🔗 配对(#' + node.pairSeqs.join(', #') + ')'
                                                            )
                                                          : null,
                                                      ]),
                                                      h(
                                                        'span',
                                                        { className: 'dcc-sub', key: 'r' },
                                                        [
                                                          node.time,
                                                          '正文 ' + (node.textChars || 0) + ' 字',
                                                          node.reasoningChars > 0
                                                            ? '思考 ' + node.reasoningChars.toLocaleString() + ' 字'
                                                            : '',
                                                        ]
                                                          .filter(Boolean)
                                                          .join(' · ')
                                                      ),
                                                    ]),
                                                    node.textPreview
                                                      ? h('p', { className: 'dcc-quote', key: 'tp' }, node.textPreview)
                                                      : null,
                                                    node.reasoningPreview
                                                      ? h(
                                                          'div',
                                                          { className: 'dcc-thought', key: 'rp' },
                                                          '💭 思考链预览：' + node.reasoningPreview
                                                        )
                                                      : null,
                                                  ]),
                                                ]
                                              )
                                            }),
                                          ])
                                        })
                                      ),

                                  h('div', { className: 'dcc-row', key: 'tl-acts' }, [
                                    h(
                                      'button',
                                      {
                                        key: 'pv',
                                        type: 'button',
                                        className: 'dcc-btn',
                                        disabled: Boolean(busy) || selectedTailStats.count === 0,
                                        onClick: () => handlePrunePreview(false),
                                      },
                                      busy === 'prune-preview' ? '计算预览中…' : '预览处理效果（不写入）'
                                    ),
                                    h(
                                      'button',
                                      {
                                        key: 'ex',
                                        type: 'button',
                                        className:
                                          'dcc-btn ' + (pruneMode === 'drop' ? 'danger' : 'primary'),
                                        disabled:
                                          Boolean(busy) ||
                                          selectedTailStats.count === 0 ||
                                          !isMasterOn ||
                                          inspectData.match?.reason === 'excluded',
                                        onClick: () => {
                                          if (prunePreviewData && prunePreviewData.mode === pruneMode) {
                                            setConfirmPrune(true)
                                          } else {
                                            handlePrunePreview(true)
                                          }
                                        },
                                      },
                                      busy === 'prune'
                                        ? '正在写入…'
                                        : pruneMode === 'drop'
                                          ? '🗑️ 彻底移除选中项（0 Token）'
                                          : '📦 强压选中尾巴'
                                    ),
                                    selectedTailStats.count === 0
                                      ? h('span', { className: 'dcc-sub', key: 'ht' }, '请至少勾选 1 个可处理节点')
                                      : null,
                                  ]),

                                  confirmPrune && prunePreviewData
                                    ? h('div', { className: 'dcc-confirm', key: 'tl-cf' }, [
                                        h(
                                          'span',
                                          { key: 'tx' },
                                          (pruneMode === 'drop'
                                            ? '确认彻底移除 '
                                            : '确认强压 ') +
                                            (prunePreviewData.totalNodes || 0) +
                                            ' 个节点（' +
                                            (prunePreviewData.previews || [])
                                              .map((p) => 'seq ' + p.startSeq + '-' + p.endSeq)
                                              .join(', ') +
                                            '），释放正文 ' +
                                            (prunePreviewData.savedTextChars || 0).toLocaleString() +
                                            ' 字 + 思考链 ' +
                                            (prunePreviewData.savedReasoningChars || 0).toLocaleString() +
                                            ' 字？仅作用于模型上下文，人类聊天记录与 .zstd 原件完整保留。'
                                        ),
                                        h('div', { className: 'dcc-row', key: 'bs' }, [
                                          h(
                                            'button',
                                            {
                                              key: 'ok',
                                              type: 'button',
                                              className:
                                                'dcc-btn sm ' +
                                                (pruneMode === 'drop' ? 'danger' : 'primary'),
                                              disabled: Boolean(busy),
                                              onClick: handlePruneExecute,
                                            },
                                            '确认执行'
                                          ),
                                          h(
                                            'button',
                                            {
                                              key: 'no',
                                              type: 'button',
                                              className: 'dcc-btn sm',
                                              onClick: () => setConfirmPrune(false),
                                            },
                                            '取消'
                                          ),
                                        ]),
                                      ])
                                    : null,

                                  prunePreviewData
                                    ? h('div', { className: 'dcc-card', key: 'tl-pv', style: { padding: '10px 12px' } }, [
                                        h('div', { className: 'dcc-between', key: 'ph' }, [
                                          h(
                                            'strong',
                                            { style: { fontSize: '13px' }, key: 't' },
                                            prunePreviewData.mode === 'drop'
                                              ? '彻底移除预览（0 Token · 尚未写入）'
                                              : '强压尾巴草稿预览（尚未写入）'
                                          ),
                                          h(
                                            'span',
                                            { className: 'dcc-pill good', key: 'sv' },
                                            '共 ' +
                                              (prunePreviewData.segmentCount || 0) +
                                              ' 段 · 释放正文 ' +
                                              (prunePreviewData.savedTextChars || 0).toLocaleString() +
                                              ' 字 + 思考 ' +
                                              (prunePreviewData.savedReasoningChars || 0).toLocaleString() +
                                              ' 字'
                                          ),
                                        ]),
                                        prunePreviewData.autoExpandedSeqs?.length > 0
                                          ? h(
                                              'p',
                                              { className: 'dcc-sub', key: 'ax' },
                                              '已自动连选完整工具配对节点：#' +
                                                prunePreviewData.autoExpandedSeqs.join(', #')
                                            )
                                          : null,
                                        ...(prunePreviewData.previews || []).map((p, idx) =>
                                          h('div', { key: 'pp-' + idx, style: { display: 'flex', flexDirection: 'column', gap: '4px' } }, [
                                            h(
                                              'div',
                                              { className: 'dcc-sub', key: 'm' },
                                              'seq ' +
                                                p.startSeq +
                                                '-' +
                                                p.endSeq +
                                                ' · ' +
                                                p.nodeCount +
                                                ' 节点 · ' +
                                                (p.origin === 'drop'
                                                  ? '模型侧 0 Token 彻底移除'
                                                  : (p.origin === 'llm' ? '模型' : '本地兜底') +
                                                    (p.model ? ' (' + p.model + ')' : '') +
                                                    ' · ' +
                                                    p.rawChars +
                                                    '→' +
                                                    p.afterChars +
                                                    ' 字')
                                            ),
                                            p.text ? h('pre', { className: 'dcc-pre', key: 'tx' }, p.text) : null,
                                          ])
                                        ),
                                      ])
                                    : null,

                                  pruneReceipt && pruneReceipt.tombstones?.length > 0
                                    ? h('div', { className: 'dcc-banner good', key: 'tl-rcpt' }, [
                                        h(
                                          'div',
                                          { key: 'h', style: { fontWeight: 600, marginBottom: '4px' } },
                                          (pruneReceipt.mode === 'drop'
                                            ? '已彻底移除 '
                                            : '已强压写入 ') +
                                            pruneReceipt.prunedNodes +
                                            ' 个节点（' +
                                            pruneReceipt.count +
                                            ' 段），释放正文 ' +
                                            (pruneReceipt.releasedTextChars || 0).toLocaleString() +
                                            ' 字 + 思考链 ' +
                                            (pruneReceipt.releasedReasoningChars || 0).toLocaleString() +
                                            ' 字。'
                                        ),
                                        ...pruneReceipt.tombstones
                                          .filter((t) => Boolean(t.text))
                                          .map((t, idx) =>
                                            h('pre', { className: 'dcc-pre', key: 'rt-' + idx, style: { marginTop: '4px' } }, t.text)
                                          ),
                                      ])
                                    : null,
                                ],
                          ]),
                        ]
                      : [
                          h('div', { className: 'dcc-grid', key: 'wb-ctrl' }, [
                      h('div', { className: 'dcc-field', key: 'kt' }, [
                        h('label', null, '本次保留最近轮数（不改全局配置）'),
                        h('input', {
                          className: 'dcc-input',
                          type: 'number',
                          min: 0,
                          value: wbKeepTurns,
                          onChange: (e) => setWbKeepTurns(e.target.value),
                        }),
                      ]),
                      h('div', { className: 'dcc-field', key: 'ss' }, [
                        h('label', null, '自定义起始 seq（可选）'),
                        h('input', {
                          className: 'dcc-input',
                          type: 'number',
                          placeholder: '留空从最早开始',
                          value: wbSeqStart,
                          onChange: (e) => setWbSeqStart(e.target.value),
                        }),
                      ]),
                      h('div', { className: 'dcc-field', key: 'se' }, [
                        h('label', null, '自定义结束 seq（可选）'),
                        h('input', {
                          className: 'dcc-input',
                          type: 'number',
                          placeholder: '留空到保护线截止',
                          value: wbSeqEnd,
                          onChange: (e) => setWbSeqEnd(e.target.value),
                        }),
                      ]),
                      h('div', { className: 'dcc-field', key: 'llm-m' }, [
                        h('label', null, '本次摘要方式'),
                        h(
                          'select',
                          {
                            className: 'dcc-select',
                            value: wbModeLlm,
                            onChange: (e) => setWbModeLlm(e.target.value),
                          },
                          [
                            h('option', { value: 'follow', key: 'follow' }, '跟随全局设置'),
                            h('option', { value: 'llm', key: 'llm' }, '模型生成摘要 (LLM)'),
                            h('option', { value: 'local', key: 'local' }, '仅本地规则（零额度）'),
                          ]
                        ),
                      ]),
                    ]),

                    h('div', { className: 'dcc-row', key: 'wb-recalc' }, [
                      h(
                        'button',
                        {
                          key: 'rc',
                          type: 'button',
                          className: 'dcc-btn sm',
                          disabled: Boolean(busy),
                          onClick: () => inspectSession(selectedSid),
                        },
                        '按以上范围重算候选片段'
                      ),
                      wbSeqStart || wbSeqEnd
                        ? h(
                            'button',
                            {
                              key: 'clr',
                              type: 'button',
                              className: 'dcc-btn sm',
                              disabled: Boolean(busy),
                              onClick: () => {
                                setWbSeqStart('')
                                setWbSeqEnd('')
                                inspectSession(selectedSid, { seqStart: undefined, seqEnd: undefined })
                              },
                            },
                            '清空 seq 范围'
                          )
                        : null,
                    ]),

                    h('div', { className: 'dcc-between', key: 'sel-bar' }, [
                      h('div', { className: 'dcc-row', key: 'sel-btns' }, [
                        h(
                          'button',
                          {
                            key: 'all',
                            type: 'button',
                            className: 'dcc-btn sm',
                            disabled: candidateRuns.length === 0,
                            onClick: () => {
                              const next = {}
                              for (const r of candidateRuns) next[rangeKey(r)] = true
                              setCheckedMap(next)
                            },
                          },
                          '全选'
                        ),
                        h(
                          'button',
                          {
                            key: 'none',
                            type: 'button',
                            className: 'dcc-btn sm',
                            disabled: candidateRuns.length === 0,
                            onClick: () => setCheckedMap({}),
                          },
                          '全不选'
                        ),
                        h(
                          'button',
                          {
                            key: 'dlg',
                            type: 'button',
                            className: 'dcc-btn sm',
                            disabled: candidateRuns.length === 0,
                            onClick: () => {
                              const next = {}
                              for (const r of candidateRuns) {
                                if (r.kind === 'summarize' && !r.isNoiseOnly && !r.isProcessOnly) {
                                  next[rangeKey(r)] = true
                                }
                              }
                              setCheckedMap(next)
                            },
                          },
                          '仅选对话段'
                        ),
                        h(
                          'button',
                          {
                            key: 'maint',
                            type: 'button',
                            className: 'dcc-btn sm',
                            disabled: candidateRuns.length === 0,
                            onClick: () => {
                              const next = {}
                              for (const r of candidateRuns) {
                                if (r.kind !== 'summarize' || r.isNoiseOnly || r.isProcessOnly) {
                                  next[rangeKey(r)] = true
                                }
                              }
                              setCheckedMap(next)
                            },
                          },
                          '仅选噪音与合并维护段'
                        ),
                      ]),
                      h(
                        'span',
                        { className: 'dcc-sub', key: 'cnt' },
                        '已勾选 ' +
                          selectedRuns.length +
                          ' / ' +
                          candidateRuns.length +
                          ' 段 · 约 ' +
                          selectedRawChars.toLocaleString() +
                          ' 字'
                      ),
                    ]),

                    candidateRuns.length === 0
                      ? h(
                          'p',
                          { className: 'dcc-sub', key: 'no-runs' },
                          inspectData.hasEvents
                            ? '当前保护线前没有可折叠的候选片段（可调小「本次保留最近轮数」后点击重算）。'
                            : '未能从内存或 .zstd 日志读取到该会话的事件记录。'
                        )
                      : h(
                          'div',
                          { className: 'dcc-list', key: 'run-list' },
                          candidateRuns.map((r) => {
                            const key = rangeKey(r)
                            const isChecked = Boolean(checkedMap[key])
                            const toggle = () =>
                              setCheckedMap((prev) => ({ ...prev, [key]: !prev[key] }))
                            return h(
                              'div',
                              {
                                key: r.id,
                                className: 'dcc-run ' + (isChecked ? 'checked' : ''),
                                onClick: toggle,
                              },
                              [
                                h('input', {
                                  key: 'cb',
                                  type: 'checkbox',
                                  checked: isChecked,
                                  onChange: toggle,
                                  onClick: (e) => e.stopPropagation(),
                                }),
                                h('div', { className: 'dcc-run-body', key: 'bd' }, [
                                  h('div', { className: 'dcc-between', key: 'top' }, [
                                    h(
                                      'strong',
                                      { style: { fontSize: '13px' }, key: 'rg' },
                                      runKindLabel(r) + ' · seq ' + r.startSeq + '-' + r.endSeq
                                    ),
                                    h(
                                      'span',
                                      { className: 'dcc-sub', key: 'mt' },
                                      [
                                        r.nodeCount + ' 节点',
                                        r.rawChars.toLocaleString() + ' 字',
                                        r.toolCount > 0 ? '工具×' + r.toolCount : '',
                                        r.wakeCount > 0 ? '唤醒×' + r.wakeCount : '',
                                        r.firstTime && r.lastTime
                                          ? r.firstTime + ' ~ ' + r.lastTime
                                          : r.firstTime || '',
                                      ]
                                        .filter(Boolean)
                                        .join(' · ')
                                    ),
                                  ]),
                                  ...(r.userQuotesPreview || []).map((q, idx) =>
                                    h('p', { className: 'dcc-quote', key: 'uq' + idx }, '用户：' + q)
                                  ),
                                  ...(r.userQuotesPreview?.length === 0 && r.assistantPreview?.length > 0
                                    ? r.assistantPreview.map((q, idx) =>
                                        h('p', { className: 'dcc-quote muted', key: 'aq' + idx }, '回复：' + q)
                                      )
                                    : []),
                                  r.workAnchors?.hasWorkSignals
                                    ? h(
                                        'p',
                                        { className: 'dcc-quote muted', key: 'wa' },
                                        '工程锚点：' +
                                          [
                                            r.workAnchors.modifiedFiles?.length
                                              ? '改文件 ' + r.workAnchors.modifiedFiles.slice(0, 4).join(', ')
                                              : '',
                                            r.workAnchors.commands?.length
                                              ? '命令×' + r.workAnchors.commands.length
                                              : '',
                                            r.workAnchors.errors?.length
                                              ? '报错×' + r.workAnchors.errors.length
                                              : '',
                                          ]
                                            .filter(Boolean)
                                            .join(' · ')
                                      )
                                    : null,
                                  r.preservedSummaryPreview
                                    ? h(
                                        'p',
                                        { className: 'dcc-quote muted', key: 'ps' },
                                        r.preservedSummaryPreview
                                      )
                                    : null,
                                ])],
                            )
                          })
                        ),

                    h('div', { className: 'dcc-row', key: 'wb-actions' }, [
                      h(
                        'button',
                        {
                          key: 'pv',
                          type: 'button',
                          className: 'dcc-btn',
                          disabled: Boolean(busy) || selectedRuns.length === 0,
                          onClick: handlePreview,
                        },
                        busy === 'preview' ? '生成草稿中…' : '预览摘要草稿（不写入）'
                      ),
                      h(
                        'button',
                        {
                          key: 'cp',
                          type: 'button',
                          className: 'dcc-btn primary',
                          disabled:
                            Boolean(busy) ||
                            selectedRuns.length === 0 ||
                            !isMasterOn ||
                            inspectData.match?.reason === 'excluded',
                          onClick: () => setConfirmCompact(true),
                        },
                        busy === 'compact' ? '正在压缩写入…' : '执行选区压缩'
                      ),
                      selectedRuns.length === 0 && candidateRuns.length > 0
                        ? h('span', { className: 'dcc-sub', key: 'hint' }, '请至少勾选 1 个候选片段')
                        : null,
                    ]),

                    confirmCompact
                      ? h('div', { className: 'dcc-confirm', key: 'cf-box' }, [
                          h(
                            'span',
                            { key: 'tx' },
                            '确认将选中的 ' +
                              selectedRuns.length +
                              ' 个片段（约 ' +
                              selectedRawChars.toLocaleString() +
                              ' 字）原位折叠写入该会话？底层完整原文将始终保留。'
                          ),
                          h('div', { className: 'dcc-row', key: 'btns' }, [
                            h(
                              'button',
                              {
                                key: 'ok',
                                type: 'button',
                                className: 'dcc-btn sm primary',
                                disabled: Boolean(busy),
                                onClick: handleCompactExecute,
                              },
                              '确认写入'
                            ),
                            h(
                              'button',
                              {
                                key: 'no',
                                type: 'button',
                                className: 'dcc-btn sm',
                                onClick: () => setConfirmCompact(false),
                              },
                              '取消'
                            ),
                          ]),
                        ])
                      : null,

                    previewData
                      ? h('div', { className: 'dcc-card', key: 'pv-box', style: { padding: '10px 12px' } }, [
                          h('div', { className: 'dcc-between', key: 'ph' }, [
                            h('strong', { style: { fontSize: '13px' }, key: 't' }, '草稿预览（尚未写入）'),
                            h(
                              'span',
                              { className: 'dcc-pill good', key: 'sv' },
                              previewData.totalRawChars.toLocaleString() +
                                ' → ' +
                                previewData.totalSummaryChars.toLocaleString() +
                                ' 字（预计节省 ' +
                                previewData.savedChars.toLocaleString() +
                                ' 字）'
                            ),
                          ]),
                          ...(previewData.previews || []).map((p, idx) =>
                            h('div', { key: 'pi' + idx, style: { display: 'flex', flexDirection: 'column', gap: '4px' } }, [
                              h(
                                'div',
                                { className: 'dcc-sub', key: 'm' },
                                'seq ' +
                                  p.startSeq +
                                  '-' +
                                  p.endSeq +
                                  ' · ' +
                                  (p.origin === 'llm' ? '模型' : '本地兜底') +
                                  (p.model ? ' (' + p.model + ')' : '') +
                                  ' · ' +
                                  p.rawChars +
                                  '→' +
                                  p.summaryChars +
                                  ' 字' +
                                  (p.wouldSkipNotShorter ? ' · 摘要未短于原文，正式写入时将跳过' : '') +
                                  (p.fallbackReason ? ' · 回退原因: ' + p.fallbackReason : '')
                              ),
                              h('pre', { className: 'dcc-pre', key: 'tx' }, p.text),
                            ])
                          ),
                        ])
                      : null,

                    compactReceipt && compactReceipt.tombstones?.length > 0
                      ? h('div', { className: 'dcc-banner good', key: 'rcpt' }, [
                          h(
                            'div',
                            { key: 'h', style: { fontWeight: 600, marginBottom: '6px' } },
                            '本次已落盘 ' + compactReceipt.count + ' 条短期记忆摘要：'
                          ),
                          ...compactReceipt.tombstones.map((t, idx) =>
                            h('pre', { className: 'dcc-pre', key: 'rt' + idx, style: { marginTop: '4px' } }, t.text)
                          ),
                        ])
                      : null,
                        ]),

                    h('div', { key: 'exist-wrap', style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, [
                      h('div', { className: 'dcc-row', key: 'ex-bar' }, [
                        h(
                          'button',
                          {
                            key: 'ex-btn',
                            type: 'button',
                            className: 'dcc-btn sm',
                            onClick: () => setShowSummaries((v) => !v),
                          },
                          (showSummaries ? '收起' : '查看') +
                            '当前会话已有摘要（' +
                            existingSummaries.length +
                            ' 条）'
                        ),
                        h('input', {
                          key: 'rq-in',
                          className: 'dcc-input',
                          style: { flex: '1 1 180px', minWidth: '140px' },
                          placeholder: '按关键词只读检索历史原话…',
                          value: recallQuery,
                          onChange: (e) => setRecallQuery(e.target.value),
                        }),
                        h(
                          'button',
                          {
                            key: 'rq-btn',
                            type: 'button',
                            className: 'dcc-btn sm',
                            disabled: Boolean(busy) || !recallQuery.trim(),
                            onClick: () =>
                              runRecall({
                                query: recallQuery.trim(),
                                includeTools: recallIncludeTools,
                              }),
                          },
                          busy === 'recall' ? '回查中…' : '检索原话'
                        ),
                        h(
                          'button',
                          {
                            key: 'rq-tl',
                            type: 'button',
                            className: 'dcc-btn sm',
                            onClick: () => setRecallIncludeTools((v) => !v),
                          },
                          '含工具返回：' + (recallIncludeTools ? '开' : '关')
                        ),
                      ]),
                      recallData
                        ? h('div', { className: 'dcc-item', key: 'recall-box', style: { flexDirection: 'column', alignItems: 'stretch' } }, [
                            h('div', { className: 'dcc-between', key: 'rhd' }, [
                              h(
                                'span',
                                { className: 'dcc-item-title', key: 'rtt' },
                                recallData.mode === 'search'
                                  ? '历史原话检索结果（命中 ' + recallData.matchedCount + ' 条）'
                                  : '原话只读回查 seq ' +
                                      recallData.startSeq +
                                      '-' +
                                      recallData.endSeq +
                                      '（共 ' +
                                      recallData.matchedCount +
                                      ' 条）'
                              ),
                              h(
                                'button',
                                {
                                  key: 'rcls',
                                  type: 'button',
                                  className: 'dcc-btn sm',
                                  onClick: () => setRecallData(null),
                                },
                                '关闭回查'
                              ),
                            ]),
                            h('pre', { className: 'dcc-pre', key: 'rbd' }, recallData.text || ''),
                          ])
                        : null,
                      showSummaries
                        ? existingSummaries.length === 0
                          ? h('p', { className: 'dcc-sub', key: 'ex-0' }, '当前活跃视图中还没有短期记忆摘要节点。')
                          : h(
                              'div',
                              { className: 'dcc-list', key: 'ex-list' },
                              existingSummaries.map((es) => {
                                const open = expandedSummarySeq === es.seq
                                return h('div', { className: 'dcc-item', key: es.seq, style: { flexDirection: 'column', alignItems: 'stretch' } }, [
                                  h('div', { className: 'dcc-between', key: 'hd' }, [
                                    h(
                                      'span',
                                      { className: 'dcc-item-title', key: 'tt' },
                                      (es.isDrop
                                        ? '[已彻底移除 · 0 Token] '
                                        : es.isRollup
                                          ? '[二级总览] '
                                          : '') +
                                        '节点 seq ' +
                                        es.seq +
                                        ' · 覆盖 ' +
                                        es.range[0] +
                                        '-' +
                                        es.range[1] +
                                        ' · ' +
                                        (es.isDrop
                                          ? '原文 ' + (es.rawChars || 0) + ' 字'
                                          : (es.origin === 'llm' ? '模型' : '本地兜底') +
                                            ' · ' +
                                            es.chars +
                                            ' 字')
                                    ),
                                    h('div', { className: 'dcc-row', key: 'acts', style: { gap: '6px' } }, [
                                      h(
                                        'button',
                                        {
                                          key: 'rc',
                                          type: 'button',
                                          className: 'dcc-btn sm',
                                          disabled: Boolean(busy),
                                          onClick: () =>
                                            runRecall({
                                              startSeq: es.range[0],
                                              endSeq: es.range[1],
                                              includeTools: recallIncludeTools,
                                            }),
                                        },
                                        '回查原话'
                                      ),
                                      !es.isDrop
                                        ? h(
                                            'button',
                                            {
                                              key: 'tg',
                                              type: 'button',
                                              className: 'dcc-btn sm',
                                              onClick: () => setExpandedSummarySeq(open ? null : es.seq),
                                            },
                                            open ? '收起正文' : '展开正文'
                                          )
                                        : null,
                                    ]),
                                  ]),
                                  es.isDrop
                                    ? null
                                    : open
                                      ? h('pre', { className: 'dcc-pre', key: 'bd' }, es.text)
                                      : h('p', { className: 'dcc-item-meta', key: 'pv', style: { margin: 0 } }, es.text.slice(0, 120)),
                                ])
                              })
                            )
                        : null,
                    ]),
                  ],
          ]),

          // 4. 全局压缩参数、提示词与调试日志
          draft
            ? h('div', { className: 'dcc-card', key: 'params' }, [
                h('h3', { key: 'h3' }, '4. 全局压缩参数、摘要提示词与调试日志'),
                h('div', { className: 'dcc-row', key: 'presets' }, [
                  h('span', { className: 'dcc-sub', key: 'lb' }, '快捷档位：'),
                  [
                    ['紧凑 50k / 6轮', 50000, 6, '紧凑触发：满 5 万字折叠，保留最近 6 轮'],
                    ['均衡 70k / 8轮', 70000, 8, '均衡推荐：满 7 万字折叠，保留最近 8 轮'],
                    ['宽松 100k / 12轮', 100000, 12, '长窗口记忆：满 10 万字折叠，保留最近 12 轮'],
                    ['自检 2k / 2轮', 2000, 2, '仅用于快速测试自检压缩链路（2000 字即触发），正式使用请切回 50k~100k 档'],
                  ].map(([label, tc, kr, tip]) =>
                    h(
                      'button',
                      {
                        key: label,
                        type: 'button',
                        title: tip,
                        className:
                          'dcc-btn sm ' +
                          (cfg.thresholdChars === tc && cfg.keepRecentTurns === kr ? 'on' : ''),
                        disabled: Boolean(busy),
                        onClick: () =>
                          runAction(
                            'preset',
                            '/config',
                            { thresholdChars: tc, keepRecentTurns: kr },
                            '已应用档位：' + label
                          ),
                      },
                      label
                    )
                  ),
                ]),
                h('div', { className: 'dcc-grid', key: 'g1' }, [
                  h('div', { className: 'dcc-field', key: 'tcp' }, [
                    h('label', null, '上下文占比基准（% · 默认 18，达到后计轮并压回该占比，0=纯字符模式）'),
                    h('input', {
                      className: 'dcc-input',
                      type: 'number',
                      min: 0,
                      max: 90,
                      value: draft.thresholdContextPercent,
                      onChange: (e) => setDraft({ ...draft, thresholdContextPercent: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'cgt' }, [
                    h('label', null, '达到基准后再聊几轮触发（默认 15，常用 15–20）'),
                    h('input', {
                      className: 'dcc-input',
                      type: 'number',
                      min: 0,
                      max: 100,
                      value: draft.contextPercentGraceTurns,
                      onChange: (e) => setDraft({ ...draft, contextPercentGraceTurns: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'tc' }, [
                    h('label', null, '兜底触发阈值（字符数 · 占比关闭或无真实窗口采样时生效）'),
                    h('input', {
                      className: 'dcc-input',
                      type: 'number',
                      value: draft.thresholdChars,
                      onChange: (e) => setDraft({ ...draft, thresholdChars: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'kr' }, [
                    h('label', null, '保留最近轮数'),
                    h('input', {
                      className: 'dcc-input',
                      type: 'number',
                      value: draft.keepRecentTurns,
                      onChange: (e) => setDraft({ ...draft, keepRecentTurns: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'ms' }, [
                    h('label', null, '单条摘要上限（字 · 模型/本地均生效，默认 4000）'),
                    h('input', {
                      className: 'dcc-input',
                      type: 'number',
                      value: draft.maxSummaryChars,
                      onChange: (e) => setDraft({ ...draft, maxSummaryChars: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'rmc' }, [
                    h('label', null, '单条回复上限（字 · 本地/兜底生效，40–2000，默认 300）'),
                    h('input', {
                      className: 'dcc-input',
                      type: 'number',
                      value: draft.replyMaxChars,
                      onChange: (e) => setDraft({ ...draft, replyMaxChars: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'rsl' }, [
                    h('label', null, '单条回复最多句数（1–10 · 本地/兜底生效，默认 2）'),
                    h('input', {
                      className: 'dcc-input',
                      type: 'number',
                      value: draft.replySentenceLimit,
                      onChange: (e) => setDraft({ ...draft, replySentenceLimit: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'mr' }, [
                    h('label', null, '每轮最多压缩段数 (1-10)'),
                    h('input', {
                      className: 'dcc-input',
                      type: 'number',
                      value: draft.maxRunsPerTurn,
                      onChange: (e) => setDraft({ ...draft, maxRunsPerTurn: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'mbc' }, [
                    h('label', null, '批量积攒字数门禁（0=关闭，默认 24000 · 护 KV Cache 防卡顿）'),
                    h('input', {
                      className: 'dcc-input',
                      type: 'number',
                      value: draft.minBatchChars,
                      onChange: (e) => setDraft({ ...draft, minBatchChars: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'mbt' }, [
                    h('label', null, '自动压缩最小轮次冷却（0=关闭，默认 6 轮）'),
                    h('input', {
                      className: 'dcc-input',
                      type: 'number',
                      value: draft.minBatchTurns,
                      onChange: (e) => setDraft({ ...draft, minBatchTurns: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field' + (draft.useLlm ? '' : ' muted'), key: 'tm' }, [
                    h('label', null, '单次摘要超时（毫秒 · 仅模型生效）'),
                    h('input', {
                      className: 'dcc-input',
                      type: 'number',
                      value: draft.llmTimeoutMs,
                      onChange: (e) => setDraft({ ...draft, llmTimeoutMs: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'an' }, [
                    h('label', null, '角色自称（可选，如小鱼）'),
                    h('input', {
                      className: 'dcc-input',
                      value: draft.assistantName,
                      onChange: (e) => setDraft({ ...draft, assistantName: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'un' }, [
                    h('label', null, '对用户称呼（可选，如主人）'),
                    h('input', {
                      className: 'dcc-input',
                      value: draft.userName,
                      onChange: (e) => setDraft({ ...draft, userName: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field' + (draft.useLlm ? '' : ' muted'), key: 'sp' }, [
                    h('label', null, '指定摘要 Provider（仅模型生效，留空跟会话）'),
                    h('input', {
                      className: 'dcc-input',
                      value: draft.summarizationProvider,
                      onChange: (e) => setDraft({ ...draft, summarizationProvider: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field' + (draft.useLlm ? '' : ' muted'), key: 'sm' }, [
                    h('label', null, '指定摘要 Model（仅模型生效，留空跟会话）'),
                    h('input', {
                      className: 'dcc-input',
                      value: draft.summarizationModel,
                      onChange: (e) => setDraft({ ...draft, summarizationModel: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'ig' }, [
                    h('label', null, '额外忽略唤醒（最高过滤优先级，逗号分隔）'),
                    h(CommaListInput, {
                      className: 'dcc-input',
                      placeholder: '如 my-wake, custom-*, rpc:my-bot-*',
                      value: draft.ignoreSourceKinds,
                      onChange: (nextVal) => setDraft({ ...draft, ignoreSourceKinds: nextVal }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'rmin' }, [
                    h('label', null, '二级合拢触发条数（≥4）'),
                    h('input', {
                      className: 'dcc-input',
                      type: 'number',
                      value: draft.rollupMinTombstones,
                      onChange: (e) => setDraft({ ...draft, rollupMinTombstones: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'rkeep' }, [
                    h('label', null, '二级合拢保留最近一级条数'),
                    h('input', {
                      className: 'dcc-input',
                      type: 'number',
                      value: draft.rollupKeepRecentTombstones,
                      onChange: (e) => setDraft({ ...draft, rollupKeepRecentTombstones: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'rbatch' }, [
                    h('label', null, '单批合拢条数（3–20）'),
                    h('input', {
                      className: 'dcc-input',
                      type: 'number',
                      value: draft.rollupBatchSize,
                      onChange: (e) => setDraft({ ...draft, rollupBatchSize: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'rmax' }, [
                    h('label', null, '阶段总览字数上限'),
                    h('input', {
                      className: 'dcc-input',
                      type: 'number',
                      value: draft.rollupMaxSummaryChars,
                      onChange: (e) => setDraft({ ...draft, rollupMaxSummaryChars: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'cat' }, [
                    h('label', null, '冷归档自动减重水位（温摘要字数阈值 · 默认 150000）'),
                    h('input', {
                      className: 'dcc-input',
                      type: 'number',
                      value: draft.coldArchiveTriggerChars,
                      onChange: (e) => setDraft({ ...draft, coldArchiveTriggerChars: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'cakr' }, [
                    h('label', null, '冷归档保留最近温摘要条数（2–100，默认 16）'),
                    h('input', {
                      className: 'dcc-input',
                      type: 'number',
                      value: draft.coldArchiveKeepRecent,
                      onChange: (e) => setDraft({ ...draft, coldArchiveKeepRecent: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'cabs' }, [
                    h('label', null, '单次冷归档外存批大小（3–80 条，默认 20）'),
                    h('input', {
                      className: 'dcc-input',
                      type: 'number',
                      value: draft.coldArchiveBatchSize,
                      onChange: (e) => setDraft({ ...draft, coldArchiveBatchSize: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'cami' }, [
                    h('label', null, '冷归档短印象字数上限（120–2000，默认 500）'),
                    h('input', {
                      className: 'dcc-input',
                      type: 'number',
                      value: draft.coldArchiveMaxImpressionChars,
                      onChange: (e) =>
                        setDraft({ ...draft, coldArchiveMaxImpressionChars: e.target.value }),
                    }),
                  ]),
                  h('div', { className: 'dcc-field', key: 'cadir' }, [
                    h('label', null, '自定义冷归档目录（留空则使用默认独立归档文件夹）'),
                    h('input', {
                      className: 'dcc-input',
                      placeholder: '留空使用默认独立目录',
                      value: draft.coldArchiveDir,
                      onChange: (e) => setDraft({ ...draft, coldArchiveDir: e.target.value }),
                    }),
                  ]),
                ]),
                h('div', { className: 'dcc-row', key: 'flags' }, [
                  h(
                    'button',
                    {
                      key: 'ul',
                      type: 'button',
                      className: 'dcc-btn',
                      onClick: () => setDraft({ ...draft, useLlm: !draft.useLlm }),
                    },
                    '模型生成摘要：' + (draft.useLlm ? '开' : '关（仅本地规则）')
                  ),
                  h(
                    'button',
                    {
                      key: 'ca',
                      type: 'button',
                      className: 'dcc-btn',
                      onClick: () =>
                        setDraft({ ...draft, coldArchiveEnabled: !draft.coldArchiveEnabled }),
                    },
                    '自动冷归档减重：' + (draft.coldArchiveEnabled ? '开（超水位自动外存）' : '关（仅手动）')
                  ),
                  SUPPORT_PROFILES
                    ? h(
                        'button',
                        {
                          key: 'td',
                          type: 'button',
                          className: 'dcc-btn',
                          onClick: () =>
                            setDraft({ ...draft, includeToolDigest: !draft.includeToolDigest }),
                        },
                        '工具精华与工程锚点：' + (draft.includeToolDigest ? '开（模型/本地均生效）' : '关')
                      )
                    : null,
                  SUPPORT_PROFILES
                    ? h(
                        'button',
                        {
                          key: 'aa',
                          type: 'button',
                          className: 'dcc-btn',
                          onClick: () =>
                            setDraft({
                              ...draft,
                              appendMissingAnchors: !draft.appendMissingAnchors,
                            }),
                        },
                        '折后工程锚点补漏：' + (draft.appendMissingAnchors ? '开' : '关')
                      )
                    : null,
                  h(
                    'button',
                    {
                      key: 'om',
                      type: 'button',
                      className: 'dcc-btn',
                      onClick: () =>
                        setDraft({
                          ...draft,
                          observationMaskingEnabled: !draft.observationMaskingEnabled,
                        }),
                    },
                    '0-Token 观察遮蔽：' + (draft.observationMaskingEnabled ? '开' : '关')
                  ),
                  h(
                    'button',
                    {
                      key: 'ps',
                      type: 'button',
                      className: 'dcc-btn',
                      onClick: () =>
                        setDraft({
                          ...draft,
                          phoneSkillsStripEnabled: !draft.phoneSkillsStripEnabled,
                        }),
                    },
                    '剥离历史 phone-skills：' + (draft.phoneSkillsStripEnabled ? '开' : '关')
                  ),
                  h(
                    'button',
                    {
                      key: 'ru',
                      type: 'button',
                      className: 'dcc-btn',
                      onClick: () => setDraft({ ...draft, rollupEnabled: !draft.rollupEnabled }),
                    },
                    '旧摘要二级合拢：' + (draft.rollupEnabled ? '开' : '关')
                  ),
                  h(
                    'button',
                    {
                      key: 'csched',
                      type: 'button',
                      className: 'dcc-btn',
                      onClick: () =>
                        setDraft({ ...draft, curateScheduleEnabled: !draft.curateScheduleEnabled }),
                    },
                    '定时反思自理兜底：' +
                      (draft.curateScheduleEnabled ? '开（空闲+时间窗内触发）' : '关（仅即时自主调用/手动）')
                  ),
                  h(
                    'button',
                    {
                      key: 'dbg',
                      type: 'button',
                      className: 'dcc-btn',
                      onClick: () => setDraft({ ...draft, debug: !draft.debug }),
                    },
                    '调试日志：' + (draft.debug ? '开' : '关')
                  ),
                ]),
                h('div', { className: 'dcc-grid', key: 'curate-grid', style: { marginTop: '8px' } }, [
                  h('div', { className: 'dcc-field', key: 'cp' }, [
                    h('label', null, '角色记忆自理权限（即时纠正 + 定时反思）'),
                    h(
                      'select',
                      {
                        className: 'dcc-input',
                        value: draft.curatePolicy,
                        onChange: (e) => setDraft({ ...draft, curatePolicy: e.target.value }),
                      },
                      [
                        h('option', { value: 'auto', key: 'auto' }, 'auto（允许钉住/重写旧摘要/标翻篇/同步开头，可撤销）'),
                        h('option', { value: 'pin_only', key: 'pin_only' }, 'pin_only（仅允许钉住原话）'),
                        h('option', { value: 'draft', key: 'draft' }, 'draft（仅存草稿待主人确认）'),
                        h('option', { value: 'off', key: 'off' }, 'off（关闭）'),
                      ]
                    ),
                  ]),
                  h('div', { className: 'dcc-field', key: 'cm' }, [
                    h('label', null, '定时反思执行模式（自动 B→A 降级）'),
                    h(
                      'select',
                      {
                        className: 'dcc-input',
                        value: draft.curateMode,
                        onChange: (e) => setDraft({ ...draft, curateMode: e.target.value }),
                      },
                      [
                        h('option', { value: 'auto', key: 'auto' }, 'auto（推荐：能用方案 B 主会话唤醒就用 B，否则自动切方案 A）'),
                        h('option', { value: 'wake', key: 'wake' }, 'wake（强制方案 B：主会话静默唤醒 + 自动折叠）'),
                        h('option', { value: 'background', key: 'background' }, 'background（强制方案 A：纯后台静默单轮）'),
                      ]
                    ),
                  ]),
                  h('div', { className: 'dcc-field', key: 'cws' }, [
                    h('label', null, '定时反思窗口开始 / 结束（HH:MM）'),
                    h('div', { className: 'dcc-row', style: { gap: '6px' } }, [
                      h('input', {
                        key: 'ws',
                        className: 'dcc-input',
                        type: 'text',
                        value: draft.curateWindowStart,
                        onChange: (e) => setDraft({ ...draft, curateWindowStart: e.target.value }),
                      }),
                      h('input', {
                        key: 'we',
                        className: 'dcc-input',
                        type: 'text',
                        value: draft.curateWindowEnd,
                        onChange: (e) => setDraft({ ...draft, curateWindowEnd: e.target.value }),
                      }),
                    ]),
                  ]),
                  h('div', { className: 'dcc-field', key: 'cmp' }, [
                    h('label', null, '最多钉住段数 / 占比上限（% · 默认 6 / 20）'),
                    h('div', { className: 'dcc-row', style: { gap: '6px' } }, [
                      h('input', {
                        key: 'pins',
                        className: 'dcc-input',
                        type: 'number',
                        min: 0,
                        max: 20,
                        value: draft.curateMaxPins,
                        onChange: (e) => setDraft({ ...draft, curateMaxPins: e.target.value }),
                      }),
                      h('input', {
                        key: 'pct',
                        className: 'dcc-input',
                        type: 'number',
                        min: 0,
                        max: 50,
                        value: draft.curateMaxPinPercent,
                        onChange: (e) => setDraft({ ...draft, curateMaxPinPercent: e.target.value }),
                      }),
                    ]),
                  ]),
                ]),
                h(
                  'div',
                  { className: 'dcc-banner' + (draft.useLlm ? '' : ' warn'), key: 'priority-hint' },
                  draft.useLlm
                    ? '摘要配置优先级：P1 路径总控（useLlm=开）> P2 字数硬上限（maxSummaryChars；回退本地时同时受 replyMaxChars / replySentenceLimit 控制）> P3 用户自定义 summaryPrompt（冲突时压过 compactProfile 默认风格）> P4 指定摘要模型 > 会话模型 > 失败回退本地规则；唤醒过滤：ignoreSourceKinds > 人类聊天桥保底 > 内置唤醒/跨对话桥唤醒过滤。'
                    : '注意（useLlm=关，仅本地规则模式）：下方摘要提示词（summaryPrompt）、折后锚点补漏与指定模型项均不会生效！当前优先级：P1 useLlm=关 > P2 单条摘要上限（maxSummaryChars）与单条回复保留额度（replyMaxChars / replySentenceLimit）> compactProfile & includeToolDigest（共同决定本地是否附带工程锚点）> P5 唤醒过滤（ignoreSourceKinds > 人类聊天桥降权保底 > 内置/跨对话桥唤醒过滤）。'
                ),
                h('div', { className: 'dcc-field' + (draft.useLlm ? '' : ' muted'), key: 'pr' }, [
                  h(
                    'label',
                    null,
                    draft.useLlm
                      ? '摘要提示词（summaryPrompt · 仅模型生效，优先级高于 compactProfile 默认风格）'
                      : '摘要提示词（summaryPrompt · 当前未生效：已关模型生成摘要，改本地信息量请调 maxSummaryChars）'
                  ),
                  h('textarea', {
                    className: 'dcc-textarea',
                    value: draft.summaryPrompt,
                    onChange: (e) => setDraft({ ...draft, summaryPrompt: e.target.value }),
                  }),
                ]),
                h('div', { className: 'dcc-row', key: 'save-row' }, [
                  h(
                    'button',
                    {
                      key: 'save',
                      type: 'button',
                      className: 'dcc-btn primary',
                      disabled: Boolean(busy),
                      onClick: () =>
                        runAction(
                          'save',
                          '/config',
                          {
                            ...(SUPPORT_PROFILES
                              ? {
                                  compactProfile: draft.compactProfile,
                                  includeToolDigest: draft.includeToolDigest,
                                  appendMissingAnchors: draft.appendMissingAnchors,
                                }
                              : {}),
                            observationMaskingEnabled: draft.observationMaskingEnabled,
                            phoneSkillsStripEnabled: draft.phoneSkillsStripEnabled,
                            thresholdChars: Number(draft.thresholdChars),
                            thresholdContextPercent: Number(draft.thresholdContextPercent),
                            contextPercentGraceTurns: Number(draft.contextPercentGraceTurns),
                            curatePolicy: draft.curatePolicy,
                            curateMode: draft.curateMode,
                            curateScheduleEnabled: draft.curateScheduleEnabled,
                            curateWindowStart: draft.curateWindowStart,
                            curateWindowEnd: draft.curateWindowEnd,
                            curateIdleMinutes: Number(draft.curateIdleMinutes),
                            curateCooldownHours: Number(draft.curateCooldownHours),
                            curateMaxPins: Number(draft.curateMaxPins),
                            curateMaxPinPercent: Number(draft.curateMaxPinPercent),
                            curateMaxRewritesPerPass: Number(draft.curateMaxRewritesPerPass),
                            keepRecentTurns: Number(draft.keepRecentTurns),
                            maxSummaryChars: Number(draft.maxSummaryChars),
                            replyMaxChars: Number(draft.replyMaxChars),
                            replySentenceLimit: Number(draft.replySentenceLimit),
                            assistantName: draft.assistantName,
                            userName: draft.userName,
                            useLlm: draft.useLlm,
                            summarizationProvider: draft.summarizationProvider,
                            summarizationModel: draft.summarizationModel,
                            maxRunsPerTurn: Number(draft.maxRunsPerTurn),
                            minBatchChars: Number(draft.minBatchChars),
                            minBatchTurns: Number(draft.minBatchTurns),
                            llmTimeoutMs: Number(draft.llmTimeoutMs),
                            rollupEnabled: draft.rollupEnabled,
                            rollupMinTombstones: Number(draft.rollupMinTombstones),
                            rollupKeepRecentTombstones: Number(draft.rollupKeepRecentTombstones),
                            rollupBatchSize: Number(draft.rollupBatchSize),
                            rollupMaxSummaryChars: Number(draft.rollupMaxSummaryChars),
                            coldArchiveEnabled: draft.coldArchiveEnabled,
                            coldArchiveTriggerChars: Number(draft.coldArchiveTriggerChars),
                            coldArchiveKeepRecent: Number(draft.coldArchiveKeepRecent),
                            coldArchiveBatchSize: Number(draft.coldArchiveBatchSize),
                            coldArchiveMaxImpressionChars: Number(draft.coldArchiveMaxImpressionChars),
                            coldArchiveDir: draft.coldArchiveDir,
                            ignoreSourceKinds: draft.ignoreSourceKinds,
                            debug: draft.debug,
                            summaryPrompt: draft.summaryPrompt,
                          },
                          draft.useLlm
                            ? '参数已保存并生效'
                            : '参数已保存（注意：当前为仅本地规则模式，summaryPrompt 暂不生效）'
                        ),
                    },
                    busy === 'save' ? '保存中…' : '保存参数'
                  ),
                  h(
                    'button',
                    {
                      key: 'rst',
                      type: 'button',
                      className: 'dcc-btn',
                      disabled: Boolean(busy),
                      onClick: () =>
                        runAction('reset-prompt', '/config', { resetPrompt: true }, '已恢复默认提示词'),
                    },
                    '恢复默认提示词'
                  ),
                  h(
                    'button',
                    {
                      key: 'sc',
                      type: 'button',
                      className: 'dcc-btn',
                      disabled: Boolean(busy),
                      onClick: runSelfCheckUi,
                    },
                    busy === 'self-check' ? '自检中…' : '一键自检'
                  ),
                  h(
                    'button',
                    {
                      key: 'lg',
                      type: 'button',
                      className: 'dcc-btn',
                      onClick: () => {
                        const next = !showLogs
                        setShowLogs(next)
                        if (next && !logData) loadLogs()
                      },
                    },
                    showLogs ? '收起调试日志' : '查看调试日志'
                  ),
                ]),

                selfCheckData
                  ? h(
                      'div',
                      {
                        key: 'sc-box',
                        className: 'dcc-banner ' + (selfCheckData.ok ? 'good' : 'warn'),
                        style: { display: 'flex', flexDirection: 'column', gap: '6px' },
                      },
                      [
                        h('div', { className: 'dcc-between', key: 'sch' }, [
                          h('strong', { key: 't' }, selfCheckData.summary || '自检结果'),
                          h(
                            'span',
                            { className: 'dcc-sub', key: 'd' },
                            (selfCheckData.durationMs ?? 0) + 'ms · 零 Token 消耗'
                          ),
                        ]),
                        ...(Array.isArray(selfCheckData.checks) ? selfCheckData.checks : []).map((chk) =>
                          h('div', { key: chk.id, style: { fontSize: '12px' } }, [
                            h('strong', { key: 's' }, (chk.ok ? '✓ ' : '✗ ') + chk.label + '：'),
                            chk.detail,
                          ])
                        ),
                      ]
                    )
                  : null,

                showLogs
                  ? h('div', { key: 'log-box', style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '4px' } }, [
                      h('div', { className: 'dcc-between', key: 'lh' }, [
                        h(
                          'span',
                          { className: 'dcc-sub', key: 'lp' },
                          logData?.logPath ? '日志文件：' + logData.logPath : '调试日志'
                        ),
                        h('div', { className: 'dcc-row', key: 'lops' }, [
                          h(
                            'button',
                            {
                              key: 'lref',
                              type: 'button',
                              className: 'dcc-btn sm',
                              disabled: Boolean(busy),
                              onClick: loadLogs,
                            },
                            busy === 'logs' ? '读取中…' : '刷新日志'
                          ),
                          h(
                            'button',
                            {
                              key: 'lclr',
                              type: 'button',
                              className: 'dcc-btn sm danger',
                              disabled: Boolean(busy),
                              onClick: () => setConfirmClearLog(true),
                            },
                            '清空日志'
                          ),
                        ]),
                      ]),
                      confirmClearLog
                        ? h('div', { className: 'dcc-confirm', key: 'lcf' }, [
                            h('span', { key: 'tx' }, '确认清空本地 debug.log 调试日志？'),
                            h('div', { className: 'dcc-row', key: 'bs' }, [
                              h(
                                'button',
                                {
                                  key: 'ok',
                                  type: 'button',
                                  className: 'dcc-btn sm primary',
                                  disabled: Boolean(busy),
                                  onClick: clearLogs,
                                },
                                '确认清空'
                              ),
                              h(
                                'button',
                                {
                                  key: 'no',
                                  type: 'button',
                                  className: 'dcc-btn sm',
                                  onClick: () => setConfirmClearLog(false),
                                },
                                '取消'
                              ),
                            ]),
                          ])
                        : null,
                      logData?.lines?.length > 0
                        ? h('pre', { className: 'dcc-pre', key: 'lt' }, logData.lines.join('\n'))
                        : h(
                            'p',
                            { className: 'dcc-sub', key: 'le' },
                            logData?.exists === false
                              ? '尚未生成 debug.log（需先开启「调试日志」开关并触发压缩）。'
                              : '日志为空。'
                          ),
                    ])
                  : null,
              ])
            : null,

          err ? h('p', { className: 'dcc-note bad', key: 'err' }, err) : null,
          note ? h('p', { className: 'dcc-note ok', key: 'note' }, note) : null,
        ])
      }

      const inject = ['slots']

      function removeStyle() {
        if (typeof document === 'undefined') return
        const el = document.getElementById(STYLE_ID)
        if (el) el.remove()
      }

      function apply(ctx) {
        if (!ctx || !ctx.slots) return
        const disposeHandle = (handle) => {
          if (typeof handle === 'function') handle()
          else if (handle && typeof handle.dispose === 'function') handle.dispose()
        }
        const register = () =>
          ctx.slots.register(
            { name: 'settings.section', id: NS, order: UI_PRESET.order, label: () => UI_PRESET.sectionLabel },
            WorkfishCompactSection
          )
        const mount = () => {
          const inj = ctx.slots.inject('settings.section', register, `${NS}: settings section`)
          return () => {
            disposeHandle(inj)
            removeStyle()
          }
        }
        if (typeof ctx.effect === 'function') {
          ctx.effect(mount, `${NS}: settings section`)
        } else {
          const cleanup = mount()
          try { if (typeof ctx.on === 'function') ctx.on('dispose', cleanup) } catch {}
          return cleanup
        }
      }

      exports.apply = apply
      exports.inject = inject
      exports[UI_PRESET.sectionName] = WorkfishCompactSection
      exports.sectionId = NS
      exports.order = UI_PRESET.order
      exports.inertProps = inertProps
      exports.CommaListInput = CommaListInput
      return module.exports
    },
  })
})()

