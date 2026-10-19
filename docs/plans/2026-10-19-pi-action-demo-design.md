# Pi action backend demonstration — alpha.11

Approved scope: selection actions may choose the existing AI backend or Pi RPC.
Existing actions remain unchanged. Reuse Action rendering, copy, regeneration,
follow-up and SQLite history. No terminal window, arbitrary shell commands,
automatic installation, publication or real model CLI calls by Amp.

Add Pi launcher configuration (absolute .js/.mjs entry or native .exe, Node
executable for JavaScript entries, optional provider/model and dedicated Pi agent
directory). Credentials remain in Pi's dedicated directory; the application does
not copy keys. Disable tools, extensions, skills, templates, MCP and project
context discovery, supply a fixed system prompt, and use an empty app-owned
working directory. This reduces ambient capabilities; it is not an OS sandbox.

Each generation owns a short-lived RPC subprocess with no Pi session file.
Send the application's saved text transcript as explicitly labeled conversation
context in the prompt; SQLite remains the history authority. Persist the selected
backend/configuration with action context so follow-up and history continuation
do not silently switch to the API. Regeneration creates a fresh application
session. Pi actions do not use application MCP associations in this demo.

Read bounded UTF-8 JSONL stdout separately from bounded stderr. Correlate prompt
response IDs, stream text deltas, and use the final assistant message as the
authoritative saved answer. A successful prompt response is only acceptance;
wait for agent_settled, reject model error/aborted stop reasons, timeout, malformed
protocol, unexpected exit, tool execution and unsupported extension UI requests.
Child-process cleanup must run for every outcome. Stop sends abort then terminates
the owned process if necessary; hiding a window never cancels. Only one request
per session runs at a time, with request IDs isolating events across windows.

Settings exposes backend selection and Pi fields on the action, with warnings.
Action and reopened action history show Pi identity and offer Stop while busy.
Ordinary API/MCP actions retain their existing behavior and UI.

Verification: Rust protocol/process tests with a local non-AI fixture; actual
WebView2 settings, stream, follow-up/history/regeneration, cancel, timeout, startup
and process errors, plus existing API/MCP regression. Inspect affected UI states
and narrow settings. Real Pi/model validation is explicitly left to the user.
Deliver a fresh local alpha.11 portable package; alpha.10 remains untouched.
