/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import { ipcMain } from 'electron'
import { stopEverythingWithDetails } from '../services/shutdown'

/**
 * "Stop all processes" in Settings. Only processes Kalynt started are stopped;
 * other programs on the machine are never touched.
 */
export function registerNukeHandlers() {
    ipcMain.handle('nuke-processes', async (_event, level: 'soft' | 'hard' | 'factory') => {
        if (level === 'soft') {
            return { success: true, status: 'complete' as const, errors: [], message: 'Nothing to stop.' }
        }
        try {
            const detailed = await stopEverythingWithDetails()
            const total = detailed.totalStopped
            console.log('[Stop all]', detailed)
            const message = detailed.status === 'failed'
                ? `Failed to stop ${detailed.failedCount} process${detailed.failedCount === 1 ? '' : 'es'}.`
                : detailed.status === 'partial'
                    ? `Stopped ${total} process${total === 1 ? '' : 'es'}, but ${detailed.failedCount} failed to stop.`
                    : total
                        ? `Stopped ${total} process${total === 1 ? '' : 'es'}.`
                        : 'Nothing was running.'
            return {
                success: detailed.status !== 'failed',
                status: detailed.status,
                report: detailed.counts,
                errors: detailed.errors,
                message
            }
        } catch (error) {
            console.error('[Stop all] Failed:', error)
            const errMsg = error instanceof Error ? error.message : String(error)
            return {
                success: false,
                status: 'failed' as const,
                errors: [{ subsystem: 'shutdown', error: errMsg }],
                message: errMsg
            }
        }
    })
}
