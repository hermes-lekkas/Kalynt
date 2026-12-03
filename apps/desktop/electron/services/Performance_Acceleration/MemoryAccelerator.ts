/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import { app, BrowserWindow } from 'electron'
import { nativeHelperService } from '../native-helper-service'
import { readMemorySnapshot } from '../memoryGuard'
import { sendToWindow } from '../../utils/window'

export enum PerformanceMode {
    BALANCED = 'balanced',
    HIGH_PERFORMANCE = 'high_performance',
    POWER_SAVER = 'power_saver'
}

/**
 * MemoryAccelerator
 *
 * Optimizes RAM usage across the main and renderer processes.
 * Implements garbage collection hints and memory pressure handling using
 * MemAvailable on Linux and vm_stat reclaimable pages on macOS so reclaimable
 * cache never false-triggers GC.
 */
export class MemoryAccelerator {
    private mode: PerformanceMode = PerformanceMode.BALANCED
    private gcTimer: NodeJS.Timeout | null = null
    private checkInterval: number = 15_000 // 15 seconds default (balanced mode)
    private memoryThreshold: number = 0.82 // 82% RAM usage threshold
    private readonly criticalPressureThreshold: number = 0.92 // Only dispose workers under critical pressure

    constructor() {
        this.init()
    }

    private init() {
        // Listen to OS memory pressure warnings
        app.on('child-process-gone', (_event, details) => {
            if (details.reason === 'oom') {
                console.warn('[MemoryAccelerator] A child process went out of memory!')
                this.requestGarbageCollection(true)
            }
        })

        // Monitor system resources and adjust mode
        this.startMonitoring()
    }

    private startMonitoring() {
        if (this.gcTimer) clearInterval(this.gcTimer)

        this.gcTimer = setInterval(() => {
            this.checkMemoryUsage()
        }, this.checkInterval)
        this.gcTimer.unref?.()
    }

    /**
     * Checks current memory usage using Linux MemAvailable and macOS vm_stat
     * (falling back to os.freemem on Windows) and triggers GC if necessary.
     */
    private checkMemoryUsage() {
        const { available, total } = readMemorySnapshot()
        if (total <= 0) return
        const usedPercent = (total - available) / total

        if (usedPercent > this.memoryThreshold) {
            const isCritical = usedPercent > this.criticalPressureThreshold
            this.requestGarbageCollection(isCritical)
        }
    }

    /**
     * Attempts to trigger garbage collection in the main process and all windows.
     * Only disposes renderer workers on critical memory pressure (>92% or OOM).
     */
    public requestGarbageCollection(disposeWorkers = false) {
        // Main process GC (requires --expose_gc flag)
        if (typeof globalThis.gc === 'function') {
            try {
                globalThis.gc()
                console.log('[MemoryAccelerator] Main process GC triggered.')
            } catch (e) {
                console.error('[MemoryAccelerator] Failed to trigger main GC:', e)
            }
        }

        // Trigger GC in all renderer processes via IPC; only dispose workers under critical pressure
        const windows = BrowserWindow.getAllWindows()
        for (const win of windows) {
            sendToWindow(win, 'performance:request-gc', undefined)
            if (disposeWorkers) {
                sendToWindow(win, 'performance:dispose-workers', undefined)
            }
        }

        // RAM: Also trim the Swift native helper process (macOS)
        if (process.platform === 'darwin' && nativeHelperService.isAvailable()) {
            nativeHelperService.request('memory-trim').catch(() => { /* ignore */ })
        }
    }

    /**
     * Notifies renderers to pause non-essential background tasks (file
     * indexing, heavy AI pre-loading). Called when memory runs critically low.
     */
    public suspendBackgroundTasks() {
        const windows = BrowserWindow.getAllWindows()
        for (const win of windows) {
            sendToWindow(win, 'performance:suspend-background-tasks', undefined)
        }
    }

    /**
     * Sets the performance mode of the application.
     */
    public setPerformanceMode(mode: PerformanceMode) {
        this.mode = mode
        console.log(`[MemoryAccelerator] Performance mode set to: ${mode}`)

        switch (mode) {
            case PerformanceMode.HIGH_PERFORMANCE:
                this.checkInterval = 30_000 // 30s — less frequent, prioritize compute
                this.memoryThreshold = 0.88
                break
            case PerformanceMode.BALANCED:
                this.checkInterval = 15_000 // 15s
                this.memoryThreshold = 0.82
                break
            case PerformanceMode.POWER_SAVER:
                this.checkInterval = 10_000 // 10s
                this.memoryThreshold = 0.78
                this.requestGarbageCollection(false)
                break
        }

        this.startMonitoring()

        for (const win of BrowserWindow.getAllWindows()) {
            this.optimizeMonaco(win)
        }
    }

    /**
     * Optimizes Monaco Editor settings by sending a configuration update to a
     * loaded renderer window. Never forces minimap on over user preferences;
     * only disables heavy extras in Power Saver mode.
     */
    public optimizeMonaco(win: BrowserWindow) {
        if (win.isDestroyed() || win.webContents.isDestroyed()) return
        const payload: Record<string, unknown> = {
            maxTokenizationLineLength: 10000,
            stopRenderingLineAfter: 5000,
            folding: this.mode !== PerformanceMode.POWER_SAVER,
            scrollbar: {
                useShadows: false,
                verticalHasArrows: false,
                horizontalHasArrows: false,
                vertical: 'visible',
                horizontal: 'visible',
                verticalScrollbarSize: 10,
                horizontalScrollbarSize: 10
            }
        }
        if (this.mode === PerformanceMode.POWER_SAVER) {
            payload.minimap = { enabled: false }
        }
        sendToWindow(win, 'performance:optimize-monaco', payload)
    }

    public getStatus() {
        const metrics = app.getAppMetrics()
        let totalWorkingSetSize = 0
        let totalPrivateMemory = 0

        for (const metric of metrics) {
            totalWorkingSetSize += metric.memory.workingSetSize
            totalPrivateMemory += (metric.memory.privateBytes || 0)
        }

        // workingSetSize is typically considered the best equivalent to RSS for Chromium processes
        return {
            mode: this.mode,
            rss: Math.round(totalWorkingSetSize / 1024), // converting KB to MB
            // keeping extra data just in case needed later, though not actively used by FE right now
            totalPrivateBytes: Math.round(totalPrivateMemory / 1024),
        }
    }

    public dispose() {
        if (this.gcTimer) {
            clearInterval(this.gcTimer)
            this.gcTimer = null
        }
    }
}
