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
