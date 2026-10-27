# Obsidian 阶段 2：划词摘录动作（alpha.34）

日期：2026-10-22。阶段 1 的安全写入服务已接入划词工具栏。
交付为本地 Windows x64 **Release profile** EXE / 便携 ZIP，未签名、未提交/打 tag、未发布 GitHub Release。

## 当前状态

本文仍是 alpha.34 划词摘录的交付记录，后文验收与未纳入范围保持原文。截图 OCR 的现行边界是：识别和文本排版不要求 vault 或笔记已经存在；vault 路径检查只在 Obsidian 摘录消费者 dispatch 写入时进行；含行几何的 `OcrDocument` 保留在内存截图 commit 上，直到 release。非 Obsidian 动作仍不能发起截图流程，这是下一步能力，不是已完成功能。

## 使用

1. 从托盘完全退出旧版，再启动新 EXE。正常 EXE 保留现有 `%APPDATA%\Select2AI` 配置；便携 ZIP 有自己的 `data`，不会自动继承普通版设置。
2. **设置 → Obsidian**：启用、选择 vault、设置 `quotes.md` 或其他 vault 内 `.md` 相对路径，选择引用/纯原文格式和创建策略。
3. 可先执行「检查配置」或明确确认的「测试写入」；测试会追加固定测试文字。
4. 点击 **＋ 添加摘录动作**。该操作仅创建一个本地动作草稿，不改写已有动作。
5. 在「划词动作」中保留或修改名称，按需覆盖目标路径、格式和缺失文件创建策略；留空/选择继承即使用全局设置。
6. 点击底部 **保存**。返回来源应用，选中文字，按住 Ctrl 至少 350 毫秒，点击 **摘录到 Obsidian**。
7. 工具栏显示「已追加到…」后，可点击 **打开笔记**。此过程不调用模型、不创建聊天、不打开 AI 动作窗口。写入无需 Obsidian 运行，打开笔记需要安装并注册 `obsidian://` 协议。

本地摘录动作只在划词工具栏可用。消息右键及 Profile 关联列表不提供它；旧 Profile 中遗留的关联可取消，但不能执行。

## 结果与重试

- 发送前禁用按钮，冻结选区原文、来源、动作、配置和请求 ID；不把 AI 提示词拼装结果当作原文。
- 引用模式附带已捕获的 URL/标题/应用和本地时间；不附加整个上下文。无可信匹配来源时省略，不从工具栏当前焦点猜测出处。
- 同次选区重复点击不会再次写入。重新捕获一个选区是新的收藏操作，允许再次收藏相同文字。
- 失败保留原文，使用 **重试 / 核对结果** 重发原请求 ID，不重新读取系统选区，不自动重试。
- 首次文件预检失败也保留原配置和来源；修改设置不静默改变旧任务的目标。需要用新配置保存时，明确放弃旧任务并重新摘录。
- `uncertain` 不等于成功。部分写入不会被自动补写或回滚；先检查笔记，再核对原请求。原任务未处理时阻止新动作；放弃需确认可能已经写入且不能撤销。
- 刷新工具栏或设置变化不会清除正在写入/待核对任务。若原动作后来改成 AI，旧请求重试直接拒绝，绝不把摘录文本转发给模型。
- 打开笔记仅接受应用已发出的成功回执 ID，重新验证路径与存在状态，构造编码后的 Obsidian URI；不接受前端任意路径，不因打开失败重写笔记。

继续沿用阶段 1 的路径限制、独占创建、原字节保留、journal、32 MiB 笔记/512 KiB 原文上限及非 exactly-once 边界，见 [阶段 1](obsidian-stage1.md)。

冻结快照仅存在当前进程内，最多保留 128 项，优先淘汰最早成功项，不淘汰待核对项。重启后 journal 仍在，但工具栏原文/任务卡不会自动恢复；请手动核对笔记，不把重启视为撤销写入。外部编辑缓冲区及 Sync 仍可能覆盖稍后的文件状态。

## 改动位置

- `src-tauri/src/obsidian_capture.rs`：动作类型/互斥与分流校验、来源匹配、冻结与重试、回执打开 URI。
- `src-tauri/src/main.rs`：选区捕获时保存来源，`run_action` 本地分支、工具栏高度及 `open_obsidian_capture`；消息/聊天路径明确拒绝本地动作。
- `src-tauri/src/ai.rs`、`config.rs`：可选 `obsidianCapture`，兼容旧配置；清除字段时不复活磁盘旧值。
- `frontend/settings.html`、`toolbar.html`、`message-actions.js`：主动添加、专用配置卡、结果/重试/打开反馈及消息动作过滤。
- `scripts/package-portable.ps1`：构建 provenance 明确标记未提交的工作树，避免将 HEAD 冒称为完整构建源码。

## 验证

本轮使用临时 vault、独立应用数据和模型无关 fixture，不改写真实用户笔记。

- `cargo test --no-fail-fast`：**93 通过、0 失败、3 忽略**。忽略项为既有 Word/UIA/剪贴板桌面交互测试。
- 配置、消息动作和 Obsidian 的针对性 Rust 测试通过，包括：类型变化不降级为 AI、首次预检失败的冻结、UNC/特殊字符 URI、消息路径排除、配置字段清除及阶段 1 文件安全测试。
- `node tests/obsidian-settings-smoke.cjs`、`node tests/obsidian-toolbar-smoke.cjs`、`node tests/freeform-smoke.cjs` 通过。
- 前端构建、Debug 构建、`cargo build --release` 通过。
- Debug 和实际 Release EXE 均通过 `tests/test-obsidian-ui.cjs`：设置创建/热加载、原文直接追加、回执重试、工具栏成功/不确定反馈、外部修改后不重写、无 AI 窗口/会话，以及动作类型变化后的拒绝。
- Release EXE 通过 `tests/test-storage.cjs`：普通/便携模式、历史数据保留、互不改写、真实打开数据目录及设置宽/窄布局。
- 已查看工具栏成功/不确定截图；本地验收产物在 `.amp/in/artifacts/obsidian-stage2/`。

测试选区在 UI/IPC 边界注入 fixture 文本；**本轮未自动验证物理 Ctrl 按住、Word/Chrome/纯文本应用完整实操链，也未真正启动用户的 Obsidian**。文件夹选择器交互仍为编译与 mock 验证。没有把全功能 UI 套件或这些人工验收记为通过。

## 未纳入

阶段 3：按轮次保存会话、更新导出笔记。单条回复保存、附件、Daily notes、OMP 加工及 vault 索引也未接入。旧会话保存按钮仍是旧模板路径，其角色分组问题没有在本次改变。
