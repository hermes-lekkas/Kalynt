/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
/**
 * IPC handlers for Dependency Manager
 */

import path from 'node:path'
import { ipcMain, BrowserWindow } from 'electron'
import { getDependencyManager } from '../terminal/dependencyManager'
import { validatePath } from '../utils/pathValidator'

export function registerDependencyHandlers(
    getMainWindow: () => BrowserWindow | null,
    getCurrentWorkspacePath?: () => string | null
): void {
    const dependencyManager = getDependencyManager()

    dependencyManager.setWindowGetter(getMainWindow)

    const resolveWorkspace = (requested?: string): string => {
        const active = getCurrentWorkspacePath?.()
        if (active) {
            return requested ? validatePath(active, requested) : path.resolve(active)
        }
        if (getCurrentWorkspacePath) {
            throw new Error('No workspace open')
        }
        if (typeof requested !== 'string' || !requested.trim() || requested.includes('\0')) {
            throw new Error('Invalid workspace path')
        }
        return path.resolve(requested)
    }

    // Detect package manager in workspace
    ipcMain.handle('deps:detect', async (_event, workspacePath: string) => {
        try {
            const safeWorkspace = resolveWorkspace(workspacePath)
            const manager = await dependencyManager.detectPackageManager(safeWorkspace)
            return manager ? {
                success: true,
                manager: {
                    name: manager.name,
                    command: manager.command,
                    manifestFile: manager.manifestFile,
                    lockFile: manager.lockFile,
                    languageId: manager.languageId
                }
            } : { success: false, error: 'No package manager detected' }
        } catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) }
        }
    })

    // Get package manager for language
    ipcMain.handle('deps:getForLanguage', async (_event, languageId: string) => {
        const manager = dependencyManager.getPackageManagerForLanguage(languageId)
        return manager ? {
            success: true,
            manager: {
                name: manager.name,
                command: manager.command,
                manifestFile: manager.manifestFile,
                languageId: manager.languageId
            }
        } : { success: false, error: `No package manager for language: ${languageId}` }
    })

    // Install a package
    ipcMain.handle('deps:install', async (_event, packageName: string, options: {
        workspacePath: string
        global?: boolean
        dev?: boolean
        version?: string
    }) => {
        try {
            const safeWorkspace = resolveWorkspace(options?.workspacePath)
            return dependencyManager.installPackage(packageName, { ...options, workspacePath: safeWorkspace })
        } catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) }
        }
    })

    // Install all dependencies from manifest
    ipcMain.handle('deps:installAll', async (_event, workspacePath: string) => {
        try {
            const safeWorkspace = resolveWorkspace(workspacePath)
            return dependencyManager.installAllDependencies(safeWorkspace)
        } catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) }
        }
    })

    // Uninstall a package
    ipcMain.handle('deps:uninstall', async (_event, packageName: string, workspacePath: string) => {
        try {
            const safeWorkspace = resolveWorkspace(workspacePath)
            return dependencyManager.uninstallPackage(packageName, safeWorkspace)
        } catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) }
        }
    })

    // Update package(s)
    ipcMain.handle('deps:update', async (_event, packageName: string | null, workspacePath: string) => {
        try {
            const safeWorkspace = resolveWorkspace(workspacePath)
            return dependencyManager.updatePackage(packageName, safeWorkspace)
        } catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) }
        }
    })

    // List installed packages
    ipcMain.handle('deps:list', async (_event, workspacePath: string) => {
        try {
            const safeWorkspace = resolveWorkspace(workspacePath)
            return dependencyManager.listPackages(safeWorkspace)
        } catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) }
        }
    })

    // Initialize new project
    ipcMain.handle('deps:init', async (_event, managerName: string, workspacePath: string) => {
        try {
            const safeWorkspace = resolveWorkspace(workspacePath)
            return dependencyManager.initProject(managerName, safeWorkspace)
        } catch (error) {
            return { success: false, error: error instanceof Error ? error.message : String(error) }
        }
    })

    // Get supported package managers
    ipcMain.handle('deps:getSupportedManagers', async () => {
        return dependencyManager.getSupportedManagers().map(m => ({
            name: m.name,
            command: m.command,
            languageId: m.languageId,
            manifestFile: m.manifestFile
        }))
    })

    // Kill running operation
    ipcMain.handle('deps:kill', async (_event, operationId: string) => {
        return dependencyManager.killOperation(operationId)
    })

    console.log('[Main] Dependency manager IPC handlers registered')
}
