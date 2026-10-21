# Next-alpha gates

Date: 2026-10-21. Product version strings are `0.3.0-alpha.28`
(`package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`). There is
no `v0.3.0-alpha.28` tag. Alpha.28 only changes history-panel controls; the
alpha.27 evidence below is unchanged. The approved
startup-recovery slice is in that commit: saved connections use bounded startup
retry, and this Windows workstation's separate tunnel task now has a one-minute
recovery trigger. Rust: 66 passed, 0 failed, 3 ignored; release EXE
delayed-service recovery passes in normal/portable modes, HTTP401 stops retry,
and the task restored a deliberately stopped listener in 33 s. See
[alpha.27 evidence and limits](../releases/v0.3.0-alpha.27.md). This does not
close the earlier full storage/UI acceptance gaps below.

[Alpha.26 is published](https://github.com/chienlyn/select2ai-tauri/releases/tag/v0.3.0-alpha.26)
as an unsigned prerelease in the private GitHub repository. Its source snapshot
was synchronized to the Windows and t14 development directories; both frontend
builds and the Windows release build passed. Serial Rust: 64 passed, 0 failed,
3 ignored. The standalone EXE, portable ZIP and checksum attachments were
verified against GitHub SHA256 digests. Subsequent status-document updates do
not change that release snapshot. Publication is not beta sign-off.

**Alpha.25** is the prior Bot stability slice, retained in the current tree.
**Alpha.26** unifies normal/portable EXE launch and exposes storage locations;
it does not add cron. See [alpha.26 notes](../releases/v0.3.0-alpha.26.md) for
historical versus release-rebuild evidence. The latest storage rerun failed at
normal-mode `tray Exit`; subsequent portable/startup-error checks did not run.
The full WebView2 suite remains non-green. **Only the alpha.27 startup-recovery
slice is approved; the broader stabilization plan remains advisory. Beta.1
remains blocked.**

## Recommended alpha.27 order and exit criteria

The startup-recovery slice is committed locally and is not the whole of
alpha.27. This plan itself authorizes no live writes, deployment or new feature
beyond that already approved fix.

1. **Reproduce before fixing:** capture the final EXE hash, owned process state
   and logs for the storage test's tray-exit timeout, the Hermes fixture timeout
   and the full-suite text-selection failure. Determine whether each failure is
   in app behavior or test automation; the causes are not established yet. Do not
   weaken assertions merely to obtain a pass.
2. **Restore repeatable acceptance:** address confirmed causes in their owning
   code or harness, then rerun serial Rust, the complete storage acceptance and
   the complete Windows WebView2 suite against the final release EXE. Require
   documented repeat passes without bypassing failed sections; exercise both
   marker modes, opposite-root non-writes, startup failure and owned-process
   cleanup. Earlier-binary passes cannot satisfy this exit criterion.
3. **Check existing real workflows:** with explicit authorization for model calls
   or remote writes, verify Pi/OpenCode follow-up, reopen, Stop/timeout and no
   leftover processes; separately accept Hermes writes, production TLS and
   credential recovery. Record live-service results separately from fixtures.
4. **Close distribution gaps:** exercise upgrade backup/rollback and a clean
   Windows environment. If publishing an installer, test install/uninstall;
   build success alone is insufficient. Resolve or explicitly disposition the
   `main`-only CI trigger versus default `master` and the t14 GitHub TLS fetch
   failure. Neither was changed during alpha.26 publication; SSH bundle transfer
   completed the t14 source/tag synchronization.

Alpha.27 release notes must identify the exact tested source/package and any
remaining failures. Do not move the published alpha.26 tag or replace its assets
with later fixes. Cron, memory inspection and remote artifacts stay deferred
until their separate gates below are met; stabilization does not approve them.

Sources, all read-only relative to this note:

| Report | What it is |
|---|---|
| `.amp/in/artifacts/alpha25-readiness.md` | Stability-task analysis of the alpha.24 snapshot. It did not run `cargo test` or WebView2. |
| `.amp/in/artifacts/hermes-cron-next-alpha.md` | Static cron protocol evidence at Hermes `bd0affe`. No RPC, no job created. Verdict: alpha.26 user-visible cron is NO-GO. |
| `.amp/in/artifacts/next-bot-artifacts-feasibility.md` | Static artifact-bridge decision. No RPC. Verdict: NO-GO. |
| `.amp/in/artifacts/next-bot-memory-continuity.md` | Static memory/continuity survey. No live profile or memory file was read. |
| `.amp/in/artifacts/next-package-acceptance.md` | Non-destructive alpha.24 package hashes and documented upgrade gaps. |

The historical Bot evidence below combines source inspection with alpha.25
Windows runs. Alpha.26 rebuild results above supersede it for current package
acceptance. A passing focused segment is not a full-suite green run.

## Retained Bot fixes versus historical proof

| Item | Development tree | Proven |
|---|---|---|
| Unknown send is not auto-resent | `send` keeps `pending_send` and returns `UnknownSendResult` (`hermes.rs`). The chat composer blocks while `bot.pending` is set, including `uncertain` (`chat.html`). | Alpha.25 serial Rust and actual Windows WebView2 drop-after-submit/reopen fixture pass; no second submit without an explicit new send. |
| Unknown blocks another send | Frontend `botPendingBlocksSend` disables Send. Backend `SendBusy` rejects a second `send` while `pending_send` is set; `open_conversation.pendingSend` now returns the existing in-memory gate. | Rust fixtures and the built Windows WebView2 Bot segment pass, including history reopen. The missing conversation matcher caught by the first UI run was restored before rebuilding. |
| Disconnect does not resubmit | `resync_conversations` sets an existing pending status to `unknown` and does not call `prompt.submit`. The `failed` / `reconnecting` handler marks the current pending uncertain and does not clear it. | Built Windows WebView2 drop-after-submit fixture passes: reconnect and sidebar reopen retain the blocked composer without another submit. |
| Process restart | Local `bots`, `bot_conversations`, and `hermes_connection` are SQLite. Pending sends, runtime ids, and unanswered cards are memory-only. Restart is not a retry. | Real Windows process restart with disposable same `APPDATA` passed against the prior alpha.24 EXE: submit count stayed 1 across restart/open and became 2 only after an explicit new send. See `.amp/in/artifacts/alpha25-restart-acceptance.md`; no in-flight kill was tested. |
| Local archive | `archive` flips `bots.archived` only. No `cron.manage` call exists in `frontend/` or `src-tauri/src`. | Local-only archive was cited (`archive_is_local_only_and_reversible`). No test can prove a remote cron ticker paused, because this client never pauses one. |
| Auth failure after the socket is up | HTTP 401, current-socket JSON-RPC 401/4401 and WS close4401/4403 are terminal; explicit reconnect remains available. | HTTP401/RPC4401 pass in Rust and alpha.25 WebView2. Four new Rust regressions cover WS close4401/4403, stale close rejection and reconnect readiness timeout. |
| Reconnect loop exhaustion | The current reconnect generation now flips to `Failed` after readiness timeout or 30 dial failures. Production backoff is unchanged. | Real 5s readiness timeout is exercised by Rust. The 30-attempt transport exhaustion boundary is implemented but not run. |
| Concurrent sidebar refresh | Latest-generation checks and a detached fragment commit DOM and conversation cache together. | Actual old/current-source probe reproduces old duplicate rows and stale cache, fixed output stays unique/current. Six concurrent refreshes also pass on alpha.25 WebView2. |

The implementation is now included in published alpha.26. The proof column
still identifies the actual tested iteration; publication does not rerun it.

Final alpha.25 evidence: `.amp/in/artifacts/alpha25-final-rust.log` records
63 passed, 0 failed, 3 ignored. Default-parallel runs on the prior development
tree had OpenCode fixture cleanup failures; this serial result does not erase
those failures. `alpha25-final-build.log` records the EXE/NSIS build.
`alpha25-final-ui.log` records the passing Bot segment, including concurrent
sidebar refresh, but fails at `tests/test-ui.cjs:718`, the chat double-click
text-selection assertion. Its cause is not established; unsuccessful focus
workarounds were removed. Later suite sections did not execute.
Inspected alpha.25 screenshots no longer show duplicate Bot groups.
`alpha25-package-isolation.json` records actual EXE/launcher mutual non-writes
on disposable data roots and WebView2 redirection. The whole UI suite and beta
readiness are **not** green. See the alpha.25 release note for local artifacts.

## Alpha.25 stability contract

These are the rules the development tree is being held to. The table above
distinguishes final-build evidence from earlier-binary and unexecuted checks.

1. An unknown or still-submitting bot send blocks another send on that
   conversation. No path may call `prompt.submit` again by itself.
2. Disconnect, history refresh, and reconnect are inspection, not retry.
3. Process restart retains local bot and conversation metadata and the
   non-secret connection row. It drops in-memory pending state. The next
   user-typed send is a new send.
4. Local archive does not pause Hermes cron. Scoped bot credentials (the bot
   profile's own provider key, or an explicit launch-credential copy) and this
   archive behavior are **accepted product rules**, not unapproved consent
   items.
5. Bot chats still do not show role memory or Hermes workspace files.

Exit checks (backend Rust and prior-binary restart evidence do not replace full UI acceptance):

- Fixture: submit already written, then socket drop. `prompt.submit` stays 1
  across reconnect. The composer stays blocked or the busy error matches the
  control state. No second submit without a new user send.
- Same-`APPDATA` restart: bot rows and conversation rows remain, connection row
  has no token, and the fixture log shows no `prompt.submit` before the user
  sends.
- A25-2: HTTP 401 at upgrade, and JSON-RPC 4401/401 on the live socket, both
  end in `failed` with automatic redial stopped. Explicit reconnect may dial
  once.
- Current data-root check: the same EXE with/without `portable.ini` must not write
  the other mode's configuration/history or WebView2 directory. Alpha.25 used a
  CMD launcher; alpha.26 no longer does. Backup happens before any upgrade.

## Cron — deferred beyond alpha.26

### User consent — granted for this boundary

The user has explicitly consented to:

- scoped bot credentials: a bot uses its own Hermes profile credentials, not
  Select2AI's Magpie/Pi/OpenCode backends;
- archive **not** pausing Hermes cron.

Those two are not open approval items. Do not build a local scheduler or a
user-visible cron control to "finish" them.

### Technical gates — still pending

Static constraints come from `hermes-cron-next-alpha.md`. Follow-up read-only
runtime evidence is in `.amp/in/artifacts/alpha26-runtime-gates.md`:

| Gate | Why it is still closed |
|---|---|
| Ticker identity | Verified separately on t14: existing gateway PID 1115 multiplexes all three inspected bot profiles, with fresh per-profile heartbeats. The `hermes serve` process is not the ticker. This is a point-in-time observation, not an ongoing availability guarantee. |
| Real frames | An empty scoped `list` was accepted. `add`/`pause`/`resume`/`remove`, error codes 4016/4000/4064, and `success:false` inside a successful RPC remain untested. |
| Scope | A real authenticated read-only WS list passed for one bot profile with `include_disabled: true`, `scoped == remote_profile`, and empty jobs. No nonempty job row or write response has been accepted. Missing `scoped` must not render as an empty success. |
| Write shape | `CronAction` has no `run` or `update`. `paused` is not a create parameter. `remove` deletes the remote output directory. |
| Result shape | Run history and output are REST, not `/api/ws`. This client has no cron REST calls. List fields such as full prompt and `job_id` mapping sit in modules the cron report did not have. |
| Ownership | Jobs have no Select2AI owner nonce. A name prefix would be a misclick filter, not a security boundary. |

Alpha.26 therefore has **no** cron create, enable, run, pause, resume, or
delete UI, and **no** local ticker. Ticker and empty scoped-list evidence now
exist; nonempty rows, write lifecycle and result access still need acceptance
before a useful cron UI. Archive stays a local flag; it must not grow a hidden
`cron.manage` pause.

### Official Desktop reference, not an installed-version guarantee

The [Desktop guide](https://hermes-agent.nousresearch.com/docs/user-guide/desktop)
describes built-in Bot Mode, profile-owned cron actions and remote artifacts
using the originating profile/session. The
[Dashboard guide](https://hermes-agent.nousresearch.com/docs/user-guide/features/web-dashboard)
documents cron REST endpoints, including trigger, and separates public
`/api/status` readiness from authenticated WebSocket readiness. WS close codes
4401/4403 are distinct from JSON-RPC error codes.

Consequently, missing `run`/`update` in `cron.manage` is a WS-contract limitation,
not proof that Hermes has no trigger/edit capability. These docs are discovery
leads: they differ on remote backend startup (`hermes serve` versus
`hermes dashboard`) and must be checked against t14's pinned source. They do
not reopen the artifact bridge or authorize assuming a safe remote-file API.

## Memory inspection

`next-bot-memory-continuity.md`: alpha.24 can show SOUL (`profiles.describe`)
and transcript (`session.history`). It does not read `MEMORY.md`, `USER.md`,
or an external memory provider. No memory read method is integrated, and the
Hermes protocol-evidence note did not certify one.

Gate: no Settings "记忆" panel and no memory IPC until a separate protocol
evidence file names a read-only, profile-scoped, size-capped API. Until then
the product stays transcript-only. Do not copy memory files into
`sessions.db` and do not call file-level profile isolation a sandbox.

## Artifact bridge

`next-bot-artifacts-feasibility.md`: **no-go for the next alpha.**

The panel only follows an app-owned local snapshot (Pi research, OpenCode
`work`, or an isolated CLI directory). A bot turn has no such directory.
Pinned Hermes `bd0affe` has no session-scoped relative-path read. `file.attach`,
`/api/fs/*`, and unlocked `/api/files` take client host paths and are rejected
as transports. `profiles.get_asset` is an avatar slot, not a file list.

Gate: do not add a bridge, a remote copy, or an absolute-path command. Bot
open continues to reset the artifact panel. Revisit only when a later Hermes
contract takes session id plus a relative path and returns bounded bytes.

## Beta Windows acceptance gaps

These remain acceptance items on Windows. Package hashes in
`next-package-acceptance.md` do not close them. That earlier report's canonical
artifact set is `.amp/in/artifacts/alpha24-history-stop/` (portable ZIP
SHA256 `5497403496db3b5688b1772557b00788d9db36fc813f78785260289306716e53`).
Do not mix it with the older `.amp/in/artifacts/alpha24/` ZIP.

| Gap | Status |
|---|---|
| NSIS install and uninstall | Not exercised (alpha.24 release note; package report §10). |
| Clean machine without WebView2 or prior `%APPDATA%\Select2AI` | Untested. |
| SmartScreen / unknown publisher | Untested. Unsigned preview; updater artifacts off. |
| Portable versus roaming data roots | Earlier alpha.25 launcher/direct and alpha.26 marker-mode checks passed on disposable roots. The latest alpha.26 storage rerun timed out at normal-mode tray exit before portable checks; current full acceptance remains open. No real user-data upgrade was tested. |
| Upgrade backup and rollback | Operator procedure only. No in-app backup. `config.rs` still truncates by direct overwrite; that is a known crash window, not a fixed beta feature. |
| Stale EXE / wrong or missing marker / ZIP-preview launch | Documented hazards. Alpha.26 uses no launcher. Fully extract and hash the launched EXE; verify the intended storage mode before sign-off. |
| Real Pi/OpenCode multi-step, reopen, Stop/timeout with no leftover process | Required by the alpha.15 beta sentence. Fixtures do not replace the real CLI. |
| Real Hermes write, production `wss://`, token rotation, DPAPI success and corrupt-blob failure | Manual. Missing-credential setup-required is the cited fixture, not a successful decrypt. |
| Physical Ctrl-hold, Word, Chrome | Not part of the package hash gate. |
| Single instance, mouse-up activation, Obsidian completion, Electron non-text history | Still open roadmap items. Not alpha.25 gates unless the beta bar is explicitly widened. |

Beta.1 stays blocked by the current-build storage/full-UI failures and unclosed
Windows distribution gates. Require same-data restart/no-resubmit evidence on
the final candidate, not only the earlier alpha.24 EXE, plus the relevant real
workflow and upgrade checks above. Fixture/package checks do not establish real
model calls, live Hermes writes or cron execution; cron remains separately gated.
