# Chat status and selected native OpenCode MCP

User approved the recommended direction: persistent backend/configured-model
and live-stage status above the composer; remove the decorative history-panel
header, preserving the sidebar toggle and Ctrl+B; use backend-owned resources,
not an application-MCP bridge or global-profile inheritance.

## Contract

- Reuse request-scoped progress/tool events for concise stage text and elapsed
  time. Keep the status row visible when idle, complete, stopped or failed.
  Configured models are labeled as such, not claimed as backend-confirmed.
  Unknown Pi/CLI models display backend-managed configuration. Profile snapshots
  remain authoritative; backend events may clarify the resolved model hint.
- OpenCode gains an explicit list of native MCP server names, empty by default.
  Read names only from the dedicated v2 profile for selection; never expose
  headers, environment values or secrets through discovery. Only selected servers
  are projected into new isolated sessions in tools mode. Missing, disabled or
  unsupported selections fail visibly. Old native sessions retain their generated
  configuration. Plugins/skills/global auth are not imported.
- v2.0.32 uses `mcp.servers` (local command array, remote URL), not v1 MCP shape.
  Keep integration wildcard deny, append exact `mcp:<name>` allows. Reject wildcard
  server names so a selection cannot broaden policy. Remote MCP requires explicit
  `oauth:false`; interactive OAuth and elicitation are not supported. Keep the
  existing request deadline and Stop/process-tree cleanup.
- Selected MCP environment references follow the existing explicit environment
  allowlist; runtime-control variables remain forbidden. Require absolute local
  executables and cwd; reject file interpolation rather than silently resolving
  relative files against a relocated profile.
- Exa stays the compatible default for built-in websearch, independently toggleable
  off for MCP-only search. This is not a claim of support for every search engine.

## Implementation and verification plan

1. Extend OpenCode configuration/projection and names-only discovery command;
   add native selection controls to the shared Profile/action backend editor.
2. Consolidate chat progress into the persistent composer status row, resolve
   model hints consistently and remove the sidebar decoration.
3. Extend existing model-free protocol fixtures and real WebView2 regression:
   selected versus unselected/disabled MCP, env/policy isolation, text mode,
   snapshot continuation, CLI fallback model, lifecycle status, sidebar toggle,
   settings round-trip and narrow widths. Inspect actual screenshots.
4. Run frontend build, Rust tests, release build and Windows UI regression.
   Record results honestly; no real AI CLI invocation, publishing or deployment.

Source contract checked against anomalyco/opencode tag v2.0.32:
`packages/schema/src/config/mcp.ts`, `packages/schema/src/mcp.ts`,
`packages/core/src/config/plugin/policy.ts`, `packages/core/src/managed-policy.ts`
and `packages/core/src/mcp/client.ts`. Policies are last-match-wins within the
generated document. Necessary internal plugins are not disabled by `plugins:[]`;
that setting merely imports no external plugin directives from the source.
