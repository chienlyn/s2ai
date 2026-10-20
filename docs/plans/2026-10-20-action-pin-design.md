# Action window pin toggle

The user approved a title-bar pin control for always-on-top, not a movement lock
or a persistent window. Inspection confirms only the toolbar is currently
always-on-top; the action window starts unpinned. Preserve that default.

Use a scoped Rust command to set only the existing action window's native
always-on-top flag. Do not grant every webview general window-management rights.
The monochrome outline pin sits beside Close; a tinted background and filled pin
indicate pinned state. Chinese tooltip/accessibility names switch between 置顶
and 取消置顶, with `aria-pressed`. Update UI state only after native success;
report errors through the existing error area and prevent concurrent clicks.

Keep the native window and frontend state across hide/show, new actions and
regeneration. Restart resets to unpinned. Dragging, right-click hide, close,
hotkeys and active generation remain unchanged. No preference or new shortcut.

Alternatives rejected: a position lock has different semantics; persistent
preferences add settings without a demonstrated need. No visual exploration is
needed for this already-chosen small control using established icon styling.

Implementation: add the action-only command and icon, extend existing real
WebView2 tests to assert Windows WS_EX_TOPMOST as well as accessible/UI state,
test hide/show/action changes and click races, and inspect normal/pinned/narrow
captures. Build the Windows EXE and run model-free regressions. Do not publish.
The writing-plans skill is unavailable; this document records the plan directly.
