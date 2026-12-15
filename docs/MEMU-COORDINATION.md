# 与 dsh-memu-memory 协同（v1.1.0 / 双包 0.3.0 起）

`dsh-companion-compact` 和 `dsh-workfish-compact` 会自动与 `dsh-memu-memory` 协同，按 MemU 官方的 `memuCoordination` 协议 v1（`protocol: 'dsh.memu-coordination'`）对接。不需要额外配置，未安装 MemU 时不产生任何开销。

## 两条通道

| 场景 | 通道 | 能力 |
| :--- | :--- | :--- |
| 安装了带 `memuCoordination` 服务的 MemU | **官方通道**（Cordis `ctx.inject(['memuCoordination'])`） | 只读状态查询、整理中让路、按整理游标限制裁剪点、外部折叠许可（begin → replace → commit/abort）、精确撤销被折叠消息的注入去重 |
| 旧版 MemU（没有该服务） | **只读兜底**（只读 `state.json` / `consolidation.json`） | 整理中让路、按整理游标限制裁剪点；**不做任何撤销**，也不写 MemU 目录 |
| 未安装 MemU | 不启用 | 零开销，行为与旧版本完全一致 |

服务的协议名或版本号不匹配时，不会挂载服务，自动沿用只读兜底。

## 行为细则

1. **内部子会话绝不压缩**：MemU 后台整理用的 fork / worker 会话（绑定上带 `consolidationFork: true`）在任何模式下都不会被压缩。
2. **整理中让路**：`consolidating.active = true` 时，自动压缩本轮跳过（`reason: memu_consolidating`），手动压缩和尾巴清理直接拒绝并提示稍后再试。
3. **只折叠已整理的部分**：非紧急自动压缩只折叠 MemU 已核验整理到的位置（`checkedThroughSeq`）之前的原文，比较的是原文区间的末尾（旧摘要合拢时用它覆盖的原始区间）。一点都还没整理时，本轮等待（`reason: memu_cursor_wait`）。游标只用账本里核验过的结果；只有账本完全没有检查记录时，才回退到兼容字段 `lastSleepSeq`，两者绝不取较大值。
4. **紧急与手动穿透**：活跃上下文超过 `thresholdChars × memuEmergencyPercent%`（默认 150%）时视为超紧急水位，这时以及手动压缩都可以穿透游标限制。超紧急水位下如果折叠许可被拒（例如 MemU 正在整理），为防止撑爆上下文仍会写入，但不提交撤销通知。去重记录保持原状，这是安全的一侧。
5. **折叠许可**：官方通道在**第一次写入墓碑前**才申请许可（`beginExternalCompaction`），先生成摘要，不会长时间占用。写入之间临近到期会自动续期。本轮全部写完后，只提交一次（`commitExternalCompaction`）；一条都没写成、提交抛异常或续期失败时，都会调用 `abortExternalCompaction` 释放许可。
6. **撤销通知内容**：
   - `foldedMessageIds`：本轮被替换掉的 surface 事件的 `data.id`，包括 MemU 注入消息，不包括墓碑自身的 ID。
   - `foldedRange`：只用于诊断。
   - `preservedGuide` / `preservedAnchor`：最新的 `<memory-guide>` / Memory Anchor 没有被本次替换移除时为 `true`；会话里原本就没有这类节点时也传 `true`，避免无故触发重投。
7. **节点保护**：规划阶段原地保留 surface 上最新一条 `<memory-guide>` 和最新一条 Memory Anchor，较旧的重复节点照常折叠。网页预览、尾巴清理和自动压缩使用同一套规则。
8. **注入标签不进摘要**：`<memory-context>`、`<memory-guide>`、`<memory-anchor>`、`<memory-freshness>`、`<memory-texture>`、`<memory-due>`、`<memory-anniversary>`、`<memory-lexicon>`、`<memory-cue>`、`<memory-media>` 成对出现时整块剥离。
9. **状态未知不当空闲**：只读兜底读取失败或结构不符时视为“状态未知”。自动压缩最多让路 `memuUnknownMaxYieldMin` 分钟（默认 20），这个时限只用来防止死锁；手动压缩不受影响。
10. **fail-open**：协同过程中任何异常都不会阻塞对话。插件绝不写 MemU 文件，也绝不伪造 `compaction/end`。

## 配置项

| 配置 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `memuCoordination` | `auto` | `off` 完全关闭协同 |
| `memuRespectCursor` | `true` | 非紧急自动压缩只折叠已整理的部分 |
| `memuProtectNodes` | `true` | 原地保留最新 guide / anchor |
| `memuEmergencyPercent` | `150` | 超紧急水位，取 `thresholdChars` 的百分比（100–500） |
| `memuUnknownMaxYieldMin` | `20` | 状态未知时自动压缩最多让路的分钟数（1–240） |

`status` 工具会返回 `memuLinkage`，包含：通道（`service` / `legacy` / `none`）、是否绑定、整理游标、是否正在整理，以及降级原因。

## 已验证

- 双包各新增 9 项协同测试，覆盖服务挂载、只读兜底、决策矩阵、节点保护、许可提交/拒绝/撤销、续期和内部子会话。
- 与 `dsh-memu-memory` 真实的 `memuCoordination` 实现联调通过：被折叠的召回被精确撤销；仍在上下文中的召回继续去重；guide 没有被标记为丢失；许可正常释放。
