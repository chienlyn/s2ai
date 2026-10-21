# Alpha.22 — session artifacts

The user approved proceeding with a conditional right-hand artifact panel:
rendered Markdown/raw toggle, PNG/JPEG/WebP/GIF previews and zoom, file/location
actions, persistent history, and a switchable narrow-window view. Audio/video,
embedded PDF, editing, arbitrary HTML/SVG and terminal embedding are deferred.

## Boundaries and alternatives

Use bounded before/after workspace snapshots, not paths asserted in model text.
A filesystem watcher adds ongoing process/permission complexity; a tool-event
parser would miss generic CLI output and mistake claimed paths for real files.
Snapshots capture new/changed files when each request settles (including Stop or
failure), not continuously while a file is being written.

Only application-owned workspaces qualify: Pi research sessions, OpenCode's
`work` subdirectory, and the generic CLI's default isolated directory. Text-only
Pi and custom/shared CLI working directories do not auto-discover artifacts.
The latter cannot reliably prove which concurrent session created a file.
Do not scan native config/home/auth trees. Existing unrelated files are baseline,
not retroactively imported. Earlier sessions gain artifacts only on later turns.

## Data and safety

- Each request records its actual workspace before sending a prompt. After the
  backend returns, independently of answer success, compare bounded manifests
  and store only real new/changed supported files against the existing session.
- SQLite stores workspace root, relative path and metadata; frontend commands
  take session + artifact ID, never an arbitrary absolute path. Session deletion
  removes metadata, not user output files. Updating artifacts never resurrects a
  deleted session.
- Reject traversal, ADS, symlink/junction escapes, secrets/internal directories,
  and unsupported executable/script types. Read through bounded checked file
  handles; Markdown relative images stay inside the recorded workspace.
- Return image bytes as explicit raster MIME data URLs. Escape Markdown HTML;
  no file URLs, arbitrary HTML, SVG, JS links or active document execution.
- Explicit Open/Show in folder actions revalidate paths and use the OS shell for
  supported document/image types only. Missing files show a clear unavailable
  state. Preview is read-only; outputs are not copied into portable packages.

## Interface

Keep existing palette and one composer-adjacent status bar. The artifact panel
occupies the right side only when verified records exist, can be closed and
reopened with a labeled count button, and never changes profile/model selection.
At narrow widths it replaces the conversation content, with a clear return to
chat, rather than squeezing chat into an unusable column. Opening a saved
session restores its artifact list; deleted/moved files remain visible as missing.

Markdown renders using the existing supported subset (headings, lists, tables,
emphasis, code and Mermaid), extended with safe relative raster images. Raw
view preserves the original source. This is not full GFM or Obsidian syntax.

## Implementation plan

1. Add bounded workspace scan/read primitives and security tests in artifact.rs.
2. Track snapshots on request reservations without altering backend protocols;
   register real workspaces in Pi/OpenCode/CLI, persist settle-time deltas in a
   dedicated session artifact table, and expose session-scoped commands.
3. Add the conditional panel, history/reset hooks and stale-selection protection;
   extend Markdown with opt-in safe image resolution for artifact previews only.
4. Exercise actual backend file creation using model-free protocol fixtures;
   verify no-artifact default, Markdown/raw, relative images, image zoom,
   missing/history/isolation, failure/Stop, and narrow/close/reopen states.
5. Update current docs/version to alpha.22, run frontend/Rust/full WebView2
   regressions, inspect screenshots and build a separate unsigned portable ZIP.

No real AI CLI execution, user-process restarts, credential migration, publishing,
push or merge are part of this iteration. Existing worktree changes stay intact.

## Local implementation and verification — completed 2026-10-21

Implemented the approved scope in alpha.22. The current version fields agree
across package.json, Cargo.toml/Cargo.lock, Tauri config and EXE resources.
The implementation and existing earlier-iteration work remain uncommitted;
the design plan alone was committed locally before implementation.

Commands and local evidence (ignored `.amp/in/artifacts/`):

- `npm run build`: passed; generated bundle embedded in the release executable.
- `cargo test --manifest-path src-tauri/Cargo.toml`: 21 passed, 0 failed, 3 opt-in
  desktop tests ignored (`alpha22-rust-final.log`). Scanner tests include a real
  Windows junction when symlink privilege is unavailable. Session tests cover
  root/path deduplication, cross-session denial, metadata deletion, no late
  artifact resurrection and retaining output files.
- `cargo build --release --manifest-path src-tauri/Cargo.toml`: passed
  (`alpha22-build-package.log`), product version 0.3.0-alpha.22.
- `TAURI_TEST_HOTKEY=Control+Shift+F11 node scripts/test-ui.cjs`: final full
  WebView2 run exited 0 (`alpha22-ui-package.log`). Used disposable APPDATA
  and model-free Pi/OpenCode/stdio fixtures, never AI CLIs or live credentials.
  PowerShell native-access helpers emitted existing CLIXML warnings; assertions
  and exit status passed, including native tray/menu/hotkey checks.
- Actual files were discovered from all three owned backends, while a shared
  CLI cwd was not scanned. Checked Markdown/raw, relative PNG and escape denial,
  inert HTML, same-byte-length follow-up updates, history/missing/isolation,
  file retention after failure/Stop, session deletion, panel close/reopen,
  narrow layout and 960px image fit versus actual-size scrolling. Zoom's
  accessible pressed state resets correctly when a preview is reloaded.
- Eight real captures under `0.3.0-alpha.22-ui/artifacts-*.png` were inspected:
  default, wide Markdown/raw, image fit/actual size, narrow preview/chat and
  missing file. No overlap or page-wide horizontal overflow; only actual-size
  images deliberately scroll inside the preview. Captures contain fixture data.
- `scripts/package-portable.ps1 -OutputDirectory .amp/in/artifacts/alpha22`:
  ZIP and checksum created, EXE copied byte-for-byte, README/version checked,
  seven ZIP entries checked for accidental credential/config/history inclusion.
  ZIP SHA256: `4206d6a80fb1ea0cd4e993a11973869697b54cf57490988d25bacbd38a460d12`.

Default-app file/folder opening and generation by real authenticated providers
still need manual user acceptance. This is an unsigned local preview, not a
GitHub publication or a stability guarantee; the running alpha.21 instance was
not restarted. Next priority is this acceptance and stability work, not adding
audio/video or another unapproved feature iteration.
