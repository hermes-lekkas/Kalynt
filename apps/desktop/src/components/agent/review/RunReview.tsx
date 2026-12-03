/* SPDX-License-Identifier: AGPL-3.0-only */
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { ArrowLeft, Columns2, FileDiff } from 'lucide-react'
import type { AgentSession, RunCheckpoint } from '../../../services/agent/session'
import { relativePath } from '../../../services/agent/tools/paths'
import { languageFromFileName } from '../../ide/languages'
import { Button, EmptyState, Select, Spinner } from '../../ui'
import './runReview.css'

const MonacoDiffView = lazy(() => import('../../ide/git/MonacoDiffView'))

export interface RunReviewData {
    checkpoint: RunCheckpoint
    tools: AgentSession['tools']
}

export function runCommands({ checkpoint, tools }: RunReviewData) {
    return (checkpoint.toolIds ?? []).flatMap(id => {
        const display = tools[id]?.display
        return display?.type === 'command' && !display.pending ? [display] : []
    })
}

export function RunReview({ data, folder, onClose }: { data: RunReviewData; folder: string | null; onClose: () => void }) {
    const paths = Object.keys(data.checkpoint.files)
    const [selectedPath, setSelectedPath] = useState(paths[0] ?? '')
    const [split, setSplit] = useState(false)
    const back = useRef<HTMLButtonElement>(null)
    const path = paths.includes(selectedPath) ? selectedPath : paths[0]
    const entry = path ? data.checkpoint.entries?.[path] : undefined
    const canCompare = entry && entry.after !== undefined && entry.beforeEncoding !== 'base64' && entry.afterEncoding !== 'base64'
    const commands = runCommands(data)

    useEffect(() => { back.current?.focus() }, [])

    return (
        <section className="run-review" aria-label="Agent run changes" onKeyDown={e => {
            if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); onClose() }
        }}>
            <header className="run-review__head">
                <Button ref={back} size="sm" variant="ghost" icon={<ArrowLeft size={14} />} onClick={onClose}>Back to editor</Button>
                <h2>Agent run changes</h2>
                <span>{paths.length} {paths.length === 1 ? 'file' : 'files'} · {new Date(data.checkpoint.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
            </header>
            <div className="run-review__toolbar">
                {path && <Select aria-label="File to review" value={path} onChange={e => setSelectedPath(e.target.value)}>
                    {paths.map(file => <option key={file} value={file}>{relativePath(folder, file)}</option>)}
                </Select>}
                <Button size="sm" icon={<Columns2 size={14} />} disabled={!canCompare} aria-pressed={split} onClick={() => setSplit(value => !value)}>Split diff</Button>
            </div>
            <div className="run-review__diff">
                {canCompare && path ? (
                    <Suspense fallback={<Spinner label="Loading changes" />}>
                        <MonacoDiffView original={entry.before ?? ''} modified={entry.after ?? ''} language={languageFromFileName(path)} sideBySide={split} />
                    </Suspense>
                ) : <EmptyState icon={<FileDiff size={24} />} title="Diff unavailable" description="This file has no comparable text snapshots for this run." />}
            </div>
            <details className="run-review__checks">
                <summary>{commands.length ? `Command results · ${commands.length}` : data.checkpoint.toolIds ? 'No commands ran' : 'Command history unavailable for this run'}</summary>
                {commands.length > 0 && <ul>{commands.map((command, index) => (
                    <li key={index}>
                        <code>{command.command}</code>
                        <span>{command.timedOut ? 'Timed out' : command.running ? 'Still running' : command.exitCode === null ? 'Exit status unavailable' : `Exit code ${command.exitCode}`}</span>
                    </li>
                ))}</ul>}
            </details>
        </section>
    )
}
