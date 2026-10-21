# OpenCode 2.0.32 / Magpie acceptance spike (tc only)

The development build includes a **Tauri backend**, explicitly
approved after the isolated spike. It is not a release or a claim of live
provider compatibility. Existing Pi actions and user OpenCode configuration are
untouched. Amp uses only model-free fixtures; the user performs real acceptance.
See [source-reviewed design](plans/2026-10-20-opencode-v2-spike.md).

## Tauri integration

In the newly built application, open Settings → Selection actions, add/expand
an action, set its prompt, then choose **OpenCode**. Detectable blank local fields
are filled automatically; review them and Save:

- **Launcher:** on tc, `C:\Users\chienlyn\AppData\Roaming\npm\node_modules\@opencode\cli\bin\opencode.exe`.
  The reviewed protocol is 2.0.32. No automatic downgrade/update occurs. Trusted
  absolute `.js`/`.mjs` entries are also supported via Node; no `.cmd`/shell runner.
- **Node:** leave blank for the native EXE. JS entries may specify `node.exe`.
- **Independent profile directory:** the current tc directory is
  `C:\Users\chienlyn\AppData\Roaming\Select2AI\opencode-profile`.
  It must contain `config\opencode.json` with v2 `providers` and the selected model.
  Do not select a v1/global configuration directory.
- **Model:** `magpie/devin/swe-2`; timeout defaults to 120 seconds (1–600).
- **Authentication:** the prepared profile uses `{env:MAGPIE_API_KEY}`. Set it
  privately in the environment of the terminal that launches Select2AI, then
  start the application from that same terminal. A key entered in the separate
  manual helper is child-only and does not configure the desktop application.
  Never paste a key into this thread or commit it. No Pi/auth key is auto-imported.

The adapter copies the selected provider and explicitly selected native MCP into an app-owned session profile
under the active `APPDATA\Select2AI\opencode-work`. Its config, home, data, cache,
state, temp and ProgramData roots are separate; unrelated environment, global
auth, project instructions, plugins and integrations are not intentionally loaded.
Text mode (the default for existing actions) denies tools. Alpha.14 adds an
explicit per-action tools mode: built-in tool policy/permissions allow access,
while external-directory/question permissions remain denied. Integrations are
denied except explicitly selected MCP; external plugins are not imported.
Tools may execute commands/read/write/network without per-call approval;
the header shows tool name/status without exposing raw tool input/output.
Changed modes apply only to new action sessions; history retains its snapshot. These controls
are **not an OS sandbox**; a trusted executable/SDK still has your user privileges
and may resolve/download packages. Provider configuration is trusted input: a
literal credential in it is copied into the private session config; environment
references avoid storing that value. Do not publish session directories.

Answers use the light Markdown view. Stop terminates the owned Windows Job tree;
hiding a window does not cancel. OpenCode emits completed text parts, so display
updates are not guaranteed to arrive token by token. Saving requires stdout EOF,
exit 0 and a complete final `stop` step. If v2 reconciliation omits that live
event, the alpha.13 repair instead requires read-only native database proof:
the exact session/latest assistant message, completed `stop`, matching text,
no error parts (tools mode also permits completed/error named tool blocks), and
a later final `succeeded` idle record. Text mode still rejects tool blocks. Missing or
inconsistent records are rejected. Model-free reconciliation fixtures require
Node 22.13+ or 24 with `node:sqlite`; Node 24 is used on tc.
JSON errors, tool events in text mode, incomplete/unknown tool states, terminal truncation,
nonzero exit, cancellation and timeout discard the preview and never fall back.
Stderr contents are not displayed because providers may echo secrets.

## Selected native MCP (alpha.20)

Settings → Profiles → execution backend (or Selection actions → OpenCode) now
offers **读取专用配置中的 MCP** in tools mode. It reads only service names and
disabled flags, not credentials, and never starts a CLI or MCP process for discovery.
Select trusted entries and Save. No services are selected by default. The separate
**内置 Exa 搜索** checkbox can be cleared to use your MCP search tools instead;
it does not replace Exa with an arbitrary provider string or add fallback routing.

Add native v2 entries to the dedicated profile's `config/opencode.json`, alongside
the existing providers/model, for example:

```json
{
  "mcp": {
    "servers": {
      "docs": {
        "type": "local",
        "command": ["C:\\tools\\docs-mcp.exe", "--stdio"],
        "environment": {"TOKEN": "{env:DOCS_TOKEN}"}
      },
      "search": {
        "type": "remote",
        "url": "https://mcp.example.com/mcp",
        "oauth": false,
        "headers": {"Authorization": "Bearer {env:SEARCH_TOKEN}"}
      }
    }
  }
}
```

Example hosts/paths are placeholders. Local executable and optional cwd must be
absolute paths; remote transport is Streamable HTTP with explicit `oauth:false`.
Interactive OAuth/elicitation is unsupported; overall timeout and Stop remain
the escape hatch. No file interpolation is accepted. Set referenced environment
values privately before starting Select2AI; runtime-control variables cannot be
forwarded. Names use letters, digits, hyphens, underscores or dots (no wildcards).
Literal secrets in selected definitions are copied to private runtime config,
never returned by discovery or intentionally shown in tool status.

Only selected, present, enabled definitions are projected into `mcp.servers`.
The generated policy denies all integrations, then allows exact `mcp:<name>`
resources. Text mode projects none. Skills/external plugins/global auth and
application MCP associations are not imported. Existing native branches reuse
their frozen generated config; start a new chat or regenerate an action after
changing resources. Failures do not switch to API, Pi or application MCP.

Source contract: [v2 MCP schema](https://github.com/anomalyco/opencode/blob/v2.0.32/packages/schema/src/mcp.ts),
[MCP config](https://github.com/anomalyco/opencode/blob/v2.0.32/packages/schema/src/config/mcp.ts),
[integration policy](https://github.com/anomalyco/opencode/blob/v2.0.32/packages/core/src/config/plugin/policy.ts).
Automated checks use a model-free protocol process, not live OpenCode/provider/MCP
execution; a real service and provider still need user-run acceptance.

## Headless search (alpha.16)

The observed tc tools session on October 20 completed eight webfetch calls,
failed three websearch calls with `Web search cancelled`, and persisted a final
3,902-character stop/succeeded answer, but the CLI exited 1. Its isolated config
had no websearch selection. In v2.0.32, cancelling a non-question form latches
exit 1 even when the model subsequently completes. The missing selection is
consistent with that path; the run did not retain the form event for definitive
attribution. Do not treat that answer as an exit-0 success or ignore all exit 1s.

Alpha.16 creates tools sessions with `websearch: {"provider":"exa"}` and text
sessions with `websearch: false`. Explicit selection avoids the native provider
form. The native Exa adapter has a keyless path to `https://mcp.exa.ai/mcp`;
it submits model-generated search queries, which can contain selected private
content, to Exa and returns results to the model. No Exa credential is copied
from application MCP configuration. Network availability and anonymous quota are
not guaranteed. The settings tools-mode warning discloses the recipient.

**Why Exa only now:** use one supported headless provider, avoid interaction and
implicit/random routing, and keep the repair separate from MCP integration.
This choice concerns native websearch only: webfetch and model-directed network
tools may use other hosts. It does not make the application Exa-exclusive or
change existing Perplexity / Unified Search actions. Application Perplexity MCP
is not automatically a native OpenCode websearch provider.

**Future upgrade path:** add an explicit supported-engine selector, validate the
engine's headless configuration/credentials, show its data recipient, snapshot
the selection per native session and add success/failure/no-fallback regressions.
Alternatives or fallback must be user-selected; do not use `random` or silently
expand recipients. A Perplexity MCP route is a separate integration with its
own permissions/transport/lifecycle tests, not a provider-name substitution.
Do not import the full global profile or enable unrelated plugins to add engines.

Existing native histories keep frozen configuration. **Regenerate** the old
failed action to create a repaired native session; a follow-up to an old native
parent does not silently migrate it. Exit, protocol, timeout and Stop safeguards
are unchanged. Model-free tests establish config/adapter behavior, not live Exa
availability or a complete real-provider acceptance pass.

Sources: [noninteractive form cancellation](https://github.com/anomalyco/opencode/blob/v2.0.32/packages/cli/src/run/noninteractive.ts#L188-L207),
[websearch schema](https://github.com/anomalyco/opencode/blob/v2.0.32/packages/schema/src/config/websearch.ts),
[native Exa adapter](https://github.com/anomalyco/opencode/blob/v2.0.32/packages/core/src/plugin/websearch/exa.ts#L25-L61).

## History and continuation

Each saved action chat keeps its backend snapshot and native ID separately.
Follow-ups fork the last successful native session; only unsynchronized messages
are sent, avoiding full-history replay. Missing native parents fail instead of
silently starting a blank conversation. Failed/aborted forks do not advance the
saved parent; a subsequent retry includes pending user messages. Regenerate
starts a new chat/native session. Deleting a chat removes its SQLite row, not
OpenCode's private on-disk data; remove those directories manually only after
closing the app and confirming no histories are needed.

Manual acceptance in the application must cover: a harmless marker answer,
follow-up recall after reopening history, a fresh-session control, Stop/timeout
with no surviving descendants, and denied file/shell requests. Confirm Magpie
model/endpoint and absence of unexpected plugins/network use independently.
The fixture tests exercise the adapter and UI, not these real runtime facts.

## Offline preparation

From `C:\Users\chienlyn\dev\select2ai-tauri`, using Node and PowerShell 7:

```powershell
node scripts\opencode-spike.cjs --self-test
node scripts\opencode-spike.cjs --prepare .amp\in\opencode-v2-spike
```

Preparation refuses to overwrite an existing profile, checks the installed
package version and records the executable hash without running it. It writes
v2-only config keys, the current Pi Magpie endpoint/model limits, an environment
manifest, an empty catalog, and harmless prompts/files. No keys are copied.
This is source-based template checking, not official schema/runtime validation.

The first profile denies all tools and integrations. It uses a fresh config,
home/data/cache/state/temp/ProgramData tree, disabled project discovery, and
standalone mode. This is **not an OS sandbox** or a guarantee of zero unrelated
network access: package resolution may download an SDK; internal test-home
behavior is specific to 2.0.32. Use a dedicated Windows account or sandbox for
strong isolation. Do not use real source documents in the first acceptance run.

## Human-only live acceptance

Review `manifest.json` and `config\opencode.json` first. In your own PowerShell
7 terminal, run (Amp must not execute this entry point):

```powershell
pwsh -NoProfile -File scripts\manual-opencode-spike.ps1 `
  -ProfileDirectory .amp\in\opencode-v2-spike
```

Enter the Magpie key privately at the secure terminal prompt, never in this
thread. The helper uses an environment allowlist, stdin prompt, separate private
stdout/stderr captures, an observed exit code, a 120-second deadline and an
attempt to kill the process tree on interruption. It is **syntax-checked only**
until you run it. It does not print/store the key; server errors may still echo
private data, so do not share raw logs. In another terminal, independently inspect
the child server/descendants before and after completion, Ctrl+C and timeout.
`Process.Kill(true)` is not a Windows Job guarantee, especially if the parent
exits before a descendant. Such leakage blocks Tauri integration until resolved.

Success requires the marker `TC-7391` in the actual answer, no top-level error,
exit 0, a consistent native session ID, and no executed tools. The helper's
summary/exit check alone cannot prove model choice or answer quality. Inspect the
private capture and Magpie-side metadata yourself; stop if v1 normalization
warnings, unexpected plugins/MCP, another provider, or unapproved network traffic
appear. Do not disable permissions to bypass a failure.

For a follow-up, create a separate prompt file asking "What exact marker did I
ask you to remember?" **without repeating the marker**, then use:

```powershell
pwsh -NoProfile -File scripts\manual-opencode-spike.ps1 `
  -ProfileDirectory .amp\in\opencode-v2-spike `
  -PromptFile .amp\in\followup.txt -SessionId YOUR_ACCEPTED_SESSION_ID
```

The helper accepts only IDs recorded by prior successful captures in this
profile. Verify the marker is recalled; run a new-session control with the same
follow-up and confirm it cannot know the marker. A matching ID alone is not
proof: v2 can create a session with an unknown supplied ID. Do not use `--continue`.

After smoke/resume pass, separately test deny behavior: request a file read and
shell command, confirm they are denied and no marker file is written. Only then
design a narrowly scoped read/glob/grep profile using the harmless fixture dir;
keep bash, writes and external-directory access denied. A tool error may coexist
with a normal final answer; the offline inspector reports it explicitly.

## Gate before treating the backend as stable

Provider/authentication, native resume, denied tools, stdin/UTF-8, error behavior,
stop/timeout and descendant cleanup must pass on the installed Windows binary.
The offline JSONL tests establish none of these runtime facts. The user approved
experimental integration before this gate; keep it opt-in and keep the current
release and Pi/MCP paths unchanged. Do not publish the private profile
or captures. No GitHub/t14 synchronization is part of this spike.
