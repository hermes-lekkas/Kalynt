/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */

export interface SearchOptions {
    regex: boolean
    caseSensitive: boolean
    wholeWord: boolean
}

export interface SearchMatch {
    filePath: string
    fileName: string
    line: number
    column: number
    matchText: string
    before: string
    after: string
}

const BINARY_EXTENSIONS = new Set([
    'png', 'jpg', 'jpeg', 'gif', 'ico', 'webp', 'bmp', 'woff', 'woff2', 'ttf', 'eot', 'otf',
    'mp3', 'mp4', 'wav', 'avi', 'mov', 'webm', 'zip', 'tar', 'gz', 'rar', '7z', 'pdf', 'doc', 'docx',
    'xls', 'xlsx', 'exe', 'dll', 'so', 'dylib', 'bin', 'pyc', 'wasm', 'o', 'a', 'class', 'jar', 'lock'
])

const MAX_PATTERN_LENGTH = 500
const MAX_BRACE_EXPANSIONS = 64

export const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function isBinaryFile(fileName: string): boolean {
    const ext = fileName.split('.').pop()?.toLowerCase() || ''
    return BINARY_EXTENSIONS.has(ext)
}

/** Rejects regexes with nested quantifiers or catastrophic backtracking shapes (mirrors main-process guard). */
export function isUnsafeRegex(pattern: string): boolean {
    if (pattern.length > MAX_PATTERN_LENGTH) return true
    const stack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = []
    let inClass = false
    let quantifiers = 0
    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i]
        if (ch === '\\') {
            const next = pattern[i + 1]
            if (next && next >= '1' && next <= '9') {
                if (stack.length > 0 || /[+*?{]/.test(pattern[i + 2] ?? '')) return true
            }
            i++
            continue
        }
        if (inClass) {
            if (ch === ']') inClass = false
            continue
        }
        if (ch === '[') { inClass = true; continue }
        if (ch === '(') {
            stack.push({ hasQuantifier: false, hasAlternation: false })
            continue
        }
        if (ch === '|') {
            if (stack.length) stack[stack.length - 1].hasAlternation = true
            continue
        }
        if (ch === ')') {
            const frame = stack.pop()
            if (!frame) continue
            const after = pattern[i + 1]
            const groupQuantified = after === '+' || after === '*' || after === '{'
            if (groupQuantified && (frame.hasQuantifier || frame.hasAlternation)) return true
            if (stack.length && (frame.hasQuantifier || groupQuantified)) {
                stack[stack.length - 1].hasQuantifier = true
            }
            continue
        }
        if (ch === '+' || ch === '*' || ch === '{') {
            quantifiers++
            if (quantifiers > 24) return true
            if (stack.length) stack[stack.length - 1].hasQuantifier = true
        }
    }
    return false
}

/** Builds the search pattern, or returns an error message for an invalid or unsafe regex. */
export function buildPattern(query: string, options: SearchOptions): RegExp | string {
    if (options.regex && isUnsafeRegex(query)) {
        return 'Regular expression is too complex or may backtrack excessively.'
    }
    let source = options.regex ? query : escapeRegex(query)
    if (options.wholeWord) source = `\\b(?:${source})\\b`
    try {
        return new RegExp(source, options.caseSensitive ? 'g' : 'gi')
    } catch (error) {
        return error instanceof Error ? error.message : 'Invalid regular expression'
    }
}

/** Keeps the replacement's casing in line with what it replaces (FOO → BAR, Foo → Bar). */
export function preserveCase(original: string, replacement: string): string {
    if (!original) return replacement
    if (original === original.toUpperCase() && original !== original.toLowerCase()) return replacement.toUpperCase()
    if (original === original.toLowerCase()) return replacement.toLowerCase()
    if (original[0] === original[0].toUpperCase()) return replacement.charAt(0).toUpperCase() + replacement.slice(1)
    return replacement
}

/** Computes the inline replacement preview for a single matched substring. */
export function formatReplacementPreview(
    matchText: string,
    replacement: string,
    keepCase: boolean,
    isRegex: boolean,
    pattern?: RegExp | null
): string {
    if (!replacement) return ''
    if (!isRegex) return keepCase ? preserveCase(matchText, replacement) : replacement
    if (!pattern) return replacement
    try {
        const single = new RegExp(pattern.source, pattern.flags.replace('g', ''))
        return matchText.replace(single, replacement)
    } catch {
        return replacement
    }
}

/** Extracts all matches of `pattern` in `content`, capped at `maxRemaining`. */
export function extractMatchesInText(
    filePath: string,
    fileName: string,
    content: string,
    pattern: RegExp,
    maxRemaining: number
): { matches: SearchMatch[]; truncated: boolean } {
    const matches: SearchMatch[] = []
    if (maxRemaining <= 0) return { matches, truncated: true }
    const lines = content.split('\n')
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].endsWith('\r') ? lines[i].slice(0, -1) : lines[i]
        pattern.lastIndex = 0
        let m: RegExpExecArray | null
        while ((m = pattern.exec(line)) !== null) {
            if (m[0].length === 0) { pattern.lastIndex++; continue }
            if (matches.length >= maxRemaining) return { matches, truncated: true }
            matches.push({
                filePath,
                fileName,
                line: i + 1,
                column: m.index + 1,
                matchText: m[0],
                // Short leading context keeps the match itself in view in a narrow side bar.
                before: (m.index > 18 ? '…' : '') + line.slice(Math.max(0, m.index - 18), m.index).trimStart(),
                after: line.slice(m.index + m[0].length, m.index + m[0].length + 80)
            })
        }
    }
    return { matches, truncated: false }
}

export function splitList(value: string): string[] {
    const parts: string[] = []
    let depth = 0, start = 0
    for (let i = 0; i < value.length; i++) {
        if (value[i] === '{') depth++
        else if (value[i] === '}') depth = Math.max(0, depth - 1)
        else if (value[i] === ',' && depth === 0) { parts.push(value.slice(start, i).trim()); start = i + 1 }
    }
    parts.push(value.slice(start).trim())
    return parts.filter(Boolean)
}

function expandBraces(pattern: string): string[] {
    let current = [pattern]
    while (current.length < MAX_BRACE_EXPANSIONS) {
        let expandedAny = false
        const next: string[] = []
        for (const item of current) {
            const match = /\{([^{}]+)\}/.exec(item)
            if (!match) {
                next.push(item)
                continue
            }
            expandedAny = true
            const prefix = item.slice(0, match.index)
            const suffix = item.slice(match.index + match[0].length)
            for (const part of match[1].split(',')) {
                next.push(prefix + part + suffix)
                if (next.length >= MAX_BRACE_EXPANSIONS) break
            }
            if (next.length >= MAX_BRACE_EXPANSIONS) break
        }
        current = next
        if (!expandedAny) break
    }
    return current.slice(0, MAX_BRACE_EXPANSIONS)
}

function globRegex(pattern: string): RegExp {
    let source = ''
    for (let i = 0; i < pattern.length; i++) {
        if (pattern[i] === '*' && pattern[i + 1] === '*') {
            i++
            if (pattern[i + 1] === '/') { source += '(?:.*/)?'; i++ }
            else source += '.*'
        } else if (pattern[i] === '*') source += '[^/]*'
        else if (pattern[i] === '?') source += '[^/]'
        else source += escapeRegex(pattern[i])
    }
    return new RegExp(`^${source}$`, 'i')
}

/** Normalizes extension shorthands (`ts`, `.ts` -> `**\/*.ts`) for main-process search backends. */
export function normalizeBackendGlob(raw: string): string {
    const pattern = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')
    if (!pattern) return pattern
    if (/[*?{]/.test(pattern) || pattern.includes('/')) return pattern
    if (pattern.startsWith('.')) return `**/*${pattern}`
    if (pattern.includes('.')) return `**/${pattern}`
    return `**/*.${pattern}`
}

/** Accepts extension shorthand, names and workspace-relative glob patterns. */
export function matchesInclude(fileName: string, include: string[]): boolean {
    if (include.length === 0) return true
    const relative = fileName.replace(/\\/g, '/').replace(/^\.\//, '')
    const name = relative.split('/').pop()!.toLowerCase()
    return include.some(raw => expandBraces(raw).some(value => {
        const pattern = value.replace(/^\.\//, '').toLowerCase()
        if (/[*?{]/.test(pattern) || pattern.includes('/')) return globRegex(pattern).test(pattern.includes('/') ? relative : name)
        if (pattern.startsWith('.')) return name.endsWith(pattern)
        return name === pattern || name.endsWith(`.${pattern}`)
    }))
}

/**
 * Matches exclude entries by exact path segment, exact filename, or explicit glob.
 * Unlike `matchesInclude`, bare tokens like `build`, `dist`, or `target` NEVER match
 * file extensions (so `meson.build`, `.env.dist`, and `foo.target` stay searchable).
 */
export function matchesExclude(fileName: string, exclude: string[]): boolean {
    if (exclude.length === 0) return false
    const relative = fileName.replace(/\\/g, '/').replace(/^\.\//, '')
    const segments = relative.split('/').map(s => s.toLowerCase())
    const name = segments[segments.length - 1] ?? ''
    return exclude.some(raw => expandBraces(raw).some(value => {
        const pattern = value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase()
        if (!pattern) return false
        if (/[*?{]/.test(pattern) || pattern.includes('/')) {
            return globRegex(pattern).test(pattern.includes('/') ? relative : name)
        }
        return name === pattern || segments.includes(pattern)
    }))
}
