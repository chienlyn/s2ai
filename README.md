<div align="center">

# s2ai

**Select text anywhere on Windows. Get context-aware AI answers in milliseconds.**

Lightweight native Windows AI desktop assistant built with **Rust**, **Tauri v2**, and system **WebView2** — **~6.3 MB** installer, zero Electron bloat, local-first SQLite history, and built-in MCP tool calling.

[![Latest Release](https://img.shields.io/github/v/release/chienlyn/s2ai?style=flat-square&color=2563eb)](https://github.com/chienlyn/s2ai/releases/latest)
[![Build](https://img.shields.io/github/actions/workflow/status/chienlyn/s2ai/build.yml?branch=main&style=flat-square&label=CI)](https://github.com/chienlyn/s2ai/actions/workflows/build.yml)
[![License](https://img.shields.io/github/license/chienlyn/s2ai?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64-0078d4?style=flat-square)](#download)

[**Download Latest**](https://github.com/chienlyn/s2ai/releases/latest) · [**中文使用指南**](README_core.md) · [**Build from Source**](#build-from-source)

</div>

<!-- Tip: Record a 10-second demo GIF (select text -> hold Ctrl -> floating AI answer), save it as docs/demo.gif, and uncomment below:
<p align="center">
  <img src="docs/demo.gif" alt="s2ai selection-to-action demo" width="800" />
</p>
-->

---

## Why s2ai?

Most desktop AI tools are 150 MB+ Electron wrappers that only send your isolated clipboard string to a chat box. **`s2ai` is built differently:**

- **~6.3 MB native binary**: Rust + Tauri v2 + system WebView2, compiled with LTO — starts fast and stays light in your tray.
- **Real context awareness, not blind clipboard pasting**: Automatically captures surrounding paragraphs around your selection — via **in-process Rust COM `IUIAutomation`** for desktop apps, Word COM for Microsoft Word, and a minimal Manifest V3 extension (with `<iframe>` and Shadow DOM support) for browsers.
- **Bounded MCP tool loop with citations**: Connect your own local (`stdio`) or HTTP MCP servers with explicit per-action/Profile authorization, numbered inline citations, and hard safety caps (8 rounds / 32 calls / 120s timeout).
- **Local-first & BYOK**: Bring any OpenAI-compatible API (OpenAI, DeepSeek, Ollama, LM Studio, etc.). Conversations live locally in SQLite with zero telemetry and no mandatory cloud account.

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

- **Selection-to-Action Everywhere**: Highlight text in any Windows app or browser, hold **`Ctrl`** (~350 ms) to pop up the floating action toolbar, and stream answers in a lightweight overlay with follow-up chat.
- **Browser Companion Extension**: Minimal-permission Manifest V3 extension (`extension/`) supporting Chrome, Edge, Brave, Opera, Vivaldi, Firefox, Arc, and Zen — captures surrounding paragraphs across `<iframe>` and open Shadow DOM while filtering sensitive password/payment inputs.
- **Customizable Actions & Profiles**: Define reusable prompt templates (`{{text}}`, `{{context}}`), organize Profiles, and switch Profiles or per-endpoint model short-lists directly from the chat status bar.
- **MCP Tool Loop & Citations**: Connect local `stdio` or HTTP MCP servers with dynamic step status, JSON Pointer result mapping, and numbered source citations.
- **Local-First & Portable**: SQLite history with WAL-safe import/backup, configurable global & window shortcuts (`Ctrl+,` for Settings, `Ctrl+B` for History, `Ctrl+K` for Search), and bilingual **English / 中文** UI.

---

## Quick Start

1. **Configure an AI Provider**: Click the gear icon in the bottom-right status bar (or press **`Ctrl+,`**) → **AI Providers**, and add an OpenAI-compatible base URL, API key, and your model short-list.
2. **Try Selection Actions**: Select any text on screen and hold **`Ctrl`** (~350 ms) to trigger the floating toolbar, or press **`Ctrl+Shift+Space`** to open Chat.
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
└── docs/                  # Portable packaging guide
```

---

## License

`s2ai` is open-source software licensed under the standard **[Apache License 2.0](LICENSE)** (permissive, commercial-friendly, with explicit patent grant). Third-party notices are listed in [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt).
