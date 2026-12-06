# Changelog

All notable changes to this project will be documented in this file.

## [v3.0.0] - 2026-12-06

Kalynt 3.0.0 introduces a native Rust **Post-Quantum Cryptography** stack, a **cross-OS glassmorphism** interface refresh, **macOS Sequoia/Tahoe developer readiness**, supply-chain security hardening, and flagship AI/IDE editing workflows.

### Post-Quantum Cryptography (`packages/native-core`)
- **Authenticated Local Vault:** Native Rust `AES-256-GCM-SIV` vault with `Argon2id` (128–256 MiB) passphrase KDF, `HKDF-SHA-512` domain separation, and `BLAKE3` / `SHA-3-512` integrity verification. Automatically migrates OS-keychain secrets, AIME snapshots, and local Yjs room persistence into authenticated ciphertext.
- **Post-Quantum Multi-Peer Rooms (Protocol v3):** Standards-track **OpenMLS RFC 9420** (`draft-ietf-mls-pq-ciphersuites`, Suite `0x0022`: `ML-KEM-1024` / `AES-256-GCM` / `SHA-384` / `ML-DSA-87`) with genesis owner pinning (`v3-<uuid>-<ownerPeerId>`), chunked 32 KB `MlsRelayMailbox`, External PSK room passwords, main-process interactive admission dialogs, and strict rejection of legacy downgrade paths.
- **Composite Device Identity & Pinned Root of Trust:** Composite `Ed25519 + ML-DSA-87` signing identities and pinned `SLH-DSA-SHAKE-256s` root-of-trust verification for release artifacts and extensions.

### Cross-OS Glassmorphism & Visual Polish
- **Architectural Glassmorphism (macOS, Windows, Linux):** Multi-tier translucent frosted glass chrome (`backdrop-filter: blur(...) saturate(...)`), subtle ambient atmospheric depth meshes, 1px specular rim highlights, and 180ms theme cross-fades across **Paper**, **Graphite**, **Black**, and **AMOLED Black**.
- **Visible v3 Security UX:** Interactive **`PQ-MLS · E{epoch}`** status-bar shield popover (active cipher suite, epoch, copyable 4-char owner fingerprint, pinned SLH-DSA root status, and 1-click key rotation), structured glass Security Settings cards, and a frosted **About Kalynt v3.0.0** hero banner.
- **Elevated Home & Workspace Chrome:** `v3.0` + `Post-Quantum` brand badges, 3-column frosted capability strip on first launch, animated Machine Summary disclosure, fixed workspace row hover feedback, de-duplicated empty workspace launcher, and tone-accented frosted glass toasts.

### AI & IDE Productivity Features
- **Floating Glass Inline Edit (`Cmd/Ctrl+K`):** Select code or place the cursor in Monaco, press `Cmd/Ctrl+K` (or click the Sparkles toolbar button), and generate targeted edits using local GGUF models, Ollama/LM Studio, or BYOK cloud keys — complete with a live unified green/red diff preview, retry, and single-step `Cmd/Ctrl+Z` undo.
- **Rich `@` Context Mentions:** Attach live diagnostics (`@problems`), repository branch status and working diff (`@git`), and ANSI-stripped integrated terminal output (`@terminal`) alongside `@file` mentions in Agent chat.
- **Project Rules & Skills Auto-Loader:** Automatically discovers and injects `KALYNT.md`, `.kalynt/rules/*.md`, and `.kalynt/skills/*/SKILL.md` into the Agent's system prompt with an active rules badge in the composer.
- **Plan-Before-Edit Mode & Multi-File Review Bar:** Toggle **Plan** in the Agent composer to require a step-by-step plan before mutating edits, and jump directly into multi-file diffs via the floating frosted review bar above the editor whenever the Agent modifies files.
- **Inline Git Blame:** Subtle, debounced, cached inline Git blame annotations at the end of the active editor line (toggleable via `Git: Toggle inline blame` in the Command Palette).

### macOS Developer Readiness & Supply-Chain Security
- **macOS Sequoia / Tahoe Support:** Finder `PATH` hydration (Homebrew, NVM, pyenv, cargo, go, mise, Volta), `View → Toggle Full Screen` + Dock `activate` restore, native fullscreen titlebar gutter collapse, Sequoia/Tahoe `Info.plist` privacy usage keys, fresh-Mac Xcode CLT & JDK stub popup guards, native Metal GPU query and FSEvents symlink canonicalization in `KalyntHelper`.
- **Repository & Runtime Hardening:** Closed zero-click `.kalynt/mcp.json` workspace auto-spawn (explicit fingerprinted approval required), closed `get_diagnostics` raw-path bypass, added `.github/CODEOWNERS`, Dependabot 7-day cooldowns, `cargo-deny`, automated Trojan-Source/binary-PR/audit CI workflow (`.github/workflows/security-audit.yml`), hardened release workflows (`persist-credentials: false`, explicit timeouts), and `.github/scripts/pin-actions-sha.sh`.

### Upgrading
- **From v2.x:** Existing workspaces, OS-keychain API keys, saved agent conversations, themes, and local Yjs edits migrate automatically into the native Rust `AES-256-GCM-SIV` vault. For collaborative sessions, create a fresh v3 room and share the new `kalynt://join/v3-...` invite link so all peers use Post-Quantum OpenMLS.

## [v2.2.0] - 2026-12-04

### Highlights

- **Cross-platform runtime & packaging fixes:** Fixed a critical sandboxed preload crash on startup, repaired macOS `node-pty` `spawn-helper` executable permissions (`posix_spawnp failed`), bundled nested `node-llama-cpp` dependencies (`slice-ansi`) in packaged installers, and packaged the Rust `kalynt-core` sidecar across Linux, Windows, and macOS.
- **Offline TypeScript execution:** Standalone `.ts` files now execute directly with Node's built-in type stripping (`>=22.6`) before falling back to `npx`, eliminating 60+ second offline stalls.
- **Security hardening & dependency upgrades:** Upgraded to Electron 42, ESLint 10, Vite 7.3, `electron-builder` 26, `simple-git` 4, and `electron-updater` 6.8; resolved all 17 CodeQL security alerts and all runtime npm audit vulnerabilities; removed deprecated `extract-zip`.
- **Native Rust Core & MCP support:** Shipped the Rust `packages/native-core` (`kalynt-core`) workspace indexing sidecar and workspace-scoped stdio Model Context Protocol (MCP) client (`.kalynt/mcp.json`) for the AI agent.
- **Community & contributor improvements:** Added a welcoming `CONTRIBUTING.md`, `.github/SUPPORT.md`, `.github/PULL_REQUEST_TEMPLATE.md`, and a First-Session Feedback issue template.

### Fixes & Reliability

- **Sandboxed preload fix (`apps/desktop/electron/preload.ts`):** Replaced `import crypto from 'node:crypto'` with `globalThis.crypto?.randomUUID()` so the sandboxed preload never fails to load at startup, and added a dedicated regression test (`preload.test.mjs`).
- **macOS terminal & packaged inference (`after-pack.cjs`, `terminalService.ts`):** Ensured `0755` executable permissions on `node-pty`'s macOS `spawn-helper` both at runtime and during packaging; copied nested `node-llama-cpp/node_modules/*` (including `slice-ansi`) into packaged `resources/node_modules` so local GGUF loading works identically inside packaged apps.
- **Windows installer naming & cleanup:** Standardized Windows NSIS artifact naming to `Kalynt-Setup-2.2.0.exe` (matching `latest.yml` auto-updater metadata), fixed Windows `EBUSY` temp-directory cleanup on MCP stdio shutdown, and added a clean shutdown guard to `scripts/smoke.cjs`.
- **Zero Vite mixed-chunk warnings:** Removed mixed static/dynamic module imports across `appStore.ts` and `binaries.ts` so renderer and main-process Vite builds produce clean chunk graphs with zero warnings.

### Security

- **All 17 CodeQL alerts resolved:**
  - Replaced regex HTML/comment/tag stripping in agent web fetching with a linear-time state-machine parser (`electron/agent/htmlToText.ts`) and strict `http:`/`https:` URL allowlisting (`electron/agent/web.ts`).
  - Removed `process.env.COMSPEC` lookup in `electron/handlers/code-exec/binaries.ts`.
  - Replaced dynamic string interpolation in test esbuild shims with runtime globals.
- **Dependency & toolchain upgrades:** Electron `40.6.1 → 42.11.18`, `electron-builder` `25.1.8 → 26.18.0`, `electron-updater` `^6.8.11`, `@electron/rebuild` `^4.2.1`, `simple-git` `^4.1.0` (with strict `GIT_*`/`PAGER`/`EDITOR`/`VISUAL` env stripping), `vite` `^7.3.8`, `terser` `^5.51.4`, `uuid` `^11.1.1`, ESLint 10 flat config (`eslint.config.mjs`), and removal of deprecated `extract-zip` (standardized on `safeZip.ts`). `npm audit --omit=dev` reports **0 runtime vulnerabilities**.

### Upgrading

- **From v2.1.0:** In-place upgrade; all workspaces, unsaved drafts, saved conversations, local models, extensions, encrypted rooms, and OS keychain secrets are preserved.
- **From v2.0.0:** Save open files before updating; all peers in an encrypted collaboration room must upgrade together (protocol v2).

## [v2.1.0] - 2026-11-21

### Upgrading from 2.0.0

- **Save open files before updating from 2.0.0.** Kalynt 2.0.0 predates the editor draft recovery service, so unsaved buffers open in 2.0.0 will not appear after upgrading. From 2.1.0 onward, unsaved buffers survive workspace switches and normal restarts.
- **Preserved across in-place upgrades (same user-data profile):** workspace folders and list, saved agent sessions, pinned/open files, theme and layout preferences, installed extensions, downloaded local models and model selections, room passwords, and API keys stored in OS keychain (`safeStorage`).

### Collaboration & encryption (protocol v2 — breaking change for mixed rooms)

- **Deterministic room salt + PBKDF2→HKDF (protocol v2):** Encrypted rooms now use deterministic room-scoped key derivation and explicit protocol-version and password negotiation at join time, distinguishing wrong passwords from incompatible protocol versions.
- **Mixed 2.0.0 / 2.1.0 encrypted rooms are unsupported:** All members of an encrypted room must upgrade together to 2.1.0.
- **Legacy encrypted chat history:** Team chat history encrypted under 2.0.0 cannot be decrypted with protocol v2 keys; start a fresh encrypted room or archive legacy encrypted chat after all peers upgrade to 2.1.0 (local workspace files and local AI agent conversations are preserved).

### Packaging, updates & platform notes

- **Dependency updates:** Updated the Git integration, installer updater, WebSocket library, and local inference engine and refreshed their production dependencies to address published advisories.
- **Workspace-aware packaging & native rebuilds:** Set `build.npmRebuild: false`, added direct `@electron/rebuild` (`^4.0.3`) and `npm run rebuild:native`, updated local packaging scripts to rebuild `node-pty` and pass `--publish never`, aligned Node.js engine requirement to `>=22.12.0`, and refreshed `package-lock.json` (removing obsolete `better-sqlite3` and native Tree-sitter entries).
- **macOS update path:** macOS builds now generate both `.dmg` and `.zip` (plus `latest-mac.yml`) for `electron-updater` compatibility. In-app macOS auto-updates require a signed release `.zip` alongside the `.dmg`; unsigned or manual macOS users should update by downloading the `.dmg` directly from GitHub Releases.
- **Installer size vs installed footprint:** On Linux x64, measured pre-release 2.1 builds are ~312 MB compressed for `.deb` (~502 MB AppImage) and ~1.12 GB extracted on disk (compared to 2.0.0's 328 MB `.deb`, 542 MB AppImage, and 1.38 GB extracted footprint; `app.asar` dropped from 201 MB to 29.5 MB). Final sizes for all platforms are measured from the published 2.1.0 release artifacts.
- **External tool prerequisites & platform scope:** Linux x86-64 builds were verified end to end on Ubuntu; Windows and macOS installers are built by CI and covered by cross-platform unit/lint/type checks. Debuggers (`debugpy`, `gdb`, `dlv`, standalone Microsoft `vscode-js-debug` DAP archive) and language servers (`pylsp`, `gopls`, `clangd`, `rust-analyzer`) require separate installation; C# uses `dotnet run --file` on .NET SDK 10+ and requires `dotnet-script` on older SDKs or `.csx` files. Arbitrary VS Code extension compatibility varies because Kalynt implements a subset of the VS Code API.

### Reliability & feature changes

#### Collaboration & P2P (QA-07..10, QA-31, QA-33)
- **Shared Files reliability:** Attached Shared Files to the single canonical live password-aware Yjs document (`useYDoc`), seeded peer presence immediately, switched to WebRTC-friendly 64 KiB chunking with SHA-256 checksum verification on download, and surfaced explicit local-only, sending, receiving, incomplete, and ready states.
- **Cold & warm invite links:** Queued validated startup `process.argv` and macOS `open-url` `kalynt://` deep links until the renderer consumes them once (`deep-link:consume`), with `#lock=1` invites opening directly on the password prompt.
- **Presence & room authentication:** Rebound awareness listeners and `memberSyncService.updateAwareness` across provider reconnects (fixing stale "Only you" counts after setting a room password), added Join-time password probing (`waitForRoomAuth`), inline password retry in Team Chat, and explicit distinction between key-configured, authenticated, wrong-password, password-required, and incompatible Kalynt 2.0 protocol states.
- **Durable moderation & Lift ban:** Added ECDSA-signed `bannedRecords` with live and rejoin disconnect enforcement and a persistent Banned section in Members so owners and admins can always locate banned users and lift bans.

#### Editor, Git & Workspace Search (QA-05, QA-11, QA-17..19)
- **Monaco diff & transition reliability:** Isolated diff models under `kalynt-diff://` with strict detach-before-dispose ordering (never disposing main-editor models), and suppressed benign Monaco/Abort `Canceled` errors during split, tab-close, and workspace-switch transitions without hiding unexpected errors.
- **TS/JS workspace discovery:** Applied ignore rules strictly to workspace-relative path segments (fixing false `TS2307` errors inside workspaces under ignored parent names such as `.cache`, `build`, or `out`) and aligned discovery across `.ts/.tsx/.d.ts/.mts/.cts/.js/.jsx/.mjs/.cjs`.
- **Format on Save & Auto-save clarity:** Standardized manual-save-only formatting (`afterDelay` and `onFocusChange` auto-saves skip formatting to avoid cursor/undo disruption), aligned General Settings copy, and added formatter-error fallback with warning notifications.
- **Safe multi-remote Git checkouts:** Selecting a remote branch now creates or reuses an explicit local tracking branch (`<short>` or `<remote>-<short>`) instead of detaching HEAD when multiple remotes share a branch name, and pushes renamed tracking branches cleanly.
- **Editor recovery, atomic saves & buffer-aware search:** Unsaved editor buffers survive workspace switches and normal restarts with atomic owner-only persistence and synchronous close flush; saves detect disk conflicts and preserve UTF-8 BOM, line endings, permissions, and symlinks; workspace search/replace operates on open buffers with recursive globs, brace alternatives, and regex lookaround/capture fidelity.

#### Language Servers, Debugging, Runtimes & Process Cleanup (QA-06, QA-20..23, QA-26, QA-27, QA-32)
- **LSP notifications & Python discovery:** Routed document lifecycle messages (`initialized`, `didOpen`, `didChange`, `didSave`, `didClose`) as true JSON-RPC notifications (fixing `clangd` and `rust-analyzer`), forwarded pushed `textDocument/publishDiagnostics` to Problems and Monaco markers, shared Python interpreter discovery (`venv`/managed/`python3`/`python`), and eliminated unhandled `ERR_STREAM_DESTROYED` rejections when a language server is missing or exits early.
- **DAP Scopes & Node debugging:** Implemented `debug.getScopes(sessionId, frameId)` end-to-end with stale root cleanup on step/frame switch/stop; replaced the nonexistent `@vscode/js-debug-dap` npm recommendation with standalone Microsoft `vscode-js-debug` (`js-debug-dap`) archive discovery, `startDebugging` child-session TCP handshake, and lifecycle error diagnostics.
- **Runtimes, Runner & Shutdown:** Preserved `rustup-init` / `rustup-init.exe` basename in the built-in Rust installer; added .NET 10+ `dotnet run --file` support for standalone `.cs` files alongside `.csproj`/`.csx`/`dotnet-script` detection and F# `fsi`; sanitized unsaved Nim temp module names with awaited cleanup; wired active `TaskRunnerService` process trees into `stopEverythingWithDetails()` and "Stop all processes"; and ensured Linux `libffmpeg.so` `LD_LIBRARY_PATH` setup for `node-llama-cpp` probes.

#### AI, Workspace Review, Extensions & Browser Mode (QA-12, QA-24, QA-25, QA-28..30, QA-34)
- **Local servers & honest cloud adapters:** Added loopback Ollama/LM Studio support; separated live 200 model catalogs (including empty/filtered responses) from explicit offline fallbacks and auth/rate-limit errors; tracked terminal stream finish signals across DeepSeek, Kimi, GLM, and Gemini so truncated streams preserve partial output and surface an incomplete/truncated state instead of reporting completion.
- **Workspace Review scope & cancellation:** Added `sampled` vs. `full` coverage with pre-review limit disclosure, discovered/analyzed/omitted/clipped counts by reason, reviewed line ranges, and explicit `completed`, `partial`, `canceled`, and `failed` outcomes.
- **VS Code extensions & color themes:** Registered extension-contributed commands in the Command Palette with on-demand activation, `showInformationMessage` notifications, and removal on disable/uninstall; added contributed JSONC VS Code color themes in Settings and the Command Palette (`Preferences: Color Theme`) with CSS/Monaco token mapping, persistence, and automatic uninstall fallback.
- **Browser preview mode (`dev:web`):** Disabled or explicitly explained desktop-only actions such as Open folder instead of failing as a silent no-op, and fixed browser-mode agent session responses.
- **Testing & CI:** Expanded desktop regression suite to 150+ tests across `electron/` and `src/`, updated `smoke.cjs` PTY contract assertions and packaged `app.asar` version/bundle checks, and added ESLint + fixture type-checking to CI.

## [v2.0.0] - 2026-10-19

Kalynt 2.0 is a ground-up rebuild of the interface and a reliability pass over every backend service. It is the first stable release.

### A new interface

The whole renderer was rebuilt from scratch on a small design system, replacing the previous UI.

- **Home and workspaces.** A home screen to create a workspace, open a folder, clone a repository or join a session, plus recent workspaces. Each workspace now remembers its own folder, open tabs and last state (previously one folder was shared by every workspace).
- **Code view.** Explorer (virtualised tree, drag to move), workspace search with replace preview, source control (stage, commit, branches, diff view), Monaco editor with split view and breadcrumbs, a bottom panel with Terminal, Output, Build and Debug, and the agent panel. Every region fails independently, so one crash no longer takes down the window.
- **Tasks, History and Shared files** are full-page views: a shared task board, the real git log grouped by day with search and author filters, and peer-to-peer file sharing.
- **Command palette** (`Ctrl+P` for files, `Ctrl+Shift+P` for commands, `#` for workspaces), keyboard shortcuts for every view, and a single dialog for extensions and language runtimes.
- **Settings** reorganised into General, Models and keys, Security, Members, Network, Performance, Advanced and About.
- **Light and dark themes** that also cover Monaco and the terminal; Instrument Sans and JetBrains Mono are bundled, so nothing loads from Google Fonts.
- **New app icon** to match the new interface.
- Every UI file is under 500 lines; the old 139 KB agent panel and similar monoliths are gone.

### Agent and AI

- **Six cloud providers.** DeepSeek, Kimi (Moonshot AI) and GLM (Z.ai) join Anthropic, OpenAI and Google, each with its own key in Settings → Models and keys.
- **Current models only.** Claude Opus 5.5, Fable 5.1, Sonnet 5.5 and Haiku 5.5; GPT-6.1 Sol, GPT-6 Astra and GPT-6 Luna; Gemini 4 Argon, 3.8 Flash and 3.5 Flash-Lite; DeepSeek V4 Pro and V4.1 Flash; Kimi K3; GLM-5.3. The previous IDs (GPT-4o, Gemini 2.5, Claude 4) are gone. Kalynt also reads each provider's live model list with your key, so new models appear without an update and retired ones drop out; a saved choice of a retired model moves to the current default.
- **An AI gateway in the main process.** Every cloud request goes through it, so API keys are used only by the main process; once a key is saved, the interface keeps no copy and only knows which providers have one. Each protocol has a dedicated adapter: the official Anthropic SDK (adaptive thinking, effort, prompt caching, server-side fallbacks), OpenAI's Responses API (stateless, with encrypted reasoning passed back), Gemini (thought signatures), and the OpenAI-compatible APIs of DeepSeek, Kimi and GLM (their thinking modes, with reasoning passed back as they require). Rate limits and overloads are retried before anything has streamed, and errors say what to do.
- **A rebuilt agent.** The agent loop and its tools were rewritten:
  - Native tool calling on every cloud provider, and a text tool protocol for local models that also understands the `<tool_call>` and JSON forms local models tend to use.
  - Tools to read, list, find (glob) and search (grep) files; edit by exact replacement (the agent must read a file before changing it); write, delete and move; run commands in your shell, in the foreground or in the background with output checks and stop; web search and page reading; a plan; semantic search over AIME's index; diagnostics; git status and diff. Independent reads run in parallel.
  - Edits to Python, JavaScript, JSON and shell files are syntax-checked as they're made, and `get_diagnostics` runs the project's own TypeScript compiler, `go vet` or `cargo check`.
  - Three approval modes: *Ask before changes*, *Auto-edit* and *Full auto*. Commands that look destructive or need elevated rights always ask. Approve once, allow similar commands for the chat, or decline with a note the agent sees.
  - **Undo** restores every file a run changed, created or deleted.
  - Live streaming of text, reasoning and tool calls; diffs and command output in the conversation; a plan checklist; *Stop* that kills running commands; *Continue* after 60 steps; automatic summarizing of long conversations; adjustable effort (Low to Max).
  - Conversations are saved per workspace by the main process and survive restarts. Conversations from 1.x are imported once.
- **Code review, task steps and inline completions** work with every provider, and use the model you picked for the agent when it has a key.
- **API keys are checked against the provider's model list,** which costs nothing and does not depend on any model still being served.
- **Local models (AIME).** The engine was rewritten on node-llama-cpp's current API: streaming, cancel, JSON-schema output, a queue so two requests don't fail with "no sequences left", speculative decoding with a draft model, and plain-language errors (damaged file, not enough memory, unsupported quantization).
- **MemoryGuard** unloads a local model before the machine starts swapping, and optionally after a period of inactivity. New *Local model memory* settings cover the context window, GPU offload, batch size, threads and reserved RAM, and power modes feed into inference tuning.
- **Model downloads** can pause and resume, survive servers that ignore `Range` requests, and clean up partial files when cancelled.

### Running, building and debugging

- **Run** supports 25 languages and runs the real file from the workspace. Arguments are parsed like a shell would, without ever invoking one.
- **Build** only runs real build tasks (it previously fell back to the first task, which could be a dev server), and `tasks.json` with comments and trailing commas parses.
- **The debugger was rewritten** (from 2,020 lines to five focused modules) with a corrected Debug Adapter Protocol handshake: Python (debugpy), Node.js (js-debug), C/C++ (GDB) and Go (Delve, with an install hint when it's missing). Breakpoints set before launch are honoured.
- **Language runtimes:** a catalogue of 34 runtimes with detection, install and uninstall.
- **"Stop all processes"** and quitting the app now stop only processes Kalynt started (including everything running inside its terminals). Previously, processes were killed by port, which could hit unrelated programs.

### Security and reliability

- Run and package-manager commands no longer go through a shell; they are argument lists. Build tasks that `tasks.json` declares as `shell` tasks still run in a shell, as in VS Code.
- One path validator, with symlink resolution, guards every file operation (four diverging copies were merged).
- Git: tokens are passed per command and old tokens stored in `.git/config` by earlier versions are removed; clone rejects option-like and `file://` URLs.
- Secure storage writes are atomic and owner-only.
- Extensions download only from Open VSX, VSIX archives cannot write outside their folder, and the extension host runs with a restricted environment.
- The signaling server binds to `127.0.0.1`.
- Terminal: killing a terminal now reports its exit, and terminals kill their whole process tree.
- Production builds keep `console.error` and `console.warn`, so failures on users' machines can be diagnosed.
- Agent web requests stay on the public internet: hosts are resolved and every redirect is checked, and reading a local or private address needs your approval.

### Updates and packaging

- **Packaged builds can load the local AI engine.** Installers shipped node-llama-cpp without the packages it depends on, so local models could not load outside a development build. A build step now copies its full dependency set.
- The updater no longer offers an older release as an "update" (electron-updater enables downgrades whenever a channel is set).
- Release notes in either format display correctly in the update dialog.
- Builds no longer accumulate stale chunks in `dist-electron`, so installers don't ship dead code.

### Removed

- The "26 agentic services" layer (goal stack, intent classification, learning service and others) was removed: none of it was wired into the agent.
- The previous agent (`agentLoopService`, `ideAgentTools`, tool cache, cycle detection, per-size prompt files, `shadowWorkspaceService`) and the old chat store were replaced by the new agent.
- Document checkpoints (they snapshotted an unrelated empty document), the autonomous monitor toggle and the inline edit widget.
- Inline AI completions are now off by default (Settings → General), and the artificial 2-second splash delay is gone.

### Known issues

- Seven renderer files (for example `aimeService.ts` and `p2pService.ts`) are still over 500 lines.
- The local-model tool protocol was verified with parser tests, not with a real model run.
- There is no unit-test suite in the repository yet; 2.0.0 was verified with end-to-end checks against the built app, and the provider adapters against a mock server that speaks each provider's protocol.

## [v1.0.5-beta] - 2026-02-27

### Major Architecture Update: Agentic AI System

This release introduces a comprehensive agentic architecture overhaul with 26 new services enabling autonomous decision-making, tool orchestration, and intelligent task execution.

#### Phase 1: Critical Reliability

- **Transaction Service**: ACID-compliant file operations with shadow file system and commit/rollback support for writeFile, replaceInFile, and fuzzyReplace tools
- **Cycle Detection Service**: State fingerprinting with three detection patterns (repetition, oscillation, stagnation) and automatic cycle breaking with randomized backoff
- **Tool Cache Service**: LRU cache with TTL invalidation, file dependency tracking for automatic invalidation, and hit rate monitoring
- **LSP Integration**: Enhanced shadow workspace with real-time diagnostics validation via Language Server Protocol
- **AIME Expansion**: Expanded from 10 to 50+ supported file extensions covering all major programming languages including TypeScript, Python, Go, Rust, Java, C/C++, C#, Ruby, PHP, Swift, and many more

#### Phase 2: Enhanced Autonomy

- **Goal Stack Service**: Hierarchical task planning with goal decomposition strategies, dependency management, retry logic, and plan persistence
- **Intent Classification Service**: 14 task categories (code_generation, debugging, refactoring, etc.) with regex pattern matching and keyword scoring
- **Confidence Scoring Service**: Tool performance tracking with historical success rates, context-aware confidence scoring, and auto-approval for high-confidence operations
- **Learning Service**: Correction history database with pattern matching for similar errors and adaptive tool selection based on historical performance
- **Enhanced Agent Loop**: Full integration of all Phase 2 services with hierarchical goal execution, intent-based routing, and confidence-driven tool selection

#### Phase 3: Advanced Capabilities

- **File Watcher Service**: Incremental AIME updates with configurable ignored patterns, debounced change processing, and batch handlers
- **Symbol Service**: Comprehensive symbol relationship tracking with symbol graph (classes, functions, variables), relationship types (extends, calls, references), impact analysis for refactoring, and inheritance hierarchy tracking
- **Semantic Operation Service**: High-level refactoring operations including extract method, rename symbol (with reference updates), move symbol (with import updates), and inline variable
- **Dependency Analysis Service**: Tool call dependency analysis with dependency graph construction, topological sort with parallel execution grouping, critical path identification, and resource conflict detection

#### Phase 4: Performance Optimization

- **Parallel Execution Service**: Concurrent tool execution with concurrency management (configurable limits), retry logic with exponential backoff, timeout handling, and execution plan optimization
- **Context Assembly Service**: Priority-based context management with critical context protection, token budget management, focus-based assembly, and intelligent deduplication
- **Token Optimization Service**: Context window optimization with compression strategies (comment removal, whitespace reduction, summarization), conversation window management, and token estimation

#### Security & Reliability Hardening
- **Dynamic Code Execution Eliminated (CRITICAL)**: Removed unsafe `new Function()` for dynamic imports in `llm-inference.ts`. Now uses direct ESM `import()` with proper file URL conversion for Windows compatibility.
- **Shell Command Injection Prevention (CRITICAL)**: Added PID validation (numeric format, range checks) and port validation to `nuke-handler.ts`. Replaced string interpolation with validated parameters to prevent command injection attacks.
- **Safe JSON Parsing Infrastructure**: Created `safeJson.ts` utility with `safeJsonParse`, `safeJsonStringify`, and localStorage wrappers that provide type-safe JSON handling with validation and error recovery.
- **Content Security Policy Strengthened**: Added `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, and `frame-ancestors 'none'` directives to prevent XSS, clickjacking, and form injection attacks.
- **Extension Host Promise Timeout Fix**: Fixed promise in `extensionHostProcess.ts` that never rejected on timeout. Now properly rejects with timeout error, preventing hung operations.
- **Terminal Race Condition Fixed**: Added `cleanupTimers` Map to track and clear existing timers before creating new ones in `terminalService.ts`. Prevents duplicate cleanup attempts and race conditions during terminal destruction.
- **P2P Service Race Condition**: Added `isDestroyed` flag to prevent operations on destroyed P2P service instances, fixing race conditions in rate limiter cleanup.
- **Error Handling Improvements**: Fixed all empty catch blocks across `workspaceScanService.ts`, `agentLoopService.ts`, and `file-system.ts` - now log errors with context instead of silently swallowing them.
- **JavaScript Search Fallback**: Implemented `performJSSearch()` function in `file-system.ts` with regex pattern matching, file filtering, and result limiting. Provides fallback when ripgrep is unavailable.
- **Strict Type Safety Infrastructure**: Created `electron-api.ts` with comprehensive TypeScript interfaces for all Electron APIs, replacing 75+ `any` type assertions with proper type definitions.

#### Critical Bug Fixes
- **Terminal Flashing Fix**: Fixed infinite re-render loop in `useTerminalManager.ts` caused by useEffect dependencies. The effect was updating `tabs` state while depending on it, causing constant flashing and preventing user input. Now runs only once on mount with proper initialization guard.
- **P2P Decryption Infinite Loop**: Fixed infinite loop in `UnifiedAgentPanel.tsx` decryption effect that depended on `decryptedCache` while updating it. Now uses functional state updates to avoid dependency cycles.
- **Session Sync Dependencies**: Fixed missing/stale dependencies in chat session sync effect, preventing stale closures and session synchronization failures.
- **useAgent Stale Closure**: Restructured `useAgent.ts` into two separate effects - one for config updates, one for initialization - preventing stale closures where callbacks captured initial config values.
- **AgentService Memory Leak**: Added try-catch with cleanup in `agentService.start()` to ensure YJS observers are unregistered if initialization fails, preventing memory leaks on repeated start/stop cycles.
- **NodeJS Type Fix**: Changed `NodeJS.Timeout` to `ReturnType<typeof setTimeout>` in `UnifiedAgentPanel.tsx` for browser compatibility.

#### Major Bug Fixes (Phase 2)
- **Scroll Performance**: Added debouncing to scroll effect and removed `agent.activityLog` from dependencies to prevent excessive re-renders during agent operations.
- **Dead Code Removal**: Removed empty useEffect at lines 201-209 that was running on every message change without functionality.
- **IndexedDB Error Handling**: Added proper `onerror` handlers and Promise rejections for all IndexedDB operations in `loadSuggestions()` and `saveSuggestions()`.
- **Unused Props Marked**: Marked `currentFile`, `currentFileContent`, and `onRunCommand` props as deprecated since they're not used internally but kept for API compatibility.
- **Tool Confirmation Race Condition**: Fixed race condition where pending tool confirmations would block the agent loop if component unmounted. Now properly rejects pending confirmations on cleanup.

#### Minor Improvements (Phase 3)
- **Store Access Pattern**: Fixed architectural issue where `agentService` accessed Zustand store directly. Now `loadedModelId` is passed through proper dependency injection from React layer via `setLoadedModelId()` method.
- **Timeout Cleanup**: Added cleanup for `typingTimeoutRef` and `scrollTimeoutRef` in component unmount effect to prevent state updates on unmounted components.

#### Windows Compatibility Fix
- **AI Engine Loading on Windows**: Fixed ESM loader error "Received protocol 'c:'" on Windows. The `dynamicImportESM` function in `llm-inference.ts` now converts file paths to `file://` URLs using `pathToFileURL()` before passing to dynamic import, ensuring Windows absolute paths (e.g., `C:\Users\...`) are properly handled by the ESM loader.

#### UI & Management Services

- **Task Complexity Service**: Complexity estimation based on scope, uncertainty, dependencies, risk, and novelty factors with 5 complexity levels (trivial to very_complex)
- **Iteration Allocation Service**: Dynamic iteration budget allocation with bonus grants, early termination detection, and budget compression for well-progressing tasks
- **Progress Monitoring Service**: Real-time progress tracking with milestones, activity logging, comprehensive statistics, and listener-based updates
- **User Confirmation Service**: Multi-file change confirmation with risk assessment (low/medium/high/critical), batch operations, preview generation, and partial approval support
- **Cycle Notification Service**: UI notifications for detected cycles with severity levels, auto-dismiss, resolution tracking, and suggested actions

### Improvements & Fixes

#### Agent & AI
- **Retry Logic**: Added retry mechanism with exponential backoff for AI analysis operations
- **Duplicate Filtering**: Suggestions are now deduplicated based on action-target-description hash
- **Type Safety**: Improved TypeScript types in mission history handling

#### Debugging
- **js-debug-dap Support**: Node.js debugging now uses VS Code's official js-debug-dap adapter instead of legacy inspector protocol
- **Improved launch.json Parsing**: Fixed comment removal to handle URLs correctly (http:// no longer breaks parsing)
- **DAP Reliability**: Added initialized event handling and proper adapter lifecycle management
- **Event Listener Management**: Added proper event listener tracking and cleanup in debug sessions

#### Shadow Workspace
- **LSP Session Management**: Automatic LSP session startup for supported languages with document synchronization
- **Language Mapping**: Added comprehensive language ID mapping for LSP compatibility
- **Real-time Validation**: Diagnostics are now requested after document changes are synchronized

#### Security
- **Event Listener Isolation**: Added event listener maps to prevent cross-session pollution
- **Launch Argument Filtering**: Non-DAP properties are filtered from launch configurations

#### Architecture
- **P2P Improvements**: Signaling server implementation for WebRTC connection establishment
- **Workspace Trust**: Added workspace trust hooks for security-sensitive operations

### Files Added
- 26 new service files in `apps/desktop/src/services/` for agentic architecture
- `apps/desktop/electron/services/lspService.ts` - LSP bridge implementation
- `apps/desktop/electron/signalingServer.ts` - WebRTC signaling server

### Files Modified
- `apps/desktop/src/services/aimeService.ts` - Expanded to 50+ file extensions
- `apps/desktop/src/services/shadowWorkspaceService.ts` - LSP integration
- `apps/desktop/src/services/agentService.ts` - Retry logic and duplicate filtering
- `apps/desktop/src/services/p2pService.ts` - Removed unused method causing TS warning
- `apps/desktop/src/components/ide/terminal/useTerminalManager.ts` - Fixed infinite loop in shell initialization
- `apps/desktop/src/components/UnifiedAgentPanel.tsx` - Fixed infinite loop in P2P decryption, fixed session sync dependencies
- `apps/desktop/src/hooks/useAgent.ts` - Fixed stale closure by restructuring effects
- `apps/desktop/src/services/agentService.ts` - Fixed memory leak with proper observer cleanup
- `apps/desktop/electron/handlers/llm-inference.ts` - Windows path fix for ESM dynamic imports
- `apps/desktop/electron/handlers/debug.ts` - js-debug-dap support, improved parsing
- `apps/desktop/electron/handlers/file-system.ts` - Path validation enhancements
- `apps/desktop/package.json` - Updated dependencies

## [v1.0.4-beta] - 2026-02-16

### Key Highlights

#### Unified & Modern UI
- **Redesigned Settings Panel:** Completely rebuilt `UnifiedSettingsPanel` with a sleek, glassmorphism-based design, proper sidebar, responsive tabs, and a dedicated "Danger Zone".
- **Streamlined Agent Header:** Simplified `UnifiedAgentPanel` header by removing cluttered buttons and adding a unified "Configure AI" entry point.
- **Compact Mode Switcher:** Added pill-style toggles for "Cloud" vs "Local" AI modes and "Chat" vs "AI Scan" tabs.

#### Persistent Chat History
- **Automatic Saving:** AI conversations are now automatically saved to a local SQLite/JSON database.
- **History Panel:** Added a "Previous Chats" overlay for browsing, renaming, and deleting past sessions.
- **Session Management:** Users can now pick up exactly where they left off.

#### Resizable Panels Everywhere
- **Draggable Agent Sidebar:** The right-hand Agent panel is now fully resizable.
- **Consistent Layout:** Resizing logic matches Terminal and File Explorer behavior.

### Improvements & Fixes

#### Performance & Stability
- **Resource Monitor:** Fixed crash caused by missing iVRAM (Integrated VRAM) stats on some systems.
- **Build Stability:** Resolved numerous TypeScript errors and unused variable warnings blocking production builds.
- **File Watcher:** Optimized watcher to prevent over-firing during workspace indexing.
- **Resize Lifecycle (BUG-001):** Fixed resize listener lifecycle in `IDEWorkspace.tsx` to prevent memory leaks.
- **Agent Service (BUG-009/010):** Added immediate state sync for callbacks and introduced error type classification.
- **Member Sync (BUG-002/003):** Improved promise handling and prevented double-processing in `MemberSyncService`.

#### Collaboration & P2P
- **P2P Hardening (SEC-007/BUG-011/012):** Added rate limiter cleanup and fixed peer count consistency in `p2pService.ts`.
- **Encryption Flow (BUG-007):** Added proper error handling for encryption initialization failures.
- **State Sync (BUG-005/006):** Fixed race conditions in salt listener setup in `useYjs.ts`.

#### AI & Agent Panel
- **Scan Stability (BUG-008):** Added `isMounted` checks to prevent state updates on unmounted scan loops.
- **Error Handling (BUG-004):** Introduced `AnalysisTimeoutError` for better feedback during long AI scans.
- **Action Handlers (FEAT-001):** Implemented a new "Suggest Action" handler in the agent service.

#### Security
- **Electron Sandboxing (SEC-001):** Enabled renderer sandboxing for enhanced process isolation.
- **Import Validation (SEC-002):** Added module path validation before dynamic imports in LLM inference.
- **Deep Link Security (SEC-003):** Implemented validation for application deep links to prevent injection.
- **Env Var Filtering (SEC-004):** Whitelisted safe environment variables for child processes in the debugger.
- **Path Sanitization (SEC-006):** Sanitized entry point paths in the debug handler to prevent traversal.
- **Update Integrity (SEC-008):** Added validation for update tokens and metadata.
- **XSS Mitigation:** Replaced unsafe HTML rendering with `react-syntax-highlighter` in code blocks.
- **Filesystem Hardening:** Enhanced path validation logic to resolve symlinks before checking bounds.

#### Linux Compatibility
- **Fixed Crash on Launch:** Disabled window transparency on Linux platforms to prevent segmentation faults common on Wayland and modern Ubuntu versions.
- **Early Path Resolution:** Fixed a critical crash caused by accessing `app.getPath('userData')` before the Electron app was ready.
- **Native Module Synchronization:** Rebuilt `node-pty` and `better-sqlite3` specifically for Electron 28 to resolve ABI-related segmentation faults.
- **Binary Naming:** Fixed an issue where the executable was incorrectly named `@kalyntdesktop`. It is now correctly named `kalynt`.
- **Permission Fixes:** Updated terminal session storage to use `userData` directory instead of `process.cwd()`, preventing crashes when launched from read-only environments.
- **Stability Flags:** Integrated `--disable-software-rasterizer` and `--no-sandbox` into development scripts for maximum reliability on modern distributions.
- **Icon Support:** Improved desktop integration by using PNG icons specifically for Linux builds.

#### Documentation
- Updated licensing information to clearly distinguish between AGPL-3.0 core modules and Proprietary Pro modules.
- Removed emojis from documentation for a cleaner, professional look.

### Architecture

#### Chat Store
- Introduced dedicated `chatStore` (Zustand + Persistence) to manage sessions independently of main application state.

#### Agent Loop Config
- Updated `AgentLoopConfig` types to support dynamic model overrides per session.

## [v1.0.3-beta] - 2026-02-03

### Team Collaboration Fixes

#### Workspace Sharing Bug Fixed
- **Issue**: When sharing a workspace link, the joiner would see "Shared Space" instead of the actual workspace name
- **Fix**: Workspace name is now included in the invite link URL fragment (`#n=WorkspaceName`) and parsed when joining

#### Chat Encryption Fixed
- **Issue**: Messages in the collaboration chat appeared encrypted/unreadable - decryption was failing
- **Root Cause**: Each peer was independently generating their own random encryption salt, resulting in different derived keys
- **Fix**: Encryption salt is now shared via the Yjs awareness protocol:
  - Room creator broadcasts their salt to all peers
  - Joiners receive and use the creator's salt before deriving their encryption key
  - All peers now use the same salt → same key → successful decryption

#### Connection Race Condition Fixed
- **Issue**: Users joining with a password could end up in different P2P rooms
- **Root Cause**: Password was stored in localStorage AFTER setting the current space, causing `useYDoc` to connect before the password was available
- **Fix**: Password is now stored BEFORE triggering the space change, ensuring both users join the same encrypted room (`kalynt-{spaceId}#{password}`)

### Security Hardening

#### Command Injection Prevention
- Added allowlists for safe commands in `dependencyManager.ts` and `debug.ts`
- Commands are validated against known-safe package managers and debugger binaries before execution
- Python module checks now validate against allowlist before spawning

#### XSS Protection Enhanced
- Improved `sanitizeContent()` to also encode `&` character (OWASP recommendation)
- All HTML special characters now properly escaped: `& < > " ' /`

#### Credential Storage Hardened
- Removed insecure base64 fallback when Electron's safeStorage is unavailable
- Now properly rejects credential storage when encryption is not available
- Prevents plaintext credential storage on systems without keychain access

#### Path Traversal Prevention
- Added symlink resolution using `fs.realpathSync()` before path validation
- Prevents symlink-based escapes from workspace directory
- Catches both `../` traversal and symlink attacks

#### Environment Variable Protection
- Created whitelist of safe environment variables for child processes
- Prevents leaking sensitive data (API keys, tokens) to user-executed code
- Safe vars include: PATH, HOME, NODE_ENV, language-specific paths

#### Content Security Policy
- Added CSP headers to Electron BrowserWindow
- Restricts script sources to 'self' and required API endpoints
- Prevents XSS attacks from loading external malicious scripts

### Bug Fixes

#### Offline LLM ESM Loading Fixed
- **Issue**: Offline AI engine failed to load with "require() of ES Module not supported" error
- **Root Cause**: Bundler was converting dynamic `import()` to `require()` for node-llama-cpp
- **Fix**: Added `dynamicImportESM()` helper using Function constructor to prevent bundler transformation

#### Memory Leak in Salt Listener Fixed
- **Issue**: Salt listener in useYjs was never removed on component unmount
- **Fix**: Added `saltListenerRef` to store listener and proper cleanup in useEffect return

#### FileTransferService Race Condition Fixed
- **Issue**: Rapid init/destroy cycles could register duplicate observers
- **Fix**: Added `initSequence` tracking to invalidate stale setTimeout callbacks

#### AgentService Promise Handling Fixed
- **Issue**: Timeout promise didn't properly handle abort and leaked event listeners
- **Fix**: Proper abort rejection and cleanup of event listeners using `.finally()`

#### Base64 Binary Data Fixed
- **Issue**: `storageService.ts` used `fromCodePoint`/`codePointAt` instead of `fromCharCode`/`charCodeAt`
- **Fix**: Corrected to use byte-appropriate methods for Uint8Array serialization

### Files Modified
- `apps/desktop/src/services/p2pService.ts` - Added `spaceName` parameter to link generation/parsing
- `apps/desktop/src/components/CollaborationPanel.tsx` - Fixed join flow race condition, use parsed workspace name
- `apps/desktop/src/hooks/useYjs.ts` - Salt sharing, memory leak fix for salt listener
- `apps/desktop/electron/terminal/dependencyManager.ts` - Command injection prevention
- `apps/desktop/electron/handlers/debug.ts` - Binary/module allowlists for security
- `apps/desktop/electron/handlers/safeStorage.ts` - Removed insecure fallback
- `apps/desktop/electron/handlers/file-system.ts` - Symlink resolution for path validation
- `apps/desktop/electron/handlers/code-execution.ts` - Environment variable whitelist
- `apps/desktop/electron/handlers/llm-inference.ts` - ESM dynamic import fix
- `apps/desktop/electron/main.ts` - Added CSP headers
- `apps/desktop/src/components/UnifiedAgentPanel.tsx` - Enhanced XSS sanitization
- `apps/desktop/src/services/fileTransferService.ts` - Race condition fix
- `apps/desktop/src/services/agentService.ts` - Promise handling fix
- `apps/desktop/src/services/storageService.ts` - Binary encoding fix
