# select2ai-tauri

Tauri prototype — validate that the Windows global-selection pipeline can be rebuilt in Rust, as the migration path for select2ai (Electron) toward a lightweight desktop + future Android target.

## What this validates on real hardware (tc)

1. **Ctrl long-press state machine** — `WH_KEYBOARD_LL` + `WH_MOUSE_LL`, ported from Electron `selection-service.ts`:
   - first Ctrl keydown arms a 350ms hold timer (auto-repeat keydowns are absorbed, not re-armed)
   - any other key / wheel / mouse-down during the hold voids it (Ctrl+C/V, Ctrl+wheel zoom, Ctrl+drag)
   - `LLKHF_INJECTED` (0x10) filters our own simulated Ctrl+C so it can't be mistaken for the user's hold
2. **Selection grab** — simulated `Ctrl+C` via `SendInput` + `arboard` clipboard read, with 3×100ms retry. UIA/Chrome-extension context extraction comes later.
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
- Shared Electron histories containing structured/non-text message content are
  not yet supported. They now fail explicitly rather than silently becoming an
  empty conversation that a subsequent send could overwrite.

## Not yet at Electron parity

- `selected` (every mouse-up) trigger — without UIA text extraction it false-fires on every click.
- Profiles, context extraction, AI tool execution through MCP and full Obsidian
  template/index integration remain incomplete. `{{context}}` is currently empty;
  only the selected text is available. Search does not yet directly open a
  selected URL/file path as Electron does; only HTTP(S) search templates are supported.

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
the original clipboard) and configuration-save success/failure. Selection text
is supplied through the action IPC; native selection/context capture and browser
search launching are not covered by this test. It does not call real AI
providers or modify live settings/history. Captures go under `.amp/in/artifacts/`;
ensure `/.amp/in/` is in the repository-local Git exclude file before running.

## Alternative: GitHub Actions

`.github/workflows/build.yml` builds `select2ai-tauri.exe` on `windows-latest` (full SDK preinstalled) on every push — bypasses the tc SDK issue entirely. Artifact: `select2ai-tauri-exe`.
