# Maturity, commercial space and next-phase plan

Original discussion (2026-10-20) covered the v0.3.0-alpha.12 release, the
question of bundling a pi-coding-agent SDK, and opening actions to arbitrary
user-configured AI CLIs. The historical analysis below remains context; this
current-status section supersedes its proposed implementation order.

## Current delivery and next priorities — alpha.23 local preview

- Public release remains alpha.12. Local unsigned portable iterations now reach
  alpha.23; they are not published releases or a general stability guarantee.
- Implemented locally: Pi/OpenCode/custom-CLI Profile backends, independent
  message-action handoff, task stages, persistent Pi RPC sessions, configured
  model hints, selected native OpenCode MCP and the single chat status bar.
  See the individual [iteration notes](../releases/v0.3.0-alpha.23.md).
- Alpha.23 moves Profile selection from a dedicated chat icon to immediately
  visible settings choices. Settings → choose opens a fresh chat without Save,
  while retaining unsaved settings drafts, configured defaults and frozen
  historical snapshots. Frontend/release builds, Rust checks and the full real
  WebView2 regression passed; screenshots and portable ZIP were checked. See
  [design log](2026-10-21-settings-profile-choice-design.md).
- Local-machine MCP configuration separately enabled seven actually tested
  services for Pi/OpenCode; four Z.AI services remain disabled due to an expired
  subscription. Credentials and installed runtimes are not distributable app
  features. See [local setup record](2026-10-20-local-native-mcp-design.md).
- **Implemented: alpha.22 session artifacts (local portable preview).**
  Conditional right panel, rendered Markdown/raw view, safe local relative
  images, raster image preview/zoom, file/location actions and history restore;
  narrow windows switch between chat and artifacts. Discovery verifies actual
  new/changed files in owned workspaces, not model claims, and excludes shared
  CLI directories/native credential trees. Frontend/release builds, 21 Rust
  tests and full real WebView2 regressions pass; screenshots and ZIP/hash were
  checked locally. Real provider generation and default-app opening remain
  manual acceptance checks. Implementation is uncommitted working-tree work,
  not pushed or published. See [design/verification log](2026-10-20-artifact-panel-design.md).
- Deferred: artifact editing, audio/video, embedded PDF, continuous filesystem
  watching, shared-directory attribution, SDK/runtime bundling and new
  provider-specific CLI adapters. TUI embedding remains out of scope.
- Next priority: manual acceptance of artifact generation/opening with existing
  trusted Pi/OpenCode setups, then stability/distribution and non-author user
  acceptance. No subsequent feature scope is approved yet; these iterations
  do not make the existing GA/signing/onboarding gaps vanish.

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
