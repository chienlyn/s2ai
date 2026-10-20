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
