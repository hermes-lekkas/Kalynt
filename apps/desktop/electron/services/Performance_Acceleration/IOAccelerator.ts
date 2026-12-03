/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import * as fs from 'fs'
import * as path from 'path'
import { rustCoreService } from '../rustCoreService'

class LRUCache<K, V> {
    private map = new Map<K, V>()

    constructor(private capacity: number) { }

    get(key: K): V | undefined {
        if (!this.map.has(key)) return undefined
        const val = this.map.get(key)!
        this.map.delete(key)
        this.map.set(key, val)
        return val
    }

    set(key: K, value: V) {
        if (this.map.has(key)) {
            this.map.delete(key)
        } else if (this.map.size >= this.capacity) {
            this.map.delete(this.map.keys().next().value!)
        }
        this.map.set(key, value)
    }

    clear() {
        this.map.clear()
    }
}

/**
 * IOAccelerator
 * 
 * Optimizes file system operations, indexing, and watching.
 * Bridges to native helpers for high-performance I/O tasks.
 */
export class IOAccelerator {
    private indexCache = new LRUCache<string, string[]>(50) // Cache for 50 directory scans
    private fileMetadataCache = new LRUCache<string, fs.Stats>(500) // 500 file stats max

    /**
     * Rapidly scans a directory and its subdirectories.
     * Uses Rust native core if available, otherwise falls back to a bounded recursive scan.
     */
    public async scanDirectory(dirPath: string): Promise<string[]> {
        if (rustCoreService.isAvailable()) {
            try {
                const res = await rustCoreService.glob({ root: dirPath, pattern: '*', limit: 20_000 })
                if (res) {
                    const abs = res.files.map(f => path.isAbsolute(f) ? f : path.join(dirPath, f))
                    this.indexCache.set(dirPath, abs)
                    return abs
                }
            } catch (e) {
                console.warn('[IOAccelerator] Rust scan failed, falling back:', e)
            }
        }

        // Bounded Node.js fallback
        const files: string[] = []
        await this.recursiveReaddir(dirPath, files, 0)
        this.indexCache.set(dirPath, files)
        return files
    }

    private async recursiveReaddir(dirPath: string, fileList: string[], depth: number) {
        if (depth > 20 || fileList.length >= 20_000) return
        let entries: fs.Dirent[]
        try {
            entries = await fs.promises.readdir(dirPath, { withFileTypes: true })
        } catch {
            return
        }

        for (const entry of entries) {
            if (fileList.length >= 20_000) return
            const fullPath = path.join(dirPath, entry.name)

            if (entry.isDirectory()) {
                if (['node_modules', '.git', '.next', 'dist', 'build', 'release', 'target', '__pycache__'].includes(entry.name)) continue
                await this.recursiveReaddir(fullPath, fileList, depth + 1)
            } else if (entry.isFile()) {
                fileList.push(fullPath)
            }
        }
    }

    /**
     * Efficiently searches for a pattern in the workspace via Rust native core.
     */
    public async searchFiles(pattern: string, rootDir: string): Promise<any[]> {
        if (rustCoreService.isAvailable()) {
            const res = await rustCoreService.search({ root: rootDir, pattern, maxResults: 500 })
            if (res) return res.matches
        }
        return []
    }

    /**
     * Pre-warms the file metadata cache for a given directory (bounded to cache capacity).
     */
    public async prewarmCache(dirPath: string) {
        const files = (this.indexCache.get(dirPath) || await this.scanDirectory(dirPath)).slice(0, 500)

        const batchSize = 100
        for (let i = 0; i < files.length; i += batchSize) {
            const batch = files.slice(i, i + batchSize)
            await Promise.all(batch.map(async (file) => {
                try {
                    const stats = await fs.promises.stat(file)
                    this.fileMetadataCache.set(file, stats)
                } catch {
                    // Ignore errors for missing/unreadable files
                }
            }))
        }

        console.log(`[IOAccelerator] Pre-warmed cache for ${files.length} files in ${dirPath}`)
    }

    public setupWatcher(_dirPath: string, _callback: (event: string, path: string) => void) {
        // File watching is handled centrally by file-system.ts (FSEvents/Chokidar).
    }

    public clearCache() {
        this.indexCache.clear()
        this.fileMetadataCache.clear()
    }
}
