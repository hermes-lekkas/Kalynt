/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import { useEffect, useState } from 'react'
import { AlertTriangle, ArrowDown, ArrowUp, Check, Copy, GitBranch, KeyRound, Lock, RefreshCw, ShieldCheck, Sparkles, Users, XCircle } from 'lucide-react'
import { useEditorStatusStore, type LineEnding } from '../../stores/editorStatusStore'
import { useDiagnosticsStore } from '../../stores/diagnosticsStore'
import { useAgentStatusStore } from '../../stores/agentStatusStore'
import { useLayoutStore } from '../../stores/layoutStore'
import { useUiStore } from '../../stores/uiStore'
import { useYDoc } from '../../hooks/useYjs'
import { roomOwner } from '../../services/secureRoomId'
import { p2pService } from '../../services/p2pService'
import { Badge, Button, Menu, Popover, RegionBoundary, StatusDot, useMenuAnchor } from '../ui'
import { ResourceMeter } from '../system/ResourceMeter'
import type { GitApi } from './git/useGit'
import type { RunnerApi } from './hooks/useRunner'
import { OPEN_PROBLEMS_EVENT } from './hooks/useIdeCommands'
import { LANGUAGE_OPTIONS, languageLabel } from './languages'

interface StatusBarProps {
    spaceId: string
    git: GitApi
    runner: RunnerApi
    hasFile: boolean
    canEdit?: boolean
    dirtyCount: number
    onGoToLine: () => void
    onChangeLanguage?: (language: string) => void
    onChangeEol?: (eol: LineEnding) => void
}

const AGENT_TEXT = {
    idle: 'Agent ready',
    thinking: 'Agent is thinking',
    working: 'Agent is working',
    'waiting-approval': 'Agent needs your approval',
    scanning: 'Agent is reviewing files'
} as const

function formatFingerprint(hex: string): string {
    return hex.replace(/(.{4})(?=.)/g, '$1 ').trim()
}

export function StatusBar({
    spaceId, git, runner, hasFile, canEdit = true, dirtyCount, onGoToLine, onChangeLanguage, onChangeEol
}: StatusBarProps) {
    const line = useEditorStatusStore(s => s.line)
    const column = useEditorStatusStore(s => s.column)
    const selectionLength = useEditorStatusStore(s => s.selectionLength)
    const language = useEditorStatusStore(s => s.language)
    const eol = useEditorStatusStore(s => s.eol)

    const activity = useAgentStatusStore(s => s.activity)
    const model = useAgentStatusStore(s => s.model)
    const step = useAgentStatusStore(s => s.step)

    const showSidePanel = useLayoutStore(s => s.showSidePanel)
    const showRightTab = useLayoutStore(s => s.showRightTab)
    const showBottomTab = useLayoutStore(s => s.showBottomTab)
    const tabSize = useLayoutStore(s => s.tabSize)
    const insertSpaces = useLayoutStore(s => s.insertSpaces)
    const setEditorPref = useLayoutStore(s => s.setEditorPref)

    const openCollaboration = useUiStore(s => s.openCollaboration)
    const { peerCount, encrypted, synced, authInfo } = useYDoc(spaceId)

    const diagnostics = useDiagnosticsStore(s => s.counts)
    const indentMenu = useMenuAnchor()
    const eolMenu = useMenuAnchor()
    const langMenu = useMenuAnchor()
    const securityPop = useMenuAnchor()
    const [localPeerId, setLocalPeerId] = useState<string | null>(null)
    const [rotatingKeys, setRotatingKeys] = useState(false)
    const [copiedOwner, setCopiedOwner] = useState(false)

    const ownerFingerprint = roomOwner(spaceId)
    const isPqActive = !!ownerFingerprint && authInfo.status === 'authenticated' && authInfo.suite === 0x0022
    const isRoomOwner = !!ownerFingerprint && !!localPeerId && localPeerId === ownerFingerprint

    useEffect(() => {
        if (!securityPop.open) return
        let live = true
        void window.electronAPI?.nativeVault?.identity?.()
            .then(id => { if (live && id?.peerId) setLocalPeerId(id.peerId) })
            .catch(() => undefined)
        return () => { live = false }
    }, [securityPop.open])

    const handleRotateKeys = async () => {
        setRotatingKeys(true)
        try {
            await p2pService.updateRoomKeys(spaceId)
        } finally {
            setRotatingKeys(false)
        }
    }

    const handleCopyOwner = () => {
        if (!ownerFingerprint) return
        void navigator.clipboard?.writeText(ownerFingerprint)
        setCopiedOwner(true)
        setTimeout(() => setCopiedOwner(false), 1600)
    }

    const agentText = activity === 'idle' && !model ? 'No model connected' : AGENT_TEXT[activity]

    const runState = runner.isDebugging ? { label: 'Debugging', tone: 'danger' as const, tab: 'debug' as const }
        : runner.isBuilding ? { label: 'Building', tone: 'warning' as const, tab: 'build' as const }
            : runner.isRunning ? { label: 'Running', tone: 'success' as const, tab: 'output' as const }
                : null

    const openProblems = () => window.dispatchEvent(new Event(OPEN_PROBLEMS_EVENT))

    return (
        <footer className="statusbar" aria-label="Status">
            <div className="statusbar__group statusbar__group--left">
                {git.isRepo && (
                    <button type="button" className="statusbar__item statusbar__branch" onClick={() => showSidePanel('git')} title={`Source control (${git.branch})`}>
                        <GitBranch size={12} aria-hidden />
                        <span className="mono truncate">{git.branch}</span>
                        {git.changes.length > 0 && <span className="statusbar__muted statusbar__hide-sm tabular-nums">{git.changes.length}</span>}
                        {git.ahead > 0 && <span className="statusbar__sync tabular-nums"><ArrowUp size={11} aria-hidden />{git.ahead}</span>}
                        {git.behind > 0 && <span className="statusbar__sync tabular-nums"><ArrowDown size={11} aria-hidden />{git.behind}</span>}
                    </button>
                )}
                <button
                    type="button"
                    className={`statusbar__item statusbar__diag tabular-nums ${diagnostics.errors > 0 ? 'is-danger' : diagnostics.warnings > 0 ? 'is-warning' : ''}`}
                    onClick={openProblems}
                    title={`${diagnostics.errors} error${diagnostics.errors === 1 ? '' : 's'}, ${diagnostics.warnings} warning${diagnostics.warnings === 1 ? '' : 's'} — Click to open Problems`}
                >
                    <span className="statusbar__diag-count"><XCircle size={11} aria-hidden />{diagnostics.errors}</span>
                    <span className="statusbar__diag-count"><AlertTriangle size={11} aria-hidden />{diagnostics.warnings}</span>
                </button>
                <button
                    type="button"
                    className={`statusbar__item statusbar__hide-md ${isPqActive ? 'statusbar__pq' : ''} ${authInfo.status === 'auth-failed' ? 'is-danger' : (authInfo.status === 'password-required' || authInfo.status === 'protocol-mismatch') ? 'is-warning' : ''}`}
                    onClick={ownerFingerprint ? securityPop.toggle : () => openCollaboration(peerCount ? 'members' : 'invite')}
                    aria-haspopup={ownerFingerprint ? 'dialog' : undefined}
                    aria-expanded={ownerFingerprint ? securityPop.open : undefined}
                    title={
                        authInfo.status === 'auth-failed'
                            ? (authInfo.reason || 'Incorrect room password')
                            : authInfo.status === 'password-required'
                                ? (authInfo.reason || 'This workspace requires a room password')
                                : authInfo.status === 'protocol-mismatch'
                                    ? (authInfo.reason || 'Incompatible Kalynt version in room')
                                    : isPqActive
                                        ? `Post-Quantum MLS (Epoch ${authInfo.epoch}) · ${peerCount} connected`
                                        : authInfo.status === 'authenticated'
                                            ? `End-to-end encrypted · ${peerCount} connected`
                                            : authInfo.status === 'key-configured' || encrypted
                                                ? 'Room key set · Waiting for peers'
                                                : 'Peer-to-peer sync'
                    }
                >
                    {authInfo.status === 'auth-failed' || authInfo.status === 'protocol-mismatch'
                        ? <AlertTriangle size={11} aria-hidden />
                        : isPqActive
                            ? <ShieldCheck size={12} aria-hidden />
                            : (encrypted || authInfo.status === 'password-required' || authInfo.status === 'key-configured' || authInfo.status === 'authenticated')
                                ? <Lock size={11} aria-hidden />
                                : <Users size={12} aria-hidden />}
                    <span>
                        {authInfo.status === 'auth-failed'
                            ? 'Password mismatch'
                            : authInfo.status === 'password-required'
                                ? 'Password required'
                                : authInfo.status === 'protocol-mismatch'
                                    ? 'Version mismatch'
                                    : isPqActive
                                        ? `PQ-MLS · E${authInfo.epoch}${peerCount > 0 ? ` · ${peerCount}` : ''}`
                                        : peerCount > 0
                                            ? `${peerCount} ${peerCount === 1 ? 'peer' : 'peers'}`
                                            : (authInfo.status === 'key-configured' || encrypted)
                                                ? 'Key set · Waiting'
                                                : synced ? 'Only you' : 'Connecting'}
                    </span>
                </button>
                {ownerFingerprint && (
                    <Popover
                        open={securityPop.open}
                        anchor={securityPop.anchor}
                        onClose={securityPop.close}
                        placement="top-start"
                        width={336}
                        ariaLabel="Post-Quantum room security"
                    >
                        <div className="pq-shield">
                            <div className="pq-shield__head">
                                <span className="pq-shield__title">
                                    <ShieldCheck size={15} aria-hidden />
                                    Post-Quantum Security
                                </span>
                                <Badge tone={isPqActive ? 'success' : authInfo.status === 'auth-failed' ? 'danger' : 'neutral'}>
                                    {isPqActive ? `Epoch ${authInfo.epoch}` : authInfo.status}
                                </Badge>
                            </div>
                            <dl className="pq-shield__specs">
                                <div>
                                    <dt>Cipher suite</dt>
                                    <dd className="mono">0x0022 · ML-KEM-1024 / AES-256-GCM</dd>
                                </div>
                                <div>
                                    <dt>Signatures</dt>
                                    <dd className="mono">Ed25519 + ML-DSA-87 · SHA-384</dd>
                                </div>
                                <div>
                                    <dt>Trust root</dt>
                                    <dd className="mono">SLH-DSA-SHAKE-256s · Pinned</dd>
                                </div>
                                <div>
                                    <dt>Room owner</dt>
                                    <dd className="pq-shield__fp">
                                        <code className="mono">{formatFingerprint(ownerFingerprint)}</code>
                                        <button
                                            type="button"
                                            className="pq-shield__copy"
                                            onClick={handleCopyOwner}
                                            title="Copy owner fingerprint"
                                            aria-label="Copy owner fingerprint"
                                        >
                                            {copiedOwner ? <Check size={12} /> : <Copy size={12} />}
                                        </button>
                                    </dd>
                                </div>
                            </dl>
                            <div className="pq-shield__actions">
                                {isRoomOwner && isPqActive && (
                                    <Button
                                        size="sm"
                                        variant="secondary"
                                        loading={rotatingKeys}
                                        icon={<RefreshCw size={12} />}
                                        onClick={() => { void handleRotateKeys() }}
                                    >
                                        Rotate keys
                                    </Button>
                                )}
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    icon={<KeyRound size={12} />}
                                    onClick={() => {
                                        securityPop.close()
                                        openCollaboration(peerCount ? 'members' : 'invite')
                                    }}
                                >
                                    {peerCount ? 'Manage peers' : 'Invite peer'}
                                </Button>
                            </div>
                        </div>
                    </Popover>
                )}
                {runState && (
                    <button type="button" className="statusbar__item" onClick={() => showBottomTab(runState.tab)}>
                        <StatusDot tone={runState.tone} pulse />
                        <span>{runState.label}</span>
                    </button>
                )}
                {dirtyCount > 0 && (
                    <span className="statusbar__item statusbar__static statusbar__hide-sm tabular-nums" title="Files with unsaved changes">
                        <AlertTriangle size={11} aria-hidden /> {dirtyCount} unsaved
                    </span>
                )}
            </div>

            <div className="statusbar__group statusbar__group--right">
                {hasFile && (
                    <>
                        <button type="button" className="statusbar__item tabular-nums" onClick={onGoToLine} title="Go to line">
                            Ln {line}, Col {column}{selectionLength > 0 ? ` (${selectionLength} sel)` : ''}
                        </button>
                        <button
                            type="button"
                            className="statusbar__item statusbar__hide-sm tabular-nums"
                            onClick={indentMenu.toggle}
                            aria-haspopup="menu"
                            aria-expanded={indentMenu.open}
                            title="Select indentation"
                        >
                            {insertSpaces ? `Spaces: ${tabSize}` : `Tab Size: ${tabSize}`}
                        </button>
                        <Menu
                            open={indentMenu.open}
                            anchor={indentMenu.anchor}
                            onClose={indentMenu.close}
                            placement="top-end"
                            width={180}
                            ariaLabel="Indentation"
                            items={[
                                { heading: 'Indent using' },
                                { label: 'Spaces', checked: insertSpaces, onSelect: () => setEditorPref({ insertSpaces: true }) },
                                { label: 'Tabs', checked: !insertSpaces, onSelect: () => setEditorPref({ insertSpaces: false }) },
                                'separator',
                                { heading: 'Tab size' },
                                { label: '2 spaces', checked: tabSize === 2, onSelect: () => setEditorPref({ tabSize: 2 }) },
                                { label: '4 spaces', checked: tabSize === 4, onSelect: () => setEditorPref({ tabSize: 4 }) },
                                { label: '8 spaces', checked: tabSize === 8, onSelect: () => setEditorPref({ tabSize: 8 }) }
                            ]}
                        />
                        <button
                            type="button"
                            className="statusbar__item statusbar__hide-md"
                            onClick={eolMenu.toggle}
                            disabled={!canEdit}
                            aria-haspopup="menu"
                            aria-expanded={eolMenu.open}
                            title="Select end of line sequence"
                        >
                            {eol}
                        </button>
                        <Menu
                            open={eolMenu.open}
                            anchor={eolMenu.anchor}
                            onClose={eolMenu.close}
                            placement="top-end"
                            width={160}
                            ariaLabel="End of line sequence"
                            items={[
                                { label: 'LF', hint: 'Unix / macOS', checked: eol === 'LF', onSelect: () => onChangeEol?.('LF') },
                                { label: 'CRLF', hint: 'Windows', checked: eol === 'CRLF', onSelect: () => onChangeEol?.('CRLF') }
                            ]}
                        />
                        {language && (
                            <>
                                <button
                                    type="button"
                                    className="statusbar__item"
                                    onClick={langMenu.toggle}
                                    aria-haspopup="menu"
                                    aria-expanded={langMenu.open}
                                    title="Select language mode"
                                >
                                    {languageLabel(language)}
                                </button>
                                <Menu
                                    open={langMenu.open}
                                    anchor={langMenu.anchor}
                                    onClose={langMenu.close}
                                    placement="top-end"
                                    width={200}
                                    ariaLabel="Language mode"
                                    items={LANGUAGE_OPTIONS.map(opt => ({
                                        label: opt.label,
                                        checked: opt.id === language,
                                        onSelect: () => onChangeLanguage?.(opt.id)
                                    }))}
                                />
                            </>
                        )}
                    </>
                )}
                <button
                    type="button"
                    className={`statusbar__item statusbar__agent ${activity !== 'idle' ? 'is-busy' : ''} ${activity === 'waiting-approval' ? 'is-waiting' : ''}`}
                    onClick={() => showRightTab('agent')}
                    title={model ? `${agentText} with ${model}` : agentText}
                >
                    <Sparkles size={12} aria-hidden />
                    <span className="truncate">{agentText}{step ? ` (${step.current}/${step.max})` : ''}</span>
                </button>
                <RegionBoundary name="Resources" compact>
                    <ResourceMeter />
                </RegionBoundary>
            </div>
        </footer>
    )
}
