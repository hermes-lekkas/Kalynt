/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import path from 'node:path'
import { detectHardwareInfo, getRealTimeStats } from '../services/hardware-service'
import { validatePath } from '../utils/pathValidator'

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['https:', 'http:', 'mailto:'])
const ALLOWED_APP_PATHS = new Set(['temp', 'userData', 'logs', 'downloads', 'documents'] as const)
const UNC_PATH_RE = /^(\\\\|\/\/)/

type AllowedAppPath = 'temp' | 'userData' | 'logs' | 'downloads' | 'documents'

function isAllowedExternalUrl(raw: unknown): string | null {
    if (typeof raw !== 'string') return null
    const trimmed = raw.trim()
    if (!trimmed) return null
    try {
        const parsed = new URL(trimmed)
        if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) return null
        if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.hostname) return null
        return parsed.toString()
    } catch {
        return null
    }
}

export function registerAppInfoHandlers(
    ipcMain: Electron.IpcMain,
    app: Electron.App,
    modelsDir: string,
    getCurrentWorkspacePath?: () => string | null
) {
    ipcMain.handle('get-app-path', () => app.getPath('userData'))

    ipcMain.handle('get-version', () => app.getVersion())

    ipcMain.handle('get-models-directory', () => modelsDir)

    ipcMain.handle('shell:openExternal', async (_event, url: string) => {
        const safeUrl = isAllowedExternalUrl(url)
        if (!safeUrl) {
            console.warn('[AppInfo] Blocked shell:openExternal for disallowed URL:', String(url).slice(0, 120))
            return { success: false, error: 'Only https, http, and mailto links can be opened externally.' }
        }
        const electron = await import('electron')
        await electron.shell.openExternal(safeUrl)
        return { success: true }
    })

    ipcMain.handle('shell:showItemInFolder', async (_event, itemPath: string) => {
        if (typeof itemPath !== 'string' || !itemPath.trim() || itemPath.includes('\0')) {
            return { success: false, error: 'An absolute path is required.' }
        }
        if (UNC_PATH_RE.test(itemPath)) {
            console.warn('[AppInfo] Blocked shell:showItemInFolder for UNC path:', itemPath.slice(0, 120))
            return { success: false, error: 'Network (UNC) paths are not allowed.' }
        }
        if (!path.isAbsolute(itemPath)) {
            return { success: false, error: 'An absolute path is required.' }
        }
        const allowedRoots = [app.getPath('userData')]
        const activeWorkspace = getCurrentWorkspacePath?.()
        if (activeWorkspace) {
            allowedRoots.unshift(activeWorkspace)
        }
        let safePath: string | null = null
        for (const root of allowedRoots) {
            try {
                safePath = validatePath(root, itemPath)
                break
            } catch {
                // Try next allowed root
            }
        }
        if (!safePath) {
            console.warn('[AppInfo] Blocked shell:showItemInFolder outside allowed roots:', itemPath.slice(0, 120))
            return { success: false, error: 'Path must be inside the active workspace or application data directory.' }
        }
        const electron = await import('electron')
        electron.shell.showItemInFolder(safePath)
        return { success: true }
    })

    ipcMain.handle('get-hardware-info', async () => {
        return await detectHardwareInfo()
    })

    ipcMain.handle('get-realtime-stats', () => {
        return getRealTimeStats()
    })

    ipcMain.handle('app:getPath', (_event, name: string) => {
        if (typeof name !== 'string' || !ALLOWED_APP_PATHS.has(name as AllowedAppPath)) {
            throw new Error(`Disallowed app path: ${String(name)}`)
        }
        return app.getPath(name as AllowedAppPath)
    })
}
