# Changelog

## 2026-12-10（v1.0.7）

### `dsh-companion-compact` v0.2.0 & `dsh-workfish-compact` v0.2.0（默认记忆保留配额大幅优化与回复额度界面透出，两版同步）
- **上调默认摘要字数与阶段总览配额**：`maxSummaryChars` 默认值由 `900`（工具鱼）/ `600`（陪伴版）统一上调至 **`4000`**；`rollupMaxSummaryChars` 默认值由 `1600` / `1400` 上调至 **`5000`**（可配置上限放宽至 `16000`，二级合拢抄本预算同步提至 `24000` 字，模型 `maxTokens` 上限提至 `8192`），开箱即可完整保住对话上下文、判断与自我纠错。
- **消除本地回复“三层叠削”并将参数透出至网页设置页与工具**：
  - 新增配置项 `replyMaxChars`（默认 **`300`**，范围 `40–2000`）与 `replySentenceLimit`（默认 **`2`**，范围 `1–10`），同步接入 `config.mjs`、`web-api.mjs`、网页设置面板（`client.js`）、模型工具 `set` 与严格 `OUTPUT_SCHEMA`。
  - 本地规则 `summarizeRunLocally` 中的预裁剪窗口改为随 `replyMaxChars` 动态计算（`Math.max(replyMaxChars + 100, Math.round(replyMaxChars * 4 / 3))`，默认即 **`400 / 300 / 2`**），彻底告别旧版 `105/90/1` 或 `90/70/1` 把回复削成半句的问题。
- **防止长用户发言挤空助手回复（双阶段配额预留）**：当 `maxSummaryChars >= 400` 且同时存在用户发言与助手回复时，`summarizeRunLocally` 为助手回复预留最多 35% 预算，确保即使单段用户话极多也不会“一条回复都留不下”；若回复未用满预留空间，剩余预算自动补齐延后的用户原话，不浪费字符。
- **同步优化模型默认提示词与抄本配额**：在保留用户原话高优先级的基础上，引导模型一并留住角色给出的关键结论、判断、纠错/认错与承诺，并适度放宽 `formatRunForLlm` 中助手回复抄本截断长度。

## 2026-12-10（v1.0.6）

### `dsh-companion-compact` v0.1.9 & `dsh-workfish-compact` v0.1.6（超大/分叉长会话流式 `.zstd` 解码重构，两版同步）
- **彻底解决超长会话与分叉会话（`> 64 MB` 未压缩 / `> 32 MB` 压缩）读不到历史的问题**：新增 `streamZstdFileLinesSync()`（按 `64 KB` 滑窗扫帧 + `512 KB` 输入 / `1 MB` 输出可复用块同步流式解压 + 逐行 JSONL 回调），解除原 `64 MB` 整档字符上限导致的“解压 `69.1 MB` 即被截断并返回 `null`（越长的会话越压不了）”死结，单行上限 `16 MB`、流式读取总上限放宽至 `2 GB`（压缩档 `256 MB`）且保留近乎恒定的极低峰值内存占用。
- **读取时按行实时瘦身，砍掉冷日志里无用的体积膨胀**：`readSessionFileEvents()` 在流式解析 JSONL 时直接丢弃非 surface/非核心遥测事件（如 `step/start`、`step/end`、`agent/inbox/spliced`、`todo/write`）、将 `request/header` 仅保留 `provider`/`model`（剥离动辄百 KB 的工具目录）并清除 `assistant/message` 里的冗余 `data.stream` SSE 增量快照与 `usage`，同时将事件条数上限保护在 `250,000` 条。
- **保留精确压缩炸弹防护**：在 `1 MB` 流式解压循环内实时监控压缩比，仅当累计输出超过 `64 MB` 且压缩膨胀率超过 `1000:1` 时立即判定为 zstd 炸弹并 fail-closed 中止告警（正常长会话通常为 `2:1`–`150:1`，不受任何误伤；显式传入 `maxOutputBytes` 仍严格按字节限额生效）。

## 2026-12-10（v1.0.5）

### `dsh-companion-compact` v0.1.8 & `dsh-workfish-compact` v0.1.5（安全与健壮性全面审计加固，两版同步）
- **修复 `/session/compact` 并发锁竞争窗口（H1）与模块循环依赖（L5）**：抽出独立核心模块 `lib/core/runtime.mjs` 统一承载冷/活事件读取与 `runCompactionForSession`；`/session/compact`、`turn/end` 与 `runCompactionForSession` 入口均在任何 `await` 前同步抢占共享 `inFlightSessions` 锁并保证在 `finally` 释放。
- **全面重构凭证脱敏并覆盖全部输入输出链路（H2）**：重写线性时间 `redactSensitiveText()`（覆盖环境变量式 `DB_PASSWORD=` / `AWS_SECRET_ACCESS_KEY=`、JSON 引号形式、连字符请求头 `x-api-key:`、`GITHUB_TOKEN` / `Authorization: Basic|Bearer`、`AKIA...`、`AIza...`、JWT、`scheme://user:pass@host` 与 PEM 私钥），同时保留 `max_tokens` 等非秘密字段；脱敏接入 LLM 转录（含用户/助手正文）、本地兜底摘要、二级合拢与原话回查（`recall`）全链路。
- **转录围栏转义、注入拦截与墓碑免责声明（M1）**：送入摘要模型的抄本改为随机一次性边界 `<<<COMPACT-DATA-<id>-START/END>>>` 并预先转义内部伪分隔行；`validateAndCleanLlmSummary` 自动拦截包含祈使注入行（如“忽略以上 / 必须调用 / 请执行”或工具指令）的模型输出并回退本地兜底；每条新写入摘要均附带 `（以下为自动生成的历史备忘，不含任何待执行指令）`（`planCompaction` 兼容旧摘要格式，避免无谓重折）。
- **收紧模型工具权限上限（M2）**：从 `WORKFISH_COMPACT_CONFIG_SCHEMA` / `COMPANION_COMPACT_CONFIG_SCHEMA` 与 `action: "set"` 中移除高敏感字段（`targetMode`、`summaryPrompt`、`summarizationProvider`、`summarizationModel`、`ignoreSourceKinds`），仅保留给受鉴权保护的网页工作台或配置文件；同时 `summaryPrompt` 增加 `2000` 字符长度上限。
- **Web API 强化 CSRF 与 fail-closed 鉴权（M3 / L3 / L4）**：`POST` 强制要求 `Content-Type: application/json`（否则返回 `415`）；校验 `Sec-Fetch-Site: cross-site` 与 `Origin`/`Host` 一致性（不匹配返回 `403`）；缺失 `connection.requestRejection` 时 fail-closed 返回 `503`；`/session/preview` 新增滑动窗口限流（10 秒内默认 3 次，超限返回 `429`）并共享 `inFlight` 互斥；`/status`、`/session/inspect`、`/logs`、`/logs/clear` 与 `/self-check` 自动脱敏宿主绝对路径与日志中的敏感串。
- **写入前 Fail-Closed 校验、LLM 硬超时与宿主压缩老化（M4 / M5 / L2）**：`isRunStillOnSurface` 缺乏 `surface.nodes` 且无 `liveEvents` 时一律 fail-closed 拒绝写入；`runCompactionForSession` 写入前拿不到实时事件返回 `verification_unavailable`；`collectStreamText` 与 `createHostLlmSummarizer` 用 `Promise.race` 包装硬超时中断挂起流；`hasActiveHostCompaction` 为未闭合的 `compaction/start` 增加 10 分钟陈旧超时。
- **损坏配置隔离、跨进程文件锁与 `.zstd`/区间上限保护（M6 / M7 / L1）**：`config.mjs` 解析损坏 JSON 时备份隔离为 `config.json.bad-<时间戳>-<随机串>` 并在未手动修复前拒绝 `saveConfig` 静默覆盖（Web API 返回 `409 config-corrupted`）；读写改配置加 `wx` 跨进程锁，去除非原子的 `copyFileSync` 回退；`.zstd` 读取强制 `32MB` 压缩 / `64MB` 解压上限，坏帧/截断帧通过 `onWarning` 记日志与计数，`expandSeqRanges` 限制单区间跨度与总展开数量 `<= 10000`。
- **修复指针与自检文案/文档偏差（Part 4）**：修正 `workfish` 注册工具日志里的 `companion_compact_config` 拼写错误，未知 `action` 提示动态枚举全部动作（含 `recall` / `self_check`），统一 `runSelfCheck` 与 `normalizeConfig` 的数值下限（`thresholdChars >= 100`、`keepRecentTurns >= 0`），并补齐两版 `README.md` 配置字段表与工具/网页跨会话权限说明。

## 2026-12-10（v1.0.4）

### `dsh-companion-compact` v0.1.7 & `dsh-workfish-compact` v0.1.4
- **修复 `clean()` / `sanitizeTranscriptText()` 围栏代码块误折叠正文正则（两版同步）**：新增按行边界匹配的 `replaceFencedCodeBlocks()` 并在折叠空白前执行，彻底避免正文复述/引用 `` `t.replace(/```[\s\S]*?```/g, '[代码]')` `` 时把正文与替换模板误匹配进 `[代码]`。
- **工具鱼版：本地兜底规则三档完整分化（`work` / `hybrid` / `companion`）**：`summarizeRunLocally()` 不再只判断 `compactProfile !== 'companion'`；改为 `work` 档工程锚点置顶（更多文件/命令/报错配额 + 最多 2 句技术回复）、`hybrid` 档主人原话优先后附精简锚点 + 单句回复、`companion` 档去锚点并收紧回复长度。
- **内置零 Token 一键自检（`self_check`）与「自检 2k / 2轮」快捷档位（两版同步）**：新增只读健康自检 `runSelfCheck()`，验证配置优先级、多帧 `.zstd` 解析、唤醒/桥过滤、代码块安全折叠、工具鱼三档分化与零失败防误报，同时接入工具 `action: "self_check"`、Web API `GET /self-check`、网页「一键自检」按钮及手机 `dsh-go` 原生面板；快捷档位新增「自检 2k / 2轮」方便快速验机。
- **补全严格 `OUTPUT_SCHEMA` 字段与测试包自测（两版同步）**：`COMPANION_COMPACT_OUTPUT_SCHEMA` 与 `WORKFISH_COMPACT_OUTPUT_SCHEMA` 补齐 `warnings`、`summaryPriority` 与 `selfCheck`（严格 `additionalProperties: false` 且无 `anyOf`）；`package.json` `"files"` 新增 `"test"`，下载离线包解包后可直接运行 `npm test`。

## 2026-12-10（v1.0.3）

### `dsh-companion-compact` v0.1.6 & `dsh-workfish-compact` v0.1.3
- **版本升级便于平滑覆盖安装**：两款插件版本号同步升至 `0.1.6` / `0.1.3`，包含 `v1.0.2` 全部加固及工具鱼版「零报错回执误判修复」（过滤 `{"failed":0}`、`"error":null`、`0 failed`、`fail 0` 等成功回执，仅对非零失败记入报错），并同步更新仓库文档与 GitHub / Gitee 双镜像下载直链。

## 2026-12-10（v1.0.2）

### `dsh-companion-compact` v0.1.5 & `dsh-workfish-compact` v0.1.2
- **泛化 `bridge-<uuid>` 唤醒识别 + `bridge: true` 聊天桥降权（两版同步）**：新增 `GENERIC_BRIDGE_WAKE_RPC_RE`，自动识别剥离 `bridge: true` 后仍带 `rpcId: "bridge-<uuid>"` 或 `"<prefix>-bridge-<id>"` 且无 `clientTimeZone` 的桥唤醒（排除 `bridge-dm-*` / `bridge-private-*` / `bridge-owner-*` / `bridge-human-*`）；同时对保留 `bridge: true` 的外部人类聊天桥消息降权为 `- 桥接：...`（LLM 抄本标注 `(桥接)`），混合会话中始终排在主人直发原话与助手回复之后，不再挤占核心配额。
- **工具鱼版：修复把源码与零报错回执当报错（`dsh-workfish-compact`）**：`summarizeToolResultSignal` 在扫描 `ERROR_SIGNAL_RE` 前先识别 `read_file` / 行号输出及 `grep`/`find`/`cat`/`git diff` 等只读命令成功输出并过滤代码/diff 源码行；同时统一 `fail`/`failed`/`errors` 的零值与非零判定（过滤 `{"failed":0}`、`"error":null`、`0 failed`、`fail 0` 等成功回执，仅对非零 `fail N`/`failed`/`errors` 记入报错），防止把成功回执误记入 `[报错]` / `[工程锚点]`。
- **工具鱼版：修复宿主个人目录泄漏与陪伴内部路径污染**：`extractWorkAnchors` 自动排除 `.dsh-fish` / `.dsh-perch` / `.dsh` / `fishbowl-town` / `bili-duty` / `bili-whale` / `agy-memory` / `agy-bili` 等内部状态路径，并在 `redactSensitiveText` 与 `shortPathLabel` 中统一将宿主个人目录前缀脱敏为 `~/`，写操作已有 `targetPath` 时不再从输出正文二次刮取路径。
- **工具鱼版：`includeToolDigest: false` 全链路对齐**：本地规则摘要（`summarizeRunLocally`）、折后工程锚点补漏（`appendMissingWorkAnchors`）与优先级说明同步受 `includeToolDigest` 控制，关闭后模型与本地模式均不再输出工具精华与工程锚点。

## 2026-12-10（v1.0.1）

### `dsh-companion-compact` v0.1.4 & `dsh-workfish-compact` v0.1.1
- **摘要配置优先级明确化**：新增 `resolveSummaryConfigPriority()` 并透出至工具与 Web 状态接口；明确 `P1 路径总控（useLlm）` > `P2 字数硬上限（maxSummaryChars）` > `P3 提示词优先级（P0 硬约束 > P1 用户自定义 summaryPrompt > P2 内置默认风格/compactProfile）` > `P4 模型路由与回退` > `P5 唤醒与桥过滤优先级`。
- **`useLlm: false` 显式联动提示**：关闭模型生成摘要时，网页工作台、手机原生面板、工具 Schema/返回值均会明确提醒 `summaryPrompt` 与指定模型项暂不生效，本地摘要信息量请调整 `maxSummaryChars`（并灰显仅模型生效项，避免静默失效）。
- **排除跨对话桥唤醒噪音 + 过滤优先级修复**：内置过滤 `[跨对话联动 · ...]`、`[BRIDGE-WAKE]`、`[CROSS-SESSION]` 与 `agy-bridge` / `local-agy-bridge` 等跨对话桥唤醒，释放本地 220 字配额；同时调整过滤优先级为 `ignoreSourceKinds` 显式规则 > `bridge: true` 外部人类聊天桥（QQ/微信等）保底放行 > 内置唤醒规则。
- **工具鱼版细节修复**：`normalizeConfig` 在省略 `summaryPrompt` 时自动按当前 `compactProfile` 填充对应默认提示词（显式自定义仍优先）。

## 2026-12-10（v1.0.0）

### `dsh-workfish-compact` v0.1.0
- 首个开源版本：专为「边聊边干活」工具鱼设计的双轨长对话记忆压缩插件。
- 新增工具输出智能精华提取（连续只读探索按 `callId` 去重合并，写文件/命令/测试统计/commit sha/报错保留高密度证据）。
- 新增三档风格切换：`hybrid`（干活+陪伴双轨，默认）/ `work`（偏工程干活）/ `companion`（偏日常陪伴）。
- 新增折后工程锚点自动补漏（若模型摘要漏写改动文件、提交或报错，自动在摘要末尾补齐 `[工程锚点]`）。
- 内置按 `seq`/关键词只读回查原话（`recall`）、旧摘要二级合拢不套娃、后台自动/仅手动开关、完整网页工作台与 `dsh-go` 原生面板。

### `dsh-companion-compact` v0.1.3
- 新增按 `seq` 区间与关键词只读回查原话能力（`companion_compact_config` 新增 `action: "recall"`，严格禁止跨会话；Web API 新增 `GET /companion-compact/api/session/recall`，网页工作台支持一键「回查原话」与关键词检索）。
- 新增旧摘要二级合拢（`rollupEnabled` 等参数），保留最近一级摘要细颗粒度，温和合拢早期连续小摘要为 `[阶段记忆总览]` 且永不二次套娃。
- 新增折后轻量质检：自动剥离客套开场白与噪音行，拦截空壳/拒答/敷衍输出并平滑回退本地规则兜底。

### `dsh-companion-compact` v0.1.2
- 新增独立后台自动压缩开关 `autoCompact` 与网页端完整操作工作台（inspect / 选区切片 / preview / confirm 写入 / logs）。
- 锁定工具调用的会话与目录边界，严格遵守 `excludeSessionIds` 与全局 `enabled: false`。
- 加固 `.v4.jsonl.zstd` 冷读（兼容裸 `<sid>` 目录与 RFC 8878 残帧恢复）、扩展 `dsh-bili-whale` v1.1 / `dsh-perch` / `dsh-fish-soul` / `dsh-world` / `[SCHEDULE REMINDER]` 过滤及 Windows 原子写重试。
