/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Right-hand panel: the coding agent (chat and workspace review) and the
 * team chat. A thin violet-to-magenta wire runs along its top edge while the
 * agent is working; it is the only ambient motion in the app.
 */
import { useEffect, useRef, useState } from 'react'
import { MessageSquarePlus, Users } from 'lucide-react'
import type { Space } from '../../stores/appStore'
import type { FileItem } from '../../types/ide'
import { useLayoutStore } from '../../stores/layoutStore'
import { useAgentStatusStore } from '../../stores/agentStatusStore'
import { useUiStore } from '../../stores/uiStore'
import { IconButton, RegionBoundary, Tabs } from '../ui'
import { TAG_CLICK_EVENT } from './chat/Markdown'
import { AGENT_EVENTS } from '../ide/hooks/useIdeCommands'
import { AGENT_MENTION_EVENT } from '../ide/explorer/FileExplorer'
import { useModelChoice } from './chat/useModelChoice'
import { useAgentChat } from './chat/useAgentChat'
import { AgentChat } from './chat/AgentChat'
import { ChatHistory } from './chat/ChatHistory'
import { WorkspaceReview } from './review/WorkspaceReview'
import { useTeamChat } from './team/useTeamChat'
import { TeamChat } from './team/TeamChat'
import { useAppStore } from '../../stores/appStore'
import { useNotificationStore } from '../../stores/notificationStore'
import { isSameOrInside, relativePath, resolvePath, samePath } from '../../services/agent/tools/paths'
import { confirmAction } from '../ui'
import { runCommands, type RunReviewData } from './review/RunReview'
import './agent.css'

interface AgentPanelProps {
    space: Space
    folder: string | null
    files: FileItem[]
    dirtyPaths: string[]
    canUseAgent: boolean
    visible: boolean
    branch?: string
    onOpenFolder: () => void
    onOpenReference: (path: string) => Promise<void>
    onReview: (checkpoint: RunReviewData['checkpoint'], tools: RunReviewData['tools']) => void
}

type PanelTab = 'agent' | 'review' | 'team'

export function AgentPanel({ space, folder, files, dirtyPaths, canUseAgent, visible, branch, onOpenFolder, onOpenReference, onReview }: AgentPanelProps) {
    const rightTab = useLayoutStore(s => s.rightTab)
    const setRightTab = useLayoutStore(s => s.setRightTab)
    const activity = useAgentStatusStore(s => s.activity)
    const openCollaboration = useUiStore(s => s.openCollaboration)
    const [agentView, setAgentView] = useState<'chat' | 'review'>('chat')
    const model = useModelChoice()
    const chat = useAgentChat(space.id, folder, model)
    const team = useTeamChat(space.id, visible && rightTab === 'team')
    const teamRef = useRef(team)
    teamRef.current = team
    const currentFolder = useRef(folder)
    currentFolder.current = folder
    const notify = useNotificationStore(s => s.addNotification)
    const unsaved = useRef(dirtyPaths)
    unsaved.current = dirtyPaths

    const undoRun = (runId: string) => {
        const checkpoint = chat.session?.checkpoints.find(run => run.runId === runId)
        if (!checkpoint) return
        if (Object.keys(checkpoint.files).some(path => unsaved.current.some(dirty => samePath(path, dirty)))) {
            notify('Save or discard unsaved edits to the affected files before undoing this run.', 'warning')
            return
        }
        void chat.undoRun(runId)
    }

    const shareRun = async (checkpoint: RunReviewData['checkpoint'], tools: RunReviewData['tools']) => {
        if (!folder || !team.canChat) return
        const paths = Object.keys(checkpoint.files)
            .filter(file => isSameOrInside(folder, file))
            .map(file => relativePath(folder, file))
            .filter(file => file !== '.' && !/[\r\n]/.test(file))
        const commands = runCommands({ checkpoint, tools })
        const completed = commands.filter(command => !command.running && !command.timedOut && command.exitCode === 0).length
        const lines = [
            `Agent review · ${paths.length} project ${paths.length === 1 ? 'file' : 'files'}`,
            branch ? `Branch ${branch}` : '',
            commands.length ? `${completed} of ${commands.length} recorded commands exited successfully.`
                : checkpoint.toolIds ? 'No commands ran.' : 'Command history unavailable.'
        ].filter(Boolean)
        const publishedPath = (path: string) => {
            const label = path.replace(/[[\]]/g, '')
            const encoded = encodeURIComponent(path).replace(/\(/g, '%28').replace(/\)/g, '%29')
            return `@[${label || 'File'}](workspace://${encoded})`
        }
        const ok = await confirmAction({
            title: `Share review with ${space.name}`,
            message: <pre className="run-share-preview">{[...lines, ...paths].join('\n')}</pre>,
            confirmLabel: 'Post to Team'
        })
        if (!ok || useAppStore.getState().currentSpace?.id !== space.id || currentFolder.current !== folder || !teamRef.current.canChat) return
        try {
            await teamRef.current.send([...lines, ...paths.map(publishedPath)].join('\n'))
            useLayoutStore.getState().showRightTab('team')
        } catch {
            notify('Could not post the review summary. Try again.', 'error')
        }
    }

    // File mentions in either chat open the file (or the shared-files view).
    useEffect(() => {
        const onTag = (e: Event) => {
            const { type, path } = (e as CustomEvent<{ type: string; path: string }>).detail
            if (type === 'local') window.dispatchEvent(new CustomEvent('kalynt-open-file', { detail: { path } }))
            else if (type === 'workspace') {
                let relative: string
                try { relative = decodeURIComponent(path) } catch { return }
                if (!relative || /^(?:[\\/]|[A-Za-z]:)/.test(relative) || relative.split(/[\\/]/).includes('..')) return
                if (!folder) {
                    useLayoutStore.getState().showSidePanel('files')
                    notify('Open your project folder, then try the file link again.', 'info')
                    return
                }
                const target = resolvePath(folder, relative)
                if (!isSameOrInside(folder, target)) return
                void onOpenReference(target)
            }
            else if (type === 'p2p') useLayoutStore.getState().setMainView('files')
        }
        // Anything aimed at the agent chat brings it into view first.
        const toChat = () => { useLayoutStore.getState().showRightTab('agent'); setAgentView('chat') }
        const chatEvents = [AGENT_EVENTS.focus, AGENT_EVENTS.newChat, AGENT_MENTION_EVENT]
        window.addEventListener(TAG_CLICK_EVENT, onTag)
        chatEvents.forEach(name => window.addEventListener(name, toChat))
        return () => {
            window.removeEventListener(TAG_CLICK_EVENT, onTag)
            chatEvents.forEach(name => window.removeEventListener(name, toChat))
        }
    }, [folder, notify, onOpenReference])

    const activeTab: PanelTab = rightTab === 'team' ? 'team' : agentView === 'review' ? 'review' : 'agent'
    const selectTab = (tab: PanelTab) => {
        if (tab === 'team') {
            setRightTab('team')
        } else {
            setRightTab('agent')
            setAgentView(tab === 'review' ? 'review' : 'chat')
        }
    }
    const working = activity !== 'idle'

    return (
        <div className="agent-panel">
            <header className="agent-panel__head">
                <Tabs
                    ariaLabel="Agent, review and team"
                    value={activeTab}
                    onChange={selectTab}
                    items={[
                        { id: 'agent', label: 'Agent' },
                        { id: 'review', label: 'Review code' },
                        { id: 'team', label: 'Team', badge: team.unread > 0 ? team.unread : undefined }
                    ]}
                />
                <div className="agent-panel__actions">
                    {activeTab === 'agent' && (
                        <>
                            <ChatHistory chat={chat} />
                            <IconButton size="sm" label="New conversation" icon={<MessageSquarePlus size={14} />} onClick={chat.newChat} disabled={chat.running} />
                        </>
                    )}
                    {activeTab === 'team' && (
                        <IconButton size="sm" label="Members and invites" icon={<Users size={14} />} onClick={() => openCollaboration('members')} />
                    )}
                </div>
                <span className={`agent-wire ${working ? 'is-live' : ''}`} aria-hidden />
            </header>

            <div className="agent-panel__body">
                <div className="agent-panel__view" hidden={activeTab !== 'agent'}>
                    <RegionBoundary name="Agent chat">
                        <AgentChat spaceId={space.id} chat={chat} model={model} files={files} folder={folder} canUseAgent={canUseAgent} onReview={onReview} onUndo={undoRun} onShare={folder && team.canChat ? shareRun : undefined} />
                    </RegionBoundary>
                </div>
                <div className="agent-panel__view" hidden={activeTab !== 'review'}>
                    <RegionBoundary name="Code review">
                        <WorkspaceReview folder={folder} model={model} />
                    </RegionBoundary>
                </div>
                <div className="agent-panel__view" hidden={activeTab !== 'team'}>
                    <RegionBoundary name="Team chat">
                        <TeamChat team={team} files={files} folder={folder} onOpenFolder={onOpenFolder} />
                    </RegionBoundary>
                </div>
            </div>
        </div>
    )
}
