# Pi research actions and Perplexity Search — alpha.12

Approved: keep existing text-only Pi actions restricted; add opt-in research
mode with user tools/extensions/MCP/skills, plus 综合调研 and 主题综述 actions
referencing the existing user .pi/agent directory without copying credentials
or editing Pi settings. No actual agent/model CLI execution by Amp. Verify with
model-free subprocess fixtures and real Tauri/WebView2 UI regression.

PiConfig gains a default-false research flag. Text mode retains prior flags.
Research uses append-system-prompt, suppresses project discovery/trust and TUI
themes, but enables user tools/packages/extensions/MCP/skills. Each request gets
a separate app-owned working directory. The directory is not a sandbox; tools
can access the user's files, network and credentials. RPC toolUse messages are
intermediate, tool status events are displayed, extension notices are shown,
unsupported dialogs receive cancellation (never automatic consent). Wait for
agent_settled and the final assistant text, not agent_end or task receipts.
Generic detached background-work completion cannot be guaranteed: prompts must
require synchronous completion of delegated work and state any uncompleted work.
Stop/timeout/exit close the Windows Job process tree. Retain working artifacts.

Settings exposes mode and warnings; Action and reopened history identify research
versus text-only mode. Preserve routing/mode snapshots and API/MCP behavior. Fix
backend de-selection persistence so a saved null Pi config really clears it.

Additional request: remove Copy from default and current actions (answer-copy
remains). Existing Search is browser-based; switch its default/current URL to
Perplexity web search, sending an editable concise-overview prompt plus selected
text, safely URL-encoded. It remains a browser action, not an API/MCP call. Generic
custom HTTP search links remain supported. Users edit Search's prompt in Settings.

Deliver local alpha.12 release/portable build and update current APPDATA config
after backing it up, preserving unrelated entries and secrets. No GitHub release,
push, tag, t14 sync, real-model call or opening a live Perplexity query is included.
