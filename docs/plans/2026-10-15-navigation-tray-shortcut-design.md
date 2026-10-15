# Grouped settings and background access

Approved: implement and verify each stage before advancing; retain alpha.6.

1. Settings: three equal-level navigation items (AI endpoints, selection actions,
   MCP servers), showing one panel at a time. Use native details for collapsible
   entries, a persistent Save/feedback footer and horizontal tabs at narrow widths.
   Keep all form DOM/drafts alive across category and chat switching.
2. Action: right-click hides the existing window unless the target is editable or
   text is selected. Do not destroy its answer/session or change copy/paste menus.
3. Background access: a tray left-click restores the existing chat window and
   switches to chat; right-click menu offers Open chat, Settings and Exit. Closing
   chat hides it to the tray; normal minimize is unchanged. Tray creation must
   succeed before changing close behavior. Explicit Exit terminates the process.
4. Register the existing config's chatHotkey, defaulting to
   CommandOrControl+Shift+Space on Windows. Empty means disabled. Read-only here;
   do not overwrite disk-side chatHotkey during settings saves. The hotkey restores
   chat without toggling/hiding, quoting a selection or sending a message. Show
   registration errors in chat instead of silently ignoring conflicts.

Verify actual navigation, edits, save/error, narrow layout and screenshots; then
right-click exceptions and reopening; then native tray click/menu/exit, hotkey
restore from hidden/minimized/settings, conflict/invalid/disabled shortcuts and
background Ctrl selection. Use isolated app data and test instances only. Package
alpha.7 locally after final real-stack checks. No autostart or public release.
