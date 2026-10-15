# Chat Profile and MCP execution — stage 1

Approved route: connect chat first and verify before action association or stdio.

Use Electron-compatible promptProfiles/defaultProfileId and mcpServerIds rather
than automatically exposing every enabled server or adding a second global tool
selection system. Add a Profiles category to the existing settings and a chat
profile selector with associated-server names. Preserve unknown profile fields
when saving. No profile means ordinary text chat. Selected profile is saved on
the session and restored with history; the request snapshots current settings.

Only chat uses profiles in this stage. Action requests remain unchanged. System
prompt, user template and model override follow the selected profile. Only linked,
enabled MCP servers supply tools; unavailable linked servers report errors.

Extend OpenAI-compatible SSE parsing to accumulate indexed tool-call fragments,
including arbitrary UTF-8/network boundaries. Route calls only through the tools
advertised for this request. Append assistant tool_calls and tool results to the
in-memory request history, then continue streaming, bounded to eight model rounds.
Show tool progress/errors in chat. Persist user and final assistant text only,
as Electron does; do not persist full tool IO or auto-replay tools on history open.

Reuse the existing HTTP MCP client, with bounded requests and cache invalidation
when server settings change. No new dependency, stdio, legacy SSE transport,
action-specific overrides, public release or remote production tool testing.

Verify with a local HTTP MCP + OpenAI fixture through the actual WebView2 UI:
association save/reload, selected/unselected/disabled servers, fragmented calls,
result-dependent final answers, errors/unknown tools/round limit, follow-up and
history association, and normal chat/action regression. Inspect rendered profile
settings, chat selection/progress and narrow layout. Package a local preview.
