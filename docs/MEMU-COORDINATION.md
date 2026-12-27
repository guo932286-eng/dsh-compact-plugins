# 与 dsh-memu-memory 协同（v1.4.0 / 双包 0.6.0）

`dsh-companion-compact` 和 `dsh-workfish-compact` 会自动与 `dsh-memu-memory` 协同，按 MemU 官方的 `memuCoordination` 协议 v1（`protocol: 'dsh.memu-coordination'`）对接。不需要额外配置，未安装 MemU 时不产生任何开销。

> **开源许可与独立性边界**：本仓库采用纯 MIT 许可，仅按公开协议与运行时服务探测协同，与 `dsh-memu-memory` 无隶属关系，不含任何上游源码、文档正文或测试夹具（详见仓库根目录 [NOTICE](../NOTICE)）。

## 两条通道

| 场景 | 通道 | 能力 |
| :--- | :--- | :--- |
| 安装了带 `memuCoordination` 服务的 MemU | **官方通道**（Cordis `ctx.inject(['memuCoordination'])` + `safeGetService` 安全读取） | 只读状态查询、整理中让路、按整理游标限制裁剪点、外部折叠许可（begin → replace → commit/abort）、精确撤销被折叠消息的注入去重 |
| 旧版 MemU（没有该服务） | **只读兜底**（只读 `state.json` / `consolidation.json`） | 整理中让路、按整理游标限制裁剪点；**不做任何撤销**，也不写 MemU 目录 |
| 未安装 MemU | 不启用 | 零开销，行为与旧版本完全一致 |

服务的协议名或版本号不匹配时，不会挂载服务，自动沿用只读兜底。

## 行为细则

1. **内部子会话绝不压缩**：MemU 后台整理用的 fork / worker 会话（会话 ID 匹配 `memu-(worker|fork|consolidate|maintenance)-*`、`agentPreset` 匹配 `memu-fork-*`、或带 `consolidationFork: true` / `memoryOwnerSessionId`）在自动、手动、观察遮蔽与尾巴排毒等所有入口一律拦截。
2. **整理中与外部折叠互斥红线（任何模式均不绕过）**：`consolidating.active = true` 或 `externalFold.active = true` 时，自动、手动及紧急保护压缩一律本轮让路（`reason: memu_consolidating` / `memu_external_fold_held`），即使中途关闭记忆也不穿透正在运行的整理任务；申请折叠许可被拒时本轮让路，绝不改走无许可分支。
3. **MemU 记忆关闭 / 仅开全局记忆（`consolidationEligible` 协同）**：
   - 当官方通道明确返回 `consolidationEligible === false`（例如会话关闭记忆、仅启用全局记忆、或私有记忆尚未关联库）且会话空闲时，普通自动压缩不再等待私有整理游标，直接按自身水位折叠，但写入前**仍须申请折叠许可并提交实际结果**；
   - 旧版 v1（如 `1.6.4`）未暴露 `consolidationEligible` 字段时，绝不将字段缺失当作 `false`，也不把 `checkedThroughSeq === null && pendingThroughSeq === null` 双空游标当作通行证（私有记忆刚开启、首次整理尚未登记时亦为双空状态）；无有效核验游标时本轮暂缓，由动态紧急保护兜底。
4. **只折叠已整理的部分（写入前重查）**：已启用私有整理（`consolidationEligible !== false`）的非紧急自动压缩只折叠 MemU 已核验整理到的位置（`checkedThroughSeq`，`0` 亦为有效游标，`pendingThroughSeq` 不是完成凭据）之前的原文，比较的是原文区间的末尾（旧摘要合拢时用它覆盖的原始区间）。游标只用账本里核验过的结果；只有账本完全没有检查记录时，才回退到兼容字段 `lastSleepSeq`，两者绝不取较大值。长耗时异步摘要完成后、落盘写入前会再次查询 `getSessionSyncState(sid)`，若绑定状态、资格或游标收紧则放弃旧摘要写入。
5. **动态紧急穿透水位（对齐宿主原生压缩上限）**：
   - 活跃上下文超过 `thresholdChars × memuEmergencyPercent%`（默认 150%）**或**达到按当前模型窗口与真实预留输出（`request/header.config.maxTokens` / `llm.resolveModelInfo`，预留封顶放宽至 `50%` 兼容 `200k/64k`）动态计算的 `memuEmergencyContextPercent`（默认 `0` 自动：如 128k/16k→33%、200k/16k→51%、200k/32k→42%、200k/64k→31%、1M/32k→70%，窄窗 128k/32k 自动压帽至 19% 严格低于宿主 `compaction-basic` 阈值）时视为超紧急水位；
   - 超紧急水位与手动压缩**仅绕过游标限制，绝不绕过互斥**；写入前同样申请折叠许可，许可被拒则本轮让路。
6. **全路径折叠许可与续期**：
   - 自动/手动压缩、步间观察遮蔽（`observationMasking`）、`phone-skills` 历史剥离、尾巴排毒（`tail-prune`）、L3 冷归档与记忆整理（`curation`）均统一接入官方折叠许可；
   - 官方通道在**第一次写入墓碑前**才申请许可（`beginExternalCompaction(sid, { leaseMs, throughSeq })`，租约默认 5 分钟），先生成摘要不空占租约；临近到期（剩余 ≤60 秒）自动调用 `renewExternalCompaction` 续期；本轮写完后只提交一次（`commitExternalCompaction`）；无写入、续期失败或异常时立即 `abortExternalCompaction` 释放许可；
   - **L3 冷归档不触碰原始日志**：本插件冷归档仅将已有温摘要另存为 `.md` 并追加 `surfaceOp: replace` 墓碑，**绝不删除或移走宿主原始 `.jsonl.zstd` 会话事件日志**，完整原文始终可读。
7. **撤销通知内容**：
   - `foldedMessageIds`：本轮被替换掉的 surface 事件的 `data.id ?? data.message.id`，包括 MemU 注入消息，不包括墓碑自身的 ID；
   - `foldedRange`：只用于诊断；
   - `preservedGuide` / `preservedAnchor`：最新的 `<memory-guide>` / Memory Anchor 没有被本次替换移除时为 `true`；会话里原本就没有这类节点时也传 `true`，避免无故触发重投。
8. **节点保护与 1.6.x 注入标签剥离**：
   - 规划阶段原地保留 surface 上最新一条 `<memory-guide>` 和最新一条 Memory Anchor，较旧的重复节点照常折叠；
   - `<memory-context>`、`<memory-working>`、`<memory-continuity>`、`<memory-recall>`、`<memory-guide>`、`<memory-anchor>`、`<memory-freshness>`、`<memory-texture>`、`<memory-due>`、`<memory-anniversary>`、`<memory-lexicon>`、`<memory-cue>`、`<memory-media>` 成对出现时整块剥离，不污染短期摘要。
9. **状态未知不当空闲**：只读兜底读取失败或结构不符时视为“状态未知”。自动压缩最多让路 `memuUnknownMaxYieldMin` 分钟（默认 20），只用来防止死锁；手动压缩不受影响。
10. **fail-open**：协同过程中任何异常都不会阻塞对话。插件绝不写 MemU 文件，也绝不伪造 `compaction/end`。

## 配置项

| 配置 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `memuCoordination` | `auto` | `off` 完全关闭协同 |
| `memuRespectCursor` | `true` | 非紧急自动压缩只折叠已整理的部分 |
| `memuProtectNodes` | `true` | 原地保留最新 guide / anchor |
| `memuEmergencyPercent` | `150` | 超紧急水位，取 `thresholdChars` 的百分比（100–500） |
| `memuEmergencyContextPercent` | `0` | 按模型上下文窗口占比计算的紧急穿透水位（`0` 自动，或手工 `20`–`95`） |
| `memuUnknownMaxYieldMin` | `20` | 状态未知时自动压缩最多让路的分钟数（1–240） |

`status` 工具会返回 `memuLinkage`，包含：通道（`service` / `legacy` / `none`）、是否绑定、`memoryActive`、`consolidationEligible`、整理游标、是否正在整理，以及降级原因。
