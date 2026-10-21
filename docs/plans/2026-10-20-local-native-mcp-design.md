# Local Pi and OpenCode MCP configuration

The user approved configuring the Pi user agent directory and Select2AI's
dedicated OpenCode profile from the local aihub source and existing credentials.
This is machine-local configuration, not an application release or credential
distribution change.

## Design

- Use `D:\ws\aihub\mcp\launch.py` for the six standard services plus
  credential-backed `deepseek-web`. Exa uses the existing generated HTTP entry.
- Check four additional services from the existing global OpenCode configuration
  (web-reader, web-search-prime, zai-mcp-server, zread). Translate compatible
  definitions to each backend's native schema. Do not change global providers.
- Preserve unrelated settings, provider credentials and extensions. Back up every
  modified local file before writing. Disable obsolete aliases with missing
  launchers rather than deleting them. Keep secrets out of the repository,
  artifacts and command output.
- Pi uses native `mcpServers`, stdio/http and `enabled`. OpenCode uses
  `mcp.servers`, local/remote and `oauth:false`. Explicitly select verified
  services for tools-enabled OpenCode Profiles/actions only. Preserve text-only
  modes. Existing frozen native sessions need a fresh session to adopt resources.
- OpenCode isolates HOME; local MCP child definitions must explicitly locate
  the real user credential home so aihub can read local credentials. This applies
  to trusted MCP children, not the parent agent or its file-tool policy.

## Execution and verification

1. Snapshot configuration structure and local dependencies without revealing
   secrets; create timestamped backups in the user's private aihub directory.
2. Build candidate native definitions from existing sources, normalize executable
   paths, and verify initialization/tool discovery with a direct MCP client.
3. Make one minimal read-only call per available service, record redacted outcome
   summaries, and avoid claiming credential validity from initialization alone.
4. Merge working definitions into native configs, select working OpenCode MCPs,
   and leave failed candidates explicitly disabled with their failure reported.
5. Verify saved definitions equal tested candidates, provider/model and unrelated
   settings are unchanged, and repeat under OpenCode-equivalent isolated paths.

Do not invoke any AI CLI, replace user processes, modify other clients, push or
publish. A direct MCP-client test is not an end-to-end AI-agent acceptance test.

## Local execution outcome

- Enabled Perplexity, Unified Search, Tavily, Zhihu, CN Search, Exa and DeepSeek
  Web in both native configurations. Each passed discovery and an actual
  read-only call; a second check read the saved definitions and passed all
  fourteen backend/service discovery checks under isolated-parent environments.
- Selected all seven for the existing OpenCode tools-enabled research action.
  Pi P1 already points at the user agent directory. Text-only modes, all
  providers/models, extensions and non-MCP application settings were preserved.
- All four additional Z.AI/GLM services discover tools but actual calls return
  subscription-expired error 1309. Definitions were retained disabled, not
  incorrectly advertised as usable. Legacy scraper/search aliases were disabled
  while their definitions and timestamped originals remain recoverable.
- Saved the already available DeepSeek credential privately in the existing
  aihub env file so stripped-environment launches can read it. No credential was
  written into this repository, reports, portable packages or console output.
- Installed CN Search's missing Playwright headless browser. Unified Search
  could not run from its repository virtualenv; its native definitions now set
  `UV_PROJECT_ENVIRONMENT` to a dedicated user-local aihub runtime, retaining the
  canonical launcher without changing aihub source or replacing the old venv.
- Backups are in the user's private `.config/aihub/backups/native-mcp-*`
  directory. Redacted check summaries are in
  `.amp/in/artifacts/native-mcp/verified.json` and related logs. No AI CLI was
  invoked, no running user agent was restarted and no release was rebuilt.
- Restart Select2AI/Pi and use a fresh chat to adopt the saved configuration;
  existing native conversations retain their previous frozen resources.
