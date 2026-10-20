# Repair local Magpie authentication and OpenCode completion (alpha.13)

The user requests fixing the reported errors before any alpha.14 iteration.
Read-only /v1/models checks prove the application's old Magpie credential returns
401, while the local Pi and independent OpenCode credentials return 200 and list
devin/swe-2. Back up app config and synchronize only the application's Magpie key
from the authorized local Pi reference. Do not change the router service.

The two reported OpenCode requests have persisted assistant finish=stop and final
idle outcome=succeeded. OpenCode 2.0.32's CLI reconciliation may omit step_finish;
the current adapter incorrectly requires that event. Keep the existing explicit
stop path. After clean stdout EOF and exit zero, if the finish event is absent,
read the existing native SQLite database read-only and require the exact session
and latest assistant message, finish=stop, completed timestamp, matching final
text, no tool parts/error, and a subsequent final idle outcome=succeeded.
Missing/mismatched/incomplete records still fail. Explicit non-stop finish,
invalid JSON, errors, tools, cancellation, timeout and nonzero exit remain errors.

This is narrower than trusting any text plus exit zero, and avoids an API backend
rewrite. Add model-free fixture regressions for omitted-finish success and failed,
stale, wrong-session/message, mismatched-text and tool-bearing projections. Validate
against the user's existing failed native records without reading answer content
into logs. Run Rust and WebView2 regressions, rebuild an alpha.13 repair portable
package, and do not publish or run real model CLIs. No version increment.
