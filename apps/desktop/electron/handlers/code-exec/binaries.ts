/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Finding tool binaries, building a safe environment for user programs, and
 * stopping process trees.
 */
import path from 'node:path'
import fs from 'node:fs'
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import treeKill from 'tree-kill'
import { managedBinDirs, managedEnv, withManagedPath } from '../../services/runtimes/manifest'
import { binaryManager } from '../../services/binary-manager'
import { cmdCommandLine } from './cmd-escape'

async function getBundledBinary(name: string): Promise<string | null> {
    try {
        return binaryManager?.getBinaryPath(name) ?? null
    } catch {
        return null
    }
}

const isWindows = process.platform === 'win32'

// Variables passed to programs started from the editor. Anything else (API
// keys, tokens) stays out of user code.
const SAFE_ENV_VARS = [
    'PATH', 'PATHEXT', 'COMSPEC', 'SHELL',
    'HOME', 'USERPROFILE', 'USERNAME', 'USER', 'LOGNAME',
    'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'TMPDIR',
    'LANG', 'LC_ALL', 'LC_CTYPE', 'LANGUAGE', 'TZ',
    'NODE_ENV', 'NODE_OPTIONS', 'NODE_PATH', 'NVM_DIR', 'NVM_BIN',
    'RUSTUP_HOME', 'CARGO_HOME', 'GOPATH', 'GOROOT', 'GOMODCACHE',
    'JAVA_HOME', 'PYTHONPATH', 'PYTHONHOME', 'VIRTUAL_ENV', 'CONDA_PREFIX', 'CONDA_DEFAULT_ENV', 'PYENV_ROOT',
    'GEM_HOME', 'GEM_PATH', 'BUNDLE_PATH',
    'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData',
    'APPDATA', 'LOCALAPPDATA', 'CommonProgramFiles',
    'SystemRoot', 'SystemDrive', 'windir',
    'TERM', 'COLORTERM', 'TERM_PROGRAM', 'FORCE_COLOR',
    'EDITOR', 'VISUAL', 'GIT_EDITOR',
    // GUI programs (tkinter, pygame, Electron apps) need the display session.
    'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE',
    'XDG_DATA_DIRS', 'XDG_CONFIG_HOME', 'DBUS_SESSION_BUS_ADDRESS',
    // Networking behind a proxy or a custom CA.
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS'
]

const WINDOWS_TOOL_DIRS = (): string[] => {
    const userProfile = process.env.USERPROFILE || String.raw`C:\Users\Default`
    const programFiles = process.env.ProgramFiles || String.raw`C:\Program Files`
    const appData = process.env.APPDATA || path.join(userProfile, 'AppData', 'Roaming')
    const localPrograms = path.join(userProfile, 'AppData', 'Local', 'Programs', 'Python')
    return [
        ...['Python313', 'Python312', 'Python311'].flatMap(v => [path.join(localPrograms, v), path.join(localPrograms, v, 'Scripts')]),
        path.join(userProfile, '.cargo', 'bin'),
        path.join(programFiles, 'nodejs'),
        path.join(appData, 'npm'),
        path.join(programFiles, 'Java', 'jdk-21', 'bin'),
        path.join(programFiles, 'Eclipse Adoptium', 'jdk-21', 'bin'),
        path.join(userProfile, 'go', 'bin'),
        path.join(programFiles, 'Go', 'bin'),
        path.join(programFiles, 'Git', 'cmd'),
        path.join(programFiles, 'Git', 'bin')
    ]
}

/**
 * Returns a copy of `env` with a single canonical `PATH` key, stripping any
 * case-variant duplicates (e.g. Windows `Path` + `PATH`) that corrupt CreateProcess.
 */
export function setEnvPath(env: NodeJS.ProcessEnv, nextPath: string): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = {}
    for (const [k, v] of Object.entries(env)) {
        if (k.toLowerCase() === 'path') continue
        out[k] = v
    }
    out.PATH = nextPath
    return out
}

export function readEnvPath(env: NodeJS.ProcessEnv = process.env): string {
    for (const [k, v] of Object.entries(env)) {
        if (k.toLowerCase() === 'path' && typeof v === 'string' && v) return v
    }
    return ''
}

export function enhancedPath(): string {
    const sep = path.delimiter
    const base = readEnvPath(process.env)
    const extraDirs = isWindows ? WINDOWS_TOOL_DIRS() : COMMON_UNIX_DIRS()
    const parts = base ? base.split(sep).filter(Boolean) : []
    const seen = new Set(parts.map(p => (isWindows ? p.toLowerCase() : p)))

    // On macOS GUI (.app) launches, PATH is minimal (/usr/bin:/bin:/usr/sbin:/sbin),
    // so prepend Homebrew/user tool dirs ahead of /usr/bin. On Windows, append
    // fallback tool dirs after existing PATH so user/managed tools take priority.
    const toAdd: string[] = []
    for (const dir of extraDirs) {
        if (!dir) continue
        const key = isWindows ? dir.toLowerCase() : dir
        if (!seen.has(key) && fs.existsSync(dir)) {
            seen.add(key)
            toAdd.push(dir)
        }
    }

    const combined = process.platform === 'darwin'
        ? [...toAdd, ...parts].join(sep)
        : [...parts, ...toAdd].join(sep)

    // Always place Kalynt-managed runtimes first so they are never shadowed.
    return withManagedPath(combined)
}

export function safeEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {}
    for (const key of SAFE_ENV_VARS) {
        if (key.toLowerCase() === 'path') continue
        if (process.env[key] !== undefined) env[key] = process.env[key]
    }
    const merged = { ...env, ...managedEnv(), ...extra }
    const customPath = readEnvPath(extra)
    return setEnvPath(merged, customPath || enhancedPath())
}

const cache = new Map<string, string | null>()

export function clearBinaryCache(): void {
    cache.clear()
}

// The Microsoft Store "python" stubs open the Store instead of running code,
// Windows System32\bash.exe launches WSL rather than Git Bash, and macOS
// /usr/bin/* shims pop up Apple Xcode CLT / JDK install dialogs on fresh Macs.
const isStoreStub = (p: string) => isWindows && /\\WindowsApps\\/i.test(p)
const isWslBashStub = (name: string, p: string) =>
    isWindows && name.toLowerCase() === 'bash' && /\\Windows\\System32\\bash\.exe$/i.test(p)

const APPLE_CLT_STUB_NAMES = new Set(['git', 'python3', 'gcc', 'g++', 'clang', 'clang++', 'swift', 'make', 'cc', 'c++'])
const APPLE_JAVA_STUB_NAMES = new Set(['java', 'javac'])

function hasMacXcodeClt(): boolean {
    return (
        fs.existsSync('/Library/Developer/CommandLineTools/usr/bin/git') ||
        fs.existsSync('/Applications/Xcode.app/Contents/Developer/usr/bin/git')
    )
}

function hasMacSystemJdk(): boolean {
    if (process.env.JAVA_HOME && fs.existsSync(path.join(process.env.JAVA_HOME, 'bin', 'java'))) {
        return true
    }
    const home = process.env.HOME || ''
    for (const dir of ['/Library/Java/JavaVirtualMachines', path.join(home, 'Library', 'Java', 'JavaVirtualMachines')]) {
        try {
            if (fs.existsSync(dir) && fs.readdirSync(dir).some(entry => !entry.startsWith('.'))) {
                return true
            }
        } catch { /* ignore */ }
    }
    return false
}

/**
 * Returns true if `binPath` is a macOS `/usr/bin/*` stub shim that would
 * trigger a modal Apple "Install Command Line Developer Tools" or JDK popup.
 */
export function isAppleStubBinary(binPath: string): boolean {
    if (process.platform !== 'darwin') return false
    const normalized = path.resolve(binPath)
    if (path.dirname(normalized) !== '/usr/bin') return false
    const base = path.basename(normalized)
    if (APPLE_CLT_STUB_NAMES.has(base)) return !hasMacXcodeClt()
    if (APPLE_JAVA_STUB_NAMES.has(base)) return !hasMacSystemJdk()
    return false
}

const COMMON_UNIX_DIRS = () => {
    const home = process.env.HOME || ''
    return [
        '/opt/homebrew/bin',
        '/opt/homebrew/sbin',
        '/usr/local/bin',
        path.join(home, '.local', 'bin'),
        path.join(home, '.cargo', 'bin'),
        path.join(home, 'go', 'bin'),
        path.join(home, '.npm-global', 'bin'),
        path.join(home, '.pyenv', 'shims'),
        path.join(home, '.deno', 'bin'),
        path.join(home, '.bun', 'bin'),
        '/usr/bin'
    ]
}

/** Resolves a tool from the bundled bin folder, the project's node_modules/.bin, PATH, then common install folders. */
export async function findBinary(name: string, workspacePath?: string | null): Promise<string | null> {
    if (!/^[a-zA-Z0-9._+-]+$/.test(name)) return null
    const bundled = await getBundledBinary(name)
    if (bundled) return bundled

    const key = `${name}:${workspacePath ?? ''}`
    if (cache.has(key)) return cache.get(key)!

    // Only cache positive hits so installing a runtime works immediately without restarting.
    const remember = (value: string | null) => { if (value !== null) cache.set(key, value); return value }
    const executable = async (p: string): Promise<boolean> => {
        try {
            const stat = await fs.promises.stat(p)
            if (!stat.isFile()) return false
            if (!isWindows) {
                await fs.promises.access(p, fs.constants.X_OK)
            }
            return true
        } catch {
            return false
        }
    }

    if (workspacePath) {
        const local = path.join(workspacePath, 'node_modules', '.bin', name + (isWindows ? '.cmd' : ''))
        if (await executable(local)) return remember(local)
    }

    // Runtimes Kalynt installed.
    for (const dir of managedBinDirs()) {
        for (const candidate of isWindows ? [`${name}.exe`, `${name}.cmd`] : [name]) {
            if (await executable(path.join(dir, candidate))) return remember(path.join(dir, candidate))
        }
    }

    try {
        const all = execFileSync(isWindows ? 'where' : 'which', [name], {
            encoding: 'utf8',
            timeout: 2000,
            stdio: ['ignore', 'pipe', 'ignore'],
            windowsHide: true,
            env: setEnvPath(process.env, enhancedPath())
        })
            .split(/\r?\n/).map(l => l.trim()).filter(p => p && !isStoreStub(p) && !isWslBashStub(name, p) && !isAppleStubBinary(p))
        // On Windows `where npm` also lists the extensionless shell script, which can't be spawned.
        const found = isWindows ? all.find(p => /\.(exe|cmd|bat|com)$/i.test(p)) : all[0]
        if (found) return remember(found)
    } catch {
        // Not on PATH.
    }

    const candidates = isWindows
        ? [path.join(process.env.APPDATA || '', 'npm', `${name}.cmd`), ...WINDOWS_TOOL_DIRS().flatMap(dir => [path.join(dir, `${name}.exe`), path.join(dir, `${name}.cmd`)])]
        : COMMON_UNIX_DIRS().map(dir => path.join(dir, name))
    for (const candidate of candidates) {
        if (!isAppleStubBinary(candidate) && await executable(candidate)) return remember(candidate)
    }
    return remember(null)
}

/**
 * Resolves a usable Python executable consistently across code execution,
 * debugging, and language servers.
 * Order: explicit configured path -> workspace virtualenv (.venv/venv) ->
 * active VIRTUAL_ENV -> Kalynt-managed/PATH python3 -> python (or python -> py on Windows).
 */
export async function resolvePythonExecutable(
    workspacePath?: string | null,
    preferred?: string | null
): Promise<string | null> {
    const isExecutable = async (p: string): Promise<boolean> => {
        if (!p || isStoreStub(p)) return false
        try {
            const stat = await fs.promises.stat(p)
            if (!stat.isFile()) return false
            if (!isWindows) {
                await fs.promises.access(p, fs.constants.X_OK)
            }
            return true
        } catch {
            return false
        }
    }

    if (preferred && typeof preferred === 'string' && preferred.trim()) {
        const trimmed = preferred.trim()
        if (path.isAbsolute(trimmed) || trimmed.includes(path.sep) || trimmed.includes('/')) {
            const resolved = workspacePath && !path.isAbsolute(trimmed)
                ? path.resolve(workspacePath, trimmed)
                : trimmed
            if (await isExecutable(resolved)) return resolved
        } else {
            const found = await findBinary(trimmed, workspacePath)
            if (found) return found
        }
    }

    const venvCandidates = (rootDir: string): string[] => (
        isWindows
            ? [path.join(rootDir, 'Scripts', 'python.exe'), path.join(rootDir, 'python.exe')]
            : [path.join(rootDir, 'bin', 'python3'), path.join(rootDir, 'bin', 'python')]
    )

    if (workspacePath) {
        for (const venvDir of ['.venv', 'venv', '.virtualenv', 'env']) {
            for (const candidate of venvCandidates(path.join(workspacePath, venvDir))) {
                if (await isExecutable(candidate)) return candidate
            }
        }
    }

    if (process.env.VIRTUAL_ENV) {
        for (const candidate of venvCandidates(process.env.VIRTUAL_ENV)) {
            if (await isExecutable(candidate)) return candidate
        }
    }

    const order = isWindows ? ['python', 'python3', 'py'] : ['python3', 'python']
    for (const name of order) {
        const found = await findBinary(name, workspacePath)
        if (found) return found
    }

    return null
}

/**
 * Windows runs .cmd/.bat files through cmd.exe when spawning without a shell.
 * The arguments are escaped for cmd.exe, so pass windowsVerbatimArguments on to spawn.
 */
export function wrapWindowsCommand(command: string, args: string[]): { command: string; args: string[]; windowsVerbatimArguments?: boolean } {
    if (isWindows && /\.(cmd|bat)$/i.test(command)) {
        const line = cmdCommandLine(path.normalize(command), args)
        return { command: 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true }
    }
    return { command, args }
}

/** Kills a process and everything it started. */
export function killProcessTree(proc: ChildProcess): Promise<void> {
    if (!proc.pid || proc.exitCode !== null) return Promise.resolve()
    return new Promise(resolve => {
        treeKill(proc.pid!, 'SIGKILL', err => {
            if (err) {
                try {
                    if (isWindows) spawn('taskkill', ['/pid', String(proc.pid), '/f', '/t'], { windowsHide: true })
                    else proc.kill('SIGKILL')
                } catch {
                    // Already gone.
                }
            }
            resolve()
        })
    })
}
