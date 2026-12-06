<div align="center">

# s2ai

**Select to AI — turn any Windows text selection into instant, context-aware AI actions.**

Select-to-AI actions plus a simple local chatbot with MCP support. Native Windows app built with **Rust**, **Tauri v2**, and **WebView2** (~6.3 MB).

[![Latest Release](https://img.shields.io/github/v/release/chienlyn/s2ai?style=flat-square&color=2563eb)](https://github.com/chienlyn/s2ai/releases/latest)
[![Build](https://img.shields.io/github/actions/workflow/status/chienlyn/s2ai/build.yml?branch=main&style=flat-square&label=CI)](https://github.com/chienlyn/s2ai/actions/workflows/build.yml)
[![License](https://img.shields.io/github/license/chienlyn/s2ai?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64-0078d4?style=flat-square)](#download)

[**Download Latest**](https://github.com/chienlyn/s2ai/releases/latest) · [**中文使用指南**](README_core.md) · [**Build from Source**](#build-from-source)

</div>

---

## Interface Tour

### 1. Trigger actions on any selection
Hold **`Ctrl`** (~350 ms) after selecting text to pop up the compact action bar — or bind a **direct global shortcut** to any action in **Settings → Shortcuts** to run it immediately without showing the bar.
<p align="center">
  <img src="docs/preview-toolbar.png" alt="s2ai compact floating selection action bar" width="380" />
</p>

### 2. Context-aware floating answer overlay
Captures surrounding paragraphs automatically (native in-process COM `IUIAutomation`, Word COM, or browser companion extension) so answers stay grounded in what you are reading.
<p align="center">
  <img src="docs/preview-action.png" alt="s2ai context-aware selection action window" width="700" />
</p>

### 3. Main chat with local history & MCP
Toggle the local history sidebar anytime with `Ctrl+B` (grouped by **Selections** and **Chats** with instant search), or collapse it for distraction-free reading.
<p align="center">
  <img src="docs/preview-chat.png" alt="s2ai main chat window with history sidebar" width="800" />
</p>
<p align="center">
  <img src="docs/preview-chat-clean.png" alt="s2ai main chat window without sidebar" width="760" />
</p>

---

## Highlights

- **~6.3 MB native Windows binary**: Built with Rust, Tauri v2, and system WebView2 with LTO — fast startup and minimal memory footprint in the system tray.
- **Context-aware selection**: Automatically captures surrounding paragraphs around your selection — via **in-process Rust COM `IUIAutomation`** for desktop apps, Word COM for Microsoft Word, and a minimal Manifest V3 extension (with `<iframe>` and open Shadow DOM support) for browsers.
- **Bounded MCP tool loop with citations**: Connect local (`stdio`) or HTTP MCP servers with explicit per-action/Profile authorization, numbered inline citations, and hard safety caps (8 rounds / 32 calls / 120s timeout).
- **Local-first & BYOK**: Works with any OpenAI-compatible API (OpenAI, DeepSeek, Ollama, LM Studio, etc.). Conversations stay locally in SQLite with no telemetry and no cloud account required.

---

## Download

Get the latest Windows x64 build from **[GitHub Releases](https://github.com/chienlyn/s2ai/releases/latest)**:

| Package | Audience | Notes |
| :--- | :--- | :--- |
| **`s2ai_<version>_x64-setup.exe`** | Most Windows users *(recommended)* | ~6.3 MB NSIS installer with Start Menu shortcut, uninstaller, and bundled `extension/`; data stored in `%APPDATA%\Select2AI` |
| **`s2ai-<version>-windows-x64-portable.zip`** | Portable / zero-install users | Extract and run `s2ai.exe`; data stored in adjacent `data/`, includes `extension/` & license notices |
| **`.sha256` checksum** | Integrity verification | Verify with `Get-FileHash <file> -Algorithm SHA256` |

- *SmartScreen note:* Community builds are currently unsigned. If Windows SmartScreen prompts on first launch, click **More info → Run anyway**.
- **Upgrading**:
  - **Installer**: Run the new `setup.exe` over your existing install; `%APPDATA%\Select2AI` settings and history are preserved automatically.
  - **Portable**: Extract the new ZIP into a fresh folder and copy over your existing `data/` folder (or use **Settings → General** data import).

---

## Key Features

- **Selection-to-Action Everywhere**: Highlight text in any Windows app or browser, then hold **`Ctrl`** (~350 ms) for the floating action bar — or press a **custom per-action global shortcut** to trigger your favorite action directly without opening the bar.
- **Markdown & Mermaid Rendering**: Built-in Markdown renderer with strict-mode **Mermaid** diagram rendering (inline in the floating overlay, on-demand preview in main chat).
- **Browser Companion Extension**: Minimal-permission Manifest V3 extension (`extension/`) supporting Chrome, Edge, Brave, Opera, Vivaldi, Firefox, Arc, and Zen — captures surrounding paragraphs across `<iframe>` and open Shadow DOM while filtering sensitive password/payment inputs.
- **Customizable Actions & Profiles**: Define reusable prompt templates (`{{text}}`, `{{context}}`), organize Profiles, and switch Profiles or per-endpoint model short-lists directly from the chat status bar.
- **MCP Tool Loop & Citations**: Connect local `stdio` or HTTP MCP servers with dynamic step status, JSON Pointer result mapping, and numbered source citations.
- **Local-First & Portable**: SQLite history with WAL-safe import/backup, configurable global & window shortcuts (`Ctrl+,` for Settings, `Ctrl+B` for History, `Ctrl+K` for Search), and bilingual **English / 中文** UI.

---

## Quick Start

1. **Configure an AI Provider**: Click the gear icon in the bottom-right status bar (or press **`Ctrl+,`**) → **AI Providers**, and add an OpenAI-compatible base URL, API key, and your model short-list.
2. **Try Selection Actions**: Select any text on screen and hold **`Ctrl`** (~350 ms) to trigger the floating toolbar (or assign a direct global shortcut to any action in **Settings → Shortcuts** to skip the toolbar), or press **`Ctrl+Shift+Space`** to open Chat.
3. **Optional — Load Browser Extension**: In Chrome/Edge, open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the `extension/` folder inside your install or portable directory.

---

## Versioning & Releases

`s2ai` follows **[Semantic Versioning (SemVer)](https://semver.org/)**:

- **`0.x.y` (current)**: Active pre-1.0 development. Patch bumps (`0.7.x`) ship fixes and polish; minor bumps (`0.8.0`) ship new features or UX changes.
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
├── src-tauri/             # Rust backend, Tauri v2 commands, SQLite storage, MCP & native UIA/hooks
├── extension/             # Optional MV3 browser companion extension (iframe & Shadow DOM support)
├── scripts/               # Frontend bundler, core-boundary verifier, portable packager
├── tests/                 # Unit, fixture, and Windows UI/storage test suites
└── docs/                  # Portable packaging guide and interface previews
```

---

## License

`s2ai` is open-source software licensed under the **[GNU General Public License v3.0 (GPL-3.0-only)](LICENSE)**. Third-party notices are listed in [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt).

## Contributions

This is a personal open-source project and does not accept external pull requests. You are welcome to fork the repository and maintain your own version under the terms of the GPL-3.0 license.
