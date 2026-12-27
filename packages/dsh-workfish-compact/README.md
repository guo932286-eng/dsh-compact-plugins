# dsh-workfish-compact

适用于 **DSH 0.2.x / 0.3.x / 0.4.x（Node 22.15+）** 的通用 **工具鱼（干活 + 陪伴双轨）** 长对话记忆压缩插件。零第三方依赖，跨 Windows / macOS / Linux / Android `dsh-go` 通用，且与纯陪伴版 `dsh-companion-compact` 完全独立命名与隔离存储。

---

## 与纯陪伴版的核心差异（专为「边聊边干活」优化）

1. **工具输出智能精华提取（`includeToolDigest: true`）**
   - 不再把 `tool/result` 一刀全略：自动识别读取/搜索、文件写入/编辑、终端命令与测试执行；
   - 连续多次只读探索（`read_file` / `grep` / `glob` 等）自动折叠成一行 `[读取/检索 ×N：a.mjs, b.mjs]`，不浪费抄本篇幅；
   - **写文件、跑命令、测试统计、退出码、git commit sha 与报错首行**保留 1–2 行高密度证据，避免「重要结论只在工具输出里导致压缩损耗」的问题。
2. **三档风格随心切（`compactProfile`）**
   - `hybrid`（默认，**干活+陪伴双轨**）：同时保留「对话与约定（对方实质原话、情绪与拍板决定）」和「改动与工程锚点（改动文件、命令与报错根因）」；AI 回复配额放宽至 `650` 字，单段抄本预算 `16,000` 字，代码块保留首行签名线索；
   - `work`（**偏工程干活**）：AI 回复配额 `800` 字，工具精华 `280` 字，优先保判决、路径、报错与 Open TODO；
   - `companion`（**偏日常陪伴**）：回归轻陪伴配额，工具输出压成计数。
3. **折后工程锚点自动补漏（`appendMissingAnchors: true`）**
   - 每次模型写完摘要后，自动执行轻量质量检查（剥离客套开场白、拦截拒答/敷衍并平滑回退本地规则）；
   - 同时对照本段自动提取的工程锚点，若模型漏掉了本段改过的文件路径、commit sha 或关键报错，自动在摘要末尾补齐一行 `- [工程锚点] ...`，零额外模型调用、绝不丢干活线索。
4. **无损可逆原话回查（`recall`）与旧摘要二级合拢（`rollup`）**
   - 底层原始对话始终保留在会话日志中；AI 可调用 `workfish_compact_config({ action: "recall", startSeq, endSeq })` 或传 `query` 关键词只读翻回本会话原始对话（模型工具严格锁死当前会话、禁止跨会话；受鉴权保护的网页工作台可跨会话管理并查看/回查任意会话历史）；
   - 当保护线前积累较多一级小摘要时，始终保留最近 8 条一级摘要的细颗粒度，温和将最老的一批合拢为 1 条 `[阶段记忆总览 seq A-B]`，且二级总览永不再套娃压缩。

---

## 快速安装

> 要求：DSH `>=0.2.1-rc.2 <0.5.0-0`，Node.js `>=22.15.0`。

从下方任意镜像下载 `dsh-workfish-compact-0.6.0.tgz`：
- **国内免梯子直链（Gitee 发行版）**：https://gitee.com/guo-yuxuan123456/dsh-compact-plugins/releases
- **GitHub Releases**：https://github.com/guo932286-eng/dsh-compact-plugins/releases

下载后安装并重启 DSH 即可：

```sh
dsh plugin --profile web add ./dsh-workfish-compact-0.6.0.tgz
```

- **网页端设置页**：进入 DSH 设置 →「**工具鱼记忆压缩**」（受宿主 `WebServer` 认证与 `connection.admit` / `requestRejection`、同源 `Origin` 与 `Content-Type: application/json` 护栏保护），支持总开关、自动/仅手动模式切换、`hybrid / work / companion` 风格切换、跨会话检视与选区预览/压缩、**「🛡️ 尾巴筛查 / 防循环排毒」双模式清理（`彻底移除 0 Token 蒸发` + `强压选中尾巴` 含工程锚点补漏）**、**「🚀 一键检查更新/安全升级与 Gitee/GitHub 手动跳转下载」**、一键跨会话回查原话、一键零 Token 自检、二级合拢参数与调试日志（路径自动脱敏显示）。
- **手机端 `dsh-go` 原生面板**：在会话页或功能抽屉打开「工具鱼记忆压缩」面板，一键开关、切档位（含「自检 2k / 2轮」）、一键自检、切手动模式或绑定会话。
- **对话工具**：`workfish_compact_config`（支持 `status / on / off / bind / unbind / bind_workdir / unbind_workdir / set / compact_now / mask_now / recall / archive_list / archive_read / curate_list / pin / unpin / rewrite_summary / mark_foldable / sync_identity_head / self_check`；严格禁止跨会话读写，且 `set` 禁止模型改写 `targetMode / summaryPrompt / summarizationProvider / summarizationModel / ignoreSourceKinds / coldArchiveDir` 等高敏感配置，相关高级项请在网页设置页修改）。

> **共存提醒**：若已安装纯陪伴版 `dsh-companion-compact` 或 `billion-context` / `dsh-world`，请避免在同一条会话上同时启用两套自动压缩，可在网页端按会话绑定/排除各自负责的窗口。

---

## 配置文件说明

配置文件位于 `$DSH_HOME/workfish-compact/config.json`（默认 `~/.dsh/workfish-compact/config.json`）：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 全局总开关（关闭后自动与手动写入均停止） |
| `autoCompact` | `true` | 对话结束后是否后台自动压缩（设为 `false` 即纯手动模式） |
| `compactProfile` | `"hybrid"` | `"hybrid"`（双轨）/ `"work"`（偏工程）/ `"companion"`（偏陪伴）；本地规则模式也会按此决定是否附带工程锚点 |
| `includeToolDigest` | `true` | **模型与本地规则均生效**：设为 `false` 同时关闭抄本工具精华、本地工程锚点（`[改动文件]/[命令]/[报错]`）与折后补漏 |
| `appendMissingAnchors` | `true` | （仅 `useLlm: true` 生效）折后若模型漏掉改动文件/提交/报错，是否自动末尾补齐 `[工程锚点]` |
| `targetMode` | `"auto"` | `"auto"`（自动识别+绑定）/ `"manual"`（仅手动）/ `"all"`（全部会话）；仅可在网页工作台或配置文件中修改 |
| `autoDetectPlugins` | `true` | 是否自动识别 `dsh-fish` / `dsh-perch` / `dsh-dafeiyu-life` / `bili-whale` 主会话 |
| `sessionIds` | `[]` | 手动绑定的会话 ID 列表 |
| `excludeSessionIds` | `[]` | 明确排除的会话 ID 列表（优先级高于自动识别与手动直压） |
| `workdirs` | `[]` | 绑定的工作区目录列表（支持 `~` 展开） |
| `thresholdChars` | `70000` | 触发折叠的活跃上下文字符阈值（最小 `100`） |
| `thresholdContextPercent` | `18` | 按当前模型上下文窗口百分比触发压缩的动态水位（`0` 关闭，范围 `0`–`90`） |
| `contextPercentGraceTurns` | `15` | 启用百分比触发后，至少满多少轮才允许按窗口占比触发（范围 `0`–`100`） |
| `keepRecentTurns` | `8` | 严格保留最近多少轮原始对话不折叠（最小 `0`） |
| `observationMaskingEnabled` | `true` | 步间 0-Token 观察遮蔽总开关：保护线前的超长旧 `tool/result` 原位折叠为紧凑指针，可通过 `recall` 单条 12k 无损回读 |
| `observationMaskMinChars` | `1200` | 触发观察遮蔽的单条工具输出最小字符阈值（`400`–`50000`） |
| `phoneSkillsStripEnabled` | `true` | 自动折叠早期历史轮中重复注入的 `phone-skills` 引导块（保留最新一条） |
| `anchoredSummaryEnabled` | `false`（`work` 档自动切为 `true`） | 五段式增量锚定摘要（目标/进展/改动/决策/待办）；切 `work` 档默认自动开启，也可在网页工作台手动开关 |
| `memuEmergencyContextPercent` | `0` | MemU 协同超紧急穿透的窗口占比水位（`0` 表示按当前模型窗口与预留输出自动计算，严格低于宿主原生压缩线） |
| `maxSummaryChars` | `4000` | 单条一级摘要的最大字数上限（模型与本地规则均生效，最小 `100`；放宽默认预算以避免长对话下用户发言占满配额导致助手回复被挤空） |
| `replyMaxChars` | `300` | 本地摘要与模型回退兜底时，单条助手回复保留的最大字数（范围 `40`–`2000`，网页设置页与工具均已直接暴露可调） |
| `replySentenceLimit` | `2` | 本地摘要与模型回退兜底时，单条助手回复最多保留的完整句数（范围 `1`–`10`，配合自动计算的预裁剪窗口，消除多层叠加截断） |
| `assistantName` | `""` | 可选：角色在内部抄本中的自称名称 |
| `userName` | `""` | 可选：对用户（主人）的称呼 |
| `summaryPrompt` | 随 `compactProfile` 默认 | 自定义模型摘要指令（上限 `2000` 字符，**仅 `useLlm: true` 生效**且需在网页端或配置文件中修改） |
| `useLlm` | `true` | 摘要路径总控开关：是否优先使用模型生成摘要（设为 `false` 直接走本地双轨规则并忽略 `summaryPrompt`、折后补漏与指定模型项；`includeToolDigest` 在双路径下均生效） |
| `summarizationProvider` | `""` | 可选（仅 `useLlm: true` 生效）：指定摘要专用 provider（优先级高于当前会话模型，仅可在网页端或配置文件修改） |
| `summarizationModel` | `""` | 可选（仅 `useLlm: true` 生效）：指定摘要专用 model（优先级高于当前会话模型，仅可在网页端或配置文件修改） |
| `maxRunsPerTurn` | `2` | 每轮最多连续生成多少条新对话摘要（范围 `1`–`10`） |
| `llmTimeoutMs` | `45000` | 单次模型摘要硬超时时间（毫秒，超时后由 `Promise.race` 立即中断并回退本地兜底） |
| `rollupEnabled` | `true` | 是否开启旧摘要二级合拢（二级总览不再二次套娃） |
| `rollupMinTombstones` | `12` | 保护线前至少累积多少条一级有效摘要触发二级合拢（范围 `4`–`200`） |
| `rollupKeepRecentTombstones` | `8` | 始终保留最近多少条一级摘要不动（范围 `0`–`100`） |
| `rollupBatchSize` | `8` | 单次二级合拢最多合并多少条最老一级摘要（范围 `3`–`20`） |
| `rollupMaxSummaryChars` | `5000` | 单条阶段记忆总览的最大字数（范围 `300`–`16000`） |
| `ignoreSourceKinds` | `[]` | 额外忽略的唤醒来源（**最高过滤优先级**，优先于 `bridge: true` 保底与内置规则；支持 `prefix*` 及 `rpc:prefix*` 通配；仅可在网页端或配置文件修改） |
| `debug` | `false` | 是否写入调试日志 `$DSH_HOME/workfish-compact/debug.log`（2 MB 自动轮转，写入与读取均自动脱敏） |

### 摘要配置优先级说明

1. **P1 路径总控（`useLlm`）**：`true` 走模型生成摘要；`false` 直接走本地双轨规则，此时 `summaryPrompt`、`appendMissingAnchors` 及指定模型项 **均不生效**（`includeToolDigest` 与 `compactProfile` 在模型和本地模式下均生效）。
2. **P2 公共字数硬上限（`maxSummaryChars` / `rollupMaxSummaryChars`）**：模型与本地规则均生效，且是 `useLlm: false` 下控制本地摘要信息量的核心旋钮。
3. **P3 提示词优先级（仅 `useLlm: true`）**：`P0 硬约束（字数/人称/只输出正文）` > `P1 用户自定义 summaryPrompt` > `P2 compactProfile 默认风格`；冲突时一律以 `summaryPrompt` 为准。
4. **P4 模型路由与回退（仅 `useLlm: true`）**：显式 `summarizationProvider/Model` > 当前会话模型 > 调用失败/超时/质检未过时自动回退本地双轨规则。
5. **P5 唤醒与桥过滤优先级**：用户显式 `ignoreSourceKinds` > 外部人类聊天桥（`bridge: true`，如 QQ/微信转发：本地摘要降权为 `- 桥接：...` 并排在主人直发发言与回复之后）保底保留 > 内置自主唤醒与跨对话桥唤醒（含 `[跨对话联动 · ...]`、`agy-bridge` 与未带 `clientTimeZone`/`bridge: true` 的泛化 `bridge-<uuid>`）过滤。
