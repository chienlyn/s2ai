# Alpha.17: profile-owned chat backends and minimal message actions

User approved the scope and requested documentation updates after each completed
phase. Local unsigned alpha.17 only; no remote publishing or t14 synchronization.

## Phase 1 — profile execution

Profiles gain optional Pi/OpenCode/custom CLI settings and ordered action IDs.
Reuse the existing backend editor/discovery and dispatchers. Native profiles use
their own tools/resources, never the application's MCP associations. No new MCP
bridge or skill-folder implementation. API profiles keep application MCP tools.
Snapshot profile backend, prompts, model override and action associations on the
first send; follow-up and reopened history use that snapshot. Selecting a profile
in chat starts a new conversation. Provider endpoint/authentication remain managed
by application configuration rather than copying credentials into history.

## Phase 2 — message actions

No new persistent chat toolbar controls. Right-click a message to process its
selected text, or the whole message when there is no selection. Show only enabled
non-browser actions linked by the effective profile, in profile order. No copy,
configuration shortcut, empty menu or hardcoded translate/explain entries. Input
fields retain the native edit menu. Standalone action windows use the default
profile's action availability unless their execution carries a profile snapshot.

Reuse action definitions and render selected text as untrusted data. The API
profile is the default backend/resources for unbound actions; an action's explicit
Pi/OpenCode/CLI/direct-MCP backend wins and must be identified on the result.
Run each message action as a separate saved session/request, never append its
prompt/answer to the parent backend's conversation. Display a compact inline
task card with Markdown output, minimal status and Stop while active. Child tasks
remain separately available in history. Do not open the floating action window.

## Phase 3 — optional selection copy

Two independent global interaction preferences, default false: auto-copy message
selection in chat and action. Only trusted user pointer/keyboard selection endings
inside message content count; no input/settings selection, simulated Ctrl+C,
focus changes, selection clearing or automatic-copy notifications. Message
context menus take precedence over action-window right-click close. Close remains
limited to blank background and existing pin/selection safeguards.

## Verification / delivery

Use model-free CLI/MCP/API fixtures and real WebView2, not installed AI CLIs.
Cover profile save/clear, routing with no API, snapshot/history, Stop and native
continuation; menu association/target scope, child isolation, selection-copy
preferences and native input menus. Inspect default/narrow/menu/inline-task UI.
Update implementation/acceptance notes after each phase, then build and package
a local alpha.17 portable with dirty-source provenance and honest live-test limits.
