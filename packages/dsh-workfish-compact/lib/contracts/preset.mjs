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
    '请将以下较早的对话记录压缩为一条简洁的日常陪伴事实备忘：',
    '1. 优先保留对方（用户）真正说过的有内容的原话、想法、情绪、日常琐事、人物互动、约定与没做完的事；我自己的回复只用平实短句记事实结论、承诺与待办，不要照搬我过去端着、书面长句、排比式认错或自我剖析的说话腔调；',
    '2. 若对方中途纠正过我的语气、称呼、身份设定或相处方式，只记录最新达成的共识与改动结论，不要复读已经被纠正掉的旧说法或旧口吻；',
    '3. 略去纯操作短口令与冗长工具细节，每条尽量带上日期或场景，用简洁要点记经过（第一人称「我」仅用于指代自己，不仿写修辞、不写评价），严格控制在字数上限以内。',
  ].join('\n'),
})

export const PRESET = Object.freeze({
  variant: 'workfish',
  packageName: 'dsh-workfish-compact',
  configDirName: 'workfish-compact',
  apiPrefix: '/workfish-compact/api',
  toolName: 'workfish_compact_config',
  tombstoneSourceKind: 'plugin:dsh-workfish-compact',
  curateWakeSourceKind: 'plugin:dsh-workfish-compact-curate',
  panelId: 'workfish-compact',
  panelTitleZh: '工具鱼记忆压缩',
  panelTitleEn: 'Workfish Compact',
  panelThresholds: Object.freeze([
    { value: '50k_6', thresholdChars: 50000, keepRecentTurns: 6, zh: '50k / 6轮', en: '50k / 6t' },
    { value: '70k_8', thresholdChars: 70000, keepRecentTurns: 8, zh: '70k / 8轮', en: '70k / 8t' },
    { value: '100k_12', thresholdChars: 100000, keepRecentTurns: 12, zh: '100k / 12轮', en: '100k / 12t' },
    { value: '2k_2', thresholdChars: 2000, keepRecentTurns: 2, zh: '自检 2k / 2轮', en: 'Test 2k / 2t' },
  ]),
  supportProfiles: true,
  defaultCompactProfile: 'hybrid',
  defaultThresholdChars: 70000,
  defaultIncludeToolDigest: true,
  defaultAppendMissingAnchors: true,
  defaultObservationMaskingEnabled: true,
  defaultObservationMaskMinChars: 1200,
  defaultPhoneSkillsStripEnabled: true,
  defaultSummaryPrompt: PROFILE_PROMPTS.hybrid,
  profilePrompts: PROFILE_PROMPTS,
  toolDescription:
    '管理工具鱼（干活+陪伴双轨）短期记忆压缩插件（dsh-workfish-compact）并支持回查原话与自主记忆自理：当需要翻回被折叠的历史原话时调 recall；当对方纠正你的语气/称呼/设定、你发现旧摘要明显端着或失真、或想钉住刚达成的重要共识原话时，可调 curate_list / pin / unpin / rewrite_summary / mark_foldable / sync_identity_head 整理记忆（普通日常闲聊不要频繁调用）；也支持只读体检、切换 hybrid/work/companion 档位、状态查询与排队立即压缩。',
  useLlmDescription:
    '摘要路径总控开关：是否启用原生模型生成摘要（默认 true；设为 false 时直接走本地规则，summaryPrompt、折后锚点补漏与模型路由项不生效，本地摘要由 maxSummaryChars、compactProfile 与 includeToolDigest 控制）。',
  selfCheckSummaryTags: '三档分化 / 多帧 .zstd / 信号防误报正常',
  ui: Object.freeze({
    ns: 'dsh-workfish-compact',
    apiPrefix: '/workfish-compact/api',
    styleId: 'dsh-workfish-compact-style',
    dismissKey: 'dwc_dismissed_update_ver',
    sectionName: 'WorkfishCompactSection',
    sectionLabel: '工具鱼记忆压缩',
    order: 13,
    title: '工具鱼记忆压缩 · 干活+陪伴双轨工作台',
    subtitle:
      '同时兼顾日常原话与工程干活：提取工具改动/报错精华、折后自动补齐漏掉的改动文件锚点、支持按 seq/关键词只读回查原话与旧摘要二级合拢。',
    manualInstallCmd: 'dsh plugin --profile web add ./dsh-workfish-compact-<版本>.tgz',
    defaultThresholdChars: 70000,
    supportProfiles: true,
  }),
})
