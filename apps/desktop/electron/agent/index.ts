/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Main-process services for the AI agent: shell commands, file discovery,
 * web access, diagnostics checks (spawned directly via execFile without a
 * shell) and conversation storage.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { IpcMain } from 'electron'
import { buildEnhancedPath } from '../terminal/terminalEnv'
import { validatePath } from '../utils/pathValidator'
import { registerAgentExecHandlers } from './exec'
import { registerAgentFileHandlers } from './files'
import { registerAgentWebHandlers } from './web'
import { registerAgentSessionHandlers } from './sessions'

export { stopAllAgentProcesses } from './exec'

type DiagnosticKind = 'python' | 'node' | 'tsc' | 'cargo' | 'go' | 'rustc'

const PYTHON_COMPILE = "import sys; compile(open(sys.argv[1], encoding='utf-8').read(), sys.argv[1], 'exec', dont_inherit=True)"
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g
const MAX_DIAG_BUFFER = 4 * 1024 * 1024

function findWorkspaceTsc(startDir: string, workspaceRoot: string): string | null {
    const root = path.resolve(workspaceRoot)
    let dir = path.resolve(startDir)
    for (let depth = 0; depth < 40; depth++) {
        const candidate = path.join(dir, 'node_modules', 'typescript', 'bin', 'tsc')
        if (fs.existsSync(candidate)) {
            try {
                return validatePath(root, candidate)
            } catch {
                return null
            }
        }
        const parent = path.dirname(dir)
        if (dir === root || parent === dir || !dir.startsWith(root)) break
        dir = parent
    }
    return null
}

function diagnosticEnv(): NodeJS.ProcessEnv {
    return {
        ...process.env,
        PATH: buildEnhancedPath(),
        CI: process.env.CI ?? '1',
        TERM: 'dumb',
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        PYTHONUNBUFFERED: '1',
        ELECTRON_RUN_AS_NODE: undefined
    }
}

function runDirectChecker(
    command: string,
    args: string[],
    cwd: string,
    timeoutMs: number
): Promise<{ ok: boolean; output: string; exitCode: number | null; error?: string }> {
    return new Promise(resolve => {
        execFile(command, args, {
            cwd,
            env: diagnosticEnv(),
            shell: false,
            windowsHide: true,
            timeout: timeoutMs,
            maxBuffer: MAX_DIAG_BUFFER
        }, (error, stdout, stderr) => {
            const combined = `${stdout ?? ''}${stderr ? (stdout ? '\n' : '') + stderr : ''}`
                .replace(ANSI, '')
                .replace(/\r\n/g, '\n')
            if (!error) {
                resolve({ ok: true, output: combined, exitCode: 0 })
                return
            }
            const err = error as NodeJS.ErrnoException & { code?: string | number; killed?: boolean }
            if (err.code === 'ENOENT') {
                resolve({ ok: false, output: '', exitCode: 127, error: `${command} is not installed.` })
                return
            }
            if (err.killed) {
                resolve({ ok: false, output: combined, exitCode: null, error: 'Diagnostics check timed out.' })
                return
            }
            const exitCode = typeof err.code === 'number' ? err.code : 1
            resolve({ ok: true, output: combined, exitCode })
        })
    })
}

function registerAgentDiagnosticsHandler(ipcMain: IpcMain, getWorkspace: () => string | null): void {
    ipcMain.handle('agent:diagnostics-check', async (
        _event,
        options: { kind: DiagnosticKind; file?: string; cwd?: string }
    ) => {
        const workspace = getWorkspace()
        if (!workspace) {
            return { ok: false, output: '', exitCode: null, error: 'Open a folder first.' }
        }
        const kind = options?.kind
        let safeCwd: string
        let safeFile: string | undefined
        try {
            safeCwd = validatePath(workspace, options?.cwd || '.')
            if (options?.file) safeFile = validatePath(workspace, options.file)
        } catch (error) {
            return {
                ok: false,
                output: '',
                exitCode: null,
                error: error instanceof Error ? error.message : 'Path must stay inside the workspace.'
            }
        }

        switch (kind) {
            case 'python': {
                if (!safeFile) return { ok: false, output: '', exitCode: null, error: 'Missing file path.' }
                const python = process.platform === 'win32' ? 'python' : 'python3'
                return runDirectChecker(python, ['-c', PYTHON_COMPILE, safeFile], safeCwd, 10_000)
            }
            case 'node': {
                if (!safeFile) return { ok: false, output: '', exitCode: null, error: 'Missing file path.' }
                return runDirectChecker('node', ['--check', safeFile], safeCwd, 10_000)
            }
            case 'tsc': {
                const tscBin = findWorkspaceTsc(safeCwd, workspace)
                if (!tscBin) return { ok: false, output: '', exitCode: 127, error: 'Workspace TypeScript compiler not found.' }
                return runDirectChecker('node', [tscBin, '--noEmit', '--pretty', 'false', '-p', '.'], safeCwd, 180_000)
            }
            case 'go':
                return runDirectChecker('go', ['vet', '.'], safeCwd, 180_000)
            case 'cargo':
                return runDirectChecker('cargo', ['check', '--quiet', '--message-format', 'short'], safeCwd, 300_000)
            case 'rustc': {
                if (!safeFile) return { ok: false, output: '', exitCode: null, error: 'Missing file path.' }
                return runDirectChecker('rustc', ['--crate-type=lib', '--emit=metadata', '-o', os.devNull, safeFile], safeCwd, 30_000)
            }
            default:
                return { ok: false, output: '', exitCode: null, error: 'Unsupported diagnostics checker.' }
        }
    })
}

export function registerAgentHandlers(ipcMain: IpcMain, getWorkspace: () => string | null): void {
    registerAgentExecHandlers(ipcMain, getWorkspace)
    registerAgentFileHandlers(ipcMain, getWorkspace)
    registerAgentWebHandlers(ipcMain)
    registerAgentSessionHandlers(ipcMain)
    registerAgentDiagnosticsHandler(ipcMain, getWorkspace)
}
