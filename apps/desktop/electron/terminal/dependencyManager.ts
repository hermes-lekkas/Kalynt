/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
/**
 * DependencyManager - Unified package manager integration for all supported languages
 */

import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import { sendToWindow } from '../utils/window'
import { findBinary, killProcessTree, wrapWindowsCommand } from '../handlers/code-exec/binaries'
import { managedEnv } from '../services/runtimes/manifest'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import type { BrowserWindow } from 'electron'
import {
    PACKAGE_MANAGERS,
    LANGUAGE_TO_MANAGER,
    getEnhancedPATH,
    getPythonCommand,
    getInstallInstructions,
    parsePackageList,
    buildInstallArgs,
    type PackageManagerConfig,
    type InstallOptions,
    type PackageInfo,
    type DependencyResult
} from './packageManagers'

export type { PackageManagerConfig, InstallOptions, PackageInfo, DependencyResult }

// Package names and versions as package managers accept them; never an option or shell syntax.
const PACKAGE_SPEC = /^(?!-)[\w@./:~^<>=!+*-]{1,214}$/

export class DependencyManager extends EventEmitter {
    private getWindow: () => BrowserWindow | null = () => null
    private runningProcesses = new Map<string, ChildProcess>()

    constructor() {
        super()
    }

    /** The window is created after the handlers are registered, so it is looked up on each send. */
    setWindowGetter(getter: () => BrowserWindow | null): void {
        this.getWindow = getter
    }

    private send(channel: string, payload: unknown) {
        sendToWindow(this.getWindow(), channel, payload)
    }

    /** Stops every running package manager command. */
    async killAll(): Promise<number> {
        const procs = [...this.runningProcesses.values()]
        this.runningProcesses.clear()
        await Promise.all(procs.map(killProcessTree))
        return procs.length
    }

    // SECURITY: Allowlist of safe package manager commands
    private static readonly SAFE_COMMANDS = new Set([
        'npm', 'yarn', 'pnpm', 'bun',           // JavaScript
        'pip', 'pip3', 'pipx',                   // Python
        'cargo',                                  // Rust
        'go',                                     // Go
        'gem', 'bundle', 'bundler',              // Ruby
        'composer',                               // PHP
        'mvn', 'gradle',                          // Java
        'dotnet',                                 // .NET
        'pub', 'flutter', 'dart'                  // Dart/Flutter
    ])

    /**
     * Validate that a command is in our allowlist
     */
    private isCommandSafe(command: string): boolean {
        const baseCommand = command.split(/[/\\]/).pop() || command
        const cleanCommand = baseCommand.replace(/\.(exe|cmd|bat)$/i, '')
        return DependencyManager.SAFE_COMMANDS.has(cleanCommand.toLowerCase())
    }

    /**
     * Resolve command for a package manager, preferring Python virtualenvs when present.
     */
    private resolveManagerCommand(manager: PackageManagerConfig, workspacePath: string): string {
        if (manager.name === 'pip' || manager.name === 'pip3') {
            const venvCommand = getPythonCommand(workspacePath)
            if (venvCommand !== 'pip') {
                return venvCommand
            }
        }
        return manager.command
    }

    /**
     * Check if a binary (or explicit venv absolute executable) is available.
     */
    private async isBinaryAvailable(command: string): Promise<boolean> {
        if (!this.isCommandSafe(command)) {
            console.warn(`[DependencyManager] Blocked unsafe command: ${command}`)
            return false
        }

        if (path.isAbsolute(command)) {
            try {
                await fs.promises.access(
                    command,
                    process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK
                )
                return true
            } catch {
                return false
            }
        }

        return (await findBinary(command)) !== null
    }

    /**
     * Detect which package manager to use based on workspace files
     */
    async detectPackageManager(workspacePath: string): Promise<PackageManagerConfig | null> {
        try {
            const files = await fs.promises.readdir(workspacePath)

            // Check package.json for packageManager field (Corepack standard)
            if (files.includes('package.json')) {
                try {
                    const packageJsonPath = path.join(workspacePath, 'package.json')
                    const packageJsonContent = await fs.promises.readFile(packageJsonPath, 'utf-8')
                    const packageJson = JSON.parse(packageJsonContent)

                    if (packageJson.packageManager) {
                        const managerName = packageJson.packageManager.split('@')[0]
                        if (managerName === 'yarn' && PACKAGE_MANAGERS.yarn) return PACKAGE_MANAGERS.yarn
                        if (managerName === 'pnpm' && PACKAGE_MANAGERS.pnpm) return PACKAGE_MANAGERS.pnpm
                        if (managerName === 'npm' && PACKAGE_MANAGERS.npm) return PACKAGE_MANAGERS.npm
                        if (managerName === 'bun' && PACKAGE_MANAGERS.bun) return PACKAGE_MANAGERS.bun
                    }
                } catch (error) {
                    console.log('[DependencyManager] Could not read packageManager field from package.json:', error)
                }
            }

            // Lock files first (most specific)
            if (files.includes('yarn.lock')) return PACKAGE_MANAGERS.yarn
            if (files.includes('pnpm-lock.yaml')) return PACKAGE_MANAGERS.pnpm
            if (files.includes('bun.lockb') || files.includes('bun.lock')) return PACKAGE_MANAGERS.bun
            if (files.includes('package-lock.json')) return PACKAGE_MANAGERS.npm
            if (files.includes('Cargo.lock')) return PACKAGE_MANAGERS.cargo
            if (files.includes('Gemfile.lock')) return PACKAGE_MANAGERS.bundler
            if (files.includes('composer.lock')) return PACKAGE_MANAGERS.composer
            if (files.includes('pubspec.lock')) return PACKAGE_MANAGERS.pub
            if (files.includes('go.sum')) return PACKAGE_MANAGERS.go

            // Manifest files
            if (files.includes('package.json')) return PACKAGE_MANAGERS.npm
            if (files.includes('Cargo.toml')) return PACKAGE_MANAGERS.cargo
            if (files.includes('requirements.txt')) return PACKAGE_MANAGERS.pip
            if (files.includes('pyproject.toml')) return PACKAGE_MANAGERS.pip
            if (files.includes('Gemfile')) return PACKAGE_MANAGERS.bundler
            if (files.includes('composer.json')) return PACKAGE_MANAGERS.composer
            if (files.includes('go.mod')) return PACKAGE_MANAGERS.go
            if (files.includes('pom.xml')) return PACKAGE_MANAGERS.maven
            if (files.includes('build.gradle') || files.includes('build.gradle.kts')) return PACKAGE_MANAGERS.gradle
            if (files.includes('pubspec.yaml')) return PACKAGE_MANAGERS.pub
            if (files.some(f => f.endsWith('.csproj'))) return PACKAGE_MANAGERS.dotnet

            return null
        } catch (error) {
            console.error('[DependencyManager] Error detecting package manager:', error)
            return null
        }
    }

    /**
     * Get package manager for a specific language
     */
    getPackageManagerForLanguage(languageId: string): PackageManagerConfig | null {
        const managerName = LANGUAGE_TO_MANAGER[languageId]
        return managerName ? PACKAGE_MANAGERS[managerName] : null
    }

    /**
     * Install a package
     */
    async installPackage(
        packageName: string,
        options: InstallOptions
    ): Promise<DependencyResult> {
        const manager = await this.detectPackageManager(options.workspacePath)
        if (!manager) {
            return { success: false, error: 'No package manager detected in workspace' }
        }

        if (manager.name === 'maven' || manager.name === 'gradle') {
            return {
                success: false,
                error: `${manager.name} does not support installing a single package via CLI; add it to ${manager.manifestFile} and run Install All.`
            }
        }

        // Check venv pip first when present, before falling back to system pip
        const commandToUse = this.resolveManagerCommand(manager, options.workspacePath)
        if (!(await this.isBinaryAvailable(commandToUse))) {
            return {
                success: false,
                error: `${manager.name} is not installed.\n\nInstall instructions:\n${getInstallInstructions(manager.command)}`
            }
        }

        if (!PACKAGE_SPEC.test(packageName)) {
            return { success: false, error: `"${packageName}" is not a valid package name` }
        }
        if (options.version && !PACKAGE_SPEC.test(options.version)) {
            return { success: false, error: `"${options.version}" is not a valid package version` }
        }

        const args = buildInstallArgs(manager, {
            global: options.global,
            dev: options.dev
        })

        if (manager.name === 'dotnet' || manager.name === 'bundler' || manager.name === 'gem') {
            args.push(packageName)
            if (options.version) {
                args.push('--version', options.version)
            }
        } else {
            const versionSep =
                manager.languageId === 'python'
                    ? '=='
                    : manager.name === 'composer' || manager.name === 'pub'
                        ? ':'
                        : '@'
            const pkgSpec = options.version ? `${packageName}${versionSep}${options.version}` : packageName
            if (!PACKAGE_SPEC.test(pkgSpec)) {
                return { success: false, error: `"${pkgSpec}" is not a valid package name` }
            }
            args.push(pkgSpec)
        }

        return this.runCommand(commandToUse, args, options.workspacePath)
    }

    /**
     * Install all dependencies from manifest file
     */
    async installAllDependencies(workspacePath: string): Promise<DependencyResult> {
        const manager = await this.detectPackageManager(workspacePath)
        if (!manager) {
            return { success: false, error: 'No package manager detected. Create a package.json, Cargo.toml, or requirements.txt first.' }
        }

        const commandToUse = this.resolveManagerCommand(manager, workspacePath)
        if (!(await this.isBinaryAvailable(commandToUse))) {
            return {
                success: false,
                error: `${manager.name} is not installed.\n\nInstall instructions:\n${getInstallInstructions(manager.command)}`
            }
        }

        let args: string[]
        switch (manager.name) {
            case 'npm':
            case 'yarn':
            case 'pnpm':
            case 'bun':
                args = ['install']
                break
            case 'pip':
            case 'pip3': {
                const hasRequirements = fs.existsSync(path.join(workspacePath, 'requirements.txt'))
                const hasPyproject = fs.existsSync(path.join(workspacePath, 'pyproject.toml'))
                if (hasRequirements) {
                    args = ['install', '-r', 'requirements.txt']
                } else if (hasPyproject) {
                    args = ['install', '-e', '.']
                } else {
                    return { success: false, error: 'Neither requirements.txt nor pyproject.toml was found in the workspace.' }
                }
                break
            }
            case 'cargo':
                args = ['build']
                break
            case 'go':
                args = ['mod', 'download']
                break
            case 'bundler':
                args = ['install']
                break
            case 'composer':
                args = ['install']
                break
            case 'maven':
                args = ['install', '-DskipTests']
                break
            case 'gradle':
                args = ['build', '-x', 'test']
                break
            case 'dotnet':
                args = ['restore']
                break
            case 'pub':
                args = ['pub', 'get']
                break
            default:
                args = manager.installArgs
        }

        return this.runCommand(commandToUse, args, workspacePath)
    }

    /**
     * Uninstall a package
     */
    async uninstallPackage(packageName: string, workspacePath: string): Promise<DependencyResult> {
        const manager = await this.detectPackageManager(workspacePath)
        if (!manager) {
            return { success: false, error: 'No package manager detected in workspace' }
        }
        if (manager.name === 'maven' || manager.name === 'gradle') {
            return {
                success: false,
                error: `${manager.name} does not support uninstalling a single package via CLI; edit ${manager.manifestFile} directly.`
            }
        }

        if (!PACKAGE_SPEC.test(packageName)) {
            return { success: false, error: `"${packageName}" is not a valid package name` }
        }
        const commandToUse = this.resolveManagerCommand(manager, workspacePath)
        const args = [...manager.uninstallArgs, packageName]
        return this.runCommand(commandToUse, args, workspacePath)
    }

    /**
     * Update a package (or all packages if no name specified)
     */
    async updatePackage(packageName: string | null, workspacePath: string): Promise<DependencyResult> {
        const manager = await this.detectPackageManager(workspacePath)
        if (!manager) {
            return { success: false, error: 'No package manager detected in workspace' }
        }
        if (packageName && (manager.name === 'maven' || manager.name === 'gradle')) {
            return {
                success: false,
                error: `${manager.name} does not support updating a single package via CLI; edit ${manager.manifestFile} or update all dependencies.`
            }
        }

        const commandToUse = this.resolveManagerCommand(manager, workspacePath)
        const args = [...manager.updateArgs]
        if (packageName) {
            if (!PACKAGE_SPEC.test(packageName)) {
                return { success: false, error: `"${packageName}" is not a valid package name` }
            }
            args.push(packageName)
        }
        return this.runCommand(commandToUse, args, workspacePath)
    }

    /**
     * List installed packages
     */
    async listPackages(workspacePath: string): Promise<{ success: boolean; operationId?: string; packages?: PackageInfo[]; error?: string }> {
        const manager = await this.detectPackageManager(workspacePath)
        if (!manager) {
            return { success: false, error: 'No package manager detected in workspace' }
        }

        const commandToUse = this.resolveManagerCommand(manager, workspacePath)
        const result = await this.runCommand(commandToUse, manager.listArgs, workspacePath, true)

        if (!result.success) {
            return { success: false, operationId: result.operationId, error: result.error }
        }

        try {
            const packages = parsePackageList(manager.name, result.output || '')
            return { success: true, operationId: result.operationId, packages }
        } catch (error) {
            return { success: false, operationId: result.operationId, error: `Failed to parse package list: ${error}` }
        }
    }

    /**
     * Initialize a new project with the specified package manager
     */
    async initProject(managerName: string, workspacePath: string): Promise<DependencyResult> {
        const manager = PACKAGE_MANAGERS[managerName]
        if (!manager || !manager.initCommand) {
            return { success: false, error: `Cannot initialize project with ${managerName}` }
        }

        return this.runCommand(manager.command, manager.initCommand, workspacePath)
    }

    /**
     * Get all supported package managers
     */
    getSupportedManagers(): PackageManagerConfig[] {
        return Object.values(PACKAGE_MANAGERS)
    }

    /**
     * Get IDs of currently running dependency operations.
     */
    getActiveOperations(): string[] {
        return Array.from(this.runningProcesses.keys())
    }

    /**
     * Kill a running operation
     */
    killOperation(operationId: string): boolean {
        const proc = this.runningProcesses.get(operationId)
        if (!proc) return false
        this.runningProcesses.delete(operationId)
        void killProcessTree(proc)
        return true
    }

    /**
     * Run a package manager command
     */
    private runCommand(
        command: string,
        args: string[],
        cwd: string,
        silent = false
    ): Promise<DependencyResult> {
        const operationId = `deps_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`

        return new Promise((resolve) => {
            void (async () => {
                try {
                    let stdout = ''
                    let stderr = ''

                    // No shell: package names reach the package manager as plain arguments.
                    const executable = path.isAbsolute(command) ? command : (await findBinary(command, cwd)) || command
                    const wrapped = wrapWindowsCommand(executable, args)
                    console.log(`[DependencyManager] Running (${operationId}): ${command} ${args.join(' ')} in ${cwd}`)

                    const proc = spawn(wrapped.command, wrapped.args, {
                        cwd,
                        shell: false,
                        windowsHide: true,
                        windowsVerbatimArguments: wrapped.windowsVerbatimArguments,
                        env: {
                            ...process.env,
                            ...managedEnv(),
                            PATH: getEnhancedPATH()
                        }
                    })

                    this.runningProcesses.set(operationId, proc)
                    if (!silent) {
                        this.send('deps:output', {
                            operationId,
                            type: 'stdout',
                            data: ''
                        })
                    }

                    proc.stdout?.on('data', (data: Buffer) => {
                        const output = data.toString()
                        stdout += output
                        if (!silent) {
                            this.send('deps:output', {
                                operationId,
                                type: 'stdout',
                                data: output
                            })
                        }
                    })

                    proc.stderr?.on('data', (data: Buffer) => {
                        const output = data.toString()
                        stderr += output
                        if (!silent) {
                            this.send('deps:output', {
                                operationId,
                                type: 'stderr',
                                data: output
                            })
                        }
                    })

                    proc.on('close', (exitCode: number | null) => {
                        this.runningProcesses.delete(operationId)
                        const success = exitCode === 0

                        this.send('deps:complete', {
                            operationId,
                            success,
                            exitCode
                        })

                        resolve({
                            success,
                            operationId,
                            output: stdout,
                            error: success ? undefined : stderr || `Process exited with code ${exitCode}`,
                            exitCode: exitCode ?? undefined
                        })
                    })

                    proc.on('error', (error: Error) => {
                        this.runningProcesses.delete(operationId)

                        this.send('deps:complete', {
                            operationId,
                            success: false,
                            error: error.message
                        })

                        resolve({
                            success: false,
                            operationId,
                            error: error.message
                        })
                    })
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error)
                    this.runningProcesses.delete(operationId)
                    this.send('deps:complete', {
                        operationId,
                        success: false,
                        error: message
                    })
                    resolve({
                        success: false,
                        operationId,
                        error: message
                    })
                }
            })()
        })
    }
}

// Singleton instance
let dependencyManagerInstance: DependencyManager | null = null

export function getDependencyManager(): DependencyManager {
    if (!dependencyManagerInstance) {
        dependencyManagerInstance = new DependencyManager()
    }
    return dependencyManagerInstance
}
