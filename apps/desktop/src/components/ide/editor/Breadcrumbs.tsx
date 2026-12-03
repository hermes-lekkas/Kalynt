/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import { ChevronRight } from 'lucide-react'
import { folderName } from '../../../stores/workspaceFolderStore'
import { normalizePath, relativePath } from '../languages'

interface BreadcrumbsProps {
    path: string
    folder: string | null
    /** Reveals a directory in the explorer. */
    onRevealDirectory: (path: string) => void
}

function joinSegmentPath(root: string, isPosixAbsolute: boolean, segments: string[]): string {
    const joined = segments.join('/')
    if (root) return `${root}/${joined}`
    if (isPosixAbsolute) return `/${joined}`
    // Windows drive root (e.g. ['C:']) needs a trailing slash to stay valid.
    if (segments.length === 1 && /^[A-Za-z]:$/.test(segments[0])) return `${segments[0]}/`
    return joined
}

export function Breadcrumbs({ path, folder, onRevealDirectory }: BreadcrumbsProps) {
    const normalizedPath = normalizePath(path)
    const isPosixAbsolute = normalizedPath.startsWith('/')
    const root = folder?.replace(/\\/g, '/').replace(/\/+$/, '') ?? ''
    const normRoot = root ? normalizePath(root) : ''
    const cmpPath = normalizedPath.replace(/\/+$/, '') || (isPosixAbsolute ? '/' : '')
    const isInsideFolder = !!normRoot && (cmpPath === normRoot || cmpPath.startsWith(normRoot === '/' ? '/' : `${normRoot}/`))
    const parts = relativePath(path, isInsideFolder ? folder : null).split('/').filter(Boolean)

    return (
        <nav className="breadcrumbs" aria-label="File location">
            {folder && isInsideFolder && (
                <>
                    <button type="button" className="breadcrumbs__item" onClick={() => onRevealDirectory(root || '/')}>
                        {folderName(folder)}
                    </button>
                    {parts.length > 0 && <ChevronRight size={12} className="breadcrumbs__sep" aria-hidden />}
                </>
            )}
            {parts.map((part, i) => {
                const last = i === parts.length - 1
                const target = joinSegmentPath(isInsideFolder ? root : '', !isInsideFolder && isPosixAbsolute, parts.slice(0, i + 1))
                return (
                    <span key={target} className="breadcrumbs__segment">
                        {last ? (
                            <span className="breadcrumbs__current" aria-current="page">{part}</span>
                        ) : (
                            <>
                                <button type="button" className="breadcrumbs__item" onClick={() => onRevealDirectory(target)}>{part}</button>
                                <ChevronRight size={12} className="breadcrumbs__sep" aria-hidden />
                            </>
                        )}
                    </span>
                )
            })}
        </nav>
    )
}
