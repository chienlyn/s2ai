# s2ai

**Lightweight native Windows AI desktop assistant — select text anywhere and run AI actions instantly.**

Built with **Rust**, **Tauri v2**, and system **WebView2** (no Electron bloat, no heavy frontend framework). Bring your own OpenAI-compatible APIs and MCP servers, keep your history locally in SQLite, and stay in flow across every Windows app and browser.

> 中文用户操作、快捷键与设置说明请见 **[中文使用指南 (README_core.md)](README_core.md)**。

---

## Download

Get the latest Windows x64 release from **[GitHub Releases](https://github.com/chienlyn/s2ai/releases/latest)**:

| Package | Audience | Notes |
| :--- | :--- | :--- |
| **`s2ai_<version>_x64-setup.exe`** | Most Windows users *(recommended)* | Standard NSIS installer with Start Menu shortcut & uninstaller; stores data in `%APPDATA%\Select2AI` and includes `extension/` in the install folder |
| **`s2ai-<version>-windows-x64-portable.zip`** | Portable / zero-install users | Extract and run `s2ai.exe`; keeps data in adjacent `data/` and includes `extension/` & license notices |
| **`.sha256` checksum** | Integrity verification | Verify with `Get-FileHash <file> -Algorithm SHA256` |

- *SmartScreen note:* Community builds are currently unsigned. If Windows SmartScreen prompts on first launch, click **More info → Run anyway**.
- **Upgrading**:
  - **Installer**: Run the new `setup.exe` over your existing install; `%APPDATA%\Select2AI` settings and history are preserved automatically.
  - **Portable**: Extract the new ZIP into a fresh folder and copy over your existing `data/` folder (or use **Settings → General** data import).

---

## Key Features

- **Selection-to-Action Everywhere**: Highlight text in Windows apps (Word, browsers, editors, PDFs via UIA/COM/clipboard) to pop up a floating action toolbar and trigger custom prompts immediately.
- **Browser Companion Extension**: Optional Manifest V3 Chrome/Edge companion (`extension/`) captures page URL, title, and surrounding context for richer answers.
- **Customizable Actions & Profiles**: Define reusable prompt actions, organize multiple Profiles, and switch Profiles or endpoint model short-lists directly from the chat status bar.
- **MCP Tool Loop & Citations**: Connect your own local/remote MCP servers (`stdio` or HTTP) with dynamic step status, result limits, and numbered source citations.
- **Local-First & Portable**: Conversations and settings are stored locally in SQLite (`data/` alongside `s2ai.exe` in portable mode, or `%APPDATA%\Select2AI` in standard mode). No telemetry, no mandatory cloud account.
- **Bilingual UI**: Switch between English and Chinese (`中文`) on the fly.

---

## Quick Start

1. **Configure an AI Provider**: Open **Settings → AI Providers**, add an OpenAI-compatible base URL, API key, and your preferred model short-list.
2. **Try Selection Actions**: Select any text on screen to trigger the floating toolbar, or press your configured global shortcut to open Chat / Actions.
3. **Optional — Load Browser Extension**: In Chrome/Edge, open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the `extension/` folder.

---

## Versioning & Releases

`s2ai` follows **[Semantic Versioning (SemVer)](https://semver.org/)**:

- **`0.x.y` (current)**: Active pre-1.0 development. Patch bumps (`0.7.x`) ship bug fixes and polish; minor bumps (`0.8.0`) ship new features or UX changes.
- **`vX.Y.Z` tags**: Stable public builds verified by GitHub Actions CI with attached SHA-256 checksums.
- **`vX.Y.Z-rc.N` tags**: Marked as GitHub Pre-releases for early testing before promoting to Latest.
- **`1.0.0` milestone**: Reserved for stable config/SQLite schemas and signed Windows releases.

---

## Build from Source

**Requirements**: Windows 10/11 (x64), [Node.js 22+](https://nodejs.org/), [Rust (stable)](https://rustup.rs/), and the Windows SDK (WebView2 runtime is pre-installed on Windows 11).

```powershell
# 1. Install frontend build dependencies
npm ci

# 2. Build the core frontend bundle
npm run build:core

# 3. Run Rust core tests
cargo test --locked --no-default-features --manifest-path src-tauri/Cargo.toml --lib -- --test-threads=1

# 4. Build the release binary
cargo build --locked --release --no-default-features --manifest-path src-tauri/Cargo.toml
```

The compiled executable is emitted to `src-tauri/target/release/select2ai-tauri.exe`.

To build the Windows NSIS installer locally:

```powershell
npx --yes @tauri-apps/cli@2 build --bundles nsis -- --locked --no-default-features
```

To create a portable ZIP package with checksums, see [docs/portable.md](docs/portable.md).

---

## Project Structure

```text
s2ai/
├── frontend/              # WebView2 UI pages, shared JS/CSS, and i18n catalogs
├── src-tauri/             # Rust backend, Tauri v2 commands, SQLite storage, MCP & native hooks
├── extension/             # Optional Chrome/Edge MV3 companion extension
├── scripts/               # Frontend bundler, core-boundary verifier, portable packager
├── tests/                 # Unit, fixture, and Windows UI/storage test suites
└── docs/                  # Architecture notes and portable packaging guide
```

---

## License

`s2ai` is open-source software licensed under the standard **[Apache License 2.0](LICENSE)** (permissive, commercial-friendly, with explicit patent grant). Third-party notices are listed in [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt).
