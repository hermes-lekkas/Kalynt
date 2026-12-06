import type { RoomMethod, RoomParams, RoomReply } from '../../shared/mls'
/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import { spawn, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

export interface RustSearchMatch {
    file: string
    line: number
    column: number
    matchLength: number
    lineText: string
}

export interface RustSearchResult {
    matches: RustSearchMatch[]
    filesSearched: number
    skippedOversize: number
    skippedBinary: number
    truncated: boolean
}

export interface RustIndexedSymbol {
    name: string
    kind: string
    line: number
    signature: string
}

export interface RustIndexedFile {
    path: string
    relativePath: string
    language: string
    mtimeMs: number
    size: number
    lineCount: number
    symbols: RustIndexedSymbol[]
}

export interface RustIndexResult {
    files: RustIndexedFile[]
    skipped: number
    durationMs: number
}

export interface RustCopyResult {
    filesCopied: number
    bytesCopied: number
}

export interface RustSha256Result {
    sha256: string
    bytes: number
}

export interface RustGlobResult {
    files: string[]
    total: number
    truncated: boolean
}

export interface RustPingResult {
    pong: boolean
    version: string
}

export interface RustSearchOptions {
    root: string
    pattern: string
    filePattern?: string
    exclude?: string[]
    caseSensitive?: boolean
    wholeWord?: boolean
    maxResults?: number
    maxFileBytes?: number
    timeoutMs?: number
}

export interface RustGlobOptions {
    root: string
    pattern?: string
    exclude?: string[]
    limit?: number
    absolute?: boolean
    timeoutMs?: number
}

export interface RustIndexOptions {
    root: string
    maxFiles?: number
    maxFileBytes?: number
    exclude?: string[]
    timeoutMs?: number
}

export interface RustCopyOptions {
    source: string
    destination: string
    overwrite?: boolean
    timeoutMs?: number
}

export interface RustCoreStatus {
    available: boolean
    running: boolean
    binaryPath: string | null
    version: string | null
    consecutiveFailures: number
    nextRetryAt: number | null
    lastError: string | null
}

type Empty = Record<string, never>
export interface VaultStatus {
    exists: boolean
    unlocked: boolean
    wrapMode?: 'os-keychain' | 'passphrase'
    wrappedKey?: string
}
type BlobParams = { purpose: 'aime' | 'room-idb'; scope: string; data: string }
type PublicIdentity = { version: 3; alg: string; peerId: string; publicKey: string }
type TrustManifestParams = { manifest: string; signature: string; kind: 'release' | 'plugin'; id: string; version: string }
type CryptoMethods = Record<RoomMethod, [RoomParams & { version?: string }, RoomReply]> & {
    mls_preview_add: [RoomParams, { epoch: number; result: { peerId: string; cached: RoomReply | null } }]
    identity_init: [Empty, PublicIdentity]
    identity_public: [Empty, PublicIdentity]
    identity_sign: [{ context: string; data: string }, string]
    identity_verify: [{ context: string; data: string; signature: string; publicKey: string }, boolean]
    identity_peer_id: [{ publicKey: string }, string]
    trust_verify_manifest: [TrustManifestParams, boolean]
    trust_verify_directory: [TrustManifestParams & { path: string }, boolean]
    trust_verify_file: [TrustManifestParams & { path: string; filename: string }, boolean]
    crypto_info: [Empty, { version: number; vault: string; kdf: string; hashes: string[]; pinnedRoots: string[] }]
    hash_sha3_512: [{ data: string }, string]
    hash_blake3: [{ data: string }, string]
    blake3_merkle: [{ chunks: string[] }, string]
    kdf_argon2id: [{ passphrase: string; salt: string; memoryKiB: number }, string]
    kdf_hkdf_sha512: [{ ikm: string; salt: string; info: string }, string]
    vault_status: [{ path: string }, VaultStatus]
    vault_init: [{ path: string } & ({ masterKey: string; wrappedKey: string } | { passphrase: string; memoryKiB: number }), boolean]
    vault_set_passphrase: [{ passphrase: string; memoryKiB: number }, boolean]
    vault_unlock: [{ path: string } & ({ masterKey: string } | { passphrase: string }), boolean]
    vault_lock: [Empty, boolean]
    vault_set: [{ key: string; value: string }, boolean]
    vault_get: [{ key: string }, string | null]
    vault_delete: [{ key: string }, boolean]
    vault_has: [{ key: string }, boolean]
    vault_list: [Empty, string[]]
    vault_encrypt_blob: [BlobParams, string]
    vault_decrypt_blob: [BlobParams, string]
}

interface RpcResponseEnvelope {
    id: number | null
    ok: boolean
    result?: unknown
    error?: string
}

interface PendingRequest {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
}

const DEFAULT_TIMEOUT_MS = 15_000
const LONG_TIMEOUT_MS = 60_000
const INITIAL_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 30_000

function getBinaryFileName(): string {
    return process.platform === 'win32' ? 'kalynt-core.exe' : 'kalynt-core'
}

function isExecutableFile(candidate: string): boolean {
    try {
        const stat = fs.statSync(candidate)
        return stat.isFile()
    } catch {
        return false
    }
}

function resolveBinaryPath(overridePath?: string): string | null {
    if (overridePath !== undefined) {
        const normalized = path.resolve(overridePath)
        return isExecutableFile(normalized) ? normalized : null
    }

    const binName = getBinaryFileName()
    const candidates: string[] = []

    // A packaged app only entrusts credentials to its bundled engine.
    if (process.versions.electron && !process.defaultApp && process.resourcesPath) {
        const bundled = path.join(process.resourcesPath, 'bin', binName)
        return isExecutableFile(bundled) ? bundled : null
    }

    const envBin = process.env.KALYNT_CORE_BIN
    if (envBin) {
        candidates.push(envBin)
    }

    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
    if (resourcesPath) {
        candidates.push(path.join(resourcesPath, 'bin', binName))
    }

    // Dev paths relative to __dirname (when compiled to CJS or bundled)
    const dirBase = typeof __dirname === 'string' ? __dirname : null
    if (dirBase) {
        candidates.push(
            path.resolve(dirBase, '..', '..', '..', '..', 'packages', 'native-core', 'target', 'release', binName),
            path.resolve(dirBase, '..', '..', '..', 'packages', 'native-core', 'target', 'release', binName),
            path.resolve(dirBase, '..', '..', 'packages', 'native-core', 'target', 'release', binName),
            path.resolve(dirBase, '..', '..', '..', '..', 'packages', 'native-core', 'target', 'debug', binName),
            path.resolve(dirBase, '..', '..', '..', 'packages', 'native-core', 'target', 'debug', binName),
        )
    }

    // Paths relative to process.cwd()
    const cwd = process.cwd()
    candidates.push(
        path.resolve(cwd, 'packages', 'native-core', 'target', 'release', binName),
        path.resolve(cwd, '..', '..', 'packages', 'native-core', 'target', 'release', binName),
        path.resolve(cwd, '..', 'packages', 'native-core', 'target', 'release', binName),
        path.resolve(cwd, 'packages', 'native-core', 'target', 'debug', binName),
        path.resolve(cwd, '..', '..', 'packages', 'native-core', 'target', 'debug', binName),
    )

    const seen = new Set<string>()
    for (const candidate of candidates) {
        const normalized = path.resolve(candidate)
        if (seen.has(normalized)) continue
        seen.add(normalized)
        if (isExecutableFile(normalized)) {
            return normalized
        }
    }
    return null
}

export class RustCoreService {
    private readonly binaryPathOverride?: string
    private resolvedBinaryPath: string | null | undefined = undefined
    private proc: ChildProcess | null = null
    private decoder = new StringDecoder('utf8')
    private stdoutBuffer = ''
    private nextRequestId = 0
    private pending = new Map<number, PendingRequest>()
    private consecutiveFailures = 0
    private nextRetryAt: number | null = null
    private lastError: string | null = null
    private version: string | null = null
    private disposed = false
    private exitHookRegistered = false

    constructor(binaryPathOverride?: string) {
        this.binaryPathOverride = binaryPathOverride
    }

    private setProcessReferenced(proc: ChildProcess | null, referenced: boolean): void {
        if (!proc) return
        const method = referenced ? 'ref' : 'unref'
        const handles: unknown[] = [proc, proc.stdin, proc.stdout, proc.stderr]
        for (const handle of handles) {
            if (!handle || typeof handle !== 'object') continue
            const fn = (handle as Record<string, unknown>)[method]
            if (typeof fn === 'function') {
                try {
                    fn.call(handle)
                } catch {
                    // Ignore handles that do not support ref/unref
                }
            }
        }
    }

    private ensureExitHook(): void {
        if (this.exitHookRegistered) return
        this.exitHookRegistered = true
        process.once('exit', () => {
            if (this.proc && !this.proc.killed) {
                try {
                    this.proc.kill()
                } catch {
                    // ignore
                }
            }
        })
    }

    private getBinaryPath(): string | null {
        if (this.resolvedBinaryPath !== undefined) {
            if (this.resolvedBinaryPath && isExecutableFile(this.resolvedBinaryPath)) {
                return this.resolvedBinaryPath
            }
            if (this.resolvedBinaryPath === null) {
                // Re-probe once in case binary was built after startup
                this.resolvedBinaryPath = resolveBinaryPath(this.binaryPathOverride)
                return this.resolvedBinaryPath
            }
        }
        this.resolvedBinaryPath = resolveBinaryPath(this.binaryPathOverride)
        return this.resolvedBinaryPath
    }

    isAvailable(): boolean {
        if (this.disposed) return false
        return this.getBinaryPath() !== null
    }

    getStatus(): RustCoreStatus {
        const binaryPath = this.disposed ? null : this.getBinaryPath()
        return {
            available: !this.disposed && binaryPath !== null,
            running: this.proc !== null && !this.proc.killed && this.proc.exitCode === null,
            binaryPath,
            version: this.version,
            consecutiveFailures: this.consecutiveFailures,
            nextRetryAt: this.nextRetryAt,
            lastError: this.lastError,
        }
    }

    private recordFailure(message: string): void {
        this.lastError = message
        this.consecutiveFailures += 1
        const exponent = Math.min(this.consecutiveFailures - 1, 5)
        const backoffMs = Math.min(INITIAL_BACKOFF_MS * (2 ** exponent), MAX_BACKOFF_MS)
        this.nextRetryAt = Date.now() + backoffMs
    }

    private rejectAllPending(error: Error): void {
        for (const [, req] of this.pending) {
            clearTimeout(req.timer)
            req.reject(error)
        }
        this.pending.clear()
    }

    private resetFraming(): void {
        this.decoder = new StringDecoder('utf8')
        this.stdoutBuffer = ''
    }

    private teardownProcess(proc: ChildProcess | null, reason: string, isCrash: boolean): void {
        if (proc && this.proc !== proc) return
        if (proc) {
            this.proc = null
        }
        this.resetFraming()
        if (isCrash && !this.disposed) {
            this.recordFailure(reason)
        }
        this.rejectAllPending(new Error(reason))
    }

    private ensureProcess(): ChildProcess | null {
        if (this.disposed) return null
        if (this.proc && !this.proc.killed && this.proc.exitCode === null && this.proc.stdin?.writable) {
            return this.proc
        }

        if (this.nextRetryAt !== null && Date.now() < this.nextRetryAt) {
            return null
        }

        const binaryPath = this.getBinaryPath()
        if (!binaryPath) {
            return null
        }

        try {
            const child = spawn(binaryPath, [], {
                stdio: ['pipe', 'pipe', 'pipe'],
                windowsHide: true,
            })

            this.proc = child
            this.resetFraming()
            this.ensureExitHook()
            this.setProcessReferenced(child, false)

            child.stdout?.on('data', (chunk: Buffer) => {
                if (this.proc !== child) return
                this.stdoutBuffer += this.decoder.write(chunk)
                this.drainLines()
            })

            child.stdout?.on('end', () => {
                if (this.proc !== child) return
                const tail = this.decoder.end()
                if (tail) {
                    this.stdoutBuffer += tail
                }
                this.drainLines()
            })

            child.stderr?.on('data', (chunk: Buffer) => {
                const text = chunk.toString('utf8').trim()
                if (text) {
                    this.lastError = text
                }
            })

            child.stdin?.on('error', (err: Error) => {
                if (this.proc === child) {
                    this.teardownProcess(child, `kalynt-core stdin error: ${err.message}`, true)
                }
            })

            child.on('error', (err: Error) => {
                this.teardownProcess(child, `kalynt-core spawn error: ${err.message}`, true)
            })

            child.on('exit', (code, signal) => {
                const detail = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`
                const expectedExit = this.disposed || code === 0
                this.teardownProcess(child, `kalynt-core exited (${detail})`, !expectedExit)
            })

            return child
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            this.recordFailure(`Failed to spawn kalynt-core: ${msg}`)
            return null
        }
    }

    private drainLines(): void {
        let newlineIndex = this.stdoutBuffer.indexOf('\n')
        while (newlineIndex !== -1) {
            const rawLine = this.stdoutBuffer.slice(0, newlineIndex).trim()
            this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1)
            if (rawLine.length > 0) {
                this.handleResponseLine(rawLine)
            }
            newlineIndex = this.stdoutBuffer.indexOf('\n')
        }
    }

    private handleResponseLine(line: string): void {
        let msg: RpcResponseEnvelope
        try {
            msg = JSON.parse(line) as RpcResponseEnvelope
        } catch {
            return
        }

        if (typeof msg.id !== 'number') {
            return
        }
        const entry = this.pending.get(msg.id)
        if (!entry) {
            return
        }
        this.pending.delete(msg.id)
        clearTimeout(entry.timer)
        if (this.pending.size === 0) {
            this.setProcessReferenced(this.proc, false)
        }

        // Healthy roundtrip resets crash backoff
        this.consecutiveFailures = 0
        this.nextRetryAt = null

        if (msg.ok) {
            entry.resolve(msg.result)
        } else {
            entry.reject(new Error(msg.error || 'kalynt-core RPC error'))
        }
    }

    private call<T>(method: string, params: Record<string, unknown>, timeoutMs: number, required: true): Promise<T>
    private call<T>(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T | null>
    private async call<T>(
        method: string,
        params: Record<string, unknown>,
        timeoutMs: number = DEFAULT_TIMEOUT_MS,
        required = false,
    ): Promise<T | null> {
        const proc = this.ensureProcess()
        if (!proc || !proc.stdin || !proc.stdin.writable) {
            if (required) throw new Error('Native cryptographic engine unavailable')
            return null
        }

        const id = ++this.nextRequestId
        const payload = `${JSON.stringify({ id, method, params })}\n`

        try {
            const result = await new Promise<unknown>((resolve, reject) => {
                const timer = setTimeout(() => {
                    const entry = this.pending.get(id)
                    if (!entry) return
                    this.pending.delete(id)
                    const timeoutErr = new Error(`kalynt-core '${method}' timed out after ${timeoutMs}ms`)
                    this.lastError = timeoutErr.message
                    // Terminate stalled process so subsequent requests are not head-of-line blocked
                    if (this.proc === proc) {
                        try {
                            proc.kill()
                        } catch {
                            /* already exited */
                        }
                    }
                    reject(timeoutErr)
                }, timeoutMs)

                this.pending.set(id, { resolve, reject, timer })
                this.setProcessReferenced(proc, true)

                try {
                    proc.stdin?.write(payload, 'utf8', (writeErr) => {
                        if (writeErr) {
                            const entry = this.pending.get(id)
                            if (entry) {
                                this.pending.delete(id)
                                clearTimeout(entry.timer)
                                entry.reject(writeErr)
                            }
                        }
                    })
                } catch (err) {
                    const entry = this.pending.get(id)
                    if (entry) {
                        this.pending.delete(id)
                        clearTimeout(entry.timer)
                    }
                    reject(err instanceof Error ? err : new Error(String(err)))
                }
            })

            return result as T
        } catch (err) {
            this.lastError = err instanceof Error ? err.message : String(err)
            if (required) throw err
            return null
        } finally {
            if (this.pending.size === 0) {
                this.setProcessReferenced(this.proc, false)
            }
        }
    }

    cryptoCall<M extends keyof CryptoMethods>(method: M, params: CryptoMethods[M][0]): Promise<CryptoMethods[M][1]> {
        return this.call<CryptoMethods[M][1]>(method, params, LONG_TIMEOUT_MS, true)
    }

    async ping(): Promise<RustPingResult | null> {
        const res = await this.call<RustPingResult>('ping', {}, DEFAULT_TIMEOUT_MS)
        if (res && typeof res.version === 'string') {
            this.version = res.version
        }
        return res
    }

    async search(options: RustSearchOptions): Promise<RustSearchResult | null> {
        const params: Record<string, unknown> = {
            root: options.root,
            pattern: options.pattern,
        }
        if (options.filePattern !== undefined) params.filePattern = options.filePattern
        if (options.exclude !== undefined) params.exclude = options.exclude
        if (options.caseSensitive !== undefined) params.caseSensitive = options.caseSensitive
        if (options.wholeWord !== undefined) params.wholeWord = options.wholeWord
        if (options.maxResults !== undefined) params.maxResults = options.maxResults
        if (options.maxFileBytes !== undefined) params.maxFileBytes = options.maxFileBytes

        return this.call<RustSearchResult>('search', params, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    }

    async glob(options: RustGlobOptions): Promise<RustGlobResult | null> {
        const params: Record<string, unknown> = {
            root: options.root,
        }
        if (options.pattern !== undefined) params.pattern = options.pattern
        if (options.exclude !== undefined) params.exclude = options.exclude
        if (options.limit !== undefined) params.limit = options.limit
        if (options.absolute !== undefined) params.absolute = options.absolute

        return this.call<RustGlobResult>('glob', params, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    }

    async indexWorkspace(options: RustIndexOptions): Promise<RustIndexResult | null> {
        const params: Record<string, unknown> = {
            root: options.root,
        }
        if (options.maxFiles !== undefined) params.maxFiles = options.maxFiles
        if (options.maxFileBytes !== undefined) params.maxFileBytes = options.maxFileBytes
        if (options.exclude !== undefined) params.exclude = options.exclude

        return this.call<RustIndexResult>('index_workspace', params, options.timeoutMs ?? LONG_TIMEOUT_MS)
    }

    async copyPath(options: RustCopyOptions): Promise<RustCopyResult | null> {
        const params: Record<string, unknown> = {
            source: options.source,
            destination: options.destination,
            overwrite: options.overwrite ?? false,
        }

        return this.call<RustCopyResult>('copy_path', params, options.timeoutMs ?? LONG_TIMEOUT_MS)
    }

    async sha256File(filePath: string, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<RustSha256Result | null> {
        return this.call<RustSha256Result>('sha256_file', { path: filePath }, timeoutMs)
    }

    dispose(): void {
        this.disposed = true
        this.rejectAllPending(new Error('RustCoreService disposed'))
        this.resetFraming()
        const proc = this.proc
        this.proc = null
        if (proc) {
            try {
                proc.stdin?.end()
            } catch {
                /* ignore */
            }
            try {
                proc.kill()
            } catch {
                /* ignore */
            }
        }
    }
}

export const rustCoreService = new RustCoreService()
