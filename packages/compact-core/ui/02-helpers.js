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

