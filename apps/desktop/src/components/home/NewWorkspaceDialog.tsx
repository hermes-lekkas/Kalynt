/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import { useEffect, useRef, useState } from 'react'
import { FolderOpen } from 'lucide-react'
import { Button, Dialog, Field, TextInput } from '../ui'
import { folderName } from '../../stores/workspaceFolderStore'
import { createWorkspace, isBrowserMode, pickFolder } from './workspaceActions'

interface Props {
    open: boolean
    onClose: () => void
}

export function NewWorkspaceDialog({ open, onClose }: Props) {
    const [name, setName] = useState('')
    const [folder, setFolder] = useState<string | null>(null)
    const [passphrase, setPassphrase] = useState('')
    const [creating, setCreating] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const nameRef = useRef<HTMLInputElement>(null)
    const browserMode = isBrowserMode()

    useEffect(() => {
        if (!open) return
        setName('')
        setFolder(null)
        setPassphrase('')
        setError(null)
    }, [open])

    const choose = async () => {
        const picked = await pickFolder()
        if (!picked) return
        setFolder(picked)
        if (!name.trim()) setName(folderName(picked))
    }

    const submit = async () => {
        if (creating) return
        if (!name.trim()) {
            setError('Give the workspace a name.')
            nameRef.current?.focus()
            return
        }
        setCreating(true)
        try {
            await createWorkspace(name, folder, passphrase || undefined)
            setPassphrase('')
            onClose()
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Workspace creation failed.')
        } finally {
            setCreating(false)
        }
    }

    return (
        <Dialog
            open={open}
            onClose={onClose}
            title="New workspace"
            description="You can choose a folder now or later from the explorer."
            size="md"
            initialFocus={nameRef}
            footer={
                <>
                    <Button variant="ghost" onClick={onClose}>Cancel</Button>
                    <Button variant="primary" loading={creating} onClick={submit}>Create workspace</Button>
                </>
            }
        >
            <Field label="Name" error={error}>
                {id => (
                    <TextInput
                        id={id}
                        ref={nameRef}
                        value={name}
                        invalid={!!error}
                        placeholder="e.g. Payments API"
                        onChange={e => { setName(e.target.value); setError(null) }}
                        onKeyDown={e => { if (e.key === 'Enter') submit() }}
                    />
                )}
            </Field>
            {!browserMode && <Field label="Room password" hint="Optional. Share this password separately with invited members.">
                {id => <TextInput id={id} type="password" autoComplete="new-password" value={passphrase}
                    onChange={event => setPassphrase(event.target.value)} />}
            </Field>}
            <Field label="Folder" hint={folder ? undefined : browserMode ? 'Requires the desktop app. You can still create a workspace without a local folder.' : 'Optional. Kalynt opens files, runs code and indexes for the agent inside this folder.'}>
                {id => (
                    <div className="home-folder-pick">
                        <TextInput id={id} readOnly mono value={folder ?? ''} placeholder={browserMode ? 'Requires the desktop app' : 'No folder chosen'} />
                        <Button
                            icon={<FolderOpen size={15} />}
                            disabled={browserMode}
                            title={browserMode ? 'Requires the desktop app' : undefined}
                            onClick={choose}
                        >
                            {folder ? 'Change' : 'Choose…'}
                        </Button>
                    </div>
                )}
            </Field>
        </Dialog>
    )
}
