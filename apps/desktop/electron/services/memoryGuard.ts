/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * AIME MemoryGuard: watches system memory while a local model is loaded and
 * frees it before the machine starts swapping, plus unloads models that have
 * been idle long enough. The renderer is told through LLM events.
 */
import fs from 'fs'
import os from 'os'
import { execFile, execFileSync } from 'node:child_process'

export interface MemorySnapshot {
    /** Bytes the system can hand out before it starts swapping. */
    available: number
    total: number
}

const DARWIN_VM_STAT_TTL_MS = 4000
let cachedDarwinAvailable: number | null = null
let cachedDarwinAt = 0
let darwinRefreshInFlight = false

function parseDarwinVmStatAvailable(output: string): number | null {
    const pageSizeMatch = /page size of (\d+) bytes/i.exec(output)
    const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 4096
    if (!Number.isFinite(pageSize) || pageSize <= 0) return null
    const readPages = (label: string): number => {
        const match = new RegExp(`^${label}:\\s+(\\d+)\\.?$`, 'm').exec(output)
        return match ? Number(match[1]) : 0
    }
    const free = readPages('Pages free')
    const inactive = readPages('Pages inactive')
    const speculative = readPages('Pages speculative')
    // Note: macOS vm_stat already includes "Pages purgeable" inside "Pages inactive";
    // adding purgeable again would double-count reclaimable memory.
    const pages = free + inactive + speculative
    if (!Number.isFinite(pages) || pages <= 0) return null
    return Math.min(os.totalmem(), pages * pageSize)
}

function refreshDarwinAvailableAsync(): void {
    if (darwinRefreshInFlight) return
    darwinRefreshInFlight = true
    execFile('vm_stat', [], { encoding: 'utf8', timeout: 2000 }, (err, stdout) => {
        darwinRefreshInFlight = false
        if (err || !stdout) return
        const parsed = parseDarwinVmStatAvailable(stdout)
        if (parsed !== null) {
            cachedDarwinAvailable = parsed
            cachedDarwinAt = Date.now()
        }
    })
}

/** Prefer Linux MemAvailable and macOS vm_stat (free + inactive + speculative); fall back to os.freemem. */
export function readMemorySnapshot(): MemorySnapshot {
    if (process.platform === 'linux') {
        try {
            const info = fs.readFileSync('/proc/meminfo', 'utf8')
            const available = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(info)
            const total = /^MemTotal:\s+(\d+)\s+kB$/m.exec(info)
            if (available && total) {
                return { available: Number(available[1]) * 1024, total: Number(total[1]) * 1024 }
            }
        } catch { /* fall through */ }
    } else if (process.platform === 'darwin') {
        const total = os.totalmem()
        const now = Date.now()
        if (cachedDarwinAvailable === null) {
            try {
                const stdout = execFileSync('vm_stat', [], { encoding: 'utf8', timeout: 500 })
                const parsed = parseDarwinVmStatAvailable(stdout)
                if (parsed !== null) {
                    cachedDarwinAvailable = parsed
                    cachedDarwinAt = now
                }
            } catch {
                // Fall back to async refresh + os.freemem
                refreshDarwinAvailableAsync()
            }
        } else if (now - cachedDarwinAt >= DARWIN_VM_STAT_TTL_MS) {
            refreshDarwinAvailableAsync()
        }
        if (cachedDarwinAvailable !== null) {
            return { available: cachedDarwinAvailable, total }
        }
        return { available: os.freemem(), total }
    }
    return { available: os.freemem(), total: os.totalmem() }
}

export type UnloadReason = 'low-memory' | 'idle'

export interface MemoryGuardHooks {
    /** True while a model occupies memory. */
    isModelActive: () => boolean
    /** True while a generation is running; idle unload never interrupts one. */
    isGenerating: () => boolean
    /** Frees the model (aborting any generation when the system is out of memory). */
    unload: (reason: UnloadReason) => void | Promise<void>
}

const CHECK_INTERVAL_MS = 5000
/** After an emergency unload, wait before considering another. */
const LOW_MEMORY_COOLDOWN_MS = 60_000

class MemoryGuard {
    private hooks: MemoryGuardHooks | null = null
    private timer: NodeJS.Timeout | null = null
    /** Bytes to keep free for the OS and other apps; 0 disables the emergency unload. */
    private reservedBytes = 512 * 1024 * 1024
    /** Unload after this many idle minutes; 0 disables. */
    private idleMinutes = 0
    private lastActivity = Date.now()
    private lastEmergencyUnload = 0
    private lastSnapshot: MemorySnapshot | null = null
    private unloading = false

    configure(hooks: MemoryGuardHooks, options: { reservedMB?: number; idleUnloadMinutes?: number } = {}): void {
        this.hooks = hooks
        if (options.reservedMB !== undefined) this.reservedBytes = Math.max(0, options.reservedMB) * 1024 * 1024
        if (options.idleUnloadMinutes !== undefined) this.idleMinutes = Math.max(0, options.idleUnloadMinutes)
        this.lastActivity = Date.now()
    }

    start(): void {
        if (this.timer) return
        this.timer = setInterval(() => this.check(), CHECK_INTERVAL_MS)
        // Never keep the process alive just for the guard.
        this.timer.unref?.()
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer)
        this.timer = null
    }

    /** Marks now as the last time the model did something. */
    touch(): void {
        this.lastActivity = Date.now()
    }

    /** Latest reading, for display. */
    snapshot(): MemorySnapshot {
        if (!this.lastSnapshot) this.lastSnapshot = readMemorySnapshot()
        return this.lastSnapshot
    }

    private triggerUnload(reason: UnloadReason): void {
        if (!this.hooks || this.unloading) return
        this.unloading = true
        Promise.resolve()
            .then(() => this.hooks?.unload(reason))
            .catch(err => {
                console.error(`[MemoryGuard] Model unload (${reason}) failed:`, err)
            })
            .finally(() => {
                this.unloading = false
            })
    }

    private check(): void {
        const snap = readMemorySnapshot()
        this.lastSnapshot = snap
        if (!this.hooks || this.unloading || !this.hooks.isModelActive()) return

        if (this.reservedBytes > 0 && snap.available < this.reservedBytes) {
            const now = Date.now()
            if (now - this.lastEmergencyUnload < LOW_MEMORY_COOLDOWN_MS) return
            this.lastEmergencyUnload = now
            console.warn(`[MemoryGuard] Only ${(snap.available / 1048576).toFixed(0)} MB free; unloading the model to avoid swapping`)
            this.triggerUnload('low-memory')
            return
        }

        if (this.idleMinutes > 0 && !this.hooks.isGenerating()) {
            const idleMs = Date.now() - this.lastActivity
            if (idleMs > this.idleMinutes * 60_000) {
                console.warn(`[MemoryGuard] Model idle for ${Math.round(idleMs / 60_000)} min; unloading`)
                this.triggerUnload('idle')
            }
        }
    }
}

export const memoryGuard = new MemoryGuard()
