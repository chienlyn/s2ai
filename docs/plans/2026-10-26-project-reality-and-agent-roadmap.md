# s2ai / Hupomnema 0.6.2 完成状态与后续迭代规划

评估日期：2026-10-26。0.6.2 产品边界、命名、免费 MCP 复用及验证已完成具名快照的本地验收，详见下方状态记录。第二节保留实施前 0.6.1 的评估快照。候选 Agent 功能尚未获准实施。

参考：[Hupomnema 0.6.1 架构复盘与 Pro Agent Loop 演进设计](<D:/ob/00 Inbox/Hupomnema 0.6.1 架构复盘与 Pro Agent Loop 演进设计.md>)。当前源码及本轮验证优先于参考文档和历史记录。

## 当前状态与下一步

- **0.6.2 已验收快照**：Core 来源 `6123cc5705c417059e62882ca0e282b6985c3768bec93eca2bfa966a94143759`；Pro `.amp/in/releases/iteration-0.6.2-02/passed.json` 记录 25 步通过；Core `.amp/in/release-0.6.2-final/delivery-verification.json` 记录最终包验证通过。汇总见 `.amp/in/iteration-0.6.2-final-inputs/completion.json`。这表示本地验收，不表示已发布。
- **0.6.2收口时的来源复核（历史记录）**：当时Core来源为 `b516bb4df1f7df3ed3b14cbcfe8f55df22ae503288382fc28a2b8d2640fe0c92`；与最终快照相比，仅 `AGENTS.md`、`README.md` 和本文不同。此后已新增候选实验材料与计划，不能将当时“仅文档不同”作为当前树结论。旧EXE、receipt和passed只属于原快照；新文档同样改变来源，不自动更新pin或重编。
- **剩余现场验收**：物理 Ctrl/拖拽、混合 DPI、真实外部模型、真实 Hermes 写入及实际 Obsidian 渲染尚无本轮完成证据。日常个人版本交付还须另行证明完整配置、会话和附件连续性；干净分发包验收不能代替该证明。
- **当前明确需求与实施建议**：[自有Agent主体执行计划第七节](2026-10-26-agent-runtime-execution-plan.md#7-当前三项需求统一契约与实施批次)：本地循环泛化、MCP正文标记与文末引用、多步状态栏，按共用骨架/状态、通用引用、映射及策略三批推进。所有MCP由用户配置，不预置服务、不硬编码服务器或工具品牌/schema。当前已完成分析规划，未编译或实施生产代码。[历史辅助解释方案](2026-10-26-history-assisted-explanation-proposal.md)的暂停仍仅针对该候选，不阻止三项当前需求。本文后续“下一轮0.6.2”及第四节保留为原实施契约，应结合本节理解。

## 1. 产品约束与迭代编号

用户已明确：**Core 产品名为 s2ai，Pro 产品名为 Hupomnema；s2ai 是 Hupomnema 的底座和完整基础产品。s2ai 不包含任何 Pro 功能实现，不能以隐藏入口、运行时关停或无授权来代替构建隔离。MCP 保留为 s2ai 的免费基础能力。**

| 归属 | 能力与责任 |
| --- | --- |
| **s2ai / 共享底座** | 划词、普通 AI 聊天、Profiles、本地历史、浏览器/原生上下文、MCP 配置/传输/直接回答/现有工具循环，以及两产品共用的基础请求和显示逻辑 |
| **Hupomnema / 私有扩展** | 本地 CLI/Pi/OpenCode 执行、Hermes Bots、Obsidian、截图 OCR；后续经论证成立的知识工作流组合 |
| **可留在底座的中性契约** | 被动 DTO、配置/历史无损保留、通用生命周期和扩展接口；不能借契约名义携带高级执行器、可执行界面、专属模型工具编排或后台恢复逻辑 |

**下一轮建议编号为 0.6.2，主题为「产品边界、命名与验证基线收口」；本轮不增加产品功能。** 当前最新本地版本已经是 0.6.1，旧的 0.3.0-alpha.N 线不再续号。

新增能力先通过第七节论证，再确定实现与最终版本。**0.7.0 是功能迭代候选编号，不是已批准的 Agent Loop 项目**；0.7.1/0.8.0 不预先承诺 Obsidian Agent 写入、CLI 委托或 Hermes 接力。

| 阶段 | 用户可感知结果 | 退出条件 |
| --- | --- | --- |
| **0.6.2（下一轮）** | 基础产品明确叫 s2ai，高级产品叫 Hupomnema；免费 MCP 行为一致；高级实现仅在后者 | 独立 s2ai 构建与高级功能隔离证据、共享 MCP 回归、新快照完整双版门禁与包验证通过 |
| **0.7.0 候选** | 仅在论证成立时，以原有入口将当前选区与相关本地历史结合，展示可核查来源 | 与普通检索/固定预检索比较证明增益，复用现有 Profile/浮窗/历史，无第二套配置和会话系统，取消/恢复/隔离验收通过 |
| **以后逐项评审** | Vault 检索、模型建议写入、CLI 委托、Hermes 接力 | 每项独立证明必要性、整合收益和维护成本；允许延期或放弃 |

## 2. 当前项目事实

### 2.1 源码、仓库与交付

- Core：`package.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json` 均为 **0.6.1**。Core 使用 Tauri v2 / WebView2，并非单独基于 tao/wry 的自建宿主。
- Pro：相邻 `C:/Users/chienlyn/dev/hupomnema-pro`，Cargo 同为 **0.6.1**，path 依赖公共 `select2ai_core`。其 Git 仓库目前没有提交，不能仅凭 revision 复现私有组装。
- Core 为 `master`，本地较跟踪的 `origin/master` 多 3 个提交；本轮未 fetch，不能据此判断实时远端状态。HEAD 为 `c16658650a22d795d953fd00629fef71d5811fc4`。
- 评估开始时已有 `frontend/action.html` 与 `frontend/settings.html` 未提交调整，主要为紧凑工具按钮和设置页错误栏显示。本轮保留原改动。
- README 首页和 Core 使用指南仍称 0.5.3；README 后文及 portable 指南仍有 0.5.1；发布记录目录最新为旧线 alpha.38。它们不能代表当前版本或验收状态。
- `.amp/in/release-0.6.1/` 存在 Core/Pro 两份便携 ZIP、校验文件和解压目录。版本、edition、release/non-development 内嵌身份均得到核查；Core EXE 为 18,933,760 字节，Pro EXE 为 24,870,912 字节。单 EXE 大小不代表含 OCR 运行库的完整 Pro 包大小。

本轮新增规划文件之前，两版产物对应当前工作树：

| 身份 | 核查值 |
| --- | --- |
| 共同 Core source SHA-256 | `bd7e9ac9fb79a6b7f6bea764a9c5e253e518d023082f155178966a469e958364` |
| 共同 contract hash | `c6c79bf41a373879d36d260e84b5a2a2599594686a4d83a89affd119e814a0fa` |
| Pro assembly SHA-256 | `3cf8b863ce3b74ea35a6333f7812ba28a98ee9620a3fc51da41a1e7739f84472` |
| Core EXE SHA-256 | `f7c602f686df281e955e1a0b9a6e082d0f2c6e9a577f73411ed9a23f84f2fc4b` |
| Pro EXE SHA-256 | `f3cf75c1ee2106488dcb1170381e05edf925255f2c5729d8c7e9b8247c7d8db6` |
| Core ZIP SHA-256 | `91e2e55cbca825617843da914981cb0d8b67d440039ae491ecc4632a0b5db729` |
| Pro ZIP SHA-256 | `dfcc22e2855bd8858377675144ed9494d86d2060a57665cd8c5dd959f836a5ad` |

已重新计算 EXE/ZIP 哈希并读取两版 EXE 的 `--build-info`，与 BUILD.json、校验文件、当前 Core/Pro source snapshot 对照一致。这里只验证了身份和字节完整性，没有由此推断 UI 或完整运行验收通过。

**本文自身属于来源输入。落盘后旧 0.6.1 EXE 不再对应包含本文的新源码快照；旧包仍保留其原始身份，不修改旧元数据、不自动更新 pin。**

### 2.2 已实现与实际差距

| 参考设计项目 | 当前现实 | 主要证据 |
| --- | --- | --- |
| Rust 工具循环 | 已有 OpenAI-compatible SSE、tool_calls 分片拼装、最多 8 轮、工具结果回填、未关联工具拒绝；Core 与 Pro 各有一份且本轮确认字节一致 | Core/Pro `src-tauri/src/ai_mcp.rs:109-225` |
| 普通 LLM 流式客户端 | 普通 API 路由和工具路由不同；不能把拒绝工具调用的普通 API 客户端直接当 Agent runtime | `src-tauri/src/ai.rs`、`ai_mcp.rs`、Core `lib.rs:1468-1489` |
| 取消、会话占用与请求快照 | 已有请求唯一性、每会话单执行、取消和冻结配置；MCP 回答外层有 120 秒超时 | Core `request_manager.rs:24-40`、`lib.rs:1439-1489`，Pro `lib.rs:96-108` |
| MCP transport | 已有 stdio 和 Streamable HTTP，已发现/调用工具；不是待从零开发的 SSE 客户端 | Core/Pro `mcp.rs` |
| 50 条执行记录 | 已接收 retrieval/tool/progress 事件，记录最多 50 条；是窗口内文本日志，没有 call_id、步骤结构、耗时和持久化 trace | `frontend/action.html:112-128,267-287`，`ai.rs:215-225` |
| Profiles | 已有系统提示词、模板、模型覆盖、MCP server 关联和 CLI/Pi/OpenCode 后端；没有统一内置工具能力配置与 max_steps | `ai.rs:105-127` |
| SQLite 历史 | 已有会话/消息/动作快照等存储，无 Agent 历史检索工具和来源引用接口 | `session.rs:129-195` 及 CRUD |
| Obsidian | 已有固定摘录动作、模板、写入回执与 OCR 工作流；尚未成为统一 Agent search/read/append 工具集 | Pro `obsidian_capture.rs`、`obsidian_write.rs`、`screenshot_job.rs` |
| 通用写入审批 | 未实现；Hermes 有其专属远端审批，不能直接等同本地工具审批 | Pro `hermes.rs`、当前 `StreamEvent` |
| Hermes 会话 | 远端 Hermes 是 transcript 权威，本地 bot_conversations 是导航元数据 | Core `session.rs:16-20` |
| CLI / Pi / OpenCode | 已有可选后端，尚非统一 loop 内的委托工具 | Pro `lib.rs:59-109` |

### 2.3 产品边界核查与现状修正



最近提交 `c166586` 主动把 `ai_mcp` / `mcp` 纳入 Core，并去掉其 Pro requirement；`frontend/modules.js:14-16` 特判 MCP 免费，`settings.html` 直接包含 MCP 设置。**用户本轮确认保留这一决定。MCP 位于 Core 不是 Pro 泄漏，也不应追加 Pro 授权门。** 旧复盘与 README_core 的「MCP 属于 Pro」描述已过时。

需要收口的问题是：

1. Core / Pro 都保留相同 `ai_mcp.rs`，且各有 MCP manager/路由，形成重复基础实现；Hupomnema 应复用 s2ai 唯一基础实现，不能保留第二份免费能力。
2. Rust module snapshot 仍将 MCP 建模为可授权模块，前端则无条件视为免费；配置保存也额外特判 MCP。应消除免费能力与 Pro 权益模型的矛盾，保留旧字段的无损兼容，不把过渡标记当作产品权限。
3. Core `package.json` 与 Tauri `productName` 当前都是 Hupomnema；私有组装为 Hupomnema Pro。与本轮指定的 s2ai / Hupomnema 命名均有差距。命名修订不应顺带迁移用户目录或改变应用 identity。
4. 主要高级执行模块位于私有仓，Core 不含 Pi/OpenCode/CLI/Hermes/Obsidian/OCR 执行器；Core 前端仅在 pro edition 读取私有 overlay。但仍有 Pro 专属支撑逻辑和运行时隐藏界面，不能据此宣称所有 Pro 实现已完全剔除。
5. Core `storage.rs:66-138` 包含 `backup_before_pro_upgrade` / `backup_pro_data`，识别 Pro 升级标记、授权文件与 obsidian-writes.sqlite；Core `lib.rs:1675-1678` 按 compiled modules 启用它。这是实际编译的 Pro 升级策略，虽默认 Core 不调用，也不属于纯 DTO，应迁回私有组装，公共层只保留通用 WAL 一致备份原语与必要启动钩子。
6. `frontend/settings.html:86,104-108,770-782` 在公共源中保留模块 tab/panel、授权状态渲染，并于运行时按 edition 隐藏 tab。独立 Core 前端产物也确认包含这些节点和授权文案；完整授权输入/模块控件在 Pro slots，不在 Core，但其残留页面框架和授权呈现应一并通过构建排除。Core Rust 的 entitlement/modules 验签与导入处理也应划分通用能力契约和 Hupomnema 专属许可证实现，而非全部保留为运行时无效代码。

**当前结论：主要高级执行器已物理分仓，但「s2ai 完全不含 Pro 实现」尚不成立，已有专属升级逻辑及隐藏界面残留证据。** 中性配置/历史兼容、只读标识和 HostExtension 空契约不算高级执行能力；本轮未完成这些残留的迁移或无私有仓完整构建。0.6.2 必须收口后再确认。

### 2.4 验证状态

本轮重新执行：

- `cargo test --locked --offline --manifest-path src-tauri/Cargo.toml --lib -- --test-threads=1`：**59 passed，3 ignored**。
- `node tests/test-modules-ui.cjs`：**13 项 Core/Pro 前端与模块构建检查通过**；临时证据 `.amp/in/modules-ui-elZwbF/`。包含隔离构建、语法、资源哈希与模拟 IPC，不代表 Rust 边界或真实 EXE UI 验收。
- `cargo test --locked --offline --manifest-path ../hupomnema-pro/src-tauri/Cargo.toml --lib -- --test-threads=1`：**130 passed**。
- 两版 0.6.1 实际 EXE 内嵌身份及 EXE/ZIP 哈希：通过上述比对。
- Core 前端以不存在的私有 overlay 路径独立构建通过，输出 `.amp/in/core-independence-3PUpKF/`，16 个资源、features=[]、无私有额外资产；这是前端独立性证据，资源文件名检查仅作补充。
- `cargo metadata --offline --locked --no-deps --format-version 1 --manifest-path src-tauri/Cargo.toml` 通过，当前 Core 直接依赖均来自 registry，无本地私有依赖；未把直接依赖检查称作隔离环境完整构建。
- 在上述实际 Core 前端输出中复查，模块 tab/panel、`hidden=snapshot.edition==='core'` 与许可证状态文案均存在；该结果明确标示残留，不能当成纯净 Core 前端验收通过。

历史完整双版门禁：相邻 Pro 仓 `.amp/in/releases/master-detail-0.5.3-01/passed.json` 存在，记录 **0.5.3、22 步通过**；`cleanup-20261024-01/passed.json` 记录 **0.5.1、22 步通过**。本轮查看的正式门禁运行目录及 0.6.1 交付目录中，未找到绑定 0.6.1 的完整 passed 记录；这不等于所有单项测试从未执行。

本轮未执行真实 EXE UI、完整 22 步配对门禁、物理划词/截图、多 DPI/多屏、真实模型、远端 Hermes 或实际 Obsidian 渲染验收，不以旧通过记录替代。

## 3. 对架构复盘的修订意见

保留「复用已有基础、以内在协调的知识工作流为目标」的方向，所有新能力先论证。具体调整如下：

- **从现有能力演进。** 不重新实现 MCP transport，不另增相同工具循环；1500 行只可作为粗估，不作为验收约束。先比较现有普通查询、固定预检索和有界多步方案，再决定是否需要 Agent。
- **明确唯一实现与所有权。** 免费 MCP 及其现有循环保留在 s2ai；Hupomnema 复用底座，删除其重复基础实现。高级工具注册、Vault/CLI/Bot 执行和专属编排在私有仓，不反向编进 s2ai。
- **区分宿主与会话权威。** 本地 runtime 可无头运行，不代表 Hermes 的远端 Bot 会话自动改用本地推理。未来接力应是显式、带来源和结果归属的新任务，不把同一次 Bot turn 交给两套 runtime。
- **区分事件与推理内容。** UI trace 记录步骤、工具名、状态、耗时和来源，不展示模型私有思维链；不默认传输或持久化原始参数、完整工具输出、凭据与整库内容。
- **修订 IPC 示例。** 沿用当前 `ai-event` envelope 的 requestId，增加版本化、可选的结构化 Agent 事件；字段约定明确 camelCase（Rust 同时处理 variant 和 field 的 serde 命名）。事件至少可按 runId/requestId、sessionId、step、callId、sequence 去重与防止串窗；结束状态区分完成、取消、预算耗尽和失败。
- **审批归 Rust 持有。** 前端卡片只显示状态和提交决定；精确目标、内容哈希、批准 nonce、有效期及单次消费由后端校验。编辑内容必须生成新提案；取消、关闭、重开或重启均不默认批准或重放写入。

## 4. 0.6.2 实施顺序与验收

### A. 证明并收口 s2ai / Hupomnema 实现边界

- 固定一份能力归属清单。s2ai 构建图不得包含本地 Agents、Hermes、Obsidian、OCR 的实际执行器、专属前端脚本/组件、工作进程、模型工具或运行资源；对不小心置于底座的实际实现迁回私有仓。
- 公共 HostExtension、通用取消/存储和无损 DTO 可保留；旧 Pro 配置可被动保存和只读展示必要状态，不能启动执行器或后台恢复。通用 Job 管理用于免费 MCP stdio，不因具有进程能力就误删。
- 将 Pro 专属升级备份策略、许可证验签/导入实现与专属模块/授权界面迁至私有组装；底座仅保留通用能力判定接口与备份/启动原语。不要另造通用插件框架完成这次迁移。s2ai 实际产物中必须没有模块授权页及其可执行渲染/导入逻辑，而非 hidden=true。
- Core-only 在隔离目录构建：只复制经审查的公共 tracked/nonignored 输入，排除 .amp/target/dist 和私有仓，并使用独立 Cargo target 与前端输出；不能只沿用已经编好的 EXE。
- 结合 Rust 模块/依赖图、handler 清单、前端资源清单、ZIP 允许清单与运行负例验收。以包内文件名/feature 标记/字符串扫描作为补充，不能将其当作唯一证明。
- 带旧 Pro Profile/动作配置时，s2ai 在写新历史、启动进程、发远端请求或写 Vault 前明确拒绝；不能悄悄换成普通 API。Hupomnema 保留授权/停用/到期对高级新任务与后台恢复的约束，观察/取消/清理仍可用。

### B. 免费 MCP 单一实现与策略一致

- `mcp` / `ai_mcp` 的唯一基础实现在 s2ai；Hupomnema 的扩展路由不再截获普通 MCP 流程并转给副本。不要以修复为由把 MCP 改回 Pro 或复制底座。
- 从 Pro 权益/开关的活动策略中消除 MCP 免费特判矛盾；保留历史数据与未知字段，桌面 MCP 与 Pi/OpenCode 原生 MCP 的语义分别处理。
- 回归两产品的 MCP direct、Profile 工具调用、固定预检索、冻结服务器配置、取消/超时/工具失败及子进程清理。Hupomnema 未授权或全部高级模块停用时，免费 MCP 仍可按 s2ai 同一规则工作。

### C. 产品命名与来源记录

- 对外产品名：s2ai / Hupomnema。逐项检查 package/Tauri 配置、原生窗口/托盘/错误框、包名/说明、构建元数据及测试预期；由 assembly 提供品牌值，不复制共享 UI。复用 edition 身份，避免为命名再造第三套构建矩阵。
- 本轮仅改产品展示和交付名称，不随意变更 identifier、数据根、配置键、Profile/session ID、IPC 名或 Rust crate 名；内部历史标识可以保留。若确需改 EXE/ZIP 名，显式同步启动器、打包、身份校验和文档，验证旧数据路径与便携模式。
- 实施时两产品使用 0.6.2，更新当前使用指南与 README；历史发布说明保留原样。记录精确来源和双版证据，私有源应有可恢复快照；所有代码/文档稳定后显式接受新 Core pin，再验收，不自动 pin 消除红灯。

### D. 最终候选放行

- 运行两版 locked 库测试、前端/共享检查、独立 s2ai 构建及高级 IPC 负例，再执行相邻 Pro 仓当前 22 步完整门禁和本轮新增回归。必须生成绑定当前实际 EXE 的新 passed.json。
- 单独生成两份 0.6.2 交付目录，不覆盖旧 0.6.1 包。打包名称按新品牌同步后，以 `test-portable-package.cjs` 的 edition、明确源码/EXE/receipt 参数检查实际包；Core 包 UI 单独跑 `test-core-pro-ui.cjs`，现有 `--ui` 仅支持 Pro。
- 同时证明两者共用底座的基础功能一致，以及 s2ai 包不含高级可执行能力/资源。未执行或失败项如实记录；本地放行不等于发布。

## 5. 0.7.0 候选：先证明需求，再选最小闭环

### 用户场景与接口范围

候选场景是「阅读当前选区时，结合过去相关记录解释」。先比较普通历史搜索、固定预检索一次回答与有界多步推理；只有后者对代表性任务带来可重复增益，才在现有 Profile / 工具条 / 浮窗集成。OCR 和 Bots 触发不随同加入。下列技术描述均为通过论证后的候选方案，不是必须实现的清单。

若工具化方案胜出，首批只考虑 `memory.search` 和 `memory.read`，名称和拆分随最小接口评审确定：

- 查询用户明确启用的本地划词/聊天会话，不读取 Bot 远端 transcript、凭据、配置文件或外部 Vault。
- 查询参数限制长度，结果限制条数与总字节数；返回稳定 session/message 引用和截断片段。首版用有界的标题/消息文本查询即可，是否增加 FTS 由数据规模与测量决定。
- 历史正文将发给所选模型进行推理；Profile 应说明读取范围及这一步的数据用途，默认普通 Profile 不启用此能力。
- s2ai 仅在基础历史检索本身有独立用途时增加通用有界查询/读取接口；Hupomnema 将已有存储服务适配成模型工具。禁止仅为 Pro 在底座创建专属 Agent endpoint、表、后台服务或执行器，不创建第二套历史/模型配置。

### Runtime、轨迹与恢复

- 优先以现有 s2ai 循环的通用扩展契约适配私有工具；先定义最少的工具 schema、效果类型、取消与结果上限。是否需要 Tool trait / Registry 由至少两个实际工具的共同需求决定，不先造插件框架。Pro 专属工具与编排留在 Hupomnema；共享基础扩展不得将其实现编入 s2ai。
- 默认 max_steps 建议 4，可配置范围 1–8；同时限制总工具调用次数（建议 12）、累计工具结果体积（建议 64 KiB）及运行时间（建议沿用 120 秒）。这些为初始配置值，验收前可据实际测试调整；若供应商未返回 usage，不虚构 token/成本预算。
- 明确一步为一轮模型请求；末轮不得再启动无法回填的新工具。预算耗尽显示独立状态与已获得来源，不能当作完整成功。
- 保留 RequestManager 预约、取消、配置快照；同一会话不并发执行，切换 Profile 不改变进行中的请求。
- 现有 50 条窗口日志成为结构化 trace 的最近 50 条视图；顶部显示当前步骤/工具。引用点击打开对应历史预览，删除后的来源显示不可用，不跳到其他记录。
- 第一版优先复用现有会话/引用存储及内存执行状态；没有明确的重开/诊断需求时，不新增 run/event 数据表或自动恢复服务。若证明需要持久化，方案须说明最小 schema、容量、清理和双产品兼容；Pro 专属迁移及状态机由私有扩展拥有。
- 窗口隐藏/重开能观察现存执行；进程重启不自动继续工具或重发模型请求。是否显示历史 interrupted 状态由持久化方案决定，不为恢复展示先引入复杂调度器。
- 前端执行记录为活动与证据，不展示推理链。旧 `Text/Tool/Done/Error` 消费者保持兼容，增加 schema/field 协议测试覆盖 action/chat/message-actions。

### 多步方案获准后的候选验收场景

1. 隔离历史 fixture + 本地模型 SSE fixture：选区含上下文→search→read→回答，正确生成步骤、来源和历史关联；零结果时明确说明未找到，来源不能由模型任意伪造。
2. 工具参数分片、交错 call index、缺 ID/名称、非法 JSON、未注册工具、超限结果、预算耗尽、流提前结束均产生可解释终态。
3. 工具执行中 Stop、切换会话、关闭/重开、删除来源、重复事件及并发侧栏刷新不串数据、不重发、不留下运行占用；进程重启不恢复执行。
4. Core 对新增 Agent Profile 保留整条配置和历史，但执行明确拒绝；Pro 模块失效检查覆盖新 run 和每个工具分派。
5. 在隔离 APPDATA 与实际两版 EXE 上验证主入口、步骤条、历史引用和旧 API 路径，再运行新增回归后的双版完整门禁与便携包验收。
6. 真实模型与物理划词另记端到端结果；夹具通过不能代替真实模型工具兼容性和原生输入验收。

## 6. 之后的写入与扩展边界

后续若 Vault 场景通过第七节论证，再先接受限搜索/读取；只有现有固定摘录动作无法满足明确需求时才增加 Agent append 提案。审批绑定 run/call、Vault、规范化相对路径、内容和幂等键；确认前无写入。路径穿越、symlink/junction 越界、重复批准、旧卡片、内容编辑、取消与重启均有负例。已发送但回执不明的写入标为结果不确定，人工核对，不自动重放；复用现有 Obsidian 写回执和去重机制。

任意 MCP 工具不能一概视为只读：按本地策略/显式允许列表分类，未知副作用工具不能静默自动执行。远端工具声明的 readOnly 等提示不是权限边界。外部 CLI 委托继续复用现有 Job、取消、工作目录与产物约束。

Hermes 接力在协议、任务所有权、授权、取消与结果引用明确后单列；现有 Bot pending/unknown-send 不自动重发、远端 transcript 权威和本地 archive 不改变远端 cron 等约束继续成立。不能以「无头」为由把现有远端消息变成本地 Agent 触发器。

## 7. 每项新功能的论证门槛

用户要求：新功能必须证明合理性，并与现有功能协调，平衡能力、易用性和鲁棒性。**想得到、能实现、其他产品有、适合叫 Agent，均不是充分理由。**

每项 proposal 在进入实施前必须形成简短而可检查的结论：

1. **真实问题与对象**：一个明确任务、频率与当前失败点；有代表性实例，说明受益用户，而不是从技术组件反推需求。
2. **最小替代方案**：现有动作/Profile/MCP/固定检索是否足够；比较不做、简化做、完整做的收益和代价。现有能力能解决则优先改进组合，不增加新入口。
3. **有机整合**：归属 s2ai 还是 Hupomnema；输入来自哪里、状态/配置/历史由谁持有、结果落在哪里；复用现有界面和生命周期，不再造平行会话、任务系统或设置。
4. **复杂度预算**：新增依赖/进程、状态、数据库变更、权限、界面概念、跨仓契约和长期测试成本。只为未来假设服务的抽象、调度、持久化或扩展机制先删除。
5. **用户体验**：默认行为可理解，常用任务最少步骤；新增设置各有实际决策价值；用户能知道何时读取/发送/写入什么、怎样停止、怎样理解失败。
6. **鲁棒性与边界**：写前确认、幂等、取消/超时、关闭/重开/重启、失效授权、来源缺失、并发/乱序和数据保留各有明确语义；在真实风险点验证，不堆无关测试。
7. **可比较证据与退出**：同组任务测质量/引用正确性、操作数、延迟、模型调用和失败恢复；事先约定达到什么增益才保留，收益不足则简化或停止。先小范围证明，再扩展。

对本次候选的初判：

| 候选 | 当前判断 | 下一项证据 |
| --- | --- | --- |
| 历史检索并解释当前选区 | 与已有选择/上下文/历史有直接联系，值得验证 | 在同组任务对比手动搜索、固定预检索和多步 loop；不预设多步最佳 |
| 步骤状态与来源预览 | 为已有/候选检索提供可理解性，优先复用现有日志/结果区 | 判断用户是否更容易辨识来源、停止任务和理解失败；不另建 Agent 工作台 |
| 通用 ToolRegistry、持久化 trace | 是实现选项，非用户功能，不自动立项 | 仅为已证明场景提供最小结构；不用假想插件/恢复需求支撑扩建 |
| Agent 决定笔记归档与写入 | 增加错误归档和审批复杂度，暂缓 | 证明现有固定摘录/AI 模板不能解决的实际任务及其净收益 |
| CLI 作为循环内 subagent | 已有可选 CLI 后端，缺少委托的必要性证据 | 证明用户必须在一次知识任务中委托 CLI，而非直接选择现有后端 |
| Hermes 后台接力 | 会话权威、结果和取消边界复杂，暂缓 | 真实长任务需求和协议能力；不能把远端 Bot 与本地 loop 混作一套 |

## 8. 完成口径

用户已授权实施 0.6.2：落实两产品命名、纯净基础构建、免费 MCP 单一实现和当前快照验收；0.7.0 仍仅为新功能候选编号，范围由第七节论证决定。高级能力只存在 Hupomnema，s2ai 保持独立、完整、可维护的基础产品。最终验收证据存于 ignored `.amp/in/`：以当前来源与实际 EXE 绑定的完整门禁 passed.json、独立 Core 证明及便携包报告判断完成，失败或未执行不得由文档替代。历史 0.6.1 包不覆写，不以其结果代替本轮。
