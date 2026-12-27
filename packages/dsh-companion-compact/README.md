# dsh-companion-compact

适用于 **DSH 0.2.x / 0.3.x / 0.4.x（Node 22.15+）** 的通用陪伴 / 养鱼长对话短期记忆压缩插件。零第三方依赖，不侵入其他插件源码，跨 Windows / macOS / Linux / Android `dsh-go` 通用。

---

## 核心压缩思路

专为「长线日常陪伴对话」设计，与偏代码的普通压缩不同：

1. **非破坏性原位替换（`surfaceOp: replace`）**：底层会话文件只追加、不删改，完整原文始终保留；仅在发给模型的活跃上下文视图里，把早期片段原位折叠为紧凑备忘。
2. **后台自动压缩与「纯手动模式」一键切换**：
   - 支持独立的 `autoCompact` 开关：开启时在合适轮次结束后自动折叠超长上下文；关闭后彻底静默不干预任何会话，完全交给网页工作台或当前会话手动触发。
   - 网页设置页内置完整的**会话检视与选区手动压缩工作台**：可逐段勾选候选片段、微调 `seq` 选区与保留轮数、先生成摘要草稿预览（不落盘），确认后再原位折叠写入。
3. **严守 4 条安全边界**：
   - 严格保留最近 N 轮（默认 `8` 轮）原始对话一字不动，且自动保护尚未结束的当前开放回合；
   - 自动避开 `system/message`、最新 `runtime-context`、`agent-instructions`、`skill-catalog` 与增量工具声明；
   - 严格按 `tool-call` / `tool/result` 成对裁切，绝不劈开工具调用；
   - 写入前二次核对 `surface.nodes` 与 `compaction/start`，撞上并发改写或宿主原生压缩时安全让路。
4. **主人原话绝对优先 + 自动去噪**：
   - 优先保留用户真正说过的内容、情绪、琐事与约定，角色自身回复一笔带过；
   - 自动剥离混入正文的时间戳/系统提示词元数据（保留其后的人话），折叠「试试 / 查 / 继续 / 好了」等纯操作短口令；
   - 纯过程无对话片段自动并入相邻摘要，不生成大量空壳碎条。
5. **模型摘要 + 本地兜底双轨透明标来源**：
   - 自动复用当前会话模型并安全选择最轻量推理档位（`off` / `none` / `minimal` / `low`，无推理模型自动省略）；
   - 超时或额度耗尽时无感退回本地规则抽取，绝不拖垮主对话；
   - 每条摘要抬头标明 `· 模型` 或 `· 本地兜底`。

---

## 养鱼插件兼容性说明

- **开箱自动识别**以下常见陪伴插件的主会话与轮换会话（`targetMode: "auto"`，默认开启）：
  - `@ssamurias/dsh-fish`（自动读取 `$DSH_FISH_HOME/home.json` 或 `~/.dsh-fish/home.json` 及 `fish-target-lock.json`）
  - `dsh-perch`（自动读取 `$DSH_PERCH_HOME/home.json` 或 `.dsh-perch/home.json`）
  - `dsh-dafeiyu-life`（自动读取 `$DSH_HOME/bili-duty/config.json` 的 `mainSessionId`）
  - `mino-bili-whale` / `dsh-bili-whale` v1.1+（自动扫描 `$DSH_HOME/whale-session.json` 及按账号/场景分文件的 `whale-session-*.json`）
- **其他任意养鱼插件 / 自定义 `AGENTS.md` 陪伴会话**：
  - 可在网页设置页、手机端面板或当前会话里一键**绑定**或**绑定工作区目录**，立即启用。
- **零账本污染与深度兼容护栏**：
  - 写入的摘要均带有 `source: { kind: "plugin:dsh-companion-compact", form: "snapshot", fish: "compact" }`，免疫 `@ssamurias/dsh-fish` 在 `/claim` 桥接会话下的 `'human'` 误改判与未认领误认领，也不触发 `dsh-fish-soul`、`dsh-fish-memory`、`dsh-aiyayi` 等的回复计时；
  - 自动跳过 `fishbowl-town` 临时房，内置识别各插件自主唤醒与定时提醒模板（`dsh-fish`、`dsh-perch` `scaffold-*`、`mino-bili-whale` / `dsh-bili-whale` v1.1 的 `bili-whale-self:` / `bili-whale-afterglow:` / `afterglow:` / `bili-whale-wake:` / `bili-whale-activity-` / `bili-whale-echo:`、`dsh-fish-soul` `fish-soul/proactive`、`dsh-world-life` / `dsh-world-reply-nudge`、`[SCHEDULE REMINDER]`），同时精准保留 `bili-whale-dm-*`、`whale-private:*`、`say-*` 与 `fish-soul/qq|bili|douyin` / QQ / 微信桥接真实对话；
  - 自动适配 `dsh-agy-link`（`antigravity/*`）后台摘要路由，保留陪伴摘要提示词不被英文工程模板覆盖；
  - 自动检测宿主 `/compact`（`compaction/start`）并发让路；若会话开启了手机 `dsh-go` 官方「伙伴小屋记忆（Companion Recall）」辅助调用保护，会自动无感回退 `· 本地兜底`；
  - 支持读取裸 `<sid>` 目录与 `.zstd` 末尾半截未落盘帧自动跳过，兼容 Windows 配置原子写文件锁短退避重试；
  - *共存提示*：不要与自带远端 ACP 前缀缓存的 `billion-context` 在同一会话并用；`dsh-world` 已自带免工具压缩引擎与记忆块重注，通常无需再在同一会话重复开启本插件。

---

## 安装方法

> 要求：DSH `>=0.2.0-rc.2 <0.5.0-0`，Node.js `>=22.15.0`（低版本 Node 22.0–22.14 会自动降级为仅压缩内存活跃事件，无法回读 `.zstd` 冷历史文件）。

### 方式一：下载 Release `.tgz` 离线包安装（推荐）

- **国内免梯子直链（Gitee 发行版）**：https://gitee.com/guo-yuxuan123456/dsh-compact-plugins/releases
- **GitHub Releases**：https://github.com/guo932286-eng/dsh-compact-plugins/releases

下载后执行：

```sh
dsh plugin --profile web add ./dsh-companion-compact-0.6.0.tgz
```

### 方式二：从本地目录链接安装

```sh
dsh plugin --profile web add /path/to/dsh-companion-compact
```

### 方式三：从 npm 安装（发布 npm 后支持）

```sh
dsh plugin --profile web add dsh-companion-compact
```

安装完成后**重启一次 DSH 网页/桌面端或手机端引擎**即可生效。

---

## 三种配置与操作方式

1. **网页 / 桌面端完整操作工作台**：打开「设置 → **记忆压缩**」
   - **总开关与「仅手动模式」开关**：随时开关后台自动压缩（`autoCompact`），开启纯手动模式后可彻底避免后台自动改动任何对话；
   - **会话列表与工作区管理**：搜索/筛选会话，一键绑定、排除、恢复自动或绑定目录；
   - **会话检视与选区手动压缩工作台**：查看活跃字符数/阈值/轮数/保护线、按复选框勾选具体片段、自定义 `seq` 选区与本次保留轮数、先点击「预览摘要草稿（不写入）」检查生成内容和字数节省、二次确认后执行写入，并可展开查看已有短期记忆摘要与 `debug.log` 调试日志；
   - **🛡️ 尾巴筛查 / 防循环手动排毒（v0.2.1 新增，仅限人类操作）**：切换到「尾巴筛查 / 防循环排毒」标签可直接查看近期保护区（`keepRecentTurns`）消息与纯思考内容，一键勾选 🔴 仅思考空正文 / 🟠 疑似复读 / 🟡 工具大载荷异常节点，预览后选择**「彻底移除（0 Token 蒸发）」**或**「强压选中尾巴」**（自动锁定系统节点并成对连选 `tool-call` / `tool/result`）；
   - **🚀 插件一键升级与手动跳转下载（v0.2.2 新增，仅限人类操作）**：支持从 Gitee（国内免梯子优先）与 GitHub Releases 检查新版、下载并通过 SHA256 + tar 双校验后安全安装升级（Windows 自动重启替换、Linux/macOS 原地更新、失败自动回滚、开发版自动保护），同时始终提供 Gitee / GitHub 手动跳转下载与直链复制。
2. **手机 `dsh-go` 原生面板**：在对话详情页「插件」或「全部功能」里打开「**短期记忆压缩**」
   - 支持直接开关总控与「切为仅手动 / 开启自动触发」、绑定/排除当前会话与切换常用档位。
3. **对话工具 `companion_compact_config`**：在聊天里让助手操作**当前对话会话**
   - 支持 `action`: `status` / `on` / `off` / `bind` / `unbind` / `bind_workdir` / `unbind_workdir` / `set` / `compact_now` / `mask_now` / `recall` / `archive_list` / `archive_read` / `curate_list` / `pin` / `unpin` / `rewrite_summary` / `mark_foldable` / `sync_identity_head` / `self_check`；网页设置页与手机面板均支持「自检 2k / 2轮」快捷档位与「一键自检」（零 Token 只读验机）。
   - **安全边界**：模型可调用工具中的 `compact_now`、`recall`、`bind`、`unbind` 与 `bind_workdir` / `unbind_workdir` 严格锁定仅允许读写**当前对话会话及其所属工作区**，且 `set` 禁止模型改写 `targetMode`、`summaryPrompt`、`summarizationProvider`、`summarizationModel`、`ignoreSourceKinds` 与 `coldArchiveDir`；跨会话统一管理、跨会话检视/回查与高敏感路由配置保留给受宿主 `WebServer` 认证与 `connection.admit` / `requestRejection`、同源校验及 `Content-Type: application/json` 护栏保护的网页工作台。
   - *提示*：如果使用 `@ssamurias/dsh-fish` 且开启了 `tools.restrict: true`，需在 `tools.allow` 中放行 `companion_compact_config` 才能通过对话调用该工具（不放行也不影响自动压缩本身及网页/手机面板操作）。

---

## 配置文件说明

配置文件默认位于 `$DSH_HOME/companion-compact/config.json`（默认 `~/.dsh/companion-compact/config.json`）：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 全局总开关（关闭后自动与手动写入均停止） |
| `autoCompact` | `true` | 是否开启对话结束后的后台自动压缩（设为 `false` 即纯手动模式） |
| `targetMode` | `"auto"` | `"auto"`（自动识别+绑定）/ `"manual"`（仅手动）/ `"all"`（全部会话）；仅可在网页工作台或配置文件修改 |
| `autoDetectPlugins` | `true` | 是否自动识别 dsh-fish / dsh-perch / dsh-dafeiyu-life / bili-whale |
| `sessionIds` | `[]` | 手动绑定的会话 ID 列表 |
| `excludeSessionIds` | `[]` | 明确排除的会话 ID 列表（优先级高于自动识别与手动直压） |
| `workdirs` | `[]` | 绑定的工作区目录列表（支持 `~` 展开） |
| `thresholdChars` | `60000` | 活跃上下文超过该字符数后触发折叠（最小 `100`） |
| `thresholdContextPercent` | `18` | 按当前模型上下文窗口百分比触发压缩的动态水位（`0` 关闭，范围 `0`–`90`） |
| `contextPercentGraceTurns` | `15` | 启用百分比触发后，至少满多少轮才允许按窗口占比触发（范围 `0`–`100`） |
| `keepRecentTurns` | `8` | 严格保留最近多少轮原始对话不折叠（最小 `0`） |
| `observationMaskingEnabled` | `false` | 陪伴版默认关闭；开启后在保护线前对超长旧工具输出做 0-Token 原位观察遮蔽 |
| `observationMaskMinChars` | `1200` | 触发观察遮蔽的单条工具输出最小字符阈值（`400`–`50000`） |
| `phoneSkillsStripEnabled` | `true` | 自动折叠早期历史轮中重复注入的 `phone-skills` 引导块（保留最新一条） |
| `anchoredSummaryEnabled` | `false` | 是否启用五段式增量锚定摘要（陪伴版默认关闭，可在网页端按需开启） |
| `memuEmergencyContextPercent` | `0` | MemU 协同超紧急穿透的窗口占比水位（`0` 表示按当前模型窗口与预留输出自动计算，严格低于宿主原生压缩线） |
| `maxSummaryChars` | `4000` | 单条摘要的最大字数上限（模型与本地规则模式均生效，最小 `100`；放宽默认预算以避免长对话下用户发言占满配额导致助手回复被挤空） |
| `replyMaxChars` | `300` | 本地摘要与模型回退兜底时，单条助手回复保留的最大字数（范围 `40`–`2000`，网页设置页与工具均已直接暴露可调） |
| `replySentenceLimit` | `2` | 本地摘要与模型回退兜底时，单条助手回复最多保留的完整句数（范围 `1`–`10`，配合自动计算的预裁剪窗口，消除多层叠加截断） |
| `assistantName` | `""` | 可选：角色在内部抄本中的自称名称 |
| `userName` | `""` | 可选：对用户的称呼 |
| `summaryPrompt` | 内置中性提示词 | 自定义模型摘要指令（上限 `2000` 字符，**仅 `useLlm: true` 生效**且需在网页端或配置文件中修改） |
| `useLlm` | `true` | 摘要路径总控开关：是否优先使用模型生成摘要（设为 `false` 直接走本地规则并忽略 `summaryPrompt` 与指定模型项；开启但调用失败时自动回退本地规则） |
| `summarizationProvider` | `""` | 可选（仅 `useLlm: true` 生效）：指定摘要专用 provider（仅可在网页端或配置文件修改，留空自动跟随当前会话） |
| `summarizationModel` | `""` | 可选（仅 `useLlm: true` 生效）：指定摘要专用 model（仅可在网页端或配置文件修改，留空自动跟随当前会话） |
| `maxRunsPerTurn` | `2` | 每轮最多连续生成多少条新对话摘要（1–10） |
| `llmTimeoutMs` | `45000` | 单次模型摘要硬超时时间（毫秒，超时后立即中断并回退本地规则） |
| `rollupEnabled` | `true` | 是否开启旧摘要二级合拢（将较老的一批小摘要合拢为 1 条阶段记忆总览，且二级总览不再二次套娃） |
| `rollupMinTombstones` | `12` | 保护线前至少累积多少条一级有效摘要才触发二级合拢（4–200） |
| `rollupKeepRecentTombstones` | `8` | 始终保留最近多少条一级摘要不动，维持近期高颗粒度（0–100） |
| `rollupBatchSize` | `8` | 单次二级合拢最多合并多少条最老一级摘要（3–20） |
| `rollupMaxSummaryChars` | `5000` | 单条阶段记忆总览的最大字数（范围 `300`–`16000`） |
| `ignoreSourceKinds` | `[]` | 额外忽略的唤醒来源（**最高过滤优先级**，优先于 `bridge: true` 保底与内置规则；支持 `prefix*` 及 `rpc:prefix*` 通配；仅可在网页端或配置文件修改） |
| `debug` | `false` | 是否写入调试日志 `$DSH_HOME/companion-compact/debug.log`（超过 2 MB 自动轮转，写入与读取均自动脱敏） |

### 摘要配置优先级说明

1. **P1 路径总控（`useLlm`）**：`true` 走模型生成摘要；`false` 直接走本地规则摘要，此时 `summaryPrompt`、`summarizationProvider`、`summarizationModel`、`llmTimeoutMs` **均不生效**。
2. **P2 公共字数硬上限（`maxSummaryChars` / `rollupMaxSummaryChars`）**：模型与本地规则均生效，且是 `useLlm: false` 下唯一控制本地摘要信息量的字数旋钮。
3. **P3 提示词优先级（仅 `useLlm: true`）**：`P0 硬约束（字数/人称/只输出正文）` > `P1 用户自定义 summaryPrompt` > `P2 内置默认风格`；自定义内容与内置风格冲突时一律以 `summaryPrompt` 为准。
4. **P4 模型路由与回退（仅 `useLlm: true`）**：显式 `summarizationProvider/Model` > 当前会话模型 > 调用失败/超时/质检未过时自动回退本地规则。
5. **P5 唤醒与桥过滤优先级**：用户显式 `ignoreSourceKinds` > 外部人类聊天桥（`bridge: true`，如 QQ/微信转发：本地摘要降权为 `- 桥接：...` 并排在主人直发发言与回复之后）保底保留 > 内置自主唤醒与跨对话桥唤醒（含 `[跨对话联动 · ...]`、`agy-bridge` 与未带 `clientTimeZone`/`bridge: true` 的泛化 `bridge-<uuid>`）过滤。

---

## 只读原话回查与折后质检（v0.1.3 新增）

- **按 `seq` / 关键词无损回查原话**：底层原始对话从未删除。AI 可调用 `companion_compact_config({ action: "recall", startSeq, endSeq })` 或传 `query` 关键词只读翻回本会话被折叠的原话（严格锁死当前会话、默认滤掉工具输出并限制返回字数）；网页工作台在「已有摘要」卡片中亦提供一键「回查原话」与关键词检索。
- **折后轻量质检**：模型返回摘要后自动剥离客套开场白与残留噪音行，若检测到空壳、拒答或对大段实质对话敷衍输出，自动平滑回退本地规则摘要兜底。
