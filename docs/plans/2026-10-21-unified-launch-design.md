# Unified EXE launch

Approved scope: one EXE entry point for normal and portable use. No automatic
data migration, mode-switch wizard, cron feature or credential relocation.

- Resolve storage once before SQLite, logs, workspaces and all four WebViews.
- `portable.ini` beside the executable selects `data/Select2AI` and
  `data/webview` beside that executable. Its presence, not the working
  directory or the existence of an old data directory, selects portable mode.
- Without the marker, preserve Windows APPDATA storage and the existing
  LOCALAPPDATA/application-identifier WebView2 location. Do not change APPDATA
  in the application process; native npm discovery still uses real APPDATA.
- Invalid markers and unwritable selected directories produce a native startup
  error, not silent fallback. A conflicting WebView2 directory environment
  override is rejected in portable mode rather than defeating isolation.
- Settings / General shows the resolved mode and both directories, with an
  Open data directory button. Paths are rendered as text, not HTML.
- Mode remains fixed for the process. Exit fully before changing the marker;
  no data is copied or merged. Hermes DPAPI stays current-user/machine-bound.
- Portable packages contain EXE plus marker, documentation and optional browser
  extension, with no CMD launcher or user data. Installer packages have no marker.

Implementation: a shared startup storage resolver; route config/database/logs
through it; apply the browser directory to configured and dynamic windows;
add two narrow IPC commands and the General settings card; update packaging
and current usage docs. Release as 0.3.0-alpha.26, preserving alpha.25 artifacts.

Acceptance: path-selection/failure regression; actual Windows EXE starts in
both modes with distinct seeded config/history, opposite data manifests stay
unchanged, browser profiles stay separated, settings render wide/narrow, and
the real folder-open action works. Run Rust and existing UI checks; report
the known full-suite text-selection failure honestly if it remains.
