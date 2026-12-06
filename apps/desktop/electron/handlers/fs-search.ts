/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Plain-text search across a folder: Rust native core when present, then
 * bundled ripgrep, otherwise a JavaScript walk. Matching defaults to
 * case-insensitive literal search.
 */
import path from 'node:path'
import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { binaryManager } from '../services/binary-manager'
import { rustCoreService } from '../services/rustCoreService'

export interface SearchMatch {
    file: string
    line: number
    content: string
}

export interface SearchOptions {
    caseSensitive?: boolean
    regex?: boolean
    wholeWord?: boolean
    exclude?: string[]
}

export interface SearchResult {
    success: boolean
    results?: SearchMatch[]
    truncated?: boolean
    filesSearched?: number
    skippedOversize?: number
    skippedBinary?: number
    error?: string
}

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'target', '__pycache__'])
const BINARY_EXTS = new Set([
    '.exe', '.dll', '.so', '.dylib', '.bin', '.png', '.jpg', '.jpeg', '.gif', '.webp',
    '.bmp', '.ico', '.pdf', '.zip', '.tar', '.gz', '.rar', '.7z', '.mp3', '.mp4',
    '.avi', '.mov', '.woff', '.woff2', '.ttf', '.otf', '.gguf', '.wasm', '.class', '.o'
])
const MAX_FILE_BYTES = 5 * 1024 * 1024
const MAX_LINE = 200
const MAX_RESULTS_UPPER = 10_000
const RG_TIMEOUT_MS = 30_000
const BINARY_SNIFF_BYTES = 8192

type GlobToken =
    | { kind: 'globstarSlash' }
    | { kind: 'globstar' }
    | { kind: 'star' }
    | { kind: 'qmark' }
    | { kind: 'char'; value: string }

function tokenizeGlob(glob: string): GlobToken[] {
    const normalized = glob.replace(/\\/g, '/').toLowerCase()
    const tokens: GlobToken[] = []
    for (let i = 0; i < normalized.length; i++) {
        const ch = normalized[i]
        if (ch === '*' && normalized[i + 1] === '*') {
            i++
            if (normalized[i + 1] === '/') {
                i++
                if (tokens[tokens.length - 1]?.kind !== 'globstarSlash') {
                    tokens.push({ kind: 'globstarSlash' })
                }
            } else if (tokens[tokens.length - 1]?.kind !== 'globstar') {
                tokens.push({ kind: 'globstar' })
            }
        } else if (ch === '*') {
            if (tokens[tokens.length - 1]?.kind !== 'star') {
                tokens.push({ kind: 'star' })
            }
        } else if (ch === '?') {
            tokens.push({ kind: 'qmark' })
        } else {
            tokens.push({ kind: 'char', value: ch })
        }
    }
    return tokens
}

/**
 * Linear/polynomial-time DP glob matching with zero regex backtracking (immune to ReDoS).
 */
function matchGlobTokens(tokens: GlobToken[], text: string): boolean {
    const n = text.length
    let dp = new Uint8Array(n + 1)
    let next = new Uint8Array(n + 1)
    dp[0] = 1

    for (const tok of tokens) {
        next.fill(0)
        switch (tok.kind) {
            case 'char':
                for (let j = 1; j <= n; j++) {
                    if (dp[j - 1] && text[j - 1] === tok.value) next[j] = 1
                }
                break
            case 'qmark':
                for (let j = 1; j <= n; j++) {
                    if (dp[j - 1] && text[j - 1] !== '/') next[j] = 1
                }
                break
            case 'star': {
                let active = false
                for (let j = 0; j <= n; j++) {
                    if (j > 0 && text[j - 1] === '/') active = false
                    if (dp[j]) active = true
                    if (active) next[j] = 1
                }
                break
            }
            case 'globstar': {
                let active = false
                for (let j = 0; j <= n; j++) {
                    if (dp[j]) active = true
                    if (active) next[j] = 1
                }
                break
            }
            case 'globstarSlash': {
                let seen = false
                for (let j = 0; j <= n; j++) {
                    if (dp[j]) seen = true
                    if (dp[j] || (seen && j > 0 && text[j - 1] === '/')) next[j] = 1
                }
                break
            }
        }
        const swap = dp
        dp = next
        next = swap
    }
    return dp[n] === 1
}

/** "*.ts" or "src/**\/*.py" to an anchored, case-insensitive linear-time matcher on the file name or relative path. */
function globMatcher(glob: string | undefined): (relative: string) => boolean {
    if (!glob) return () => true
    const tokens = tokenizeGlob(glob)
    return relative => {
        const normalized = relative.split(path.sep).join('/').toLowerCase()
        return matchGlobTokens(tokens, normalized) || matchGlobTokens(tokens, path.posix.basename(normalized))
    }
}

function escapeRegExp(literal: string): string {
    return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildLineMatcher(pattern: string, options?: SearchOptions): ((line: string) => boolean) | null {
    const caseSensitive = Boolean(options?.caseSensitive)
    const isRegex = Boolean(options?.regex)
    const wholeWord = Boolean(options?.wholeWord)

    if (isRegex || wholeWord) {
        try {
            const core = isRegex ? pattern : escapeRegExp(pattern)
            const wrapped = wholeWord ? `\\b(?:${core})\\b` : core
            const re = new RegExp(wrapped, caseSensitive ? '' : 'i')
            return line => re.test(line)
        } catch {
            return null
        }
    }

    const needle = caseSensitive ? pattern : pattern.toLowerCase()
    return caseSensitive
        ? line => line.includes(needle)
        : line => line.toLowerCase().includes(needle)
}

function isBinaryBuffer(buf: Buffer): boolean {
    const limit = Math.min(buf.length, BINARY_SNIFF_BYTES)
    for (let i = 0; i < limit; i++) {
        if (buf[i] === 0) return true
    }
    return false
}

async function searchWithJs(
    root: string,
    pattern: string,
    filePattern: string | undefined,
    maxResults: number,
    options?: SearchOptions
): Promise<SearchResult> {
    const lineMatches = buildLineMatcher(pattern, options)
    if (!lineMatches) {
        return { success: false, error: 'Invalid search regular expression' }
    }

    const results: SearchMatch[] = []
    const matches = globMatcher(filePattern)
    const excludeMatchers = (options?.exclude ?? []).filter(Boolean).map(g => globMatcher(g))
    let filesSearched = 0
    let skippedOversize = 0
    let skippedBinary = 0

    const walk = async (dir: string): Promise<void> => {
        if (results.length >= maxResults) return
        await new Promise(resolve => setImmediate(resolve))
        let entries: fs.Dirent[]
        try {
            entries = await fs.promises.readdir(dir, { withFileTypes: true })
        } catch {
            return
        }
        for (const entry of entries) {
            if (results.length >= maxResults) return
            const full = path.join(dir, entry.name)
            const relative = path.relative(root, full)
            if (excludeMatchers.some(ex => ex(relative))) continue
            if (entry.isDirectory()) {
                if (!entry.name.startsWith('.') && !SKIP_DIRS.has(entry.name)) await walk(full)
                continue
            }
            if (!entry.isFile()) continue
            if (BINARY_EXTS.has(path.extname(entry.name).toLowerCase())) {
                skippedBinary++
                continue
            }
            if (!matches(relative)) continue
            try {
                if ((await fs.promises.stat(full)).size > MAX_FILE_BYTES) {
                    skippedOversize++
                    continue
                }
                const raw = await fs.promises.readFile(full)
                if (isBinaryBuffer(raw)) {
                    skippedBinary++
                    continue
                }
                filesSearched++
                const lines = raw.toString('utf-8').split('\n')
                for (let i = 0; i < lines.length && results.length < maxResults; i++) {
                    if (lineMatches(lines[i])) {
                        results.push({ file: relative, line: i + 1, content: lines[i].trim().slice(0, MAX_LINE) })
                    }
                }
            } catch {
                // Unreadable file: skip it.
            }
        }
    }

    await walk(root)
    return {
        success: true,
        results,
        truncated: results.length >= maxResults,
        filesSearched,
        skippedOversize,
        skippedBinary
    }
}

function searchWithRipgrep(
    rgPath: string,
    root: string,
    pattern: string,
    filePattern: string | undefined,
    maxResults: number,
    options?: SearchOptions
): Promise<SearchResult | null> {
    return new Promise(resolve => {
        const args = ['--json', '--max-filesize', '5M']
        args.push(options?.caseSensitive ? '--case-sensitive' : '--ignore-case')
        if (!options?.regex) args.push('--fixed-strings')
        if (options?.wholeWord) args.push('--word-regexp')
        if (filePattern) args.push('--glob', filePattern)
        if (options?.exclude) {
            for (const ex of options.exclude) {
                if (ex) args.push('--glob', `!${ex}`)
            }
        }
        args.push('--', pattern, root)

        const rg = spawn(rgPath, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
        const decoder = new StringDecoder('utf8')
        const results: SearchMatch[] = []
        const matchedFiles = new Set<string>()
        let filesSearched = 0
        let buffer = ''
        let settled = false

        const timeout = setTimeout(() => {
            try { rg.kill() } catch { /* ignore */ }
            done({
                success: true,
                results,
                truncated: true,
                filesSearched: filesSearched || matchedFiles.size,
                skippedOversize: 0,
                skippedBinary: 0
            })
        }, RG_TIMEOUT_MS)
        timeout.unref?.()

        const done = (value: SearchResult | null) => {
            if (settled) return
            settled = true
            clearTimeout(timeout)
            resolve(value)
        }

        const processLine = (line: string) => {
            if (!line.trim() || results.length >= maxResults) return
            try {
                const entry = JSON.parse(line)
                if (entry.type === 'summary' && typeof entry.data?.stats?.searches === 'number') {
                    filesSearched = entry.data.stats.searches
                    return
                }
                if (entry.type !== 'match' || !entry.data.path?.text) return
                const relFile = path.relative(root, entry.data.path.text)
                matchedFiles.add(relFile)
                results.push({
                    file: relFile,
                    line: entry.data.line_number,
                    content: String(entry.data.lines?.text ?? '').trim().slice(0, MAX_LINE)
                })
            } catch {
                // Partial or non-JSON line.
            }
        }

        rg.stdout.on('data', (data: Buffer) => {
            buffer += decoder.write(data)
            const lines = buffer.split('\n')
            buffer = lines.pop() || ''
            for (const line of lines) {
                if (results.length >= maxResults) break
                processLine(line)
            }
            if (results.length >= maxResults) {
                try { rg.kill() } catch { /* ignore */ }
                done({
                    success: true,
                    results,
                    truncated: true,
                    filesSearched: filesSearched || matchedFiles.size,
                    skippedOversize: 0,
                    skippedBinary: 0
                })
            }
        })

        // Exit code 1 means "no matches"; 2 is a real error unless some files matched.
        rg.on('close', code => {
            buffer += decoder.end()
            if (buffer && results.length < maxResults) {
                for (const line of buffer.split('\n')) {
                    if (results.length >= maxResults) break
                    processLine(line)
                }
            }
            buffer = ''
            if (code === 2 && results.length === 0) done(null)
            else {
                done({
                    success: true,
                    results,
                    truncated: results.length >= maxResults,
                    filesSearched: filesSearched || matchedFiles.size,
                    skippedOversize: 0,
                    skippedBinary: 0
                })
            }
        })
        // Spawn failure: let the caller fall back to the JS search.
        rg.on('error', err => {
            console.warn('[FS] ripgrep failed, using the JS search:', err.message)
            done(null)
        })
    })
}

export async function searchFolder(
    root: string,
    pattern: string,
    filePattern: string | undefined,
    maxResults = 100,
    options?: SearchOptions
): Promise<SearchResult> {
    if (!pattern) {
        return { success: true, results: [], truncated: false, filesSearched: 0, skippedOversize: 0, skippedBinary: 0 }
    }
    const clampedMax = Math.min(MAX_RESULTS_UPPER, Math.max(1, Number.isFinite(maxResults) ? Math.floor(maxResults) : 100))

    if (!options?.regex && rustCoreService.isAvailable()) {
        try {
            const rustRes = await rustCoreService.search({
                root,
                pattern,
                filePattern,
                maxResults: clampedMax,
                caseSensitive: options?.caseSensitive,
                wholeWord: options?.wholeWord,
                exclude: options?.exclude
            })
            if (rustRes) {
                const rawMatches = Array.isArray(rustRes.matches) ? rustRes.matches : []
                return {
                    success: true,
                    results: rawMatches.map((hit) => ({
                        file: path.isAbsolute(hit.file) ? path.relative(root, hit.file) : hit.file,
                        line: hit.line,
                        content: String(hit.lineText ?? '').trim().slice(0, MAX_LINE)
                    })),
                    truncated: Boolean(rustRes.truncated),
                    filesSearched: typeof rustRes.filesSearched === 'number' ? rustRes.filesSearched : 0,
                    skippedOversize: typeof rustRes.skippedOversize === 'number' ? rustRes.skippedOversize : 0,
                    skippedBinary: typeof rustRes.skippedBinary === 'number' ? rustRes.skippedBinary : 0
                }
            }
        } catch (err) {
            console.warn('[FS] Rust core search failed, falling back:', err)
        }
    }

    const rgPath = binaryManager.getRipgrepPath()
    if (rgPath) {
        const result = await searchWithRipgrep(rgPath, root, pattern, filePattern, clampedMax, options)
        if (result) return result
    }
    return searchWithJs(root, pattern, filePattern, clampedMax, options)
}
