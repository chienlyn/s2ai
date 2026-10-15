# Select2AI portable preview — Windows x64

1. Extract the **entire ZIP** to a writable folder, not the ZIP preview.
2. Close other Praxis / Select2AI instances to avoid hotkey and port conflicts.
3. Double-click **Start-Select2AI.cmd** to open chat directly; the prototype
   diagnostic window stays hidden. No app installation or admin rights.
4. Open Settings and configure your OpenAI-compatible base URL, model and API key.
5. Select text in another app, hold Ctrl for at least 350 ms, and choose an action.
   Chat and action answers display Markdown in a light reading view.

The chat header has a gear icon for Settings. Closing the chat window exits this build
and stops its background hooks; it does not leave an invisible tray process.
Only chat appears in the taskbar. The gear opens Settings inside the chat window;
use **返回聊天** to return without losing the conversation, draft or reading position.
Generation continues while Settings is open; unsaved form edits survive switching.
Settings changes take effect when saved. There is no separate settings window.
Action answers remain floating windows without taskbar entries. After using an action, the chat
header shows a text speech-bubble icon (**划词回答**) to reopen its current answer
without generating again.
Closing the action window hides it; reopen it from the chat header.
Inputs start blank, with no placeholder. Enter sends; Shift+Enter inserts a newline.
Buttons use icons: paper plane (Send), overlapping sheets (Copy), circular arrow
(Regenerate), gear (Settings), text speech bubble (Action answer) and bookmark
(Save to Obsidian). Hover for Chinese labels; the same names are exposed to assistive technology.

## Data isolation

Always use the launcher. It stores configuration/history in `data\Select2AI`
and the WebView2 profile in `data\webview` beside the executable. The archive
contains no user configuration, credentials or history. The generated data
directory can contain secrets and private conversations; do not redistribute it.
Launching the EXE directly uses the normal Windows APPDATA shared with Electron.
Back up wanted data before deleting the extracted folder.

## Optional browser context

In Chrome's extensions page, enable Developer mode, choose **Load unpacked**,
select the included `extension` folder, then reload the source page. The
companion has broad webpage access: enable it only if needed and remove it
after testing. Closing Select2AI does not remove the browser extension.
The bridge listens on `127.0.0.1:9527`; the diagnostic window reports conflicts.
Do not run the Electron bridge on the same port. Word context requires Microsoft
Word; other native apps must expose UIA TextPattern. Missing context falls back
to selected text.

## Requirements and limitations

- Windows x64 with Microsoft Edge WebView2 Runtime (normally present on Windows
  10/11). WebView2 is not bundled; machines without it need that prerequisite.
- No Rust, Node.js or Tauri CLI is needed to run this package.
- This is an unsigned prerelease, not a production installer.
- This is the **main-branch Electron-parity track**, not the older master-branch
  native mouse-gesture/tray experiment. Its tray/single-instance and mouse-only
  activation features are not included in this build.
- Profiles, AI tool execution through MCP and full Obsidian parity remain open.
- Automated verification uses isolated app data and a local AI fixture. Real
  Chrome extension and Word context requests, Word COM and WPF UIA were tested.
  Physical Ctrl-hold acquisition still needs manual desktop testing.

See `BUILD.txt` for the source revision, version and executable SHA256.

If the Ctrl-hold menu does not appear, close other Select2AI/Praxis instances and
test selected text in a normal, non-elevated source window. Inspect
`data\Select2AI\debug.log` for hold, selection and toolbar messages. Do not start
multiple copies while troubleshooting; they share global input and the bridge port.
