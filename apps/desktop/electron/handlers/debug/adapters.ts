/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Starting the right debug adapter for a launch configuration.
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { spawn } from 'child_process'
import type { DebugConfiguration } from '../../../src/types/debug'
import { binaryManager } from '../../services/binary-manager'
import { getRuntimesDir } from '../../services/runtimes/manifest'
import { validatePath } from '../../utils/pathValidator'
import { findBinary, resolvePythonExecutable, safeEnv, wrapWindowsCommand } from '../code-exec/binaries'
import { DapConnection, connectWithRetry, freePort } from './transport'

export const JS_DEBUG_DAP_RELEASE_VERSION = 'v1.140.1'
export const JS_DEBUG_DAP_ARCHIVE_NAME = `js-debug-dap-${JS_DEBUG_DAP_RELEASE_VERSION}.tar.gz`
export const JS_DEBUG_DAP_RELEASE_URL = `https://github.com/microsoft/vscode-js-debug/releases/tag/${JS_DEBUG_DAP_RELEASE_VERSION}`
export const JS_DEBUG_DAP_DOWNLOAD_URL = `https://github.com/microsoft/vscode-js-debug/releases/download/${JS_DEBUG_DAP_RELEASE_VERSION}/${JS_DEBUG_DAP_ARCHIVE_NAME}`

export class AdapterMissingError extends Error {
    constructor(readonly type: string, readonly requiredBinary: string, readonly installInstructions: string) {
        super(`${requiredBinary} is needed to debug this. ${installInstructions.split('\n')[0]}`)
    }
}

// Variables a debug configuration may not set: they inject code into every process.
const BLOCKED_ENV = ['LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH', 'DYLD_FRAMEWORK_PATH', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE']

export function debugEnv(userEnv?: Record<string, unknown>): NodeJS.ProcessEnv {
    const env = safeEnv({ PYDEVD_DISABLE_FILE_VALIDATION: '1', PYTHONUNBUFFERED: '1' })
    for (const key of ['DEBUG', 'NODE_DEBUG', 'RUST_BACKTRACE', 'RUST_LOG', 'GOCACHE', 'GOFLAGS']) {
        if (process.env[key] !== undefined) env[key] = process.env[key]
    }
    for (const [key, value] of Object.entries(userEnv ?? {})) {
        if (typeof value !== 'string') continue
        if (BLOCKED_ENV.some(blocked => key.toUpperCase().includes(blocked))) {
            console.warn(`[Debug] Ignored env var from the launch configuration: ${key}`)
            continue
        }
        env[key] = value
    }
    return env
}

const exists = (p: string | null | undefined): p is string => !!p && fs.existsSync(p)

/** First match of "<dir>/<prefix>*<rest>" style VS Code extension folders. */
function findInExtensions(prefix: string, rest: string[]): string | null {
    const dir = path.join(process.env.HOME || process.env.USERPROFILE || '', '.vscode', 'extensions')
    try {
        const match = fs.readdirSync(dir).filter(d => d.startsWith(prefix)).sort().pop()
        const candidate = match ? path.join(dir, match, ...rest) : null
        return exists(candidate) ? candidate : null
    } catch {
        return null
    }
}

const MAX_EARLY_OUTPUT = 16 * 1024

const run = (file: string, args: string[]) => new Promise<{ ok: boolean; out: string }>(resolve => {
    const wrapped = wrapWindowsCommand(file, args)
    let out = ''
    let settled = false
    const finish = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ ok, out })
    }
    let child: ReturnType<typeof spawn>
    try {
        child = spawn(wrapped.command, wrapped.args, {
            shell: false,
            windowsHide: true,
            windowsVerbatimArguments: wrapped.windowsVerbatimArguments,
            stdio: ['ignore', 'pipe', 'pipe']
        })
    } catch {
        resolve({ ok: false, out: '' })
        return
    }
    const append = (d: Buffer) => {
        if (out.length < MAX_EARLY_OUTPUT) {
            out += d.toString().slice(0, MAX_EARLY_OUTPUT - out.length)
        }
    }
    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    const timer = setTimeout(() => {
        try { child.kill() } catch { /* ignore */ }
        finish(false)
    }, 8000)
    child.on('error', () => finish(false))
    child.on('close', code => finish(code === 0))
})

async function socketAdapter(command: string, args: string[], port: number, cwd: string, env: NodeJS.ProcessEnv): Promise<DapConnection> {
    const wrapped = wrapWindowsCommand(command, args)
    const proc = spawn(wrapped.command, wrapped.args, { cwd, env, windowsHide: true, windowsVerbatimArguments: wrapped.windowsVerbatimArguments })
    let early = ''
    let spawnError: Error | null = null
    const appendEarly = (d: Buffer) => {
        if (early.length < MAX_EARLY_OUTPUT) {
            early += d.toString().slice(0, MAX_EARLY_OUTPUT - early.length)
        }
    }
    const onEarlyError = (err: Error) => { spawnError = err }
    proc.on('error', onEarlyError)
    proc.stderr?.on('data', appendEarly)
    proc.stdout?.on('data', appendEarly)
    let socket: Awaited<ReturnType<typeof connectWithRetry>>
    try {
        socket = await connectWithRetry(port, 16, 400, () => proc.exitCode === null && !spawnError)
    } catch (err) {
        try { proc.kill() } catch { /* already gone */ }
        const caughtSpawnError = spawnError as Error | null
        const message = caughtSpawnError
            ? `Failed to start debug adapter '${path.basename(command)}': ${caughtSpawnError.message}`
            : `${(err as Error).message}${early.trim() ? `\n${early.trim()}` : ''}`
        throw new Error(message)
    } finally {
        proc.off('error', onEarlyError)
        proc.stderr?.off('data', appendEarly)
        proc.stdout?.off('data', appendEarly)
    }
    const conn = new DapConnection()
    conn.serverHost = '127.0.0.1'
    conn.serverPort = port
    conn.attach(proc, socket)
    return conn
}

function stdioAdapter(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): DapConnection {
    const conn = new DapConnection()
    const wrapped = wrapWindowsCommand(command, args)
    const proc = spawn(wrapped.command, wrapped.args, { cwd, env, windowsHide: true, windowsVerbatimArguments: wrapped.windowsVerbatimArguments })
    conn.attach(proc)
    return conn
}

function resolveJsDebugEntryFromBase(basePath: string | null | undefined): string | null {
    if (!basePath) return null
    try {
        const stat = fs.statSync(basePath)
        if (stat.isFile()) return basePath
        if (stat.isDirectory()) {
            const nested = [
                path.join(basePath, 'js-debug', 'src', 'dapDebugServer.js'),
                path.join(basePath, 'src', 'dapDebugServer.js'),
                path.join(basePath, 'out', 'src', 'dapDebugServer.js'),
                path.join(basePath, 'dapDebugServer.js')
            ]
            return nested.find(exists) ?? null
        }
    } catch {
        return null
    }
    return null
}

/**
 * Discovers Microsoft's standalone js-debug-dap server (`js-debug/src/dapDebugServer.js`)
 * across env override, Kalynt managed/user adapter directories, VS Code extensions,
 * and legacy layouts.
 */
export function findJsDebugDapServer(options?: {
    envPath?: string | null
    homeDir?: string
    runtimesDir?: string
    bundledPath?: string | null
    extraRoots?: string[]
}): string | null {
    const envOverride = options?.envPath !== undefined ? options.envPath : process.env.KALYNT_JS_DEBUG_DAP
    const fromEnv = resolveJsDebugEntryFromBase(envOverride)
    if (fromEnv) return fromEnv

    const bundled = options?.bundledPath !== undefined ? options.bundledPath : binaryManager.getBinaryPath('js-debug-dap')
    const fromBundled = resolveJsDebugEntryFromBase(bundled)
    if (fromBundled) return fromBundled

    const home = options?.homeDir ?? (process.env.HOME || process.env.USERPROFILE || os.homedir())
    const runtimesDir = options?.runtimesDir ?? getRuntimesDir()

    const candidateBases: string[] = [
        ...(runtimesDir ? [
            path.join(runtimesDir, 'js-debug-dap'),
            path.join(runtimesDir, 'js-debug'),
            path.join(runtimesDir, 'debug-adapters')
        ] : []),
        path.join(home, '.kalynt', 'debug-adapters'),
        path.join(home, '.kalynt', 'debug-adapters', 'js-debug-dap'),
        path.join(home, '.local', 'share', 'kalynt', 'debug-adapters'),
        ...(process.platform === 'win32' && process.env.LOCALAPPDATA
            ? [path.join(process.env.LOCALAPPDATA, 'kalynt', 'debug-adapters')]
            : []),
        ...(options?.extraRoots ?? [])
    ]

    for (const base of candidateBases) {
        const hit = resolveJsDebugEntryFromBase(base)
        if (hit) return hit
    }

    // Check VS Code installed js-debug extension if present
    const fromVscode =
        findInExtensions('ms-vscode.js-debug-', ['src', 'dapDebugServer.js']) ||
        findInExtensions('ms-vscode.js-debug-', ['out', 'src', 'dapDebugServer.js'])
    if (fromVscode) return fromVscode

    // Legacy manual placements under global node_modules
    const legacyRelatives = [
        ['js-debug', 'src', 'dapDebugServer.js'],
        ['@vscode', 'js-debug-dap', 'out', 'src', 'dapDebugServer.js']
    ]
    const globalRoots = [
        process.platform === 'win32' ? path.join(process.env.APPDATA || '', 'npm', 'node_modules') : '/usr/local/lib/node_modules',
        path.join(home, '.npm-global', 'lib', 'node_modules')
    ]
    for (const root of globalRoots) {
        for (const rel of legacyRelatives) {
            const candidate = path.join(root, ...rel)
            if (exists(candidate)) return candidate
        }
    }

    return null
}

export function jsDebugInstallInstructions(): string {
    const adapterDir = path.join(process.env.HOME || process.env.USERPROFILE || '~', '.kalynt', 'debug-adapters')
    return [
        `Download Microsoft's standalone js-debug-dap ${JS_DEBUG_DAP_RELEASE_VERSION} archive (${JS_DEBUG_DAP_ARCHIVE_NAME}) from ${JS_DEBUG_DAP_RELEASE_URL}`,
        `Extract it into ${adapterDir} so ${path.join(adapterDir, 'js-debug', 'src', 'dapDebugServer.js')} exists (or set KALYNT_JS_DEBUG_DAP to that file).`
    ].join('\n')
}

async function launchNode(config: DebugConfiguration, cwd: string, env: NodeJS.ProcessEnv) {
    let server = findJsDebugDapServer()
    if (!server) {
        const npm = await findBinary('npm')
        const root = npm ? (await run(npm, ['root', '-g'])).out.trim() : ''
        if (root) {
            const legacy = [
                path.join(root, 'js-debug', 'src', 'dapDebugServer.js'),
                path.join(root, '@vscode', 'js-debug-dap', 'out', 'src', 'dapDebugServer.js')
            ].find(exists)
            if (legacy) server = legacy
        }
    }
    if (!server) {
        throw new AdapterMissingError(config.type, `js-debug-dap (${JS_DEBUG_DAP_RELEASE_VERSION})`, jsDebugInstallInstructions())
    }
    const port = await freePort()
    const node = (await findBinary('node')) || 'node'
    return socketAdapter(node, [server, String(port), '127.0.0.1'], port, cwd, env)
}

async function launchPython(config: DebugConfiguration, cwd: string, env: NodeJS.ProcessEnv) {
    // Share Python interpreter discovery with LSP and code execution (configured -> .venv/venv -> managed -> PATH).
    const configured = (config.python ?? config.pythonPath) as string | undefined
    const python = await resolvePythonExecutable(cwd, configured)
    if (!python) throw new AdapterMissingError(config.type, 'python', 'Install Python 3 from https://www.python.org/downloads/')
    const check = await run(python, ['-c', 'import debugpy'])
    if (!check.ok) {
        throw new AdapterMissingError(config.type, 'debugpy', `Install the Python debugger with: ${path.basename(python)} -m pip install debugpy`)
    }
    return stdioAdapter(python, ['-Xfrozen_modules=off', '-m', 'debugpy.adapter'], cwd, env)
}

async function launchGo(config: DebugConfiguration, cwd: string, env: NodeJS.ProcessEnv) {
    const dlv = binaryManager.getBinaryPath('dlv') || (await findBinary('dlv'))
        || [path.join(process.env.GOPATH || path.join(process.env.HOME || process.env.USERPROFILE || '', 'go'), 'bin', process.platform === 'win32' ? 'dlv.exe' : 'dlv')].find(exists)
    if (!dlv) throw new AdapterMissingError(config.type, 'dlv', 'Install Delve with: go install github.com/go-delve/delve/cmd/dlv@latest')
    const port = await freePort()
    return socketAdapter(dlv, ['dap', '--listen', `127.0.0.1:${port}`], port, cwd, env)
}

/** C, C++ and Rust: CodeLLDB, then lldb-dap, then GDB's built-in DAP (GDB 14+). */
async function launchNative(config: DebugConfiguration, cwd: string, env: NodeJS.ProcessEnv) {
    const exe = process.platform === 'win32' ? '.exe' : ''
    const codelldb = findInExtensions('vadimcn.vscode-lldb-', ['adapter', `codelldb${exe}`]) || (await findBinary('codelldb'))
    if (codelldb) {
        const port = await freePort()
        return socketAdapter(codelldb, ['--port', String(port)], port, cwd, env)
    }
    const lldbDap = (await findBinary('lldb-dap')) || (await findBinary('lldb-vscode'))
    if (lldbDap) return stdioAdapter(lldbDap, [], cwd, env)

    const gdb = await findBinary('gdb')
    if (gdb) {
        const version = Number(/GNU gdb[^\d]*(\d+)/.exec((await run(gdb, ['--version'])).out)?.[1] ?? 0)
        if (version >= 14) return stdioAdapter(gdb, ['--quiet', '--interpreter=dap'], cwd, env)
    }
    throw new AdapterMissingError(config.type, 'a native debugger',
        'Install GDB 14 or newer, lldb-dap (from LLVM) or CodeLLDB (https://github.com/vadimcn/codelldb/releases).')
}

export async function launchAdapter(config: DebugConfiguration, workspacePath: string): Promise<DapConnection> {
    let cwd = workspacePath
    if (typeof config.cwd === 'string' && config.cwd.trim()) {
        try {
            const candidate = validatePath(workspacePath, config.cwd)
            if (fs.existsSync(candidate)) cwd = candidate
        } catch {
            console.warn('[Debug] Ignored launch cwd outside workspace; using workspace root')
        }
    }
    const env = debugEnv(config.env as Record<string, unknown> | undefined)

    switch (config.type) {
        case 'node':
        case 'pwa-node':
        case 'node-terminal':
            return launchNode(config, cwd, env)
        case 'debugpy':
        case 'python':
            return launchPython(config, cwd, env)
        case 'delve':
        case 'go':
            return launchGo(config, cwd, env)
        case 'lldb':
        case 'rust-lldb':
        case 'codelldb':
        case 'cppdbg':
        case 'gdb':
            return launchNative(config, cwd, env)
        case 'coreclr': {
            const vsdbg = await findBinary('vsdbg')
            if (!vsdbg) throw new AdapterMissingError(config.type, 'vsdbg', 'Install the .NET debugger (vsdbg) from Microsoft.')
            return stdioAdapter(vsdbg, ['--interpreter=vscode'], cwd, env)
        }
        case 'java':
            throw new AdapterMissingError(config.type, 'a Java debug server',
                'Java debugging needs the Java language server with its debug plugin, which Kalynt does not bundle yet.')
        default:
            throw new AdapterMissingError(config.type, `${config.type} debug adapter`, `Install a Debug Adapter Protocol server for '${config.type}'.`)
    }
}
