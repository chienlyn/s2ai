# Select2AI — native Windows AI desktop assistant

Windows x64 desktop assistant built with Rust, Tauri v2 and system WebView2.
Select text for contextual AI actions, chat through API/Pi/OpenCode/custom CLI
Profiles, preview session artifacts, and connect persistent Hermes role Bots.
This unsigned alpha retains the Praxis reading view and local conversation history.

## Project structure

```text
select2ai-tauri-next/
├── frontend/              # Frontend sources: pages and shared JS/CSS, kept flat
├── src-tauri/             # Rust backend and Tauri configuration
│   ├── src/               # Rust modules and embedded context.ps1 helper
│   ├── capabilities/      # Tauri permission declarations
│   ├── icons/             # Application icons
│   └── gen/               # Tauri-generated schemas; do not edit manually
├── extension/             # Browser companion extension
├── scripts/               # Build, packaging, launcher and manual spike tools
├── tests/                 # Desktop integration tests and native test helpers
│   └── fixtures/          # Model-free backend and protocol fixtures
├── docs/                  # Usage guides and technical reference
│   ├── plans/             # Design proposals and their validation notes
│   ├── implementation/    # Implemented behavior and verification records
│   └── releases/          # Version-by-version release notes
├── dist/                  # Generated frontend output; ignored by Git
└── .github/               # CI workflows
```

Edit frontend files in `frontend/`, never in `dist/`. `npm run build` recreates
`dist/` from those sources and bundles Markdown/Mermaid; Tauri embeds that output.
The generated `dist/`, `node_modules/` and `src-tauri/target/` directories are
disposable. Test captures and scratch data belong under `.amp/in/` (locally
excluded from Git), not in the source folders. User settings, credentials and
conversation history stay outside the repository.

Keep new files in the directory that owns their responsibility; avoid extra
nesting unless a distinct subsystem needs it. Rust unit tests remain alongside
their modules. `scripts/manual-opencode-spike.ps1` is human-only acceptance
tooling, not an automated test. Historical records retain commands and source
paths used at the time; use the build/test commands below for the current layout.

## Download and run without installation

**[v0.3.0-alpha.26 prerelease and downloads](https://github.com/chienlyn/select2ai-tauri/releases/tag/v0.3.0-alpha.26)**

This repository is private; GitHub access is required to download its releases.

1. For normal use, download the standalone `Select2AI.exe`. For isolated data,
   download `Select2AI-0.3.0-alpha.26-windows-x64-portable.zip` and extract it fully
   to a writable folder.
2. Exit the previous version from its tray, then double-click **Select2AI.exe**.
   No CMD launcher is needed.
3. Configure your AI provider in Settings. Select text and hold Ctrl for at least
   350 ms to open the action toolbar.

The portable ZIP includes `portable.ini`, selecting EXE-adjacent `data` folders.
Without that marker, the same EXE uses normal Windows user storage. Neither package
contains credentials or user history. Windows x64 and WebView2 Runtime are required;
Rust and Node.js are not required for the base app (optional backends have their own
prerequisites). This is an unsigned prerelease, not a beta or production installer.
SHA256 checksums accompany the downloads. The full Windows UI suite is not green;
see the release notes for the storage-test timeout and remaining acceptance gaps.
See [portable testing instructions](docs/portable.md) for browser context setup and the
[Hermes Bots guide](docs/bots.md) for dashboard `/api/ws` role bots (alpha.24).

### 0.3.0-alpha.33 — action window status bar, hidden source panels

Current source version: **0.3.0-alpha.33**, local and not tagged or published.
The latest GitHub prerelease remains **alpha.26**. The action window gains a
bottom status bar showing the execution backend (Pi/OpenCode/CLI/MCP/API);
its 原文/上下文 panels are hidden by default — left click on the status bar
toggles them, right click toggles 执行记录. See
[local iteration notes](docs/releases/v0.3.0-alpha.33.md).

### 0.3.0-alpha.32 — titlebar thirds, status-bar gestures

Alpha.32 is included in the current tree and was not published.
The latest GitHub prerelease remains **alpha.26**. The titlebar gesture space
is now split 1:2 — left third drag-only, right two-thirds holds the history
click and the Settings right-click **toggle** (Ctrl+, is a toggle too). The
bottom status bar gains gestures: left click = new session, right click =
Settings toggle. See [local iteration notes](docs/releases/v0.3.0-alpha.32.md).

### 0.3.0-alpha.31 — split-function titlebar, settings toggle

Alpha.31 is included in the current tree and was not published.
The latest GitHub prerelease remains **alpha.26**. The titlebar now splits by
half: left = drag region only, right = left-click history (Ctrl+B) and
right-click Settings **toggle** (Ctrl+,). The bar moved above both views so
the toggle works while Settings is open. Right-click on the title text still
hides chat to the tray. See
[local iteration notes](docs/releases/v0.3.0-alpha.31.md).

### 0.3.0-alpha.30 — conventional titlebar layout

Alpha.30 is included in the current tree and was not published. The titlebar
was made conventional: **Select2AI** anchored left (still the drag region),
the ✕ button removed — right click on the title text hides chat to the tray;
the blank zones kept left-click = history (Ctrl+B), right-click = Settings
(Ctrl+,). The history panel opened below the titlebar instead of sharing its
row. See [local iteration notes](docs/releases/v0.3.0-alpha.30.md).

### 0.3.0-alpha.29 — frameless chat, gesture titlebar, freeform actions

Alpha.29 is included in the current tree and was not published. The chat
window went frameless with a slim titlebar: center text drags the window,
left-click on either blank side toggles the history panel (Ctrl+B),
right-click opens Settings (Ctrl+,), and a slim ✕ hides chat to the tray.
Ctrl+N starts a new session. Header controls moved to the bottom status row
or the shortcuts. Action items also gained a 自由指令 (freeform) mode:
empty-prompt actions can open the action window awaiting a typed instruction,
with the selection quoted as context. See
[local iteration notes](docs/releases/v0.3.0-alpha.29.md).

### 0.3.0-alpha.28 — history panel without a toggle icon

Alpha.28 is included in the current tree and was not published. The history
toggle icon is gone, and **新建会话** and **设置** sit at the normal left edge
of the header.
Ctrl+B still shows and hides the panel. A left click on the blank header to
the right of **设置** does the same; a right click there hides the chat window
to the tray, the same result as its close button. Clicks on the header buttons
do neither. While the panel is open, right-click any of its space to hide it
too. See [local iteration notes](docs/releases/v0.3.0-alpha.28.md).
The **划词回答** icon toggles the action window: the first click shows the
current answer, and the next click hides that window. It stays hidden until
the first action exists, and neither click sends a new request.

### 0.3.0-alpha.27 — local startup recovery

Alpha.27 is included in the current tree and was not published. Saved Hermes
connections now retry startup transport failures with bounded backoff while a
local service/tunnel starts; authentication rejection still stops retry and no
prompts are resent. See
[local iteration notes and acceptance limits](docs/releases/v0.3.0-alpha.27.md).
The workstation's SSH tunnel task is separate machine setup, not bundled.

### 0.3.0-alpha.26 — one EXE launch entry point

Current published version: **0.3.0-alpha.26**, an unsigned GitHub prerelease.
See [iteration notes](docs/releases/v0.3.0-alpha.26.md) and
[portable instructions](docs/portable.md).

- Double-click **Select2AI.exe** in either package. A bundled `portable.ini`
  selects the EXE-adjacent `data` directories; without it, normal Windows user
  storage is preserved. No CMD launcher or startup choice is required.
- Settings → General shows mode, exact storage directories and Open data
  directory. No automatic move/merge, no silent fallback to another data root.
- Normal use is recommended for daily work; portable is for separate test/data
  environments. Features are identical. Hermes DPAPI remains user/machine-bound.
- No cron controls are added; alpha.25 Bot stability fixes are retained.

### 0.3.0-alpha.25 — Bot connection and send stability

This earlier local iteration is retained in alpha.26. See its
[verification and limitations](docs/releases/v0.3.0-alpha.25.md).

- Unknown Bot sends remain blocked across reconnect and history reopen; no
  automatic resend is attempted. Restart retains bot navigation metadata, not
  in-memory unfinished sends.
- Authentication rejection stops automatic retry; reconnect is an explicit
  recovery action. Bot archive remains local and does not pause remote cron.
- Packaging and verification status are recorded in the iteration notes;
  neither live-service acceptance nor beta readiness is implied.

### 0.3.0-alpha.24 — persistent Hermes role Bots

Alpha.24 was a local, unpublished iteration; its changes remain in alpha.25.
See [iteration notes](docs/releases/v0.3.0-alpha.24.md)
and the [Hermes Bots guide](docs/bots.md).

- **Settings → Bots** connects to a Hermes **dashboard/desktop** service at
  `/api/ws` (not Telegram or Magpie). Config stores endpoint URL and a **token
  environment variable name** only; the token must be set in the process
  environment before launch (`token_env`).
- Credential-bearing dials require **loopback** `ws://` or **`wss://`**; remote
  plaintext WebSocket is rejected.
- Create persistent role bots, optional provider keys (transit-only), local
  **archive/restore**, canonical **长聊** plus ordinary bot chats, in-chat
  tool approval and clarify prompts, and fail-closed handling for unsupported
  server requests.
- **Unknown** send results refresh remote history and are never auto-resubmitted.
  Real Hermes write acceptance and production TLS end-to-end remain manual checks.

### 0.3.0-alpha.23 — Profile selection in settings

Alpha.23 was the previous GitHub prerelease; its changes remain in alpha.26.
See [iteration notes](docs/releases/v0.3.0-alpha.23.md).

- Removed the dedicated chat Profile icon. Settings now shows saved Profile
  choices immediately at the top: Settings → choose starts a fresh conversation
  and returns to chat, without Save or navigating a settings category.
- Profile management stays in the Profiles category. Quick choices neither
  save settings drafts nor change the configured default; historical sessions
  retain their original snapshots. Choices are disabled during active work.

### 0.3.0-alpha.22 — session artifacts

Alpha.22 was a local, unpublished iteration; its changes remain in alpha.24.
See [iteration notes](docs/releases/v0.3.0-alpha.22.md).

- A conditional artifact panel displays actual new/changed files produced in
  owned Pi research, OpenCode and default CLI workspaces. Wide windows split
  chat/preview; narrow windows switch views. Close/reopen and history restore
  preserve access without adding a second status bar.
- Render Markdown (supported subset) or inspect raw source; preview PNG, JPEG,
  GIF and WebP, including safe relative Markdown images. Open documents or
  their location with the default application. Missing files remain labeled.
- No scanning of custom/shared CLI directories or text-only Pi folders. Files
  are discovered when requests settle, including failure/Stop, not continuously.
  Audio/video, embedded PDF, HTML/SVG and editing remain deferred.

### 0.3.0-alpha.21 — one chat status bar

Alpha.21 was a local, unpublished iteration; its changes remain in alpha.22.
See [iteration notes](docs/releases/v0.3.0-alpha.21.md).

- Removed the legacy header busy indicator and separate tool/retrieval status
  line. Backend/model, live stage and elapsed time now appear only in the row
  above the composer. Error alerts and expandable retrieval sources remain.
- Artifact previews were deferred in alpha.21 and introduced in alpha.22 above.

### 0.3.0-alpha.20 — chat status and selected native OpenCode MCP

Alpha.20 was a local, unpublished iteration; its changes remain in alpha.21.
See [iteration notes](docs/releases/v0.3.0-alpha.20.md)
and [design/verification record](docs/plans/2026-10-20-chat-status-native-mcp-design.md).

- The chat keeps a slim status row above the composer: backend/configured model
  on the left, actual request stage and elapsed time on the right. It remains
  visible when ready, complete, stopped or failed. The decorative history sidebar
  header is removed; the sidebar toggle and Ctrl+B remain.
- OpenCode tools mode can explicitly select native MCP servers from the dedicated
  profile's `mcp.servers`; only selected servers are copied/allowed. Exa remains
  the compatible built-in search default but can be switched off for MCP search.
  No application-MCP bridge or global profile import is involved. See
  [native MCP setup and limitations](docs/opencode-spike.md#selected-native-mcp-alpha20).

### 0.3.0-alpha.19 — persistent Pi sessions and a CLI model field

Alpha.19 was a local, unpublished iteration; its changes remain in alpha.20.
See [iteration notes](docs/releases/v0.3.0-alpha.19.md)
and [implementation/verification record](docs/implementation/alpha19-implementation.md).

- Pi no longer cold-starts a subprocess per request. Each Select2AI session
  keeps one restricted RPC process: the first turn replays the saved transcript,
  and follow-ups send only the new user message, so agent/tool/MCP
  initialization is paid once per session instead of once per message. Idle
  processes are bounded (LRU cap) and killed on error, Stop, timeout, session
  deletion or eviction — a respawn always replays the SQLite transcript, so app
  history remains the single authority. Research sessions keep one workspace
  directory, so generated artifacts survive follow-ups and process restarts.
- Custom CLI backends gained an optional **model** field. An explicit value is
  passed to the process as `SELECT2AI_MODEL` and substituted for `{{model}}`
  inside startup arguments; left empty, it inherits the model configured on the
  default AI endpoint.

### 0.3.0-alpha.18 — action window handoff, live task stages and a calmer chat

Alpha.18 was a local, unpublished iteration; its changes remain in alpha.19.
The public download above remains alpha.12. See [iteration notes](docs/releases/v0.3.0-alpha.18.md)
and [implementation/verification record](docs/implementation/alpha18-implementation.md).

- Right-click message actions now open the action window instead of rendering an
  inline card inside the chat. The task runs there with its own Stop, live stage,
  execution records and follow-up input, saved as an independent child session.
- A dynamic task stage bar shows what a request is doing while output is still
  pending: preparing, retrieval, waiting for backend, tool execution, streaming
  and finishing, with elapsed time. Custom CLI launches report start, prompt
  hand-off, waiting and bytes-received heartbeats without exposing stderr.
- Session history is hidden by default, on startup and whenever the chat window
  is activated by the global shortcut or tray; the toggle still expands it.
- The 新建会话 button moved from the history sidebar into the main chat header,
  next to Profile/settings; it remains disabled while a request is running.

### 0.3.0-alpha.17 — Profile backends and minimal message actions

Alpha.17 was a local, unpublished iteration; its changes remain in alpha.18.
See [iteration notes](docs/releases/v0.3.0-alpha.17.md)
and [implementation/verification record](docs/implementation/alpha17-implementation.md).

- Settings → Profiles configures API, Pi, OpenCode or custom CLI, resources and
  ordered message actions. Existing native configurations remain available; no
  bundled CLI installation or credential import is implied. First send freezes
  the Profile; switching Profile starts a new chat. API endpoint/auth remain global.
- Right-click message text (selection first, whole message otherwise) to run only
  enabled associated actions. No Copy/settings entries or empty popup. Results
  appear inline as independent saved tasks with Stop; parent history/native
  continuation is not changed. Reopening parent history restores task results.
- Settings → General offers separate chat/action selection auto-copy switches,
  both off by default. They apply to deliberate user selection, not inputs or
  programmatic selections. Action right-click-to-hide is limited to blank space.
- Native resources stay backend-owned: Pi research uses its directory's tools,
  MCP and skills; OpenCode tools use built-ins/Exa; custom CLI manages its own.
  Application MCP is not injected into native backends. New skill-folder/MCP
  bridges are deferred. Trusted CLIs retain current-user privileges, not a sandbox.

### 0.3.0-alpha.16 — headless search, local defaults and chat icons

Alpha.16 was a local, unpublished iteration; its changes remain in alpha.17.

- New OpenCode tools sessions explicitly select **Exa** for native websearch,
  avoiding the noninteractive provider-selection form that can latch exit 1.
  Queries are sent to Exa; this does not use the application's Perplexity MCP.
  Text mode disables websearch. Old failed sessions need **Regenerate**.
- Pi/OpenCode backend selection fills detectable blank configuration fields
  from existing valid actions or local standard installs/profiles. No CLI is
  executed or installed; no credentials are imported and custom fields remain.
- OpenCode no longer has an experimental label in Settings. Chat Profile uses
  an icon menu with named choices; new-session/history labels also use icons.

Exa-only is a deliberate current default, not a permanent engine limitation.
See [search decision and future expansion](docs/opencode-spike.md#headless-search-alpha16)
and [alpha.16 notes](docs/releases/v0.3.0-alpha.16.md). Nonzero exits still fail;
real-provider acceptance is not established by model-free tests.

### 0.3.0-alpha.15 — action task briefing and execution visibility

Alpha.15 introduced task visibility; it was a local, unpublished iteration.
Action windows now separate expected workflow, observed execution and final output:

- Settings → Selection actions → **任务说明** adds an optional display-only
  description; it is not sent to the model/CLI. Blank legacy actions stay blank.
- Pi/OpenCode/custom CLI actions show preparing/running/stopping/completed/stopped/
  failed states in the header. Successful tools do not imply a completed task.
- Expand **执行记录** below backend information for the most recent 50 concise
  events. Pi/OpenCode use actual tool events; generic CLI has lifecycle states
  only. No inferred percentages, raw tool IO, extension notification bodies or stderr.
- Records reset for a new action/follow-up/regeneration and survive hiding the
  window. They are transient, not replayed from chat history; task descriptions
  are saved as immutable action-context snapshots. Sections start collapsed and
  scroll within a bounded area rather than resizing the window.

See [alpha.15 notes](docs/releases/v0.3.0-alpha.15.md). Real Pi/OpenCode long-task,
Stop/timeout/disconnection and upgrade acceptance remains the gate for beta.1;
automated fixture success alone is not a beta stability claim.

### 0.3.0-alpha.14 — OpenCode tools and configurable CLI

This consolidates alpha.13's OpenCode integration, completion repair and window
pin after the user confirmed OpenCode works in the local Magpie/SWE-2 setup.
It is not a beta/stability claim or acceptance of every provider and failure mode.
See the [alpha.14 notes](docs/releases/v0.3.0-alpha.14.md) and
[alpha.13 implementation notes](docs/releases/v0.3.0-alpha.13.md).

The development build adds **OpenCode** to Settings →
Selection actions. This does not replace Pi, change existing actions or update
the alpha.12 download above. Configure a trusted OpenCode 2.0.32 launcher, an
independent v2 profile and `provider/model` (for example `magpie/devin/swe-2`).
Tools are disabled by default. The per-action **tools mode** enables built-in
tools, with tool name/status shown separately from the final answer. It can read/
write files, execute commands and use the network without per-tool approval;
separate directories are **not a sandbox**. External integrations/plugins stay
disabled, and existing saved histories retain their original mode. There is no API/MCP fallback.
Markdown output, Stop, regeneration and native fork-based follow-ups work through
the existing action/chat windows. Saved native branches advance only together
with completed answers. Credentials are not imported from Pi or global OpenCode.
See [configuration and manual acceptance](docs/opencode-spike.md#tauri-integration-experimental).
Model-free tests do not establish real provider/authentication compatibility.

An additional **custom CLI (stdin / stdout)** backend preserves the existing
Pi/OpenCode configurations. Settings → Selection actions → **+ 自定义 CLI 示例**
adds a disabled example; set a trusted absolute EXE/JS launcher, literal JSON
argument array, optional Node/working directory and timeout before enabling it.
It supports noninteractive UTF-8 task input and text/Markdown output, not arbitrary
interactive/JSON protocols. Follow-ups replay labeled conversation history, not
native CLI sessions. It inherits your environment and CLI permissions: use only
trusted programs. No CLI binaries, credentials or user profiles are bundled.
See [configuration contract](docs/portable.md#custom-cli-alpha14).

The action header also adds a **pin** icon beside Close. It toggles always-on-top
without locking movement; a filled, tinted icon indicates pinned state. Pinning
survives hiding/showing, action changes and regeneration, but resets off when the
app restarts. It does not change chat or toolbar behavior.

### 0.3.0-alpha.12 — research actions and Perplexity MCP

Alpha.12 adds opt-in Pi research mode and direct Perplexity MCP Search.
It is an unsigned Windows prerelease. See the
[alpha.12 notes](docs/releases/v0.3.0-alpha.12.md) and
[Pi setup instructions](docs/portable.md#pi-rpc-demonstration-alpha11).
Pi/Node are optional prerequisites only for Pi actions; neither is bundled.

In Settings → Selection actions, expand an AI action, choose **Pi RPC**, configure
its trusted launcher and dedicated Pi directory, and Save. Answers use the same
light Markdown view, follow-up and history; a square Stop icon appears during Pi
generation. Pi bypasses application AI providers and application MCP associations.
Text mode disables tools/extensions; opt-in **research mode** loads the chosen
Pi directory's user tools, extensions, MCP and skills. It can read/write files,
execute commands and use the network without per-tool approval. Separate working
directories are **not an OS sandbox**. Unsupported extension dialogs are cancelled.
Verification uses model-free protocol fixtures, not real Pi/Perplexity queries;
real provider authentication and response quality require manual acceptance.

The default toolbar no longer includes Copy (answer-copy remains). Search now
uses a configurable **MCP direct answer** backend with an editable concise-overview
prompt; no browser search or second AI provider is involved. Configure a trusted
Perplexity stdio server in Settings → MCP, then select its `search` tool on the
Search action. See [setup and security notes](docs/portable.md#research-and-perplexity-alpha12).

See the [alpha.10 release notes](docs/releases/v0.3.0-alpha.10.md) for the previous
Electron-parity iteration. Additional visual customization is still deferred.

Normal startup now opens chat directly; the prototype diagnostic page stays
hidden but continues initializing the selection hook and forwarding menu events.
Injected keyboard events (including Ctrl+C key-up) no longer reset physical
Ctrl-hold state. Keep only one Select2AI/Praxis process running during testing.
The chat header includes Settings; release builds use the Windows GUI subsystem
so the executable does not create a persistent terminal window. Debug builds
retain their console for development.
Only chat appears in the taskbar. Settings opens inside chat with a Return to chat
button, preserving conversation, draft, reading position and unsaved form edits.
Generation continues while settings is open. There is no separate settings window.
Action answers remain floating windows; the chat header's action-answer button
appears after the first action and reopens its answer without another AI request.
Chat and action inputs have no placeholder text. Send, Copy, Regenerate,
Settings, Action answer and Save to Obsidian use monochrome icons with Chinese
hover hints and accessible names. Enter sends; Shift+Enter inserts a newline.
Settings now has parallel AI endpoints / selection actions / MCP / Profiles categories,
collapsible entries and a fixed Save/feedback footer. Category switches preserve
drafts and reading positions; narrow windows use horizontal tabs.
Right-clicking the action window hides it, except in editable fields or while
text is selected, where native context menus remain available.
Closing chat now hides it to the background tray. Single left-click restores
chat; the tray menu offers Open chat, Settings and Exit. Use Exit to stop the app.
The global chat shortcut reads `chatHotkey` at startup (default
`CommandOrControl+Shift+Space`, Windows Ctrl+Shift+Space; empty disables it).
It toggles the same window between visible and hidden, restoring it if minimized,
without sending a message. Tray Open chat remains show-only.
Action windows can be moved using their header/name, without affecting buttons
or body text selection. Ctrl+Alt+Space toggles the current action answer; before
the first action it does nothing. This reads `actionHotkey` at startup (default
`CommandOrControl+Alt+Space`, empty disables). Hiding retains the answer, draft,
position and ongoing generation. Invalid or occupied shortcuts show an error in
chat. Settings saves preserve disk-side shortcuts; manual changes require restart.
Ctrl-hold acquisition now rejects unchanged clipboard contents and blank text.
Copying a selection identical to the old clipboard is still accepted. Editors
that implement Ctrl+C as “copy current line” without a selection remain a known
limitation of clipboard-based acquisition.

### Chat Profiles and MCP (introduced in alpha.8)

1. In Settings → MCP, add and enable an HTTP MCP server.
2. In Profiles, add a profile and explicitly check its associated MCP servers.
   Optionally set its system prompt, `{{text}}` user template, model override
   and default-profile radio, then Save.
3. Return to chat and choose that profile. The header lists its servers; tool
   calls show progress and their results feed the model's next response.

Tools run automatically without a per-call confirmation. Only link trusted
servers: tools may change external data, and their results are sent to the AI
provider. Only explicitly associated servers are exposed. Missing/disabled
associations and duplicate tool names fail visibly rather than being ignored.
Requests are bounded to eight model rounds. History retains the profile and
conversation text, not full tool inputs/results; reopening history does not
re-execute tools. With no profiles configured, chat remains ordinary text chat.
HTTP and owned stdio subprocess MCP transports are supported; legacy SSE is not.
Actions have their own associations, separate from Profiles.

### Selection actions and prerequisite retrieval (introduced in alpha.9)

Expand an AI action in Settings → Selection actions to check its MCP servers.
**On demand** (default) lets the model decide whether to call tools. **Retrieve
before answering** runs one explicitly selected linked tool before the first AI
request. Choose a retrieval server, Read tools, select a read-only search tool,
and enter a JSON argument object. `{{text}}` in string values expands to the
original selection without breaking JSON quoting. Custom URL-search actions remain supported.

For the local Unified Search HTTP server (`http://127.0.0.1:8765/mcp`), select
`search`, not the file-writing `append_results`. Example arguments:

```json
{"term":"{{text}}","mcp":"all","include_perplexity":false,"max_hits":5,"stop_on_first":false}
```

The server must already be running; its HTTP transport can search local corpora
without stdio or Perplexity. This preview does not manage its startup/lifecycle.
Action answers show MCP progress and expandable source/result text. Retrieval
failure stops generation; zero hits is reported separately and still permits an
answer without corpus evidence. Model reference data is bounded to 24,000
characters. Full results are not stored in conversation history.

Follow-up, history continuation and regeneration retain the original selection
and action association; prerequisite mode searches that selection again on every
send. Regeneration opens a new session. Editing an action affects new invocations,
not existing sessions; server URL/credentials remain current per-request settings.
Tools run automatically and results go to your AI provider. Server association
exposes all its tools for model-decided calls, so link trusted servers only;
choosing a read-only prerequisite does not restrict other advertised tools.

### Two development tracks

This release and README describe **`main`**, the Electron-parity track. The
repository's default **`master`** branch preserves the separate
`v0.2.0-alpha.1` native mouse-gesture/UIA/tray experiment. Their histories have
not been merged. This preview implements its own tray; mouse-only activation
and single-instance behavior from that experiment are not included. Conversely,
that older track does not contain this preview's chat/action reading experience.

## What this validates on real hardware (tc)

1. **Ctrl long-press state machine** — `WH_KEYBOARD_LL` + `WH_MOUSE_LL`, ported from Electron `selection-service.ts`:
   - first Ctrl keydown arms a 350ms hold timer (auto-repeat keydowns are absorbed, not re-armed)
   - any other key / wheel / mouse-down during the hold voids it (Ctrl+C/V, Ctrl+wheel zoom, Ctrl+drag)
   - `LLKHF_INJECTED` (0x10) filters our own simulated Ctrl+C so it can't be mistaken for the user's hold
2. **Selection grab** — simulated `Ctrl+C` via `SendInput` + `arboard` clipboard read, with 3×100ms retry. Chrome-extension, Word and UIA context is captured before the toolbar takes focus.
3. **Toolbar window** — frameless, always-on-top, positioned at cursor via `selection` event → `show_toolbar`.

## Current parity work

- Settings saves update providers/default provider/MCP/actions/profiles, preserving other Electron
  settings and unknown fields in the shared configuration file.
- Chat and action answers use a shared local Markdown/Mermaid renderer. Stored
  answers remain raw Markdown. Mermaid is rendered after streaming completes;
  invalid diagrams retain their source text.
- Chat, action and the current settings forms use Electron's light palette;
  the floating toolbar remains dark. Settings uses grouped, collapsible categories;
  chat profiles support explicit MCP associations.
- Chat supports multiline input (Shift+Enter), generation locking, request-scoped
  stream events, source/day history groups, deletion, Ctrl+B sidebar toggle and
  recoverable errors. Completion is emitted only after the answer is saved.
- Actions support editable names/prompts, enable/disable, ordering and custom
  add/delete. The toolbar reloads saved actions and sizes to fit (scrolling when
  needed). HTTP(S) links and direct MCP answers need no application AI provider.
- Action answers are saved as selection sessions, support multiline follow-up,
  copy the latest raw answer and expose the full original selection. Regeneration
  starts a new session from the original prompt and retains the old conversation.
- Actions fill `{{context}}` from a matching browser snapshot, Word paragraph or
  UIA TextPattern selection. Legacy templates without that token receive an
  appended context section. Literal tokens inside source text are not expanded.
  A collapsible context panel shows the captured text and source; regeneration
  retains the original rendered prompt rather than recapturing another window.
- Shared Electron histories containing structured/non-text message content are
  not yet supported. They now fail explicitly rather than silently becoming an
  empty conversation that a subsequent send could overwrite.

## Not yet at Electron parity

- `selected` (every mouse-up) trigger is not wired; it needs reliable selection
  detection rather than triggering on ordinary clicks.
- Selection-action Profile reuse, legacy SSE transport and full
  Obsidian template/index integration remain incomplete. Context extraction depends on extension/site
  access or the source app exposing Word COM/UIA TextPattern; unavailable context
  falls back to the selected text. Opening a selected URL/file path directly as
  Electron does remains unimplemented; Search now returns Perplexity MCP answers.

## Browser and native context

Load this repository's `extension` folder using **Load unpacked** in Chrome's
extension developer mode (or the equivalent in a Chromium browser), then reload
the source page. It uses the same push protocol as the Praxis companion.
The Tauri bridge listens only on `127.0.0.1:9527`; its address or bind error is
shown in the main diagnostic window. Do not run both versions' bridges on that
port: a conflict is reported, not silently reused. `SELECT2AI_CONTEXT_PORT` can
override it for isolated testing; a nondefault port also requires updating the
companion endpoint.

Browser snapshots must match the selected text and foreground page title and be
less than 30 seconds old at capture. Ordinary website Origins are rejected;
extension/local clients are allowed. Requests are limited to 64 KiB and context
to 20,000 characters. This is a local bridge, not authentication against other
local processes. Word uses its matching selected paragraph, including after a
caret collapse; other native sources use UIA at the cursor point, restricted to
the source process, never an unrelated focused control. Native extraction runs
in an isolated PowerShell process with a five-second timeout.

## Build on tc

```powershell
cd C:\Users\chienlyn\dev\select2ai-tauri-next
npm ci                          # local Markdown/Mermaid build dependencies
cargo tauri dev                  # or: cargo tauri build --no-bundle
```

Requires Node.js, Rust and the Windows SDK. Tauri CLI builds run the frontend
build automatically. For direct Cargo builds, run `npm run build` first.

```powershell
npm run build
cargo test --manifest-path src-tauri\Cargo.toml
cargo build --release --manifest-path src-tauri\Cargo.toml
node tests\test-storage.cjs       # Windows storage/launch acceptance; Node 24
node tests\test-ui.cjs
```

The storage acceptance starts the same EXE with and without a portable marker,
uses only disposable seeded data, verifies directory isolation and the real
folder-open action, and captures Settings at wide/narrow widths. It never
calls a model or reads the user's real configuration.

The Windows UI regression runs a separate Tauri/WebView2 instance with disposable
app data and a local SSE provider. It covers rendering, action CRUD/hot reload,
follow-up/regeneration/history, raw-text persistence, clipboard copy (restoring
the original clipboard), bridge diagnostics and configuration-save success/failure.
It also uses a local HTTP MCP fixture to verify profile association, fragmented
tool calls, result-dependent answers, unauthorized tools, failures and round limits.
It does not call real AI providers or modify live settings/history. Captures go
under `.amp/in/artifacts/`; ensure `/.amp/in/` is in the repository-local Git
exclude file before running.

For desktop context verification (close other test runs first):

```powershell
cargo test --manifest-path src-tauri\Cargo.toml -- --include-ignored --test-threads=1
$env:TAURI_CONTEXT_APPS='1'
node tests\test-ui.cjs
Remove-Item Env:TAURI_CONTEXT_APPS
```

The Rust desktop tests open a disposable Word document and WPF text window to
verify actual COM/UIA extraction, mismatched selections and source-process
rejection. The optional UI test uses an installed Chrome (override path with
`TAURI_TEST_BROWSER`) with a disposable profile, loads the actual MV3 companion
over Chrome's debugging pipe, and verifies page → extension → HTTP → action →
local AI request, then Word → contextual request and regeneration. It restores
the prior Word document/selection and closes only its own fixture. Desktop tests
temporarily change focus. The WPF clipboard regression also checks stale text,
an identical-text copy, whitespace and a different selection, restoring the
original clipboard formats afterward. Action invocation in the UI test uses IPC;
physical Ctrl-hold and browser-search launching still require manual testing,
since the hook deliberately rejects injected Ctrl.

## Build a portable ZIP

After building the release executable from the desired committed revision:

```powershell
.\scripts\package-portable.ps1 -OutputDirectory .amp\in\artifacts
```

Use a fresh output directory if that version already exists. The script checks
the executable's product version and packages only the EXE, portable marker, companion
extension, instructions and build provenance, then generates a ZIP checksum.
It never copies your app-data directory.

`.github/workflows/build.yml` currently runs on pushes to the legacy `main` branch
and manual dispatch, not on the default `master` branch. This release uses the
local Windows build; no CI run is implied by a `master` push or version tag. CI
builds the frontend, runs noninteractive Rust tests, builds the release executable
and uploads the portable ZIP plus checksum as `Select2AI-windows-x64-portable`.
Interactive Word/UIA and Chrome/WebView2 verification must run on a Windows
desktop as described above; CI does not substitute for those tests. GitHub
Releases are published separately after desktop verification.
