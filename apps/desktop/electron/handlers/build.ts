/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Runs build tasks and streams their output and problems to the Build panel.
 */
import { ipcMain, BrowserWindow } from 'electron'
import { spawn, type ChildProcess } from 'child_process'
import { StringDecoder } from 'node:string_decoder'
import type { Task, TaskExecution } from '../../src/types/tasks'
import { createProblemStreamMatcher, getAllTasks, resolveMatcher, substituteVariables } from './build-tasks'
import { enhancedPath, killProcessTree, readEnvPath, setEnvPath, wrapWindowsCommand } from './code-exec/binaries'
import { managedEnv, withManagedPath } from '../services/runtimes/manifest'
import { sendToWindow } from '../utils/window'
import { validatePath } from '../utils/pathValidator'

interface RunningTask {
    process: ChildProcess
    execution: TaskExecution
}

const runningTasks = new Map<string, RunningTask>()
let taskCounter = 0

/** Stops every running build task. */
export async function stopAllBuilds(): Promise<number> {
    const tasks = [...runningTasks.values()]
    runningTasks.clear()
    await Promise.all(tasks.map(t => killProcessTree(t.process)))
    return tasks.length
}

// Quotes an argument for the shell that runs 'shell' tasks, as VS Code does.
function shellQuote(arg: string): string {
    if (/^[\w@%+=:,./-]+$/.test(arg)) return arg
    return process.platform === 'win32' ? `"${arg.replace(/"/g, '""')}"` : `'${arg.replace(/'/g, `'\\''`)}'`
}

function executeTask(task: Task, workspacePath: string, getWindow: () => BrowserWindow | null): string {
    const taskId = `task-${++taskCounter}`
    const execution: TaskExecution = { taskId, taskLabel: task.label, startTime: Date.now(), problems: [] }
    const send = (channel: string, payload: unknown) => sendToWindow(getWindow(), channel, payload)
    const sub = (value: string) => substituteVariables(value, workspacePath)

    let command = sub(task.command)
    let args = (task.args ?? []).map(sub)
    // 'process' tasks run the program directly; 'shell' tasks go through the shell.
    let useShell = task.type !== 'process'
    let windowsVerbatimArguments: boolean | undefined
    if (task.type === 'npm') {
        ({ command, args, windowsVerbatimArguments } = wrapWindowsCommand(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', task.command, ...args]))
        useShell = false
    } else if (!useShell) {
        ({ command, args, windowsVerbatimArguments } = wrapWindowsCommand(command, args))
    }

    const cwd = task.options?.cwd ? validatePath(workspacePath, sub(task.options.cwd)) : workspacePath
    const basePath = readEnvPath(task.options?.env) || enhancedPath()
    const env: NodeJS.ProcessEnv = setEnvPath({
        ...process.env,
        ...managedEnv(),
        ...task.options?.env,
        FORCE_COLOR: '1'
    }, withManagedPath(basePath))

    send('build:output', { taskId, type: 'start', data: `\x1b[1m> ${task.label}\x1b[0m\n` })

    // A shell task is one command line: the command as written plus quoted arguments.
    const child = useShell
        ? spawn([command, ...args.map(shellQuote)].join(' '), { cwd, env, shell: true, windowsHide: true })
        : spawn(command, args, { cwd, env, shell: false, windowsHide: true, windowsVerbatimArguments })
    execution.processId = child.pid
    runningTasks.set(taskId, { process: child, execution })

    const matcher = resolveMatcher(task.problemMatcher)
    const decoders = {
        stdout: new StringDecoder('utf8'),
        stderr: new StringDecoder('utf8')
    }
    const pending = {
        stdout: '',
        stderr: ''
    }
    const streamMatchers = matcher
        ? {
            stdout: createProblemStreamMatcher(matcher, workspacePath),
            stderr: createProblemStreamMatcher(matcher, workspacePath)
        }
        : null

    const feedProblems = (type: 'stdout' | 'stderr', text: string, flush = false) => {
        if (!streamMatchers) return
        const streamMatcher = streamMatchers[type]
        const combined = pending[type] + text
        const lines = combined.split(/\r?\n/)
        pending[type] = flush ? '' : (lines.pop() ?? '')
        let added = false
        for (const line of lines) {
            if (!line && flush) continue
            const found = streamMatcher.pushLine(line)
            if (found.length) {
                execution.problems.push(...found)
                added = true
            }
        }
        if (added) {
            send('build:problems', { taskId, problems: execution.problems })
        }
    }

    const onData = (type: 'stdout' | 'stderr') => (data: Buffer) => {
        const text = decoders[type].write(data)
        if (!text) return
        send('build:output', { taskId, type, data: text })
        feedProblems(type, text, false)
    }
    child.stdout?.on('data', onData('stdout'))
    child.stderr?.on('data', onData('stderr'))

    let finished = false
    const finish = (code: number | null, error?: string) => {
        if (finished) return
        finished = true
        for (const type of ['stdout', 'stderr'] as const) {
            const tail = decoders[type].end()
            if (tail) send('build:output', { taskId, type, data: tail })
            if (tail || pending[type]) feedProblems(type, tail, true)
        }
        runningTasks.delete(taskId)
        execution.endTime = Date.now()
        execution.exitCode = code ?? undefined
        const seconds = ((execution.endTime - execution.startTime) / 1000).toFixed(1)
        const summary = error
            ? `\x1b[31m✗ ${error}\x1b[0m`
            : code === 0 ? `\x1b[32m✓ ${task.label} finished\x1b[0m` : `\x1b[31m✗ ${task.label} failed${code === null ? ' (stopped)' : ` with exit code ${code}`}\x1b[0m`
        send('build:output', { taskId, type: error ? 'error' : 'end', data: `\n${summary} in ${seconds}s\n` })
        send('build:end', { taskId, exitCode: code ?? 1, problems: execution.problems })
    }
    child.on('error', err => finish(1, (err as NodeJS.ErrnoException).code === 'ENOENT' ? `${command} isn't installed or isn't on PATH` : err.message))
    child.on('close', code => finish(code))

    return taskId
}

export function setupBuildHandlers(
    ipc: typeof ipcMain,
    getMainWindow: () => BrowserWindow | null,
    getWorkspacePath: () => string | null
) {
    const resolveWorkspace = (requested?: string): string => {
        const current = getWorkspacePath()
        if (!current) throw new Error('No workspace open')
        return requested ? validatePath(current, requested) : current
    }

    ipc.handle('build:getTasks', async (_, workspacePath?: string) => {
        try {
            const safeWorkspace = resolveWorkspace(workspacePath)
            return { success: true, tasks: getAllTasks(safeWorkspace) }
        } catch (error: any) {
            return { success: false, error: error.message }
        }
    })

    ipc.handle('build:executeTask', async (_, task: Task, workspacePath?: string) => {
        try {
            if (!task?.command) return { success: false, error: 'This task has no command to run' }
            const safeWorkspace = resolveWorkspace(workspacePath)
            return { success: true, taskId: executeTask(task, safeWorkspace, getMainWindow) }
        } catch (error: any) {
            return { success: false, error: error.message }
        }
    })

    ipc.handle('build:killTask', async (_, taskId: string) => {
        const running = runningTasks.get(taskId)
        if (!running) return { success: false, error: 'The task is not running' }
        await killProcessTree(running.process)
        return { success: true }
    })
}
