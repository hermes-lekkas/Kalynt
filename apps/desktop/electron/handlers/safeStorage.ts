/* SPDX-License-Identifier: AGPL-3.0-only */
import { dialog, safeStorage, type BrowserWindow, type IpcMain } from 'electron'
import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { rustCoreService as core } from '../services/rustCoreService'

import { roomMethods, type RoomMethod, type RoomParams } from '../../shared/mls'

const DISALLOWED = new Set(['__proto__', 'constructor', 'prototype'])
const MAIN_ONLY = new Set(['localServer_connection', 'github-update-token', 'kalynt_peer_private_key'])
const vaultPath = (dir: string) => path.join(dir, 'vault.v3.json')
const basicTextMessage = 'Linux Secret Service is unavailable. Unlock your system keychain or set a vault passphrase.'

function validName(key: unknown): key is string {
    return typeof key === 'string' && key.length > 0 && Buffer.byteLength(key) <= 4096 &&
        !DISALLOWED.has(key) && !key.startsWith('kalynt:internal:')
}

export interface SafeStorageBackendStatus {
    available: boolean
    backend: string
    isBasicText: boolean
    secure: boolean
}

export function getSafeStorageBackendStatus(): SafeStorageBackendStatus {
    const ss = safeStorage as typeof safeStorage & { getSelectedBackend?: () => string }
    const backend = process.platform === 'linux' ? ss.getSelectedStorageBackend?.() ?? ss.getSelectedBackend?.() ?? 'unknown'
        : process.platform === 'darwin' ? 'keychain' : process.platform === 'win32' ? 'dpapi' : 'unknown'
    const isBasicText = process.platform === 'linux' && backend === 'basic_text'
    const secure = safeStorage.isEncryptionAvailable() && !isBasicText
    return { available: secure, secure, backend, isBasicText }
}

// Native requests are sequential. Also serialize multi-request transactions in Main so no
// new writes can interleave with a partially migrated directory or a passphrase change.
let queue = Promise.resolve()
function serialized<T>(work: () => Promise<T>): Promise<T> {
    const result = queue.then(work)
    queue = result.then(() => undefined, () => undefined)
    return result
}

async function migrateLegacy(dir: string): Promise<void> {
    const legacy = path.join(dir, 'secure-keys.json')
    let raw: string
    try {
        raw = await fs.readFile(legacy, 'utf8')
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
        throw error
    }
    const entries: unknown = JSON.parse(raw)
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error('Invalid legacy key file')
    for (const [key, encrypted] of Object.entries(entries)) {
        if (!validName(key) || typeof encrypted !== 'string' || !encrypted) throw new Error('Invalid legacy key entry')
        if (!getSafeStorageBackendStatus().secure) throw new Error('Unlock your original OS keychain to migrate existing credentials')
        const value = safeStorage.decryptString(Buffer.from(encrypted, 'base64'))
        const existing = await core.cryptoCall('vault_get', { key })
        if (existing === null) await core.cryptoCall('vault_set', { key, value })
        if (await core.cryptoCall('vault_get', { key }) !== value) {
            throw new Error('Vault migration verification failed. The legacy key file is intact.')
        }
    }
    // A previous migration backup can coexist with a restored legacy profile.
    const dest = path.join(dir, 'secure-keys.v2.migrated.bak')
    try {
        await fs.copyFile(legacy, dest, fs.constants.COPYFILE_EXCL)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    if (await fs.readFile(dest, 'utf8') !== raw) throw new Error('Legacy backup conflict. Both files have been preserved.')
    const backup = await fs.open(dest, 'r+')
    try { await backup.chmod(0o600); await backup.sync() } finally { await backup.close() }
    await fs.unlink(legacy)
}

async function openVault(dir: string): Promise<void> {
    const file = vaultPath(dir)
    const status = await core.cryptoCall('vault_status', { path: file })
    if (!status.unlocked) {
        if (status.wrapMode === 'passphrase') throw new Error('Unlock your vault in Security settings.')
        if (!getSafeStorageBackendStatus().secure) throw new Error(basicTextMessage)
        if (status.exists) {
            if (!status.wrappedKey) throw new Error('Missing OS-wrapped vault key')
            const masterKey = safeStorage.decryptString(Buffer.from(status.wrappedKey, 'base64'))
            await core.cryptoCall('vault_unlock', { path: file, masterKey })
        } else {
            const secret = randomBytes(32)
            try {
                const masterKey = secret.toString('base64')
                const wrappedKey = safeStorage.encryptString(masterKey).toString('base64')
                await core.cryptoCall('vault_init', { path: file, masterKey, wrappedKey })
            } finally { secret.fill(0) }
        }
    }
    await migrateLegacy(dir)
}

export function withVault<T>(dir: string, operation: () => Promise<T>): Promise<T> {
    return serialized(async () => { await openVault(dir); return operation() })
}

export async function readSecret(dir: string, key: string): Promise<string | null> {
    if (!validName(key)) return null
    try { return await withVault(dir, () => core.cryptoCall('vault_get', { key })) }
    catch { return null }
}

export function writeSecret(dir: string, key: string, value: string): Promise<boolean> {
    if (!validName(key) || typeof value !== 'string') throw new Error('Invalid secret entry')
    return withVault(dir, () => core.cryptoCall('vault_set', { key, value }))
}

export function deleteSecret(dir: string, key: string): Promise<boolean> {
    if (!validName(key)) throw new Error('Invalid entry name')
    return withVault(dir, () => core.cryptoCall('vault_delete', { key }))
}

function validateRoomRequest(method: RoomMethod, value: RoomParams) {
    if (!roomMethods.includes(method) || !value || typeof value !== 'object') throw new Error('Invalid room method')
    const { scope, owner, data, signature, key, passphrase } = value
    const scopePattern = /^v3-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}-([a-f0-9]{64})$/
    if (typeof scope !== 'string' || scope.length !== 104 || scope.match(scopePattern)?.[1] !== owner ||
        typeof owner !== 'string' || !/^[0-9a-f]{64}$/.test(owner)) throw new Error('Invalid room owner pin')
    const allowed = new Set(['scope', 'owner'])
    if (['mls_create', 'mls_key_package'].includes(method)) allowed.add('passphrase')
    if (['mls_join','mls_add','mls_open','mls_seal','mls_process_commit'].includes(method)) {
        allowed.add('data')
        const limit = method === 'mls_add' ? 128 * 1024 : 12 * 1024 * 1024
        if (typeof data !== 'string' || data.length > limit || data.length % 4 !== 0 ||
            !/^[a-zA-Z0-9+/]*={0,2}$/.test(data)) throw new Error('Invalid MLS message')
    }
    if (method === 'mls_add') {
        allowed.add('signature')
        allowed.add('key')
        if (typeof signature !== 'string' || signature.length !== 6256 || (key !== undefined && !/^[a-f0-9]{64}$/.test(key))) {
            throw new Error('Invalid MLS admission proof')
        }
    }
    if (method === 'mls_remove' || method === 'mls_history') {
        allowed.add('key')
        const pattern = method === 'mls_remove' ? /^[a-f0-9]{64}$/ : /^(0|[1-9][0-9]{0,15})$/
        if (typeof key !== 'string' || !pattern.test(key)) throw new Error('Invalid MLS member or epoch')
    }
    if (passphrase !== undefined && (typeof passphrase !== 'string' || !passphrase || Buffer.byteLength(passphrase) > 4096)) {
        throw new Error('Invalid room password')
    }
    if (Object.keys(value).some(k => !allowed.has(k))) throw new Error('Unexpected room parameter')
}

export function registerSafeStorageHandlers(ipcMain: IpcMain, getDir: () => string, getWindow: () => BrowserWindow | null) {
    const roomWindow = (event: Electron.IpcMainInvokeEvent) => {
        const window = getWindow()
        if (!window || window.isDestroyed() || event.sender !== window.webContents ||
            event.senderFrame !== window.webContents.mainFrame) throw new Error('Room operation requires the Kalynt main window')
        return window
    }
    let showingAdmission = false
    const prompted: number[] = []
    const declined = new Map<string, number>()
    ipcMain.handle('crypto:mls', async (event, method: RoomMethod, params: RoomParams) => {
        const parent = roomWindow(event)
        validateRoomRequest(method, params)
        const dir = getDir()
        if (method !== 'mls_add') return withVault(dir, () => core.cryptoCall(method, params))
        const preview = await withVault(dir, () => core.cryptoCall('mls_preview_add', params))
        if (preview.result.cached) return preview.result.cached
        const { peerId } = preview.result
        const admission = params.scope + ':' + peerId
        const now = Date.now()
        while (prompted.length && prompted[0] <= now - 60_000) prompted.shift()
        for (const [id, until] of declined) if (until <= now) declined.delete(id)
        if (showingAdmission || prompted.length >= 6 || declined.has(admission)) throw new Error('Room admission deferred')
        showingAdmission = true
        prompted.push(now)
        try {
            roomWindow(event)
            const { response } = await dialog.showMessageBox(parent, {
                type: 'question', buttons: ['Decline', 'Admit member'], defaultId: 0, cancelId: 0,
                title: 'Kalynt room admission', message: 'Admit this identity to your encrypted workspace?',
                detail: 'Room ID\n' + params.scope + '\n\nPeer fingerprint\n' + peerId +
                    '\n\nCompare this fingerprint with the person you invited before admitting them.',
            })
            if (response !== 1) {
                declined.set(admission, Date.now() + 10 * 60_000)
                throw new Error('Room admission declined')
            }
            roomWindow(event)
            return await withVault(dir, () => core.cryptoCall('mls_add', { ...params, key: peerId, version: String(preview.epoch) }))
        } finally { showingAdmission = false }
    })
    ipcMain.handle('crypto:trust-roots', async event => {
        roomWindow(event)
        return (await core.cryptoCall('crypto_info', {})).pinnedRoots
    })
    const status = async () => {
        const backend = getSafeStorageBackendStatus()
        const vault = await core.cryptoCall('vault_status', { path: vaultPath(getDir()) })
        if (vault.wrapMode === 'passphrase') {
            return { available: vault.unlocked, secure: vault.unlocked, backend: 'passphrase', isBasicText: false }
        }
        return backend
    }
    ipcMain.handle('safeStorage:isAvailable', async () => (await status()).secure)
    ipcMain.handle('safeStorage:getBackendStatus', status)
    // Keep established IPC result shapes while reporting failures without credential values.
    const protect = <A extends unknown[], T>(fn: (...args: A) => Promise<T>) =>
        async (_event: Electron.IpcMainInvokeEvent, ...args: A) => {
            try { return { success: true, ...await fn(...args) } }
            catch (err) { return { success: false, error: err instanceof Error ? err.message : 'Vault operation failed' } }
        }
    ipcMain.handle('safeStorage:set', protect(async (entry: { key: string; value: string }) => {
        await writeSecret(getDir(), entry?.key, entry?.value)
        return { encrypted: true }
    }))
    ipcMain.handle('safeStorage:hasKey', protect(async (key: string) => {
        if (!validName(key)) throw new Error('Invalid key')
        return { hasKey: await withVault(getDir(), () => core.cryptoCall('vault_has', { key })) }
    }))
    ipcMain.handle('safeStorage:get', protect(async (key: string) => {
        if (!validName(key)) throw new Error('Invalid key')
        if (MAIN_ONLY.has(key) || key.startsWith('apiKey_')) {
            const hasKey = await withVault(getDir(), () => core.cryptoCall('vault_has', { key }))
            return { success: false, value: null, hasKey, error: 'Access denied: main-process credential' }
        }
        const value = await withVault(getDir(), () => core.cryptoCall('vault_get', { key }))
        return { value, hasKey: value !== null, encrypted: true }
    }))
    ipcMain.handle('safeStorage:delete', protect(async (key: string) => {
        await deleteSecret(getDir(), key)
        return {}
    }))
    ipcMain.handle('safeStorage:listKeys', protect(async () => ({
        keys: (await withVault(getDir(), () => core.cryptoCall('vault_list', {}))).filter(validName),
    })))
    ipcMain.handle('crypto:identity', () => withVault(getDir(), () => core.cryptoCall('identity_init', {})))
    ipcMain.handle('crypto:peer-id', (_event, publicKey: string) => core.cryptoCall('identity_peer_id', { publicKey }))
    const peerContext = (context: unknown) => {
        if (context !== 'peer-payload' && context !== 'peer-message') throw new Error('Invalid peer signing context')
        return context
    }
    ipcMain.handle('crypto:sign', (_event, context: string, data: string) =>
        withVault(getDir(), () => core.cryptoCall('identity_sign', { context: peerContext(context), data })))
    ipcMain.handle('crypto:verify', (_event, context: string, data: string, signature: string, publicKey: string) =>
        core.cryptoCall('identity_verify', { context: peerContext(context), data, signature, publicKey }))
    ipcMain.handle('crypto:vault-status', async () => {
        const s = await core.cryptoCall('vault_status', { path: vaultPath(getDir()) })
        return { exists: s.exists, unlocked: s.unlocked, wrapMode: s.wrapMode }
    })
    ipcMain.handle('crypto:vault-passphrase', protect(async (passphrase: string, action: 'set' | 'unlock') => {
        if (typeof passphrase !== 'string' || !passphrase.length) throw new Error('Enter your passphrase')
        const dir = getDir()
        const file = vaultPath(dir)
        return serialized(async () => {
            const s = await core.cryptoCall('vault_status', { path: file })
            const memoryKiB = os.totalmem() >= 8 * 1024 ** 3 ? 262144 : 131072
            if (action === 'unlock' && s.wrapMode === 'passphrase') {
                if (!s.unlocked) await core.cryptoCall('vault_unlock', { path: file, passphrase })
            } else if (action === 'set' && !s.exists) {
                await core.cryptoCall('vault_init', { path: file, passphrase, memoryKiB })
            } else if (action === 'set') {
                await openVault(dir)
                await core.cryptoCall('vault_set_passphrase', { passphrase, memoryKiB })
            } else throw new Error('Unexpected vault mode')
            await migrateLegacy(dir)
            return {}
        })
    }))
    ipcMain.handle('crypto:vault-lock', () => serialized(() => core.cryptoCall('vault_lock', {})))
    ipcMain.handle('crypto:room-encrypt', (_event, scope: string, update: Uint8Array) => {
        if (!(update instanceof Uint8Array)) throw new Error('Invalid Yjs update')
        return withVault(getDir(), () => core.cryptoCall('vault_encrypt_blob', { purpose: 'room-idb', scope, data: Buffer.from(update).toString('base64') }))
    })
    ipcMain.handle('crypto:room-decrypt', (_event, scope: string, data: string) =>
        withVault(getDir(), async () => Buffer.from(await core.cryptoCall('vault_decrypt_blob', { purpose: 'room-idb', scope, data }), 'base64')))
    for (const action of ['encrypt', 'decrypt'] as const) {
        ipcMain.handle(`crypto:aime-${action}`, (_event, scope: string, data: string) => {
            if (typeof scope !== 'string' || !scope || typeof data !== 'string') throw new Error('Invalid snapshot')
            const payload = action === 'encrypt' ? Buffer.from(data, 'utf8').toString('base64') : data
            return withVault(getDir(), async () => {
                const result = await core.cryptoCall(`vault_${action}_blob`, { purpose: 'aime', scope, data: payload })
                return action === 'decrypt' ? Buffer.from(result, 'base64').toString('utf8') : result
            })
        })
    }
    void serialized(() => openVault(getDir())).catch(() => { /* Locked vaults can be retried from Settings. */ })
}
