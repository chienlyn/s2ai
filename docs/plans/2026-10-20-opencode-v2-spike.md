# OpenCode v2 isolated spike — tc

Scope approved in the current thread: prepare a small independent OpenCode /
Magpie / `devin/swe-2` integration check, without overwriting user configuration,
running an AI CLI from Amp, changing Tauri backends, or publishing a release.

## Discovery and choice

The installed package changed since the earlier recommendation: tc now has
`@opencode/cli` 2.0.32, not `opencode-ai` 1.17.7. Its Windows executable is
`%APPDATA%\npm\node_modules\@opencode\cli\bin\opencode.exe`.
The existing user configuration still uses v1 keys, including `provider`,
`plugin`, `npm`, and `options`. It now contains a Magpie entry, so it must not
be replaced with the earlier proposed configuration or treated as absent.

Options: pin v1 to match earlier advice; use v2 in isolation; or immediately
adapt the application to v2. Prefer isolated v2 inspection first: no downgrade,
no changes to working Pi actions, no premature generic CLI abstraction.

## Source contract (tag v2.0.32, not current unversioned web documentation)

- [Package version](https://github.com/anomalyco/opencode/blob/v2.0.32/packages/cli/package.json)
- [Run / stdin / errors](https://github.com/anomalyco/opencode/blob/v2.0.32/packages/cli/src/run/run.ts)
- [JSON event conversion, permission rejection, final reconciliation](https://github.com/anomalyco/opencode/blob/v2.0.32/packages/cli/src/run/noninteractive.ts)
- [Session lookup / creation](https://github.com/anomalyco/opencode/blob/v2.0.32/packages/cli/src/session-target.ts)
- [Configuration schema](https://github.com/anomalyco/opencode/blob/v2.0.32/packages/schema/src/config.ts)
- [Provider schema](https://github.com/anomalyco/opencode/blob/v2.0.32/packages/schema/src/config/provider.ts)
- [Configuration loading order](https://github.com/anomalyco/opencode/blob/v2.0.32/packages/core/src/config.ts)
- [Environment wiring](https://github.com/anomalyco/opencode/blob/v2.0.32/packages/cli/src/server-process.ts)
- [Standalone child server](https://github.com/anomalyco/opencode/blob/v2.0.32/packages/cli/src/services/standalone.ts)

v2 uses `providers`, `package`, `settings`, `permissions`, and `plugins`.
`run --standalone --format json --model magpie/devin/swe-2` accepts a UTF-8 stdin
prompt. Do not interpolate the selected text into a shell command.

JSONL envelopes contain type, timestamp, sessionID and part/error. Text events
normally contain completed text parts, not token deltas; reconciliation can emit
a text suffix at the end. Tool output is `tool_use` with completed/error state.
`step_finish` is a step boundary, not whole-run completion. There is no `done`
event. Wait for EOF and process exit; reject top-level error, cancellation,
truncated JSONL or nonzero exit even if text was already received. A tool error
can be followed by a valid final answer; disclose it rather than silently hide it.

Resume must use the exact recorded session ID, never `--continue`. v2 may create
a session for an unknown explicit ID, so matching an output ID alone cannot prove
that native tool state was restored. Human acceptance must test an observable
memory/control case. Tauri integration must eventually persist the native ID and
working directory separately from the backend configuration snapshot.

## Isolation and permission boundary

`OPENCODE_CONFIG` alone is additive, not isolation. Prepare new config/data/cache/
state/temp/home and ProgramData directories, disable project and Claude discovery,
use standalone mode to avoid attaching to an existing service, and do not inherit
the user's plugin/MCP/auth stores or arbitrary provider environment variables.
`OPENCODE_TEST_HOME` is a version-specific internal test hook, not an OS sandbox.
Even redirected home does not guarantee every dependency ignores the real home.

The first smoke profile denies every tool, integration, sharing and background
warming. Only Magpie provider use is allowed. This separates provider/protocol
verification from tool permissions. After the smoke passes, a separate fixture-
directory read/glob/grep case can be evaluated; do not enable writes, bash or MCP
just to make a smoke test pass. Native permission prompts are rejected in
noninteractive mode unless dangerous auto flags are used; never use those flags.

No credentials are copied. The prepared config uses `{env:MAGPIE_API_KEY}` and
only the already-configured Pi Magpie endpoint/model limits, not its key. The
artifact directory is private and untracked, but may contain local machine paths.

## Offline validation and manual gate

`scripts/opencode-spike.cjs` only prepares files, inspects captured JSONL, and
runs synthetic source-derived contract checks. It cannot launch OpenCode or any
other model CLI. This is a spike inspector, not production stream handling or an
official OpenCode schema validator. Rejection of unknown events intentionally
exposes version drift for human review.

The [acceptance guide](../opencode-spike.md) describes the human-only procedure. Real
provider authentication, v2 SDK compatibility, session persistence, permission
behavior, Windows process-tree cleanup and absence of unexpected network traffic
remain unverified until that procedure is exercised. No fixture proves these.

The original recommendation was to wait for manual acceptance before integration.
The user subsequently approved an opt-in experimental backend before that gate;
see the [approved integration design](2026-10-20-opencode-tauri-design.md).
Real provider acceptance remains outstanding. Pi, Perplexity and user configuration
remain unchanged; no stable-support claim or release follows from fixture tests.
