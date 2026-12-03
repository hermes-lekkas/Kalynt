/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Checks a file with its language's own tools. Quick single-file checks
 * (Python, JavaScript, JSON) also run after every agent edit, so a syntax
 * error comes back with the edit result. Project-wide checks (TypeScript,
 * Go, Rust) run only through get_diagnostics (with user approval since they
 * invoke workspace toolchains). All subprocesses run via argv execFile in the
 * main process (never a shell).
 */

export interface CheckResult {
    ok: boolean
    /** What ran, e.g. "python3 compile" or "tsc". */
    checker: string
    /** Problems found, ready for the model. Empty when ok. */
    output: string
}

type DiagnosticKind = 'python' | 'node' | 'tsc' | 'cargo' | 'go' | 'rustc'

interface Checker {
    name: string
    kind: DiagnosticKind
    file?: string
    cwd: string
    /** Reduce raw output to the problems worth showing. */
    filter?: (output: string) => string
}

const isWindows = () => (typeof window !== 'undefined' ? (window.electronAPI?.platform ?? '') : '').startsWith('win')
const extension = (path: string) => {
    const base = path.split(/[\\/]/).pop() ?? path
    const dot = base.lastIndexOf('.')
    return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}
const parentDir = (p: string) => {
    const idx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
    return idx > 0 ? p.slice(0, idx) : p
}
const separator = (p: string) => (p.includes('\\') && !p.includes('/') ? '\\' : '/')
const MAX_OUTPUT = 6000

const PROJECT_EXTENSIONS = new Set(['ts', 'tsx', 'mts', 'cts', 'go', 'rs'])

/** True when checking this file invokes a workspace build tool (tsc, cargo check, go vet). */
export function isProjectDiagnostic(path: string): boolean {
    return PROJECT_EXTENSIONS.has(extension(path))
}

async function exists(path: string): Promise<boolean> {
    try { return !!(await window.electronAPI?.fs?.stat(path))?.success } catch { return false }
}

/** The nearest folder from the file up to the workspace root that contains `name`. */
async function findUp(file: string, workspace: string, name: string): Promise<string | null> {
    let dir = parentDir(file)
    for (let depth = 0; depth < 40; depth++) {
        if (await exists(`${dir}${separator(file)}${name}`)) return dir
        const parent = parentDir(dir)
        if (dir.length <= workspace.length || parent === dir) return null
        dir = parent
    }
    return null
}

/** Python's traceback starts inside the checker; the error is from the file's own frame on. */
function syntaxErrorOnly(output: string): string {
    const lines = output.trim().split('\n')
    const start = lines.findIndex(line => /^\s*File "/.test(line) && !line.includes('"<string>"'))
    return (start >= 0 ? lines.slice(start) : lines.slice(-6)).join('\n')
}

function quickChecker(path: string): Checker | null {
    const cwd = parentDir(path)
    switch (extension(path)) {
        case 'py': {
            const python = isWindows() ? 'python' : 'python3'
            return { name: `${python} compile`, kind: 'python', file: path, cwd, filter: syntaxErrorOnly }
        }
        case 'js': case 'mjs': case 'cjs':
            return { name: 'node --check', kind: 'node', file: path, cwd }
        default:
            return null
    }
}

/** Errors in this file first, then a count of the rest. */
function focusOn(file: string, pattern: RegExp) {
    const name = file.split(/[\\/]/).pop() ?? file
    return (output: string) => {
        const problems = output.split('\n').filter(line => pattern.test(line))
        if (!problems.length) return output
        const mine = problems.filter(line => line.includes(name))
        const others = problems.length - mine.length
        return [...mine.slice(0, 30), others ? `(${others} more in other files)` : ''].filter(Boolean).join('\n')
    }
}

async function projectChecker(path: string, workspace: string): Promise<Checker | null> {
    switch (extension(path)) {
        case 'ts': case 'tsx': case 'mts': case 'cts': {
            const dir = await findUp(path, workspace, 'tsconfig.json')
            const root = dir && await findUp(`${dir}${separator(dir)}x`, workspace, 'node_modules/typescript/bin/tsc')
            if (!dir || !root) return null
            return { name: 'tsc', kind: 'tsc', file: path, cwd: dir, filter: focusOn(path, /error TS\d+/) }
        }
        case 'go':
            return (await findUp(path, workspace, 'go.mod')) ? { name: 'go vet', kind: 'go', file: path, cwd: parentDir(path) } : null
        case 'rs': {
            const dir = await findUp(path, workspace, 'Cargo.toml')
            return dir ? { name: 'cargo check', kind: 'cargo', file: path, cwd: dir, filter: focusOn(path, /(?:error|warning)(?:\[\w+\])?:/) } : null
        }
        default:
            return quickChecker(path)
    }
}

function looksLikeJsonc(content: string): boolean {
    if (content.includes('/*')) return true
    for (const line of content.split('\n')) {
        const trimmed = line.trimStart()
        if (trimmed.startsWith('//')) return true
    }
    return false
}

/** JSON is checked in-process. Files with comments (tsconfig, VS Code settings) are JSONC and skipped. */
async function checkJson(path: string): Promise<CheckResult | null> {
    const file = await window.electronAPI?.fs?.readFile(path)
    if (!file?.success || typeof file.content !== 'string' || !file.content.trim()) return null
    try {
        JSON.parse(file.content)
        return { ok: true, checker: 'JSON', output: '' }
    } catch (error) {
        if (looksLikeJsonc(file.content)) return null
        return { ok: false, checker: 'JSON', output: error instanceof Error ? error.message : String(error) }
    }
}

async function run(checker: Checker, signal?: AbortSignal): Promise<CheckResult | null> {
    if (signal?.aborted) return null
    const runCheck = window.electronAPI?.agent?.runDiagnosticsCheck
    if (!runCheck) return null
    const result = await runCheck({ kind: checker.kind, file: checker.file, cwd: checker.cwd })
    if (signal?.aborted || !result?.ok) return null
    // The checker isn't installed: say nothing rather than report a fake problem.
    if (result.exitCode === 127 || result.exitCode === 9009 || /command not found|is not recognized|could not determine executable/i.test(result.output)) return null
    if (result.exitCode === 0) return { ok: true, checker: checker.name, output: '' }
    const output = (checker.filter ? checker.filter(result.output) : result.output).trim().slice(0, MAX_OUTPUT)
    return { ok: false, checker: checker.name, output: output || `${checker.name} exited with code ${result.exitCode}.` }
}

/** The fast check run after edits. Null when there's no quick checker for the file type. */
export async function quickCheck(path: string, signal?: AbortSignal): Promise<CheckResult | null> {
    try {
        if (signal?.aborted) return null
        if (extension(path) === 'json') return await checkJson(path)
        const checker = quickChecker(path)
        return checker ? await run(checker, signal) : null
    } catch {
        return null
    }
}

/** The full check behind get_diagnostics. Null when no checker applies. */
export async function checkFile(path: string, workspace: string, signal?: AbortSignal): Promise<CheckResult | null> {
    if (signal?.aborted) return null
    if (extension(path) === 'json') return checkJson(path)
    const checker = await projectChecker(path, workspace)
    return checker ? run(checker, signal) : null
}
