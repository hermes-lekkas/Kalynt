/**
 * AIME (AI Memory Engine) Service
 * Handles codebase indexing, symbol extraction, and context retrieval (RAG).
 * 
 * Now with Web Worker support for non-blocking indexing!
 */

import Fuse from 'fuse.js'
import { logger } from '../utils/logger'
import { treeSitterService } from './treeSitterService'
import AIMEWorker from '../workers/aimeWorker?worker'

export interface CodeSymbol {
    name: string
    type: 'class' | 'function' | 'interface' | 'variable' | 'method'
    filePath: string
    line: number
    content: string
}

export interface IndexedFile {
    path: string
    lastModified: number
    symbols: CodeSymbol[]
    // Removed `content` and `tokenCount` to save RAM
}

const MAX_INDEX_FILES = 3000
const MAX_FILE_BYTES = 256 * 1024
const WORKER_BATCH_SIZE = 100

const VALID_SYMBOL_TYPES = new Set<CodeSymbol['type']>(['class', 'function', 'interface', 'variable', 'method'])

const PREFIX_KEYWORDS = new Set([
    'const', 'let', 'var', 'function', 'return', 'import', 'export', 'from', 'class', 'interface',
    'type', 'async', 'await', 'true', 'false', 'null', 'undefined', 'this', 'super', 'new', 'try',
    'catch', 'finally', 'throw', 'for', 'while', 'switch', 'case', 'break', 'continue', 'default',
    'else', 'typeof', 'instanceof', 'void', 'public', 'private', 'protected', 'readonly', 'static',
    'extends', 'implements', 'def', 'self', 'none', 'elif', 'pass', 'with', 'lambda', 'yield',
    'pub', 'struct', 'enum', 'impl', 'trait', 'match', 'mut', 'ref', 'use', 'mod', 'func',
    'package', 'defer', 'chan', 'range', 'string', 'number', 'boolean', 'object', 'any', 'unknown',
    'never', 'promise', 'array', 'record', 'console', 'window', 'document', 'math', 'json', 'date',
    'error', 'map', 'set'
])

function normalizeSymbolType(raw: unknown): CodeSymbol['type'] {
    if (typeof raw !== 'string') return 'function'
    const lower = raw.toLowerCase()
    if (VALID_SYMBOL_TYPES.has(lower as CodeSymbol['type'])) return lower as CodeSymbol['type']
    if (lower.includes('class') || lower.includes('struct') || lower.includes('enum')) return 'class'
    if (lower.includes('interface') || lower.includes('trait') || lower.includes('type')) return 'interface'
    if (lower.includes('method')) return 'method'
    if (lower.includes('var') || lower.includes('const')) return 'variable'
    return 'function'
}

class AIMEService {
    private index: IndexedFile[] = []
    private symbolByName = new Map<string, CodeSymbol[]>()
    private fuse: Fuse<CodeSymbol> | null = null
    private isIndexing = false
    private workspacePath: string | null = null
    private workspaceGen = 0
    private avgdl = 0 // Average document length for BM25

    // Web Worker for off-thread indexing
    private worker: Worker | null = null
    private workerCallbacks = new Map<string, { resolve: (data: any) => void; reject: (error: Error) => void }>()
    private useWorker = true // Feature flag

    // Background work pauses for a while after a memory-pressure signal.
    private suspendedUntil = 0
    private suspended = () => Date.now() < this.suspendedUntil

    constructor() {
        if (typeof window !== 'undefined') {
            window.addEventListener('kalynt-suspend-background', () => {
                this.suspendedUntil = Date.now() + 5 * 60_000
                // Stop an in-flight indexing pass.
                this.worker?.postMessage({ type: 'cancel' })
                logger.agent.warn('AIME: Indexing paused by memory pressure')
            })
        }
    }

    /**
     * Open IndexedDB for AIME persistence
     */
    private openDB(): Promise<IDBDatabase> {
        return new Promise((resolve, reject) => {
            const request = indexedDB.open('kalynt-aime-db', 2)
            request.onupgradeneeded = () => {
                const db = request.result
                // v1 contains only derived file indexes. Rebuild them from the workspace
                // so unopened workspaces also cease retaining their plaintext snapshots.
                if (db.objectStoreNames.contains('aime-index')) db.deleteObjectStore('aime-index')
                db.createObjectStore('aime-index', { keyPath: 'workspacePath' })
            }
            request.onsuccess = () => resolve(request.result)
            request.onerror = () => reject(new Error(request.error?.message || 'AIME IndexedDB failed'))
        })
    }

    /**
     * Save the current index to persistent storage
     */
    private async saveIndex(expectedGen?: number) {
        if (!this.workspacePath) return
        if (expectedGen !== undefined && expectedGen !== this.workspaceGen) return
        const targetWorkspace = this.workspacePath
        const snapshot = JSON.stringify(this.index)
        let db: IDBDatabase | null = null
        try {
            db = await this.openDB()
            if (expectedGen !== undefined && expectedGen !== this.workspaceGen) return
            const api = window.electronAPI?.nativeVault
            if (!api) return
            const sealed = await api.encryptSnapshot(targetWorkspace, snapshot)
            if (expectedGen !== undefined && expectedGen !== this.workspaceGen) return
            const database = db
            await new Promise<void>((resolve, reject) => {
                const transaction = database.transaction(['aime-index'], 'readwrite')
                const store = transaction.objectStore('aime-index')
                store.put({
                    workspacePath: targetWorkspace,
                    sealed,
                    timestamp: Date.now()
                })
                transaction.oncomplete = () => resolve()
                transaction.onerror = () => reject(transaction.error ?? new Error('AIME save transaction failed'))
                transaction.onabort = () => reject(transaction.error ?? new Error('AIME save transaction aborted'))
            })
            logger.agent.debug('AIME: Index saved to persistent storage')
        } catch (error) {
            logger.agent.warn('AIME: Failed to save index', error)
        } finally {
            db?.close()
        }
    }

    /**
     * Load an existing index from persistent storage
     */
    private async loadIndex(path: string): Promise<IndexedFile[] | null> {
        let db: IDBDatabase | null = null
        try {
            db = await this.openDB()
            const database = db
            const sealed = await new Promise<string | null>((resolve) => {
                const transaction = database.transaction(['aime-index'], 'readonly')
                const store = transaction.objectStore('aime-index')
                const request = store.get(path)
                request.onsuccess = () => resolve(request.result?.sealed ?? null)
                request.onerror = () => resolve(null)
            })
            const api = window.electronAPI?.nativeVault
            if (!sealed || !api) return null
            const decoded = JSON.parse(await api.decryptSnapshot(path, sealed))
            return Array.isArray(decoded) ? decoded : null
        } catch {
            return null
        } finally {
            db?.close()
        }
    }

    private rejectPendingWorkerCallbacks(error: Error) {
        for (const [key, cb] of this.workerCallbacks) {
            this.workerCallbacks.delete(key)
            cb.reject(error)
        }
    }

    /**
     * Initialize the Web Worker
     */
    private initWorker(): Worker | null {
        if (this.worker) return this.worker
        if (!this.useWorker) return null

        try {
            this.worker = new AIMEWorker()
            this.worker!.onmessage = (event) => this.handleWorkerMessage(event.data)
            this.worker!.onerror = (error) => {
                console.error('[AIME] Worker error:', error)
                this.useWorker = false // Fall back to main thread
                const message = error instanceof ErrorEvent && error.message ? error.message : 'AIME worker failed'
                this.rejectPendingWorkerCallbacks(new Error(message))
                this.worker?.terminate()
                this.worker = null
            }
            return this.worker
        } catch (error) {
            console.warn('[AIME] Failed to create worker, using main thread:', error)
            this.useWorker = false
            return null
        }
    }

    /**
     * Handle messages from the Web Worker
     */
    private handleWorkerMessage(data: any) {
        switch (data.type) {
            case 'indexingStarted':
                logger.agent.info('AIME Worker: Indexing started', { totalFiles: data.totalFiles })
                break
            case 'indexingProgress':
                logger.agent.debug('AIME Worker: Progress', {
                    processed: data.processed,
                    total: data.total
                })
                break
            case 'indexingComplete': {
                logger.agent.info('AIME Worker: Indexing complete', {
                    processed: data.processed,
                    failed: data.failed,
                    totalSymbols: data.totalSymbols
                })
                // Resolve the pending promise
                const completeCallback = this.workerCallbacks.get('indexComplete')
                if (completeCallback) {
                    this.workerCallbacks.delete('indexComplete')
                    completeCallback.resolve(data)
                }

                // RAM Optimization: Destroy the worker's V8 isolate immediately after indexing
                if (this.worker) {
                    this.worker.terminate()
                    this.worker = null
                    logger.agent.debug('AIME Worker: Terminated to free V8 isolate memory')
                }
                break
            }
            case 'searchResults': {
                const searchCallback = this.workerCallbacks.get(`search:${data.query}`)
                if (searchCallback) {
                    this.workerCallbacks.delete(`search:${data.query}`)
                    searchCallback.resolve(data.results)
                }
                break
            }
            case 'error': {
                logger.agent.error('AIME Worker error:', data)
                if (!data.filePath) {
                    const completeCallback = this.workerCallbacks.get('indexComplete')
                    if (completeCallback) {
                        this.workerCallbacks.delete('indexComplete')
                        completeCallback.reject(new Error(String(data.error || 'AIME worker error')))
                    }
                }
                break
            }
        }
    }

    /**
     * Send message to worker with callback
     */
    private async sendToWorker(type: string, payload: any, callbackKey: string, timeoutMs = 60000): Promise<any> {
        const worker = this.initWorker()
        if (!worker) throw new Error('Worker not available')

        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                this.workerCallbacks.delete(callbackKey)
                reject(new Error('Worker timeout'))
            }, timeoutMs)

            this.workerCallbacks.set(callbackKey, {
                resolve: (data: any) => {
                    clearTimeout(timeout)
                    resolve(data)
                },
                reject: (err: Error) => {
                    clearTimeout(timeout)
                    reject(err)
                }
            })

            worker.postMessage({ type, ...payload })
        })
    }

    /**
     * Initialize indexing for a workspace (prefers native Rust indexer, falls back to bounded batched worker / main thread)
     */
    async indexWorkspace(path: string) {
        if (this.suspended()) return
        if (this.isIndexing && this.workspacePath === path) return

        // Switching folders invalidates and cancels any in-flight indexing pass so stale files never leak.
        const gen = ++this.workspaceGen
        if (this.workspacePath !== path) {
            if (this.worker) {
                try { this.worker.postMessage({ type: 'cancel' }) } catch { /* ignore */ }
                this.rejectPendingWorkerCallbacks(new Error('Workspace changed'))
                this.worker.terminate()
                this.worker = null
            }
            this.index = []
            this.symbolByName.clear()
            this.fuse = null
        }

        this.isIndexing = true
        this.workspacePath = path

        logger.agent.info('AIME: Initializing codebase indexing', { path, useWorker: this.useWorker })

        try {
            // 1. Try to load from persistent storage first
            const cachedIndex = await this.loadIndex(path)
            if (gen !== this.workspaceGen) return
            if (cachedIndex && cachedIndex.length > 0) {
                this.index = cachedIndex
                this.buildSearchIndex()
                logger.agent.info('AIME: Loaded index from cache', { files: this.index.length })

                // Keep the indexing lock held across incremental re-indexing.
                await this.runReindexChanged(gen)
                if (gen !== this.workspaceGen) return

                // If we have enough files, we consider it "done" for now
                if (this.index.length > 0) {
                    return
                }
            }

            this.index = []
            this.symbolByName.clear()

            // 2. Prefer Rust native indexer when available (zero renderer file-buffering overhead)
            const electronAPI = globalThis.window.electronAPI
            if (electronAPI?.fs?.indexWorkspace) {
                try {
                    const nativeResult = await electronAPI.fs.indexWorkspace({
                        dirPath: path,
                        maxFiles: MAX_INDEX_FILES,
                        maxFileBytes: MAX_FILE_BYTES
                    })
                    if (gen !== this.workspaceGen) return
                    const nativeFiles = Array.isArray(nativeResult?.files) ? nativeResult.files : null
                    // Only accept native indexing if the backend actually extracted symbols
                    // (the Node fallback omits `symbols`, which would otherwise poison IndexedDB with empty symbols).
                    const hasNativeSymbols = nativeFiles !== null && (nativeFiles.length === 0 || nativeFiles.some((e: any) => Array.isArray(e?.symbols)))
                    if (nativeResult?.success && nativeFiles && hasNativeSymbols) {
                        for (const entry of nativeFiles) {
                            if (!entry?.path) continue
                            const symbols: CodeSymbol[] = (entry.symbols || []).map((s: any) => ({
                                name: String(s.name ?? ''),
                                type: normalizeSymbolType(s.type ?? s.kind),
                                filePath: entry.path,
                                line: Number(s.line) || 1,
                                content: String(s.content ?? s.signature ?? s.context ?? '')
                            })).filter((s: CodeSymbol) => s.name.length > 0)
                            this.index.push({
                                path: entry.path,
                                lastModified: Number(entry.lastModified ?? entry.mtimeMs) || Date.now(),
                                symbols
                            })
                        }
                        this.buildSearchIndex()
                        await this.saveIndex(gen)
                        logger.agent.info('AIME: Native indexing complete', {
                            files: this.index.length,
                            symbols: this.getTotalSymbolCount()
                        })
                        return
                    }
                } catch (nativeErr) {
                    if (gen !== this.workspaceGen) return
                    logger.agent.warn('AIME: Native indexer unavailable or failed, falling back', { error: nativeErr })
                }
            }

            if (gen !== this.workspaceGen) return

            // 3. Bounded batched Web Worker fallback (256 KB per-file cap, max 3000 files)
            if (this.useWorker) {
                const files = await this.collectFiles(path, [], MAX_INDEX_FILES, gen)
                if (gen !== this.workspaceGen) return
                if (files.length > 0) {
                    let workerFailed = false
                    let cancelled = false
                    for (let offset = 0; offset < files.length; offset += WORKER_BATCH_SIZE) {
                        if (gen !== this.workspaceGen || this.suspended()) {
                            cancelled = true
                            break
                        }
                        const batchPaths = files.slice(offset, offset + WORKER_BATCH_SIZE)
                        const batchData = await this.loadFileContents(batchPaths, path, gen)
                        if (gen !== this.workspaceGen) return
                        if (batchData.length === 0) continue

                        const worker = this.initWorker()
                        if (!worker) {
                            workerFailed = true
                            break
                        }
                        try {
                            const batchCancelled = await this.indexWithWorker(batchData, gen)
                            if (gen !== this.workspaceGen) return
                            if (batchCancelled) {
                                cancelled = true
                                break
                            }
                        } catch (workerError) {
                            if (gen !== this.workspaceGen) return
                            logger.agent.warn('AIME: Worker indexing failed, falling back to main thread', { error: workerError })
                            this.index = []
                            this.symbolByName.clear()
                            workerFailed = true
                            break
                        }
                    }

                    if (!workerFailed) {
                        if (gen !== this.workspaceGen) return
                        this.buildSearchIndex()
                        if (!cancelled) {
                            await this.saveIndex(gen)
                        }
                        logger.agent.info('AIME: Worker indexing completed and synced to main thread', {
                            files: this.index.length,
                            symbols: this.getTotalSymbolCount(),
                            cancelled
                        })
                        return
                    }
                }
            }

            if (gen !== this.workspaceGen) return

            // 4. Main-thread fallback (bounded by MAX_INDEX_FILES and MAX_FILE_BYTES)
            await treeSitterService.init()
            if (gen !== this.workspaceGen) return
            await this.scanDirectory(path, gen)
            if (gen !== this.workspaceGen) return
            this.buildSearchIndex()
            if (!this.suspended()) {
                await this.saveIndex(gen)
            }
            logger.agent.info('AIME: Indexing complete (main thread)', {
                files: this.index.length,
                symbols: this.getTotalSymbolCount()
            })
        } catch (error) {
            logger.agent.error('AIME: Indexing failed', { error })
        } finally {
            if (gen === this.workspaceGen) {
                this.isIndexing = false
            }
        }
    }

    /**
     * Collect files to index (bounded by maxFiles)
     */
    private async collectFiles(dir: string, files: string[] = [], maxFiles = MAX_INDEX_FILES, gen?: number): Promise<string[]> {
        if (files.length >= maxFiles || (gen !== undefined && gen !== this.workspaceGen)) return files
        const electronAPI = globalThis.window.electronAPI
        if (!electronAPI) return files

        const res = await electronAPI.fs.readDir(dir)
        if (!res?.success || !res.items || (gen !== undefined && gen !== this.workspaceGen)) return files

        const EXCLUDE_DIRS = new Set([
            'node_modules', '.git', 'dist', 'build', '.next', 'out', 'coverage',
            '.cache', '.vscode', '.idea', '__pycache__', 'target', 'bin', 'obj',
            '.gradle', '.nuget', 'vendor', '.terraform', '.serverless'
        ])

        // Comprehensive language support
        const INCLUDE_EXTS = new Set([
            // JavaScript/TypeScript ecosystem
            'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'esm',
            // Python
            'py', 'pyw', 'pyi',
            // Java/Kotlin/JVM
            'java', 'kt', 'kts', 'groovy', 'scala', 'sc',
            // C/C++
            'c', 'h', 'cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx',
            // C#/.NET
            'cs', 'csx', 'vb', 'fs', 'fsx',
            // Go
            'go',
            // Rust
            'rs', 'rlib',
            // Ruby
            'rb', 'rbw', 'rake', 'gemspec',
            // PHP
            'php', 'phtml', 'php3', 'php4', 'php5', 'phps',
            // Swift/Objective-C
            'swift', 'm', 'mm',
            // Web
            'html', 'htm', 'xhtml', 'css', 'scss', 'sass', 'less', 'styl',
            // Shell/Scripts
            'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'bat', 'cmd',
            // Data/Config
            'json', 'yaml', 'yml', 'toml', 'xml', 'ini', 'cfg', 'conf',
            // SQL
            'sql', 'psql', 'mysql',
            // Documentation
            'md', 'mdx', 'rst', 'txt',
            // Other languages
            'lua', 'r', 'rmd', 'dart', 'flutter', 'kotlin', 'clj', 'cljs',
            'elm', 'erl', 'hrl', 'ex', 'exs', 'hs', 'lhs', 'ml', 'mli',
            'nim', 'nims', 'cr', 'odin', 'zig', 'v', 'vsh', 'wat', 'wast'
        ])

        for (const item of res.items) {
            if (files.length >= maxFiles || (gen !== undefined && gen !== this.workspaceGen)) break
            const itemPath = `${dir}/${item.name}`
            if (item.isDirectory) {
                if (!EXCLUDE_DIRS.has(item.name) && !item.name.startsWith('.')) {
                    await this.collectFiles(itemPath, files, maxFiles, gen)
                }
            } else {
                const ext = item.name.split('.').pop()?.toLowerCase() || ''
                if (INCLUDE_EXTS.has(ext)) {
                    files.push(itemPath)
                }
            }
        }

        return files
    }

    /**
     * Load file contents for a worker batch, enforcing the 256 KB per-file cap.
     */
    private async loadFileContents(filePaths: string[], workspacePath: string, gen?: number): Promise<any[]> {
        const electronAPI = globalThis.window.electronAPI
        const files: any[] = []

        for (const path of filePaths) {
            if (gen !== undefined && gen !== this.workspaceGen) break
            try {
                // Stat first so oversized files (> 256 KB) are never read into renderer RAM.
                const stats = await electronAPI?.fs.stat(path).catch(() => undefined)
                if (stats?.success && typeof stats.size === 'number' && stats.size > MAX_FILE_BYTES) {
                    continue
                }
                const res = await electronAPI?.fs.readFile(path)
                if (res?.success && res.content && res.content.length <= MAX_FILE_BYTES) {
                    const mtime = (stats?.success ? (stats.mtimeMs ?? stats.mtime) : 0) || 0
                    files.push({
                        path,
                        content: res.content,
                        lastModified: mtime,
                        relativePath: path.replace(workspacePath, '').replace(/^[/\\]/, '')
                    })
                }
            } catch (error) {
                console.warn(`[AIME] Failed to load file: ${path}`, error)
            }
        }

        return files
    }

    /**
     * Index a batch of files using Web Worker, syncing symbols to main thread.
     * Returns true if the worker reported cancellation (caller must not persist partial passes).
     */
    private async indexWithWorker(files: any[], gen?: number): Promise<boolean> {
        logger.agent.info('AIME: Delegating indexing batch to Web Worker', { fileCount: files.length })

        // Timeout scales with batch file count.
        const timeoutMs = 30000 + files.length * 60
        const result = await this.sendToWorker('indexWorkspace', { files }, 'indexComplete', timeoutMs)
        if (gen !== undefined && gen !== this.workspaceGen) return true

        if (result?.indexData) {
            for (const entry of result.indexData) {
                const symbols: CodeSymbol[] = (entry.symbols || []).map((s: any) => ({
                    name: s.name,
                    type: normalizeSymbolType(s.type),
                    filePath: entry.path,
                    line: s.line,
                    content: s.context || ''
                }))
                this.index.push({
                    path: entry.path,
                    lastModified: entry.lastModified || Date.now(),
                    symbols
                })
            }
        }

        return Boolean(result?.cancelled)
    }

    private async scanDirectory(dir: string, gen?: number) {
        if (this.index.length >= MAX_INDEX_FILES || (gen !== undefined && gen !== this.workspaceGen)) return
        const electronAPI = globalThis.window.electronAPI
        if (!electronAPI) return

        const res = await electronAPI.fs.readDir(dir)
        if (!res?.success || !res.items || (gen !== undefined && gen !== this.workspaceGen)) return

        const EXCLUDE_DIRS = new Set([
            'node_modules', '.git', 'dist', 'build', '.next', 'out', 'coverage',
            '.cache', '.vscode', '.idea', '__pycache__', 'target', 'bin', 'obj',
            '.gradle', '.nuget', 'vendor', '.terraform', '.serverless'
        ])

        // Comprehensive language support (same as collectFiles)
        const INCLUDE_EXTS = new Set([
            'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'esm',
            'py', 'pyw', 'pyi',
            'java', 'kt', 'kts', 'groovy', 'scala', 'sc',
            'c', 'h', 'cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx',
            'cs', 'csx', 'vb', 'fs', 'fsx',
            'go',
            'rs', 'rlib',
            'rb', 'rbw', 'rake', 'gemspec',
            'php', 'phtml', 'php3', 'php4', 'php5', 'phps',
            'swift', 'm', 'mm',
            'html', 'htm', 'xhtml', 'css', 'scss', 'sass', 'less', 'styl',
            'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'bat', 'cmd',
            'json', 'yaml', 'yml', 'toml', 'xml', 'ini', 'cfg', 'conf',
            'sql', 'psql', 'mysql',
            'md', 'mdx', 'rst', 'txt',
            'lua', 'r', 'rmd', 'dart', 'flutter', 'kotlin', 'clj', 'cljs',
            'elm', 'erl', 'hrl', 'ex', 'exs', 'hs', 'lhs', 'ml', 'mli',
            'nim', 'nims', 'cr', 'odin', 'zig', 'v', 'vsh', 'wat', 'wast'
        ])

        for (const item of res.items) {
            if (this.index.length >= MAX_INDEX_FILES || (gen !== undefined && gen !== this.workspaceGen)) break
            const itemPath = `${dir}/${item.name}`
            if (item.isDirectory) {
                if (!EXCLUDE_DIRS.has(item.name) && !item.name.startsWith('.')) {
                    await this.scanDirectory(itemPath, gen)
                }
            } else {
                const ext = item.name.split('.').pop()?.toLowerCase() || ''
                if (INCLUDE_EXTS.has(ext)) {
                    await this.indexFile(itemPath, gen)
                }
            }
        }
    }

    private async indexFile(filePath: string, gen?: number) {
        if (this.index.length >= MAX_INDEX_FILES || (gen !== undefined && gen !== this.workspaceGen)) return
        const electronAPI = globalThis.window.electronAPI
        try {
            const stats = await electronAPI.fs.stat(filePath).catch(() => undefined)
            if (stats?.success && typeof stats.size === 'number' && stats.size > MAX_FILE_BYTES) return

            const res = await electronAPI.fs.readFile(filePath)
            if (!res?.success || !res.content || res.content.length > MAX_FILE_BYTES) return
            if (gen !== undefined && gen !== this.workspaceGen) return

            const symbols = await this.extractSymbols(res.content, filePath)
            if (gen !== undefined && gen !== this.workspaceGen) return
            const mtime = (stats?.success ? (stats.mtimeMs ?? stats.mtime) : 0) || Date.now()

            this.index.push({
                path: filePath,
                lastModified: mtime,
                symbols
            })
        } catch (error) {
            console.error(`[AIME] Failed to index file: ${filePath}`, error)
        }
    }

    /**
     * Symbol extraction using Tree-sitter with regex fallback.
     */
    private async extractSymbols(content: string, filePath: string): Promise<CodeSymbol[]> {
        // 1. Try Tree-sitter for structural precision
        try {
            const tsSymbols = await treeSitterService.parseSymbols(content, filePath)
            if (tsSymbols.length > 0) {
                return tsSymbols.map(s => ({
                    ...s,
                    filePath
                }))
            }
        } catch (error) {
            console.warn(`[AIME] Tree-sitter failed for ${filePath}, falling back to regex:`, error)
        }

        // 2. Fallback to robust regex patterns
        const symbols: CodeSymbol[] = []
        const lines = content.split('\n')

        // Regex for common language constructs
        const patterns = [
            // Classes (support export and abstract)
            { type: 'class' as const, regex: /(?:export\s+|abstract\s+)*class\s+([A-Z][a-zA-Z0-9_]*)/g },
            // Functions (regular and async)
            { type: 'function' as const, regex: /(?:export\s+)?(?:async\s+)?function\s+([a-zA-Z0-9_]+)/g },
            // Arrow function assignments (const/let Name = (...) => )
            { type: 'function' as const, regex: /(?:export\s+)?(?:const|let|var)\s+([a-zA-Z0-9_]+)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>/g },
            // Interface / Type definitions
            { type: 'interface' as const, regex: /(?:export\s+)?(?:interface|type)\s+([A-Z][a-zA-Z0-9_]*)/g },
            // Python functions (def name:)
            { type: 'function' as const, regex: /def\s+([a-zA-Z0-9_]+)\s*\(/g },
            // Go functions (func Name() )
            { type: 'function' as const, regex: /func\s+([a-zA-Z0-9_]+)\s*\(/g },
            // Rust struct/enum/trait/fn
            { type: 'interface' as const, regex: /struct\s+([A-Z][a-zA-Z0-9_]*)/g },
            { type: 'interface' as const, regex: /enum\s+([A-Z][a-zA-Z0-9_]*)/g },
            { type: 'interface' as const, regex: /trait\s+([A-Z][a-zA-Z0-9_]*)/g },
            { type: 'function' as const, regex: /fn\s+([a-zA-Z0-9_]+)/g },
            // Method definitions in objects or classes (name(...) { )
            { type: 'method' as const, regex: /^\s*([a-zA-Z0-9_]+)\s*\([^)]*\)\s*{/g }
        ]

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i]
            // Skip comments and empty lines for better accuracy
            if (line.trim().startsWith('//') || line.trim().startsWith('/*') || line.trim().startsWith('*')) continue

            for (const pattern of patterns) {
                pattern.regex.lastIndex = 0
                let match
                while ((match = pattern.regex.exec(line)) !== null) {
                    // Check if name is not a keyword
                    const name = match[1]
                    const keywords = ['if', 'for', 'while', 'switch', 'return', 'await', 'async', 'const', 'let', 'var']
                    if (keywords.includes(name)) continue

                    symbols.push({
                        name,
                        type: pattern.type,
                        filePath,
                        line: i + 1,
                        content: line.trim()
                    })
                }
            }
        }

        return symbols
    }

    private buildSearchIndex() {
        const allSymbols = this.index.flatMap(f => f.symbols)
        this.symbolByName.clear()
        for (const symbol of allSymbols) {
            const list = this.symbolByName.get(symbol.name)
            if (list) list.push(symbol)
            else this.symbolByName.set(symbol.name, [symbol])
        }
        this.fuse = new Fuse(allSymbols, {
            keys: [
                { name: 'name', weight: 0.7 },
                { name: 'filePath', weight: 0.3 }
            ],
            threshold: 0.3,
            ignoreLocation: true,
            includeScore: true
        })

        // Calculate average document length for BM25 (Approximated from symbols to save RAM)
        const totalSymbols = this.index.reduce((acc, f) => acc + f.symbols.length, 0)
        this.avgdl = this.index.length > 0 ? totalSymbols / this.index.length : 0
    }

    /**
     * Zero-IPC synchronous symbol lookup for Fill-In-the-Middle (FIM) inline completions.
     * Extracts recent identifier tokens from `prefix`, resolves matching indexed symbols
     * from in-memory AIME tables, and formats 3–5 concise signatures within `maxChars`.
     */
    getSymbolContextForPrefix(prefix: string, currentFilePath?: string, maxChars: number = 1200): string {
        if (!prefix || this.symbolByName.size === 0 || maxChars <= 0) return ''

        const tail = prefix.length > 1500 ? prefix.slice(-1500) : prefix
        const rawTokens = tail.match(/\b[A-Za-z_][A-Za-z0-9_]{2,}\b/g)
        if (!rawTokens || rawTokens.length === 0) return ''

        // Prioritize identifiers closest to the cursor.
        const seenTokens = new Set<string>()
        const identifiers: string[] = []
        for (let i = rawTokens.length - 1; i >= 0; i--) {
            const tok = rawTokens[i]
            if (seenTokens.has(tok) || PREFIX_KEYWORDS.has(tok.toLowerCase())) continue
            seenTokens.add(tok)
            identifiers.push(tok)
            if (identifiers.length >= 30) break
        }

        const matched: CodeSymbol[] = []
        const seenSymbols = new Set<string>()
        const normalizedCurrent = currentFilePath?.replace(/\\/g, '/')

        for (const id of identifiers) {
            const candidates = this.symbolByName.get(id)
            if (!candidates || candidates.length === 0) continue

            // Prefer definitions outside the current file (the cursor file already has local context).
            const sorted = normalizedCurrent
                ? [...candidates].sort((a, b) => {
                    const aSame = a.filePath.replace(/\\/g, '/') === normalizedCurrent ? 1 : 0
                    const bSame = b.filePath.replace(/\\/g, '/') === normalizedCurrent ? 1 : 0
                    return aSame - bSame
                })
                : candidates

            for (const sym of sorted) {
                if (!sym.content.trim()) continue
                const key = `${sym.filePath}:${sym.line}:${sym.name}`
                if (seenSymbols.has(key)) continue
                seenSymbols.add(key)
                matched.push(sym)
                break
            }
            if (matched.length >= 5) break
        }

        if (matched.length === 0) return ''

        const blocks: string[] = []
        let usedChars = 0
        for (const sym of matched) {
            const rel = this.workspacePath
                ? sym.filePath.replace(this.workspacePath, '').replace(/^[/\\]/, '')
                : sym.filePath
            const sig = sym.content.trim().slice(0, 180)
            const entry = `${rel}:${sym.line}: ${sig}`
            if (usedChars + entry.length + 1 > maxChars) {
                if (blocks.length === 0) blocks.push(entry.slice(0, maxChars))
                break
            }
            blocks.push(entry)
            usedChars += entry.length + 1
        }

        return blocks.join('\n')
    }

    private tokenize(text: string): string[] {
        return text.toLowerCase().split(/[^a-z0-9_]+/).filter(t => t.length > 2)
    }

    private async calculateBM25(query: string, file: IndexedFile): Promise<number> {
        const electronAPI = globalThis.window.electronAPI
        if (!electronAPI) return 0

        const res = await electronAPI.fs.readFile(file.path)
        if (!res?.success || !res.content) return 0

        const tokens = this.tokenize(query)
        const fileTokens = this.tokenize(res.content)
        const k1 = 1.2
        const b = 0.75
        let score = 0

        // Use Map (not plain object) so prototype keys like "constructor" or "toString" never produce NaN.
        const docFreqs = new Map<string, number>()
        for (const token of fileTokens) {
            docFreqs.set(token, (docFreqs.get(token) ?? 0) + 1)
        }

        for (const q of tokens) {
            const f_q = docFreqs.get(q) ?? 0
            if (f_q === 0) continue

            // Approximated IDF based on symbols instead of full content retention
            const n_q = this.index.filter(f => f.symbols.some(s => s.name.toLowerCase().includes(q) || s.content.toLowerCase().includes(q))).length
            const idf = Math.log((this.index.length - n_q + 0.5) / (n_q + 0.5) + 1)

            // Approximate token count based on file structure
            const approximateTokenCount = fileTokens.length
            const avgLen = Math.max(1, this.avgdl * 10)
            score += idf * (f_q * (k1 + 1)) / (f_q + k1 * (1 - b + b * (approximateTokenCount / avgLen)))
        }

        return score
    }

    private getTotalSymbolCount(): number {
        return this.index.reduce((acc, f) => acc + f.symbols.length, 0)
    }

    /**
     * Search for relevant symbols/files based on a query
     */
    async search(query: string, limit = 10): Promise<CodeSymbol[]> {
        if (!this.fuse) return []

        // 1. Get bounded fuzzy matches for symbols before BM25 disk reads
        const fuseResults = this.fuse.search(query, { limit: 40 })

        // 2. Deduplicate concurrent file reads / BM25 calculations per unique file path
        const bm25ByPath = new Map<string, Promise<number>>()
        const getFileBm25 = (filePath: string): Promise<number> => {
            const cached = bm25ByPath.get(filePath)
            if (cached) return cached
            const file = this.index.find(f => f.path === filePath)
            const pending = file ? this.calculateBM25(query, file) : Promise.resolve(0)
            bm25ByPath.set(filePath, pending)
            return pending
        }

        const scoredSymbolsPromises = fuseResults.map(async (res) => {
            const symbol = res.item
            const bm25 = await getFileBm25(symbol.filePath)

            // Normalize scores (Fuse score is 0-1 where 0 is perfect, BM25 is typically > 0 where higher is better)
            // We want a combined score where HIGHER is better
            const normalizedFuse = 1 - (res.score || 0)
            const normalizedBM25 = Math.min(1, bm25 / 10) // Heuristic normalization

            const combinedScore = (normalizedFuse * 0.4) + (normalizedBM25 * 0.6)

            return { symbol, score: combinedScore }
        })

        const scoredSymbols = await Promise.all(scoredSymbolsPromises)

        // Sort by combined score descending
        return scoredSymbols
            .sort((a, b) => b.score - a.score)
            .slice(0, limit)
            .map(s => s.symbol)
    }

    /**
     * Retrieve relevant context for an LLM prompt.
     * Uses a hybrid approach: Repo Map for awareness + Targeted snippets for precision.
     */
    async retrieveContext(query: string, maxFiles: number = 8, includeRepoMap: boolean = true): Promise<string> {
        const symbols = await this.search(query, 20)
        if (symbols.length === 0 && this.index.length > 0) {
            // If no symbols match, try a fallback Repo Map when requested
            return includeRepoMap ? this.generateRepoMap(1500) : 'No relevant context found.'
        }
        if (symbols.length === 0) return 'No relevant context found.'

        let context = '### Codebase Context\n\n'

        // Add a small repo map for structural awareness
        if (includeRepoMap) {
            const repoMap = this.generateRepoMap(800)
            if (repoMap) {
                context += repoMap + '\n---\n\n'
            }
        }

        context += '#### Targeted Code Snippets\n\n'

        // Group by file to reduce redundant reading and keep related code together
        const filePaths = [...new Set(symbols.map(s => s.filePath))].slice(0, maxFiles)

        for (const filePath of filePaths) {
            const file = this.index.find(f => f.path === filePath)
            if (file) {
                // Fetch content on demand to save RAM
                const electronAPI = globalThis.window.electronAPI
                if (!electronAPI) continue

                const fileRef = await electronAPI.fs.readFile(file.path)
                if (!fileRef?.success || !fileRef.content) continue

                const relativePath = this.workspacePath ? filePath.replace(this.workspacePath, '').replace(/^[/\\]/, '') : filePath
                context += `File: ${relativePath}\n\`\`\`\n`

                // Collect all symbols for this file that matched the query
                const fileSymbols = symbols.filter(s => s.filePath === filePath)

                // Get a merged window of lines to show
                const lineWindows: Array<{ start: number, end: number }> = fileSymbols.map(s => ({
                    start: Math.max(0, s.line - 15),
                    end: s.line + 25
                }))

                // Merge overlapping windows
                const mergedWindows: Array<{ start: number, end: number }> = []
                if (lineWindows.length > 0) {
                    lineWindows.sort((a, b) => a.start - b.start)
                    let current = lineWindows[0]
                    for (let i = 1; i < lineWindows.length; i++) {
                        if (lineWindows[i].start <= current.end) {
                            current.end = Math.max(current.end, lineWindows[i].end)
                        } else {
                            mergedWindows.push(current)
                            current = lineWindows[i]
                        }
                    }
                    mergedWindows.push(current)
                }

                const lines = fileRef.content.split('\n')
                for (const window of mergedWindows) {
                    const start = window.start
                    const end = Math.min(lines.length, window.end)
                    if (start > 0) context += '// ...\n'
                    context += lines.slice(start, end).join('\n') + '\n'
                    if (end < lines.length) context += '// ...\n'
                }

                context += '\n```\n\n'
            }
        }

        return context
    }

    /**
     * Generate a Repository Map: a condensed structural skeleton of the codebase.
     * Contains only signatures, class/function names, and file structure.
     * Fits into the LLM context window for navigation without reading every file.
     * (Per research report Section 4.1 - Repo Mapping)
     */
    generateRepoMap(maxTokens: number = 3000): string {
        if (this.index.length === 0) return ''

        let map = '### Repository Map (Project Skeleton)\n\n'
        let currentTokens = 10

        // Group symbols by file and sort by significance
        const sortedFiles = [...this.index]
            .sort((a, b) => b.symbols.length - a.symbols.length)

        for (const file of sortedFiles) {
            const relativePath = this.workspacePath
                ? file.path.replace(this.workspacePath, '').replace(/^[/\\]/, '')
                : file.path

            let fileContent = `${relativePath}:\n`

            // Prioritize important symbols
            const priorityOrder = { 'class': 1, 'interface': 2, 'function': 3, 'method': 4, 'variable': 5 }
            const sortedSymbols = [...file.symbols].sort((a, b) => {
                const pA = priorityOrder[a.type as keyof typeof priorityOrder] || 99
                const pB = priorityOrder[b.type as keyof typeof priorityOrder] || 99
                if (pA !== pB) return pA - pB
                return a.line - b.line
            })

            for (const symbol of sortedSymbols) {
                const typePrefixMap: Record<string, string> = {
                    'class': 'class',
                    'interface': 'interface',
                    'method': '  method',
                    'function': 'fn',
                    'variable': 'var'
                }
                const typePrefix = typePrefixMap[symbol.type] || 'var'
                const line = `  ${typePrefix} ${symbol.name} (L${symbol.line})\n`

                // Estimate tokens (roughly 4 chars per token)
                const lineTokens = Math.ceil(line.length / 4)

                if (currentTokens + lineTokens > maxTokens) break

                fileContent += line
                currentTokens += lineTokens
            }

            if (currentTokens > maxTokens) break
            map += fileContent + '\n'
        }

        return map
    }

    /**
     * Retrieve context with repo map included for broader project awareness.
     * Combines targeted symbol search with structural overview.
     */
    async retrieveContextWithMap(query: string, maxSymbolContext: number = 2000, maxMapTokens: number = 1500): Promise<string> {
        let context = ''

        // Add repo map for project-wide awareness (once, without duplicating inside retrieveContext)
        const repoMap = this.generateRepoMap(maxMapTokens)
        if (repoMap) {
            context += repoMap + '\n'
        }

        // Add targeted symbol context
        const symbolContext = await this.retrieveContext(query, 8, false)
        if (symbolContext !== 'No relevant context found.') {
            // Trim to budget
            context += symbolContext.slice(0, maxSymbolContext)
        }

        return context || 'No relevant context found.'
    }

    /**
     * Incremental re-index: re-indexes files that changed since the last
     * index, picks up files that are new to the workspace, and drops ones
     * that no longer exist.
     */
    async reindexChanged() {
        if (this.isIndexing || this.suspended() || !this.workspacePath) return
        const gen = this.workspaceGen
        this.isIndexing = true
        try {
            await this.runReindexChanged(gen)
        } finally {
            if (gen === this.workspaceGen) {
                this.isIndexing = false
            }
        }
    }

    private async runReindexChanged(gen: number) {
        if (this.suspended() || !this.workspacePath || gen !== this.workspaceGen) return

        const electronAPI = globalThis.window.electronAPI
        if (!electronAPI) return

        const indexed = new Set(this.index.map(f => f.path))
        let updated = 0
        let removed = 0

        for (let i = 0; i < this.index.length; i++) {
            if (gen !== this.workspaceGen) return
            const file = this.index[i]
            let stats: { success?: boolean; mtimeMs?: number; mtime?: number; size?: number } | undefined
            try {
                stats = await electronAPI.fs.stat(file.path)
            } catch {
                stats = { success: false }
            }
            if (gen !== this.workspaceGen) return
            if (!stats?.success) {
                // File is gone (fs:stat returns { success: false }); drop it from the index.
                this.index.splice(i, 1)
                i--
                removed++
                continue
            }
            if (typeof stats.size === 'number' && stats.size > MAX_FILE_BYTES) continue
            try {
                const mtime = stats.mtimeMs ?? stats.mtime ?? 0
                if (mtime > file.lastModified) {
                    const res = await electronAPI.fs.readFile(file.path)
                    if (gen !== this.workspaceGen) return
                    if (res?.success && typeof res.content === 'string' && res.content.length <= MAX_FILE_BYTES) {
                        const symbols = await this.extractSymbols(res.content, file.path)
                        if (gen !== this.workspaceGen) return
                        this.index[i] = {
                            ...file,
                            lastModified: mtime,
                            symbols
                        }
                        updated++
                    }
                }
            } catch {
                // A failed read leaves the stale entry; the next pass retries it.
            }
        }

        // Files added since the last full index.
        let added = 0
        try {
            const current = await this.collectFiles(this.workspacePath, [], MAX_INDEX_FILES, gen)
            if (gen !== this.workspaceGen) return
            for (const path of current) {
                if (gen !== this.workspaceGen || this.index.length >= MAX_INDEX_FILES) break
                if (indexed.has(path)) continue
                await this.indexFile(path, gen)
                added++
            }
        } catch (error) {
            logger.agent.warn('AIME: New-file scan failed', { error })
        }

        if (gen !== this.workspaceGen) return

        if (updated > 0 || added > 0 || removed > 0) {
            this.buildSearchIndex()
            await this.saveIndex(gen)
            logger.agent.info('AIME: Incremental re-index', { updated, added, removed })
        }
    }

    getStats() {
        return {
            isIndexing: this.isIndexing,
            filesIndexed: this.index.length,
            totalSymbols: this.getTotalSymbolCount(),
            workspace: this.workspacePath
        }
    }
}

export const aimeService = new AIMEService()
