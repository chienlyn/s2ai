# Select2AI portable preview — Windows x64

Source version **0.3.0-alpha.28** (unsigned local preview, not tagged or
published). The latest GitHub prerelease is alpha.26; repository access is
required.
Exit the previous version from its tray before starting this one. Keep existing
configuration/history backed up; no data is bundled with the download. See the
[local iteration notes](releases/v0.3.0-alpha.27.md) for verification and limits.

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

See `BUILD.txt` for the source revision, version and executable SHA256.

If the Ctrl-hold menu does not appear, close other Select2AI/Praxis instances and
test selected text in a normal, non-elevated source window. Inspect
`data\Select2AI\debug.log` for hold, selection and toolbar messages. Do not start
multiple copies while troubleshooting; they share global input and the bridge port.
