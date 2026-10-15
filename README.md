# select2ai-tauri

Tauri prototype — validate that the Windows global-selection pipeline can be rebuilt in Rust, as the migration path for select2ai (Electron) toward a lightweight desktop + future Android target.

## What this validates on real hardware (tc)

1. **Ctrl long-press state machine** — `WH_KEYBOARD_LL` + `WH_MOUSE_LL`, ported from Electron `selection-service.ts`:
   - first Ctrl keydown arms a 350ms hold timer (auto-repeat keydowns are absorbed, not re-armed)
   - any other key / wheel / mouse-down during the hold voids it (Ctrl+C/V, Ctrl+wheel zoom, Ctrl+drag)
   - `LLKHF_INJECTED` (0x10) filters our own simulated Ctrl+C so it can't be mistaken for the user's hold
2. **Selection grab** — simulated `Ctrl+C` via `SendInput` + `arboard` clipboard read, with 3×100ms retry. Chrome-extension, Word and UIA context is captured before the toolbar takes focus.
3. **Toolbar window** — frameless, always-on-top, positioned at cursor via `selection` event → `show_toolbar`.

## Current parity work

- Settings saves update providers/default provider/MCP/actions only, preserving Electron
  settings and unknown fields in the shared configuration file.
- Chat and action answers use a shared local Markdown/Mermaid renderer. Stored
  answers remain raw Markdown. Mermaid is rendered after streaming completes;
  invalid diagrams retain their source text.
- Chat, action and the current settings forms use Electron's light palette;
  the floating toolbar remains dark. Settings categories and profiles still
  need further parity work.
- Chat supports multiline input (Shift+Enter), generation locking, request-scoped
  stream events, source/day history groups, deletion, Ctrl+B sidebar toggle and
  recoverable errors. Completion is emitted only after the answer is saved.
- Actions support editable names/prompts, enable/disable, ordering and custom
  add/delete. The toolbar reloads saved actions and sizes to fit (scrolling when
  needed). Copy and HTTP(S) search links are available without an AI provider.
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
- Profiles, AI tool execution through MCP and full Obsidian template/index
  integration remain incomplete. Context extraction depends on extension/site
  access or the source app exposing Word COM/UIA TextPattern; unavailable context
  falls back to the selected text. Search does not yet directly open a
  selected URL/file path as Electron does; only HTTP(S) search templates are supported.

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
cd C:\Users\chienlyn\dev\select2ai-tauri
npm ci                          # local Markdown/Mermaid build dependencies
cargo tauri dev                  # or: cargo tauri build --no-bundle
```

Requires Node.js, Rust and the Windows SDK. Tauri CLI builds run the frontend
build automatically. For direct Cargo builds, run `npm run build` first.

```powershell
npm run build
cargo test --manifest-path src-tauri\Cargo.toml
cargo build --release --manifest-path src-tauri\Cargo.toml
node scripts\test-ui.cjs
```

The Windows UI regression runs a separate Tauri/WebView2 instance with disposable
app data and a local SSE provider. It covers rendering, action CRUD/hot reload,
follow-up/regeneration/history, raw-text persistence, clipboard copy (restoring
the original clipboard), bridge diagnostics and configuration-save success/failure.
It does not call real AI providers or modify live settings/history. Captures go
under `.amp/in/artifacts/`; ensure `/.amp/in/` is in the repository-local Git
exclude file before running.

For desktop context verification (close other test runs first):

```powershell
cargo test --manifest-path src-tauri\Cargo.toml -- --include-ignored --test-threads=1
$env:TAURI_CONTEXT_APPS='1'
node scripts\test-ui.cjs
Remove-Item Env:TAURI_CONTEXT_APPS
```

The Rust desktop tests open a disposable Word document and WPF text window to
verify actual COM/UIA extraction, mismatched selections and source-process
rejection. The optional UI test uses an installed Chrome (override path with
`TAURI_TEST_BROWSER`) with a disposable profile, loads the actual MV3 companion
over Chrome's debugging pipe, and verifies page → extension → HTTP → action →
local AI request, then Word → contextual request and regeneration. It restores
the prior Word document/selection and closes only its own fixture. Desktop tests
temporarily change focus. Action invocation uses IPC: the physical Ctrl-hold
hook, clipboard selection acquisition and browser-search launching are not
automatically exercised, since the hook deliberately rejects injected Ctrl.

## Alternative: GitHub Actions

`.github/workflows/build.yml` builds `select2ai-tauri.exe` on `windows-latest` (full SDK preinstalled) on every push — bypasses the tc SDK issue entirely. Artifact: `select2ai-tauri-exe`.
