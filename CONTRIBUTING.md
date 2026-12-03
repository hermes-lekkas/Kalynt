# Contributing to Kalynt

Welcome! Whether you are fixing a typo, reporting a bug, testing an installer on Windows or macOS, writing a regression test, or building a new MCP/editor/Rust feature — **your contributions are genuinely valued.**

You do not need to be an Electron or Rust expert to contribute. If you are unsure where to start, open a thread in [GitHub Discussions](https://github.com/hermes-lekkas/Kalynt/discussions) and we will gladly help point you to the right files.

---

## Good First Ways to Contribute

| Interest Area | Where to Look | Great Starter Contributions |
| :--- | :--- | :--- |
| **UI, Themes & UX** | `apps/desktop/src/components/`, `src/styles/` | Keyboard shortcuts, accessibility polish, theme refinements, empty-state copy |
| **Editor, Git & Debugging** | `apps/desktop/src/components/ide/`, `electron/handlers/` | New language run configurations, DAP adapter hints, Git UX improvements |
| **AI Agent & MCP** | `apps/desktop/electron/ai/`, `electron/agent/`, `src/services/agent/` | MCP server recipes, agent tool improvements, local model presets |
| **Rust Native Core** | `packages/native-core/src/` | Faster indexing/language symbol extractors, search & glob edge-case tests |
| **P2P Collaboration** | `packages/crdt/`, `packages/networking/`, `src/services/p2pService.ts` | WebRTC diagnostics, TURN/relay UX, E2EE protocol tests |
| **macOS Native Helper** | `packages/native-macos/` | FSEvents, CoreML, and memory trimming improvements |
| **Testing & Docs** | `docs/`, `README.MD`, `*.test.mjs` | First-session testing reports on Windows/macOS/Linux, regression tests, guides |

---

## Repository Layout

Kalynt is an npm-workspaces monorepo with optional Rust and Swift native companions:

```text
kalynt/
├── apps/desktop/              # Electron 42 desktop app
│   ├── electron/              # Main process: IPC handlers, AI gateway, MCP client, terminal/LSP/DAP, extensions, preload
│   ├── src/                   # Sandboxed React 18 renderer: UI, Monaco editor, Zustand stores, Yjs P2P services
│   └── scripts/               # Packaging hook (after-pack.cjs), test runner, Electron smoke harness
├── packages/
│   ├── native-core/           # Rust native core daemon (fast workspace search, glob, indexing, SHA-256, binary copy)
│   ├── native-macos/          # Swift native helper for macOS (FSEvents, CoreML, memory)
│   ├── crdt/                  # Shared Yjs CRDT helpers
│   ├── networking/            # P2P WebRTC helpers
│   └── shared/                # Common types and utilities
├── examples/test-extension/   # Reference VS Code extension fixture
└── website/                   # Static landing & download site
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for a deep dive into the process model, IPC security boundaries, and services.

---

## 5-Minute Development Setup

### Prerequisites

- **Node.js `>= 22.12.0`** and **npm `>= 10`** (required by `@electron/rebuild` and CI)
- **Python 3.10+** and a **C++20 build toolchain** (for rebuilding `node-pty`)
- **Rust / Cargo** *(optional — builds `packages/native-core` for native search/indexing; Kalynt falls back cleanly to Node.js if absent)*
- **Swift 5.9+** *(optional — macOS native helper only)*

### Install & Run

```bash
git clone https://github.com/hermes-lekkas/Kalynt.git
cd Kalynt
npm ci
npm run electron:dev
```

Useful scripts:
- `npm run electron:dev` — starts Vite and launches the Electron desktop app.
- `npm run dev:web` — runs the renderer in a browser with explicit desktop-only shims (`src/electronShim.ts`).
- `npm run rebuild:native --workspace=apps/desktop` — rebuilds `node-pty` against the workspace's Electron version.
- `cargo build --release --manifest-path packages/native-core/Cargo.toml` — builds the Rust native core daemon.

---

## Verification Checklist

Run these checks before opening a pull request:

```bash
npm test
npm run lint
npm run typecheck --workspace=apps/desktop
npm run typecheck:fixtures --workspace=apps/desktop
npm run build:vite --workspace=apps/desktop
```

Additional checks when relevant:

- **Rust native core tests:**
  ```bash
  cargo test --manifest-path packages/native-core/Cargo.toml
  ```
- **Linux production Electron smoke (isolated disposable profile & keyring):**
  ```bash
  npm run rebuild:native --workspace=apps/desktop
  bash apps/desktop/scripts/smoke-linux-ci.sh
  ```
- **Local installer build (never publishes):**
  ```bash
  npm run build --workspace=apps/desktop
  ```
  On macOS, run `swift build --package-path packages/native-macos -c release` first to bundle `KalyntHelper`.
- **Website changes:**
  ```bash
  npm run website:build
  ```

---

## Engineering Conventions

- **Keep modules focused and under ~500 lines.** Split by responsibility (see `apps/desktop/src/components/ide/` and `apps/desktop/electron/handlers/debug/`).
- **Design system & theming:** Use primitives from `src/components/ui/` and semantic CSS variables in `src/styles/tokens.css`. Never hard-code colors; verify changes in light, dark, and contributed VS Code color themes.
- **Plain-language copy:** Use sentence case and describe exact actions ("Stage file", "Lift ban", "Retry password"). Never display optimistic success states for canceled, partial, or unverified operations.
- **Main-process security:**
  - Never import Node.js built-ins inside `electron/preload.ts` (`sandbox: true` is enforced; verified by `electron/preload.test.mjs`).
  - Validate every renderer-supplied filesystem path through `validatePath` (`electron/utils/pathValidator.ts`).
  - Spawn external commands with argument arrays (`shell: false`). Only `tasks.json` `shell` tasks and approved agent `run_command` executions invoke a shell.
  - Keep API keys, tokens, and room passwords in OS keychain `safeStorage` and never commit secrets (see [SECURITY_HYGIENE.md](./SECURITY_HYGIENE.md)).
- **AI providers, MCP & agent tools:** Curated cloud catalogs live in `src/types/aiProviders.ts`; protocol adapters in `electron/ai/`; native MCP client in `electron/agent/mcpClient.ts`; agent tools one per module under `src/services/agent/tools/` with `ctx.checkpoint` snapshots before writes.
- **Tests:** Add focused `*.test.mjs` regression tests next to your changes (auto-discovered by `npm test`). Use disposable directories in `os.tmpdir()` and loopback HTTP fixtures rather than real external services or personal profiles.

---

## Submitting a Pull Request

1. Fork the repository and create a branch: `git checkout -b feat/short-description` (or `fix/...`, `docs/...`).
2. Keep commits focused with clear messages and passing tests.
3. Push your branch and open a Pull Request using the PR template — CI automatically verifies Linux, Windows, and macOS.
4. Draft PRs are welcome anytime if you want early feedback!

---

## Publishing a Release (Maintainers)

1. Bump the version consistently across root `package.json`, `apps/desktop/package.json`, `packages/*/package.json`, `packages/native-core/Cargo.toml`, `index.html`, `README.MD`, `ARCHITECTURE.md`, `SECURITY.md`, and `CHANGELOG.md`.
2. Wait for **Verify IDE** and **Build Installers** on `main` to finish cleanly. Download the Windows, macOS, and Linux artifacts from that run.
3. Verify installer integrity and generated `latest*.yml` SHA-512 hashes, generate `SHA256SUMS.txt`, and publish the GitHub Release targeting the `main` commit.
4. Confirm public GitHub Releases download links and the GitHub Pages site (`website:build` / `pages.yml`).

---

## Community Standards & License

- Follow our [Code of Conduct](./CODE_OF_CONDUCT.md) and [Security Policy](./SECURITY.md).
- By contributing, you agree that your contributions are licensed under **AGPL-3.0-only**.

Copyright © 2026 Hermes Lekkas (`hermeslekkasdev@gmail.com`).
