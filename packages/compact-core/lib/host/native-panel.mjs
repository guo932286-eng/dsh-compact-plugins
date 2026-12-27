import {
  COMPACT_PROFILES,
  TARGET_MODES,
  bindSessionInConfig,
  discoverCompanionSessions,
  loadConfig,
  matchTargetSession,
  normalizeSid,
  resolveConfigPath,
  resolveDshHome,
  saveConfig,
  unbindSessionInConfig,
} from '../storage/config.mjs'
import { PRESET } from '../contracts/preset.mjs'
import { safeGetService } from '../contracts/host-compat.mjs'
import { runSelfCheck } from './self-check.mjs'

const PRESETS = PRESET.panelThresholds

function profileText(zh, profile) {
  if (profile === 'work') return L(zh, '偏工程干活', 'Work focus')
  if (profile === 'companion') return L(zh, '偏日常陪伴', 'Companion')
  return L(zh, '干活+陪伴双轨', 'Hybrid')
}

function isZh(locale) {
  return !String(locale ?? '').toLowerCase().startsWith('en')
}

function L(zh, zhText, enText) {
  return zh ? zhText : enText
}

function clip(text, max = 40) {
  const s = String(text ?? '')
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

function modeText(zh, mode) {
  if (mode === 'manual') return L(zh, '仅手动绑定', 'Manual only')
  if (mode === 'all') return L(zh, '全部会话', 'All sessions')
  return L(zh, '自动 + 绑定', 'Auto + bound')
}

function matchReasonText(zh, match) {
  if (!match) return L(zh, '未指定会话', 'No session')
  switch (match.reason) {
    case 'bound_session':
      return L(zh, '已手动绑定', 'Manually bound')
    case 'auto_detected':
      return L(zh, `自动识别 (${match.sources.join(', ')})`, `Auto (${match.sources.join(', ')})`)
    case 'matched_workdir':
      return L(zh, '工作区目录匹配', 'Matched workdir')
    case 'mode_all':
      return L(zh, '全部会话模式命中', 'All-sessions mode')
    case 'excluded':
      return L(zh, '已排除此会话', 'Excluded')
    case 'ephemeral_town_session':
      return L(zh, '临时小镇会话已跳过', 'Ephemeral town skipped')
    default:
      return L(zh, '未纳入压缩范围', 'Not matched')
  }
}

function presetFor(config) {
  const hit = PRESETS.find(
    (p) => p.thresholdChars === config.thresholdChars && p.keepRecentTurns === config.keepRecentTurns
  )
  return hit ? hit.value : ''
}

function resolveScopeSession(ctx, sessionId) {
  const sid = normalizeSid(sessionId)
  if (!sid) return null
  try {
    const sessionsSvc = safeGetService(ctx, 'sessions')
    return (
      sessionsSvc?.get?.(sessionId) ??
      sessionsSvc?.get?.(`session-${sid}`) ??
      sessionsSvc?.get?.(sid) ??
      null
    )
  } catch {
    return null
  }
}

function buildPanelSnapshot(ctx, scope, options, locale) {
  const zh = isZh(locale)
  const dshHome = resolveDshHome(ctx, options?.dshHome)
  const configPath = resolveConfigPath(ctx, options)
  const config = loadConfig(configPath)
  const discovery = discoverCompanionSessions({
    ctx,
    dshHome,
    fishHomeDir: options?.fishHomeDir,
    perchHomeDir: options?.perchHomeDir,
    homeJsonPath: options?.homeJsonPath,
    lockJsonPath: options?.lockJsonPath,
  })
  const sid = normalizeSid(scope?.sessionId)
  const liveSess = sid ? resolveScopeSession(ctx, scope?.sessionId) : null
  const cwd = String(liveSess?.header?.cwd ?? liveSess?.cwd ?? '').trim()
  const match = sid
    ? matchTargetSession(
        {
          sessionId: sid,
          cwd,
          header: liveSess?.header,
          agentPreset: liveSess?.agentPreset ?? liveSess?.header?.agentPreset,
        },
        config,
        { ctx, dshHome, discovery }
      )
    : null

  const autoCount = discovery.bySessionId.size
  const statusCallout = !config.enabled
    ? L(zh, '全局短期记忆压缩已停用。', 'Companion short-term compaction is currently paused.')
    : config.autoCompact === false
      ? sid
        ? match?.matched
          ? L(
              zh,
              '当前仅手动模式：对话结束不自动折叠，可在网页工作台或对话中手动压缩。',
              'Manual-only mode: use web workbench or chat tool to compact.'
            )
          : L(
              zh,
              `当前仅手动模式且会话未绑定（${matchReasonText(zh, match)}）。`,
              `Manual-only mode; chat not matched (${matchReasonText(zh, match)}).`
            )
        : L(
            zh,
            `仅手动模式：后台自动压缩已关（已发现 ${autoCount} 个陪伴会话）。`,
            `Manual-only: auto run paused (${autoCount} auto-detected).`
          )
      : sid
        ? match?.matched
          ? L(
              zh,
              `当前会话已纳入压缩（${matchReasonText(zh, match)}）。`,
              `This session will compact (${matchReasonText(zh, match)}).`
            )
          : L(
              zh,
              `当前会话暂未纳入压缩（${matchReasonText(zh, match)}），可点下方直接绑定。`,
              `This session is not matched (${matchReasonText(zh, match)}).`
            )
        : L(
            zh,
            `全局运行中：已自动发现 ${autoCount} 个陪伴会话，手动绑定 ${config.sessionIds.length} 个。`,
            `Active: ${autoCount} auto-detected, ${config.sessionIds.length} bound.`
          )

  return {
    configPath,
    config,
    match,
    sid,
    data: {
      calloutText: statusCallout,
      globalState: config.enabled ? L(zh, '已开启', 'Enabled') : L(zh, '已停用', 'Disabled'),
      autoCompactState:
        config.autoCompact !== false ? L(zh, '已开启', 'Auto on') : L(zh, '仅手动', 'Manual only'),
      profileLabel: profileText(zh, config.compactProfile),
      modeLabel: modeText(zh, config.targetMode),
      thresholdLabel: `${Math.round(config.thresholdChars / 1000)}k / ${config.keepRecentTurns}${L(zh, '轮', 't')}`,
      llmLabel: config.useLlm
        ? config.summarizationModel || L(zh, '自动复用会话模型', 'Session model')
        : L(
            zh,
            `仅本地规则（上限 ${config.maxSummaryChars} 字 · 提示词不生效）`,
            `Local only (${config.maxSummaryChars} chars · prompt off)`
          ),
      autoCountText: `${autoCount} ${L(zh, '个自动识别', 'auto')} · ${config.sessionIds.length} ${L(zh, '个绑定', 'bound')}`,
      sessionMatchText: match ? matchReasonText(zh, match) : L(zh, '全局入口打开', 'Global view'),
      presetValue: presetFor(config),
      stamp: new Date().toLocaleTimeString(),
    },
  }
}

export function createNativePanel(ctx, options = {}) {
  function view(scope, caps) {
    const zh = isZh(caps?.locale)
    const snap = buildPanelSnapshot(ctx, scope, options, caps?.locale)
    const tone = !snap.config.enabled
      ? 'warn'
      : snap.sid
        ? snap.match?.matched
          ? 'good'
          : 'info'
        : 'good'

    const globalActions = [
      {
        label: snap.config.enabled ? L(zh, '停用压缩', 'Pause') : L(zh, '开启压缩', 'Enable'),
        action: 'toggle-enabled',
        icon: 'power',
        style: 'primary',
      },
      {
        label:
          snap.config.autoCompact !== false
            ? L(zh, '切为仅手动', 'Manual only')
            : L(zh, '开启自动触发', 'Enable auto'),
        action: 'toggle-auto',
        icon: 'settings',
      },
      ...(PRESET.supportProfiles
        ? [
            {
              label: L(zh, '切换档位', 'Profile'),
              action: 'cycle-profile',
              icon: 'summary',
            },
            {
              label: L(zh, '切换模式', 'Mode'),
              action: 'cycle-mode',
              icon: 'settings',
            },
          ]
        : [
            {
              label: L(zh, '切换模式', 'Switch mode'),
              action: 'cycle-mode',
              icon: 'settings',
            },
          ]),
      {
        label: L(zh, '自检', 'Self-check'),
        action: 'self-check',
        icon: 'check',
      },
    ]

    const sessionActions = snap.sid
      ? [
          {
            label: L(zh, '绑定此会话', 'Bind chat'),
            action: 'bind-session',
            icon: 'pin',
          },
          {
            label: L(zh, '排除此会话', 'Exclude chat'),
            action: 'exclude-session',
            icon: 'clear',
          },
        ]
      : []

    return {
      type: 'stack',
      title: L(zh, PRESET.panelTitleZh, PRESET.panelTitleEn),
      children: [
        {
          type: 'callout',
          text: { $: 'data.calloutText' },
          tone,
        },
        {
          type: 'keyValue',
          items: [
            [L(zh, '总开关', 'Status'), { $: 'data.globalState' }],
            [L(zh, '自动触发', 'Auto run'), { $: 'data.autoCompactState' }],
            ...(PRESET.supportProfiles
              ? [[L(zh, '压缩风格', 'Profile'), { $: 'data.profileLabel' }]]
              : []),
            [L(zh, '匹配模式', 'Mode'), { $: 'data.modeLabel' }],
            [L(zh, '阈值/保留', 'Threshold'), { $: 'data.thresholdLabel' }],
            [L(zh, '摘要模型', 'Model'), { $: 'data.llmLabel' }],
            ...(PRESET.supportProfiles
              ? []
              : [[L(zh, '覆盖会话', 'Coverage'), { $: 'data.autoCountText' }]]),
            [L(zh, '当前会话', 'This chat'), { $: 'data.sessionMatchText' }],
          ],
        },
        {
          type: 'actions',
          items: globalActions,
        },
        ...(sessionActions.length > 0
          ? [
              {
                type: 'actions',
                items: sessionActions,
              },
            ]
          : []),
        {
          type: 'text',
          text: L(zh, '快捷档位（触发字数 / 保留最近轮数）：', 'Quick presets (threshold / keep turns):'),
          tone: 'muted',
        },
        {
          type: 'options',
          id: 'preset',
          selected: { $: 'data.presetValue' },
          options: PRESETS.map((p) => ({
            label: L(zh, p.zh, p.en),
            value: p.value,
          })),
        },
      ],
    }
  }

  function data(scope, emit, caps) {
    try {
      const snap = buildPanelSnapshot(ctx, scope, options, caps?.locale)
      emit(snap.data)
    } catch (err) {
      const zh = isZh(caps?.locale)
      emit({
        calloutText: L(zh, `读取状态失败：${clip(err?.message || String(err), 36)}`, 'Failed to load'),
        globalState: '—',
        autoCompactState: '—',
        modeLabel: '—',
        thresholdLabel: '—',
        llmLabel: '—',
        autoCountText: '—',
        sessionMatchText: '—',
        presetValue: '',
      })
    }
    return () => {}
  }

  const actions = {
    'toggle-enabled'(scope, event) {
      const zh = isZh(event?.locale)
      const configPath = resolveConfigPath(ctx, options)
      const cur = loadConfig(configPath)
      const next = saveConfig({ enabled: !cur.enabled }, configPath)
      const snap = buildPanelSnapshot(ctx, scope, options, event?.locale)
      return {
        toast: clip(
          L(zh, next.enabled ? '已开启记忆压缩' : '已停用记忆压缩', next.enabled ? 'Compaction enabled' : 'Compaction paused'),
          40
        ),
        refresh: true,
        patch: snap.data,
      }
    },

    'toggle-auto'(scope, event) {
      const zh = isZh(event?.locale)
      const configPath = resolveConfigPath(ctx, options)
      const cur = loadConfig(configPath)
      const next = saveConfig({ autoCompact: !(cur.autoCompact !== false) }, configPath)
      const snap = buildPanelSnapshot(ctx, scope, options, event?.locale)
      return {
        toast: clip(
          L(
            zh,
            next.autoCompact ? '已开启自动压缩' : '已切为仅手动模式',
            next.autoCompact ? 'Auto compact on' : 'Manual-only mode'
          ),
          40
        ),
        refresh: true,
        patch: snap.data,
      }
    },

    'cycle-profile'(scope, event) {
      const zh = isZh(event?.locale)
      const configPath = resolveConfigPath(ctx, options)
      const cur = loadConfig(configPath)
      const idx = COMPACT_PROFILES.indexOf(cur.compactProfile)
      const nextProfile = COMPACT_PROFILES[(idx + 1) % COMPACT_PROFILES.length]
      saveConfig({ compactProfile: nextProfile }, configPath)
      const snap = buildPanelSnapshot(ctx, scope, options, event?.locale)
      return {
        toast: clip(L(zh, `风格：${profileText(zh, nextProfile)}`, `Profile: ${profileText(zh, nextProfile)}`), 40),
        refresh: true,
        patch: snap.data,
      }
    },

    'cycle-mode'(scope, event) {
      const zh = isZh(event?.locale)
      const configPath = resolveConfigPath(ctx, options)
      const cur = loadConfig(configPath)
      const idx = TARGET_MODES.indexOf(cur.targetMode)
      const nextMode = TARGET_MODES[(idx + 1) % TARGET_MODES.length]
      saveConfig({ targetMode: nextMode }, configPath)
      const snap = buildPanelSnapshot(ctx, scope, options, event?.locale)
      return {
        toast: clip(L(zh, `模式：${modeText(zh, nextMode)}`, `Mode: ${modeText(zh, nextMode)}`), 40),
        refresh: true,
        patch: snap.data,
      }
    },

    'bind-session'(scope, event) {
      const zh = isZh(event?.locale)
      const sid = normalizeSid(scope?.sessionId)
      if (!sid) {
        return { toast: clip(L(zh, '请从具体对话详情页打开面板来绑定', 'Open from a chat to bind'), 40) }
      }
      const configPath = resolveConfigPath(ctx, options)
      bindSessionInConfig(sid, configPath)
      const snap = buildPanelSnapshot(ctx, scope, options, event?.locale)
      return {
        toast: clip(L(zh, '已绑定当前会话', 'Chat bound'), 40),
        refresh: true,
        patch: snap.data,
      }
    },

    'exclude-session'(scope, event) {
      const zh = isZh(event?.locale)
      const sid = normalizeSid(scope?.sessionId)
      if (!sid) {
        return { toast: clip(L(zh, '请从具体对话详情页打开面板来排除', 'Open from a chat to exclude'), 40) }
      }
      const configPath = resolveConfigPath(ctx, options)
      unbindSessionInConfig(sid, configPath, { addToExclude: true })
      const snap = buildPanelSnapshot(ctx, scope, options, event?.locale)
      return {
        toast: clip(L(zh, '已排除当前会话', 'Chat excluded'), 40),
        refresh: true,
        patch: snap.data,
      }
    },

    preset(scope, event) {
      const zh = isZh(event?.locale)
      const picked =
        typeof event?.value === 'string'
          ? event.value
          : typeof event?.value?.value === 'string'
            ? event.value.value
            : ''
      const found = PRESETS.find((p) => p.value === picked)
      if (!found) {
        return { toast: clip(L(zh, '未知档位', 'Unknown preset'), 40) }
      }
      const configPath = resolveConfigPath(ctx, options)
      saveConfig(
        { thresholdChars: found.thresholdChars, keepRecentTurns: found.keepRecentTurns },
        configPath
      )
      const snap = buildPanelSnapshot(ctx, scope, options, event?.locale)
      return {
        toast: clip(L(zh, `已切到 ${found.zh}`, `Preset: ${found.en}`), 40),
        refresh: true,
        patch: snap.data,
      }
    },

    'self-check'(scope, event) {
      const zh = isZh(event?.locale)
      const res = runSelfCheck(ctx, options)
      const snap = buildPanelSnapshot(ctx, scope, options, event?.locale)
      return {
        toast: clip(
          res.ok
            ? L(zh, `自检通过 ${res.passed}/${res.total}`, `Self-check OK ${res.passed}/${res.total}`)
            : L(zh, `自检异常 ${res.passed}/${res.total}`, `Self-check fail ${res.passed}/${res.total}`),
          40
        ),
        refresh: true,
        patch: {
          ...snap.data,
          calloutText: res.summary,
        },
      }
    },
  }

  return { view, data, actions }
}
