/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * The agent chat's state: conversations, runs, the turn being streamed, live
 * command output, approvals, stop / continue / undo.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAgentSessionStore } from '../../../stores/agentSessionStore'
import { useAgentStatusStore } from '../../../stores/agentStatusStore'
import { useNotificationStore } from '../../../stores/notificationStore'
import { runAgent, type ApprovalRequest, type LiveTurn, type RunOutcome } from '../../../services/agent/runner'
import { ApprovalMemory, type AgentMode, type ApprovalDecision } from '../../../services/agent/approvals'
import { buildSystemPrompt } from '../../../services/agent/systemPrompt'
import { composeMessage, promptEnvironment } from '../../../services/agent/messageContext'
import { restore } from '../../../services/agent/checkpoints'
import { titleFrom, type AgentSession } from '../../../services/agent/session'
import { resolvePath } from '../../../services/agent/tools/paths'
import type { ModelChoiceApi } from './useModelChoice'

const ATTACHED_FILE_RE = /<attached_file path="([^"]+)">/g

function hydrateKnownFiles(session: AgentSession, workspace: string | null): Set<string> {
    const known = new Set<string>()
    const all = [...(session.archive ?? []), ...session.items]
    const errored = new Set<string>()
    for (const item of all) {
        if (item.role === 'tool' && item.isError) errored.add(item.callId)
    }
    const safeResolve = (p: unknown): string | null => {
        if (typeof p !== 'string' || !p.trim()) return null
        try { return resolvePath(workspace, p) } catch { return null }
    }
    for (const item of all) {
        if (item.role === 'user') {
            for (const match of item.content.matchAll(ATTACHED_FILE_RE)) {
                const resolved = safeResolve(match[1])
                if (resolved) known.add(resolved)
            }
        } else if (item.role === 'assistant') {
            for (const call of item.toolCalls) {
                if (errored.has(call.id)) continue
                if (call.name === 'read_file' || call.name === 'edit_file' || call.name === 'write_file') {
                    const resolved = safeResolve(call.arguments.path)
                    if (resolved) known.add(resolved)
                } else if (call.name === 'delete_path') {
                    const resolved = safeResolve(call.arguments.path)
                    if (resolved) known.delete(resolved)
                } else if (call.name === 'move_path') {
                    const from = safeResolve(call.arguments.from)
                    const to = safeResolve(call.arguments.to)
                    if (from && known.delete(from) && to) known.add(to)
                }
            }
        }
    }
    return known
}

const MODE_KEY = 'kalynt-agent-mode'

export const sessionLabel = (title: string) => !title || title === 'New Chat' ? 'New conversation' : title

function loadMode(): AgentMode {
    try {
        const saved = localStorage.getItem(MODE_KEY)
        if (saved === 'ask' || saved === 'auto-edit' || saved === 'full-auto') return saved
    } catch { /* storage unavailable */ }
    return 'ask'
}

/** Batches rapid updates (streamed tokens, command output) into one render per frame. */
function useFrameState<T>(initial: T): [T, (update: (prev: T) => T) => void, (value: T) => void] {
    const [state, setState] = useState(initial)
    const pending = useRef<Array<(prev: T) => T>>([])
    const frame = useRef<number | null>(null)
    const schedule = useCallback((update: (prev: T) => T) => {
        pending.current.push(update)
        if (frame.current !== null) return
        frame.current = requestAnimationFrame(() => {
            frame.current = null
            const updates = pending.current
            pending.current = []
            setState(prev => updates.reduce((acc, fn) => fn(acc), prev))
        })
    }, [])
    const reset = useCallback((value: T) => {
        pending.current = []
        if (frame.current !== null) { cancelAnimationFrame(frame.current); frame.current = null }
        setState(value)
    }, [])
    return [state, schedule, reset]
}

export function useAgentChat(spaceId: string, folder: string | null, model: ModelChoiceApi) {
    const store = useAgentSessionStore()
    const addNotification = useNotificationStore(s => s.addNotification)
    const [running, setRunning] = useState(false)
    const [live, scheduleLive, resetLive] = useFrameState<LiveTurn | null>(null)
    const [outputs, scheduleOutput, resetOutputs] = useFrameState<Record<string, string>>({})
    const [approval, setApproval] = useState<{ request: ApprovalRequest; decide: (d: ApprovalDecision) => void } | null>(null)
    const [mode, setModeState] = useState<AgentMode>(loadMode)
    const [planFirst, setPlanFirst] = useState(false)
    const planFirstRef = useRef(planFirst)
    planFirstRef.current = planFirst
    const abortRef = useRef<AbortController | null>(null)
    const approvalRef = useRef<{ request: ApprovalRequest; decide: (d: ApprovalDecision) => void } | null>(null)
    approvalRef.current = approval
    const memories = useRef(new Map<string, ApprovalMemory>())
    const knownFiles = useRef(new Map<string, Set<string>>())
    const backgroundIds = useRef(new Map<string, Set<string>>())
    const modelRef = useRef(model)
    modelRef.current = model
    const modeRef = useRef(mode)
    modeRef.current = mode

    const session = store.current && (!store.current.spaceId || store.current.spaceId === spaceId) ? store.current : null
    const sessions = useMemo(() => store.summaries.filter(s => !s.spaceId || s.spaceId === spaceId), [store.summaries, spaceId])

    // Each workspace opens on its most recent conversation; abort any running turn when switching workspaces.
    useEffect(() => {
        let cancelled = false
        void useAgentSessionStore.getState().loadList(spaceId).then(() => {
            if (cancelled) return
            const state = useAgentSessionStore.getState()
            if (state.current && state.current.spaceId === spaceId) return
            const latest = state.summaries.find(s => s.spaceId === spaceId)
            if (latest) void state.open(latest.id)
            else state.create(spaceId)
        })
        return () => {
            cancelled = true
            abortRef.current?.abort()
            approvalRef.current?.decide({ allow: false })
        }
    }, [spaceId])

    useEffect(() => {
        useAgentStatusStore.getState().setModel(model.ready ? model.label : null)
    }, [model.ready, model.label])

    // Save before the window closes.
    useEffect(() => {
        const flush = (event: BeforeUnloadEvent) => {
            const result = useAgentSessionStore.getState().flushNow()
            if (!result.ok) {
                event.preventDefault()
                event.returnValue = ''
                useNotificationStore.getState().addNotification(`Conversation recovery failed: ${result.error ?? 'Save your conversation before closing.'}`, 'error')
            }
        }
        window.addEventListener('beforeunload', flush)
        return () => window.removeEventListener('beforeunload', flush)
    }, [])

    const memoryFor = (id: string) => {
        let memory = memories.current.get(id)
        if (!memory) { memory = new ApprovalMemory(); memories.current.set(id, memory) }
        return memory
    }
    const knownFor = (target: AgentSession) => {
        let set = knownFiles.current.get(target.id)
        if (!set) {
            set = hydrateKnownFiles(target, folder)
            knownFiles.current.set(target.id, set)
        }
        return set
    }
    const backgroundIdsFor = (id: string) => {
        let set = backgroundIds.current.get(id)
        if (!set) { set = new Set(); backgroundIds.current.set(id, set) }
        return set
    }

    const busyRef = useRef(false)

    const run = useCallback(async (target: AgentSession): Promise<RunOutcome> => {
        const m = modelRef.current
        const controller = new AbortController()
        abortRef.current = controller
        busyRef.current = true
        setRunning(true)
        resetOutputs({})
        const status = useAgentStatusStore.getState()
        status.setActivity('thinking')
        try {
            return await runAgent(target, {
                provider: m.choice.mode === 'offline' ? 'local' : m.choice.provider,
                model: m.modelId ?? '',
                effort: m.choice.mode === 'cloud' ? m.effort : undefined,
                contextWindow: m.contextWindow
            }, {
                workspace: folder,
                mode: modeRef.current,
                memory: memoryFor(target.id),
                signal: controller.signal,
                knownFiles: knownFor(target),
                backgroundIds: backgroundIdsFor(target.id),
                hooks: {
                    onChange: () => useAgentSessionStore.getState().touch(),
                    onLive: turn => {
                        scheduleLive(() => turn)
                        status.setActivity(turn ? (turn.calls.length ? 'working' : 'thinking') : 'working')
                    },
                    onOutput: (callId, chunk) => scheduleOutput(prev => ({ ...prev, [callId]: ((prev[callId] ?? '') + chunk).slice(-40_000) })),
                    requestApproval: request => new Promise(resolve => {
                        status.setActivity('waiting-approval')
                        setApproval({
                            request,
                            decide: decision => {
                                setApproval(null)
                                status.setActivity('working')
                                resolve(decision)
                            }
                        })
                    })
                }
            })
        } catch (error) {
            addNotification(`The agent stopped: ${error instanceof Error ? error.message : String(error)}`, 'error')
            return 'error'
        } finally {
            if (abortRef.current === controller) {
                abortRef.current = null
                busyRef.current = false
                setApproval(null)
                setRunning(false)
                resetLive(null)
                status.setActivity('idle')
                status.setStep(null)
            }
            void useAgentSessionStore.getState().saveNow()
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [folder, addNotification])

    const send = useCallback(async (text: string) => {
        const m = modelRef.current
        if (!text.trim() || running || busyRef.current || !m.ready) return
        busyRef.current = true
        const startSpaceId = spaceId
        try {
            const state = useAgentSessionStore.getState()
            let target = state.current && state.current.spaceId === spaceId ? state.current : state.create(spaceId)
            if (!target.system) target.system = buildSystemPrompt(await promptEnvironment(folder))
            const message = await composeMessage(text.trim(), folder, spaceId, { planFirst: planFirstRef.current })
            // Bail out cleanly if user switched spaces while async setup was running.
            if (useAgentSessionStore.getState().current?.spaceId && useAgentSessionStore.getState().current?.spaceId !== startSpaceId) {
                busyRef.current = false
                return
            }
            message.attached.forEach(path => knownFor(target).add(path))
            target.items.push({ role: 'user', content: message.content, display: message.display })
            if (target.title === 'New conversation') target.title = titleFrom(message.display)
            target.provider = m.choice.mode === 'offline' ? 'local' : m.choice.provider
            target.model = m.modelId
            target.updatedAt = Date.now()
            useAgentSessionStore.getState().touch()
            target = useAgentSessionStore.getState().current ?? target
            await run(target)
        } catch (error) {
            busyRef.current = false
            addNotification(`Could not start agent run: ${error instanceof Error ? error.message : String(error)}`, 'error')
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [running, spaceId, folder, run])

    const stop = useCallback(() => {
        // Abort FIRST so waitForApproval sees signal.aborted=true and records 'stopped' rather than 'denied'.
        abortRef.current?.abort()
        approvalRef.current?.decide({ allow: false })
    }, [])

    const undoRun = useCallback(async (runId: string) => {
        if (running || busyRef.current) return
        const current = useAgentSessionStore.getState().current
        const checkpoint = current?.checkpoints.find(c => c.runId === runId)
        if (!current || !checkpoint || checkpoint.undone) return
        const sessionIdAtStart = current.id
        const outcome = await restore(checkpoint)
        if (useAgentSessionStore.getState().current?.id !== sessionIdAtStart) return
        // Files were reverted, so their content in the conversation is stale.
        knownFor(current).clear()
        const conflicts = outcome.conflicts ?? []
        const skipped = outcome.skipped ?? []
        const errors = outcome.errors ?? []
        const incomplete = !outcome.complete
        const parts: string[] = []
        if (conflicts.length) parts.push(`${conflicts.length} file${conflicts.length === 1 ? '' : 's'} modified since the run (preserved)`)
        if (skipped.length) parts.push(`${skipped.length} path${skipped.length === 1 ? '' : 's'} not captured in the snapshot`)
        if (errors.length) parts.push(`${errors.length} file${errors.length === 1 ? '' : 's'} failed to restore`)
        const noteText = incomplete
            ? `Partial undo: ${parts.join('; ')}.`
            : 'Undid the changes from this run.'
        current.notes = [...(current.notes ?? []), {
            at: current.items.length,
            text: noteText,
            tone: incomplete ? 'error' : 'info'
        }]
        current.items.push({
            role: 'user',
            content: incomplete
                ? `I attempted to undo your file changes, but recovery was partial (${parts.join('; ')}). Conflicts: ${conflicts.join(', ') || 'none'}. Skipped: ${skipped.map(s => s.path).join(', ') || 'none'}. Errors: ${errors.join(', ') || 'none'}. Read the affected files again before making further changes.`
                : 'I undid all the file changes from your last run; those files are back to how they were before it.',
            display: incomplete ? noteText : 'Undid the changes from the last run.'
        })
        useAgentSessionStore.getState().touch()
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [running])

    const setMode = useCallback((next: AgentMode) => {
        setModeState(next)
        try { localStorage.setItem(MODE_KEY, next) } catch { /* storage unavailable */ }
    }, [])

    return {
        sessions, session, revision: store.revision,
        messages: session?.items ?? [],
        running, live, outputs, approval, mode, planFirst,
        send,
        stop,
        continueRun: () => send('Continue.'),
        undoRun,
        setMode,
        setPlanFirst,
        newChat: () => { if (!running) useAgentSessionStore.getState().create(spaceId) },
        selectSession: (id: string) => { if (!running) void useAgentSessionStore.getState().open(id) },
        deleteSession: (id: string) => {
            if (running) return
            const bg = backgroundIds.current.get(id)
            if (bg) {
                for (const procId of bg) {
                    void window.electronAPI?.agent?.execKill?.(procId).catch(() => undefined)
                }
            }
            void useAgentSessionStore.getState().remove(id).then(() => {
                memories.current.delete(id)
                knownFiles.current.delete(id)
                backgroundIds.current.delete(id)
                const state = useAgentSessionStore.getState()
                if (!state.current) state.create(spaceId)
            }).catch(error => {
                addNotification(`Could not delete conversation: ${error instanceof Error ? error.message : String(error)}`, 'error')
            })
        },
        renameSession: (id: string, title: string) => void useAgentSessionStore.getState().rename(id, title)
    }
}

export type AgentChatApi = ReturnType<typeof useAgentChat>
