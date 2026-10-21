# Alpha.18 implementation (2026-10-20)

## Implemented

- Chat-initiated right-click message actions now hand off to the dedicated
  action window instead of rendering an inline task card in chat. A new
  `run_message_action` command reuses `prepare_message_action` payload building
  (validated selection context, linked enabled non-browser actions, effective
  profile precedence, explicit-backend-wins), then shows/focuses the action
  window and broadcasts the existing `action-init` event. `message-actions.js`
  checks the mounted window kind: `chat` invokes `run_message_action`;
  `action` keeps the existing inline child-task cards. The task remains an
  independent child session; the parent chat is never mutated, and children
  restore with the parent's history as before.
- A `Progress` stream event (`{ stage: string }`) was added to `StreamEvent`.
  `cli.rs` emits bounded stage heartbeats around custom CLI execution —
  launched, prompt written, waiting for output, and bytes-received updates
  throttled to roughly one every two seconds. Stderr stays private; stages
  carry no tool arguments, retrieval bodies or backend payloads.
- Both windows surface live phases derived from existing execution events.
  The chat window shows a dynamic stage bar under the composer (preparing,
  retrieval, waiting for backend, tool execution, streaming, finishing,
  stopping, completed, failed) with elapsed time updated on a timer. The
  action window header gains a `#stage` line with the same phases alongside
  its existing status, execution records and briefing panels.
- Session history is hidden by default. `.side` mounts hidden with a
  `[hidden]` display rule, and the `open-chat` event (global shortcut and
  tray activation) explicitly collapses it again so activation never
  re-exposes the panel. The history toggle still expands it on demand.
- The 新建会话 button moved from the sidebar header into the main chat top
  bar beside Profile/settings, keeping its icon, accessible label/title and
  disabled-while-busy behavior. The sidebar header now only holds the title
  and history toggle.
- `chat_send` completion broadcasts a `session-changed` event; the chat
  window refreshes its history list on that event so action-window child
  sessions appear without a manual reload.

## Frontend IPC/schema contract

All object fields and IPC arguments use camelCase.

```ts
// Added to StreamEvent (existing variants unchanged):
{ type: 'progress', stage: string }

// New command; same payload contract as prepare_message_action, plus
// action-window show/focus and the action-init broadcast:
invoke('run_message_action', {
  sessionId: string | null,
  profileId: string | null,
  actionId: string,
  selectedText: string
}): Promise<void>;

// New broadcast after every chat_send settle (empty payload; listeners
// simply reload their session list):
listen('session-changed', () => reloadSessions());
```

`action-init` retains its alpha.17 payload: `{ name, message, actionContext }`.
The action window allocates a **new** session ID and calls `chat_send` with
`source: 'action'`; parent session IDs are never reused.

## Verification and limits

Executed `cargo test` in `src-tauri`: **15 passed, 0 failed, 3 ignored**. The
ignored tests are the existing interactive WPF/Word/clipboard desktop fixtures.
A new unit test pins the `run_message_action`/`action-init` payload contract
(name, message, actionContext fields, parent association, selected text).

Release build and the full real Windows/WebView2 regression
(`scripts/test-ui.cjs`) passed on alpha.18. The run exercises hidden-sidebar
startup/Ctrl+B/hotkey/tray states, the moved 新建会话 control, chat-dispatched
message actions completing/stopping inside the action window with parent
isolation and inline restoration, live CLI progress stages, and all existing
backend/fixture/accessibility checks.

Two defects were found during desktop verification and fixed in this iteration:

- `#progress { display:flex }` overrode the `hidden` attribute, so the idle
  stage bar rendered on startup. Added `#progress[hidden] { display:none }`
  and a computed-display startup assertion.
- `scrollIntoView` + `contextmenu` in the same tick could close a freshly
  opened message menu: scroll/resize events dispatch asynchronously, so the
  captured window listeners ran after the menu appeared. Listeners now ignore
  events within a 250 ms grace after opening.

One earlier run hit the known native-drag probe timeout (`outerPosition`
evaluate); the unchanged check passed on the following complete run. No claim
of eliminating desktop timing flakes.

No installed AI/model CLI was invoked and no live provider success is claimed.

## Frontend phase

`dist/chat.html`: hidden-by-default sidebar with `[hidden]` styling; `open-chat`
collapses history; new-session button in the top bar; dynamic stage bar driven
by `ai-event` (request-scoped), with elapsed-time ticker; message actions no
longer mount inline cards — right-click in chat dispatches to the action
window, while right-click inside the action window keeps inline child cards.

`dist/action.html`: `#stage` header line shows the same live phases; pressing
Stop shows a stopping stage before cancellation resolves; existing status,
briefing, retrieval and bounded execution-log panels are unchanged.

`dist/message-actions.js`: window-kind branching for dispatch vs inline card;
`progress` events update the visible stage without leaking diagnostics.

`scripts/test-ui.cjs`: startup/tray/hotkey checks now assert hidden history;
new-session control is located in the main chat header; alpha.17 message-action
checks were rewritten so chat-initiated actions are verified in the action
window, including live stage visibility while fixture CLI output is pending.

Source JS syntax checks, npm build, Rust tests and `git diff --check` passed
alongside the WebView2 regression.

Local unsigned portable output was generated under `.amp/in/artifacts/alpha18/`
(EXE `84ded17b…`, ZIP `421fd9c4…`). The packaged EXE matches the tested release
binary and reports `0.3.0-alpha.18`; the ZIP contains only the executable,
launcher, portable README, BUILD provenance and browser extension — no
credentials, settings or history.
