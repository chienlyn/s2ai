# Maturity, commercial space and next-phase plan

Original discussion (2026-10-20) covered the v0.3.0-alpha.12 release, the
question of bundling a pi-coding-agent SDK, and opening actions to arbitrary
user-configured AI CLIs. The historical analysis below remains context; this
current-status section supersedes its proposed implementation order.

## Current delivery and next priorities — local alpha.28, published alpha.26

Status updated 2026-10-21. This section supersedes the historical analysis below.

- **Current source:** `0.3.0-alpha.28`, local and not tagged or published. The
  history toggle icon is removed. 新建会话 and 设置 stay at the header's left
  edge. Ctrl+B remains. A left click on blank header space to the right of
  设置 toggles the panel, and a right click there hides the chat window to the
  tray. A right-click in the open panel also hides it. The **划词回答** icon
  toggles the action window once one exists; it does not send a new request. See
  [alpha.28 notes](../releases/v0.3.0-alpha.28.md). No desktop suite is claimed
  for this slice.
- **Alpha.27, included:** the approved startup-recovery fix reuses bounded
  Hermes retry while the service/tunnel starts. The workstation tunnel task
  also has periodic recovery. Rust reports 66 passed, 0 failed, 3 ignored;
  real EXE delayed-service recovery and startup auth rejection checks pass.
  This is not full desktop sign-off. See
  [alpha.27 local evidence](../releases/v0.3.0-alpha.27.md).
- **Delivered:** [v0.3.0-alpha.26](https://github.com/chienlyn/select2ai-tauri/releases/tag/v0.3.0-alpha.26)
  is published in the private GitHub repository, with standalone Windows EXE,
  portable ZIP and SHA256 files. Its source snapshot was synchronized to the
  Windows and t14 directories. Earlier release tags are preserved; alpha.24/.25 are included
  iterations, not separately published releases.
- **Implemented:** API/Pi/OpenCode/custom-CLI Profiles, persistent Pi sessions,
  message actions, task status, selected native OpenCode MCP, local session
  artifacts and settings Profile quick choice; alpha.24/.25 add persistent
  Hermes role Bots and send/reconnect safety, and alpha.26 adds marker-selected
  normal/portable storage with one EXE entry point. Credentials and installed
  model runtimes remain external, not distributable app features.
- **Verification:** committed-source Windows release and t14 frontend builds
  pass; serial Rust tests report 64 passed, 0 failed, 3 ignored. Uploaded asset
  hashes match local files. The latest storage run timed out at normal-mode
  tray exit, and the earlier full WebView2 suite is not green. Historical
  focused passes do not establish current full acceptance. See
  [alpha.26 verification and limitations](../releases/v0.3.0-alpha.26.md).
- **Still open on alpha.27:** reproduce and resolve the tray-exit timeout and
  full-suite failures, then validate the final packaged EXE in both storage
  modes and existing real-provider workflows. Startup recovery is done;
  [Next-alpha gates](2026-10-21-next-alpha-gates.md) owns the remaining order
  and exit criteria. No new feature scope or beta is approved.
- **Deferred:** cron UI, Bot memory inspection and remote artifact bridging
  remain behind protocol/acceptance gates. Artifact editing, richer media,
  shared-directory attribution, runtime bundling and new provider adapters are
  not this stabilization slice. TUI embedding remains out of scope. Signing,
  clean-machine/upgrade acceptance and non-author user validation remain open.

## 1. Where the product stands

Shipped through alpha.12: Ctrl-hold selection → toolbar → action streaming →
chat sessions → SQLite history, tray/persistent chat, global hotkeys, profiles,
HTTP and stdio MCP, MCP direct-answer actions, and Pi RPC actions with separate
text/research modes. Real Word/WPF UIA and packaged WebView2 regressions pass.

Assessment: late-alpha, structurally sound, disciplined iteration history.
Not GA. Known open items from the alpha.12 release notes still apply: mouse-up
activation, single-instance, unsigned binaries, partial Obsidian parity,
Electron history compatibility, and clipboard-acquisition edge cases.

## 2. Commercial-space reading

What is differentiated and defensible:

- Selection as an agent trigger, not another select-to-explain tool. Free
  competitors (OS Copilot, translator built-ins, PopClip-style shallow actions)
  do not invoke the user's local agents, MCP servers, or knowledge base.
- The closed loop: select → act (AI endpoint / MCP tool / Pi agent) → persist
  (Obsidian). The durable value concentrates in this loop, not in the popup.

Honest counterweights:

- The strongest differentiators are also the most power-user-facing. Convincing
  normal users "better than free" and power users "better than self-assembled"
  are two different sales pitches.
- Unsigned distribution, no installer, no auto-update, external auth
  prerequisites — real distance remains to a chargeable product.
- All commercial-space evidence so far is self-use. A single non-author target
  user running it for two weeks answers more than two more features.

Direction held: the chargeable layer is likely the knowledge-base loop
(Obsidian ecosystem, retrieval, cross-vault wiring), with the tool itself free
or cheap to seed users — not a small-tool buyout.

## 3. Bundling the pi-coding-agent SDK — feasible, recommend on-demand

Current integration is already subprocess-shaped: `pi.rs` spawns
`node.exe <launcher> --mode rpc ...` with Job-object tree isolation, timeouts,
and cancellation. Embedding changes only where `launcher`/`node_path` resolve.

- Bundle footprint: standalone `node.exe` ~35 MB (MIT) plus pi's npm tree
  (estimate 50–150 MB installed; measure before committing). Portable ZIP grows
  from ~10 MB to roughly 60–100 MB.
- Version freezing: shipping a snapshot pins Pi's provider support and fixes to
  your release cadence. Keep the existing external-launcher field as the escape
  hatch for advanced users.
- Credentials stay external regardless: `PI_CODING_AGENT_DIR` auth, skills and
  extensions are never bundled; first-run provider onboarding is still needed.

Recommendation: prefer on-demand download (install node+pi into APPDATA on
first research-action enable) over inflating the base package — keeps the
lightweight claim, version flexibility and out-of-box experience. Before either,
run a half-hour spike on tc: install pi-coding-agent in a clean directory,
measure real `node_modules` size and cold-start, confirm `--mode rpc` works
with relocated/moved directories and no tty.

## 4. User-configured AI CLIs — yes, as backends; no, not as embedded terminals

Two different ideas must not be conflated:

**CLI as an action backend — do it.** `pi.rs` is already a restricted
one-generation RPC subprocess; generalizing it is a natural next step:

```
CliConfig { exe, args_template /* {{prompt}} {{cwd}} */,
            protocol: jsonl-prompt | stream-json | plain-text,
            timeout, work_dir }
```

Target CLIs already expose non-interactive protocols: Claude Code
(`claude -p --output-format stream-json`, plus `--continue`/`--resume` for
follow-ups), Codex (`codex exec --json`), opencode (`opencode run`). CLIs
without structured output still work via plain-text capture — protocol tiers
let "any CLI" attach, with experience graded per tier.

**A GUI window wrapping a real CLI TUI — do not do it.** Embedding a true
terminal (conpty + ANSI + keyboard passthrough + per-CLI interactive widgets)
is a permanent maintenance sink; only full terminal-emulator projects
sustain it. The chat window IS the CLI's UI: stream-json events map onto the
existing conversation view, follow-ups ride each CLI's session resume. Record
this as a standing design rule.

Consequences to design in:

- Security: an "any executable" backend runs with user privileges. Require
  absolute exe paths, pass `{{prompt}}` via stdin or argv arrays (never shell
  string interpolation), and label such actions plainly in UI.
- Auth/config ownership stays with each CLI's own directories (~/.claude,
  .config/opencode, ...). Onboarding should detect installed CLIs and offer
  one-click action creation rather than bundling secrets.
- Support surface: ship 2–3 first-class adapters (claude / codex / pi) and
  expose generic jsonl/plain-text for the rest — same posture as MCP
  (built-in Perplexity, user-configured servers).

Suggested order:

1. Generalize `pi.rs` into a `cli` backend module (shared spawn/Job/emit
   skeleton, `protocol` field switching parsers).
2. Add the Claude stream-json adapter — maximally different from Pi RPC, so it
   validates the abstraction early.
3. A "CLI session" chat entry is a session bound to a CLI backend, not a new
   window type.
4. TUI embedding is permanently out of scope.

## 5. Positioning sentence

Selection-driven orchestration over agents, CLIs, MCP and a personal knowledge
loop — selection is the entry point, not the product.
