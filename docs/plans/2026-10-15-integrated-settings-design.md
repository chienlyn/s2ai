# Settings inside the chat window

Approved after alpha.5 passed: use full-page settings inside the chat window,
not a modal, narrow sidebar or another native window. Keep the action floating
window. Remove the settings native builder, close interception and capability.

Keep the chat DOM and its session, draft and event listeners alive while hidden.
Record and restore its scroll position. Show a clear Return to chat button and
restore keyboard focus on return. Generation continues while settings is open.

Reuse settings.html as a same-origin iframe inside the chat WebView, loaded once
on first use. It calls the parent's existing Tauri IPC; no extra WebView/native
window is created. Retain unsaved form edits and settings scroll across switching.
Keep the existing save/merge behavior and show load/save errors in the form.
The diagnostic show_settings command now focuses chat and opens its settings page.

Verify there are four native windows and only chat in Explorer's taskbar.
Test switching during a live stream, chat draft/session/scroll preservation,
unsaved settings preservation, save success/hot reload and failure without losing
edits. Inspect normal/narrow/error screenshots and package alpha.6 locally.
