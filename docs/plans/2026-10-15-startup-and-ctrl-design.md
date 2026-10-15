# Direct chat startup and Ctrl-hold repair

Approved startup choice: show the existing chat window immediately and keep the
existing diagnostic page loaded but hidden. Preserve its hook initialization and
selection-to-toolbar listener; do not remove the page or redesign the UI.

Investigate the reported missing Ctrl-hold menu separately. Current code filters
injected Ctrl key-down but forwards injected Ctrl key-up from simulated Ctrl+C.
Verify this boundary before changing it, then ignore injected keyboard events
without weakening the physical-only trigger or its shortcut/mouse cancellation.
Two old instances are currently running; do not terminate them or overwrite their
executables without permission. Their interference is a possible additional cause.

Validation: reproduce injected-release forwarding with a regression test; rerun
after the fix, and test genuine-event controls. In a disposable WebView2 instance,
assert chat visible/diagnostics hidden on launch, hook initialized, and selection
events still display the toolbar. Inspect startup and toolbar screenshots, rerun
the existing full desktop suite and package a fresh portable version. Do not call
synthetic boundary tests proof that the user's physical keyboard is fixed.
