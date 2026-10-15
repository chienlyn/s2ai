# Incremental Electron parity

Approved scope: use the local Praxis Electron implementation as the behavior and
visual reference. Complete and verify each stage before proceeding. Do not change
the Electron implementation or publish releases as part of this work.

1. Configuration safety: retain the shared configuration file. Read the latest
   JSON before saving, update only providers, default provider and MCP servers,
   and preserve unowned fields, including unknown fields in retained entries.
   Removed entries must stay removed. Publish in-memory settings only after a
   successful write. Use disposable files for regression checks, never live data.
2. Reading view: render Markdown in chat and action output, including streaming,
   reloaded history, tables, code and local Mermaid; preserve original answer text.
3. Visual parity: light chat, action and settings; retain a dark toolbar. Inspect
   rendered representative states before accepting the stage.
4. Chat interaction: multiline input, generation state, isolated streams, history
   deletion/grouping and sidebar collapse.
5. Action lifecycle: configurable actions, persistent sessions, follow-up, copy
   and regeneration.
6. Context: Chrome extension and Word/UIA integration, verified in real apps.
7. Advanced capabilities: profiles, then MCP, then Obsidian; verify actual work,
   not merely connection tests or settings forms.

Do not advance past a failed verification. Report environment blockers and
product decisions rather than treating static checks as runtime evidence.
