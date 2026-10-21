# Hermes Bots (alpha.27 local development)

Select2AI can manage **persistent Hermes role bots** against a running
**Hermes dashboard/desktop** service. This is a WebSocket JSON-RPC client to
`/api/ws` on that service — not Telegram, not Magpie chat, and not the
application's Profile/MCP/OpenCode backends.

Bots are configured in **Settings → Bots**. Conversations open from the chat
history sidebar under each bot name. Ordinary Select2AI chat, Profiles and
selection actions are unchanged when you are not in a bot conversation.

## Prerequisites

1. A Hermes dashboard/desktop instance you control, reachable at a WebSocket URL
   such as `ws://127.0.0.1:8642/api/ws` or `wss://your-host/api/ws`.
2. A **reusable session token** in the **Select2AI process environment** before
   launch, or an existing current-user Windows DPAPI credential as described
   below. Settings stores only the **environment variable name** (for example
   `_SESSION_TOKEN`); it never displays or saves a plaintext token.
3. Set that variable in the same environment that starts Select2AI (system/user
   env, or a shell you launch from). Changing the
   system/user variable after startup does not update the running process's
   environment. Exit Select2AI fully and relaunch from an environment containing
   the new value; reconnect alone cannot import external environment changes.

There is no in-app token paste field. `auth_mode` is fixed to **`token_env`**:
at dial time the token is resolved and sent as `?token=` on the WebSocket URL.

### Direct EXE launch on Windows

For a loopback/SSH-tunnel endpoint with variable name `SELECT2AI_HERMES_TOKEN`,
the EXE first uses the nonempty process environment variable. If absent or empty,
it reads `%LOCALAPPDATA%\Select2AI\Hermes\token.dpapi`, the existing current-user
DPAPI hex file produced by PowerShell `ConvertFrom-SecureString` without a key.
No CMD wrapper is required once this credential has been configured. It is never
bundled with installers/portable ZIPs and cannot be moved to another Windows user.
Other variable names and remote endpoints remain environment-only; a rejected
environment token does not silently fall back to another credential.

This does not start Hermes or its SSH tunnel. From alpha.26 both packages use
the EXE directly: a `portable.ini` beside it selects `data`; without that marker
normal app data is used. Settings → General shows the actual storage locations.
The DPAPI file remains in the current Windows user's LOCALAPPDATA in both modes.
Missing, corrupt or undecryptable credentials show an actionable setup-required
error, including after **重新连接**, rather than remaining connecting.

### Startup recovery (alpha.27)

For an already saved valid connection, startup now uses bounded automatic
reconnect: up to 30 attempts, with backoff from 500 ms to 15 s. This lets a
local service or SSH tunnel become ready after the EXE starts. The existing
dial and readiness deadlines still apply. Authentication/peer rejection stops
automatic retry; missing credentials remain setup-required. Exhaustion shows
failed, with manual reconnect available. No prompt is automatically resent.

The app does not install or start SSH, a tunnel task, or the remote service.
On a workstation using a maintained tunnel task, keep its login trigger and
add a periodic recovery trigger with **IgnoreNew** instances: the script retries
SSH disconnects, while the trigger restarts a stopped script. The current
Windows workstation uses a one-minute trigger; this is machine setup, not
something copied with the EXE or portable ZIP. Startup recovery cannot make an
offline host reachable or repair rejected credentials.

## Connection security

Endpoint validation runs **before** any dial attempt:

| Scheme | Allowed when |
|--------|----------------|
| `wss://` | Any host (TLS) |
| `ws://`, `http://`, `https://` | Loopback only (`localhost`, `127.0.0.1`, `::1`, `0.0.0.0`) |

Userinfo, query strings and fragments in the configured URL are rejected.
Plain `ws://` to a remote host is blocked because the token would travel in
cleartext. Use SSH port forwarding to loopback or use `wss://`.

If connection metadata is saved but neither an environment token nor an eligible
saved credential is available, status is **setup-required** (not a crash). Invalid endpoints show
**failed** without dialing.

## Configure Hermes in Settings → Bots

1. **服务端点** — WebSocket URL ending in `/api/ws` (see placeholders in the form).
2. **Token 环境变量名** — name of the env var holding the token (for example
   `_SESSION_TOKEN`).
3. **保存并连接** — validates, persists the non-secret config, and connects when the
   variable is set.
4. **重新连接** — reconnects using the saved endpoint and env var name.

Connection state shows setup-required, connecting, ready, reconnecting or failed,
plus an **installId** when reported by the remote gateway.

## Create and manage bots

Use **+ 新建 Bot** and fill at least **名称** and **SOUL**. Optional fields:

- **Provider** / **Model** — forwarded to Hermes `profiles.configure` when set.
- **禁用技能**, **启用工具集**, **启用 MCP 服务器** — comma-separated lists;
  empty toolset/MCP lists mean “do not change remote pins” on update.
- **Bot 模式** — writes the remote `hermes-bots` UI marker when enabled.
- **复用启动凭据** — wide copy of the launch profile's `.env` and `auth.json` to
  the bot profile; requires an explicit confirmation in the form.
- **Provider key slug** + **Provider API key** — submitted once over the socket
  via `model.save_key`; never stored, logged or returned by Select2AI.

Each bot gets a deterministic remote profile name `s2ai-bot-<id>`. Provisioning
is durable across restarts (`creating` → `marking_owner` → `configuring` →
`ready`, or `failed` / `ambiguous`). **重试配置** resumes from the last persisted
step. Remote profiles are **never auto-adopted by name**; ambiguous ownership
requires manual inspection of the remote profile.

**归档** / **恢复** flip a **local** `archived` flag only. No remote
`session.archive` or delete is sent. Archived bots remain visible; their chat
sessions are **read-only** (composer disabled, sends blocked). **恢复** re-enables
editing and new ordinary chats.

Expensive-model changes may surface a **模型确认** card in Settings; approve or
cancel before provisioning finishes.

## Chat: canonical vs ordinary conversations

In the history sidebar, each bot lists:

| Kind | Label | Behavior |
|------|-------|----------|
| **Canonical** | 长聊 | One cross-lifecycle “Bot Chat” thread per bot; created or resolved on first open; cannot be deleted from the sidebar |
| **Ordinary** | User title or *(无标题)* | Created with **＋ 新会话**; deletable with × when the bot is not archived |

Open any row to load remote history into the main chat view. The status line
shows `Bot · <name> · 长聊|会话` and **已归档（只读）** when archived.

Bot chats do not use Profiles, MCP associations, Obsidian save, or ordinary
`ai-event` streaming. Tool **approval** and **clarify** requests appear as
in-chat cards:

- Approval: **允许一次** or **拒绝** only (`once` / `deny` — no “always”).
- Clarify: answer fields or cancel (empty answers).

Unknown server request types are **fail-closed** (immediate null result on the
socket; UI shows unsupported-request) so remote turns do not hang.

## Send safety and unknown results

Hermes turns are tracked with caller-generated request IDs and, when available,
remote `user_row_id` anchors. Select2AI does **not** infer success from duplicate
transcript text or foreign completions.

If a send cannot be proven yours (lost RPC, reconnect, mismatched row, foreign
`message.complete`), status becomes **unknown** / **发送结果未知**, history is
refreshed from the remote transcript, and the pending send is **not**
auto-resubmitted. While that result is unknown, another send on the same
conversation stays blocked. A second send while one is pending returns **send
busy**. The unknown state is not a retry button and does not submit again.

After disconnect, open conversations are re-adopted on the new socket. The
unfinished send stays unknown until you inspect history. Reconnecting or
refreshing history does not send the prompt again.

Fully exiting and relaunching Select2AI keeps the local bot list, archive flags,
canonical and ordinary conversation rows, and the saved endpoint plus environment
variable name. It does **not** keep the in-memory unfinished send, the live
runtime session, or unanswered approval/clarify cards. Opening the conversation
after restart shows remote history; it does not restore an “unknown” banner and
it does not resubmit the previous prompt. A send you type after that restart is
a new send, not an automatic retry.

## What this iteration does not include

- No scheduled/cron controls and no local scheduler. Hermes may still run jobs
  that already exist on a bot profile. **Archiving a bot does not pause those
  Hermes jobs**; archive remains a local read-only flag. The user has accepted
  that scoped bot credentials and this archive behavior are the intended
  contract. Select2AI still does not create, pause, resume, run, or delete cron
  jobs.
- No agent-to-agent routing or Hermes deployment automation.
- No Telegram or Magpie transport — dashboard `/api/ws` only.
- No in-app view of Hermes role memory (`MEMORY.md`, `USER.md`, or an external
  memory provider). Chat history is the transcript only.
- No Hermes artifact panel. Bot conversations do not scan or copy remote files.
- Real Hermes write acceptance against your live dashboard and full TLS
  end-to-end on production hosts remain **manual** verification; model-free Rust
  and WebView2 fixture runs do not substitute.

Alpha.25 is an unsigned local preview, not a GitHub release or a beta milestone.
The alpha.25 EXE passes the Windows Bot fixture segment for unknown-send
blocking, HTTP401/JSON-RPC4401 failure and concurrent sidebar refreshes without
duplicate groups. Serial Rust tests pass (63 passed, 3 ignored), including
WebSocket close4401/4403 and readiness-timeout regressions. The actual portable
launcher and direct EXE also passed disposable-data isolation checks.
The full UI suite still fails its chat double-click text-selection assertion;
later sections did not execute. Final package details and remaining acceptance
limits are recorded in the release notes.

## Related docs

- [Portable preview](portable.md) — version line and first-run context
- [Next-alpha gates](plans/2026-10-21-next-alpha-gates.md) — remaining acceptance versus what is proven
- [v0.3.0-alpha.25 release notes](releases/v0.3.0-alpha.25.md)
- [v0.3.0-alpha.26 release notes](releases/v0.3.0-alpha.26.md) — unified EXE launch
- [v0.3.0-alpha.27 release notes](releases/v0.3.0-alpha.27.md) — local startup recovery, not published
- [v0.3.0-alpha.28 release notes](releases/v0.3.0-alpha.28.md) — history panel without a toggle icon
