/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import { useMemo, useState } from 'react'
import { FolderOpen, GitBranch, LogIn, Plus } from 'lucide-react'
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
                    <div className="home__brand"><img src={LOGO_URL} alt="" width={24} height={24} /> Kalynt</div>
                    <h1 className="home__title">{spaces.length === 0 ? 'Open a project' : 'Workspaces'}</h1>
                    {spaces.length === 0 && (
                        <p className="home__lede">
                            Work with your local files, connect a model when you need it, and invite a teammate from the workspace.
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
                    <summary>Models and runtimes on this machine</summary>
                    <MachineSummary />
                </details>
            </div>

            <NewWorkspaceDialog open={dialog === 'new'} onClose={() => setDialog(null)} />
            <CloneDialog open={dialog === 'clone'} onClose={() => setDialog(null)} />
        </div>
    )
}
