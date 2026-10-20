# Alpha.15 action execution visibility

Approved by the user's “proceed” after the proposed action-window design. Keep
alpha status; no beta, GitHub publication or t14 synchronization in this task.

Use the existing action window and stream events, not an embedded terminal or
new progress protocol. Alternatives considered: a spinner alone cannot explain
long tasks; full stdout/tool logs overwhelm the reading window and risk exposing
secrets. The chosen compact, collapsible view separates intent, observed events
and the final answer.

- Add optional editable `briefing` to actions and immutable action-context
  snapshots. It is display-only plain text, never appended to model/CLI prompts.
  Blank legacy values hide the section. Existing user actions remain unchanged.
- Under backend information show collapsible task instructions labelled as an
  expected workflow, not observed progress. For CLI actions show an execution
  disclosure, collapsed by default, with latest event in its summary and at most
  50 concise records in a bounded scroll area. Keep source/context controls and
  final Markdown reading view. No automatic window resize or animation.
- Header states follow request allocation/submission/completion events:
  preparing, running, stopping, completed, stopped or failed. A successful tool
  does not mean the task succeeded. Stop is only terminal after acknowledgement;
  completion racing Stop can still succeed. Timeout is failure, not completion.
- Pi/OpenCode tool names and safe status labels come from real events. Do not
  infer plans, percentages or elapsed-step counts from prose. Generic CLI only
  has lifecycle states, never invented tool steps. Do not retain raw tool IO,
  extension messages, stderr, selected text or error details in the execution log.
  Existing error alerts remain the place for actionable failure messages.
- Each new action, follow-up or regeneration resets transient records; hide/show
  retains them. Records are not stored/replayed as historical events. Saved task
  descriptions are snapshots; later edits affect new action sessions only.
- Verify real WebView2 settings persistence and clearing, display-only/snapshot
  behavior, ordered tool/final states, stopping/failure/timeout, stale-event
  isolation, bounded records and expanded/collapsed/narrow layouts using model-free
  fixtures. Run Rust and UI regressions; never execute actual AI CLIs.

Build local unsigned alpha.15 EXE/portable ZIP, update instructions and release
notes, inspect actual rendered captures and report the remaining real-service
acceptance gate before beta. Preserve existing Pi/OpenCode/MCP configurations.
