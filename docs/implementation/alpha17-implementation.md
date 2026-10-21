# Alpha.17 implementation (2026-10-20)

## Implemented

- Profiles now own optional Pi/OpenCode/custom CLI configuration and ordered
  `actionIds`; there is no profile direct-MCP backend. Backend discovery retains
  action-first precedence and also considers profiles.
- Settings persist `autoCopyChatSelection` and `autoCopyActionSelection` (both
  default false), profile backend removal, and profile action associations while
  preserving unowned disk configuration.
- Normal chat freezes `profileSnapshot` on first send, including an empty-ID
  snapshot when no profile exists. Subsequent sends use the stored snapshot;
  `profileId` stays stable. API provider endpoint/authentication remain global.
  Older sessions without a snapshot acquire one on their next send.
- Ordinary profile native/CLI requests do not require an API provider. Profile
  system text is delivered as a system-role history entry, never a fake user
  task. OpenCode synchronization offsets are translated around that transient
  history entry, so persisted offsets still count saved messages only.
- All backends, including API requests and prerequisite retrieval, reserve their
  own session/request slot. `stop_pi` also cancels API work without cancelling
  other sessions. Native dispatchers retain their existing cancellation/cleanup.
- Message actions prepare a selected-text-only task without opening a window,
  capturing selection/context, or appending to the parent. Explicit action
  backends win; unbound actions inherit the effective profile backend and, when
  they have no MCP associations, profile MCP IDs. Native dispatch bypasses the
  application's MCP resources. Action-owned configuration is retained separately
  as `actionSnapshot`; inherited execution fields do not overwrite it.
- Legacy `run_action` retains standalone routing with `profile: None` (omitted
  in JSON), rather than accidentally inheriting the default profile backend.

## Frontend IPC/schema contract

All object fields and IPC arguments use camelCase.

```ts
// Added to PromptProfile (existing fields remain unchanged):
pi?: PiConfig;
opencode?: OpenCodeConfig;
cli?: CliConfig;
actionIds: string[]; // ordered, defaults to []

// Added to AppConfig:
autoCopyChatSelection: boolean; // defaults false
autoCopyActionSelection: boolean; // defaults false

// Added optional ActionContext fields (missing = None):
actionId?: string;
actionName?: string;
parentSessionId?: string;
profile?: PromptProfile;
actionSnapshot?: ActionItem;

// Added to get_session / child session results:
profileSnapshot: PromptProfile | null;

invoke('prepare_message_action', {
  sessionId: string | null,
  profileId: string | null,
  actionId: string,
  selectedText: string
}): Promise<{ name: string; message: string; actionContext: ActionContext }>;

invoke('get_message_tasks', {
  sessionId: string
}): Promise<SessionWithMessages[]>;
```

Effective profile precedence: parent `profileSnapshot`, then parent
`actionContext.profile`, then selected/default/first profile. An explicitly
supplied nonexistent parent ID is an error. Only enabled non-browser actions
linked in that profile's `actionIds` are accepted. Empty snapshots freeze the
absence of a profile; their action list is empty.

Frontend execution: allocate a **new** session ID, then call existing `chat_send`
with `source: 'action'`, the returned `message` and `actionContext`, and a unique
request ID. Never reuse the parent's session ID. The profile user template is
not applied to this action task; system/model settings still apply. Existing
chat sessions keep `source: 'chat'` even if a caller supplies another source.
Children are saved independently and restored by `context.parentSessionId`, in
creation order. They are not cascade-deleted with their parent.

## Verification and limits

Executed `cargo test --manifest-path src-tauri\Cargo.toml -- --test-threads=1`:
**14 passed, 0 failed, 3 ignored** (37.90 seconds test execution). The ignored
tests are the existing interactive WPF/Word/clipboard desktop fixtures.
`git diff --check` on the owned files also passed.

Tests cover write-once snapshots/empty snapshots/stable profile IDs, independent
child association and restore without parent mutation, linked/disabled action
validation, selection-only rendering, explicit-backend precedence, legacy
context isolation, settings backend clearing/preferences, profile discovery,
and existing model-free native/CLI/MCP process fixtures.

No installed AI/model CLI was invoked and no live provider success is claimed.
Desktop/WebView2 menus, selection copy, UI task restoration, and full IPC API
Stop integration still require the frontend acceptance pass. The existing Pi
research-mode policy and native backend implementations were not changed.

## Frontend phase

Implemented Profile backend/resource/action groups, ordered associations, and a
General section with independent default-off selection-copy preferences. Chat
keeps its icon Profile picker; changing Profile creates a new conversation.
Saved conversations display and use their frozen Profile snapshot.

Both message views share a filtered right-click action menu: selected text or
the whole message, no Copy/configuration entries and no empty menu. Results are
separate child sessions rendered inline with Stop and collapsed execution logs.
Chat history restores children without replaying transient logs. Parent messages
and native continuations remain separate. New external actions cancel/finish a
running child before replacing the action view. Only blank action background
retains right-click-to-hide; inputs keep their native editing menu.

## Final desktop acceptance

Release build and full real Windows/WebView2 regression passed on alpha.17.
The last run also verifies trusted pointer selection in both windows, independent
copy switches, keyboard-extended selection, synthetic/input selection rejection,
Profile snapshots and all three fixture CLI backends, selected/whole-message
child routing, no parent mutation, Stop clearing preview/persistence, restore,
and replacement of an active action child before clearing its view. Native
tray/hotkeys/drag/pin and existing Markdown/MCP/error regressions passed.

Screenshots under `.amp/in/artifacts/0.3.0-alpha.17-ui/` were inspected for the
chat default/menu, inline complete/stopped/restored states, expanded Profile
resources/actions, General preferences and narrow action/settings layouts.
Initial off-screen task-card captures were replaced by scrolled complete views.
An earlier native drag probe timed out once; the same unchanged drag check passed
on the subsequent complete runs. No claim of eliminating desktop timing flakes.

Source JS syntax checks, npm build, Rust tests (14 passed / 3 ignored), release
build and `git diff --check` passed. Fixtures are model-free and use disposable
APPDATA; clipboard is backed up/restored. Installed AI CLIs were not invoked.
Live provider authentication, tool access and long-task acceptance remain manual.

Local unsigned portable output was generated under `.amp/in/artifacts/alpha17/`.
The packaged EXE matches the tested release binary byte-for-byte and reports
`0.3.0-alpha.17`. ZIP entries contain only EXE, launcher, portable README,
BUILD provenance and browser extension: no credentials, settings or history.
BUILD.txt explicitly identifies the uncommitted working-tree source, not the
base design revision alone.

- EXE SHA256: `52472c244fa7c3e0fcc75ad82f254746566cf03e5a6d0e43fee6b4037fe841e6`
- ZIP SHA256: `4d2a332d96008422e7f9a0945245be6040897a6b18a4f65cb50330e0d92a7508`

Source edits remain uncommitted (apart from the prior design commit), not
pushed, tagged, published or synced to t14. No beta/stability claim is made.
