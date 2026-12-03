/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Path handling for agent tools. Models send paths relative to the workspace
 * (or absolute); the main process enforces that they stay inside it.
 */

const isWindows = () => typeof window !== 'undefined' && window.electronAPI?.platform === 'win32'

export function isAbsolute(p: string): boolean {
    return p.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('\\\\')
}

function normalize(p: string): string {
    if (p.startsWith('\\\\')) {
        // Preserve Windows UNC root: \\server\share\
        const segments = p.slice(2).split(/[\\/]+/).filter(Boolean)
        if (segments.length < 2) return p
        const root = `\\\\${segments[0]}\\${segments[1]}\\`
        const parts: string[] = []
        for (const part of segments.slice(2)) {
            if (!part || part === '.') continue
            if (part === '..') parts.pop()
            else parts.push(part)
        }
        return root + parts.join('\\')
    }
    const isDrive = /^[a-zA-Z]:[\\/]/.test(p)
    const sep = isDrive || isWindows() ? '\\' : '/'
    const parts: string[] = []
    const absolutePrefix = isDrive ? `${p[0]}:${sep}` : p.startsWith('/') ? '/' : ''
    for (const part of p.slice(isDrive ? 3 : absolutePrefix.length).split(/[\\/]+/)) {
        if (!part || part === '.') continue
        if (part === '..') parts.pop()
        else parts.push(part)
    }
    return absolutePrefix + parts.join(sep)
}

/** Absolute path for a model-supplied path. */
export function resolvePath(workspace: string | null, p: unknown): string {
    const raw = String(p ?? '').trim().replace(/^["'`]|["'`]$/g, '')
    if (!raw || raw === '.') {
        if (!workspace) throw new Error('Open a folder first.')
        return workspace
    }
    if (isAbsolute(raw)) return normalize(raw)
    if (!workspace) throw new Error('Open a folder first, or give an absolute path.')
    return normalize(`${workspace}/${raw}`)
}

/** Canonical comparison key (case-insensitive on Windows / drive / UNC paths). */
export function canonicalPath(p: string): string {
    const isUnc = p.startsWith('\\\\')
    const stripped = isUnc
        ? '//' + p.slice(2).replace(/\\/g, '/').replace(/\/+$/, '')
        : p.replace(/\\/g, '/').replace(/\/+$/, '')
    const win = isWindows() || /^[a-zA-Z]:/.test(stripped) || isUnc
    return win ? stripped.toLowerCase() : stripped
}

export function samePath(a: string, b: string): boolean {
    return canonicalPath(a) === canonicalPath(b)
}

export function isSameOrInside(parent: string, child: string): boolean {
    const p = canonicalPath(parent)
    const c = canonicalPath(child)
    return c === p || c.startsWith(`${p}/`)
}

export function hasKnownFile(knownFiles: Set<string>, filePath: string): boolean {
    if (knownFiles.has(filePath)) return true
    const target = canonicalPath(filePath)
    for (const entry of knownFiles) {
        if (canonicalPath(entry) === target) return true
    }
    return false
}

export function deleteKnownFile(knownFiles: Set<string>, filePath: string, recursive = false): boolean {
    let removed = false
    for (const entry of [...knownFiles]) {
        if (recursive ? isSameOrInside(filePath, entry) : samePath(filePath, entry)) {
            knownFiles.delete(entry)
            removed = true
        }
    }
    return removed
}

/** Workspace-relative path for display and for the model. */
export function relativePath(workspace: string | null, absolute: string): string {
    if (!workspace) return absolute
    const norm = (s: string) => s.replace(/\\/g, '/').replace(/\/+$/, '')
    const root = norm(workspace)
    const target = norm(absolute)
    const win = isWindows() || /^[a-zA-Z]:/.test(root) || workspace.startsWith('\\\\')
    const rootCmp = win ? root.toLowerCase() : root
    const targetCmp = win ? target.toLowerCase() : target
    if (targetCmp === rootCmp) return '.'
    return targetCmp.startsWith(`${rootCmp}/`) ? target.slice(root.length + 1) : absolute
}

export const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p
