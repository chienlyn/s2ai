# Alpha.23 — Profile selection in settings

Approved: remove the dedicated chat Profile icon and place immediately visible
Profile choices at the top of settings. Settings → choose is two clicks;
choosing starts a fresh chat and returns to it without Save or tab navigation.
Existing historical sessions retain their frozen backend/Profile snapshots.

The settings view belongs to chat.html and already embeds a persistent settings
iframe. Put quick choices above that iframe, using saved chat configuration,
not the iframe's unsaved draft. Keep management in the Profiles tab. Switching
does not change the saved default Profile or persist other configuration.
The hidden internal select remains the current Profile state used by existing
chat/backend/action contracts; remove the old icon, popover, positioning and
popover-specific keyboard code rather than leaving dead UI.

Disable choices during generation, message actions and an in-flight switch.
Allow starting a new chat from a saved action session without changing that
session. Provide a normal-chat choice if there are no saved Profiles, and omit
deleted Profiles from the available choices. Buttons wrap on narrow screens,
with bounded scrolling for many choices, accessible names/pressed state and
keyboard focus returning to the composer after a successful choice.

Implementation: update chat.html at the owning boundary, extend the existing
WebView2 regression for two-click navigation, drafts, busy states, history,
empty/removed Profiles and narrow layout, and replace old popover tests.
Increment local preview to alpha.23 and update current docs. Build frontend,
run Rust and actual WebView2 checks, inspect screenshots and package a separate
unsigned portable ZIP. Do not restart live user processes, change credentials,
push, merge or publish. Existing uncommitted work stays intact.

## Verification and local delivery

Implemented in chat.html without adding a new backend command or writing
configuration when choosing a Profile. Removed old popover code and replaced
its existing WebView2 tests rather than retaining compatibility UI.

- `npm run build`: passed.
- `cargo test --manifest-path src-tauri/Cargo.toml`: 21 passed, 0 failed,
  3 opt-in desktop tests ignored (`alpha23-rust.log`).
- `cargo build --release --manifest-path src-tauri/Cargo.toml`: passed
  (`alpha23-build.log`); EXE version 0.3.0-alpha.23.
- Full WebView2 run with `TAURI_TEST_HOTKEY=Control+Shift+F11` exited 0
  (`alpha23-ui-package.log`). Model-free fixtures only, disposable APPDATA,
  no live credentials or AI CLIs. Existing native-helper CLIXML progress output
  remains; cmd redirection preserves the raw test output.
- Verified two clicks return to a fresh chat and focus the composer; native
  Enter activation; byte-identical saved config before/after choosing; retained
  unsaved form field; unchanged historical messages; disabled choices cannot
  change an active request; no deleted choices; normal-chat fallback; bounded
  long/many names and no narrow-page horizontal overflow. Existing artifact,
  backend/action/settings/history/tray regressions passed unchanged in behavior.
- First keyboard test omitted the text portion of the CDP Enter event and
  timed out. Supplying the complete event, as other tests already do, resolved
  it without application changes; subsequent full runs passed.
- Six screenshots under `0.3.0-alpha.23-ui/` inspected: `chat-icons-default`,
  `settings-profile-quick`, `settings-profile-quick-narrow`,
  `settings-profile-quick-busy`, `settings-profile-quick-many`,
  `settings-profile-quick-empty`. The embedded form keeps its own scroll state;
  content below the viewport remains reachable by scrolling.
- Packaged `.amp/in/artifacts/alpha23/Select2AI-0.3.0-alpha.23-windows-x64-portable.zip`
  (7,795,251 bytes). Seven archive entries checked; no user config/history;
  copied EXE hash and packaged README/version match.
  ZIP SHA256: `62cfb79a49ec71af9baeb9e8402fa7b9e425292591817df8e1fc3930574c6a33`.

Design was committed locally before implementation. Implementation/docs remain
uncommitted alongside earlier iterations; the package is not reproducible from
HEAD alone. No push, merge, publication or live-process restart performed.
