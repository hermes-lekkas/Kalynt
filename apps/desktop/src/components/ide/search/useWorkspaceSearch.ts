/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Find and replace across the workspace. Uses main-process ripgrep (`fs.search`)
 * or `agent.grep` when available, merged with dirty open editor buffers matched
 * via `samePath()`, with a clean renderer directory-walk fallback.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { OpenFilesApi } from '../hooks/useOpenFiles'
import { useNotificationStore } from '../../../stores/notificationStore'
import { confirmAction } from '../../ui'
import { baseName, samePath } from '../languages'
import {
    buildPattern, extractMatchesInText, isBinaryFile, matchesExclude, matchesInclude,
    normalizeBackendGlob, preserveCase, splitList,
    type SearchMatch, type SearchOptions
} from './searchUtils'

const MAX_RESULTS = 2000
const MAX_FILE_BYTES = 2_000_000
const READ_CONCURRENCY = 16
const HISTORY_KEY = 'kalynt-search-history'
const REGEX_REJECTION_RE = /regex|pattern|backtrack|unsafe|complex|invalid/i

function loadHistory(): string[] {
    try {
        const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]')
        return Array.isArray(raw) ? raw.map((h: string | { query: string }) => (typeof h === 'string' ? h : h.query)).slice(0, 20) : []
    } catch {
        return []
    }
}

function normSlash(p: string): string {
    return p.replace(/\\/g, '/')
}

function toRelative(filePath: string, root: string): string | null {
    const normRoot = normSlash(root).replace(/\/+$/, '')
    const normFile = normSlash(filePath)
    if (normFile.startsWith(normRoot + '/')) return normFile.slice(normRoot.length + 1)
    if (normFile.toLowerCase().startsWith(normRoot.toLowerCase() + '/')) return normFile.slice(normRoot.length + 1)
    return null
}

function joinUnder(root: string, relative: string): string {
    const cleanRoot = root.replace(/[\\/]+$/, '')
    const cleanRel = normSlash(relative).replace(/^\/+/, '')
    return `${cleanRoot}/${cleanRel}`
}

function isExcluded(relative: string, excludes: string[]): boolean {
    return matchesExclude(relative, excludes)
}

export interface SearchProgress {
    filesSearched: number
    matches: number
    files: number
    truncated: boolean
    skippedOversize: number
    skippedBinary: number
    done: boolean
}

export interface SearchRunOptions {
    recordHistory?: boolean
}

export function useWorkspaceSearch(folder: string | null, buffers?: Pick<OpenFilesApi, 'files' | 'updateContent'>) {
    const buffersRef = useRef(buffers)
    buffersRef.current = buffers
    const addNotification = useNotificationStore(s => s.addNotification)
    const [query, setQuery] = useState('')
    const [replacement, setReplacement] = useState('')
    const [options, setOptions] = useState<SearchOptions>({ regex: false, caseSensitive: false, wholeWord: false })
    const [keepCase, setKeepCase] = useState(true)
    const [include, setInclude] = useState('')
    const [exclude, setExclude] = useState('node_modules, .git, dist, build, .next, target')
    const [results, setResults] = useState<SearchMatch[]>([])
    const [progress, setProgress] = useState<SearchProgress | null>(null)
    const [searching, setSearching] = useState(false)
    const [replacing, setReplacing] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [history, setHistory] = useState<string[]>(loadHistory)
    const runId = useRef(0)
    const lastSearch = useRef<string | null>(null)
    const signature = JSON.stringify([folder, query, options, include, exclude])
    const folderRef = useRef(folder)
    folderRef.current = folder
    const resultsRef = useRef(results)
    resultsRef.current = results
    const searchingRef = useRef(searching)
    searchingRef.current = searching
    const replacingRef = useRef(replacing)
    replacingRef.current = replacing

    useEffect(() => {
        runId.current++
        setResults([])
        setProgress(null)
        setSearching(false)
        setReplacing(false)
        searchingRef.current = false
        replacingRef.current = false
        lastSearch.current = null
        return () => { runId.current++ }
    }, [folder])

    const remember = useCallback((q: string) => {
        if (!q.trim()) return
        setHistory(prev => {
            const next = [q, ...prev.filter(h => h !== q)].slice(0, 20)
            try { localStorage.setItem(HISTORY_KEY, JSON.stringify(next)) } catch { /* storage unavailable */ }
            return next
        })
    }, [])

    const stop = useCallback(() => {
        runId.current++
        setSearching(false)
        searchingRef.current = false
        setProgress(p => (p ? { ...p, done: true } : p))
    }, [])

    const search = useCallback(async (overrideQuery?: string, runOpts?: SearchRunOptions) => {
        const run = ++runId.current
        setSearching(false)
        const q = overrideQuery ?? query
        if (!q || !folder) {
            if (!q) {
                setError(null)
                setResults([])
                setProgress(null)
                lastSearch.current = null
            }
            return
        }
        const pattern = buildPattern(q, options)
        if (typeof pattern === 'string') {
            setError(pattern)
            return
        }
        setError(null)
        setSearching(true)
        searchingRef.current = true
        setResults([])
        lastSearch.current = JSON.stringify([folder, q, options, include, exclude])
        if (runOpts?.recordHistory !== false) remember(q)

        const includes = splitList(include)
        const excludes = splitList(exclude)
        const found: SearchMatch[] = []
        const matchedFiles = new Set<string>()
        let filesSearched = 0
        let truncated = false
        let skippedOversize = 0
        let skippedBinary = 0
        const api = window.electronAPI?.fs
        const agentApi = window.electronAPI?.agent

        const openFiles = buffersRef.current?.files ?? []
        const findOpenBuffer = (path: string) => openFiles.find(file => samePath(file.path, path))

        const searchContent = (path: string, name: string, content: string) => {
            if (content.length > MAX_FILE_BYTES) {
                skippedOversize++
                return
            }
            const remaining = MAX_RESULTS - found.length
            const res = extractMatchesInText(path, name, content, pattern, remaining)
            if (res.matches.length > 0) {
                matchedFiles.add(normSlash(path))
                for (const m of res.matches) found.push(m)
            }
            if (res.truncated) truncated = true
        }

        const searchDiskFile = async (path: string, name: string) => {
            const open = findOpenBuffer(path)
            if (open) {
                searchContent(open.path, open.name || name, open.content)
                return
            }
            const res = await api?.readFile(path)
            if (!res?.success || typeof res.content !== 'string') return
            searchContent(path, name, res.content)
        }

        // Fast main-process search (ripgrep via fs.search for literal, agent.grep for regex).
        const runFastBackend = async (): Promise<'used' | 'unavailable' | 'rejected'> => {
            let candidateRelPaths: string[] | null = null
            let backendTruncated = false

            if (!options.regex && typeof api?.search === 'function') {
                const filePattern = includes.length === 1 && !includes[0].includes('{')
                    ? normalizeBackendGlob(includes[0])
                    : undefined
                const res = await api.search({
                    searchPath: folder,
                    pattern: q,
                    filePattern,
                    caseSensitive: options.caseSensitive,
                    wholeWord: options.wholeWord,
                    exclude: excludes.length > 0 ? excludes : undefined,
                    maxResults: MAX_RESULTS * 2
                })
                if (run !== runId.current) return 'used'
                if (!res?.success || !Array.isArray(res.results)) {
                    if (typeof res?.error === 'string' && REGEX_REJECTION_RE.test(res.error)) {
                        setError(res.error)
                        return 'rejected'
                    }
                    return 'unavailable'
                }
                const seen = new Set<string>()
                candidateRelPaths = []
                for (const item of res.results as Array<{ file?: string }>) {
                    if (!item?.file) continue
                    const rel = normSlash(item.file)
                    if (!seen.has(rel)) {
                        seen.add(rel)
                        candidateRelPaths.push(rel)
                    }
                }
                backendTruncated = !!res.truncated
                if (typeof res.skippedOversize === 'number') skippedOversize += res.skippedOversize
                if (typeof res.skippedBinary === 'number') skippedBinary += res.skippedBinary
            } else if (options.regex && typeof agentApi?.grep === 'function') {
                const glob = includes.length === 1 ? normalizeBackendGlob(includes[0]) : undefined
                const res = await agentApi.grep({
                    pattern: pattern.source,
                    path: folder,
                    glob,
                    caseSensitive: options.caseSensitive,
                    maxResults: 500,
                    filesOnly: true
                })
                if (run !== runId.current) return 'used'
                if (!res?.ok || !Array.isArray(res.files)) {
                    if (typeof res?.error === 'string' && REGEX_REJECTION_RE.test(res.error)) {
                        setError(res.error)
                        return 'rejected'
                    }
                    return 'unavailable'
                }
                // If grep hit its 500-file ceiling, fall back to full walk so matches aren't missed.
                if (res.truncated) return 'unavailable'
                candidateRelPaths = res.files.map(normSlash)
            } else {
                return 'unavailable'
            }

            // 1. Always search in-memory open buffers inside this folder first (handles dirty edits & unsaved matches).
            const searchedOpen = new Set<string>()
            for (const file of openFiles) {
                if (run !== runId.current || truncated) break
                const rel = toRelative(file.path, folder)
                if (!rel) continue
                if (isExcluded(rel, excludes) || !matchesInclude(rel, includes)) continue
                if (isBinaryFile(file.name)) {
                    skippedBinary++
                    continue
                }
                searchedOpen.add(normSlash(file.path))
                searchContent(file.path, file.name, file.content)
                filesSearched++
            }

            // 2. Filter candidate disk files and read them in bounded concurrent batches for exact columns/context.
            const diskTargets: Array<{ path: string; name: string }> = []
            for (const rel of candidateRelPaths) {
                if (isExcluded(rel, excludes)) continue
                const name = baseName(rel)
                if (!matchesInclude(rel, includes)) continue
                if (isBinaryFile(name)) {
                    skippedBinary++
                    continue
                }
                const fullPath = joinUnder(folder, rel)
                if (searchedOpen.has(normSlash(fullPath)) || findOpenBuffer(fullPath)) continue
                diskTargets.push({ path: fullPath, name })
            }

            for (let i = 0; i < diskTargets.length; i += READ_CONCURRENCY) {
                if (run !== runId.current || truncated) break
                const batch = diskTargets.slice(i, i + READ_CONCURRENCY)
                const contents = await Promise.all(batch.map(t => api?.readFile(t.path)))
                if (run !== runId.current) return 'used'
                for (let j = 0; j < batch.length; j++) {
                    if (truncated) break
                    const res = contents[j]
                    filesSearched++
                    if (res?.success && typeof res.content === 'string') {
                        searchContent(batch[j].path, batch[j].name, res.content)
                    }
                }
                if (run === runId.current && diskTargets.length > READ_CONCURRENCY) {
                    setProgress({ filesSearched, matches: found.length, files: matchedFiles.size, truncated, skippedOversize, skippedBinary, done: false })
                    setResults([...found])
                }
            }

            if (backendTruncated) truncated = true
            return 'used'
        }

        // Clean fallback: recursive walk over fs.readDir when main-process backend is unavailable.
        const walk = async (dir: string): Promise<void> => {
            if (run !== runId.current || truncated) return
            const res = await api?.readDir(dir)
            if (!res?.success || !res.items) return
            for (const entry of res.items as Array<{ name: string; path: string; isDirectory: boolean }>) {
                if (run !== runId.current || truncated) return
                const path = entry.path || `${dir}/${entry.name}`
                const relative = toRelative(path, folder) ?? entry.name
                if (isExcluded(relative, excludes)) continue
                if (entry.isDirectory) {
                    await walk(path)
                    continue
                }
                if (!matchesInclude(relative, includes)) continue
                if (isBinaryFile(entry.name)) {
                    skippedBinary++
                    continue
                }
                await searchDiskFile(path, entry.name)
                filesSearched++
                if (filesSearched % 40 === 0 && run === runId.current) {
                    setProgress({ filesSearched, matches: found.length, files: matchedFiles.size, truncated, skippedOversize, skippedBinary, done: false })
                    setResults([...found])
                }
            }
        }

        try {
            const backendOutcome = await runFastBackend()
            if (backendOutcome === 'rejected') {
                if (run !== runId.current) return
                setResults([])
                setProgress(null)
                setSearching(false)
                searchingRef.current = false
                return
            }
            if (backendOutcome === 'unavailable' && run === runId.current) {
                await walk(folder)
            }
        } catch (e) {
            addNotification(`Search stopped: ${e instanceof Error ? e.message : String(e)}`, 'error')
        }
        if (run !== runId.current) return
        setResults(found)
        setProgress({ filesSearched, matches: found.length, files: matchedFiles.size, truncated, skippedOversize, skippedBinary, done: true })
        setSearching(false)
        searchingRef.current = false
    }, [query, folder, options, include, exclude, addNotification, remember])

    /**
     * Replaces ONLY the exact non-dismissed `matches` in `content`, sorted in reverse
     * (line DESC, column DESC) and verified line-by-line before each edit.
     */
    const replaceMatchesInContent = useCallback((
        content: string,
        matches: SearchMatch[]
    ): { content: string; replaced: number; skipped: number } | null => {
        const pattern = buildPattern(query, options)
        if (typeof pattern === 'string') return null
        const replaceWith = (m: string) => (keepCase && !options.regex ? preserveCase(m, replacement) : replacement)
        const lines = content.split('\n')

        const ordered = [...matches].sort((a, b) => (b.line - a.line) || (b.column - a.column))
        const seen = new Set<string>()
        let replaced = 0
        let skipped = 0

        for (const match of ordered) {
            const key = `${match.line}:${match.column}`
            if (seen.has(key)) continue
            seen.add(key)

            const rawLine = lines[match.line - 1]
            if (rawLine === undefined) {
                skipped++
                continue
            }
            const hasCr = rawLine.endsWith('\r')
            const line = hasCr ? rawLine.slice(0, -1) : rawLine
            const start = match.column - 1
            if (start < 0 || line.slice(start, start + match.matchText.length) !== match.matchText) {
                skipped++
                continue
            }

            let updated: string
            if (options.regex) {
                const exact = new RegExp(pattern.source, pattern.flags.replace('g', '') + 'y')
                exact.lastIndex = start
                const matched = exact.exec(line)
                if (!matched || matched[0] !== match.matchText) {
                    skipped++
                    continue
                }
                exact.lastIndex = start
                updated = line.replace(exact, replacement)
            } else {
                updated = line.slice(0, start) + replaceWith(match.matchText) + line.slice(start + match.matchText.length)
            }

            lines[match.line - 1] = hasCr ? `${updated}\r` : updated
            replaced++
        }

        return { content: lines.join('\n'), replaced, skipped }
    }, [query, options, replacement, keepCase])

    const isStale = lastSearch.current !== null && lastSearch.current !== signature

    const writeReplacedMatches = useCallback(async (
        path: string,
        matches: SearchMatch[]
    ): Promise<{ status: 'replaced' | 'stale' | 'unchanged' | 'conflict'; replaced: number; skipped: number }> => {
        const api = window.electronAPI?.fs
        if (folderRef.current !== folder || lastSearch.current !== signature) {
            return { status: 'stale', replaced: 0, skipped: matches.length }
        }
        if (matches.length === 0) {
            return { status: 'unchanged', replaced: 0, skipped: 0 }
        }
        const open = buffersRef.current?.files.find(file => samePath(file.path, path))
        const res = open ? { success: true, content: open.content } : await api?.readFile(path)
        if (folderRef.current !== folder) return { status: 'stale', replaced: 0, skipped: matches.length }
        if (!res?.success || typeof res.content !== 'string') throw new Error(res?.error ?? `Could not read ${path}`)
        const applied = replaceMatchesInContent(res.content, matches)
        if (!applied || applied.replaced === 0 || applied.content === res.content) {
            return { status: 'unchanged', replaced: 0, skipped: applied?.skipped ?? matches.length }
        }
        if (open) {
            buffersRef.current?.updateContent(open.path, applied.content)
            return { status: 'replaced', replaced: applied.replaced, skipped: applied.skipped }
        }
        const write = await api?.writeFile({ path, content: applied.content, expectedContent: res.content })
        if (write?.conflict) {
            return { status: 'conflict', replaced: 0, skipped: matches.length }
        }
        if (!write?.success) throw new Error(write?.error ?? `Could not save ${path}`)
        return { status: 'replaced', replaced: applied.replaced, skipped: applied.skipped }
    }, [replaceMatchesInContent, folder, signature])

    const replaceOne = useCallback(async (match: SearchMatch) => {
        if (searchingRef.current || replacingRef.current) return
        setReplacing(true)
        replacingRef.current = true
        try {
            const outcome = await writeReplacedMatches(match.filePath, [match])
            if (outcome.status === 'replaced') {
                await search(undefined, { recordHistory: false })
            } else if (outcome.status === 'stale') {
                addNotification('Search criteria changed since the last search. Run search again before replacing.', 'warning')
            } else if (outcome.status === 'conflict') {
                addNotification('The file changed on disk since it was read. Search again before retrying.', 'warning')
            } else {
                addNotification('That match changed since the search. Search again to refresh.', 'warning')
            }
        } catch (error) {
            addNotification(`Replacement failed: ${error instanceof Error ? error.message : String(error)}`, 'error')
        } finally {
            setReplacing(false)
            replacingRef.current = false
        }
    }, [writeReplacedMatches, search, addNotification])

    const replaceInFile = useCallback(async (path: string) => {
        if (searchingRef.current || replacingRef.current) return
        if (lastSearch.current !== signature) {
            addNotification('Search criteria changed since the last search. Run search again before replacing.', 'warning')
            return
        }
        const fileMatches = resultsRef.current.filter(m => samePath(m.filePath, path))
        if (fileMatches.length === 0) return
        setReplacing(true)
        replacingRef.current = true
        try {
            const outcome = await writeReplacedMatches(path, fileMatches)
            if (outcome.status === 'replaced') {
                if (outcome.skipped > 0) {
                    addNotification(
                        `Replaced ${outcome.replaced} match${outcome.replaced === 1 ? '' : 'es'}; ${outcome.skipped} skipped (changed since search).`,
                        'warning'
                    )
                }
                await search(undefined, { recordHistory: false })
            } else if (outcome.status === 'stale') {
                addNotification('Search criteria changed since the last search. Run search again before replacing.', 'warning')
            } else if (outcome.status === 'conflict') {
                addNotification('That file changed on disk since it was read. Search again before retrying.', 'warning')
            } else {
                addNotification('No matching text remained in that file. Search again to refresh.', 'warning')
            }
        } catch (error) {
            addNotification(`Replacement failed: ${error instanceof Error ? error.message : String(error)}`, 'error')
        } finally {
            setReplacing(false)
            replacingRef.current = false
        }
    }, [writeReplacedMatches, search, signature, addNotification])

    const replaceAll = useCallback(async () => {
        if (searchingRef.current || replacingRef.current) return
        if (lastSearch.current !== signature) {
            addNotification('Search criteria changed since the last search. Run search again before replacing.', 'warning')
            return
        }
        const grouped = new Map<string, SearchMatch[]>()
        for (const m of resultsRef.current) {
            let list = grouped.get(m.filePath)
            if (!list) {
                list = []
                grouped.set(m.filePath, list)
            }
            list.push(m)
        }
        const files = Array.from(grouped.keys())
        const totalTargets = resultsRef.current.length
        if (files.length === 0) return
        const ok = await confirmAction({
            title: `Replace ${totalTargets} match${totalTargets === 1 ? '' : 'es'}?`,
            message: `This changes ${files.length} file${files.length === 1 ? '' : 's'} (only visible, non-dismissed matches). Open files are edited in the editor and remain unsaved. Closed files are updated on disk.`,
            confirmLabel: 'Replace all',
            danger: true
        })
        if (!ok) return
        if (searchingRef.current || replacingRef.current || lastSearch.current !== signature) return
        setReplacing(true)
        replacingRef.current = true
        let changedFiles = 0
        let totalReplaced = 0
        let totalSkipped = 0
        let totalConflicts = 0
        try {
            for (const [path, fileMatches] of grouped.entries()) {
                const outcome = await writeReplacedMatches(path, fileMatches)
                if (outcome.status === 'replaced') {
                    changedFiles++
                    totalReplaced += outcome.replaced
                    totalSkipped += outcome.skipped
                } else if (outcome.status === 'conflict') {
                    totalConflicts++
                    totalSkipped += outcome.skipped
                } else {
                    totalSkipped += outcome.skipped
                }
            }
            const parts = [
                `Replaced ${totalReplaced} match${totalReplaced === 1 ? '' : 'es'} in ${changedFiles} file${changedFiles === 1 ? '' : 's'}.`
            ]
            if (totalSkipped > 0) parts.push(`${totalSkipped} skipped.`)
            if (totalConflicts > 0) parts.push(`${totalConflicts} conflict${totalConflicts === 1 ? '' : 's'} on disk.`)
            addNotification(
                parts.join(' '),
                totalSkipped > 0 || totalConflicts > 0 ? 'warning' : 'success'
            )
            await search(undefined, { recordHistory: false })
        } catch (error) {
            addNotification(`Replacement failed: ${error instanceof Error ? error.message : String(error)}`, 'error')
        } finally {
            setReplacing(false)
            replacingRef.current = false
        }
    }, [writeReplacedMatches, search, signature, addNotification])

    const dismissMatch = useCallback((target: SearchMatch) => {
        setResults(prev => {
            const next = prev.filter(m => !(samePath(m.filePath, target.filePath) && m.line === target.line && m.column === target.column))
            const fileCount = new Set(next.map(m => normSlash(m.filePath))).size
            setProgress(p => (p ? { ...p, matches: next.length, files: fileCount } : p))
            return next
        })
    }, [])

    const dismissFile = useCallback((filePath: string) => {
        setResults(prev => {
            const next = prev.filter(m => !samePath(m.filePath, filePath))
            const fileCount = new Set(next.map(m => normSlash(m.filePath))).size
            setProgress(p => (p ? { ...p, matches: next.length, files: fileCount } : p))
            return next
        })
    }, [])

    return {
        query, setQuery, replacement, setReplacement, options, setOptions, keepCase, setKeepCase,
        include, setInclude, exclude, setExclude, results, progress, searching, replacing, error,
        history, isStale, search, stop, replaceOne, replaceInFile, replaceAll, dismissMatch, dismissFile,
        clear: () => { runId.current++; setResults([]); setProgress(null); setSearching(false); setError(null); lastSearch.current = null }
    }
}

export type WorkspaceSearchApi = ReturnType<typeof useWorkspaceSearch>
