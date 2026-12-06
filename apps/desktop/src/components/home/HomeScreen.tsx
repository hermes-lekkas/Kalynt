/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import { useMemo, useState } from 'react'
import { ChevronRight, Cpu, FolderOpen, GitBranch, HardDrive, LogIn, Plus, ShieldCheck } from 'lucide-react'
import { useAppStore } from '../../stores/appStore'
import { useUiStore } from '../../stores/uiStore'
import { useWorkspaceFolderStore } from '../../stores/workspaceFolderStore'
import { Button, SearchInput } from '../ui'
import { WorkspaceList } from './WorkspaceList'
import { MachineSummary } from './MachineSummary'
import { NewWorkspaceDialog } from './NewWorkspaceDialog'
import { CloneDialog } from './CloneDialog'
import { isBrowserMode, openFolderAsWorkspace } from './workspaceActions'
import '../../services/extensions/monacoThemeBridge'
import './home.css'
import { LOGO_URL } from '../shell/brand'

export function HomeScreen() {
    const spaces = useAppStore(s => s.spaces)
    const records = useWorkspaceFolderStore(s => s.records)
    const openCollaboration = useUiStore(s => s.openCollaboration)
    const [query, setQuery] = useState('')
    const [dialog, setDialog] = useState<'new' | 'clone' | null>(null)
    const browserMode = isBrowserMode()

    const sorted = useMemo(() => {
        const q = query.trim().toLowerCase()
        const list = [...spaces].sort((a, b) =>
            (records[b.id]?.lastOpened || b.createdAt) - (records[a.id]?.lastOpened || a.createdAt))
        return q ? list.filter(s => s.name.toLowerCase().includes(q) || records[s.id]?.folder?.toLowerCase().includes(q)) : list
    }, [spaces, records, query])

    return (
        <div className="home">
            <div className="home__inner">
                <header className="home__header">
                    <div className="home__brand">
                        <img src={LOGO_URL} alt="" width={24} height={24} />
                        <span>Kalynt</span>
                        <span className="home__version" title="Kalynt v3.0 Post-Quantum Release">v3.0</span>
                        <span className="home__trust-pill">
                            <ShieldCheck size={12} aria-hidden />
                            Post-Quantum
                        </span>
                    </div>
                    <h1 className="home__title">{spaces.length === 0 ? 'Open a project' : 'Workspaces'}</h1>
                    {spaces.length === 0 && (
                        <p className="home__lede">
                            Work with your local files, connect a model when you need it, and invite a teammate over post-quantum encrypted rooms.
                        </p>
                    )}
                    <div className="home__actions">
                        <Button
                            variant={browserMode ? 'secondary' : 'primary'}
                            icon={<FolderOpen size={15} />}
                            disabled={browserMode}
                            title={browserMode ? 'Requires the desktop app' : undefined}
                            onClick={() => openFolderAsWorkspace()}
                        >
                            Open folder
                        </Button>
                        <Button icon={<LogIn size={15} />} onClick={() => openCollaboration('join')}>Join session</Button>
                        <Button variant={browserMode ? 'primary' : 'ghost'} icon={<Plus size={15} />} onClick={() => setDialog('new')}>New workspace</Button>
                        <Button
                            variant="ghost"
                            icon={<GitBranch size={15} />}
                            disabled={browserMode}
                            title={browserMode ? 'Requires the desktop app' : undefined}
                            onClick={() => setDialog('clone')}
                        >
                            Clone repository
                        </Button>

                    </div>
                    {browserMode && (
                        <p className="home__browser-note" role="status">
                            Browser preview mode: opening local folders and cloning repositories require the desktop app. Create a workspace to try tasks and collaboration here.
                        </p>
                    )}
                </header>

                {spaces.length === 0 && (
                    <section className="home__pillars" aria-label="Capabilities">
                        <div className="home__pillar">
                            <span className="home__pillar-icon"><HardDrive size={15} aria-hidden /></span>
                            <h3>Local-first workspace</h3>
                            <p>Your code, Git history, and terminal stay on disk with native Rust indexing and instant search.</p>
                        </div>
                        <div className="home__pillar">
                            <span className="home__pillar-icon"><ShieldCheck size={15} aria-hidden /></span>
                            <h3>Post-Quantum P2P</h3>
                            <p>Peer-to-peer rooms protected by OpenMLS ML-KEM-1024, ML-DSA-87 identities, and AES-256-GCM-SIV vaults.</p>
                        </div>
                        <div className="home__pillar">
                            <span className="home__pillar-icon"><Cpu size={15} aria-hidden /></span>
                            <h3>Local &amp; cloud AI</h3>
                            <p>Run GGUF models offline with GPU acceleration or connect your own provider keys whenever you want.</p>
                        </div>
                    </section>
                )}

                {spaces.length > 0 && (
                    <section className="home__section" aria-labelledby="home-recent">
                        <div className="home__section-head">
                            <h2 id="home-recent">Recent</h2>
                            {spaces.length > 4 && (
                                <div className="home__search">
                                    <SearchInput size="sm" value={query} onChange={setQuery} placeholder="Filter by name or folder" aria-label="Filter workspaces" />
                                </div>
                            )}
                        </div>
                        <WorkspaceList spaces={sorted} query={query} />
                    </section>
                )}

                <details className="home__machine">
                    <summary>
                        <ChevronRight size={14} className="home__machine-chevron" aria-hidden />
                        <span>Models and runtimes on this machine</span>
                    </summary>
                    <MachineSummary />
                </details>
            </div>

            <NewWorkspaceDialog open={dialog === 'new'} onClose={() => setDialog(null)} />
            <CloneDialog open={dialog === 'clone'} onClose={() => setDialog(null)} />
        </div>
    )
}
