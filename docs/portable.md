# s2ai / Hupomnema portable — Windows x64

Current source version: **0.7.0**, an unsigned local development iteration.
No commit, tag or GitHub publication is implied. Verification results apply only
to the source snapshot and actual executables named in each report.
Exit the previous version from its tray before starting another copy.
Clean distribution ZIPs contain no personal data; personal test versions follow
the separate provisioning and acceptance requirements below.

## 当前 s2ai / Hupomnema 边界

公开 s2ai 提供划词动作、普通 API 聊天、Profiles、本地历史、上下文及免费 MCP；私有 Hupomnema 复用同一底座，另含本地 Agents、Hermes、Obsidian 和截图 OCR。高级执行器、授权界面及升级策略仅由私有组装提供；被动配置/历史兼容不启用这些功能。下文高级能力与旧包记录仅适用于相应历史或高级版本。

当前构建 / 打包入口以 [README](../README.md#s2ai-and-hupomnema-builds) 为准；0.6.2 的实现范围与验收要求见 [本轮计划](plans/2026-10-26-project-reality-and-agent-roadmap.md)。s2ai 不附带 OCR runtime；只有 Hupomnema 打包需要相应固定资源。新包入口为 `s2ai.exe` / `Hupomnema.exe`，旧包原名保留。两产品继续使用原有 Select2AI 数据位置和应用 identifier，名称变化不会搬迁数据；历史包路径保留，不代表新包已验证或发布。

新便携目录及 ZIP 基名为 `s2ai-<version>-windows-x64-portable` / `Hupomnema-<version>-windows-x64-portable`，不再附加 `core` / `pro`（ZIP 加 `.zip`）。内部 edition 值仍为 `core` / `pro`，Cargo 输出仍为 `select2ai-tauri.exe` / `hupomnema-pro.exe`；这些兼容字段与旧包名称、旧交付路径不随产品命名改写。

## 开发阶段默认交付：仓库外 s2ai / Hupomnema 双版

- 在用户明确进入正式发布准备前，每次新版便携打包默认同时交付 s2ai 和 Hupomnema 两份个人功能测试版；用户明确限定单版或空白环境时按其要求执行。
- 最终便携目录和交付 ZIP 放在源码仓库外的 `../hupomnema-dev-kit/portable/`，按版本、edition 和本轮唯一标识分开；备份放在该工具包 `backups/`。不覆盖旧交付或真实数据。源码、构建缓存保留原位，仓库内 `.amp/in/` 可存日志、验收证据及中间包，不作为日常启动目录。
- 两版使用独立的 `data/Select2AI`、`data/webview`，不共享可写数据库；从明确的权威来源继承设置、配置、完整本地会话历史和附件依赖。Hupomnema 另验证有效个人许可证及预期权益；s2ai 不依赖 Hupomnema 授权，不因保留高级配置或历史而启用高级实现。
- 迁移前备份，SQLite 使用一致备份包含已提交 WAL；有分叉时保留双方记录。逐版验证配置完整性、会话内容覆盖及重开、附件可访问和实际便携数据根。缺失或未验证项须明确报告，单版通过不能代替双版完成。
- 这些个人环境是功能测试必要条件。干净包仅用于构建隔离、安全和分发结构验证，不能替代个人验收；个人数据不得进入源码、编译资源或干净 ZIP，个人版本不得对外分发。
- 双版交付优先复用来源匹配的已验收产物；不自动授权重编或全量重建。继承服务配置也不自动授权外部调用、历史上传或登录状态变更。

这是交付要求，不是自动化已完成的声明；首次启动的旧设置继承机制不保证完整历史，见下文历史说明。


## 截图识别与摘录（0.5.1）

完整解压后，请保留 `Select2AI.exe` 同级的 **`ocr-runtime`**，供默认本地识别使用。运行库、模型和许可证均固定哈希，不依赖 PATH 或用户安装的 OCR。

1. **设置 → Obsidian**：启用 vault，创建并保存摘录动作。
2. **设置 → 截图 OCR**：默认选择“本地快速”，不需要排版 AI 提供商；识别一次后按文本块、段落和列表本地还原 Markdown。简单截图不再强制预览，低置信度等质量警告仍需核对。
3. 复杂版面可选择“视觉还原”，配置支持图像输入的 OpenAI 兼容模型；专用 Qwen-OCR 选择对应适配器。明确勾选允许上传后，仅将框选裁剪 PNG 发送给该端点，一次完成识别与 Markdown 排版，不先跑本地 OCR。远程端点必须使用 HTTPS。
4. “兼容模式”保留本地 OCR＋必要时文字 AI 排版。若目标动作含 AI 模板，仍执行该动作；只做摘要时可明确开启“跳过全文精排”，不会自动改变既有模板输入语义。
5. 保存后热键和启用状态立即生效，默认 **Ctrl+Shift+O**。冻结画面绘制完成后才显示框选层，默认只见十字光标，不先显示黑底、提示条或全屏变暗；拖动后显示选区遮罩。Esc/右键取消，Tab 可唤出键盘坐标控件。按需开启保存前预览；识别与数字可能有错。
6. 关闭窗口只隐藏任务；“取消识别”可取消提交前处理。本地 OCR 15 秒超时并回收 worker，视觉请求 30 秒超时；不自动重发或切换提供商。结果不确定时先核对笔记，不盲目追加。

成功或取消后释放图片和编辑框正文；未解决任务及缓存只在内存，重启不恢复、不重发。更换模式、提供商选择或适配器会清除上传许可。首版仅单显示器内框选，不承诺复杂表格、多栏、低质或竖排中文的准确还原。

自动测试包含协议/worker 超时取消、零云本地保存、专用 OCR 视觉 HTTP 契约、无效响应不写入、显式重试和缓存保存。真实云模型速度/准确率、物理热键拖选、混合 DPI 和 Obsidian 渲染仍需单独验收，不能以 loopback 通过替代。

## 静默摘录工具栏（alpha.39）

点击摘录动作后，进行中与成功状态不展开工具栏结果区、不显示忙碌文案，也不打开动作窗口；成功后静默收起。失败仍显示原因与手动重试入口。重复点击同一进行中或已成功的摘录不会重复写入；失败重试保留原请求与目标。

## 自动继承上次设置（alpha.38）

新便携包首次启动且本地没有 `config.json` 时，会自动寻找当前包、同级/上一级目录中的其他 Select2AI 包，以及普通版 `%APPDATA%\Select2AI`，选择最完整的一份复制到当前 `data\Select2AI`。已有配置永不替换；不复制聊天历史、WebView2 缓存或 Hermes 凭据。

如果自动选择不符合预期，仍可在 **设置 → 通用 → 导入旧版设置** 中手动检查并导入；手动导入会先备份当前配置。

## 紧凑工具栏（alpha.38）

动作条不再显示横向滚动条，动作名称前的星星/图标已移除；按钮更紧凑。工具栏仍不可缩放，结果区只在限定高度内展开。

## 无确认执行（alpha.37）

划词动作点击后立即执行，不再弹出确认框。AI 动作仍使用设置中选定的提供商，并把本次端点/模型冻结到请求中。工具栏是固定条形，不能拖动缩放、最大化或最小化；结果区只在限定高度内展开。

alpha.37 的 [可行性评估](plans/2026-10-23-ocr-obsidian-feasibility.md) 保留为历史设计；alpha.40 已加入本地 Tesseract 文字识别链，实际验证以本次记录为准。

## 升级：导入旧版设置（alpha.36）

便携版只读取 **EXE 同级 `data\Select2AI`**。把新版解压到新文件夹后不会看到旧版或普通版配置；旧文件仍在原目录，没有被删除。

1. 完全退出旧版，并备份旧版文件夹。
2. 打开 **设置 → 通用 → 导入旧版设置**，选择旧版程序文件夹（含 `portable.ini`）或它的 `data\Select2AI`。
3. 点击 **检查来源**，核对 AI 提供商、动作、Profile、MCP 与 Obsidian 摘要；密钥值不会显示。
4. 点击 **导入并备份** 并确认。当前配置会先保存为 `config.backup-YYYYMMDD-HHMMSS.json`。
5. 核对密钥、vault 路径与动作后保存。

设置导入包含提供商、动作、Profile、MCP、Obsidian 和热键；**不复制聊天历史、WebView2 缓存或 Hermes 加密凭据**。不会自动合并两个配置；当前配置缺少普通版中的 AI 端点/动作/Profile/MCP 时会显示提示，必须手动检查并确认。导入结果会列出实际数量；来源没有 AI 端点时会提醒改用普通版地址。

## Obsidian 摘录（alpha.35）

### 简单使用

1. **设置 → Obsidian**：勾选启用，选择 vault，目标默认 `quotes.md`（vault 内相对 `.md` 路径）。
2. 点击 **＋ 添加摘录动作**，在「划词动作」选择 **原文直存** 或 **AI 模板整理**，按需覆盖路径、原文格式和创建策略。新增动作默认原文直存，不改写已有动作。
3. 原文直存无需模型或密钥，不调用 AI。需要 AI 时，先在 **设置 → AI 端点** 配置 OpenAI 兼容端点、模型及该提供商自己的 API key，再在动作中选择提供商或「继承默认提供商」。只支持 `/chat/completions` API，不使用 Pi/CLI，也不回退读取全局环境变量密钥。
4. AI 模式直接选择「摘要＋原文」「要点＋原文」「翻译＋原文」预设，或编辑 Markdown 模板正文，无需配置 JSON。默认摘要要求不超过 60 个汉字，但不保证模型严格遵守字数。
5. 点击底部 **保存**。返回来源应用选中文字，按住 Ctrl 至少 350 毫秒，点击 **摘录到 Obsidian**。动作立即执行，不再弹出确认框；AI 目标由设置中的提供商决定并冻结到本次请求。
6. 成功后工具栏静默收起，不显示「打开笔记」入口。文件写入不需要插件或 Obsidian 运行；需要查看时自行在 Obsidian 中打开目标笔记。

### 格式与模板

- 原 `quote` 配置值不变，每次摘录一个 `[!note]` 卡片。AI 动作可设置独立的 **Callout 内容标题**，例如 `{{A succinct title for the following content}}`，与正文共用一次模型请求，替代浏览器窗口名；来源链接/标题仍按全局开关留在页脚。可点“预设：AI 标题＋原文”，只生成标题，正文为本地原样填入的 `{{text}}`。未配置标题字段时保留原来源标题及「原文」/「AI 整理」回退，不改写旧动作。
- 动作的「Callout 卡片默认折叠」默认未勾选；勾选后输出 `[!note]-`。原文 `plain` 始终仅写所选原文，不包卡片、不附元数据、不补代码围栏。
- **AI 模式始终包 Callout**，不受原文格式覆盖影响。外层卡片和页脚由程序生成；来源标题、安全链接、时间戳按全局开关显示，应用/文档来源有值时附加，空字段省略。
- 模板只写卡片内部正文，不要写外层 `> [!note]`。例如：

```markdown
### 摘要
{{用中文概括原文，不超过60个汉字，保留关键信息，不编造}}

### 原文
{{text}}
```

`{{text}}`、`{{title}}`、`{{url}}`、`{{source}}`、`{{timestamp}}` 由本地填入，不递归解释原文或生成文本中的占位符。其他非空 `{{指令}}` 或 `{{"指令"}}` 为 AI 槽位，1–32 个槽位在一次有界请求中生成。固定 Markdown 结构留在本地。`{{text}}` 不由模型改写；卡片内规范化换行，原文或模型片段若缺少代码围栏结束符，会在后续模板段落或页脚前补齐结构性结束符；纯原文不变。

### 隐私、重试与验证边界

AI 仅发送当前 `selectedText`、槽位任务和系统提示词，不发送 vault 内容、上下文、来源元数据或固定模板结构，不调用工具、不创建聊天。模板最多 32 KiB、源文沿用 512 KiB、输出最多 512 KiB、HTTP 响应最多 2 MiB，超时 120 秒。

失败保留同一请求；原文、模板、提供商、写入目标和来源冻结。模型报错、槽位无效或输出截断时不写入；尚无有效结果时，手动重试会重新生成。生成成功后只重试缓存正文的写入，不再调用模型。缓存与任务快照只在内存，重启丢失且不恢复任务；独立持久化 journal 继续用于去重，但不自动重放不确定写入。结果不确定时先检查笔记；「放弃本次」和重启都不会撤销已经发生的写入。

便携版数据独立，新包首次启动时的设置继承规则见前文；已有配置不会替换。外部编辑器未保存缓冲区和 Sync 仍可能覆盖文件；不承诺崩溃时 exactly-once。旧保存同名笔记会报错而非覆盖，旧绝对 `defaultFolder` 仍需手动迁移。截图预览属于截图链，现有选文摘录不增加通用 Preview、新会话导出、向量/embeddings 或 vault 索引。

### 0.5.1 本地包与验证边界

交付路径：`.amp/in/release-0.5.1/Select2AI-0.5.1-windows-x64-portable.zip`。精确校验值与实际验证结果以随附 `.sha256`、包外的 `package-verification.json` 及交付总结为准。打包仅复制固定 OCR 清单中的运行库、模型和许可证，不包含配置、历史或密钥。

真实提供商的速度与识别质量、Obsidian 内 Callout 渲染、物理截图热键拖选和多显示器混合 DPI 仍需单独验收；自动测试的云端部分使用隔离 loopback 夹具，不上传用户画面。

详见 [AI 摘录](implementation/obsidian-ai-capture.md)、[设置迁移](implementation/config-migration.md) 和 [OCR 可行性](plans/2026-10-23-ocr-obsidian-feasibility.md)。

## One launch entry point (alpha.26)

Extract the ZIP fully, then double-click **Select2AI.exe**. There is no CMD
launcher. The portable package includes `portable.ini` beside the EXE; the
application reads that marker before opening configuration, SQLite or WebView2.

| Package | Data location | Intended use |
|---|---|---|
| Normal EXE / installer, without `portable.ini` | `%APPDATA%\Select2AI`; existing normal WebView2 location | Daily use; retain settings/history when replacing the EXE. |
| Portable ZIP, with `portable.ini` | `data\Select2AI` and `data\webview` beside the EXE | Independent tests, folder-level backup and separate environments. |

Both modes have the same features. **Settings → General → 启动与数据** shows
the current mode, exact directories and an **打开数据目录** button. No choice is
required at startup. The application does not rewrite APPDATA for child tools.

Mode is fixed until full exit. Do not add/remove the marker while running.
Changing the marker does not move or merge data; each mode opens its own data.
An unwritable selected directory causes a startup error, never silent fallback.
Portable mode also rejects a conflicting `WEBVIEW2_USER_DATA_FOLDER` override.

For an earlier portable installation, back up the whole old folder first.
Keep its `data` folder and place the new EXE plus `portable.ini` beside it; the
directory layout is unchanged from the old CMD launcher. For a normal upgrade,
use the standalone EXE without a marker to retain normal APPDATA. Never copy
test configuration over daily-use configuration. Hermes DPAPI credentials stay
in the current Windows user's LOCALAPPDATA and are not made cross-machine
portable by copying this folder.

This preview includes Hermes dashboard **Bots** (Settings → Bots, chat sidebar),
Profile backends (API, Pi, OpenCode and custom CLI), persistent per-session Pi
processes, message right-click actions that open the action window, live
task-stage indicators for slow backends, a hidden-by-default session history
sidebar and action-window pin after local user acceptance. It is still an alpha,
not a general stability guarantee.
Pinning toggles always-on-top, not movement locking; it survives
hide/show, action changes and regeneration, and resets off on app restart.
OpenCode is optional and requires its own trusted launcher/profile and credentials;
see [OpenCode setup](opencode-spike.md#tauri-integration).
Pi, API and MCP actions remain available. Real provider authentication is a manual
acceptance check, not established by the model-free automated tests.

## Hermes Bots (alpha.24)

Optional **Hermes dashboard/desktop** integration — WebSocket `/api/ws` on that
service, not Telegram or Magpie. Full setup, security rules and chat behavior:
[Hermes Bots guide](bots.md).

Summary:

1. Start Hermes and obtain a reusable session token.
2. Set the token in an environment variable **before** launching Select2AI (for
   example `_SESSION_TOKEN`). Settings stores only the variable name. On Windows,
   a loopback endpoint using `SELECT2AI_HERMES_TOKEN` can instead use the existing
   current-user DPAPI file at `%LOCALAPPDATA%\Select2AI\Hermes\token.dpapi`:
   EXE launch then needs no token-injecting wrapper. Credentials are not
   included in this package; see the guide for setup and data-location details.
3. **设置 → Bots**: enter `ws://127.0.0.1:<port>/api/ws` or `wss://…/api/ws`,
   the env var name, then **保存并连接**.
4. **+ 新建 Bot**, then open **长聊** or **＋ 新会话** from the chat history sidebar.

Plain `ws://` to non-loopback hosts is blocked; use SSH tunnel to localhost or
`wss://`. Archive/restore is local-only; archived bots are read-only in chat.
Approval cards offer **允许一次** / **拒绝** only. Lost or unprovable sends show
**结果未知** and refresh history without resubmitting.

### Bot send safety (alpha.25)

An unknown unfinished send blocks another send on that conversation, including
after reconnect or reopening it from history. Those actions inspect the remote
transcript; they do not retry. Fully exiting and relaunching the app drops this
in-memory pending state, but keeps local bot/conversation metadata. A send after
restart is a new user send, not recovery of the old one.

Archiving a bot only makes it read-only in Select2AI. It does **not** pause any
existing Hermes cron jobs. This build adds no cron controls or local scheduler.
See [alpha.25 notes](releases/v0.3.0-alpha.25.md) for validation and limitations.

## Profile quick choice in settings (alpha.23)

The dedicated Profile icon is removed from chat. Click **设置**, then choose a
saved Profile at the very top: this starts a new chat, returns automatically
and focuses the composer. There is no Save step and no category to open.
Choices wrap/scroll on narrow windows and are disabled while a request or
message action is active. With no saved Profiles, choose **普通聊天**.

These choices use saved configuration, not unsaved settings edits. They do not
save the settings form or change the configured default Profile; drafts stay
in the embedded form. Manage/add/delete Profiles and edit the default in the
existing **Profiles** category, then Save as before. History retains its frozen
Profile/backend: quick selection starts a new session rather than changing it.

## Session artifacts (alpha.22)

When Pi research, OpenCode or a custom CLI using its default isolated workspace
creates or changes supported files, the chat shows a labeled artifact count and
opens a preview panel after the request finishes. This also applies after Stop
or failure when files were already written. A claimed path in a reply is not
enough. Custom/shared CLI directories and text-only Pi folders are not scanned.

Windows wider than 900 CSS pixels show the panel beside chat; smaller windows
switch to the artifact view. **返回聊天** closes it; the top **产物 · N** button
reopens it. Markdown supports headings, tables, lists, emphasis, code and Mermaid,
with a raw-source toggle and safe relative PNG/JPEG/GIF/WebP images. Standalone
raster previews support actual-size/fit toggling. This is not full GFM/Obsidian.

**打开文件** uses your default app; **所在目录** opens the containing folder.
PDF and Office documents are external-open only. Audio/video, embedded PDF,
HTML/SVG, editing and continuous watching are not included. Text preview is
UTF-8 only, up to 2 MiB; discovery/read limit is 10 MiB per supported file.
History restores metadata, not copies of outputs: moved/deleted files show as
unavailable. Deleting a session removes its artifact records, never its files.
Earlier outputs are not retroactively imported. Credentials/native config trees
are outside discovery; filename exclusions are not a content-redaction service.

## Single chat status bar (alpha.21)

The legacy header busy text and separate tool/retrieval status line are removed.
Only the row above the composer shows backend/model, stage and elapsed time.
Error alerts and expandable retrieval sources are preserved. The action window
is unchanged. Artifact previews followed in alpha.22, as described above.

## Chat status and selected native OpenCode MCP (alpha.20)

Chat has a persistent status row immediately above the composer. The left side
shows the session backend and configured model (a hint, not backend-confirmed
identity); the right side shows observed stage and elapsed time, then completed,
stopped or failed. Pi/CLI models that cannot be resolved are labeled backend-owned.
Opening another history item resets the transient stage to ready. The history
panel decoration and the top toggle icon are removed. 新建会话 and 设置 sit
at the normal left edge of the header. Ctrl+B still opens and closes the
panel. A left click on blank header space to the right of 设置 does the same;
a right click there hides the chat window to the tray, as its close button does.
Clicks on the header buttons do neither. A right-click inside the open panel also
closes it.

For OpenCode Profiles or actions, enable tools mode, read MCP names from the
dedicated profile, explicitly select trusted servers and Save. The source uses
native v2 `mcp.servers`, not application MCP settings. Only selected definitions
are copied to new isolated native sessions. Exa is separately switchable off.
Remote MCP needs `oauth:false` and preconfigured authentication; local command
and optional cwd must be absolute paths. Interactive login and file interpolation
are unsupported. Missing/disabled selections fail, not fall back. Existing native
histories keep their generated configuration: start a new chat or regenerate an
action to adopt resource changes. These tools run with your user privileges, not
in a sandbox. See [full setup](opencode-spike.md#selected-native-mcp-alpha20).

## Persistent Pi sessions and CLI model field (alpha.19)

Pi keeps one restricted RPC process per Select2AI session instead of
cold-starting per request: the first turn replays the saved transcript,
follow-ups send only the new message, and agent/tool/MCP initialization is
paid once. Any failed, stopped or timed-out turn kills the process and the next
send replays history, so SQLite remains the single authority. Idle processes
are LRU-bounded; session deletion and app exit kill the owned process tree.
Research mode keeps one workspace directory per session, so generated files
survive follow-ups.

Custom CLI backends gained an optional model field: an explicit value is
delivered as the `SELECT2AI_MODEL` environment variable and substituted for
`{{model}}` inside startup arguments; left empty it inherits the model
configured on the default AI endpoint.

## Action window handoff, task stages and calmer chat (alpha.18)

Right-click message actions in the chat window now open the action window
instead of drawing an inline card; Stop, stage, execution records and follow-up
live there. The task is still an independent child session, restores with the
parent's history, and never mutates the parent conversation.

A dynamic stage line keeps slow requests visible: preparing, retrieval, waiting
for backend, tool execution, streaming and finishing, with elapsed time. Custom
CLI launches additionally report process start, input hand-off, output waiting
and bytes received. Private stderr, tool arguments and retrieval bodies are
never shown.

Session history is hidden on startup and whenever the chat window is activated
by the global shortcut or tray. Ctrl+B expands and collapses it. A left click
on blank header space to the right of 设置 does the same, and a right click
there hides the chat window to the tray. Neither gesture is triggered by the
header buttons. A right-click in the open panel also collapses it. The
**划词回答** icon, once an action exists, shows the action window on one click
and hides it on the next without sending another request. The 新建会话 button
now sits in the main chat top bar next to Profile/settings and stays disabled
while a request is running.

## Profile backends and message actions (alpha.17)

Configure the main chat backend in Settings → Profiles: API, Pi, OpenCode or
custom CLI. Backend fields are detected only where already supported; binaries,
credentials and model access are not included in this package. A conversation
freezes its Profile on first send; select another Profile to start a new chat.
Old sessions without a snapshot freeze one at their next send. API connection
and authentication are global, not frozen. Existing CLI permissions still apply.

In the same Profile, associate and order existing actions under 消息右键动作.
Right-click selected message text, or a whole message with no selection, to run
one of these actions. No Copy entry, extra toolbar or empty menu is added. Chat
runs dispatch to the action window (see alpha.18 above); actions started inside
the action window still render inline cards with Stop and collapsed logs. Either
way they are independent saved child sessions that do not enter the parent
prompt or native continuation. Reopen parent history
to restore results (transient execution logs are not replayed; incomplete tasks
are marked unfinished). Deleting a parent does not delete its independent tasks.

Settings → General has separate auto-copy options for chat/action selections,
both default off. Only deliberate changed user text selections qualify; inputs
and programmatic selections never overwrite the clipboard. Native input editing
menus remain. Action-window right-click hides only on blank background.

API Profiles use application MCP associations; Pi research uses its own tools,
MCP and skills; OpenCode uses built-ins/Exa; custom CLI manages its resources.
No new native MCP bridge or skill-folder option is included this iteration.

## Search and local defaults (alpha.16)

New OpenCode tools sessions select native Exa search without an interactive
provider form. Search queries are sent to Exa; anonymous service quota/network
availability is not guaranteed. Existing application Perplexity MCP actions are
unchanged. Text mode disables search. Regenerate old failed actions to use the
new configuration. Nonzero exit still fails and incomplete previews are not saved.
Exa-only is the current deterministic headless choice, not a permanent engine
restriction; future explicit engine selection requires configuration/credential
validation, recipient disclosure and session snapshots. No random fallback.

Selecting Pi/OpenCode fills detectable blank fields using local existing actions
or standard installation/profile paths; custom entries remain untouched. Review
and save. No installation, CLI execution, credential import or automatic save
occurs. Missing required fields remain editable with a detection notice.
Profile selection in chat now opens from an icon, with named choices and current
selection in its tooltip; new-session/history use icons with accessible labels.

## Task briefing and execution records (alpha.15)

In Settings → Selection actions, use **任务说明** to describe the expected
workflow (optional, up to 2,000 characters). This is plain display text, not a
prompt: it is not sent to a model/CLI or used to infer task completion. Existing
actions are not automatically filled. Saved conversations retain their original
description snapshot; source edits affect new action sessions.

The floating action window places collapsed **任务说明** and **执行记录** sections
below backend information, above the final answer. Expand them when needed.
The area is bounded and scrollable, leaving room to read and type without
automatically resizing the window. The CLI header shows **准备中 / 执行中 /
停止中 / 已完成 / 已停止 / 失败**. Running means the application accepted the
request, not proof that a remote model is already processing it. Stop is only
confirmed when cancellation is acknowledged; a completion that wins the race
can still finish normally. Timeout is failure, not success.

Pi/OpenCode tool name/status entries reflect actual events; a completed tool
does not imply the whole task completed. Generic CLI shows lifecycle states
only: no fabricated steps, percentage or ETA. Records retain at most the newest
50 entries, excluding raw tool IO, extension notification bodies and stderr.
Each action, follow-up or regeneration starts a fresh record; hide/show retains
the current one. Records are transient and are not restored from chat history.
Errors stay in the separate alert, and incomplete previews are still discarded.

This remains alpha. Real-service multi-step tasks, history continuation, Stop,
timeout/disconnection and upgrade/portable checks must pass before beta.1.
Automated tests do not run AI CLIs or establish provider/model compatibility.

## OpenCode tools (alpha.14)

Existing Pi/OpenCode installations and configurations remain unchanged; neither
CLI is bundled. On an OpenCode action choose **工具（启用内置工具）** to enable
built-in tools. Default/legacy actions stay text-only. Tool name/status appears
above the answer; intermediate/tool output is not saved as the final response.
Mode changes affect new action sessions only; saved histories keep their snapshot.
External integrations, plugins, question and external-directory permissions stay
denied. Tools can still execute shell commands, read/write and use network without
per-call approval: this is **not a sandbox**. Use trusted executables only.

## Custom CLI (alpha.14)

Settings → Selection actions → **+ 自定义 CLI 示例** adds a disabled action.
It is an additional option, not a replacement for Pi/OpenCode. Before enabling:

- Set an absolute, existing trusted `.exe`, `.js` or `.mjs` launcher. `.cmd`,
  `.ps1` and command strings are not supported. JS uses the optional absolute Node
  EXE path, or `node.exe` from PATH. Native EXE launchers do not need Node.
- Enter arguments as a JSON string array (for example `["--print"]` only if your
  CLI documents that option). Arguments are literal: no prompt substitutions or
  shell expansion. Keep credentials in the CLI's own private configuration, not argv.
- Optional working directory must exist and be absolute. Blank creates a retained
  per-call directory under `Select2AI\cli-work`. Timeout is 1–600 seconds.
- Set the action prompt using `{{text}}` / `{{context}}`, then enable and Save.

The program must accept a complete UTF-8 task from stdin, finish on stdin EOF,
and return pure text/Markdown on stdout. The first turn sends the rendered task;
follow-ups send `Conversation transcript (JSON, oldest first; answer the last user message):`
followed by a JSON array of role/content messages. No native CLI session is resumed.
TTY/dialog-based or JSON-event-only CLIs require a dedicated adapter; this setting
does not promise arbitrary CLI compatibility. Exit zero, stdout EOF and nonblank
output are required to save. Input is limited to 512 KiB, stdout to 2 MiB. Stderr
is drained but not displayed. Stop/timeout kills the owned Windows process tree;
failed previews are removed and there is no API/MCP fallback. History and
regeneration keep the saved launcher/args/mode even if the source action changes.

The CLI inherits the app environment and local user profiles, and can act with
your full user permissions. Separate directories are **not a sandbox**. Test an
unfamiliar executable without private documents first; never redistribute generated
app data. Automated checks use model-free Node fixtures, not real AI services.

## First run

1. Extract the **entire ZIP** to a writable folder, not the ZIP preview.
2. Close other Praxis / Select2AI instances to avoid hotkey and port conflicts.
3. Double-click **Select2AI.exe** to open chat directly; the prototype
   diagnostic window stays hidden. No app installation or admin rights.
4. Open Settings and configure your OpenAI-compatible base URL, model and API key.
5. Select text in another app, hold Ctrl for at least 350 ms, and choose an action.
   Chat and action answers display Markdown in a light reading view.

The chat header has a gear icon for Settings. Closing chat hides it to the
background tray; Ctrl selection remains available. Single left-click the tray
icon to restore chat. Right-click the tray for Open chat, Settings or Exit;
choose **退出** to stop the app and its background hooks.
**Ctrl+Shift+Space** toggles chat visibility and restores it if minimized.
It reads the existing `chatHotkey` configuration at startup; an empty string
disables the shortcut. Invalid/occupied shortcuts show an error in chat.
Settings saves do not overwrite the shortcut; manual changes require restart.
Only chat appears in the taskbar. The gear opens Settings inside the chat window;
use **返回聊天** to return without losing the conversation, draft or reading position.
Generation continues while Settings is open; unsaved form edits survive switching.
Settings changes take effect when saved. There is no separate settings window.
AI endpoints, selection actions, MCP and Profiles have separate categories with collapsible
entries and a fixed Save/feedback footer. Switching categories retains drafts and
scroll positions; narrow windows use horizontal tabs.
Action answers remain floating windows without taskbar entries. After using an action, the chat
header shows a text speech-bubble icon (**划词回答**) to reopen its current answer
without generating again.
Closing or right-clicking the action window hides it; reopen it from the chat
header. Editable fields and selected text keep their native context menus.
Drag the action header/name to move it. **Ctrl+Alt+Space** toggles its visibility
without restarting the answer; the conversation, draft and position are retained.
Before the first action, the shortcut does nothing. Override `actionHotkey` in
config.json and restart; an empty string disables it.
Ctrl-hold rejects unchanged clipboard contents and blank text, including whitespace.
Selecting text identical to the old clipboard is valid. Editors that copy an
entire line on Ctrl+C without a selection remain a clipboard-fallback limitation.
Inputs start blank, with no placeholder. Enter sends; Shift+Enter inserts a newline.
Buttons use icons: paper plane (Send), overlapping sheets (Copy), circular arrow
(Regenerate), gear (Settings), text speech bubble (Action answer) and bookmark
(Save to Obsidian). Hover for Chinese labels; the same names are exposed to assistive technology.

## Chat MCP tools (alpha.8)

In Settings → MCP, configure and enable an HTTP MCP server. In Profiles, add a
profile, check its associated servers and Save. Optional profile fields set the
system prompt, `{{text}}` user template and model override. Choose the profile in
chat; its associated servers and tool progress appear below the header.

**Linked tools run automatically without per-call approval.** Use trusted servers
only: tools can change external data, and tool results go to your AI provider.
Unlinked servers are never exposed to the model. Unavailable associations and
duplicate tool names produce errors. Each answer allows at most eight model
rounds. History retains profile and conversation text, not full tool IO; opening
history does not replay tools. With no profiles configured, chat is tool-free.
HTTP and stdio transports are supported; legacy SSE is not. stdio configuration
accepts a trusted executable, argument array and environment object. The app
starts the subprocess when needed and owns its Windows process tree.

## Selection action MCP tools (alpha.9)

In Settings → Selection actions, expand an AI action and check its MCP servers.
Choose **按需调用** to let the model decide, or **先检索再回答** to execute one
specified linked tool before generating an answer. Select the retrieval server,
click **读取工具**, choose a read-only tool and enter JSON arguments, then Save.
Custom URL-search actions do not use MCP. Actions do not inherit chat Profiles.
The default Copy action has been removed; answer-copy remains.

For Unified Search, choose `search` with these arguments:

```json
{"term":"{{text}}","mcp":"all","include_perplexity":false,"max_hits":5,"stop_on_first":false}
```

String-value tokens expand safely to the original selection. The local HTTP
service must be running separately; HTTP supports local bilingual corpus search
without Perplexity. HTTP service startup is not managed by the app; stdio
servers, when configured, are started and owned by the app.
Do not choose `append_results` as retrieval: it writes files.

The answer window shows progress and expandable source/result text. Retrieval
failure prevents an AI request. Zero hits is displayed separately, without fake
corpus evidence. Tool results sent to the model are limited to 24,000 characters.
Follow-up, history continuation and regeneration retain the action configuration
and original selection, and rerun prerequisite retrieval; regeneration opens a
new session. Merely opening history does not call tools. Editing the action
affects new invocations only; server connection settings remain current.
Full tool results are not stored in history. Linked servers expose all their
tools for automatic model calls, including potentially writable tools: selecting
a read-only prerequisite does not restrict the other tools. Link trusted servers
only; retrieved text is sent to your AI provider.

## Pi RPC demonstration (alpha.11)

This optional backend runs a trusted, separately installed Pi; it does not open
a terminal. The normal API backend still needs no Node or Pi installation.
The demonstration targets the Pi RPC protocol documented at
<https://pi.dev/docs/latest/rpc> (Pi 1.2.0 package layout was inspected).
Actual Pi authentication/model calls have **not** been exercised by automation.

1. Install a compatible Pi yourself. For JavaScript distributions, use the Node
   version required by that Pi release (the inspected package requires 22.19+).
   Locate its actual `dist/bundle/cli.js` entry; do not select `pi.cmd` or a shell
   script. An example npm location is
   `%APPDATA%\npm\node_modules\@earendil-works\pi-coding-agent\dist\bundle\cli.js`.
   Resolve `%APPDATA%` to a full path in the form; environment tokens are not expanded.
2. Choose a **dedicated absolute Pi configuration directory**. In portable
   mode, leaving it blank uses `data\Select2AI\pi-agent` beside the EXE.
   Normal mode defaults to `%APPDATA%\Select2AI\pi-agent`.
3. Authenticate manually using Pi's own interactive UI: in your terminal, set
   `PI_CODING_AGENT_DIR` to that same directory before launching Pi and logging in.
   Do not copy your usual Pi profile wholesale, or paste provider keys into action
   prompts. Select2AI does not install Pi, log in or transfer application API keys.
4. In Settings → Selection actions, expand an AI action, choose **Pi RPC**, enter
   the launcher's absolute `.js`/`.mjs` or native `.exe` path, and set the dedicated
   directory. For JavaScript entries, specify your Node EXE or leave it as
   `node.exe` on PATH. Provider/model are optional Pi overrides, not application
   endpoint names. Set timeout to 1–600 seconds (default 120) and Save.
5. Select text, hold Ctrl and choose this action. Markdown renders in the existing
   light action window. The square icon stops Pi; closing/hiding the window does
   not cancel it. Follow-up, regeneration and reopening action history retain the
   Pi configuration captured at the first invocation. Editing the action applies
   to new invocations only; changing a saved Pi launch path requires a new action
   invocation, not reopening its old history.

For a translation demo, use an action named `Pi 英译` with a prompt such as:

```text
Translate the selected Chinese into publication-ready American English.
Preserve all facts, numbers and qualifications. Return the translation only.
Selection: {{text}}
```

Pi actions bypass application AI providers and application MCP associations.
Do not use this backend for corpus-backed `cs` retrieval yet. Tools, extensions,
skills, prompt templates, themes, MCP and automatic project context discovery are
disabled in the default **text mode**; a fixed text-analysis system prompt and app-owned `pi-work` directory
are used. **This is not an OS sandbox**: the launcher executes with your user
permissions. Choose trusted files only. Provider environment variables inherited
by the application may still be visible to Pi; the dedicated directory does not
isolate the process environment or network. Text is sent to the provider Pi uses.

Each turn starts a fresh RPC child with no Pi session file. Application SQLite
history is replayed as labeled JSON text, not native Pi conversation state; it
does not retain thinking/tool state. Only a settled final assistant message is
saved. Failed/stopped previews are removed; the submitted user turn stays in
history. Input is limited to 512 KiB, each RPC line to 1 MiB, and answer text to
2 MiB. Timeout/Stop terminates the owned process tree. Errors may show up to
16 KiB of Pi stderr; it may contain private data, so review before sharing.
Pi's dedicated directory can contain credentials: **never redistribute `data`**.

Manual acceptance: after authenticating, run one translation, follow up, reopen
its history, regenerate, then stop a longer request. Confirm the actual Pi/model
works before relying on it. Automated tests use a Node protocol fixture with no
Pi imports, network access or model calls; they do not establish real-provider
compatibility or translation quality.

## Research and Perplexity (alpha.12)

For **综合调研** and **主题综述**, choose Pi RPC → **研究** and point the action at
your existing trusted Pi configuration directory (for example `%USERPROFILE%\.pi\agent`).
No credentials, packages or MCP entries are copied or installed by Select2AI.
User tools/extensions/MCP/skills are enabled; project discovery stays disabled.
Each request has a separate retained working directory under `pi-work`.
Research can execute commands, read/write user files and contact external services
without per-tool approval. This is **not a sandbox**. Unsupported confirm/input/
select/editor extension dialogs are cancelled, never automatically authorized.
Extensions requiring these dialogs may not work. Stale paths in Pi MCP config
must be repaired separately. Tools and final text are tested with fixtures only.
Prompts should require synchronous completion; detached subagent/background work
is not guaranteed to finish before the owned process tree is closed.

For **Search**, use **MCP 直接回答**, not Pi or browser URL search:

1. Settings → MCP: add a trusted Perplexity server, choose `stdio`, and enter its
   executable, `args` array and `env` object as JSON. Reuse your own working local
   MCP configuration. Runtime, server installation and login must already exist;
   none are bundled. Do not share cookie/token-bearing configuration.
2. Settings → Selection actions → Search: choose that server and tool `search`.
   The prompt is editable. Suggested prompt:
   `请对所选内容进行简明扼要的综述，说明关键含义与背景，并附可核查的来源。\n\n所选内容：{{text}}\n\n上下文：{{context}}`
3. Tool arguments for the locally inspected Perplexity subscription MCP:

   ```json
   {"query":"{{prompt}}","mode":"auto","answer_only":false,"language":"zh-CN"}
   ```

`{{prompt}}` expands to the rendered prompt, safely inside JSON string values.
Search returns the MCP answer and source links directly in the light reading view;
there is no second AI-provider request and no silent fallback. The selected text,
context and follow-up conversation are sent to Perplexity. Follow-up/history retain
the action backend snapshot but use current server connection settings; each query
is independent and replays conversation text, not a native Perplexity thread.
Stop cancels the request and closes its owned subprocess. Failed/stopped answers
are not stored. The whole query times out after 120 seconds. Input is bounded to
512 KiB and stdio records/answers to 2 MiB. Server-initiated interaction is rejected.
Application-level errors and empty answers fail visibly. Real login/search quality
still require manual acceptance; automated tests never query Perplexity.

## Data isolation

The marker-equipped EXE stores configuration/history in `data\Select2AI`
and the WebView2 profile in `data\webview` beside the executable. The archive
contains no user configuration, credentials or history. The generated data
directory can contain secrets and private conversations; do not redistribute it.
Without the marker, the EXE uses normal Windows APPDATA shared with Electron.
Back up wanted data before deleting the extracted folder.

## Optional browser context

In Chrome's extensions page, enable Developer mode, choose **Load unpacked**,
select the included `extension` folder, then reload the source page. The
companion has broad webpage access: enable it only if needed and remove it
after testing. Closing Select2AI does not remove the browser extension.
The bridge listens on `127.0.0.1:9527`; the diagnostic window reports conflicts.
Do not run the Electron bridge on the same port. Word context requires Microsoft
Word; other native apps must expose UIA TextPattern. Missing context falls back
to selected text.

## Requirements and limitations

- Windows x64 with Microsoft Edge WebView2 Runtime (normally present on Windows
  10/11). WebView2 is not bundled; machines without it need that prerequisite.
- 截图 OCR 需要完整的 EXE 同级 `ocr-runtime`；英文和简体中文模型随完整便携包提供，不依赖 Windows OCR 语言包。清单固定第三方版本与来源；许可证和再分发条件见 `ocr-runtime/THIRD-PARTY-NOTICES.txt` 及 `licenses`。
- No Rust or Tauri CLI is needed. HTTP API/MCP use does not need Node.js;
  stdio servers need their configured runtimes. Pi needs a compatible Pi/Node installation.
- This is an unsigned prerelease, not a production installer.
- This is the **main-branch Electron-parity track**, not the older master-branch
  native mouse-gesture/tray experiment. This build has its own tray; single-instance
  enforcement and mouse-only activation are not included.
- Selection-action Profile reuse, legacy SSE transport and full
  Obsidian parity remain open.
- Alpha.12 verification uses isolated app data, local API/MCP fixtures and
  model-free Pi RPC/stdio MCP subprocesses. It covers settings, streaming, action/history
  routing, stop/timeout/error cleanup and existing tray/window/API/MCP behavior.
  Word/Chrome context integration was tested in alpha.10, not revalidated in this
  iteration. Real Pi/Perplexity calls and physical Ctrl-hold still need manual testing.

See `BUILD.txt` for the source revision, version, executable SHA256 and pinned OCR manifest SHA256.

If the Ctrl-hold menu does not appear, close other Select2AI/Praxis instances and
test selected text in a normal, non-elevated source window. Inspect
`data\Select2AI\debug.log` for hold, selection and toolbar messages. Do not start
multiple copies while troubleshooting; they share global input and the bridge port.
