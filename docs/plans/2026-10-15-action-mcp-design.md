# Action MCP association and prerequisite retrieval

Approved: each AI selection action directly selects existing MCP servers,
independent of chat Profiles. Default is model-decided tool use; optional
prerequisite retrieval executes one explicitly selected linked tool before any
answer request. Prompt-only coercion and forcing any arbitrary tool do not
provide the required guarantee.

Settings adds server checkboxes, mode, retrieval server/tool discovery and JSON
arguments. Replace {{text}} in JSON string values with the original selection,
not by editing raw JSON. Users choose trusted tools; tool results go to the AI
provider. Copy and URL search actions do not offer these options.

Backend captures action association, retrieval configuration and original text
at invocation and persists this noncredential metadata with the session.
Follow-up (including history opened in chat) and regeneration retain that action
configuration; prerequisite retrieval runs again against the original selection.
Server connection settings are snapshotted per request, not stored in history.
Deleting/disabling a linked server fails visibly. Regeneration retains the
original prompt/context and opens a new session as before.

Prerequisite retrieval must finish before the model request. RPC/isError and
application-level failures stop generation. Unified Search's success=false,
priority=NONE, hit_count=0 and empty results represents zero hits, not failure.
Bound retrieved data sent to the model and label it as untrusted reference data.
Show associated servers, tool progress and an expandable source/result panel
using textContent. Keep normal chat and the existing eight-round tool loop.

Verify through actual WebView2 with local MCP/AI fixtures: saved settings,
on-demand tool use, retrieval-before-answer, parameter escaping, result-dependent
answers, zero hits, failures that prevent AI requests, unlinked tools, follow-up,
history and regeneration snapshots. Inspect normal/narrow settings and action
progress/result/error views. Then build and test a fresh local portable preview.
No stdio, startup-service changes, external model requests, push or release.
