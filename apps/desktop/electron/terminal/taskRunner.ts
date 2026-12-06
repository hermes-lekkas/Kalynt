/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
// main-process/taskRunner.ts
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import path from 'node:path'
import fs from 'node:fs'
import { app } from 'electron'
import treeKill from 'tree-kill'
import { findBinary, setEnvPath, wrapWindowsCommand } from '../handlers/code-exec/binaries'
import { managedEnv, withManagedPath } from '../services/runtimes/manifest'
import { createDefaultTaskProviders } from './taskProviders'
import type { TaskDefinition, TaskExecution, TaskProvider } from './taskTypes'

export type { TaskDefinition, TaskExecution, TaskProvider } from './taskTypes'

const MAX_EXECUTION_OUTPUT_CHARS = 1024 * 1024 // 1 MB tail per execution
const MAX_COMPLETED_EXECUTIONS = 50

function appendCappedOutput(current: string, chunk: string): string {
    if (!chunk) return current
    const combined = current + chunk
    return combined.length > MAX_EXECUTION_OUTPUT_CHARS ? combined.slice(-MAX_EXECUTION_OUTPUT_CHARS) : combined
}

function isPidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0)
    } catch (err) {
        return (err as NodeJS.ErrnoException)?.code === 'EPERM'
    }
    if (process.platform === 'linux') {
        try {
            const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8')
            if (/^State:\s*[ZX]/m.test(status)) return false
        } catch {
            return false
        }
    }
    return true
}

async function waitForExit(proc: import('node:child_process').ChildProcess, pid: number, timeoutMs = 1500): Promise<boolean> {
    if (proc.exitCode !== null || !isPidAlive(pid)) return true
    const deadline = Date.now() + timeoutMs
    return new Promise((resolve) => {
        let settled = false
        const finish = (exited: boolean) => {
            if (settled) return
            settled = true
            clearInterval(poll)
            proc.off('exit', onExit)
            proc.off('close', onExit)
            resolve(exited)
        }
        const onExit = () => finish(!isPidAlive(pid))
        proc.once('exit', onExit)
        proc.once('close', onExit)
        const poll = setInterval(() => {
            if (!isPidAlive(pid)) finish(true)
            else if (Date.now() >= deadline) finish(false)
        }, 50)
    })
}

async function killProcessTree(proc: import('node:child_process').ChildProcess): Promise<{ stopped: boolean; error?: string }> {
    if (!proc || !proc.pid || proc.exitCode !== null) return { stopped: true }
    const pid = proc.pid
    if (process.platform !== 'win32') {
        // Signal the detached process group atomically first so grandchildren don't orphan before dying.
        try {
            process.kill(-pid, 'SIGKILL')
        } catch {
            // Fall through to tree-kill
        }
    }
    await new Promise<void>((resolve) => {
        treeKill(pid, 'SIGKILL', (err) => {
            if (err) {
                try {
                    if (process.platform === 'win32') {
                        spawn('taskkill', ['/pid', String(pid), '/f', '/t'], { stdio: 'ignore', windowsHide: true })
                    } else {
                        try {
                            process.kill(-pid, 'SIGKILL')
                        } catch {
                            proc.kill('SIGKILL')
                        }
                    }
                } catch {
                    // Already exited
                }
            } else if (process.platform !== 'win32') {
                // Ensure any detached process group children are also terminated
                try {
                    process.kill(-pid, 'SIGKILL')
                } catch {
                    // Group already gone
                }
            }
            resolve()
        })
    })
    const exited = await waitForExit(proc, pid)
    return exited ? { stopped: true } : { stopped: false, error: `Process ${pid} did not exit after SIGKILL` }
}

export class TaskRunnerService extends EventEmitter {
    private readonly executions = new Map<string, TaskExecution>()
    private taskProviders = new Map<string, TaskProvider>()
    private readonly detectedTasks = new Map<string, TaskDefinition[]>()

    constructor() {
        super()
        this.registerDefaultTaskProviders()
    }

    private registerDefaultTaskProviders(): void {
        this.taskProviders = createDefaultTaskProviders()
    }

    registerTaskProvider(type: string, provider: TaskProvider): void {
        this.taskProviders.set(type, provider)
    }

    async detectTasks(workspacePath: string): Promise<TaskDefinition[]> {
        const allTasks: TaskDefinition[] = []

        for (const [type, provider] of Array.from(this.taskProviders)) {
            try {
                const tasks = await provider.provideTasks(workspacePath)
                allTasks.push(...tasks)
            } catch (error) {
                console.error(`[TaskRunner] Error detecting ${type} tasks:`, error)
            }
        }

        this.detectedTasks.set(workspacePath, allTasks)
        return allTasks
    }

    async executeTask(options: {
        id: string
        task: TaskDefinition
        terminalService?: any
        getMainWindow?: () => any
    }): Promise<{ success: boolean; executionId?: string; error?: string }> {
        try {
            const executionId = `exec_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`

            const resolvedTask = await this.resolveTask(options.task)

            const execution: TaskExecution = {
                id: executionId,
                task: resolvedTask,
                process: null as any,
                startTime: Date.now(),
                output: '',
                status: 'running'
            }

            let command = resolvedTask.command
            let args = resolvedTask.args || []
            const isShellTask = resolvedTask.type === 'shell'
            const currentPlatform = process.platform
            const taskCwd = resolvedTask.cwd || process.cwd()

            // Enhance PATH with bundled binaries and Kalynt-managed runtimes
            let enhancedPath = withManagedPath(resolvedTask.env?.PATH ?? process.env.PATH ?? '')
            if (app && typeof app.getAppPath === 'function') {
                const bundledBinPath = app.isPackaged
                    ? path.join(process.resourcesPath, 'bin')
                    : path.join(app.getAppPath(), 'bin')
                const pathSeparator = currentPlatform === 'win32' ? ';' : ':'
                if (fs.existsSync(bundledBinPath)) {
                    enhancedPath = `${bundledBinPath}${pathSeparator}${enhancedPath}`
                }
            }

            // Normalize default tool names per platform WITHOUT clobbering explicit commands
            // (e.g., preserve `pip`, `pytest`, etc. for python tasks).
            switch (resolvedTask.type) {
                case 'shell':
                case 'process':
                    break
                case 'npm':
                    if (!command || command === 'npm') {
                        command = currentPlatform === 'win32' ? 'npm.cmd' : 'npm'
                    }
                    break
                case 'maven':
                    if (!command || command === 'mvn') {
                        command = currentPlatform === 'win32' ? 'mvn.cmd' : 'mvn'
                    }
                    break
                case 'gradle':
                    if (!command || command === './gradlew' || command === 'gradlew') {
                        const wrapper = currentPlatform === 'win32' ? 'gradlew.bat' : 'gradlew'
                        if (fs.existsSync(path.join(taskCwd, wrapper))) {
                            command = currentPlatform === 'win32' ? 'gradlew.bat' : './gradlew'
                        } else {
                            command = currentPlatform === 'win32' ? 'gradle.bat' : 'gradle'
                        }
                    }
                    break
                case 'python':
                    if (!command) {
                        command = currentPlatform === 'win32' ? 'python.exe' : 'python3'
                    } else if (currentPlatform === 'win32' && command === 'python') {
                        command = 'python.exe'
                    }
                    break
                case 'dotnet':
                    if (!command || command === 'dotnet') {
                        command = currentPlatform === 'win32' ? 'dotnet.exe' : 'dotnet'
                    }
                    break
            }

            let windowsVerbatimArguments: boolean | undefined
            if (!isShellTask) {
                if (command && !path.isAbsolute(command) && !command.includes(path.sep) && !command.includes('/')) {
                    const bare = command.replace(/\.(exe|cmd|bat)$/i, '')
                    const resolvedBin = await findBinary(bare, taskCwd)
                    if (resolvedBin) command = resolvedBin
                }
                const wrapped = wrapWindowsCommand(command, args)
                command = wrapped.command
                args = wrapped.args
                windowsVerbatimArguments = wrapped.windowsVerbatimArguments
            }

            const childProcess: ChildProcessWithoutNullStreams = spawn(command, args, {
                cwd: taskCwd,
                env: setEnvPath({
                    ...process.env,
                    ...managedEnv(),
                    ...resolvedTask.env
                }, enhancedPath),
                shell: isShellTask,
                windowsHide: true,
                windowsVerbatimArguments,
                detached: currentPlatform !== 'win32',
                stdio: ['pipe', 'pipe', 'pipe']
            })

            execution.process = childProcess
            this.executions.set(executionId, execution)

            let output = ''

            const collectOutput = (data: Buffer, type: 'stdout' | 'stderr') => {
                const text = data.toString()
                output = appendCappedOutput(output, text)
                execution.output = appendCappedOutput(execution.output, text)

                // Single source of truth: handlers/terminal.ts forwards tasks:* to the renderer.
                this.emit('task_output', {
                    executionId,
                    type,
                    data: text
                })
            }

            childProcess.stdout?.on('data', (data: Buffer) => collectOutput(data, 'stdout'))
            childProcess.stderr?.on('data', (data: Buffer) => collectOutput(data, 'stderr'))

            childProcess.on('exit', (code: number | null) => {
                if (execution.status === 'cancelled') {
                    this.evictCompletedExecutions()
                    return
                }
                execution.endTime = Date.now()
                execution.exitCode = code ?? undefined
                execution.status = code === 0 ? 'succeeded' : 'failed'
                this.evictCompletedExecutions()

                this.emit('task_completed', {
                    executionId,
                    exitCode: code ?? -1,
                    status: execution.status,
                    output,
                    duration: execution.endTime - execution.startTime
                })
            })

            childProcess.on('error', (error: Error) => {
                if (execution.status === 'cancelled') {
                    this.evictCompletedExecutions()
                    return
                }
                execution.endTime = Date.now()
                execution.status = 'failed'
                this.evictCompletedExecutions()

                this.emit('task_error', {
                    executionId,
                    error: error.message
                })
            })

            return { success: true, executionId }
        } catch (error) {
            console.error('[TaskRunner] Error executing task:', error)
            return { success: false, error: error instanceof Error ? error.message : String(error) }
        }
    }

    async killTaskExecution(executionId: string): Promise<boolean> {
        const execution = this.executions.get(executionId)
        if (!execution) return false

        try {
            execution.status = 'cancelled'
            execution.endTime = Date.now()
            this.evictCompletedExecutions()
            const result = await killProcessTree(execution.process)

            this.emit('task_cancelled', { executionId })
            return result.stopped
        } catch (error) {
            console.error(`[TaskRunner] Error killing execution ${executionId}:`, error)
            return false
        }
    }

    async killAllTaskExecutions(): Promise<{ stopped: number; failed: number; errors: string[] }> {
        const active = Array.from(this.executions.values()).filter(ex => ex.status === 'running')
        let stopped = 0
        let failed = 0
        const errors: string[] = []

        await Promise.all(active.map(async (execution) => {
            try {
                execution.status = 'cancelled'
                execution.endTime = Date.now()
                const result = await killProcessTree(execution.process)
                this.emit('task_cancelled', { executionId: execution.id })
                if (result.stopped) {
                    stopped++
                } else {
                    failed++
                    errors.push(`Task ${execution.id}: ${result.error || 'failed to terminate process'}`)
                }
            } catch (error) {
                failed++
                const message = error instanceof Error ? error.message : String(error)
                errors.push(`Task ${execution.id}: ${message}`)
            }
        }))

        return { stopped, failed, errors }
    }

    async getTaskExecutions(): Promise<TaskExecution[]> {
        return Array.from(this.executions.values())
    }

    async getTaskExecution(executionId: string): Promise<TaskExecution | undefined> {
        return this.executions.get(executionId)
    }

    private evictCompletedExecutions(): void {
        const completed: TaskExecution[] = []
        for (const execution of this.executions.values()) {
            if (execution.status !== 'running') completed.push(execution)
        }
        if (completed.length <= MAX_COMPLETED_EXECUTIONS) return
        completed.sort((a, b) => (a.endTime ?? a.startTime) - (b.endTime ?? b.startTime))
        const toRemove = completed.length - MAX_COMPLETED_EXECUTIONS
        for (let i = 0; i < toRemove; i++) {
            this.executions.delete(completed[i].id)
        }
    }

    private async resolveTask(task: TaskDefinition): Promise<TaskDefinition> {
        const provider = this.taskProviders.get(task.type)
        if (provider) {
            return await provider.resolveTask(task)
        }
        return task
    }

    dispose(): void {
        for (const [executionId, execution] of Array.from(this.executions)) {
            if (execution.status === 'running') {
                execution.status = 'cancelled'
                void killProcessTree(execution.process).catch((error) => {
                    console.error(`[TaskRunner] Error disposing execution ${executionId}:`, error)
                })
            }
        }

        this.executions.clear()
        this.detectedTasks.clear()
        this.taskProviders.clear()
        this.removeAllListeners()
    }
}
