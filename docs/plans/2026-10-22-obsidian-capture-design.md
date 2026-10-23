# Obsidian 摘录、会话导出与 CLI 协作计划

状态：阶段 1–2 已实施并完成本地 Release 构建及模型无关验证；阶段 3–4 仍为设计提案，不代表发布承诺。日期：2026-10-22。

实现、使用方式和验证边界见 [阶段 1](../implementation/obsidian-stage1.md) 与 [阶段 2](../implementation/obsidian-stage2.md)。

## 1. 结论与推荐路线

可行。目标体验：选中文字 → 点击「摘录到 Obsidian」→ 将原文追加到指定 vault 的 `quotes.md`，保留旧内容；无需模型、网络或打开聊天窗口。

推荐先实现 **Select2AI 原生本地写入**，再允许 OMP 等 CLI 做可选内容加工。若这里的 OMP 指某个 agent CLI，其具体产品、版本、非交互参数和输出协议尚未确认；本计划不假设其支持任何未验证的参数。

| 路线 | 适用性 | 限制 |
| --- | --- | --- |
| Rust 直接追加 Markdown | 默认；低延迟、离线、Obsidian 关闭时仍可写 | 无法与 Obsidian 编辑缓冲区或其他同步客户端建立共同事务 |
| 专用脚本 CLI | 快速验证或用户自定义工作流 | 需部署可信脚本；通用 CLI 当前传递的是任务提示词，不是结构化摘录 |
| Obsidian 官方 CLI | 可选；通过正在运行的 Obsidian 操作笔记、Daily notes 等 | 依赖支持 CLI 的安装版本及启用配置；首次调用可能启动应用；需专用适配 |
| OMP / 其他 AI agent CLI | 摘要、翻译、标签建议、双语卡片 | 有模型成本、延迟和潜在数据外发；不能把模型回复当作写入成功凭据 |
| Obsidian URI | 写入后打开笔记 | 默认不把内容经 URI 发送；避免长度、编码、确认与隐私问题 |

不需要为了追加一个本地文本文件部署 MCP 服务器、REST 插件或给 agent 整个 vault 的写权限。第一版不安装 Obsidian 社区插件。

## 2. 已核实的项目现状

- `src-tauri/src/obsidian.rs` 已有 `ObsidianConfig`、`SavePayload`、模板渲染和 `save()`。
  - `save()` 以标题生成文件名，然后使用 `std::fs::write`，会覆盖同名笔记；不能直接复用于追加。
  - `default_folder` 目前接受绝对路径；新写入流程须收紧到 vault 内，旧配置需提供迁移提示，不能默默重定向。
  - AI 模板块和 related links 尚未连接真实执行/索引；不能在 UI 宣称已支持。
  - 当前日期算法按 UTC 天数生成，虽注释称 local-date；日记路由需采用真正的本地日期。
- `src-tauri/src/main.rs::run_action()` 当前会渲染提示词、打开 action 窗口并发出 `action-init`；摘录需要独立的本地执行分支。
- `src-tauri/src/ai.rs::ActionItem` 尚无 Obsidian 本地动作类型；已有 Pi / OpenCode / 通用 CLI 配置。
- `src-tauri/src/cli.rs` 接受可信绝对路径 `.exe/.js/.mjs`；不执行 shell、`.cmd` 或 `.ps1`。通过 UTF-8 stdin 发送任务，argv 只替换 `{{model}}`，要求退出 0 且 stdout 非空。追问重放对话，不恢复原生 CLI 会话。
- `frontend/chat.html::saveToOb()` 已有保存入口，但把全部用户消息合并，再把全部 assistant 消息合并，不保留轮次交替；Bot 会话明确不支持该保存路径。
- `frontend/settings.html` 尚无 Obsidian 设置分类；必须提供可用的设置入口，而不是只增加配置字段。
- `src-tauri/src/context.rs::Snapshot` 已有选区、上下文、URL、标题、来源，可用于引用溯源。
- `session.rs` 已保存消息顺序、session ID、会话时间、模型、Profile 和 ActionContext；消息本身只有 role/content，不能捏造逐条消息时间。

## 3. 首版交互

### 3.1 设置

新增「Obsidian」分类：

- 启用开关、vault 文件夹选择、vault 内目标路径（默认 `quotes.md`）。
- 模式：纯原文 / 带来源的摘录；默认带来源。
- 缺失笔记时创建（默认开）；创建父目录需明确允许。
- 是否附加来源链接、来源标题、抓取时间；默认不附加全文上下文。
- 会话导出文件夹（建议 `AI/Sessions`）。
- 「检查配置」只验证路径与权限条件，不悄悄写入；独立「写入测试摘录」按钮需明确说明会修改笔记。
- 「添加摘录动作」由用户主动点击；不改写现有动作和其他配置。

每个摘录动作可覆盖目标路径，便于创建「研究摘录」「翻译例句」等入口。模型选择、提示词和 MCP 选项对本地摘录动作隐藏并在后端拒绝冲突配置。

### 3.2 摘录执行

1. 从当前捕获快照冻结原文和来源；不重复读取已经改变的系统选区。
2. 路径校验并预览解析出的目标（首次配置时）。
3. 生成 capture ID、带时区的本地抓取时间和追加块。
4. 串行追加到目标笔记，确认写入结果。
5. 显示「已追加到 quotes.md」及「打开笔记」；不打开 AI 会话、不产生 AI 请求。
6. 写入失败时保留原始选区供重试，展示可操作错误，绝不显示虚假成功。

重复点击期间禁用动作；同一 request/capture ID 重试不得再次追加。不同时间主动收藏相同文字允许保留，仅提供重复提示。

建议默认格式（时间是抓取时间，不是原文发表时间）：

```markdown
## 2026-10-22 14:35 +08:00 · 来源标题

> 第一行选中文字
> 第二行选中文字

来源：[来源标题](https://example.com/article)
标签：#capture

<!-- select2ai:capture:unique-id -->
```

无可信 URL 时仅保存已捕获的应用/文档来源，不猜测网址或页码。来源标题和链接须安全转义，拒绝危险 URL scheme。纯原文模式只附加原文和分隔空行，不生成标题、标签或引文标记；去重凭据保存在本地写入记录中，不能向原文偷加隐藏标记。

## 4. 后端设计与安全边界

### 4.1 最小配置演进

沿用现有配置并增量扩展，不重构全部动作后端：

- `ObsidianConfig` 增加默认摘录路径、会话文件夹和摘录格式选项，所有新字段有 serde 默认值。
- `ActionItem` 增加可选的 `obsidianCapture` 配置，含 vault-relative `notePath`、格式和 create-if-missing 策略。
- 校验它与 `cli/pi/opencode/mcpAnswer/searchEngine/freeform` 等执行模式互斥；现有缺省配置行为不变。
- 将实际写入抽取为共享服务，摘录动作、聊天导出和未来 CLI 适配共用路径校验、日志和结果类型。

拟新增类型/接口（名称可按实现调整）：

- `CaptureRequest { requestId, text, sourceMetadata }`；来源来自冻结快照，文本不是提示词。
- `WriteReceipt { requestId, relativePath, operation, bytesWritten, status }`；状态区分成功、失败和结果不确定。
- `append_capture(config, capture)`、`export_session(config, session, policy)`。
- IPC 仅传 session ID 给导出后端，由 Rust 从 SessionStore 取权威数据，避免前端重新拼接整段会话。
- `run_action` 对本地动作在渲染 AI prompt / 打开 action 窗口之前分流；继续沿用现有 selection/context 捕获能力。
- 消息右键入口若支持本地摘录，也必须独立执行；不能通过 `prepare_message_action` 等流程误开模型会话。

### 4.2 文件与失败处理

- vault 必须是用户明确选择的存在目录；目标必须是 vault 内 `.md` 文件。
- 拒绝绝对目标路径、`..`、UNC/设备路径、NTFS alternate data streams、Windows 保留名称，以及 `.obsidian` 等配置目录。
- 使用规范化根目录与最近存在父目录校验；处理 symlink/junction 越界和路径替换风险，Windows 不能只依赖字符串前缀。
- 正文始终作为数据；不插入 shell、不执行笔记中的脚本或模板代码。
- 对同一文件的本应用写入建立队列/锁。保留已有文件字节、frontmatter 与换行习惯，用追加打开方式写入；新文件用独占创建避免误覆盖。
- 不承诺跨进程原子追加：Obsidian 未保存编辑、同步客户端和其他程序仍可能竞争；文件锁也不一定被外部程序遵守。明确展示该限制，推荐避免同时编辑同一摘录收件箱。
- 写入 journal 记录 request ID、目标、写入前状态与块哈希；应用内重复请求可去重。处理失败时的部分写入，重启后核对 marker/尾部内容，不盲目自动重试。
- 普通文件与 SQLite 不是同一个事务；不能宣称跨崩溃 exactly-once。无法确定是否已写入时返回「结果待确认」，提供检查/人工重试，尤其是无 marker 的纯原文模式。
- I/O 完成并确认结果后才报告成功；Stop/超时不能撤销已提交的写入，也不能回报「取消成功」后自动重试写入。
- 默认无覆盖、无删除。新建与更新的语义必须明确分离，不继续复用旧的标题覆盖逻辑。
- 默认不发送选区到模型、不遍历整个 vault、不记录正文到诊断日志；启用 AI 增强时明确告知外发范围和模型成本。

## 5. 会话保存：优先修复已有功能

### 5.1 默认保存为独立快照

「保存会话到 Obsidian」导出当前已完成轮次，保留 User → Assistant → User → Assistant 的顺序。

建议文件名：`AI/Sessions/YYYY-MM-DD--短标题--session-id--export-id.md`。session ID 避免同名会话冲突，export ID 让重复导出成为独立快照而非覆盖。相同导出请求重试返回同一 receipt。

笔记包含：

- 安全序列化的 YAML properties：`type: ai-session`、session ID、会话创建/更新时间、导出时间、已知模型/Profile、`tags: [ai/session]`。
- 原始选区（存在时）与来源；旧会话缺失来源则省略，不伪造。
- 按原顺序的逐轮正文；代码块、表格、中文和 Markdown 保留。内部提示词/检索拼装与用户可读正文区分；无法可靠拆分的旧数据标明原始存储内容，不做猜测式清洗。
- 是否包含上下文、工具细节、产物链接由用户选择；默认只含对话正文和最小必要来源，不导出密钥、环境或任意绝对工作路径。
- 正在生成时禁用导出或明确只保存最后完成轮次；不静默导出半截 assistant 回复。

### 5.2 后续可选更新

增加「更新此前导出的会话笔记」时，只更新 Select2AI 管理的明确区块，并验证上次导出的内容哈希。用户修改过该区块则提示冲突，允许另存快照，不覆盖用户批注。笔记移动/重命名后找不到原路径时提示重新关联，不悄悄创建另一份并假称更新成功。

第一版不做持续双向同步。Bot 会话仍保持禁用，直到实现其独立、权威且完整的消息快照接口；不能把普通 SessionStore 的数据当作 Bot 全量记录。

## 6. CLI / OMP 如何接入

### 6.1 能利用现有 CLI，但不能只填一条命令

现在的通用适配会将 `run_action` 生成的 prompt 送入 stdin，其中可能含重复选区、操作指令和上下文；直接把 stdin 附加到 quotes.md 会污染原文。Obsidian CLI 又要求 `content=` 参数；现有适配不会把 `{{text}}` 替换到 argv。因此不建议简单配置 `obsidian append ... {{text}}`。

若用户优先要求 CLI 原型，可提供可信 `.mjs` 专用适配：接收版本化 JSON capture envelope，通过 stdin 获取原文，使用显式 vault/relative path，写入后输出 receipt。它需要新的 capture 调用入口和严格 receipt 校验，不改变现有 AI CLI 的 stdout 文本协议；也不能把它暴露为可追问的聊天后端，防止重放历史重复写入。

### 6.2 官方 Obsidian CLI（后续 transport）

官方文档已提供如下语义；仅为手动示意，不是当前 Select2AI 的即用配置：

```text
obsidian vault="My Vault" append path="quotes.md" content="Selected text"
```

实现时通过进程 argv API 传递参数，不拼 shell 命令。固定 vault 和完整 vault-relative path，绝不依赖当前激活笔记；缺失文件创建独立处理，禁止 overwrite。验证 Windows 注册的真实入口和实际协议，不能为了调用 `.cmd` 放宽通用 CLI 的安全边界。

专门测试换行、字面量 `\n`、反斜杠、引号及长文本的无损传输；CLI 文档使用转义序列表示换行，不能假设任意正文可直接无损塞入 `content=`。Windows 命令行长度也是限制，长会话默认走本地文件写入，不擅自截断。不要调用 CLI `eval` 执行生成的代码。退出码不等于已验证笔记内容，仍须核对 receipt/marker。

文档说明需要支持 CLI 的 Obsidian 安装器（当前页面建议 1.12.7+）、启用并注册 CLI，命令通过 Obsidian 应用运行；未启动时首次命令可能启动应用。需按用户实际版本验证，不在本计划中声称本机已验证。

### 6.3 OMP 的推荐角色

推荐流水线：原文冻结 → 可选 OMP 加工 → 用户预览 → Select2AI 确定性保存。

- OMP 返回摘要、建议标签或译文；原文只取冻结快照，不取模型复述。
- 不给模型决定文件路径，不允许模型改变 vault、覆写旧内容或把正文指令当系统操作。
- 失败时允许只保存原文；不冒称加工成功。
- 第一版人工预览确认，不自动保存任何 agent 返回内容。
- 若确需 agent 直接写 vault，另行设计最小权限工具与写后校验；现有 CLI 是用户权限可信进程，不是沙箱。

## 7. 推荐的后续功能与 Obsidian 配套

| 优先级 | 功能 | 实施建议 |
| --- | --- | --- |
| P0 | 选区追加到固定笔记 | 原生本地动作，默认 quotes.md，保留原文与来源 |
| P0 | 按轮次导出普通会话 | 修复已有入口，默认不可覆盖快照 |
| P1 | 保存单条 AI 回复 / 选中的消息文本 | 接入消息操作菜单，复用同一写入服务；不重发模型请求 |
| P1 | 保存后打开目标笔记 | 使用安全编码的 `obsidian://open`，只传路径/定位，不传全文 |
| P1 | 日记收集 | 配置 Daily notes 文件夹和日期格式，或官方 CLI `daily:path`；不假定所有 vault 使用同一路径 |
| P1 | 翻译例句/术语卡 | 保存中文原文、采用英文、出处、项目标签；译文缺失时不自动杜撰 |
| P2 | 摘要、标签、相关笔记建议 | 明确启用的 AI 增强；只读取允许目录，先预览确认 |
| P2 | 多 vault / 最近目标 / 收藏目标 | 先扩展目标选择，再考虑索引；禁止用模糊笔记名自动跨 vault 路由 |
| P2 | 会话产物导出 | 只复制用户选中的白名单文件至附件目录，使用相对链接，处理重名/大小/缺失，不链接临时绝对路径 |

Obsidian 配套建议：

- **Properties + Templates**：会话笔记的统一元数据；追加块不重复插入 YAML frontmatter。Select2AI 模板和 Obsidian 模板各自执行，不能暗示两种引擎互通。
- **Daily notes**：把临时摘录归入每日收件箱，可选保留 quotes.md 作为长期摘录本。
- **Backlinks / wikilinks**：经用户确认关联项目笔记；长期可生成唯一块 ID，形成可引用的摘录链接。
- **Search / Bookmarks**：收藏 quotes.md 与 `#capture`、`#ai/session` 搜索，无需插件即可回顾。
- **Bases（可选）**：会话或术语卡按一文件一条记录保存时，可按 properties 建目录视图；不要把聚合 quotes.md 中的每个区块宣称为原生文件级数据库记录。
- **Web Clipper（可选）**：需要完整网页归档时使用；Select2AI 聚焦跨应用选区及 AI 会话，不在首版重复实现网页剪藏器。
- **Sync / 备份**：独立配置并保留冲突处理；本地写入成功不代表已同步到其他设备。不要同时叠加多个同步引擎来解决写入竞争。

## 8. 分阶段实施与改动范围

### 阶段 A：安全写入服务与设置

- `src-tauri/src/obsidian.rs`：拆分 create/append/export；路径校验、换行保留、receipt、失败处理与单元测试；隔离旧覆盖行为。
- `src-tauri/src/ai.rs`、`src-tauri/src/config.rs`：兼容默认值、新配置校验与互斥规则；验证配置往返不会丢字段。
- `frontend/settings.html`：Obsidian 分类、目标预览、检查与显式测试写入。
- 完成门槛：临时 vault 的现有 quotes.md 内容完整保留，关闭 Obsidian 也能追加，无网络请求，无静默覆盖。

### 阶段 B：划词摘录动作

- `main.rs`：原生动作分流、冻结来源、阻塞文件 I/O 移出 async 运行线程、注册必要 IPC。
- `frontend/toolbar.html`：pending 状态、成功/错误反馈和打开笔记入口；失败保留可重试数据。
- 审查 `frontend/message-actions.js`、`frontend/action.html` 的动作复用点：本地动作必须单独路由或明确过滤，不能意外送入 AI 后端。
- 完成门槛：Word、浏览器、纯文本应用中一次操作只追加一次；无需 AI 端点配置。

### 阶段 C：修复会话导出

- `frontend/chat.html`：传 session ID 和导出策略，不再按角色聚合文本。
- `session.rs` / `main.rs` / `obsidian.rs`：加载会话快照、按序 Markdown 渲染、独占新建、元数据与导出记录。
- 完成门槛：多轮会话顺序正确，同名不同会话不冲突，重复导出不覆盖，Bot 不被误导出。

### 阶段 D：可选增强

- 消息级保存、日记、双语卡，再评估官方 CLI transport 和 OMP 适配。
- 在明确 OMP 产品/版本后，验证非交互运行、stdin/stdout 协议、权限、取消和实际写入证明；不安装或运行模型 CLI 作为无提示测试。
- 最后再做更新已有会话区块、附件和受限 vault 检索；不与 P0 捆绑。

## 9. 验收与测试矩阵

自动测试全部使用临时 vault，不写用户真实笔记。

- 保留已有字节/frontmatter；空文件、无末尾换行、CRLF/LF、中文/emoji、多段落、引号、代码围栏与大文本。
- 首次创建、文件已存在、目录缺失/拒绝创建、只读、文件被占用、磁盘写入错误及部分写入。
- 绝对路径/遍历/ADS/保留名/UNC/junction/symlink 越界；安全生成文件名，不只清理几个字符。
- 同文件并发追加、双击去重、同 ID 重试、崩溃后 journal 核对；模拟外部修改，不能错误宣称原子性。
- 来源缺失/失配、危险 URL、恶意 Markdown 元数据；保留原文不执行其内容。
- 多轮会话、代码/表格、同名会话、重复导出、生成中会话、无消息、Bot、遗留缺失元数据。
- 旧配置读写、新动作切换、隐藏字段与后端互斥；关联 Profile/消息菜单不得误调用 AI。
- WebView2 UI 验证：配置保存与重开、窄窗口、键盘可达性、可访问名称、失败可重试、无 AI 窗口闪现。
- Windows 真机：Obsidian 开/关、目标笔记打开且有未保存内容、Sync 外部修改；记录限制而非用本地锁掩盖。
- 阶段 1–2 已运行针对性及全量 Rust 测试、前端 mock、Debug/Release 构建、真实 WebView2/IPC 和存储验收，详见实施记录。选区在测试边界注入 fixture 文本，物理 Ctrl/各来源应用完整实操链仍需人工验收；阶段 3–4 的会话等功能仍待实施。

## 10. 参考与待确认事项

官方 CLI 文档（2026-10-22 查阅）：
https://help.obsidian.md/Extending%20Obsidian/Obsidian%20CLI.md

已从文档核实 append/path/vault、Daily notes 与启动要求；未执行本机 Obsidian CLI。

实施前最少需要用户选择 vault；默认 quotes.md 与原生写入可先完成，不受 OMP 选择阻塞。仅在进入 OMP/官方 CLI 阶段确认具体 CLI、版本与安装位置。默认不覆盖、不自动调用模型、不自动同步或全库索引。
