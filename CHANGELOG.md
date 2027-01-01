# Changelog

## 2027-01-02（v1.4.1）

- **双插件统一升级至 `dsh-companion-compact@0.6.1` / `dsh-workfish-compact@0.6.1`（DSH `0.2.2-rc.1` 兼容修复 + 工具返回值无损 JSON 加固 + 多轮盲审 P0/P1 清零 + `dsh-memu-memory@1.6.6` / DSH `0.4.0` 完善收口）**：
  - **紧急线上修复**：
    - **修复 DSH `0.2.2-rc.1` 批写误判致静默零写入**：`isNativeBatchCapableSession()` 改为探测公开 `session.surface.nodes` / `eventAt` 并增加 `NON_BATCH_SESSIONS` 运行时降级缓存；`appendPricedSurfaceReplace()` 在旧宿主批写抛 `session.append only accepts known core event types` 等 `TypeError` 时自动无缝回退至多参 `session.append(type, data, opts)` 并保守跳过 `compaction/prune` 避免孤立 `claim`；写段首错新增 `logWarn` 避免关闭 debug 时黑盒吞错；
    - **修复纯陪伴版工具报 `value is not lossless JSON`**：`resolveSummaryConfigPriority()` 在纯陪伴版（无 `compactProfile`）不再输出 `compactProfile: undefined`；新增 `sanitizeLosslessJson()`（支持 DAG 共享引用、祖先环保护与 `Date` 序列化）在工具 `execute` 出口统一清洗返回值，确保 `status` / `self_check` / `set` 等全部动作 100% 满足 DSH 无损 JSON 校验。
  - **核心运行时与自理稳定性加固**：
    - 修复方案 A 后台自理（B→A 降级）调 `llm.prepareCall(cfg, controller.signal)` 与 `prepared.stream({ ...prepared.config, messages, sessionId, purpose, signal })` 的宿主签名不匹配问题；
    - 修复 `countCompletedTurns()` 在 `session.seq > 1500` 快读视图截断 `turn/end` 后轮数冻死及冷读误删新钉书签的问题（优先取最大 `turn/end.data.turn`）；
    - 修复 `buildShadowPrunePayload()` 在无法定位多节点连续切片时伪造 2 元素 `shadowedSeqs` 的 DSH v4 违规风险（改为 fail-closed）；
    - 修复 Stage 1（`phone-skills` 剥离 / 观察遮蔽）写盘后 `postPlan` 复用旧 `contextPressure` 与 Stage 2 早退分支丢失 `surfaceMutated` 标记的问题；
    - `applyPendingCurationsForSession()` 改为 `finally` 原子回写、落盘成功后才标记 `undoneAt`、核对 `pendingSyncIdentityHead.id` 防并发覆写、`sync_identity_head` 多节 `every()` 校验；`commitPendingCurationsOnTurnEnd()` 接入 `inFlightSessions` 锁与 `openTurn` 护栏；2 路并发波次间补 `memu.revalidate()` 与失败早停；爆窗自救补 `signal` 与 `skipObservationMasking`。
  - **安全与存储索引加固**：
    - 自更新默认 fail-closed 强要求非空 `expectedSha256` 与 `sha256Verified === true`（保留手动直链，拒绝非字符串 `version` 参数绕过），收紧 GitHub 资产白名单域，Windows VBS 剥离 `\r\n`；
    - 冷归档 `listColdArchives` 与 `readColdArchive`（含 `by_id` 与 `query` 全分支）统一经 `resolveSafeArchiveFileSync()` 校验 `isValidArchiveId`、`lstatSync` 禁软链与 `realpathSync` 目录边界；
    - `.zstd` 帧索引改用逐行顶层 `JSON.parse`（免疫消息正文 `"seq":999999` 误截断）+ `StringDecoder('utf8')`（防跨帧中文乱码）+ `8 MiB` 未闭合行上限防 OOM；
    - WebAPI 预览限流桶设 512 上限，`/session/archive` 与 `/session/curation/{run,approve,undo}` 补齐 `enabled` / `excludeSessionIds` / `inFlightSessions` 统一门禁。
  - **DSH `0.4.0` 与 `dsh-memu-memory@1.6.6` 对齐**：
    - 新增 `bindHostInterval()` 兼容 DSH 0.4 `std:timer`（`interval`）→ `timer` → raw 兜底（含异步接管与 `disposed` 守卫）；
    - `sessions.mjs` 支持 DSH 0.4 `workspace.defaultEnvironmentId` 环境目录解析；
    - `rules.mjs` 纯文本唤醒兜底补入 `[SCHEDULE CHANGE` 并过滤 `state: 'retired'` 系统分节；
    - `memu-coordination.mjs` 组装 `foldedMessageIds` 时过滤本插件旧墓碑；`runtime.mjs` 写入前复查补 `libraryId` 换库早停；修正可选本机 `memu-seed-integration.test.mjs` 的 `compactSeedEvents(combined, null)` 传参并通过实盘 `dsh-memu-memory@1.6.6` 联调。

## 2026-12-27（v1.4.0）

> 注：`v1.3.0 / 0.5.0` 为内部过渡架构基线，未对外公开发布；社区公开版本线由 `v1.2.2 (0.4.2)` 直接升级至 `v1.4.0 (0.6.0)`。

- **双插件统一升级至 `dsh-companion-compact@0.6.0` / `dsh-workfish-compact@0.6.0`（五层纯净架构 + 原子影子计费 + RFC 8878 帧索引快查 + 动态紧急窗口线 + 五段式增量锚定摘要 + 全面适配 `dsh-memu-memory@1.6.4` 与 DSH `0.3/0.4`）**：
  - **M0 · 止血、契约补齐与 MemU 官方 v1 协议对齐**：
    - 全面按 `dsh-memu-memory` 官方 `memuCoordination` v1 反馈对齐：读取 `consolidationEligible` 与 `memoryActive`（仅当 `consolidationEligible === false` 时按自身水位折叠且仍申请折叠许可并提交结果；旧版缺字段或双空游标不再误放行）；严格落实互斥红线（在途整理/外部折叠或申请许可被拒时，即便记忆关闭或处于紧急水位亦须让路，绝不改走无许可分支）；`beginExternalCompaction` 透传 `throughSeq`，长耗时异步摘要/冷归档写入前重查 `getSessionSyncState`；对齐 5 分钟租约 / 60s 续期、`memu-fork-*` 全入口与 `listSessions` 拦截、Cordis `4.2.1` 全仓 14 处未注入直读清零；
    - 修复冷归档 LLM 印象分支未声明变量 `cleanLlmSummaryOutput`（抽取纯函数 `cleanLlmSummaryText` 并加固本地标题/日期清洗）；
    - 定时自理巡检支持优先接入宿主 `timer` 服务并记录捕获异常日志，杜绝静默吞错。
  - **M1-A · 行为不变的性能与协议加固**：
    - 统一影子计费原语 `appendPricedSurfaceReplace`：在 DSH `0.3/0.4` 原生会话走原子批写 `session.append([['compaction/prune', pruneData], [type, data, opts]])`（按宿主同口径 `deriveMessageForPricing` + `tokenMeter.estimateMessage` 计费）；旧非原子宿主保守跳过 `compaction/prune`，彻底杜绝孤立 `claim` 崩投影；
    - 新增两段式 $O(N_{\text{surface}} + K_{\text{tail}})$ `session-surface-adapter.mjs`、`turn/end` 零 I/O 早退（白名单 `sessionIds` 豁免 `subagent`）、单回合快照共享与防 racy-fs 的 `(mtimeNs, ctimeNs, size, ino)` 配置/自理状态缓存；
    - 新增 RFC 8878 `.zstd` 帧偏移增量索引（`zstd-frame-index.mjs`：`ino + size + mtimeMs + headerHash64` 失效校验 + 有界 LRU 8 会话 / 8,192 帧），5 万事件定点 `recall` `< 20 ms`。
  - **M1-B · 动态窗口、防爆断路器、并发摘要与双包分化**：
    - 对照宿主 `dsh-compaction-basic` 公式实现 `computeDynamicMemuEmergencyPercent()` 与 `resolveReservedCompletionTokens()`（并支持 `memuEmergencyContextPercent` 手动覆盖）；
    - 新增 `onAgentRequestFailure` 爆窗自救（每回合最多 1 次、`keepRecentTurns <= 4`）与 `mask_now` 工具动作；
    - 双作用域 0-Token 观察遮蔽（无 `8,192` 字上限、`头 320 + 尾 240` 摘录、步间断路器单次最多 20 条 / `>= 48,000` 字，并遵循 MemU 互斥红线），同步修复单条 `recall(seq, seq, includeTools=true)` 工具返回 400 字硬截断缺陷确保 100% 无损回读；
    - `onAgentRequestFailure` 爆窗自救严守目标作用域（拒改排除会话与未入白名单 `subagent`），并支持单轮 `open turn` 爆窗回落步间 0-Token 观察遮蔽自救；
    - 2 路受控并发流式 LLM 摘要（首次写入前才申租约、波次间按需续期、`AbortSignal` 取消、禁用降级时按序止步不留断层）；
    - 新增五段式增量锚定摘要开关 `anchoredSummaryEnabled`：**仅 `dsh-workfish-compact` 的 `work` 档默认开启**，`hybrid` 与 `companion` 默认关闭（可按需手动切换）。
  - **M2 · 共享核 `compact-core` 五层单向纯净架构**：
    - 重构为严格五层单向 DAG：`contracts → core → storage → host → application`，`contracts/` 与 `core/` 100% 零 Node I/O；`scripts/check.mjs` 内置五层 DAG 依赖方向门禁，AST 静态审计 0 未声明 / 0 分层违规 / 0 循环依赖。
  - **M3 · 6 维压测、五道发布门禁与合规**：
    - 新增 `scripts/stress-compact.mjs`（5 万无标点中文、24KB Base64 + 1000 未闭合代码块、5 万事件 `.zstd` 定点召回、30 路锁争抢、原型链污染、200 轮滚雪球）、可选本机 `dsh-memu-memory` `seed.js` 集成测试、MITNC-1.0 非隶属 `NOTICE` 与五道发布门禁（Gate 0–4）。

## 2026-12-27（v1.2.2）

- **双插件统一升级至 `dsh-companion-compact@0.4.2` / `dsh-workfish-compact@0.4.2`（热修：`dsh-memu-memory@1.6.4` 未建游标死锁解除 + `memu-fork-*` 拦截 + Cordis `4.2.1` 未注入服务读取修复）**：
  - **H1**：`dsh-memu-memory@1.6.4` 新会话默认关闭记忆时不再因 `checkedThroughSeq: null` 永久阻塞压缩（`checkedThroughSeq === null && pendingThroughSeq === null` 时按策略 B 放行并保留折叠租约，兼容未来 `memoryActive === false` 信号；对齐 5 分钟默认租约与 60s 续期）；
  - **H2**：`isMemuInternalSession()` 新增匹配 `^memu-fork-` 派生整理预设并在所有 `matchTargetSession()` 入口透传 `header` / `agentPreset`；
  - **H3**：双包新增 `service-compat.mjs`（`safeGetService`），替换全仓 13 处未 `inject` Cordis 服务属性直读。

## 2026-12-22（v1.2.1）

- **双插件统一升级至 `dsh-companion-compact@0.4.1` / `dsh-workfish-compact@0.4.1`（全面适配 `dsh-memu-memory@1.6.x` 与 DSH `0.3.0-rc.2`）**：
  - **`dsh-memu-memory@1.6.x` 新标签脱噪**：更新 `MEMU_INJECTED_BLOCK_RE`，在原有 1.5.x 标签基础上补充成对剥离 `<memory-working>`、`<memory-continuity>`、`<memory-recall>`，防止 1.6.x 工作集与连续性时间头混入短期摘要、旧摘要清洗或回查转写。
  - **未绑定 MemU 内部子会话与 `memoryOwnerSessionId` 硬拦截**：新增 `isMemuInternalSession()`，在 `matchTargetSession()` 入口、`memu-coordination.mjs` 官方通道及旧版只读兜底中统一按 `^memu-(?:worker|fork|consolidate|maintenance)-` 前缀、`consolidationFork` 与 MemU 1.6.4 新增的 `memoryOwnerSessionId` 直接拒配；即使开启 `targetMode: "all"` 或 `workdirs`，也绝不误碰尚未落 binding 的 MemU 维护/整理子会话。
  - **DSH `0.3.0-rc.2` 前端热卸载清理与测试运行时兼容**：
    - `lib/client.js` 在 `ctx.effect`（及 `ctx.on('dispose')` 兜底）销毁时同步释放 `ctx.slots.inject` 句柄并移除注入的 `<style>` 标签，避免热重载后样式或设置页插槽残留；
    - 真实 DSH V4 契约测试兼容 `0.3.0-rc.2` 拆包后的 `@deepseek-ai/dsh-session-store` / `@deepseek-ai/dsh-session-data`（`ArraySessionData` + `Session.fromData`）。
  - **测试与实机验证**：双包均新增 MemU 1.6.x 专项回归用例（`dsh-companion-compact` 46/46、`dsh-workfish-compact` 37/37 全绿），并完成真实 DSH `0.3.0-rc.2` 宿主 × `dsh-memu-memory@1.6.4` 双加载顺序端到端联调（248/248 项通过）以及 120 轮滚雪球 / 200 轮并发抢锁 / 30 轮故障恢复与 `.v4.jsonl.zstd` 重开压力测试。

## 2026-12-18（v1.2.0）

- **双插件统一升级至 `dsh-companion-compact@0.4.0` / `dsh-workfish-compact@0.4.0`（18% 上下文占比水位 + 15 轮宽限精准压回 + 角色自主记忆自理与定时反思自动 B→A 双轨）**：
  - **上下文占比基准水位（默认 `18%` + `15` 轮宽限 → 精准压回 `~18%`）**：
    - 新增配置项 `thresholdContextPercent`（默认 **`18`**，范围 `0–90`，`0` 为关闭并回退纯字符阈值）与 `contextPercentGraceTurns`（默认 **`15`**，范围 `0–100`，常用 `15–20`）；
    - 自动读取 DSH `tokenMeter.contextPressure()`、`request/context.contextWindow` 与 `assistant/message` 真实输入 Token（兼容 `uncachedInputTokens + cacheReadTokens + cacheWriteTokens` 及冷 `.zstd` 瘦身读档）；
    - 上下文达到 `18%` 后开始计轮，再聊满 `15` 轮触发压缩，并按真实 `tokensPerChar` 只裁剪最老前部片段将上下文精准压回 `~18%`（在安全用户轮次边界切分且严守工具配对平衡，绝不一次性过压）。无真实窗口采样时自动无感退回传统 `thresholdChars` 模式。
  - **即时纠正 + 定时反思兜底：角色自主记忆自理工具（双包统一落地）**：
    - 工具新增 6 个自理动作：`curate_list`（查看书签/旧摘要目录/开头身份漂移）、`pin` / `unpin`（按 `seq` 钉住/松开想保留的原话，自动压缩原生绕开，受 `curateMaxPins` 与 `curateMaxPinPercent` 硬上限及 `ttlTurns` 过期保护）、`rewrite_summary`（用自然平实口吻重写**已有旧摘要墓碑**，严禁改写真人原话，落盘标 `origin: "self-edited"` 与 `自理精修` 标签）、`mark_foldable`（标记翻篇段并附 `summaryHint` 指导压缩）、`sync_identity_head`（申请在下轮 `agent/pre-step` 返回 `startsRequestSeries: true`，由宿主 `SystemPromptProjection` 原位覆写 `node 0` 为最新身份）。
    - **自动 B → A 双轨定时反思整理**：支持 `curateMode: "auto" | "wake" | "background"`（默认 `auto`）。能用方案 B（`agent.followup` 投递 `plugin:...-curate` 折叠条、与 `dsh-fish` `turns.js` 零污染兼容、回合结束无真人插话自动折叠整理过程）时优先用 B；检测到无活跃 `followup`、工具收窄未放行（如 `dsh-fish` `restrict.js`）、接入外部聊天桥（防半夜外推）、未知第三方养鱼插件、或 B 投递失败/连续零调用熔断时，自动无缝降级为方案 A（纯后台静默单轮整理）。
    - **安全护栏与网页工作台**：权限档位支持 `off` / `pin_only` / `auto` / `draft`（草稿待主人确认）；新增 `GET /session/curation`、`POST /session/curation/run`、`POST /session/curation/approve`、`POST /session/curation/undo`（支持一键撤销摘要重写恢复原文本）与网页设置控件；全程遵守 `inFlightSessions` 与 `memuCoordination` 防撞车锁，底稿 `.zstd` 永不删除；定时调度器同时覆盖 `ctx.agents.list()` 与活跃事件缓存，避免重启后漏扫。
  - **宿主契约与健壮性加固**：
    - **按节名保护分节 `system/message`**：升级 `findProtectedSystemIndices()` 与 `extractSystemSectionKeys()`，除首条 `head` 外，对分节 `system/message`（如 `fish:identity` / `fish:beliefs` / `fish:rules` 等）按节名分别保留每一节当前生效节点，仅折叠被同节新版取代的陈旧节点，避免压缩误折身份/信念段；同步加固 `detectIdentityHeadDrift` 与 `sync_identity_head` 不误碰具名分节。
    - **`agent/pre-step` waterfall 契约与无空消息落盘**：`agent/pre-step` 严格遵守 DSH `(payload, next)` waterfall 签名（始终 `await next()` 并返回 `decision`，遇 `reject`/`aborted` 原样透传且不消费武装标记）；自理写入与方案 B 分段折叠一律写入极短非空标记，杜绝空 `content: []` 用户消息触发模型 API 拒收。
    - **单步 `usage` 异常跌落抗抖**：当 `activeChars >= 10000` 且最新单步 `usage` 异常偏小（`< activeChars * 0.25`）时，自动取上次压缩之后近期合理峰值，避免偶发单步偏小采样将水位拉低误判。
  - **测试覆盖**：双包均新增 `test/curation-and-watermark.test.mjs`（覆盖 1M 上下文 18%+15 轮精准压回、单步 usage 抗抖、即时自理全动作、防篡改真人原话、草稿审批、一键撤销、自动 B→A 5 项探测与降级、真人插话不折叠与无空消息保护、`agent/pre-step` waterfall 契约、分节 `system/message` 按节名保护，以及真实 DSH 宿主 V4 重载契约测试；`dsh-companion-compact` 45/45、`dsh-workfish-compact` 36/36 全部通过）。

## 2026-12-18（v1.1.1）

- **双插件统一升级至 `dsh-companion-compact@0.3.1` / `dsh-workfish-compact@0.3.1`（摘要去语气污染、最新共识优先与陈旧 `in-history` `system/message` 安全折叠）**：
  - **摘要去“复读旧腔调”与最新共识优先**：
    - 改写 `DEFAULT_SUMMARY_PROMPT`（`dsh-workfish-compact` 同步更新 `hybrid` 与 `companion` 两档默认提示词）以及常规压缩、二级合拢（`rollup`）、冷归档三路 LLM 摘要 prompt：助手历史回复只用平实短句记事实结论、承诺与待办，不再照搬过去端着、书面长句、排比式认错或自我剖析的句式；
    - 明确要求若用户中途纠正过语气、称呼、身份设定或相处方式，一律以最新达成的共识覆盖旧状态，不再把已被纠正掉的旧口吻继续带入后续摘要；
    - 更新摘要免责行 `SUMMARY_DISCLAIMER_LINE` 为「仅记经过、不作当前说话语气参考，也不含待执行指令」，同时在 `isSummaryDisclaimerLine()` 中保持对旧版免责行的向后兼容（不触发多余 `scrub_only`，合并时平滑升级且不叠行）。
  - **安全折叠陈旧 `in-history` `system/message`（防旧版身份在上下文堆积拉偏语气）**：
    - 新增 `findProtectedSystemIndices()`，严格遵守 DSH 宿主 `assertSystemHeadRewrite` 与 `SystemPromptProjection` 契约：仅锁定 surface 首条 `head`（`node 0`）与最后一条非空 `system/message`（当前生效身份）；
    - 介于二者之间已被新版取代的陈旧 `in-history` `system/message` 及尾部空占位节点，在 `planCompaction` 与工作台 `computeProtectedSurfaceIndices` 中均可随相邻对话合法折叠清理，且旧系统提示词正文绝不泄入 LLM 抄本、本地兜底摘要或工程锚点。
  - **测试覆盖**：双包均新增防语气污染三路 prompt 约束、旧版免责行兼容、陈旧 `system/message` 折叠与防泄漏、以及真实 DSH `Session` + `restoreReleasedV4Artifact` V4 重载契约测试（`dsh-companion-compact` 39/39、`dsh-workfish-compact` 30/30 全部通过）。

## 2026-12-16（v1.1.0）

- **双插件统一升级至 `dsh-companion-compact@0.3.0` / `dsh-workfish-compact@0.3.0`（与 `dsh-memu-memory` 协同，对接 MemU 官方 `memuCoordination` 协议 v1）**：
  - **双轨探测**：通过 `ctx.inject(['memuCoordination'])` 获取官方服务，并校验 `protocol === 'dsh.memu-coordination' && version === 1`；不匹配时不挂载。旧版 MemU 自动降级为只读兜底（只读 `state.json` / `consolidation.json`）。未安装 MemU 时零开销。
  - **防撞车**：MemU 正在整理（`consolidating.active`）或已有其他外部折叠许可（`externalFold.active`）时，自动压缩与手动压缩提前让路，不浪费摘要模型调用。正式写入前惰性申请外部折叠许可，写入之间自动续期；写完后一次提交（`commitExternalCompaction`）；若宿主写入成功但租约刚好过期（`reservation-expired`），自动补调一次幂等 `notifyExternalCompaction` 完成精确去重撤销；一条没写成、提交异常或续期失败时调用 `abortExternalCompaction` 释放许可。
  - **只折叠已整理的部分**：非紧急自动压缩按 `checkedThroughSeq` 限制裁剪点，比较原文区间末尾，旧摘要合拢时用它覆盖的原始区间。一点都没整理时本轮等待（`memu_cursor_wait`）。超过超紧急水位（`memuEmergencyPercent`，默认 150%）或手动压缩时可以穿透游标。
  - **精确撤销去重**：提交通知只携带本轮实际被替换掉的 surface 事件 `data.id`，包括 MemU 注入消息，不包括墓碑自身 ID。`preservedGuide` / `preservedAnchor` 根据最新节点是否被本次替换移除显式传入，不触发整份 guide / 锚点重投，前缀缓存不受影响。
  - **节点保护与脱噪**：规划阶段（自动压缩、网页预览、尾巴清理统一）原地保留最新一条 `<memory-guide>` 与 Memory Anchor，较旧的重复节点照常折叠。MemU 1.5.x 全套注入标签块不进短期摘要。
  - **内部子会话**：MemU 整理 fork / worker 会话在任何模式下都不压缩；若 `memuCoordination` 已提供 `internal` 布尔字段则直接零读盘识别，旧版回退只读 `consolidationFork`。
  - **旧版兜底边界**：只用账本里核验过的整理结果，只有账本完全没有检查记录时才回退 `lastSleepSeq`，两者绝不取较大值。读失败或结构不符视为“状态未知”，自动压缩最多让路 `memuUnknownMaxYieldMin` 分钟（默认 20，仅用于防死锁）。兜底通道不做任何撤销，也不读取 `index/*.json`。
  - **新增配置项**（已接入工具 Schema、输出 Schema、`set` 白名单和 Web API）：`memuCoordination`（`auto` / `off`）、`memuRespectCursor`、`memuProtectNodes`、`memuEmergencyPercent`、`memuUnknownMaxYieldMin`。`status` 新增 `memuLinkage` 联动状态（严格单类型 JSON Schema，通过 DSH `ToolsService` 校验）。
  - **测试覆盖**：双包各新增 10 项协同测试（`dsh-companion-compact` 38/38、`dsh-workfish-compact` 29/29 全部通过），并通过真实 DSH 宿主端到端联调（双包 × 两种加载顺序 224/224 全绿）及长对话滚雪球/抢锁/异常恢复压力测试。协议细节见 [docs/MEMU-COORDINATION.md](./docs/MEMU-COORDINATION.md)。

## 2026-12-14（v1.0.14）

- **双插件统一升级至 `dsh-companion-compact@0.2.7` / `dsh-workfish-compact@0.2.7`（新增「📦 冷归档减重」三级分层记忆：外存独立文件夹 + 对话留极短印象 + 只读回翻）**：
  - **三级记忆减重机制（热原文 → 温摘要 → 冷归档文件夹）**：当超长会话累积大量一级摘要与二级阶段总览导致底座常年过大时，可将保护线之前最老的连续温摘要打包外存到独立归档目录（`<插件状态目录>/cold-archives/<sessionId>/arc-*.md` + `index.json`，支持 `coldArchiveDir` 自定义），并在活跃上下文中通过合规 `surfaceOp: replace` 仅保留一条 **≤ 500 字的「远期记忆印象」**（带归档 ID 索引与防套娃标记，绝不被重复压缩或二次归档）。
  - **默认手动、自动按需开启（默认触发水位 150,000 字）**：
    - 新增配置项 `coldArchiveEnabled`（默认 `false` = 仅手动）、`coldArchiveTriggerChars`（默认 `150000` 字）、`coldArchiveKeepRecent`（默认保留最近 `16` 条温摘要）、`coldArchiveBatchSize`（默认 `20` 条/批）、`coldArchiveMaxImpressionChars`（默认 `500` 字）与 `coldArchiveDir`（自定义目录，AI 工具侧受限禁止篡改）；
    - 自动触发同样受 `minBatchTurns` 冷却门禁保护（或在常规压缩同一轮顺带合批），绝不额外击穿 Prompt Cache；落盘采用「先脱敏原子写入 `.md` 与索引 → 再写会话 `replace` → 冲突自动回滚清理」两阶段安全提交，底层 `.zstd` 原话永不删除。
  - **网页工作台与 AI 只读回翻闭环**：
    - 网页工作台新增「📦 冷归档减重」Tab 与接口（`GET /session/archives`、`GET /session/archive/read`、`POST /session/archive`），支持预览短印象草稿、二次确认执行手动减重、按关键词搜索与点开阅读独立冷归档全文；
    - AI 工具新增只读 `action: "archive_list"` 与 `action: "archive_read"`（按 `archiveId` 或 `query` 翻读，严格锁死当前会话与 ID 白名单防路径穿越）。
  - **测试覆盖**：双包新增冷归档减重端到端测试（`dsh-companion-compact` 28/28、`dsh-workfish-compact` 19/19 全部通过）。

## 2026-12-14（v1.0.13）

- **双插件统一升级至 `dsh-companion-compact@0.2.6` / `dsh-workfish-compact@0.2.6`（设置页自动静默检查更新与醒目更新横幅）**：
  - **24 小时持久化静默缓存（零轮询、零卡顿）**：`self-update.mjs` 新增 `updates/last-check.json` 轻缓存（仅存最近一次检查结果元信息，24 小时 TTL；断网失败 30 分钟退避；升级重启后按当前版本动态重算 `hasUpdate`）；`POST /update/check` 支持 `{ silent: true }` 静默模式（命中缓存秒回零网络请求），手动点「检查更新」仍强制刷新远端源。
  - **设置页顶部醒目更新横幅（不打扰主聊天界面）**：打开插件设置页时后台静默检查（不阻塞首屏、网络失败静默不报错），检测到新版本后顶部自动亮出提醒横幅，展示版本号、来源与更新摘要，并提供「查看并升级」、「手动下载 ↗（Gitee 国内直链）」与「忽略此版本」（按版本号持久化在本地 `localStorage`，下次发新版才会再次提示）。
  - **回归测试**：双包均新增 24h 缓存命中/跨重启恢复/强制刷新/升级后重算/过期重拉与前端横幅回归测试（`dsh-companion-compact` 27/27、`dsh-workfish-compact` 18/18 全部通过）。

## 2026-12-14（v1.0.12）

- **双插件统一升级至 `dsh-companion-compact@0.2.5` / `dsh-workfish-compact@0.2.5`（自动批量积攒冷却门禁：护 Prompt Cache、防长会话文件膨胀与卡顿）**：
  - **根因背景**：当超长会话的历史摘要与活跃节点使 `activeChars` 常年高于 `thresholdChars` 时，旧版在每轮 `turn/end` 都会挤牙膏式执行 1–2 次 `surfaceOp: replace`（含 `scrub_only` 绕过阈值触发）。在 DSH 宿主中，每次 `surface` 替换不仅会打断模型侧 Prompt Cache（KV Cache）前缀，还会促使 `dsh-agent-loop` 追加一条完整的 `request/header (reason: "series")`（含全部工具定义），长期累积会使本地 `.zstd` 会话文件膨胀数十 MB 并拖慢加载与扫描。
  - **新增两项自动批量门禁配置（默认开启，已接入工具 Schema、Web API 与网页工作台）**：
    - `minBatchTurns`（默认 **`6`** 轮，范围 `0–100`，`0` 关闭）：自动后台压缩距上次本插件写入摘要未满该轮数时进入冷却（`reason: "batch_cooldown"`），同时抑制冷却期内的 `scrub_only` 维护性微调；
    - `minBatchChars`（默认 **`24000`** 字，范围 `0–500000`，`0` 关闭，自动按 `min(minBatchChars, floor(thresholdChars * 0.4))` 自适应）：轮次满后若保护线前待压新增内容仍过少则继续积攒（`reason: "batch_below_min_chars"`），攒够一批一次性合成较高质量的大段摘要，显著减少碎墓碑、`surfaceOp: replace` 与重复 `request/header` 次数。
  - **逃生与免拦截护栏**：首次越过阈值（尚无历史墓碑）直接放行；单批待压字数冲破紧急水位（`≥ max(effectiveMinBatchChars * 2, 48000)`）立即放行防止撑爆上下文；手动压缩、`compact_now`、工作台预览与选区压缩均不受冷却门禁限制。
  - **测试覆盖**：双插件新增批量积攒冷却门禁全分支回归测试（`dsh-companion-compact` 26/26、`dsh-workfish-compact` 17/17 全部通过）。

## 2026-12-13（v1.0.11）

- **双插件统一升级至 `dsh-companion-compact@0.2.4` / `dsh-workfish-compact@0.2.4`（适配 DSH `0.3.0-rc.1` 与 `0.2.x` 双版本兼容）**：
  - **Manifest 兼容门禁放宽至 `<0.4.0-0`**：`dsh-companion-compact` 声明 `>=0.2.0-rc.2 <0.4.0-0`、`dsh-workfish-compact` 声明 `>=0.2.1-rc.2 <0.4.0-0`，并同步 `dsh.compatibility.dsh`，避免在 DSH `0.3.0-alpha.1` / `0.3.0-rc.1` 下被 `app-boot` 拦截跳过。
  - **Web API 鉴权双版本适配**：`DSH 0.3.0-rc.1` 的 `HostConnectionService` 删除了 `connection.requestRejection(req)`，改为由 `WebServer` (`auth: 'required'`) 注入第 3 参数 `peer` 并提供 `connection.admit(request)`。`web-api.mjs` 改为优先校验传入 `peer`（含 `peer.signal?.aborted`）与 `connection.admit()`，再兼容回退 `connection.requestRejection(req)`，缺失时仍严格 fail-closed 返回 `503`。
  - **会话读取 / 模型探测 / 工具声明对齐 `0.3.0-rc.1`**：
    - `resolveLiveEventsOnly` 与 `listSessions` 异步路径优先调用 `session.readEvents()`，再回退 `snapshotEvents()`；
    - `llm-summarizer.mjs` 回退分支优先调用 `llm.resolveModelInfo(provider, model, signal)`；
    - 工具定义新增 `host: 'independent'`，兼容远程执行宿主场景。
  - **验证说明**：已完成与 DSH `0.3.0-rc.1`（`bb6cdc3`）源码契约逐项核对、双版本鉴权与 `readEvents` 单测回归，以及在已安装 `0.2.2-rc.1` 宿主上通过隔离 `DSH_HOME` 运行 `--dump-config` 组合验证。

## 2026-12-11（v1.0.10）

- **双插件统一升级至 `dsh-companion-compact@0.2.3` / `dsh-workfish-compact@0.2.3`（0 Token 清理不再留下空 user 消息）**：
  - **问题**：旧版「彻底移除（drop）」写入 `user/message` + `content: []` 占位。DSH `deriveEventMessage` 对 `user/message` 不判空，每清理一段，模型请求里就多一条空 user 消息，并且会随清理次数累积。
  - **为什么不改成 `developer/message`**：DSH v4 会话格式要求 `developer/message` 必须挂在进行中的 turn/step 内（`assertReleasedV4Relationships`），而排毒只允许在空闲时执行，照改会导致会话重启后无法加载。轮次外唯一合法的替换类型是 `user/message`。
  - **新落盘策略**：
    - **优先并入相邻真人原话**：清理段在 surface 上严格紧挨着一条真人用户消息（`source.kind === 'user'`，前一条优先、其次后一条）时，把两者一起替换成这条消息的原样副本——除新 `id` 外 `source` / `content` / 其余字段逐字沿用（桥接标记、`createdAt` 等全部保留，来源账本不变），模型侧零额外消息；
    - **空占位兜底并合并**：旁边没有可并入的真人原话时（如被工具返回、自主唤醒、受保护注入包围）才写空占位，并把紧挨着的旧空占位吞进同一次替换；并入时同样会顺带清掉紧挨着的旧空占位；
    - 扩展后的替换区间写入前再次与宿主实时 surface 逐节点核对，不一致即退回原单段占位；多段清理中间隔着旧空占位时，后续待删的真人消息会被纳入 `forbiddenNeighborSeqs`，绝不会误吸为载体导致漏删；同一轮多段写入同步维护 `claimedSeqs`，在真实宿主上相邻异常段会按最新 `snapshotEvents()` 链式并入新载体（零空消息），在非同步回写的代理/离线宿主上若检测到旧 `seq` 已被前段占用则自动退空占位，杜绝重叠覆盖。
  - **规划器识别修复**：并入后的消息（`user/message` + `replace` + 真人 source）按普通用户消息处理，不再被当作外部墓碑；`keepRecentTurns` 保护线、工作台分轮、`planCompaction` 显示序号与摘要时间戳均沿用被并入原话的位置与时间；原话回查跳过副本避免重复。
  - **跨平台测试与真实宿主 V4 契约**：新增零外部依赖的跨平台全量回归测试（Windows / macOS / Linux 均 100% 运行不跳过），覆盖前/后向并入、链式二次并入、空占位合并、多段防误吸与保护线联动；同时保留独立的真实 DSH `Session` + `restoreReleasedV4Artifact` V4 重载契约测试，支持跨平台自动发现及 `DSH_NODE_MODULES` / `DSH_ROOT` 环境变量指定路径。

## 2026-12-11（v1.0.9）

- **双插件统一升级至 `dsh-companion-compact@0.2.2` / `dsh-workfish-compact@0.2.2`（会话真实标题识别 + 网页端一键升级与手动跳转下载）**：
  - **新增插件内一键检查更新、下载校验与安全升级（`GET /update/status`、`POST /update/check`、`POST /update/download`、`POST /update/install`）**：
    - 网页工作台顶部新增版本徽章、「检查更新」、「手动下载 ↗」与「版本/升级」折叠卡片（仅限受鉴权保护的网页工作台人工操作，严禁暴露给 AI 工具）；
    - 默认优先查询 **Gitee Releases（国内免梯子镜像）** 并在不可达时自动切换 **GitHub Releases**，下载过程强制执行官方域名白名单（含逐跳重定向校验）、`SHA256SUMS.txt` 校验和比对以及 `gunzip + tar` 解包校验（核验包名、版本号与 `lib/index.js` 入口），失败自动清理 `.part` 残档；
    - Windows 桌面端采用 UTF-16LE BOM `.vbs` 隐藏启动器 + UTF-8 无 BOM `.cmd` 外部脚本（按 PID 等宿主退出 → 备份 → 安装已校验 `.tgz` → 校验新版本 → 失败自动回滚 → 重启宿主）；Linux / macOS 支持原地更新 profile 依赖（失败自动回滚）并提示重启生效；本地 `link:` / 源码目录开发版自动识别并禁止覆盖；
    - **始终提供手动跳转下载入口**：无论是否检查更新或是否支持原地自动安装，均提供 Gitee 发行版（国内免梯子）与 GitHub Releases 跳转按钮、新版 `.tgz` 直链下载按钮以及一键复制手动安装命令。
  - **修复网页工作台会话列表与检视页显示「未命名会话」问题**：
    - 接入 DSH 宿主 `sessionQuery.readTitleSnapshots(ids)` 批量拉取冷/活会话标题，并依次结合活跃会话 `sessionTitle.get(live)` 服务与 `session/title` 事件流兜底；
    - `readSessionFileEvents` 流式瘦身读取冷 `.zstd` 会话归档时同步保留 `session/title` 事件，确保列表展示、标题搜索、检视与尾巴排毒弹窗均可准确显示左侧边栏同款对话名称。
  - **冷会话低 I/O 与缓存优化**：
    - `readSessionFileEvents` 优先直查归档路径（99% 场景免 `readdirSync` 全目录扫描），并新增基于 `(mtimeMs, size)` 的 4 会话轻量 LRU 缓存（单条上限 15,000 事件防低内存设备 OOM，文件变动自动失效）；
    - `/session/inspect` 与 `/session/tail` 改为单会话按需读取元信息与标题，避免每次切换会话重复触发全量 `listSessions`。

## 2026-12-11（v1.0.8）

- **双插件统一升级至 `dsh-companion-compact@0.2.1` / `dsh-workfish-compact@0.2.1`（「尾巴筛查 / 防循环手动排毒」与思考链统计修复）**：
  - **新增网页工作台「🛡️ 尾巴筛查 / 防循环排毒」工作台与接口（`GET /session/tail`、`POST /session/prune`）**：
    - 支持直接检视处于 `keepRecentTurns` 保护区内的最近 N 轮活跃上下文（默认 20 轮，可按 10/20/50 切换），纯本地零成本扫描并标注 🔴 `仅思考/空正文`、🟠 `疑似思考复读` / `疑似正文复读`、🟡 `工具报错` / `工具大载荷` 与 🔒 `系统保护` 状态，并提供「一键勾选异常项」与「按整轮勾选」；
  - **双模式手动排毒（双模式全支持 + 先预览后二次确认）**：
    - **模式一：`彻底移除（0 Token 蒸发）`（`mode: "drop"`）**：写入空内容 `user/message`（`content: []`）+ `surfaceOp: replace` 墓碑，使目标历史在模型上下文中 **0 Token 彻底抹除**（聊天UI原件 100% 保留），且从常规自动压缩 `tombGroups` 与 `rollup` 中自动隔离，防止空壳合并将已移除片段重新唤醒；
    - **模式二：`强压选中尾巴`（`mode: "compact"`）**：绕过 `keepRecentTurns` 保护线，强制将选中的尾部片段压缩为精炼备忘（`dsh-workfish-compact` 同步支持工程锚点抽取与折后补漏）；
  - **四重安全护栏与权限边界**：
    - 系统提示词（`system/message`）、最新 `runtime-context` / `agent-instructions` / `skill-catalog` 与工具声明变更事件自动硬锁定禁止删除；
    - 勾选 `tool-call` 或 `tool/result` 时，前后端自动按 `toolCallId` 将整组工具调用与返回原子配对连选，并在每个安全连续段上独立校验 `sourceEventSeqs`；
    - 检测到未闭合活跃轮次（`turn/start` 未闭合）或宿主 `compaction/start` 进行中时拒绝写入并提示让路；
    - **仅限受鉴权保护的人类网页工作台操作**，严禁向 AI 对话工具 Schema 暴露删改能力；
  - **修复空正文长思考虚抬字符统计问题 + 新增自检项**：
    - `extractEventText` / `getEventCharLength` 彻底剥离 `reasoning` 思考链，并新增 `activeReasoningChars` 独立统计，防止近期仅思考无正文的异常输出虚抬字符计数、误触压缩把早期正常记忆提前压掉；
    - 一键自检新增 `tail_detox_and_drop_guard` 校验项（陪伴版总计 6 项、工具鱼版总计 7 项），并新增真实 `@deepseek-ai/dsh-session` + `@deepseek-ai/dsh-session-format-v3-to-v4` 宿主契约测试。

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
