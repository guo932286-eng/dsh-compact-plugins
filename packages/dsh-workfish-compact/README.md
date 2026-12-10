# dsh-workfish-compact

适用于 **DSH 0.2.x（Node 22.15+）** 的通用 **工具鱼（干活 + 陪伴双轨）** 长对话记忆压缩插件。零第三方依赖，跨 Windows / macOS / Linux / Android `dsh-go` 通用，且与纯陪伴版 `dsh-companion-compact` 完全独立命名与隔离存储。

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
   - 底层原始对话始终保留在会话日志中；AI 可调用 `workfish_compact_config({ action: "recall", startSeq, endSeq })` 或传 `query` 关键词只读翻回本会话原始对话（严格禁止跨会话），网页工作台亦提供一键「回查原话」与关键词检索；
   - 当保护线前积累较多一级小摘要时，始终保留最近 8 条一级摘要的细颗粒度，温和将最老的一批合拢为 1 条 `[阶段记忆总览 seq A-B]`，且二级总览永不再套娃压缩。

---

## 快速安装

将 `dsh-workfish-compact-0.1.0.tgz` 安装到 DSH 插件目录并重启 DSH 即可：
- **网页端设置页**：进入 DSH 设置 →「**工具鱼记忆压缩**」，支持总开关、自动/仅手动模式切换、`hybrid / work / companion` 风格切换、会话检视与选区预览/压缩、一键回查原话、二级合拢参数与调试日志。
- **手机端 `dsh-go` 原生面板**：在会话页或功能抽屉打开「工具鱼记忆压缩」面板，一键开关、切档位、切手动模式或绑定会话。
- **对话工具**：`workfish_compact_config`（支持 `status / on / off / bind / unbind / bind_workdir / unbind_workdir / set / compact_now / recall`）。

> **共存提醒**：若已安装纯陪伴版 `dsh-companion-compact` 或 `billion-context` / `dsh-world`，请避免在同一条会话上同时启用两套自动压缩，可在网页端按会话绑定/排除各自负责的窗口。

---

## 配置文件说明

配置文件位于 `$DSH_HOME/workfish-compact/config.json`（默认 `~/.dsh/workfish-compact/config.json`）：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 全局总开关 |
| `autoCompact` | `true` | 对话结束后是否后台自动压缩（设为 `false` 即纯手动模式） |
| `compactProfile` | `"hybrid"` | `"hybrid"`（双轨）/ `"work"`（偏工程）/ `"companion"`（偏陪伴） |
| `includeToolDigest` | `true` | 抄本是否提取工具改动/命令/报错精华（连续读操作自动折叠） |
| `appendMissingAnchors` | `true` | 折后若模型漏掉改动文件/提交/报错，是否自动末尾补齐 `[工程锚点]` |
| `targetMode` | `"auto"` | `"auto"`（自动识别+绑定）/ `"manual"`（仅手动）/ `"all"`（全部会话） |
| `thresholdChars` | `70000` | 触发折叠的活跃上下文字符阈值 |
| `keepRecentTurns` | `8` | 严格保留最近多少轮原始对话不折叠 |
| `maxSummaryChars` | `900` | 单条一级摘要的最大字数上限 |
| `rollupEnabled` | `true` | 是否开启旧摘要二级合拢（二级总览不再二次套娃） |
| `rollupMinTombstones` | `12` | 保护线前至少累积多少条一级有效摘要触发二级合拢 |
| `rollupKeepRecentTombstones` | `8` | 始终保留最近多少条一级摘要不动 |
| `rollupBatchSize` | `8` | 单次二级合拢最多合并多少条最老一级摘要 |
| `rollupMaxSummaryChars` | `1600` | 单条阶段记忆总览的最大字数 |
| `useLlm` | `true` | 是否优先使用模型生成摘要（失败自动回退本地双轨规则） |
| `debug` | `false` | 是否写入调试日志 `$DSH_HOME/workfish-compact/debug.log`（2 MB 自动轮转） |
