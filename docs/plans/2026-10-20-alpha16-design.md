# Alpha.16: headless search, local backend defaults and chat icons

Approved by the user in the current thread. Build a local alpha.16 portable;
no GitHub publishing or t14 synchronization is authorized for this iteration.

## OpenCode search decision

OpenCode 2.0.32 cancels non-question forms in noninteractive mode and latches
exit 1. The latest observed tools session contains successful webfetch calls,
three `Web search cancelled` errors and a completed stop/succeeded answer;
Select2AI correctly refuses its nonzero process exit. The isolated profile has
no websearch provider, consistent with the provider-selection form path.

For new tools sessions explicitly set `websearch: {provider: "exa"}`; text mode
sets `websearch: false`. Existing native sessions keep their frozen configuration.
Keep all completion, nonzero-exit, timeout and cancellation checks unchanged.
The tools-mode settings must disclose that search queries go to Exa. This is
an explicit single-recipient choice, not a permanent engine restriction. Avoid
`random`, implicit fallback or copying credentials. Exa has a keyless native
adapter, but availability, quotas and results are not guaranteed. Application
Perplexity MCP configuration is not automatically an OpenCode search provider.

Future expansion should add an explicit supported-provider selector, capability
and credential validation, recipient disclosure, native-session snapshots and
headless regression tests. Preserve explicit opt-in for any fallback. Do not
broaden plugins/MCP permissions or inherit the full global profile to add search.

## Local backend defaults

A read-only native discovery command returns only known backend fields, never
credentials. Prefer existing valid application backend configurations; otherwise
inspect standard installation paths and dedicated Pi/OpenCode profiles and their
configured default model. Never execute CLIs, install packages or guess models.
On backend selection, asynchronously fill blank fields only; keep user edits,
mode/permission choices and timeouts. Report missing required fields. No automatic
save. No global credential import. Unknown/absent installs remain editable.

## Chat icons

Use the existing monochrome SVG style for history/new-session and a profile menu
button. Keep the underlying selected profile identity, named menu choices,
tooltip, keyboard access and accessible labels. Disable selection during work
and hide it for action-history sessions as before. Do not change chat routing.

## Verification

Extend model-free OpenCode fixtures to require the explicit search config;
keep nonzero-exit rejection controls. Test backend defaults with temporary files
and UI save/reload, blank-field and non-overwrite cases. Exercise profile menu
selection and disabled state; inspect normal/narrow/menu-open screenshots in
real WebView2. Build release, run Rust and UI regressions, package locally with
dirty-source provenance. Real provider search acceptance remains human-only.
