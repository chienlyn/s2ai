# Select2AI portable preview — Windows x64

Version **0.3.0-alpha.12** (local research/MCP iteration; not yet published). Exit the previous version from its tray before
starting this one. Keep existing configuration/history backed up; no data is
bundled with the download.

1. Extract the **entire ZIP** to a writable folder, not the ZIP preview.
2. Close other Praxis / Select2AI instances to avoid hotkey and port conflicts.
3. Double-click **Start-Select2AI.cmd** to open chat directly; the prototype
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
2. Choose a **dedicated absolute Pi configuration directory**. With the portable
   launcher, leaving it blank uses `data\Select2AI\pi-agent` beside the EXE.
   Direct EXE launch defaults to `%APPDATA%\Select2AI\pi-agent`.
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

Always use the launcher. It stores configuration/history in `data\Select2AI`
and the WebView2 profile in `data\webview` beside the executable. The archive
contains no user configuration, credentials or history. The generated data
directory can contain secrets and private conversations; do not redistribute it.
Launching the EXE directly uses the normal Windows APPDATA shared with Electron.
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
