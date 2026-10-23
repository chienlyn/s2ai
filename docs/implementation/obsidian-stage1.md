# Obsidian 阶段 1：本地安全写入与设置

实现日期：2026-10-22。本记录保留阶段 1 时点的行为与验证；阶段 1–2 现已合入 alpha.34 本地 Release 交付，当前用法见 [阶段 2](obsidian-stage2.md)。下文「尚未接入」描述阶段 1 时点，不是当前版本功能表。
设计：[摘录与会话导出计划](../plans/2026-10-22-obsidian-capture-design.md)。

## 已实现

设置 → **Obsidian**：

1. 勾选启用，选择 vault 文件夹或输入其绝对路径。
2. 摘录目标默认 `quotes.md`，必须是 vault 内相对 `.md` 路径。
3. 选择「引用」或「纯原文」，设置来源标题/链接/时间戳、缺失笔记和父文件夹的创建策略。
4. **检查配置（不写文件）** 返回规范化目标、存在状态和警告，不创建笔记、文件夹或回执数据库；不能保证实际 ACL 可写。
5. **测试写入（会修改文件）** 先检查并确认绝对目标，再追加后端固定测试文字。使用当前草稿，不会保存配置。完成后可点击底部「保存」持久化设置。

测试会真实修改所确认的笔记，建议首次使用临时 vault。Obsidian 无需运行，不需要 CLI、插件、模型或网络。

会话文件夹设置已持久化，但要到阶段 3 才用于新导出。阶段 2 的划词摘录动作、按轮次会话导出、单条回复保存、打开笔记、OMP 加工及 Daily notes 尚未接入。

## 文件安全与确认

- 已有文件只追加，不截断；保留原有字节/frontmatter。引用模式按已有 CRLF/LF 换行，纯原文不改写正文、不加隐藏 marker，只加分隔空行。
- 笔记默认允许独占新建；父文件夹默认不创建，需明确勾选。
- 拒绝遍历、绝对目标、ADS、Windows 保留名、配置目录及目标路径中的 junction/symlink/reparse point。拒绝 hardlink 笔记。
- Windows 目录句柄阻止写入期间替换祖先目录，笔记句柄拒绝并发写入/替换。检查与确认之间若 vault 根别名换向，写入会因与确认绝对路径不同而拒绝。
- UTF-8 笔记上限 32 MiB，原文上限 512 KiB；非 UTF-8/二进制目标拒绝追加。
- 同一应用的写入串行。`obsidian-writes.sqlite` 位于应用数据目录，记录请求 ID、目标、长度和 SHA-256 指纹，不记录摘录正文。
- 只有写入、同步和读回核对成功才返回 `written`。相同请求 ID 重试会核对文件后返回 `alreadyWritten`，不会再次追加；内容/目标不匹配则拒绝。
- 部分写入、回执落盘失败或文件已被外部修改时，不盲目重放。结果可能为 `uncertain`；界面保留原目标和警告，即使写入期间编辑了草稿也不会吞掉回执。
- SQLite 与 Markdown 不是同一事务，不承诺跨崩溃 exactly-once；无法确认时请检查文件，不要立即再次点击测试。

这些锁无法阻止 Obsidian 的未保存缓冲区在稍后覆盖文件，也不能协调其他设备的 Sync。建议避免同时编辑摘录收件箱；本地成功不代表远端同步成功。

## 旧保存入口的行为变化

`save_to_obsidian` 的旧模板渲染仍保留，但文件写入改为 **vault 内独占新建**：

- 同名笔记已存在时报告错误，不再覆盖。
- 旧 `defaultFolder` 若是绝对路径或不安全路径，会提示手动改为 vault 内相对路径，不自动迁移或重定向。
- 设置页可编辑旧输出文件夹，模板、索引配置和未知字段在保存时保留。
- 缺失的 `defaultFolder` 默认 `Clippings/AI`；明确保存的旧值不会被自动替换。
- 旧日期算法已改用本地日历日期，摘录时间包含本地时区。

旧聊天导出的角色分组和模板能力不在此阶段修复。AI 模板块、相关笔记索引仍未连接，不能视为已可用。

## 代码与接口

- `src-tauri/src/obsidian_write.rs`：路径与文件句柄校验、只读检查、追加/独占新建、journal、receipt 和原生文件夹选择。
- `src-tauri/src/obsidian_write_tests.rs`：临时 vault 故障、路径和并发测试。
- `src-tauri/src/obsidian.rs`：兼容配置默认值、旧模板写入隔离。
- `src-tauri/src/config.rs`：合并设置页拥有的 Obsidian 字段，保留未知字段、旧模板和索引；路径语法无效时不保存。
- `src-tauri/src/main.rs`：`choose_obsidian_vault`、`check_obsidian_config`、`test_obsidian_capture`。文件 I/O 与选择器不占用异步执行线程。
- `frontend/settings.html`：设置、确认、防双击、回执、键盘导航与窄屏布局。

测试写入请求包含 `config`、`requestId`、`expectedAbsolutePath`，回执包含实际 `absolutePath`。仅供明确点击的设置测试；尚未暴露通用划词写入 IPC。

## 验证

所有新增功能测试使用临时应用目录/vault，未写入真实用户笔记。

```text
cargo test --manifest-path src-tauri/Cargo.toml --no-fail-fast
node tests/obsidian-settings-smoke.cjs
npm run build
cargo build --manifest-path src-tauri/Cargo.toml
node tests/test-obsidian-ui.cjs
```

- `cargo test obsidian --no-fail-fast`：17 项通过；`cargo test config::tests --no-fail-fast`：3 项通过。覆盖默认值与配置往返、未知字段保留、路径规则、CRLF/原文保留、创建策略、journal/部分写入恢复、并发、只读/编码/大小限制、hardlink/junction 越界、确认后根 junction 换向、写入中路径替换和旧保存防覆盖。
- 前端构建、Rust debug 构建、Obsidian mock、既有 freeform smoke 和真实 UI 测试均通过；`git diff --check` 通过。
- 全量回归未获得最终稳定通过：较早一轮为 82 通过/3 忽略；补齐一项配置测试后，两轮分别为 82 通过/1 失败/3 忽略，失败来自未修改的 `opencode::tests::native_forks_completion_failures_and_process_cleanup`（进程存活断言）和 `hermes::tests::stale_ws_close_4401_does_not_fail_live_connection`（SetupRequired/Ready）。OpenCode 单独复跑通过；随后 `cargo test --no-fail-fast -- --test-threads=1` 在 120 秒超时，超时前 OpenCode 仍报失败。未修改这些无关模块，也未把全量回归记为通过。
- Node mock 覆盖：未编辑 null 配置不初始化、只读检查、确认取消、草稿写入、回执路径校验、过期检查与不可丢弃的写入结果。
- 真实 Windows WebView2 + Rust IPC：检查/取消不写、追加保留全部旧字节、请求去重、配置首次保存/回读、路径拒绝、纯原文新建、900/390 像素布局及可访问按钮名称；已查看截图。
- 实际文件夹选择器的交互/取消尚未人工验证，仅验证编译和前端 mock 协议。旧 Word/UIA/剪贴板人工测试不在本次验证范围。
- 截图和验收记录：`.amp/in/artifacts/obsidian-stage1/`，为本地忽略的测试产物。
