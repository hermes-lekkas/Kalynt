/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import { useState } from 'react'
import { Check } from 'lucide-react'
import { useAppStore } from '../../stores/appStore'
import type { AIProvider } from '../../services/aiService'
import { Badge, Button, confirmAction } from '../ui'

interface ApiKeyRowProps {
    provider: AIProvider
    name: string
    models: string
    placeholder: string
    consoleUrl: string
}

/** Add, replace or remove one provider's API key. Keys are checked before saving. */
export function ApiKeyRow({ provider, name, models, consoleUrl }: ApiKeyRowProps) {
    const { apiKeys, loadAPIKeys, removeAPIKey } = useAppStore()
    const hasKey = !!apiKeys[provider]
    const [editing, setEditing] = useState(false)
    const [checking, setChecking] = useState(false)
    const [error, setError] = useState<string | null>(null)

    const save = async () => {
        setChecking(true)
        setError(null)
        try {
            const result = await window.electronAPI?.ai?.importKey?.(provider)
            if (result?.canceled) return
            if (!result?.ok) throw new Error(result?.error || 'Open Kalynt Desktop to import your API key.')
            await loadAPIKeys()
            setEditing(false)
        } catch (e) {
            setError(e instanceof Error ? e.message : 'The API key could not be saved.')
        } finally { setChecking(false) }
    }

    const remove = async () => {
        const ok = await confirmAction({
            title: `Remove your ${name} key?`,
            message: `The agent won't be able to use ${name} models until you add a key again.`,
            confirmLabel: 'Remove key',
            danger: true
        })
        if (ok) {
            try { await removeAPIKey(provider) }
            catch (e) { setEditing(true); setError(e instanceof Error ? e.message : 'Could not remove the key.') }
        }
    }

    return (
        <div className="key-row">
            <div className="key-row__info">
                <div className="key-row__name">
                    {name}
                    {hasKey && <Badge tone="success" icon={<Check size={11} />}>Connected</Badge>}
                </div>
                <p className="key-row__models">{models}</p>
            </div>
            {editing ? (
                <div className="key-row__edit">
                    <p className="key-row__hint">Copy your API key to the clipboard, then import it into the vault.</p>
                    <div className="key-row__buttons">
                        <Button size="sm" variant="ghost" onClick={() => { setEditing(false); setError(null) }} disabled={checking}>Cancel</Button>
                        <Button size="sm" variant="primary" loading={checking} onClick={save}>
                            {checking ? 'Checking' : 'Import from clipboard'}
                        </Button>
                    </div>
                    {error ? <p className="key-row__error" role="alert">{error}</p> : (
                        <p className="key-row__hint">
                            Create a key in your <a href={consoleUrl} onClick={e => { e.preventDefault(); window.electronAPI?.shell?.openExternal?.(consoleUrl) }}>{name} console</a>.

                        </p>
                    )}
                </div>
            ) : (
                <div className="key-row__buttons">
                    {hasKey && <Button size="sm" variant="ghost" onClick={remove}>Remove</Button>}
                    <Button size="sm" onClick={() => setEditing(true)}>{hasKey ? 'Replace key' : 'Add key'}</Button>
                </div>
            )}
        </div>
    )
}
