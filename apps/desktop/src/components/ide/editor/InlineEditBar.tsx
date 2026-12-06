/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Floating frosted-glass Cmd/Ctrl+K Inline Edit widget anchored inside the
 * active Monaco editor pane. Supports offline GGUF, local Ollama/LM Studio,
 * and BYOK cloud providers with inline diff preview and single-step undo.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Check, CornerDownLeft, RotateCw, SlidersHorizontal, Sparkles, Square, X } from 'lucide-react'
import type { editor as MonacoEditor } from 'monaco-editor'
import { useAppStore } from '../../../stores/appStore'
import { useModelStore } from '../../../stores/modelStore'
import { formatShortcut } from '../../../stores/commandStore'
import { aiService, resolveFeatureModel } from '../../../services/aiService'
import { offlineLLMService } from '../../../services/offlineLLMService'
import { Badge, Button, Kbd, Spinner } from '../../ui'
import { monaco } from './monacoSetup'
import { buildInlineEditMessages, computeInlineDiff, INLINE_EDIT_EVENT, stripCodeFences } from './inlineEditUtils'

export { INLINE_EDIT_EVENT }

interface CapturedSelection {
    range: MonacoEditor.ISingleEditOperation['range']
    startLine: number
    endLine: number
    selectedText: string
    beforeContext: string
    afterContext: string
    isInsert: boolean
}

interface InlineEditBarProps {
    open: boolean
    editor: MonacoEditor.IStandaloneCodeEditor | null
    filePath: string
    language: string
    canEdit: boolean
    onClose: () => void
}

function captureFromEditor(ed: MonacoEditor.IStandaloneCodeEditor): CapturedSelection | null {
    const model = ed.getModel()
    if (!model) return null
    const sel = ed.getSelection()
    const pos = ed.getPosition() ?? { lineNumber: 1, column: 1 }
    const hasSelection = !!sel && !sel.isEmpty()

    let range: monaco.Range
    let isInsert = false
    if (hasSelection && sel) {
        range = new monaco.Range(sel.startLineNumber, sel.startColumn, sel.endLineNumber, sel.endColumn)
    } else {
        const lineContent = model.getLineContent(pos.lineNumber)
        if (lineContent.trim().length > 0) {
            range = new monaco.Range(pos.lineNumber, 1, pos.lineNumber, model.getLineMaxColumn(pos.lineNumber))
        } else {
            range = new monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column)
            isInsert = true
        }
    }

    const selectedText = model.getValueInRange(range)
    const beforeStart = Math.max(1, range.startLineNumber - 35)
    const afterEnd = Math.min(model.getLineCount(), range.endLineNumber + 35)
    const beforeContext = range.startLineNumber > 1
        ? model.getValueInRange(new monaco.Range(beforeStart, 1, range.startLineNumber - 1, model.getLineMaxColumn(range.startLineNumber - 1)))
        : ''
    const afterContext = range.endLineNumber < model.getLineCount()
        ? model.getValueInRange(new monaco.Range(range.endLineNumber + 1, 1, afterEnd, model.getLineMaxColumn(afterEnd)))
        : ''

    return {
        range,
        startLine: range.startLineNumber,
        endLine: range.endLineNumber,
        selectedText,
        beforeContext,
        afterContext,
        isInsert
    }
}

export function InlineEditBar({ open, editor, filePath, language, canEdit, onClose }: InlineEditBarProps) {
    const apiKeys = useAppStore(s => s.apiKeys)
    const setShowSettings = useAppStore(s => s.setShowSettings)
    const setSettingsTab = useAppStore(s => s.setSettingsTab)
    const loadedModelId = useModelStore(s => s.loadedModelId)

    const [instruction, setInstruction] = useState('')
    const [captured, setCaptured] = useState<CapturedSelection | null>(null)
    const [proposal, setProposal] = useState<string | null>(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)

    const inputRef = useRef<HTMLInputElement>(null)
    const abortRef = useRef<AbortController | null>(null)

    const hasLocal = Boolean(loadedModelId && offlineLLMService.isLoaded())
    const resolved = useMemo(() => resolveFeatureModel('review', apiKeys, hasLocal), [apiKeys, hasLocal])

    useEffect(() => {
        if (!open || !editor) {
            abortRef.current?.abort()
            abortRef.current = null
            setBusy(false)
            return
        }
        const snap = captureFromEditor(editor)
        setCaptured(snap)
        setInstruction('')
        setProposal(null)
        setError(null)
        requestAnimationFrame(() => inputRef.current?.focus())
        return () => {
            abortRef.current?.abort()
            abortRef.current = null
        }
    }, [open, editor, filePath])

    const diffLines = useMemo(() => {
        if (proposal === null || !captured) return []
        return computeInlineDiff(captured.selectedText, proposal)
    }, [proposal, captured])

    const stats = useMemo(() => {
        let added = 0
        let removed = 0
        for (const line of diffLines) {
            if (line.kind === 'add') added++
            else if (line.kind === 'remove') removed++
        }
        return { added, removed }
    }, [diffLines])

    if (!open || !captured) return null

    const scopeLabel = captured.isInsert
        ? `Insert at line ${captured.startLine}`
        : captured.startLine === captured.endLine
            ? `Line ${captured.startLine}`
            : `Lines ${captured.startLine}–${captured.endLine}`

    const targetLabel = resolved
        ? (resolved.mode === 'offline' ? (loadedModelId || 'Local model') : `${resolved.provider}${resolved.model ? ` · ${resolved.model}` : ''}`)
        : 'No model configured'

    const runEdit = async () => {
        const prompt = instruction.trim()
        if (!prompt || !canEdit || !resolved || busy) return
        abortRef.current?.abort()
        const controller = new AbortController()
        abortRef.current = controller
        setBusy(true)
        setError(null)
        setProposal(null)

        const messages = buildInlineEditMessages({
            filePath,
            language,
            instruction: prompt,
            selectedText: captured.selectedText,
            beforeContext: captured.beforeContext,
            afterContext: captured.afterContext,
            isInsert: captured.isInsert
        })

        try {
            let output = ''
            if (resolved.mode === 'offline') {
                output = await offlineLLMService.generate(messages, { maxTokens: 2048, temperature: 0.15 })
            } else if (resolved.provider) {
                const res = await aiService.chat(messages, resolved.provider, {
                    model: resolved.model,
                    maxTokens: 2048,
                    temperature: 0.15,
                    disableThinking: true,
                    preserveWhitespace: true,
                    signal: controller.signal
                })
                if (res.error) throw new Error(res.error)
                output = res.content
            }
            if (controller.signal.aborted) return
            const cleaned = language === 'markdown' ? output : stripCodeFences(output)
            setProposal(cleaned)
        } catch (err) {
            if (!controller.signal.aborted) {
                setError(err instanceof Error ? err.message : String(err))
            }
        } finally {
            if (abortRef.current === controller) {
                abortRef.current = null
                setBusy(false)
            }
        }
    }

    const stopEdit = () => {
        abortRef.current?.abort()
        if (resolved?.mode === 'offline') void offlineLLMService.cancelGeneration()
        setBusy(false)
    }

    const acceptProposal = () => {
        if (proposal === null || !editor || !canEdit) return
        editor.pushUndoStop()
        editor.executeEdits('kalynt-inline-edit', [{
            range: captured.range,
            text: proposal,
            forceMoveMarkers: true
        }])
        editor.pushUndoStop()
        editor.focus()
        onClose()
    }

    const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
        if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            stopEdit()
            editor?.focus()
            onClose()
            return
        }
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && proposal !== null && !busy) {
            e.preventDefault()
            e.stopPropagation()
            acceptProposal()
        }
    }

    return (
        <div className="inline-edit" role="dialog" aria-label="Inline AI edit" onKeyDown={handleKeyDown}>
            <div className="inline-edit__head">
                <span className="inline-edit__brand">
                    <Sparkles size={13} aria-hidden />
                    Inline Edit
                </span>
                <Badge tone="neutral">{scopeLabel}</Badge>
                <span className="inline-edit__model truncate">{targetLabel}</span>
                <button
                    type="button"
                    className="inline-edit__close"
                    onClick={() => { stopEdit(); editor?.focus(); onClose() }}
                    aria-label="Close inline edit"
                    title="Close (Esc)"
                >
                    <X size={14} />
                </button>
            </div>

            {!resolved ? (
                <div className="inline-edit__setup">
                    <span>Connect a local model or cloud API key to edit code inline.</span>
                    <Button
                        size="sm"
                        variant="primary"
                        icon={<SlidersHorizontal size={12} />}
                        onClick={() => { setSettingsTab('models'); setShowSettings(true); onClose() }}
                    >
                        Set up AI
                    </Button>
                </div>
            ) : (
                <form
                    className="inline-edit__form"
                    onSubmit={e => { e.preventDefault(); void runEdit() }}
                >
                    <input
                        ref={inputRef}
                        type="text"
                        className="inline-edit__input"
                        value={instruction}
                        disabled={!canEdit}
                        placeholder={captured.isInsert ? 'Describe code to generate at cursor…' : 'Describe how to change this code…'}
                        onChange={e => setInstruction(e.target.value)}
                    />
                    {busy ? (
                        <Button type="button" size="sm" variant="danger" icon={<Square size={11} />} onClick={stopEdit}>
                            Stop
                        </Button>
                    ) : (
                        <Button type="submit" size="sm" variant="primary" disabled={!instruction.trim() || !canEdit} icon={<CornerDownLeft size={12} />}>
                            Generate
                        </Button>
                    )}
                </form>
            )}

            {busy && (
                <div className="inline-edit__loading">
                    <Spinner label="Generating inline edit…" />
                </div>
            )}

            {error && (
                <p className="inline-edit__error" role="alert">{error}</p>
            )}

            {proposal !== null && !busy && (
                <div className="inline-edit__preview">
                    <div className="inline-edit__diff" role="region" aria-label="Proposed diff">
                        {diffLines.length === 0 ? (
                            <div className="inline-edit__diff-empty">No changes proposed.</div>
                        ) : diffLines.map((line, idx) => (
                            <div key={idx} className={`inline-edit__line inline-edit__line--${line.kind}`}>
                                <span className="inline-edit__sign" aria-hidden>
                                    {line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' '}
                                </span>
                                <span className="inline-edit__code">{line.text || ' '}</span>
                            </div>
                        ))}
                    </div>
                    <div className="inline-edit__foot">
                        <span className="inline-edit__stats tabular-nums">
                            <span className="is-add">+{stats.added}</span>
                            <span className="is-remove">−{stats.removed}</span>
                        </span>
                        <div className="inline-edit__actions">
                            <Button size="sm" variant="ghost" icon={<RotateCw size={12} />} onClick={() => { void runEdit() }}>
                                Retry
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => { editor?.focus(); onClose() }}>
                                Reject <Kbd>Esc</Kbd>
                            </Button>
                            <Button size="sm" variant="agent" icon={<Check size={12} />} onClick={acceptProposal}>
                                Accept <Kbd>{formatShortcut('Ctrl+Enter')}</Kbd>
                            </Button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    )
}
