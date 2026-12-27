# DSH Compact Plugins

面向 **DeepSeek Harness (DSH 0.2.x / 0.3.x / 0.4.x · Node 22.15+)** 的长对话非破坏性记忆压缩插件套件，采用单一共享核（五层单向纯净架构 `contracts → core → storage → host → application`），零第三方依赖，跨 Windows / macOS / Linux / Android `dsh-go` 通用。

- **GitHub 主仓库**：[guo932286-eng/dsh-compact-plugins](https://github.com/guo932286-eng/dsh-compact-plugins)（[GitHub Releases](https://github.com/guo932286-eng/dsh-compact-plugins/releases)）
- **Gitee 国内镜像（免梯子直链）**：[guo-yuxuan123456/dsh-compact-plugins](https://gitee.com/guo-yuxuan123456/dsh-compact-plugins)（[Gitee 发行版下载](https://gitee.com/guo-yuxuan123456/dsh-compact-plugins/releases)）

本仓库包含两款彼此独立、可按场景选装的插件：

| 插件 | 版本 | 适合人群 | 核心取舍 |
| :--- | :--- | :--- | :--- |
| **[`dsh-companion-compact`](./packages/dsh-companion-compact)** | `0.6.0` | **纯陪伴 / 日常养鱼** | 工具日志与系统噪音全筛掉，最高权重原样保住用户原话、情绪、日常琐事与约定，并均衡保留角色关键判断与回应 |
| **[`dsh-workfish-compact`](./packages/dsh-workfish-compact)** | `0.6.0` | **工具鱼（边聊边干活）** | 支持 `hybrid`（双轨）/ `work`（纯工程，默认启用五段式增量锚定摘要）/ `companion`（陪伴）三档；支持步间 0-Token 观察遮蔽与无损 `recall` 回读 |

> **使用提示**：两款插件配置目录、路由、工具名与面板完全独立；但请**不要在同一条会话上同时开启两套自动压缩**（可在网页工作台按会话绑定/排除各自负责的窗口）。

---

## 核心特性（两款插件均具备）

- **非破坏性原位替换（`surfaceOp: replace`）**：只替换上下文活跃视图里的早期片段，**底层原始会话日志一字不删**，且始终保护最近 `keepRecentTurns` 轮对话、未闭合回合及最新系统骨架节点。
- **确定性规则先行 + LLM 写摘要 + 折后质检兜底**：
  1. 先用纯规则黑名单剔除系统时间戳、`<system-reminder>`、自主唤醒噪音与纯操作短口令（`嗯/好的/继续/试试`）；
  2. 再将清洗后的抄本交给当前会话模型（或指定专用模型）生成短期记忆备忘；
  3. 折后自动剥离模型礼貌开场白，拦截敷衍/拒答输出并平滑回退到本地规则摘要兜底。
- **无损可逆：只读按 `seq` / 关键词回查原话（`recall`）**：
  - AI 觉得某条 `[短期记忆摘要 seq A-B]` 或 `[阶段记忆总览 seq A-B]` 太简略时，可调用工具 `action: "recall"` 随时翻回本会话被折叠的原始对话（模型工具严格锁死当前会话、禁止跨会话读写；受鉴权保护的网页工作台可跨会话管理与只读检视/回查任意会话）；
  - 网页工作台的「已有摘要」卡片中同样提供一键「回查原话」与关键词检索。
- **旧摘要二级合拢（摘要叠摘要，不套娃）**：
  - 保护线前累积较多一级小摘要时，始终保留最近 8 条一级摘要的高颗粒度细节，温和将最老的一批合拢为 1 条 `[阶段记忆总览 seq A-B]`；二级总览永不再参与二次合拢，避免无限衰减。
- **自动 / 纯手动双模式 + 完整网页工作台 + Android `dsh-go` 原生面板**：
  - 可随时关闭 `autoCompact` 切为纯手动模式；
  - 网页端支持会话检索、绑定/排除、候选段勾选、自定义 `seq` 切片、摘要草稿预览（不写盘）、二次确认执行与调试日志查看。
- **🛡️ 尾巴筛查 / 防循环手动排毒工作台（v0.2.1 新增，仅限网页工作台人工操作）**：
  - 支持直接检视 `keepRecentTurns` 保护区内的最近活跃轮次，纯本地零成本自动标出 🔴 `仅思考/空正文`、🟠 `疑似思考/正文复读`、🟡 `工具报错/大载荷`；
  - 支持**双模式排毒**：**「彻底移除（0 Token 蒸发）」**（v0.2.3 起优先把清理段并入紧挨着的真人原话——原样副本、来源不变、模型侧零额外消息；无可并入对象时才写空 `user/message` 占位并与相邻旧占位合并；人类聊天记录原件 100% 保留）与**「强压选中尾巴」**（绕过 `keepRecentTurns` 强制压缩选中片段为精炼备忘）；
  - 内置系统提示/最新上下文硬锁定、`tool-call` / `tool/result` 原子配对连选、未闭合轮次保护与不向 AI 暴露删除工具等四重防误删护栏，同时将 `reasoning` 思考链从字符阈值统计中剥离，避免空正文长思考虚抬字数误压早期正常对话。
- **🧠 与 dsh-memu-memory 协同（v0.3.0 新增 · 官方协议优先 + 旧版只读兜底）**：
  - 安装了带 `memuCoordination` 服务的 MemU 时，自动走官方协议 v1：整理中自动让路；非紧急自动压缩只折叠 MemU 已整理入库的部分；折叠前申请许可，写完后精确撤销被折掉的那几条注入去重，不触发整份 guide / 锚点重投，前缀缓存不受影响；
  - 旧版 MemU 自动降级为只读兜底：读取失败视为“状态未知”，不当作空闲；不做撤销，也不写 MemU 目录。未安装 MemU 时零开销；
  - 原地保留最新 `<memory-guide>` 与 Memory Anchor，MemU 注入标签不进短期摘要，后台整理子会话（含 `memu-fork-*`）绝不压缩；本仓库纯 MIT 许可、与 `dsh-memu-memory` 无隶属关系且不含任何上游源码或夹具（详见 [NOTICE](./NOTICE) 与 [docs/MEMU-COORDINATION.md](./docs/MEMU-COORDINATION.md)）。
- **📦 冷归档减重（v0.2.7 新增 · 自动/手动外存独立文件夹 + 对话留短印象）**：
  - 超长会话累积大量旧摘要时，可在网页工作台「📦 冷归档减重」预览并手动将老摘要外存为独立 Markdown 文件（`<状态目录>/cold-archives/<sessionId>/arc-*.md`，也可按需开启自动减重，默认触发水位 `150,000` 字），对话中只留极短「远期记忆印象」（≤500 字，防套娃）；人可在工作台或文件夹直接翻阅，AI 可通过只读 `archive_list` / `archive_read` 按需回查本会话冷归档。
- **自动批量积攒冷却门禁（v0.2.5 新增，护 KV Cache 防卡顿）**：
  - 自动后台压缩新增 `minBatchTurns`（默认 `6` 轮）与 `minBatchChars`（默认 `24000` 字）双门禁，避免超长会话每轮挤牙膏式 `surfaceOp: replace` 击穿 Prompt Cache 或触发宿主反复重写工具表导致 `.zstd` 归档膨胀；单批暴涨超紧急水位自动放行，手动触发与工作台选区不受限制。
- **🚀 网页工作台自动静默更新提醒、一键在线升级与手动跳转下载（v0.2.2 新增 · v0.2.6 升级）**：
  - 打开插件设置页时自动按 24 小时本地缓存静默检查更新（不打扰主聊天界面、零后台轮询），发现新版本顶部自动亮出提醒横幅（含「查看并升级 / 手动下载 ↗ / 忽略此版本」）；默认优先查询 **Gitee Releases（国内免梯子）** 并在失败时自动切 **GitHub Releases**；
  - 在线下载 `.tgz` 时强制校验域名白名单、`SHA256SUMS.txt` 与 tar 解包结构（防篡改/半截包/SSRF），Windows 桌面端支持外部隐藏脚本安全重启替换并失败自动回滚，Linux/macOS 支持原地更新并提示重启生效，本地 `link:` 开发版自动保护免覆盖；
  - 始终提供 Gitee/GitHub 发行版跳转链接、`.tgz` 直链下载与一键复制手动安装命令。
- **主流养鱼生态开箱兼容**：
  - 自动识别 `dsh-fish`、`dsh-dafeiyu-life`、`dsh-bili-whale`（含 v1.1 `whale-session-*.json`）、`dsh-perch`，并精确过滤其后台自走唤醒、跨对话桥唤醒（含泛化 `bridge-<uuid>`）与 `[SCHEDULE REMINDER]`（对 `bridge: true` 外部人类聊天桥采取低于主人直发消息的降权保底保留，且用户显式 `ignoreSourceKinds` 优先级最高）；
  - 与 `billion-context` / `dsh-world`（自带压缩器）请勿在同一会话同时开启自动压缩。
- **明确的摘要配置优先级**：
  - `P1 路径总控（useLlm）` > `P2 字数硬上限（maxSummaryChars）` > `P3 用户自定义 summaryPrompt（仅 useLlm: true 生效，冲突时压过默认风格）` > `P4 模型路由与回退` > `P5 唤醒/桥过滤`；关闭 `useLlm` 时面板、工具返回值与文档均会明确提示 `summaryPrompt` 暂不生效、改调 `maxSummaryChars`。

---

## 安装方式

### 方式一：下载 Release `.tgz` 离线包安装（推荐）

从下方任意镜像下载对应 `.tgz` 安装包（含 `SHA256SUMS.txt` 校验文件）：
- **国内免梯子直链（Gitee 发行版）**：https://gitee.com/guo-yuxuan123456/dsh-compact-plugins/releases
- **GitHub Releases**：https://github.com/guo932286-eng/dsh-compact-plugins/releases

下载后执行安装（二选一）：

```bash
dsh plugin --profile web add ./dsh-companion-compact-0.6.0.tgz
# 或
dsh plugin --profile web add ./dsh-workfish-compact-0.6.0.tgz
```

### 方式二：从 npm 安装（发布 npm 后支持，国内走 npmmirror 免梯子）

```bash
# 纯陪伴通用版（二选一）
dsh plugin --profile web add dsh-companion-compact

# 工具鱼（干活+陪伴双轨）通用版（二选一）
dsh plugin --profile web add dsh-workfish-compact
```

*(安装后重启一次 DSH 服务，即可在设置页看到「记忆压缩」/「工具鱼记忆压缩」完整工作台。)*

---

## 本地开发与打包

要求 **Node.js >= 22.15.0**（使用内置 `node:test` 与 `zlib.zstdDecompressSync`，零第三方依赖）：

```bash
# 从 packages/compact-core 同步两包生成文件并重新打包客户端脚本
npm run sync:core

# 静态语法 / LF / 五层 DAG / 循环依赖 / Schema / 零隐私门禁
npm run check

# 运行两套插件全部单元测试
npm test

# 运行六维真实压力测试（10w 帧索引、大载荷观察遮蔽、高并发锁、冷归档等）
npm run stress

# 打包双形态产物（运行时 .tgz + 纯净源码 .zip + SHA256SUMS.txt）
npm run pack:all

# 一键运行全五道发版门禁（Gate 0–4）
npm run release:gate
```

---

## License

[MIT](./LICENSE)
