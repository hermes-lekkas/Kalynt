/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, BookOpen, FileCode2, ListChecks, Lock, SlidersHorizontal } from 'lucide-react'
import { useUiStore } from '../../../stores/uiStore'
import type { FileItem } from '../../../types/ide'
import { useAppStore } from '../../../stores/appStore'
import { useWorkspaceFolderStore } from '../../../stores/workspaceFolderStore'
import { fileTransferService } from '../../../services/fileTransferService'
import { loadProjectRules, type ProjectRulesResult } from '../../../services/agent/projectRules'
import { Button, EmptyState } from '../../ui'
import { Composer, type ComposerHandle, type MentionOption } from '../Composer'
import { AGENT_EVENTS } from '../../ide/hooks/useIdeCommands'
import { AGENT_MENTION_EVENT } from '../../ide/explorer/FileExplorer'
import { baseName, relativePath } from '../../ide/languages'
import { Transcript } from './Transcript'
import { LiveTurnView } from './LiveTurnView'
import { PlanPanel, RunFooter } from './RunExtras'
import type { AgentSession, RunCheckpoint } from '../../../services/agent/session'
import { ModeMenu, ModelPicker } from './ModelPicker'
import type { AgentChatApi } from './useAgentChat'
import type { ModelChoiceApi } from './useModelChoice'

const EXAMPLES = [
    "Explain how this project starts. Point me to the entry file and the command to run it. Don't change any files.",
    'Run the tests and fix what fails',
    'Find likely bugs in the files I changed today'
]

interface AgentChatProps {
    spaceId: string
    chat: AgentChatApi
    model: ModelChoiceApi
    files: FileItem[]
    folder: string | null
    canUseAgent: boolean
    onUndo: (runId: string) => void
    onReview: (checkpoint: RunCheckpoint, tools: AgentSession['tools']) => void
    onShare?: (checkpoint: RunCheckpoint, tools: AgentSession['tools']) => void
}

export function AgentChat({ spaceId, chat, model, files, folder, canUseAgent, onReview, onUndo, onShare }: AgentChatProps) {
    const [draft, setDraft] = useState('')
    const [scrolledUp, setScrolledUp] = useState(false)
    const [rulesInfo, setRulesInfo] = useState<ProjectRulesResult>({ count: 0, sources: [], promptBlock: '' })
    const composerRef = useRef<ComposerHandle>(null)

    useEffect(() => {
        let live = true
        void loadProjectRules(folder).then(res => { if (live) setRulesInfo(res) }).catch(() => {
            if (live) setRulesInfo({ count: 0, sources: [], promptBlock: '' })
        })
        return () => { live = false }
    }, [folder])
    const setupRef = useRef<HTMLButtonElement>(null)
    const threadRef = useRef<HTMLDivElement>(null)
    const stickToBottom = useRef(true)
    const activeEditorPath = useWorkspaceFolderStore(s => s.records[spaceId]?.activeFile ?? null)
    const setShowSettings = useAppStore(s => s.setShowSettings)
    const setSettingsTab = useAppStore(s => s.setSettingsTab)
    const chatRef = useRef(chat)
    chatRef.current = chat
    const folderRef = useRef(folder)
    folderRef.current = folder
    const pendingDraft = useUiStore(s => s.agentDraft)

    useEffect(() => {
        if (!pendingDraft) return
        setDraft(pendingDraft)
        useUiStore.getState().setAgentDraft(null)
        composerRef.current?.focus()
    }, [pendingDraft])

    useEffect(() => {
        const focus = () => requestAnimationFrame(() => { if (composerRef.current) composerRef.current.focus(); else setupRef.current?.focus() })
        const newChat = () => { chatRef.current.newChat(); focus() }
        const mention = (e: Event) => {
            const { path, name } = (e as CustomEvent<{ path: string; name: string }>).detail
            composerRef.current?.mention({ kind: 'file', label: name, detail: relativePath(path, folderRef.current), insert: `@[${name}](local://${path})` })
        }
        window.addEventListener(AGENT_EVENTS.focus, focus)
        window.addEventListener(AGENT_EVENTS.newChat, newChat)
        window.addEventListener(AGENT_MENTION_EVENT, mention)
        return () => {
            window.removeEventListener(AGENT_EVENTS.focus, focus)
            window.removeEventListener(AGENT_EVENTS.newChat, newChat)
            window.removeEventListener(AGENT_MENTION_EVENT, mention)
        }
    }, [])

    // Reset scroll lock when switching sessions.
    useEffect(() => {
        stickToBottom.current = true
        setScrolledUp(false)
    }, [chat.session?.id])

    // Follow new output unless the reader scrolled up.
    useLayoutEffect(() => {
        const el = threadRef.current
        if (el && stickToBottom.current) el.scrollTop = el.scrollHeight
    }, [chat.revision, chat.live, chat.outputs, chat.approval])

    const jumpToLatest = () => {
        stickToBottom.current = true
        setScrolledUp(false)
        const el = threadRef.current
        if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    }

    const mentionOptions = useCallback((query: string): MentionOption[] => {
        const q = query.toLowerCase()
        const allVirtuals: MentionOption[] = [
            { kind: 'context', label: 'problems', detail: 'Active editor, LSP & build diagnostics', insert: '@[problems](ctx://problems)', contextIcon: 'problems' },
            { kind: 'context', label: 'git', detail: 'Current branch status & working diff', insert: '@[git](ctx://git)', contextIcon: 'git' },
            { kind: 'context', label: 'terminal', detail: 'Recent integrated terminal output', insert: '@[terminal](ctx://terminal)', contextIcon: 'terminal' }
        ]
        const virtuals = allVirtuals.filter(opt => !q || opt.label.includes(q) || (opt.detail ?? '').toLowerCase().includes(q))

        const local = files
            .filter(f => f.type === 'file' && (!q || f.name.toLowerCase().includes(q) || relativePath(f.path, folder).toLowerCase().includes(q)))
            .slice(0, 8)
            .map(f => ({ kind: 'file' as const, label: f.name, detail: relativePath(f.path, folder), insert: `@[${f.name}](local://${f.path})` }))
        const shared = fileTransferService.getFiles()
            .filter(f => !q || f.name.toLowerCase().includes(q))
            .slice(0, 4)
            .map(f => ({ kind: 'file' as const, label: f.name, detail: 'Shared file', insert: `@[${f.name}](p2p://${f.id})` }))
        return [...virtuals, ...local, ...shared]
    }, [files, folder])

    const openModels = (tab: string) => { setSettingsTab(tab); setShowSettings(true) }

    if (!canUseAgent) {
        return <EmptyState icon={<Lock size={26} />} title="The agent is off for your role" description="Ask a workspace owner or admin to allow the agent for you." />
    }

    const submit = (text: string) => {
        if (!text.trim()) return
        void chat.send(text)
        setDraft('')
        stickToBottom.current = true
        setScrolledUp(false)
    }

    const session = chat.session
    const empty = !session || (session.items.length === 0 && !(session.archive?.length) && !chat.running)
    const activeFileName = activeEditorPath ? baseName(activeEditorPath) : null
    const activeFileRel = activeEditorPath ? relativePath(activeEditorPath, folder) : ''
    const activeFilePill = activeEditorPath && activeFileName ? (
        <button
            type="button"
            className="composer__file-pill"
            title={`Active file: ${activeFileRel} — click to mention`}
            onClick={() => composerRef.current?.mention({
                kind: 'file',
                label: activeFileName,
                detail: activeFileRel,
                insert: `@[${activeFileName}](local://${activeEditorPath})`
            })}
        >
            <FileCode2 size={11} aria-hidden />
            <span className="truncate">{activeFileName}</span>
        </button>
    ) : undefined

    return (
        <div className="agent-chat">
            <div className="agent-chat__stage">
                <div
                    ref={threadRef}
                    className="agent-chat__thread"
                    onScroll={e => {
                        const el = e.currentTarget
                        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48
                        stickToBottom.current = atBottom
                        setScrolledUp(prev => (prev === !atBottom ? prev : !atBottom))
                    }}
                >
                    {empty ? (
                        model.ready ? (
                            <div className="agent-chat__intro">
                                <p className="agent-chat__intro-title">What should we work on?</p>
                                <p className="agent-chat__intro-text">
                                    The agent can read and search {folder ? 'this project' : 'your files'}, edit code, run commands and tests, and look things up on the web.
                                     Type @ to attach a file.
                                </p>
                                <div className="agent-chat__examples">
                                    {EXAMPLES.map(example => (
                                        <button key={example} type="button" className="agent-chat__example" onClick={() => { setDraft(example); composerRef.current?.focus() }}>
                                            {example}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        ) : (
                            <EmptyState
                                title="Connect a model to start"
                                description={model.blockedReason || 'Download a local model, connect Ollama / LM Studio, or use a cloud API key.'}
                                actions={<Button ref={setupRef} variant="primary" icon={<SlidersHorizontal size={14} />} onClick={() => openModels('models')}>Set up AI</Button>}
                            />
                        )
                    ) : session && (
                        <div className="agent-chat__messages">
                            <Transcript session={session} workspace={folder} revision={chat.revision} outputs={chat.outputs} approval={chat.approval} />
                            {chat.running && <LiveTurnView turn={chat.live} working={!chat.approval} />}
                            <RunFooter session={session} folder={folder} running={chat.running} onUndo={onUndo} onContinue={chat.continueRun} onReview={onReview} onShare={onShare} />
                        </div>
                    )}
                </div>
                {scrolledUp && !empty && (
                    <button
                        type="button"
                        className={`agent-chat__jump ${chat.running ? 'is-live' : ''}`}
                        onClick={jumpToLatest}
                    >
                        <ArrowDown size={12} aria-hidden />
                        <span>Jump to latest</span>
                    </button>
                )}
            </div>

            {model.blockedReason && !empty && <p className="agent-chat__blocked">{model.blockedReason}</p>}
            {session && <PlanPanel session={session} running={chat.running} />}

            {(!empty || model.ready || chat.running) && <Composer
                ref={composerRef}
                value={draft}
                onChange={setDraft}
                onSubmit={submit}
                onStop={chat.stop}
                busy={chat.running}
                disabled={!model.ready && !chat.running}
                placeholder={model.ready ? 'Ask the agent to build, fix, explain or run something' : 'Connect a model to ask the agent'}
                mentionOptions={mentionOptions}
                contextPill={activeFilePill}
                footer={<div className="agent-chat__controls">
                    <ModelPicker model={model} />
                    <ModeMenu mode={chat.mode} onChange={chat.setMode} />
                    <button
                        type="button"
                        className={`composer__plan-toggle ${chat.planFirst ? 'is-active' : ''}`}
                        onClick={() => chat.setPlanFirst(!chat.planFirst)}
                        aria-pressed={chat.planFirst}
                        title={chat.planFirst ? 'Plan-before-edit active: agent presents a plan before changing files' : 'Toggle Plan-before-edit mode'}
                    >
                        <ListChecks size={12} aria-hidden />
                        <span>Plan</span>
                    </button>
                    {rulesInfo.count > 0 && (
                        <span
                            className="composer__rules-pill"
                            title={`Loaded project rules: ${rulesInfo.sources.join(', ')}`}
                        >
                            <BookOpen size={11} aria-hidden />
                            <span>{rulesInfo.count} {rulesInfo.count === 1 ? 'rule' : 'rules'}</span>
                        </span>
                    )}
                </div>}
                sendLabel="Send to agent"
            />}
        </div>
    )
}
