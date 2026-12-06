/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import * as chokidar from 'chokidar'
import type { BrowserWindow as BrowserWindowType } from 'electron'
import { nativeHelperService } from '../services/native-helper-service'
import { rustCoreService } from '../services/rustCoreService'
import { extensionHostManager } from '../extensions/extensionHostManager'
import { mcpManager } from '../agent/mcpClient'
import { validatePath } from '../utils/pathValidator'
import { searchFolder } from './fs-search'
import { copyFolder } from './fs-backup'
import { writeTextFile } from './file-write'

const isWindows = process.platform === 'win32'

function normalizeForCompare(target: string): string {
    const resolved = path.resolve(target)
    return isWindows ? resolved.toLowerCase() : resolved
}

function isSameOrInside(parent: string, candidate: string): boolean {
    const p = normalizeForCompare(parent)
    const c = normalizeForCompare(candidate)
    if (c === p) return true
    const rel = path.relative(p, c)
    return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

function tryRealpath(target: string): string {
    const resolved = path.resolve(target)
    const realFn = fs.realpathSync.native ?? fs.realpathSync
    try {
        // Use realpathSync.native so case-insensitive filesystems (NTFS, APFS)
        // return true on-disk casing (enabling case-only renames like foo.ts -> Foo.ts).
        return realFn(resolved)
    } catch {
        // For non-existent targets (e.g. a new backup destination), resolve the
        // nearest existing ancestor so macOS /var -> /private/var symlinks match.
        const tail: string[] = []
        let cur = resolved
        while (true) {
            const parent = path.dirname(cur)
            if (parent === cur) return resolved
            tail.unshift(path.basename(cur))
            cur = parent
            try {
                return path.join(realFn(cur), ...tail)
            } catch {
                // Keep walking up.
            }
        }
    }
}

/**
 * Rejects dangerous filesystem roots, OS system folders, sensitive credential
 * stores, and Kalynt's own userData folder (except userData/workspaces/*).
 */
function validateWorkspaceDirectory(realTarget: string, userDataPath?: string): string | null {
    const parsed = path.parse(realTarget)
    if (parsed.root === realTarget) {
        return 'Cannot open a filesystem root as a workspace folder'
    }

    const realHome = tryRealpath(os.homedir())
    if (normalizeForCompare(realTarget) === normalizeForCompare(realHome)) {
        return 'Cannot open your entire home directory as a workspace folder; pick a project subfolder'
    }

    const realTmp = tryRealpath(os.tmpdir())
    if (normalizeForCompare(realTarget) === normalizeForCompare(realTmp)) {
        return 'Cannot open the system temp root as a workspace folder'
    }

    // Protect Kalynt's userData (secure-keys.json, extensions, models, etc.),
    // while allowing cloned project subdirectories inside userData/workspaces/<repo>.
    if (userDataPath) {
        const realUserData = tryRealpath(userDataPath)
        const realWorkspacesDir = tryRealpath(path.join(realUserData, 'workspaces'))
        if (isSameOrInside(realUserData, realTarget)) {
            const insideWorkspaces = isSameOrInside(realWorkspacesDir, realTarget)
                && normalizeForCompare(realTarget) !== normalizeForCompare(realWorkspacesDir)
            if (!insideWorkspaces) {
                return 'Cannot open Kalynt application data as a workspace folder'
            }
            // Explicitly allow cloned repos inside userData/workspaces/* even when
            // userData itself lives under ~/.config or ~/Library/Application Support.
            return null
        }
    }

    // Sensitive credential & browser profile directories inside $HOME
    const blockedHomeSubdirs = [
        '.ssh', '.gnupg', '.aws', '.kube', '.docker', '.config', '.pki',
        '.mozilla', '.chrome', '.local/share/keyrings',
        'Library/Keychains', 'Library/Application Support'
    ]
    for (const rel of blockedHomeSubdirs) {
        const blocked = tryRealpath(path.join(realHome, rel))
        if (isSameOrInside(blocked, realTarget)) {
            return 'Cannot open a sensitive system or credential directory as a workspace'
        }
    }

    if (isWindows) {
        const systemDrive = process.env.SystemDrive || 'C:'
        const blockedWin = [
            process.env.SystemRoot || `${systemDrive}\\Windows`,
            process.env.ProgramFiles || `${systemDrive}\\Program Files`,
            process.env['ProgramFiles(x86)'] || `${systemDrive}\\Program Files (x86)`,
            process.env.ProgramData || `${systemDrive}\\ProgramData`,
            `${systemDrive}\\System Volume Information`
        ]
        for (const dir of blockedWin) {
            if (isSameOrInside(dir, realTarget)) {
                return 'Cannot open a Windows system directory as a workspace'
            }
        }
        const appDataRoots = [process.env.APPDATA, process.env.LOCALAPPDATA].filter((v): v is string => Boolean(v))
        for (const root of appDataRoots) {
            if (normalizeForCompare(tryRealpath(root)) === normalizeForCompare(realTarget)) {
                return 'Cannot open AppData root as a workspace folder'
            }
        }
    } else {
        const blockedPosix = [
            '/etc', '/proc', '/sys', '/dev', '/boot', '/root',
            '/bin', '/sbin', '/lib', '/lib64', '/usr',
            '/System', '/Library', '/Applications',
            '/private/etc', '/private/var/db', '/private/var/root'
        ]
        for (const dir of blockedPosix) {
            if (isSameOrInside(tryRealpath(dir), realTarget)) {
                return 'Cannot open an operating system directory as a workspace'
            }
        }
        // Block /var itself and most of /var, while still allowing macOS /var/folders (os.tmpdir)
        // and subdirectories of /var/tmp.
        const realVar = tryRealpath('/var')
        if (isSameOrInside(realVar, realTarget)) {
            const realVarFolders = tryRealpath('/var/folders')
            const realVarTmp = tryRealpath('/var/tmp')
            const allowedVarTemp =
                (isSameOrInside(realVarFolders, realTarget) && normalizeForCompare(realTarget) !== normalizeForCompare(realVarFolders)) ||
                (isSameOrInside(realVarTmp, realTarget) && normalizeForCompare(realTarget) !== normalizeForCompare(realVarTmp))
            if (!allowedVarTemp) {
                return 'Cannot open a system /var directory as a workspace'
            }
        }
    }

    return null
}

// Stateful maps for file watchers
const watchers = new Map<string, chokidar.FSWatcher>()
const nativeWatchers = new Set<string>() // Track IDs using native watcher
const nativeWatcherRoots = new Map<string, string>() // watcherId -> watched root path
const watcherOperations = new Map<string, Promise<unknown>>() // Serialize watch/unwatch per ID
let watcherGeneration = 0

function serializeWatcherOp<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = watcherOperations.get(id) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(fn)
    watcherOperations.set(id, next)
    void next.finally(() => {
        if (watcherOperations.get(id) === next) {
            watcherOperations.delete(id)
        }
    })
    return next
}

// Folders the explorer never shows and that are far too large to watch.
const WATCH_IGNORED = /(^|[\\/])(\.[^\\/]*|node_modules|__pycache__)([\\/]|$)/

function isIgnoredWatchPath(root: string | undefined, candidate: string): boolean {
    if (root) {
        // Canonicalize both paths so macOS /var/folders -> /private/var/folders symlinks
        // still match WATCH_IGNORED for .git/ and node_modules/ events.
        const relative = path.relative(tryRealpath(root), tryRealpath(candidate))
        return relative !== '' && !relative.startsWith('..') && WATCH_IGNORED.test(relative)
    }
    return WATCH_IGNORED.test(candidate)
}

/** Disposes all active chokidar and native macOS file watchers. */
export async function disposeAllWatchers(): Promise<void> {
    watcherGeneration++
    const closePromises: Promise<void>[] = []
    watchers.forEach((watcher) => {
        closePromises.push(watcher.close().catch(error => console.warn('[FS] Failed to close watcher:', error)))
    })
    watchers.clear()
    await Promise.all(closePromises)

    const nativeIds = [...nativeWatchers]
    nativeWatchers.clear()
    nativeWatcherRoots.clear()
    for (const id of nativeIds) {
        if (nativeHelperService.isAvailable()) {
            await nativeHelperService.request('watch-stop', { watcherId: id })
                .catch(error => console.warn('[FS] Failed to stop native watcher:', error))
        }
    }
}

// macOS FSEvents from the native helper. An event names its watcher when the
// helper knows it; otherwise every native watcher is told.
nativeHelperService.on('file-changed', (params: { path: string, flags: number, watcherId?: string }) => {
    const mainWindow = nativeHelperService.getMainWindow()
    if (!mainWindow || mainWindow.isDestroyed() || !params?.path) return
    // kFSEventStreamEventFlagItemCreated = 0x100, ItemRemoved = 0x200.
    // Atomic saves coalesce Created + Removed flags on the same path; check disk
    // existence before reporting an unlink so open files aren't falsely closed.
    let event: 'add' | 'unlink' | 'change' = 'change'
    const hasCreated = Boolean(params.flags & 0x00000100)
    const hasRemoved = Boolean(params.flags & 0x00000200)
    if (hasRemoved && !fs.existsSync(params.path)) {
        event = 'unlink'
    } else if (hasCreated && !hasRemoved) {
        event = 'add'
    }
    const targets = params.watcherId ? (nativeWatchers.has(params.watcherId) ? [params.watcherId] : []) : [...nativeWatchers]
    for (const id of targets) {
        const root = nativeWatcherRoots.get(id)
        if (isIgnoredWatchPath(root, params.path)) continue
        mainWindow.webContents.send('fs:change', { id, event, path: params.path })
    }
})

export function registerFileSystemHandlers(
    ipcMain: Electron.IpcMain,
    dialog: Electron.Dialog,
    getMainWindow: () => BrowserWindowType | null,
    getCurrentWorkspacePath: () => string | null,
    setCurrentWorkspacePath: (path: string | null) => void,
    getModelsDir: () => string,
    getUserDataPath?: () => string
) {
    // Set workspace and clear all watchers
    const changeWorkspace = async (workspacePath: string | null) => {
        let resolvedWorkspace: string | null = null
        if (workspacePath !== null) {
            try {
                if (typeof workspacePath !== 'string' || !workspacePath.trim() || workspacePath.includes('\0') || !path.isAbsolute(workspacePath)) {
                    return { success: false, error: 'Choose an existing workspace folder' }
                }
                const stat = await fs.promises.stat(workspacePath)
                if (!stat.isDirectory()) {
                    return { success: false, error: 'Choose an existing workspace folder' }
                }
                const realTarget = await fs.promises.realpath(workspacePath)
                const blockedReason = validateWorkspaceDirectory(realTarget, getUserDataPath?.())
                if (blockedReason) {
                    console.warn('[FS] Blocked fs:setWorkspace for restricted path:', workspacePath, '->', realTarget)
                    return { success: false, error: blockedReason }
                }
                resolvedWorkspace = path.resolve(workspacePath)
            } catch (error) {
                return { success: false, error: String(error) }
            }
        }
        // Re-entering the same folder must not kill a watcher still used by
        // mounted editor panels (for example when switching workspace tabs).
        if (resolvedWorkspace === getCurrentWorkspacePath()) return { success: true }
        await disposeAllWatchers()
        setCurrentWorkspacePath(resolvedWorkspace)
        extensionHostManager.setWorkspaceFolders(resolvedWorkspace ? [resolvedWorkspace] : [])
        void mcpManager.refresh().catch(() => undefined)
        console.log('[Main] Workspace set to:', resolvedWorkspace)
        return { success: true }
    }
    // Folder validation and watcher disposal are asynchronous. Serialize them
    // so rapid workspace switches finish in the order the renderer requested.
    let pendingWorkspaceChange: Promise<void> = Promise.resolve()
    const activateWorkspace = (workspacePath: string | null) => {
        const result = pendingWorkspaceChange.then(() => changeWorkspace(workspacePath))
            .catch(error => ({ success: false, error: String(error) }))
        pendingWorkspaceChange = result.then(() => undefined)
        return result
    }
    ipcMain.handle('fs:setWorkspace', (_event, workspacePath: string | null) => activateWorkspace(workspacePath))

    // Open folder dialog
    ipcMain.handle('fs:openFolder', async () => {
        const mainWindow = getMainWindow()
        if (!mainWindow) return { success: false, error: 'No main window' }
        const result = await dialog.showOpenDialog(mainWindow, {
            properties: ['openDirectory']
        })
        if (result.canceled || result.filePaths.length === 0) {
            return { success: false, canceled: true }
        }
        const activated = await activateWorkspace(result.filePaths[0])
        if (!activated.success) return activated
        console.log('[Main] Workspace opened:', result.filePaths[0])
        return { success: true, path: result.filePaths[0] }
    })

    // Check if file exists
    ipcMain.handle('file-exists', async (_event, filePath: string) => {
        try {
            if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) {
                return false
            }

            // Check models directory only for paths inside MODELS_DIR or bare filenames without separators
            const MODELS_DIR = getModelsDir()
            const isBareFilename = !filePath.includes('/') && !filePath.includes('\\') && filePath !== '.' && filePath !== '..'
            const isInsideModels = path.isAbsolute(filePath) && isSameOrInside(tryRealpath(MODELS_DIR), tryRealpath(filePath))
            if (isBareFilename || isInsideModels) {
                try {
                    const safeModelPath = validatePath(MODELS_DIR, filePath)
                    const stat = await fs.promises.stat(safeModelPath)
                    if (stat.isFile()) {
                        return true
                    }
                } catch {
                    // Ignore validation/stat errors for models and fall through
                }
            }

            // Try current workspace
            const currentWorkspacePath = getCurrentWorkspacePath()
            if (currentWorkspacePath) {
                const safePath = validatePath(currentWorkspacePath, filePath)
                return fs.existsSync(safePath)
            }

            return false
        } catch {
            return false
        }
    })

    // Delete model file (restricted to models directory)
    ipcMain.handle('delete-model', async (_event, filePath: string) => {
        try {
            const MODELS_DIR = getModelsDir()
            const safePath = validatePath(MODELS_DIR, filePath)
            if (!safePath.startsWith(MODELS_DIR)) {
                return { success: false, error: 'Access denied: Invalid model path' }
            }
            if (fs.existsSync(safePath)) {
                fs.unlinkSync(safePath)
            }
            return { success: true }
        } catch (error) {
            return { success: false, error: String(error) }
        }
    })

    // Read directory contents
    ipcMain.handle('fs:readDir', async (_event, dirPath: string) => {
        try {
            const currentWorkspacePath = getCurrentWorkspacePath()
            if (!currentWorkspacePath) {
                return { success: false, error: 'No workspace open' }
            }
            const safePath = validatePath(currentWorkspacePath, dirPath)
            const entries = await fs.promises.readdir(safePath, { withFileTypes: true })
            const items = await Promise.all(entries
                .filter(entry => {
                    const name = entry.name
                    if (name === '.env' || name === '.git' || name === 'node_modules') return false
                    if (name.endsWith('.key') || name.endsWith('.pem')) return false
                    return true
                })
                .map(async entry => {
                    const entryPath = path.join(dirPath, entry.name)
                    const fullPath = path.join(safePath, entry.name)
                    let isDirectory = entry.isDirectory()
                    let isFile = entry.isFile()
                    let stats = { size: 0, mtimeMs: Date.now() }
                    try {
                        if (entry.isSymbolicLink()) {
                            const safeLink = validatePath(currentWorkspacePath, fullPath)
                            const linkStats = await fs.promises.stat(safeLink)
                            isDirectory = linkStats.isDirectory()
                            isFile = linkStats.isFile()
                            if (isFile) {
                                stats = linkStats
                            }
                        } else if (isFile) {
                            stats = await fs.promises.stat(fullPath)
                        }
                    } catch (error_) {
                        if (!entry.isSymbolicLink()) {
                            console.error('[Main] Failed to stat file during readDir:', error_)
                        }
                    }
                    return {
                        name: entry.name,
                        path: entryPath,
                        isDirectory,
                        isFile,
                        size: stats.size,
                        lastModified: stats.mtimeMs
                    }
                }))
            return { success: true, items }
        } catch (error) {
            return { success: false, error: String(error) }
        }
    })

    // Read file contents
    ipcMain.handle('fs:readFile', async (_event, filePath: string) => {
        try {
            const currentWorkspacePath = getCurrentWorkspacePath()
            if (!currentWorkspacePath) {
                return { success: false, error: 'No workspace open' }
            }
            const safePath = validatePath(currentWorkspacePath, filePath)
            const content = await fs.promises.readFile(safePath, 'utf-8')
            return { success: true, content }
        } catch (error) {
            return { success: false, error: String(error) }
        }
    })

    // Read binary file contents (returns Uint8Array)
    ipcMain.handle('fs:readBinaryFile', async (_event, filePath: string) => {
        try {
            // Note: We might need to access node_modules which could be outside current workspace
            // but for now we assume it's within or we'll adjust validation.
            const currentWorkspacePath = getCurrentWorkspacePath()
            if (!currentWorkspacePath) {
                return { success: false, error: 'No workspace open' }
            }
            const safePath = validatePath(currentWorkspacePath, filePath)
            const content = await fs.promises.readFile(safePath)
            return { success: true, content: new Uint8Array(content) }
        } catch (error) {
            return { success: false, error: String(error) }
        }
    })

    // Get file stats
    ipcMain.handle('fs:stat', async (_event, filePath: string) => {
        try {
            const currentWorkspacePath = getCurrentWorkspacePath()
            if (!currentWorkspacePath) {
                return { success: false, error: 'No workspace open' }
            }
            const safePath = validatePath(currentWorkspacePath, filePath)
            const stats = await fs.promises.stat(safePath)
            return {
                success: true,
                size: stats.size,
                mtimeMs: stats.mtimeMs,
                isDirectory: stats.isDirectory(),
                isFile: stats.isFile()
            }
        } catch (error) {
            return { success: false, error: String(error) }
        }
    })

    // Write file contents
    ipcMain.handle('fs:writeFile', async (_event, options: { path: string, content: string, encoding?: BufferEncoding, expectedContent?: string | null }) => {
        try {
            const currentWorkspacePath = getCurrentWorkspacePath()
            if (!currentWorkspacePath) {
                return { success: false, error: 'No workspace open' }
            }
            const safePath = validatePath(currentWorkspacePath, options.path)
            return await writeTextFile(safePath, options.content, options.encoding || 'utf-8', options.expectedContent)
        } catch (error) {
            return { success: false, error: String(error) }
        }
    })

    // Create empty file
    ipcMain.handle('fs:createFile', async (_event, filePath: string) => {
        try {
            const currentWorkspacePath = getCurrentWorkspacePath()
            if (!currentWorkspacePath) {
                return { success: false, error: 'No workspace open' }
            }
            const safePath = validatePath(currentWorkspacePath, filePath)
            await fs.promises.mkdir(path.dirname(safePath), { recursive: true })
            // 'wx' fails instead of emptying a file that already exists.
            await fs.promises.writeFile(safePath, '', { encoding: 'utf-8', flag: 'wx' })
            return { success: true }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
                return { success: false, error: `${path.basename(filePath)} already exists` }
            }
            return { success: false, error: String(error) }
        }
    })

    // Create directory
    ipcMain.handle('fs:createDir', async (_event, dirPath: string) => {
        try {
            const currentWorkspacePath = getCurrentWorkspacePath()
            if (!currentWorkspacePath) {
                return { success: false, error: 'No workspace open' }
            }
            const safePath = validatePath(currentWorkspacePath, dirPath)
            await fs.promises.mkdir(safePath, { recursive: true })
            return { success: true }
        } catch (error) {
            return { success: false, error: String(error) }
        }
    })

    // Delete file or directory
    ipcMain.handle('fs:delete', async (_event, itemPath: string) => {
        try {
            const currentWorkspacePath = getCurrentWorkspacePath()
            if (!currentWorkspacePath) {
                return { success: false, error: 'No workspace open' }
            }
            const safePath = validatePath(currentWorkspacePath, itemPath)
            if (normalizeForCompare(tryRealpath(safePath)) === normalizeForCompare(tryRealpath(currentWorkspacePath))) {
                return { success: false, error: 'Cannot delete the workspace root folder' }
            }
            const stat = await fs.promises.lstat(safePath)
            if (stat.isDirectory()) {
                await fs.promises.rm(safePath, { recursive: true })
            } else {
                await fs.promises.unlink(safePath)
            }
            return { success: true }
        } catch (error) {
            return { success: false, error: String(error) }
        }
    })

    // Rename file or directory
    ipcMain.handle('fs:rename', async (_event, options: { oldPath: string, newPath: string }) => {
        try {
            const currentWorkspacePath = getCurrentWorkspacePath()
            if (!currentWorkspacePath) {
                return { success: false, error: 'No workspace open' }
            }
            const safeOld = validatePath(currentWorkspacePath, options.oldPath)
            const safeNew = validatePath(currentWorkspacePath, options.newPath)
            const workspaceReal = normalizeForCompare(tryRealpath(currentWorkspacePath))
            if (normalizeForCompare(tryRealpath(safeOld)) === workspaceReal || normalizeForCompare(tryRealpath(safeNew)) === workspaceReal) {
                return { success: false, error: 'Cannot rename the workspace root folder' }
            }
            // Never replace something else; a case-only rename points at the same file.
            if (fs.existsSync(safeNew) && tryRealpath(safeNew) !== tryRealpath(safeOld)) {
                return { success: false, error: `${path.basename(safeNew)} already exists there` }
            }
            await fs.promises.mkdir(path.dirname(safeNew), { recursive: true })
            await fs.promises.rename(safeOld, safeNew)
            return { success: true }
        } catch (error) {
            return { success: false, error: String(error) }
        }
    })

    // Byte-preserving copy of a file or directory within the workspace
    ipcMain.handle('fs:copyPath', async (_event, options: { source: string; destination: string; overwrite?: boolean }) => {
        try {
            const currentWorkspacePath = getCurrentWorkspacePath()
            if (!currentWorkspacePath) {
                return { success: false, error: 'No workspace open' }
            }
            if (!options?.source || !options?.destination) {
                return { success: false, error: 'Source and destination paths are required' }
            }
            const safeSource = validatePath(currentWorkspacePath, options.source)
            const safeDest = validatePath(currentWorkspacePath, options.destination)
            const realSource = tryRealpath(safeSource)
            const realDest = tryRealpath(safeDest)

            if (isSameOrInside(realSource, realDest)) {
                return { success: false, error: 'Cannot copy a path onto itself or inside itself' }
            }
            if (!options.overwrite && fs.existsSync(safeDest)) {
                return { success: false, error: `${path.basename(safeDest)} already exists` }
            }

            if (rustCoreService.isAvailable()) {
                try {
                    const rustRes = await rustCoreService.copyPath({
                        source: safeSource,
                        destination: safeDest,
                        overwrite: Boolean(options.overwrite)
                    })
                    if (rustRes) {
                        return { success: true, destination: safeDest, filesCopied: rustRes.filesCopied, bytesCopied: rustRes.bytesCopied }
                    }
                } catch (err) {
                    console.warn('[FS] rustCoreService.copyPath failed, falling back to Node:', err)
                }
            }

            const srcStat = await fs.promises.lstat(safeSource)
            await fs.promises.mkdir(path.dirname(safeDest), { recursive: true })
            if (srcStat.isDirectory()) {
                await fs.promises.cp(safeSource, safeDest, {
                    recursive: true,
                    force: Boolean(options.overwrite),
                    errorOnExist: !options.overwrite,
                    verbatimSymlinks: true
                })
            } else if (srcStat.isSymbolicLink()) {
                if (options.overwrite) {
                    await fs.promises.rm(safeDest, { force: true, recursive: true })
                }
                const linkTarget = await fs.promises.readlink(safeSource)
                await fs.promises.symlink(linkTarget, safeDest)
            } else {
                const flags = options.overwrite ? 0 : fs.constants.COPYFILE_EXCL
                await fs.promises.copyFile(safeSource, safeDest, flags)
            }
            return { success: true, destination: safeDest }
        } catch (error) {
            return { success: false, error: String(error) }
        }
    })

    // Index workspace files (preferring Rust native core)
    ipcMain.handle('fs:indexWorkspace', async (_event, options: { dirPath?: string; maxFiles?: number; maxFileBytes?: number }) => {
        try {
            const currentWorkspacePath = getCurrentWorkspacePath()
            if (!currentWorkspacePath) {
                return { success: false, error: 'No workspace open' }
            }
            const safePath = validatePath(currentWorkspacePath, options?.dirPath || currentWorkspacePath)
            const maxFiles = Math.min(100_000, Math.max(1, Number(options?.maxFiles) || 20_000))
            const maxFileBytes = options?.maxFileBytes

            if (rustCoreService.isAvailable()) {
                try {
                    const rustRes = await rustCoreService.indexWorkspace({
                        root: safePath,
                        maxFiles,
                        maxFileBytes
                    })
                    if (rustRes) {
                        return { success: true, ...rustRes }
                    }
                } catch (err) {
                    console.warn('[FS] rustCoreService.indexWorkspace failed, falling back to Node:', err)
                }
            }

            const skipDirs = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'target', '__pycache__'])
            const files: Array<{ path: string; size: number; mtimeMs: number }> = []
            let truncated = false

            const walk = async (dir: string, depth: number): Promise<void> => {
                if (depth > 20 || files.length >= maxFiles) {
                    if (files.length >= maxFiles) truncated = true
                    return
                }
                let entries: fs.Dirent[]
                try {
                    entries = await fs.promises.readdir(dir, { withFileTypes: true })
                } catch {
                    return
                }
                for (const entry of entries) {
                    if (files.length >= maxFiles) {
                        truncated = true
                        return
                    }
                    if (entry.name.startsWith('.') || skipDirs.has(entry.name)) continue
                    const full = path.join(dir, entry.name)
                    if (entry.isDirectory()) {
                        await walk(full, depth + 1)
                    } else if (entry.isFile()) {
                        try {
                            const st = await fs.promises.stat(full)
                            if (typeof maxFileBytes === 'number' && st.size > maxFileBytes) continue
                            files.push({ path: path.relative(safePath, full), size: st.size, mtimeMs: st.mtimeMs })
                        } catch {
                            // Ignore transient unreadable file
                        }
                    }
                }
            }

            await walk(safePath, 0)
            return { success: true, files, truncated }
        } catch (error) {
            return { success: false, error: String(error) }
        }
    })

    // Rust native core status
    ipcMain.handle('rust-core:status', () => {
        return rustCoreService.getStatus()
    })

    // Watch directory for changes
    ipcMain.handle('fs:watchDir', async (_event, options: { id: string, dirPath: string }) => {
        if (!options?.id || typeof options.id !== 'string') {
            return { success: false, error: 'Invalid watcher id' }
        }
        return serializeWatcherOp(options.id, async () => {
            try {
                const startGeneration = watcherGeneration
                const currentWorkspacePath = getCurrentWorkspacePath()
                if (!currentWorkspacePath) {
                    return { success: false, error: 'No workspace open' }
                }
                const safePath = validatePath(currentWorkspacePath, options.dirPath)

                // Close existing
                const existingWatcher = watchers.get(options.id)
                if (existingWatcher) {
                    watchers.delete(options.id)
                    await existingWatcher.close().catch(err => console.warn(`[FS] Failed to close existing watcher ${options.id}:`, err))
                }
                if (nativeWatchers.has(options.id)) {
                    nativeWatchers.delete(options.id)
                    nativeWatcherRoots.delete(options.id)
                    if (nativeHelperService.isAvailable()) {
                        await nativeHelperService.request('watch-stop', { watcherId: options.id })
                            .catch(err => console.warn(`[FS] Failed to stop native watcher ${options.id}:`, err))
                    }
                }

                if (watcherGeneration !== startGeneration || getCurrentWorkspacePath() !== currentWorkspacePath) {
                    return { success: false, error: 'Workspace changed while starting watcher' }
                }

                // Prefer Native FSEvents on macOS
                if (process.platform === 'darwin' && nativeHelperService.isAvailable()) {
                    try {
                        await nativeHelperService.request('watch-start', {
                            path: safePath,
                            watcherId: options.id
                        })
                        if (watcherGeneration !== startGeneration || getCurrentWorkspacePath() !== currentWorkspacePath) {
                            await nativeHelperService.request('watch-stop', { watcherId: options.id }).catch(() => undefined)
                            return { success: false, error: 'Workspace changed while starting native watcher' }
                        }
                        nativeWatchers.add(options.id)
                        nativeWatcherRoots.set(options.id, safePath)
                        console.log(`[FS] Using native FSEvents for ${options.id}`)
                        return { success: true, native: true }
                    } catch (e) {
                        console.warn('[FS] Native watch failed, falling back to Chokidar:', e)
                    }
                }

                // Fallback to Chokidar
                const watcher = chokidar.watch(safePath, {
                    // Tested relative to the root so a workspace inside a hidden folder still works.
                    ignored: (candidate: string) => isIgnoredWatchPath(safePath, candidate),
                    persistent: true,
                    ignoreInitial: true
                })
                watcher.on('error', err => console.warn(`[FS] Watcher ${options.id} error:`, err))
                watcher.on('all', (event, filePath) => {
                    const win = getMainWindow()
                    if (!win || win.isDestroyed()) return
                    win.webContents.send('fs:change', {
                        id: options.id,
                        event,
                        path: filePath
                    })
                })
                if (watcherGeneration !== startGeneration || getCurrentWorkspacePath() !== currentWorkspacePath) {
                    await watcher.close().catch(() => undefined)
                    return { success: false, error: 'Workspace changed while starting watcher' }
                }
                watchers.set(options.id, watcher)
                return { success: true, native: false }
            } catch (error) {
                return { success: false, error: String(error) }
            }
        })
    })

    // Unwatch directory
    ipcMain.handle('fs:unwatchDir', async (_event, id: string) => {
        if (!id || typeof id !== 'string') return { success: true }
        return serializeWatcherOp(id, async () => {
            const watcher = watchers.get(id)
            if (watcher) {
                watchers.delete(id)
                await watcher.close().catch(err => console.warn(`[FS] Failed to close watcher ${id}:`, err))
            }

            if (nativeWatchers.has(id)) {
                nativeWatchers.delete(id)
                nativeWatcherRoots.delete(id)
                if (nativeHelperService.isAvailable()) {
                    await nativeHelperService.request('watch-stop', { watcherId: id }).catch((error) => {
                        console.warn(`[FS] Failed to stop native watcher ${id}:`, error)
                    })
                }
            }
            return { success: true }
        })
    })

    // NEW: Search files (cross-platform grep-like functionality)
    ipcMain.handle('fs:search', async (_event, options: {
        searchPath: string
        pattern: string
        filePattern?: string
        maxResults?: number
        caseSensitive?: boolean
        regex?: boolean
        wholeWord?: boolean
        exclude?: string[]
    }) => {
        try {
            const currentWorkspacePath = getCurrentWorkspacePath()
            if (!currentWorkspacePath) {
                return { success: false, error: 'No workspace open' }
            }

            const safePath = validatePath(currentWorkspacePath, options.searchPath || currentWorkspacePath)
            return await searchFolder(safePath, options.pattern, options.filePattern, options.maxResults || 100, {
                caseSensitive: options.caseSensitive,
                regex: options.regex,
                wholeWord: options.wholeWord,
                exclude: options.exclude
            })
        } catch (error) {
            return { success: false, error: String(error) }
        }
    })

    // NEW: Backup workspace
    ipcMain.handle('fs:backup', async () => {
        try {
            const currentWorkspace = getCurrentWorkspacePath()
            const mainWindow = getMainWindow()
            if (!currentWorkspace || !mainWindow) return { success: false, error: 'No workspace or window' }

            const { canceled, filePath: destPath } = await dialog.showSaveDialog(mainWindow, {
                title: 'Back up workspace',
                defaultPath: `${path.basename(currentWorkspace)}-backup-${new Date().toISOString().slice(0, 10)}`,
                buttonLabel: 'Back up'
            })

            if (canceled || !destPath) return { success: false, canceled: true }

            const resolvedDest = path.resolve(destPath)
            if (isSameOrInside(tryRealpath(currentWorkspace), tryRealpath(resolvedDest))) {
                return { success: false, error: 'Choose a location outside the workspace folder' }
            }
            const destStat = await fs.promises.lstat(resolvedDest).catch((err: NodeJS.ErrnoException) => {
                if (err.code === 'ENOENT') return null
                throw err
            })
            if (destStat) {
                if (!destStat.isDirectory()) {
                    return { success: false, error: 'Choose a new or empty folder for the backup' }
                }
                if ((await fs.promises.readdir(resolvedDest)).length > 0) {
                    return { success: false, error: 'Choose a new or empty folder for the backup' }
                }
            }
            await copyFolder(currentWorkspace, resolvedDest)
            return { success: true, path: destPath }
        } catch (error) {
            console.error('[Main] Backup failed:', error)
            return { success: false, error: String(error) }
        }
    })
}
