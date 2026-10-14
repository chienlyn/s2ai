# select2ai-tauri

Tauri prototype — validate that the Windows global-selection pipeline can be rebuilt in Rust, as the migration path for select2ai (Electron) toward a lightweight desktop + future Android target.

## What this validates on real hardware (tc)

1. **Ctrl long-press state machine** — `WH_KEYBOARD_LL` + `WH_MOUSE_LL`, ported from Electron `selection-service.ts`:
   - first Ctrl keydown arms a 350ms hold timer (auto-repeat keydowns are absorbed, not re-armed)
   - any other key / wheel / mouse-down during the hold voids it (Ctrl+C/V, Ctrl+wheel zoom, Ctrl+drag)
   - `LLKHF_INJECTED` (0x10) filters our own simulated Ctrl+C so it can't be mistaken for the user's hold
2. **Selection grab** — simulated `Ctrl+C` via `SendInput` + `arboard` clipboard read, with 3×100ms retry. UIA/Chrome-extension context extraction comes later.
3. **Toolbar window** — frameless, always-on-top, positioned at cursor via `selection` event → `show_toolbar`.

## Deliberately not wired

- `selected` (every mouse-up) trigger — without UIA text extraction it false-fires on every click.
- Action execution, chat, settings, MCP, Obsidian — per migration order: selection hook → AI streaming → chat/session → settings → MCP → Obsidian.

## Build on tc

```powershell
cd C:\Users\chienlyn\dev\select2ai-tauri
cargo tauri dev                  # or: cargo tauri build --no-bundle
```

Requires Rust (installed on tc) + Windows SDK — `cargo build` fails with `kernel32.lib not found` until `Microsoft.VisualStudio.2022.BuildTools` + `Windows11SDK` are installed via winget.

## Alternative: GitHub Actions

`.github/workflows/build.yml` builds `select2ai-tauri.exe` on `windows-latest` (full SDK preinstalled) on every push — bypasses the tc SDK issue entirely. Artifact: `select2ai-tauri-exe`.
