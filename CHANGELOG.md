# Changelog

## 2026-12-10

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
