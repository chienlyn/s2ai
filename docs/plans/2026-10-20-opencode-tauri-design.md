# OpenCode experimental Tauri backend

Approved scope: an opt-in selection-action backend alongside Pi and MCP, with
Markdown output, follow-ups, Stop, regeneration and reopening saved action chats.
No existing actions, user configuration, release or remote branch are changed.

## Contract

- Add `opencode` to action configuration and its saved action-context snapshot.
  Settings expose an absolute executable path, independent profile directory,
  provider/model and timeout. The profile supplies `config/opencode.json` in the
  source-reviewed v2.0.32 format; credentials stay in that trusted profile or its
  explicitly referenced environment variables, not new Tauri password fields.
- Copy only the selected provider/model into an application-owned session profile.
  Deny all tools and integrations with both permissions and policies. Disable
  project/Claude/plugin discovery through separate home/config/data/cache/state/
  temp/ProgramData roots and a clean child environment. This is not an OS sandbox.
- Spawn directly (never a shell), feed UTF-8 stdin, read bounded JSONL and stderr,
  and own the process tree with the existing Windows Job mechanism. Only a final
  `stop` step, stdout EOF and successful process exit permit committing an answer.
  Length may be an intermediate automatic continuation; a terminal length is not
  accepted. Preview text is discarded on failure/cancellation.
- SQLite separately stores the native OpenCode session ID, stable work directory
  and count of synchronized application messages. Follow-ups use native
  `--session ID --fork`: v2 rejects a missing parent with this combination, while
  failed attempts cannot mutate the last committed native parent. Send only
  messages not yet synchronized (including any unanswered user turns), not the
  entire history. Save the new fork ID and answer atomically. Regeneration starts
  a new application/native session. Never use `--continue`.
- Keep existing Pi protocol semantics and backend precedence intact. Reject an
  action configured with multiple direct backends; never fall back to API/MCP.

## Implementation and validation

1. Configuration, native-session persistence and backward-compatible migrations.
2. Independent OpenCode subprocess adapter and model-free protocol/cleanup fixture.
3. Action dispatch, settings, action/chat controls and saved-history routing.
4. Extend real Windows/WebView2 fixture acceptance for settings, Markdown,
   follow-up/history/fork, regeneration, stop/failure and no API/MCP fallback.
5. Run Rust tests/build, offline checks and UI acceptance; inspect screenshots of
   settings, narrow settings, output and restored conversation. Document exact
   manual provider/authentication gates without executing a real AI CLI from Amp.

Reference: [version-specific source review](2026-10-20-opencode-v2-spike.md) and
[manual acceptance](../opencode-spike.md). The `writing-plans` skill is unavailable
in this environment; this document records the implementation sequence directly.
