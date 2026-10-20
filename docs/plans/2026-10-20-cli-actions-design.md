# Alpha.14: opt-in OpenCode tools and configurable CLI

Approved scope: preserve existing Pi and OpenCode installations/configurations;
do not bundle/install either CLI. Add a per-action OpenCode tools switch (default
off), plus a generic CLI backend and a disabled example action. Existing actions
keep their current permissions. No publication or t14 synchronization.

OpenCode tools mode permits built-in tools using v2.0.32 permissions/policies,
while external integrations/plugins remain denied. Keep isolated config/work
directories, native forks, Stop and completion proof. Deny question and
external_directory permission requests; shell access is still not an OS sandbox.
Show tool name/status, never treat tool IO as the final assistant answer. Accept
completed/error tool results, then require a settled final text answer; final
native proof may contain terminal tool blocks only in tools mode. Warn clearly
that tools can execute commands/read/write/network without per-call approval.

Generic CLI configuration: absolute trusted launcher (.exe/.js/.mjs), optional
Node path, argv as a JSON string array, optional absolute working directory, and
1–600 second timeout. No command-string splitting, shell runner or prompt argv
substitution. The first task is UTF-8 stdin; follow-ups send labeled JSON history
ending with the latest user message. Close stdin, stream strict UTF-8 stdout,
and accept only EOF + exit zero + nonempty bounded text. Drain/discard bounded
stderr diagnostics without disclosing it. Stop/timeout closes the owned Windows
Job tree. A configured launcher has the user's privileges, inherited environment
and local CLI profile; it is trusted executable input, not a sandbox. Unsupported
interactive/TTY or JSON-only CLIs need their own adapter and are not promised.

Persist backend config in ActionContext snapshots, keep existing sessions routed
to their saved backend, and include the backend in stop/error/UI flows. A disabled
example is available on fresh configs and via an explicit Settings example button
for existing configs; do not modify the user's stored actions automatically.
Backend switches clear old optional configs. Preserve unrelated settings.

Use model-free public adapter and real WebView2 tests for argv/stdin boundaries,
UTF-8, final-output/history routing, failures, Stop/process-tree cleanup and
OpenCode tool rounds/default-deny behavior. Inspect rendered normal/narrow
settings and tool status. Real AI CLIs are never executed by Amp or its workers.
Update alpha.14 notes, build and verify the portable package and checksums.
