/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * File checkpoints: before the agent first changes a file in a run, its
 * content (UTF-8 text or base64 binary) is recorded along with the expected
 * post-run content so Undo can verify no external edits occurred before
 * restoring.
 */
import type { CheckpointEntry, CheckpointSkipped, RunCheckpoint } from './session'
import { isSameOrInside } from './tools/paths'

export const MAX_SNAPSHOT_BYTES = 2_000_000
export const MAX_DIR_SNAPSHOT_FILES = 500
const MAX_SKIPPED_RECORDS = 500

export interface RestoreOptions {
    /** When true, overwrite files even if modified externally after the run. */
    force?: boolean
}

export interface RestoreResult {
    restored: string[]
    skipped: CheckpointSkipped[]
    conflicts: string[]
    errors: string[]
    complete: boolean
}

export type RestoreOutcome = string[] & RestoreResult

export interface PathInspection {
    exists: boolean
    isDirectory: boolean
    fileCount: number
    oversizeCount: number
    exceedsBudget: boolean
    unreadableCount: number
}

interface SnapshotData {
    content: string
    encoding: 'utf8' | 'base64'
}

const checkpointRegistry = new WeakMap<(path: string) => Promise<void>, RunCheckpoint>()

export function bindCheckpoint(fn: (path: string) => Promise<void>, checkpoint: RunCheckpoint): void {
    checkpointRegistry.set(fn, checkpoint)
}

export function getBoundCheckpoint(fn: (path: string) => Promise<void>): RunCheckpoint | undefined {
    return checkpointRegistry.get(fn)
}

const isNotFoundError = (error?: string): boolean => !error || /\bENOENT\b|no such file/i.test(error)

function bytesToBase64(bytes: Uint8Array): string {
    let binary = ''
    const chunk = 0x8000
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
    }
    return btoa(binary)
}

function decodeUtf8Strict(bytes: Uint8Array): string | null {
    for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] === 0) return null
    }
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
        return null
    }
}

async function readSnapshotData(filePath: string): Promise<SnapshotData | null> {
    const fs = window.electronAPI?.fs
    if (!fs) return null
    if (typeof fs.readBinaryFile === 'function') {
        const bin = await fs.readBinaryFile(filePath).catch(() => null)
        if (!bin?.success) return null
        if (bin.content instanceof Uint8Array) {
            const utf8 = decodeUtf8Strict(bin.content)
            return utf8 !== null
                ? { content: utf8, encoding: 'utf8' }
                : { content: bytesToBase64(bin.content), encoding: 'base64' }
        }
        if (typeof bin.content === 'string') {
            return { content: bin.content, encoding: 'utf8' }
        }
        return null
    }
    const read = await fs.readFile(filePath).catch(() => null)
    if (!read?.success) return null
    return { content: String(read.content ?? ''), encoding: 'utf8' }
}

function ensureEntries(checkpoint: RunCheckpoint): Record<string, CheckpointEntry> {
    if (!checkpoint.entries) checkpoint.entries = {}
    return checkpoint.entries
}

function recordSkipped(checkpoint: RunCheckpoint, filePath: string, reason: CheckpointSkipped['reason']): void {
    if (!checkpoint.skipped) checkpoint.skipped = []
    if (checkpoint.skipped.length >= MAX_SKIPPED_RECORDS) return
    if (!checkpoint.skipped.some(s => s.path === filePath)) {
        checkpoint.skipped.push({ path: filePath, reason })
    }
}

async function snapshotDir(checkpoint: RunCheckpoint, dirPath: string, budget: { remaining: number }): Promise<void> {
    const fs = window.electronAPI?.fs
    if (!fs?.readDir) return
    const listing = await fs.readDir(dirPath).catch(() => null)
    if (!listing?.success || !Array.isArray(listing.items)) {
        recordSkipped(checkpoint, dirPath, 'unreadable')
        return
    }
    const entries = ensureEntries(checkpoint)
    const sep = dirPath.includes('\\') && !dirPath.includes('/') ? '\\' : '/'
    const base = dirPath.replace(/[\\/]+$/, '')
    for (const item of listing.items as Array<{ name: string; path?: string; isDirectory?: boolean; size?: number }>) {
        const childPath = item.path || `${base}${sep}${item.name}`
        if (item.isDirectory) {
            await snapshotDir(checkpoint, childPath, budget)
        } else {
            if (childPath in entries || childPath in checkpoint.files) continue
            if (budget.remaining <= 0) {
                recordSkipped(checkpoint, childPath, 'budget')
                continue
            }
            let size = item.size
            if (typeof size !== 'number') {
                const st = await fs.stat(childPath).catch(() => null)
                if (!st?.success) {
                    recordSkipped(checkpoint, childPath, 'unreadable')
                    continue
                }
                size = st.size
            }
            if (typeof size === 'number' && size > MAX_SNAPSHOT_BYTES) {
                recordSkipped(checkpoint, childPath, 'oversize')
                continue
            }
            budget.remaining--
            const data = await readSnapshotData(childPath)
            if (!data) {
                recordSkipped(checkpoint, childPath, 'unreadable')
                continue
            }
            entries[childPath] = { before: data.content, beforeEncoding: data.encoding }
            checkpoint.files[childPath] = data.encoding === 'utf8' ? data.content : ''
        }
    }
}

export async function snapshot(checkpoint: RunCheckpoint, absolutePath: string): Promise<void> {
    const entries = ensureEntries(checkpoint)
    if (absolutePath in entries || absolutePath in checkpoint.files) return
    const fs = window.electronAPI?.fs
    if (!fs) return
    const stat = await fs.stat(absolutePath).catch(() => null)
    if (!stat?.success) {
        if (stat?.error && !isNotFoundError(stat.error)) {
            recordSkipped(checkpoint, absolutePath, 'unreadable')
            return
        }
        checkpoint.files[absolutePath] = null
        entries[absolutePath] = { before: null }
        return
    }
    if (stat.isDirectory) {
        await snapshotDir(checkpoint, absolutePath, { remaining: MAX_DIR_SNAPSHOT_FILES })
        return
    }
    if (stat.size > MAX_SNAPSHOT_BYTES) {
        recordSkipped(checkpoint, absolutePath, 'oversize')
        return
    }
    const data = await readSnapshotData(absolutePath)
    if (!data) {
        recordSkipped(checkpoint, absolutePath, 'unreadable')
        return
    }
    entries[absolutePath] = { before: data.content, beforeEncoding: data.encoding }
    checkpoint.files[absolutePath] = data.encoding === 'utf8' ? data.content : ''
}

/** Records the expected post-write state on a checkpoint entry for compare-and-write undo. */
export function recordAfter(
    checkpoint: RunCheckpoint,
    absolutePath: string,
    after: string | null,
    afterEncoding: 'utf8' | 'base64' = 'utf8'
): void {
    const entries = ensureEntries(checkpoint)
    const existing = entries[absolutePath]
    if (existing) {
        existing.after = after
        existing.afterEncoding = after === null ? undefined : afterEncoding
        return
    }
    if (absolutePath in checkpoint.files) {
        entries[absolutePath] = {
            before: checkpoint.files[absolutePath],
            beforeEncoding: checkpoint.files[absolutePath] === null ? undefined : 'utf8',
            after,
            afterEncoding: after === null ? undefined : afterEncoding
        }
    }
}

/** Marks all snapshotted entries under a deleted file or folder as deleted (`after: null`). */
export function recordDeletedAfter(checkpoint: RunCheckpoint, targetPath: string, isDirectory: boolean): void {
    const entries = ensureEntries(checkpoint)
    if (!isDirectory) {
        recordAfter(checkpoint, targetPath, null)
        return
    }
    for (const filePath of Object.keys(entries)) {
        if (isSameOrInside(targetPath, filePath)) {
            entries[filePath].after = null
            entries[filePath].afterEncoding = undefined
        }
    }
    for (const filePath of Object.keys(checkpoint.files)) {
        if (!(filePath in entries) && isSameOrInside(targetPath, filePath)) {
            recordAfter(checkpoint, filePath, null)
        }
    }
}

/** Records post-move state for both source (deleted) and destination (created/updated). */
export async function recordMovedAfter(
    checkpoint: RunCheckpoint,
    fromPath: string,
    toPath: string,
    isDirectory: boolean
): Promise<void> {
    const entries = ensureEntries(checkpoint)
    if (!isDirectory) {
        const fromEntry = entries[fromPath]
        recordAfter(checkpoint, fromPath, null)
        if (fromEntry && fromEntry.before !== null) {
            // The moved file's current content at `toPath` is what existed at `fromPath` (or latest after).
            const movedContent = fromEntry.after !== undefined ? fromEntry.after : fromEntry.before
            const movedEnc = fromEntry.after !== undefined ? (fromEntry.afterEncoding ?? 'utf8') : (fromEntry.beforeEncoding ?? 'utf8')
            if (movedContent !== null) {
                recordAfter(checkpoint, toPath, movedContent, movedEnc)
                return
            }
        }
        const data = await readSnapshotData(toPath)
        if (data) recordAfter(checkpoint, toPath, data.content, data.encoding)
        return
    }

    // Folder move: mark all `from` entries as deleted and record each moved child at `to`.
    const normFrom = fromPath.replace(/\\/g, '/').replace(/\/+$/, '')
    const sep = toPath.includes('\\') && !toPath.includes('/') ? '\\' : '/'
    const normTo = toPath.replace(/[\\/]+$/, '')
    for (const [filePath, entry] of Object.entries({ ...entries })) {
        if (!isSameOrInside(fromPath, filePath)) continue
        const rel = filePath.replace(/\\/g, '/').slice(normFrom.length).replace(/^\/+/, '')
        const destPath = rel ? `${normTo}${sep}${rel.split('/').join(sep)}` : normTo
        const movedContent = entry.after !== undefined ? entry.after : entry.before
        const movedEnc = entry.after !== undefined ? (entry.afterEncoding ?? 'utf8') : (entry.beforeEncoding ?? 'utf8')
        entry.after = null
        entry.afterEncoding = undefined
        if (!(destPath in entries) && !(destPath in checkpoint.files)) {
            checkpoint.files[destPath] = null
            entries[destPath] = { before: null }
        }
        if (movedContent !== null) {
            recordAfter(checkpoint, destPath, movedContent, movedEnc)
        }
    }
    // Remove bare directory placeholder at `toPath` if snapshot(to) recorded it before move.
    if (checkpoint.files[toPath] === null && entries[toPath]?.before === null && entries[toPath]?.after === undefined) {
        delete checkpoint.files[toPath]
        delete entries[toPath]
    }
}

/** Inspects a file or folder before deletion to warn if Undo would be incomplete. */
export async function inspectPathForCheckpoint(targetPath: string): Promise<PathInspection> {
    const fs = window.electronAPI?.fs
    const empty: PathInspection = { exists: false, isDirectory: false, fileCount: 0, oversizeCount: 0, exceedsBudget: false, unreadableCount: 0 }
    if (!fs) return empty
    const stat = await fs.stat(targetPath).catch(() => null)
    if (!stat?.success) return empty
    if (!stat.isDirectory) {
        return {
            exists: true,
            isDirectory: false,
            fileCount: 1,
            oversizeCount: stat.size > MAX_SNAPSHOT_BYTES ? 1 : 0,
            exceedsBudget: false,
            unreadableCount: 0
        }
    }
    const result: PathInspection = { exists: true, isDirectory: true, fileCount: 0, oversizeCount: 0, exceedsBudget: false, unreadableCount: 0 }
    const walk = async (dirPath: string): Promise<void> => {
        if (result.fileCount > MAX_DIR_SNAPSHOT_FILES) {
            result.exceedsBudget = true
            return
        }
        const listing = await fs.readDir?.(dirPath).catch(() => null)
        if (!listing?.success || !Array.isArray(listing.items)) {
            result.unreadableCount++
            return
        }
        const sep = dirPath.includes('\\') && !dirPath.includes('/') ? '\\' : '/'
        const base = dirPath.replace(/[\\/]+$/, '')
        for (const item of listing.items as Array<{ name: string; path?: string; isDirectory?: boolean; size?: number }>) {
            const childPath = item.path || `${base}${sep}${item.name}`
            if (item.isDirectory) {
                await walk(childPath)
                if (result.exceedsBudget) return
            } else {
                result.fileCount++
                if (result.fileCount > MAX_DIR_SNAPSHOT_FILES) {
                    result.exceedsBudget = true
                    return
                }
                if (typeof item.size === 'number' && item.size > MAX_SNAPSHOT_BYTES) {
                    result.oversizeCount++
                }
            }
        }
    }
    await walk(targetPath)
    return result
}

async function checkConflict(filePath: string, entry: CheckpointEntry): Promise<'ok' | 'conflict' | 'error'> {
    if (entry.after === undefined) return 'ok'
    const fs = window.electronAPI.fs
    const stat = await fs.stat(filePath).catch(() => null)
    if (entry.after === null) {
        if (stat?.success) return 'conflict'
        return isNotFoundError(stat?.error) ? 'ok' : 'error'
    }
    if (!stat?.success) {
        return isNotFoundError(stat?.error) ? 'conflict' : 'error'
    }
    if (entry.afterEncoding === 'base64' && typeof fs.readBinaryFile === 'function') {
        const bin = await fs.readBinaryFile(filePath).catch(() => null)
        if (!bin?.success || !(bin.content instanceof Uint8Array)) return 'error'
        return bytesToBase64(bin.content) === entry.after ? 'ok' : 'conflict'
    }
    const read = await fs.readFile(filePath).catch(() => null)
    if (!read?.success) return 'error'
    return String(read.content ?? '') === entry.after ? 'ok' : 'conflict'
}

/**
 * Compare-and-write restore for a checkpoint. Verifies each file's current disk
 * content matches the recorded post-run `after` state before overwriting (unless
 * `options.force` is true), and reports a full breakdown.
 */
export async function restoreCheckpoint(checkpoint: RunCheckpoint, options?: RestoreOptions): Promise<RestoreResult> {
    const fs = window.electronAPI.fs
    const restored: string[] = []
    const conflicts: string[] = []
    const errors: string[] = []
    const skipped: CheckpointSkipped[] = [...(checkpoint.skipped ?? [])]

    // Merge legacy `checkpoint.files` with structured `checkpoint.entries`.
    const merged = new Map<string, CheckpointEntry>()
    for (const [filePath, before] of Object.entries(checkpoint.files)) {
        merged.set(filePath, { before, beforeEncoding: before === null ? undefined : 'utf8' })
    }
    for (const [filePath, entry] of Object.entries(checkpoint.entries ?? {})) {
        merged.set(filePath, entry)
    }

    // Remove created/moved-to paths first, then recreate original files.
    const entries = [...merged.entries()].sort(([, a], [, b]) => (a.before === null ? -1 : 0) - (b.before === null ? -1 : 0))

    for (const [filePath, entry] of entries) {
        try {
            if (!options?.force && entry.after !== undefined) {
                const status = await checkConflict(filePath, entry)
                if (status === 'conflict') {
                    conflicts.push(filePath)
                    continue
                }
                if (status === 'error') {
                    errors.push(filePath)
                    continue
                }
            }

            let result: { success?: boolean } | undefined
            if (entry.before === null) {
                const stat = await fs.stat(filePath)
                // A failed stat can mean access denied, not only absence.
                result = stat?.success ? await fs.delete(filePath) : { success: isNotFoundError(stat?.error) }
            } else if (entry.beforeEncoding === 'base64') {
                result = await fs.writeFile({ path: filePath, content: entry.before, encoding: 'base64' })
            } else {
                result = await fs.writeFile({ path: filePath, content: entry.before })
            }

            if (!result?.success) {
                errors.push(filePath)
            } else {
                restored.push(filePath)
                if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
                    window.dispatchEvent(new CustomEvent('kalynt-file-changed', {
                        detail: {
                            path: filePath,
                            content: entry.before !== null && entry.beforeEncoding !== 'base64' ? entry.before : undefined,
                            source: 'agent'
                        }
                    }))
                }
            }
        } catch {
            errors.push(filePath)
        }
    }

    const complete = errors.length === 0 && conflicts.length === 0 && skipped.length === 0
    checkpoint.undone = complete
    // Retrying a partial undo must touch only remaining failed/conflicting files.
    // The user may have made fresh edits to files that were successfully restored already.
    if (!complete) {
        for (const filePath of restored) {
            delete checkpoint.files[filePath]
            if (checkpoint.entries) delete checkpoint.entries[filePath]
        }
    }

    return { restored, skipped, conflicts, errors, complete }
}

/**
 * Puts every file the run touched back the way it was. Returns an array of
 * failed/conflicting paths augmented with full RestoreResult fields
 * (`restored`, `skipped`, `conflicts`, `errors`, `complete`).
 */
export async function restore(checkpoint: RunCheckpoint, options?: RestoreOptions): Promise<RestoreOutcome> {
    const result = await restoreCheckpoint(checkpoint, options)
    const outcome = [...result.errors, ...result.conflicts] as RestoreOutcome
    Object.defineProperties(outcome, {
        restored: { value: result.restored, enumerable: false },
        skipped: { value: result.skipped, enumerable: false },
        conflicts: { value: result.conflicts, enumerable: false },
        errors: { value: result.errors, enumerable: false },
        complete: { value: result.complete, enumerable: false }
    })
    return outcome
}
