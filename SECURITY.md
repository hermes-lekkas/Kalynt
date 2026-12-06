# Security Policy

## Security Philosophy

Kalynt is built around a local-first, least-privilege security model. We assume networks are untrusted, isolate the UI renderer from Node.js, and keep credentials inside the operating system's keychain.

### Core Principles

1. **Local-First:** Code, conversations, recovery drafts, and search indexes stay on your machine unless you explicitly choose cloud AI or P2P collaboration.
2. **Post-Quantum End-to-End Encryption (Protocol v3):** Shared workspaces use native Rust Post-Quantum MLS (RFC 9420 `draft-ietf-mls-pq-ciphersuites`, suite `0x0022`: `ML-KEM-1024 / AES-256-GCM / SHA-384 / ML-DSA-87`), Composite `Ed25519 + ML-DSA-87` device identities, and `AES-256-GCM-SIV` + `BLAKE3` encrypted local persistence.
3. **Least Privilege:** The renderer runs sandboxed without Node.js access, extensions execute in a separate process with a restricted environment, and agent modifications require approval unless you explicitly opt into *Auto-edit* or *Full auto*.
4. **Transparency:** Kalynt is free and open-source under AGPL-3.0-only for public inspection and audit.

---

## Supported Versions

| Version | Supported | Notes |
| --- | --- | --- |
| **2.2.x** | Yes | Current stable release (Electron 42, CodeQL hardened, collaboration protocol v2) |
| **2.1.x** | No | Superseded by 2.2.x; upgrade in place |
| **2.0.x** | No | Please upgrade to 2.2.x (save open files before updating) |
| **1.0.x (beta)** | No | Discontinued; please upgrade to 2.2.x |

---

## Security Architecture

### 1. Peer-to-Peer Collaboration Encryption (Protocol v3 — Post-Quantum MLS)

- **Native Rust Engine (`packages/native-core`):** All cryptographic primitives execute inside the native `kalynt-core` Rust sidecar with `zeroize` secret wiping so private keys never enter the Chromium renderer V8 heap.
- **Post-Quantum Group Messaging (RFC 9420):** Shared rooms use OpenMLS suite `0x0022` (`MLS_256_MLKEM1024_AES256GCM_SHA384_MLDSA87`), providing `O(log N)` epoch key rotation (Post-Compromise Security) and Forward Secrecy on member removal.
- **Genesis Owner Pinning & Explicit Admission:** Room invitations embed the creator's 256-bit `SHA-3-512` Composite `Ed25519 + ML-DSA-87` fingerprint (`v3-<uuid>-<ownerPeerId>`). Admission requires an explicit main-process confirmation dialog displaying the joining peer's fingerprint before issuing an MLS `Welcome`.
- **Optional Room Password (External PSK):** Setting a room password derives a 256-bit key via `Argon2id` (`>= 128 MiB`) and binds it into the MLS epoch schedule as an External PSK. Passwords are never embedded in invite links (`#lock=1`).
- **Hard v3 Cutover & Encrypted At-Rest Sync:** Legacy non-v3 rooms are explicitly rejected (no silent downgrade). Local IndexedDB room persistence (`roomPersistence.ts`) and AIME workspace snapshots are encrypted at rest with `AES-256-GCM-SIV` and authenticated with `BLAKE3`.
- **Signaling:** The built-in signaling server binds strictly to `127.0.0.1:4444`. Remote peers relay chunked 32 KB MLS envelopes (`MlsRelayMailbox`) over WebRTC; signaling relays never see decrypted workspace content.

### 2. AI Agent Safeguards

- **Approval modes:** *Ask before changes* (default) prompts before every edit, deletion, and command; *Auto-edit* applies file edits directly while prompting for deletions and commands; *Full auto* executes without prompting except for high-risk commands. Read-only file inspection and search never prompt.
- **Risky commands always prompt:** Regardless of mode, Kalynt requires explicit approval for `sudo`, recursive force deletes (`rm -rf`), `mkfs`/`dd`, force pushes, `git reset --hard`, `git clean -f`, pipe-to-shell downloads, `npm publish`, and similar operations. "Always allow" scopes only to safe command prefixes for the current chat — never inline execution flags (`node -e`, `python -c`) or shell operators.
- **Shell scope:** Approved agent `run_command` executions run in your shell with your OS user permissions (non-interactive environment). File tools remain confined to the workspace root via `validatePath`. Stopping a run terminates the full child process tree.
- **SSRF-guarded web access:** Agent web fetches execute in the main process with size and timeout limits. DNS resolution and every redirect hop are checked; private, link-local, and loopback hosts (`localhost`, `127.0.0.0/8`, `192.168.x.x`, `*.local`, etc.) are blocked unless explicitly approved.
- **Checkpoints & Undo:** Files are snapshotted before the agent's first write in a run and stored owner-only alongside the conversation (`agent-sessions/`). Deleting a conversation deletes its snapshots.
- **Prompt injection caution:** Untrusted repositories and web pages can contain adversarial instructions. Keep *Ask before changes* active on untrusted codebases.

### 3. Path Traversal & Filesystem Protection

- **Single path validator:** Every filesystem IPC handler validates paths through `electron/utils/pathValidator.ts`.
- **Symlink & boundary resolution:** Existing paths and new-file parent directories are resolved with `fs.realpath`, preventing `..` escapes, sibling-prefix collisions, and symlink traversal on POSIX and Windows (including drive/UNC normalization).
- **Atomic writes & permissions:** Editor recovery drafts, agent sessions, and secret stores are written atomically with owner-only permissions.

### 4. Secrets & Credentials

- **Native Rust Credential Vault (`AES-256-GCM-SIV` + `Argon2id` + `HKDF-SHA-512`):** Provider API keys (Anthropic, OpenAI, Google, DeepSeek, Moonshot, Z.ai), GitHub tokens, TURN credentials, room passwords, and Composite `Ed25519 + ML-DSA-87` private keys are encrypted via `AES-256-GCM-SIV` (RFC 8452) inside `kalynt-core`, with the Vault Master Key wrapped either by the OS keychain (`safeStorage`: Windows DPAPI, macOS Keychain, Linux Secret Service) or an optional user passphrase (`Argon2id`, 128–256 MiB). Legacy `secure-keys.json` secrets migrate automatically on startup.
- **Main-process isolation:** Cloud requests originate exclusively in the main-process AI gateway (`electron/ai/`); the renderer only learns whether a provider has a saved key.
- **Local inference servers:** Ollama and LM Studio connections are restricted to loopback addresses on this machine; optional server tokens are stored via `safeStorage`.
- **Git tokens:** Passed per command and never written into `.git/config`; legacy tokens found in `.git/config` are scrubbed, and `git clone` rejects option-like and `file://` URLs.

### 5. Process Isolation, Extensions & Updates

- **Renderer sandbox:** `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`.
- **Content Security Policy:** Applied to every response (`default-src 'self'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `frame-ancestors 'none'`). Fonts are bundled locally with no third-party style/font origins (`script-src` retains `unsafe-eval`/`unsafe-inline` solely for Monaco Editor).
- **No shell for Run/package managers:** Single-file Run, package manager operations, and `process` build tasks spawn with argument arrays (`shell: false`). Only `tasks.json` tasks explicitly typed as `shell` and approved agent commands invoke a shell.
- **Scoped process cleanup:** "Stop all processes" (`shutdown.ts`) terminates only Kalynt-spawned PTYs, `TaskRunnerService` executions, direct runs, builds, debuggers, package installs, agent commands, and AI requests — never unrelated OS processes.
- **Extensions & themes:** Downloaded only from Open VSX; VSIX archive extraction and JSONC color-theme `include` resolution reject path traversal; the extension host runs in a separate process with a filtered environment.
- **Deep links:** `kalynt://join/<roomId>` URLs are strictly validated (scheme, host, segment syntax, raw `..` check, query/hash sanitization) in the main process before reaching the renderer.
- **Updates:** Sourced from GitHub Releases, require explicit user approval before downloading, and disallow version downgrades.
- **Workspace MCP Servers:** Project-level `.kalynt/mcp.json` and `.vscode/mcp.json` servers are never auto-executed on opening a repository; each server configuration is fingerprinted and requires explicit user opt-in before spawning.

### 6. Official Download Channels & Release Verification

To protect against typosquatted websites, lookalike domains, and trojanized mirrors:

- **Official website:** `https://hermes-lekkas.github.io/Kalynt/`
- **Official source & installers:** `https://github.com/Hermes-Lekkas/Kalynt/releases`
- **No third-party download mirrors** are authorized. Treat search-engine ads or lookalike domains offering Kalynt installers as untrusted.
- **Offline Post-Quantum Root of Trust (`SLH-DSA-SHAKE-256s`, FIPS 205):** Kalynt pins its offline release verification public key in [`packages/native-core/src/crypto/trust-roots.txt`](packages/native-core/src/crypto/trust-roots.txt). Release manifests signed with the offline master key can be verified independently using `kalynt-core trust verify`.

---

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

**Contact:** [hermeslekkasdev@gmail.com](mailto:hermeslekkasdev@gmail.com)

Please include:
- A clear description of the vulnerability and affected Kalynt version
- Minimal reproduction steps or proof of concept
- Assessed impact and any suggested remediation

We aim to acknowledge reports within **48 hours** and provide a fix or mitigation plan within **14 days**.

---

## Security Changelog

### v2.2.0 (2026-12-04)
- **Electron & runtime dependency hardening:** Upgraded Electron to `42.11.18`, `simple-git` to `4.1.0`, `electron-updater` to `6.8.11`, `vite` to `7.3.8`, `uuid` to `11.1.1`, and `electron-builder` to `26.18.0`, resolving all runtime npm audit vulnerabilities (`npm audit --omit=dev` clean).
- **CodeQL static-analysis remediation (17 alerts resolved):**
  - Replaced regex-based HTML stripping in `electron/agent/web.ts` with a linear-time state-machine parser (`electron/agent/htmlToText.ts`), eliminating ReDoS and incomplete multi-character sanitization findings.
  - Enforced strict `http:`/`https:` URL protocol allowlisting on agent web fetches.
  - Removed `process.env.COMSPEC` shell fallback in `electron/handlers/code-exec/binaries.ts`.
  - Replaced dynamic code-interpolated paths in test harnesses with safe runtime bindings.
- **Traversal-safe archive extraction:** Removed the deprecated `extract-zip` dependency and standardized VSIX and tool archive extraction on `electron/utils/safeZip.ts`.
- **Git environment isolation (`simple-git` v4):** Added explicit stripping of unsafe `GIT_*`, `PAGER`, `EDITOR`, and `VISUAL` environment variables in `electron/handlers/git.ts`.
- **Sandboxed preload regression guard:** Replaced `node:crypto` usage in `electron/preload.ts` with Web Crypto `globalThis.crypto` and added automated `preload.test.mjs` verification so sandboxed preload bundles never regress to Node built-in imports.

### v2.1.0 (2026-11-21)
- **Collaboration protocol v2:** Deterministic room salt + PBKDF2→HKDF key separation (`AES-256-GCM` + `HMAC-SHA256` + non-secret `keyCheck`), explicit mixed-version vs. wrong-password detection, and fail-closed rejection of plaintext/truncated packets (including zero-prefixed AES-GCM IVs).
- **Cryptographic ban enforcement:** Durable ECDSA-signed `bannedRecords` enforced both live and on rejoin, preventing unauthorized or spoofed bans.
- **Deep-link hardening:** Cold-start `argv` and macOS `open-url` links undergo strict host/segment/traversal validation before queuing for single-delivery consumption (`deep-link:consume`); password-protected invites pass `#lock=1` instead of embedding passwords.
- **Theme loader hardening:** Contributed VS Code JSONC themes enforce path-traversal validation on theme files and `include` chains.
- **Complete process shutdown:** `TaskRunnerService` process trees are now included in `stopEverythingWithDetails()` and `shutdownApp()`.
- **Model download validation:** Resumed HTTP 206/416 downloads verify byte ranges and total length and reject unsupported redirect schemes.
- **Loopback local servers:** Ollama/LM Studio integrations restrict endpoints to loopback hosts and store optional bearer tokens in `safeStorage`.

### v2.0.0 (2026-10-19)
- Removed shell execution from Run and package managers; moved all cloud provider keys into the main-process AI gateway; added SSRF-checked agent web guard; scoped "Stop all processes" strictly to Kalynt-started processes; removed Git tokens from `.git/config`; consolidated path validation with `fs.realpath`; hardened Open VSX/VSIX extension isolation; bound signaling server to `127.0.0.1`; made `safeStorage` writes atomic and owner-only; disabled updater downgrades.

### v1.0.5-beta (2026-02-27)
- Eliminated dynamic `new Function()` imports (CRITICAL-001), prevented shell injection in process cleanup (CRITICAL-003), added safe JSON helpers (CRITICAL-002), hardened CSP directives (HIGH-003), enabled Electron renderer sandboxing (SEC-001), filtered child-process environment variables (SEC-004), and strengthened path sanitization and XSS defenses.
