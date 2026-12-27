export const COMPACT_PROFILES = Object.freeze(['hybrid', 'work', 'companion'])

export const PROFILE_PROMPTS = Object.freeze({
  hybrid: [
    '请将以下较早的对话与干活记录压缩为一条「干活+陪伴双轨」短期记忆事实备忘：',
    '1. 【对话与约定】优先保留对方（用户）真正说过的有内容的原话、需求、情绪、日常细节、明确拍板的决定与未完待办；我自己的回复只用平实短句记关键结论、承诺与待办，不要照搬我过去端着、书面长句、排比式认错或自我剖析的说话腔调；若对方中途纠正过我的语气、称呼、身份设定或相处方式，只记录最新达成的共识，不要复读旧说法或旧口吻；',
    '2. 【改动与工程锚点】如本段涉及写代码、排障、配置或运行命令，必须保留改动过的文件路径/符号、关键命令与验证结果（通过/失败及根因）、commit/版本/路由等硬锚点；纯闲聊段无需硬写工程区；',
    '3. 略去「试试」「继续」「好的」等纯短口令及重复试错废日志，每条尽量带日期或场景，用简洁要点记经过（第一人称「我」仅用于指代自己，不仿写修辞、不写评价），严格控制在字数上限以内。',
  ].join('\n'),
  work: [
    '请将以下较早的工程协作记录压缩为一条简洁可续接的工程台账备忘：',
    '1. 最高优先级保留：明确需求与技术判决及理由、改动过的文件路径/行号/符号、执行过的关键命令与测试结果、报错原文与根因、commit/版本号、以及尚未完成的 Open TODO；',
    '2. 略去寒暄、纯口令与冗长的中间试错日志，保留后续能直接接着干活所需的硬信息；',
    '3. 尽量带上时间与具体路径，严格控制在字数上限以内。',
  ].join('\n'),
  companion: [
    '请将以下较早的对话与工具调用记录压缩为一段简洁的短期记忆事实备忘：',
    '1. 优先保留对方（用户）真正说过的有内容的原话、想法、情绪、日常琐事、人物互动、约定与没做完的事；我自己的回复只用平实短句记事实结论、承诺与待办，不要照搬我过去端着、书面长句、排比式认错或自我剖析的说话腔调。',
    '2. 若对方中途纠正过我的语气、称呼、身份设定或相处方式，只记录最新达成的共识与改动结论，不要复读已经被纠正掉的旧说法或旧口吻。',
    '3. 略去「试试」「查」「继续」「看看」「好了」这类纯操作短口令，以及冗长的工具参数、报错堆栈与重复试错过程，绝不让它们挤占双方真正说过的话。',
    '4. 每条尽量带上日期或场景，用简洁要点记经过（第一人称「我」仅用于指代自己，不仿写修辞、不写评价、不替当事人下判断），严格控制在字数上限以内。',
  ].join('\n'),
})

export const PRESET = Object.freeze({
  variant: 'companion',
  packageName: 'dsh-companion-compact',
  configDirName: 'companion-compact',
  apiPrefix: '/companion-compact/api',
  toolName: 'companion_compact_config',
  tombstoneSourceKind: 'plugin:dsh-companion-compact',
  curateWakeSourceKind: 'plugin:dsh-companion-compact-curate',
  panelId: 'compact',
  panelTitleZh: '短期记忆压缩',
  panelTitleEn: 'Companion Compact',
  panelThresholds: Object.freeze([
    { value: '40k_6', thresholdChars: 40000, keepRecentTurns: 6, zh: '40k / 6轮', en: '40k / 6t' },
    { value: '60k_8', thresholdChars: 60000, keepRecentTurns: 8, zh: '60k / 8轮', en: '60k / 8t' },
    { value: '90k_12', thresholdChars: 90000, keepRecentTurns: 12, zh: '90k / 12轮', en: '90k / 12t' },
    { value: '2k_2', thresholdChars: 2000, keepRecentTurns: 2, zh: '自检 2k / 2轮', en: 'Test 2k / 2t' },
  ]),
  supportProfiles: false,
  defaultCompactProfile: 'companion',
  defaultThresholdChars: 60000,
  defaultIncludeToolDigest: false,
  defaultAppendMissingAnchors: false,
  defaultObservationMaskingEnabled: false,
  defaultObservationMaskMinChars: 1200,
  defaultPhoneSkillsStripEnabled: true,
  defaultSummaryPrompt: PROFILE_PROMPTS.companion,
  profilePrompts: PROFILE_PROMPTS,
  toolDescription:
    '管理通用陪伴短期记忆压缩插件（dsh-companion-compact）并支持回查原话与自主记忆自理：当需要翻回被折叠的历史原话时调 recall；当对方纠正你的语气/称呼/设定、你发现旧摘要明显端着或失真、或想钉住刚达成的重要共识原话时，可调 curate_list / pin / unpin / rewrite_summary / mark_foldable / sync_identity_head 整理记忆（普通日常闲聊不要频繁调用）；也支持状态查询、只读体检、冷归档翻阅、参数调整与立即压缩。',
  useLlmDescription:
    '摘要路径总控开关：是否启用原生模型生成摘要（默认 true；设为 false 时直接走本地规则，summaryPrompt 与模型路由项不生效，本地摘要信息量改由 maxSummaryChars 控制）。',
  selfCheckSummaryTags: '多帧 .zstd / 桥唤醒过滤 / 代码块安全折叠正常',
  ui: Object.freeze({
    ns: 'dsh-companion-compact',
    apiPrefix: '/companion-compact/api',
    styleId: 'dsh-companion-compact-style',
    dismissKey: 'dcc_dismissed_update_ver',
    sectionName: 'CompanionCompactSection',
    sectionLabel: '记忆压缩',
    order: 12,
    title: '通用陪伴记忆压缩 · 完整工作台',
    subtitle:
      '非破坏性原位折叠早期过程，优先保留用户原话；可随时切换「仅手动模式」，并在网页端检视选区、预览草稿与执行压缩。',
    manualInstallCmd: 'dsh plugin --profile web add ./dsh-companion-compact-<版本>.tgz',
    defaultThresholdChars: 60000,
    supportProfiles: false,
  }),
})
