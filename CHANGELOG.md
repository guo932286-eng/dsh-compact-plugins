# Changelog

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
