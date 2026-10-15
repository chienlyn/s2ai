# Single taskbar entry

The user approved the smallest first stage, not a full single-window rewrite:
keep chat as the sole taskbar entry; keep settings and action as independent
windows with skip-taskbar enabled; explicitly exclude hidden diagnostics.
The toolbar already skips the taskbar. Do not change selection or AI behavior.

Settings stays accessible from chat's existing Settings button. Add a chat
header entry to return to the current action answer after its window is closed
or covered; reopening must not regenerate or allocate a session. Show that entry
only after an action is initialized in this app run. Closing chat still exits.

Verify Explorer's actual taskbar buttons via Windows UI Automation, matching
native window handles to the test process. tao uses ITaskbarList.DeleteTab rather
than WS_EX_TOOLWINDOW, so extended styles are not evidence of exclusion. Check
both startup and when settings and action are visible. Exercise hide/reopen of settings
and action, confirm existing answer/session unchanged, rerun desktop regression,
inspect screenshots, and produce a distinctly versioned local portable package.
Leave settings-in-main-window integration for a later stage.
