# Kalynt

<div align="center">
  <img src="apps/desktop/public/Kalynt.png" alt="Kalynt Logo" width="120" height="120" />

  <h3>Local-First AI IDE · Peer-to-Peer Collaboration · No Subscription Required</h3>

  <p>
    A desktop code editor with a built-in AI agent and direct WebRTC collaboration.
    Run local GGUF models on your own hardware, connect to local Ollama/LM Studio servers,
    or bring your own cloud API keys — with no intermediary Kalynt server.
  </p>

  [![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](https://www.gnu.org/licenses/agpl-3.0)
  [![Version](https://img.shields.io/badge/version-v3.0.0-green)](https://github.com/hermes-lekkas/Kalynt/releases)
  [![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20Windows%20%7C%20macOS-lightgrey)](https://github.com/hermes-lekkas/Kalynt/releases)
  [![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](./CONTRIBUTING.md)
  [![Reddit](https://img.shields.io/badge/reddit-r%2FKalynt__IDE-FF4500?logo=reddit)](https://reddit.com/r/Kalynt_IDE)
  [![YouTube](https://img.shields.io/badge/YouTube-Kalynt-FF0000?logo=youtube)](https://youtu.be/pV7THS2ZGls)
  [![Spotify](https://img.shields.io/badge/Spotify-Podcast-1DB954?logo=spotify)](https://open.spotify.com/show/0Hm1TtyPtzpRkhGCZjaAbb)
</div>

<p align="center">
  <a href="https://github.com/hermes-lekkas/Kalynt/releases/latest"><strong>Download Latest Release</strong></a> ·
  <a href="https://hermes-lekkas.github.io/Kalynt/"><strong>Website & Setup Guide</strong></a> ·
  <a href="./CONTRIBUTING.md"><strong>Contribute</strong></a> ·
  <a href="./.github/SUPPORT.md"><strong>Get Help</strong></a> ·
  <a href="./ARCHITECTURE.md"><strong>Architecture</strong></a> ·
  <a href="./CHANGELOG.md"><strong>Changelog</strong></a> ·
  <a href="https://github.com/hermes-lekkas/Kalynt/discussions"><strong>Discussions</strong></a>
</p>

> No Kalynt account or subscription is required. Local models run on your machine; cloud providers bill API usage separately under your own key.

---

<div align="center">
  <img src="website/assets/showcase/Editor.png" alt="Kalynt workspace showing file explorer, Monaco editor, and AI agent panel" width="100%" />
</div>

<details>
  <summary><strong>More screenshots</strong></summary>

  ### Source control and side-by-side diffs
  ![Diff view](website/assets/showcase/Diff.png)

  ### Shared task board
  ![Tasks](website/assets/showcase/Tasks.png)

  ### Git history
  ![History](website/assets/showcase/History.png)

  ### Team and collaboration
  ![Team and collaboration](website/assets/showcase/Team_and_Collaboration.png)

  ### Peer-to-peer shared files
  ![Shared files](website/assets/showcase/Files.png)

  ### Models and API keys
  ![Settings](website/assets/showcase/Settings.png)

  ### Local model memory (AIME)
  ![AIME](website/assets/showcase/AIME.png)

  ### Language runtimes
  ![Language runtimes](website/assets/showcase/Built_in_language_support.png)

</details>

---

## Quick Start

1. **Install:** Download the package for your platform from [GitHub Releases](https://github.com/hermes-lekkas/Kalynt/releases/latest), launch Kalynt, and select **Open folder**.
2. **Connect a model:** Open **Settings → Models and keys**. Choose one of three routes:
   - **Built-in local models (GGUF):** Download and load a curated model via `node-llama-cpp` with AIME memory management.
   - **Local inference server:** Connect to a loopback **Ollama** or **LM Studio** OpenAI-compatible server on your machine.
   - **Cloud API key:** Add your own key for Anthropic, OpenAI, Google Gemini, DeepSeek, Kimi (Moonshot AI), or GLM (Z.ai).
3. **Start with a verifiable prompt:**
   > Explain how this project starts. Point me to the entry file and the command to run it. Don't change any files.

For code edits, use **Ask before changes**, inspect every proposed diff, and run your project's test suite.

### Footprint, Hardware & Privacy Notes

- **First-launch OS trust notes (unsigned community builds):**
  - **Linux (Ubuntu 24.04+):** Ubuntu's AppArmor `unprivileged_userns` restriction can block Electron AppImages (`FATAL:setuid_sandbox_host.cc`). Prefer the `.deb` package, or launch the AppImage with `--no-sandbox`.
  - **macOS (Apple Silicon · Sequoia 15 / Tahoe 26):** Drag `Kalynt.app` from the `.dmg` to `/Applications`, then clear browser quarantine once (no Apple Developer ID required): `xattr -cr /Applications/Kalynt.app` (or approve in **System Settings → Privacy & Security → Open Anyway**). Downloads via `curl` in Terminal skip quarantine automatically.
  - **Windows:** Choose **More info → Run anyway** on the SmartScreen prompt for unsigned community releases.
- **Installer size vs. installed footprint:** Compressed installers and extracted disk footprints differ significantly depending on platform and bundled native modules (including `node-llama-cpp` and `kalynt-core`). Exact sizes are published alongside each release on GitHub Releases.
- **Local AI memory:** GGUF model files download separately and display exact size and estimated RAM requirements in the model manager. Leave headroom for your OS, IDE, and project tools. Small models work well for explanations and quick questions; larger models are better suited to multi-file edits and tool use.
- **Privacy boundary:** Local GGUF inference stays on your device. Loopback server connections target only this machine (note that Ollama can proxy remote models depending on your Ollama config). Cloud mode sends request context directly from Electron's main process to your selected provider. Collaboration syncs directly over WebRTC; set a room password to enable end-to-end encryption. Network access is also used for downloads, update checks, and agent web tools.

---

## Highlights in v3.0.0

- **Post-Quantum Cryptography Architecture (Rust Native Core):**
  - **Local Credential & Snapshot Vault:** Native Rust `AES-256-GCM-SIV` authenticated vault with `Argon2id` (128–256 MiB) KDF, `HKDF-SHA-512` domain separation, and `BLAKE3` / `SHA-3-512` integrity verification for OS-keychain migration, AIME indexes, and encrypted Yjs room persistence.
  - **Post-Quantum Multi-Peer Rooms (Protocol v3):** Standards-track **OpenMLS RFC 9420** (`draft-ietf-mls-pq-ciphersuites`, Suite `0x0022`: `ML-KEM-1024` / `AES-256-GCM` / `SHA-384` / `ML-DSA-87`) with genesis owner pinning (`v3-<uuid>-<ownerPeerId>`), chunked `MlsRelayMailbox`, External PSK room passwords, and main-process interactive admission dialogs.
  - **Composite Identities & Offline Root of Trust:** Composite `Ed25519 + ML-DSA-87` device signing keys and pinned `SLH-DSA-SHAKE-256s` root-of-trust verification for release artifacts and extensions.
- **Cross-OS Glassmorphism & UX Polish:**
  - Refined translucent frosted glass chrome, subtle atmospheric depth, specular rim lighting, and smooth 180ms theme cross-fades across **Paper**, **Graphite**, **Black**, and **AMOLED Black** on macOS, Windows, and Linux.
  - Interactive **Post-Quantum Security Shield** popover in the status bar (live MLS epoch, cipher suite, copyable 4-char fingerprint blocks, and 1-click key rotation) alongside structured Security & About v3.0 dashboards and an elevated Home experience.
- **Next-Gen AI & IDE Editing Workflows:**
  - **Floating Glass Inline Edit (`Cmd/Ctrl+K`):** Edit or generate code directly in Monaco with a live unified diff preview and single-step `Cmd/Ctrl+Z` undo across local GGUF, Ollama/LM Studio, and BYOK cloud providers.
  - **Rich `@` Context & Project Rules:** Attach live diagnostics (`@problems`), working Git diffs (`@git`), and recent terminal output (`@terminal`) in Agent chat; auto-load workspace conventions from `KALYNT.md`, `.kalynt/rules/*.md`, and `.kalynt/skills/*/SKILL.md`.
  - **Plan-Before-Edit, Review Bar & Inline Git Blame:** Toggle Plan-first agent mode, inspect multi-file Agent changes from a floating frosted diff review bar above the editor, and see debounced inline Git blame annotations on the active line.
- **macOS Developer Experience & Supply-Chain Hardening:**
  - Full macOS Sequoia / Tahoe developer polish (Finder `PATH` hydration, native fullscreen titlebar gutter collapse, Xcode CLT / JDK stub guards, native Metal GPU query in `KalyntHelper`, and FSEvents symlink canonicalization).
  - Zero-click `.kalynt/mcp.json` workspace approval boundary, `CODEOWNERS`, Dependabot cooldowns, `cargo-deny`, and automated CI supply-chain / Trojan-Source security audits.

See [CHANGELOG.md](./CHANGELOG.md) for the complete release history (including v2.2.0 and v2.1.0).

### Upgrading to v3.0.0

> [!IMPORTANT]
> - **Fresh Post-Quantum Rooms:** Kalynt v3.0.0 introduces Protocol v3 (OpenMLS `0x0022` `ML-KEM-1024`). Legacy v2 rooms remain readable locally, while collaborative sessions require creating a fresh v3 room and sharing a new `kalynt://join/v3-...` invite link so all peers use post-quantum encryption with no downgrade path.
> - **Automatic Vault Migration:** Existing OS-keychain API keys and local Yjs workspace edits migrate cleanly into the native Rust `AES-256-GCM-SIV` vault on first launch.

**Preserved across an in-place upgrade (same user-data profile):** workspace folders and workspace list, saved agent conversations, open/pinned tabs, theme and layout preferences, installed extensions, downloaded local models and settings, saved room passwords, and OS keychain API keys (`safeStorage`).

---

## Core Capabilities

| Area | Capabilities |
| --- | --- |
| **AI Agent & Models** | Local GGUF inference (`node-llama-cpp` + AIME MemoryGuard), loopback Ollama/LM Studio servers, and 6 cloud providers (Anthropic, OpenAI, Google Gemini, DeepSeek, Kimi, GLM). Native tool calling, file checkpoints with one-click run Undo, syntax/compiler self-checks, approval modes (*Ask before changes*, *Auto-edit*, *Full auto*), workspace code review (`sampled` or `full`), and persistent per-workspace conversations. |
| **Editor & Search** | Monaco Editor with split views, breadcrumbs, inline AI completions (opt-in), atomic saves with conflict resolution, unsaved draft recovery, buffer-aware workspace search/replace with recursive globs and regex capture groups, and Command Palette (`Ctrl+P`, `Ctrl+Shift+P`, `#`). |
| **Git & Execution** | Integrated Source Control (stage, commit, non-detaching multi-remote branch tracking, stash, push/pull, side-by-side diffs, searchable History), xterm.js + `node-pty` multi-session terminals, single-file Run across 25+ languages, `tasks.json`/npm Build tasks, and DAP debugging for Python, Node.js, C/C++, and Go. |
| **Collaboration** | Serverless Yjs CRDT sync over WebRTC with AES-256-GCM + HMAC-SHA256 encryption (protocol v2), room password verification, shared task board, encrypted team chat, direct peer-to-peer file sharing (up to 200 MB with SHA-256 verification), and ECDSA-signed roles & moderation. |
| **Runtimes & Extensions** | 34-runtime detection/install catalog and Open VSX / local `.vsix` extension support in an isolated host process, including contributed Command Palette commands and VS Code color themes. Kalynt implements a subset of the VS Code API; arbitrary extensions require individual validation. |
| **Security & Isolation** | Sandboxed renderer (`sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`), strict CSP, main-process-only API keys in OS keychain (`safeStorage`), single symlink-resolving `validatePath`, argument-list spawning (`shell: false`) for Run/package managers, SSRF-guarded agent web fetch, and scoped "Stop all processes". See [SECURITY.md](./SECURITY.md). |

---

## External Tool Prerequisites

Built-in TypeScript and JavaScript language support works out of the box. The following integrations require external tools installed separately on your system:

| Feature | Required External Tool |
| --- | --- |
| **Python debugging / LSP** | `debugpy` (`python3 -m pip install debugpy`) / `pylsp` (`python-lsp-server`) |
| **C / C++ debugging / LSP** | `gdb` with DAP support (tested on Linux with GDB 17) / `clangd` |
| **Go debugging / LSP** | Delve (`dlv`) / `gopls` |
| **Rust LSP** | `rust-analyzer` |
| **Node.js / TypeScript debugging** | Standalone Microsoft `vscode-js-debug` DAP release archive (`js-debug-dap`; `@vscode/js-debug-dap` is not published on the public npm registry) |
| **C# and F# execution** | **.NET SDK 10+** runs standalone `.cs` files directly via `dotnet run --file` and F# via `dotnet fsi`. Older SDKs (`< 10`) or `.csx` scripts require `dotnet-script` (`dotnet tool install -g dotnet-script`). |

---

## Platforms & Verification Scope

| Platform | Artifacts | Verification Status |
| --- | --- | --- |
| **Linux (x86-64)** | `.AppImage`, `.deb` | End-to-end verified on Ubuntu across development and packaged builds (editor, Git, PTY terminal, Python/C/C++/Go debug fixtures, LSPs, local GGUF inference, Rust core, and P2P collaboration). |
| **Windows (x64)** | NSIS `.exe` (`Kalynt-Setup-3.0.0.exe`) | Built by CI (`windows-2022`) including Rust `kalynt-core.exe`, and covered by cross-platform unit, lint, and type-check CI jobs. Native installer signing tracked separately. |
| **macOS** | `.dmg`, `.zip` (+ `latest-mac.yml`) | Built and UI/IPC smoke-tested on CI (`macos-latest` Apple Silicon) including the Swift native helper (`packages/native-macos`), Rust `kalynt-core`, and PTY terminal verification. Native Apple signing and notarization tracked separately. |

**macOS updates:** In-app macOS auto-updates via `electron-updater` require a code-signed release `.zip` archive alongside the `.dmg`. Kalynt 3.0.0 builds both targets; users on unsigned or manual installs should download the latest `.dmg` directly from [GitHub Releases](https://github.com/hermes-lekkas/Kalynt/releases).

Local GGUF models use GPU acceleration where `node-llama-cpp` supports it (CUDA, Vulkan, Metal) and fall back to CPU automatically.

---

## Architecture & Monorepo Layout

```text
kalynt/
├── apps/desktop/              # Kalynt Desktop (Electron 42 + React 18 + TypeScript + Vite 7)
│   ├── electron/              # Main process: IPC handlers, AI gateway, MCP client, terminal/LSP/DAP, extensions
│   ├── src/                   # Sandboxed renderer: UI, Monaco editor, Zustand stores, Yjs P2P services
│   └── scripts/               # Build hooks (after-pack.cjs), test runner, Electron smoke suite
├── packages/
│   ├── crdt/                  # Shared Yjs CRDT helpers
│   ├── networking/            # P2P WebRTC connection layer
│   ├── shared/                # Common types and utilities
│   ├── native-core/           # Rust native sidecar (fast indexing/search)
│   └── native-macos/          # Swift native helper (FSEvents, CoreML, memory trimming)
├── examples/test-extension/   # Sample VS Code extension for command palette verification
└── website/                   # Static landing site builder
```

Key stack: Electron 42, React 18, strict TypeScript 5.7, Vite 7, ESLint 10, Monaco Editor, xterm.js, `node-pty`, Zustand, Yjs/y-webrtc, `node-llama-cpp`, Rust `kalynt-core`, IndexedDB, atomic JSON user-data files, and Electron `safeStorage`. See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full design.

---

## Building from Source

**Prerequisites:** Node.js `>= 22.12.0`, npm `>= 10`, Python `3.10+`, and a C++20-capable build toolchain (plus optional Rust/Cargo for `packages/native-core` and Swift 5.9+ on macOS for `packages/native-macos`).

```bash
git clone https://github.com/hermes-lekkas/Kalynt.git
cd Kalynt
npm ci
npm run electron:dev
```

Run tests, linting, and type checks:

```bash
npm test
npm run lint
npm run typecheck --workspace=apps/desktop
npm run typecheck:fixtures --workspace=apps/desktop
```

Build local installers (explicitly rebuilds `node-pty` for Electron and skips publishing):

```bash
npm run build --workspace=apps/desktop
```

Build the optional macOS Swift helper:

```bash
cd packages/native-macos && swift build -c release
```

---

## Welcome Contributors & Community

Whether you're reporting your first bug, improving a doc page, sharing how Kalynt worked on your machine, or opening a pull request — **you are warmly welcome here.**

| Want to… | Start here |
| --- | --- |
| **Ask a question or share an idea** | [GitHub Discussions](https://github.com/hermes-lekkas/Kalynt/discussions) or [SUPPORT.md](./.github/SUPPORT.md) |
| **Share your first-session experience** | [First-Session Feedback template](https://github.com/hermes-lekkas/Kalynt/issues/new?template=first_session_feedback.md) |
| **Report a bug or request a feature** | [Open an issue](https://github.com/hermes-lekkas/Kalynt/issues/new/choose) |
| **Make your first code or docs PR** | Read [CONTRIBUTING.md](./CONTRIBUTING.md) (includes local setup, test commands, and good first areas) |
| **Report a security issue privately** | See [SECURITY.md](./SECURITY.md) and [SECURITY_HYGIENE.md](./SECURITY_HYGIENE.md) |

- **Community channels:** [GitHub Discussions](https://github.com/hermes-lekkas/Kalynt/discussions) · [r/Kalynt_IDE](https://reddit.com/r/Kalynt_IDE) · [YouTube](https://youtu.be/pV7THS2ZGls) · [Spotify Podcast](https://open.spotify.com/show/0Hm1TtyPtzpRkhGCZjaAbb) · [Code of Conduct](./CODE_OF_CONDUCT.md)
- **License:** Free and open-source software under the **GNU Affero General Public License v3.0 (AGPL-3.0-only)**. See [LICENSE](./LICENSE).

Copyright © 2026 Hermes Lekkas (`hermeslekkasdev@gmail.com`).
