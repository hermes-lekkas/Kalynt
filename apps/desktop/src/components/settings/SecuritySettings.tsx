/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import { useEffect, useState } from 'react'
import { Check, Copy, Eye, EyeOff, KeyRound, Lock, RefreshCw, ShieldCheck } from 'lucide-react'
import { useAppStore } from '../../stores/appStore'
import { roomOwner } from '../../services/secureRoomId'
import { p2pService } from '../../services/p2pService'
import { Badge, Button, Field, IconButton, TextInput } from '../ui'
import { SavedNote, SettingsPage, SettingsSection } from './parts'

function formatFingerprint(hex: string): string {
    return hex.replace(/(.{4})(?=.)/g, '$1 ').trim()
}

function FingerprintBox({ value, label }: { value: string; label: string }) {
    const [copied, setCopied] = useState(false)
    const copy = () => {
        void navigator.clipboard?.writeText(value)
        setCopied(true)
        setTimeout(() => setCopied(false), 1600)
    }
    return (
        <div className="sec-fp">
            <code className="sec-fp__code">{formatFingerprint(value)}</code>
            <IconButton
                size="sm"
                label={copied ? `${label} copied` : `Copy ${label}`}
                icon={copied ? <Check size={13} /> : <Copy size={13} />}
                onClick={copy}
            />
        </div>
    )
}

function WorkspaceEncryption({ spaceId, spaceName, peer }: { spaceId: string; spaceName: string; peer?: string }) {
    const owner = roomOwner(spaceId)
    const [auth, setAuth] = useState(() => p2pService.getRoomAuthInfo(spaceId))
    const [error, setError] = useState('')
    const [busy, setBusy] = useState(false)
    useEffect(() => p2pService.addRoomListener(spaceId, { onAuthChange: setAuth }), [spaceId])
    const active = auth.status === 'authenticated'
    const rotate = async () => {
        setBusy(true)
        setError('')
        try { await p2pService.updateRoomKeys(spaceId) }
        catch (e) { setError(e instanceof Error ? e.message : 'Key rotation failed') }
        finally { setBusy(false) }
    }
    return <SettingsSection title={spaceName} description={owner ? 'Post-quantum OpenMLS room' : 'Local workspace'}
        actions={<Badge tone={active ? 'success' : 'neutral'}>{active ? `Active · Epoch ${auth.epoch}` : owner ? 'Offline' : 'Local'}</Badge>}>
        {owner ? <div className="sec-card">
            <dl className="sec-specs">
                <div>
                    <dt>Protocol</dt>
                    <dd className="mono">{active && auth.suite === 0x0022 ? 'OpenMLS RFC 9420 · Suite 0x0022' : 'Pending MLS handshake'}</dd>
                </div>
                <div>
                    <dt>Primitives</dt>
                    <dd className="mono">ML-KEM-1024 · AES-256-GCM · SHA-384 · ML-DSA-87</dd>
                </div>
            </dl>
            <div className="sec-card__field">
                <span className="sec-card__label">Genesis owner fingerprint</span>
                <FingerprintBox value={owner} label="owner fingerprint" />
            </div>
            {!active && auth.reason && <p className="set-note">{auth.reason}</p>}
            {peer === owner && active && (
                <div className="sec-card__actions">
                    <Button size="sm" variant="secondary" icon={<RefreshCw size={13} />} disabled={busy} loading={busy} onClick={rotate}>
                        Rotate room keys
                    </Button>
                </div>
            )}
            {error && <p className="k-field__error" role="alert">{error}</p>}
        </div> : <p className="set-note">Your documents stay local here. Create a fresh v3 room to invite collaborators over Post-Quantum MLS.</p>}
    </SettingsSection>
}

function GithubToken() {
    const [token, setToken] = useState('')
    const [stored, setStored] = useState(false)
    const [visible, setVisible] = useState(false)
    const [busy, setBusy] = useState(false)
    const [saved, setSaved] = useState(false)
    const [error, setError] = useState<string | null>(null)

    useEffect(() => {
        let live = true
        window.electronAPI?.safeStorage?.hasKey?.('github-update-token')
            .then((r: { success?: boolean; hasKey?: boolean }) => {
                if (live && r?.success && r.hasKey) {
                    setStored(true)
                }
            })
            .catch(() => undefined)
        return () => { live = false }
    }, [])

    const save = async () => {
        if (!token.trim()) return
        setBusy(true)
        setError(null)
        try {
            const r = await window.electronAPI?.safeStorage?.set({ key: 'github-update-token', value: token.trim() })
            if (r?.success) {
                await window.electronAPI?.update?.configureToken(token.trim())
                setToken('')
                setStored(true)
                setSaved(true)
                setTimeout(() => setSaved(false), 1800)
            } else {
                setError(r?.error || 'Could not save the GitHub token to your system keychain.')
            }
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e))
        } finally {
            setBusy(false)
        }
    }

    const remove = async () => {
        setBusy(true)
        setError(null)
        try {
            await window.electronAPI?.safeStorage?.delete('github-update-token')
            await window.electronAPI?.update?.configureToken('')
            setToken('')
            setStored(false)
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e))
        } finally {
            setBusy(false)
        }
    }

    return (
        <SettingsSection
            title="GitHub access token"
            description="Optional. Used to clone, pull and push private repositories over HTTPS, and to download updates from private release feeds. Stored in your system keychain."
            actions={stored ? <Badge tone="success">Saved</Badge> : undefined}
        >
            <Field label="Token" error={error}>
                {id => (
                    <div className="set-inline">
                        <TextInput
                            id={id}
                            mono
                            type={visible ? 'text' : 'password'}
                            value={token}
                            aria-label="GitHub personal access token"
                            placeholder={stored ? 'Saved in keychain — enter a new token to replace' : 'ghp_…'}
                            onChange={e => setToken(e.target.value)}
                            trailing={<IconButton size="sm" label={visible ? 'Hide token' : 'Show token'} icon={visible ? <EyeOff size={13} /> : <Eye size={13} />} onClick={() => setVisible(v => !v)} />}
                        />
                        <Button variant="primary" loading={busy} onClick={save} disabled={!token.trim()}>Save token</Button>
                        {stored && <Button variant="ghost" onClick={remove} disabled={busy}>Remove</Button>}
                        <SavedNote show={saved} />
                    </div>
                )}
            </Field>
        </SettingsSection>
    )
}

function VaultSettings({ onChange }: { onChange: () => void }) {
    const api = window.electronAPI?.nativeVault
    const [status, setStatus] = useState<Awaited<ReturnType<NonNullable<typeof api>['status']>>>()
    const [passphrase, setPassphrase] = useState('')
    const [confirmation, setConfirmation] = useState('')
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    useEffect(() => { void api?.status().then(setStatus).catch(() => setError('Native vault unavailable')) }, [api])
    if (!api) return null
    const locked = status?.wrapMode === 'passphrase' && !status.unlocked
    const apply = async (lock = false) => {
        setBusy(true)
        setError('')
        try {
            if (lock) await api.lock()
            else {
                const r = await api.passphrase(passphrase, locked ? 'unlock' : 'set')
                if (!r.success) throw new Error(r.error || 'Vault operation failed')
            }
            setPassphrase('')
            setConfirmation('')
            setStatus(await api.status())
            onChange()
        } catch (e) { setError(e instanceof Error ? e.message : 'Vault operation failed') }
        finally { setBusy(false) }
    }
    const description = status?.wrapMode === 'passphrase'
        ? `AES-256-GCM-SIV · Argon2id · ${locked ? 'Locked' : 'Unlocked'}`
        : status?.exists ? 'AES-256-GCM-SIV · OS keychain' : 'Initialize the local credential vault'
    return (
        <SettingsSection
            title="Local vault"
            description={description}
            actions={<Badge tone={locked ? 'warning' : status?.exists ? 'success' : 'neutral'}>
                <Lock size={11} aria-hidden /> {locked ? 'Locked' : status?.exists ? 'Unlocked' : 'Not initialized'}
            </Badge>}
        >
            <div className="sec-card">
                <Field label={locked ? 'Vault passphrase' : 'New vault passphrase'} error={error || undefined}>
                    {id => <TextInput id={id} type="password" autoComplete={locked ? 'current-password' : 'new-password'}
                        value={passphrase} onChange={e => setPassphrase(e.target.value)} />}
                </Field>
                {!locked && <Field label="Confirm passphrase">{id => <TextInput id={id} type="password"
                    autoComplete="new-password" value={confirmation} onChange={e => setConfirmation(e.target.value)} />}</Field>}
                <div className="sec-card__actions">
                    <Button variant="primary" size="sm" disabled={busy || !passphrase || (!locked && passphrase !== confirmation)} onClick={() => apply()}>
                        {locked ? 'Unlock vault' : 'Set vault passphrase'}
                    </Button>
                    {status?.wrapMode === 'passphrase' && !locked &&
                        <Button variant="ghost" size="sm" disabled={busy} onClick={() => apply(true)}>Lock vault</Button>}
                </div>
            </div>
        </SettingsSection>
    )
}

export function SecuritySettings() {
    const currentSpace = useAppStore(s => s.currentSpace)
    const api = window.electronAPI?.nativeVault
    const [peer, setPeer] = useState<string>()
    const [roots, setRoots] = useState<string[]>([])
    const [revision, setRevision] = useState(0)
    useEffect(() => {
        let live = true
        void api?.identity().then(id => { if (live) setPeer(id.peerId) }).catch(() => { if (live) setPeer(undefined) })
        void api?.trustRoots().then(ids => { if (live) setRoots(ids) }).catch(() => { if (live) setRoots([]) })
        return () => { live = false }
    }, [api, revision])
    const [backendWarning, setBackendWarning] = useState<string | null>(null)

    useEffect(() => {
        let live = true
        window.electronAPI?.safeStorage?.getBackendStatus?.()
            .then(status => {
                if (!live || !status) return
                if (status.isBasicText) {
                    setBackendWarning(
                        'Linux Secret Service (GNOME Keyring or KWallet) is not active. Kalynt will refuse to store secrets using Electron’s insecure basic_text backend. Unlock a desktop keyring or set a vault passphrase.'
                    )
                } else if (!status.secure) {
                    setBackendWarning(
                        `OS credential encryption is currently unavailable (backend: ${status.backend || 'unknown'}). Unlock the vault or set a passphrase to enable storage.`
                    )
                } else {
                    setBackendWarning(null)
                }
            })
            .catch(() => undefined)
        return () => { live = false }
    }, [])

    return (
        <SettingsPage title="Security" description="Post-quantum local vault, composite device identity, and encrypted P2P rooms.">
            <VaultSettings onChange={() => setRevision(v => v + 1)} />
            <SettingsSection
                title="Device identity"
                description="Composite Ed25519 + ML-DSA-87 signing keypair stored in the native Rust vault."
                actions={peer ? <Badge tone="agent"><KeyRound size={11} aria-hidden /> Composite PQ</Badge> : undefined}
            >
                <div className="sec-card">
                    {peer
                        ? <FingerprintBox value={peer} label="device fingerprint" />
                        : <p className="set-note">Unlock the native vault to view your device fingerprint.</p>}
                </div>
            </SettingsSection>
            <SettingsSection
                title="Update and plugin signing roots"
                description="Offline SLH-DSA-SHAKE-256s root keys pinned inside the native binary (SHA3-256 fingerprints)."
                actions={roots.length ? <Badge tone="success"><ShieldCheck size={11} aria-hidden /> Pinned</Badge> : undefined}
            >
                <div className="sec-card">
                    {roots.length ? roots.map(root => <FingerprintBox key={root} value={root} label="signing root fingerprint" />)
                        : <p className="set-note">Signing roots unavailable.</p>}
                </div>
            </SettingsSection>
            {backendWarning && (
                <SettingsSection
                    title="System keychain warning"
                    actions={<Badge tone="warning">Unavailable</Badge>}
                >
                    <p className="set-note">{backendWarning}</p>
                </SettingsSection>
            )}
            {currentSpace
                ? <WorkspaceEncryption peer={peer} key={currentSpace.id} spaceId={currentSpace.id} spaceName={currentSpace.name} />
                : <p className="set-note">Open a workspace to view its room security.</p>}
            <GithubToken />
        </SettingsPage>
    )
}
