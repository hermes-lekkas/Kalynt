/* SPDX-License-Identifier: AGPL-3.0-only */
import * as Y from 'yjs'
import { ObservableV2 } from 'lib0/observable'
import { IndexeddbPersistence } from 'y-indexeddb'

const storeName = 'encrypted-updates'
type Vault = NonNullable<Window['electronAPI']['nativeVault']>

function readAll<T>(db: IDBDatabase, store = storeName): Promise<T[]> {
    return new Promise((resolve, reject) => {
        const request = db.transaction(store).objectStore(store).getAll()
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
    })
}

function write(db: IDBDatabase, ciphertext: string, compact: boolean, migrating = false): Promise<void> {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(migrating ? [storeName, 'legacy-updates', 'format'] : storeName, 'readwrite')
        const store = tx.objectStore(storeName)
        if (compact) store.clear()
        store.add(ciphertext)
        if (migrating) {
            tx.objectStore('legacy-updates').clear()
            tx.objectStore('format').put(true, 'migrated')
        }
        tx.oncomplete = () => resolve()
        tx.onabort = () => reject(tx.error ?? new Error('Room persistence transaction aborted'))
    })
}

class EncryptedPersistence extends ObservableV2<{ synced: () => void; error: (e: unknown) => void }> {
    synced = false
    private readonly db: Promise<IDBDatabase>
    private queue = Promise.resolve()
    private pending: Uint8Array[] = []
    private retry?: ReturnType<typeof setTimeout>
    private closing = false
    private rows = 0

    constructor(private name: string, private doc: Y.Doc, private vault: Vault) {
        super()
        this.db = new Promise((resolve, reject) => {
            const req = indexedDB.open(name, 2)
            req.onupgradeneeded = () => {
                // Rename atomically so v1 writers cannot append plaintext. Legacy updates
                // remain recoverable until their encrypted replacement transaction commits.
                if (req.result.objectStoreNames.contains('updates')) req.transaction!.objectStore('updates').name = 'legacy-updates'
                req.result.createObjectStore('format')
                req.result.createObjectStore(storeName, { autoIncrement: true })
            }
            req.onsuccess = () => resolve(req.result)
            req.onerror = () => reject(req.error)
        })
        doc.on('update', this.changed)
        this.schedule()
    }

    private changed = (update: Uint8Array, origin: unknown) => {
        if (origin === this) return
        this.pending.push(update.slice())
        this.schedule()
    }

    private schedule() {
        this.queue = this.queue.then(() => navigator.locks.request('kalynt:v3:idb:' + this.name, () => this.flush()))
            .catch(error => {
                this.emit('error', [error])
                if (!this.closing && !this.retry) this.retry = setTimeout(() => {
                    this.retry = undefined
                    this.schedule()
                }, 2000)
            })
    }

    private async flush() {
        const db = await this.db
        if (!this.synced || this.rows >= 500) {
            const records = await readAll<string>(db)
            const decoded: Uint8Array[] = []
            for (const record of records) {
                if (typeof record !== 'string') throw new Error('Invalid encrypted room record')
                decoded.push(await this.vault.decryptRoom(this.name, record))
            }
            const migrating = db.objectStoreNames.contains('legacy-updates') &&
                !(await readAll<boolean>(db, 'format')).includes(true)
            if (migrating) decoded.push(...await readAll<Uint8Array>(db, 'legacy-updates'))
            if (decoded.length || migrating) {
                const merged = decoded.length ? Y.mergeUpdates(decoded) : Y.encodeStateAsUpdate(this.doc)
                if (this.rows >= 500 || migrating) {
                    const sealed = await this.vault.encryptRoom(this.name, merged)
                    await write(db, sealed, true, migrating)
                    this.rows = 1
                } else this.rows = records.length
                if (!this.closing) Y.applyUpdate(this.doc, merged, this)
            }
            if (!this.synced && !this.closing) {
                this.synced = true
                this.emit('synced', [])
            }
        }
        const count = this.pending.length
        if (count) {
            const sealed = await this.vault.encryptRoom(this.name, Y.mergeUpdates(this.pending.slice(0, count)))
            await write(db, sealed, false)
            this.pending.splice(0, count)
            this.rows++
        }
    }

    async destroy() {
        this.closing = true
        clearTimeout(this.retry)
        this.doc.off('update', this.changed)
        await this.queue
        try {
            if (this.pending.length) await navigator.locks.request('kalynt:v3:idb:' + this.name, () => this.flush())
        } finally {
            ;(await this.db).close()
            super.destroy()
        }
    }
}

export function openRoomPersistence(name: string, doc: Y.Doc) {
    const api = typeof window !== 'undefined' ? window.electronAPI : undefined
    if (api?.nativeVault) return new EncryptedPersistence(name, doc, api.nativeVault)
    if (/(?:^|[/-])v3-/i.test(name) || (api?.platform && api.platform !== 'browser')) throw new Error('Native vault unavailable')
    return new IndexeddbPersistence(name, doc)
}
export type RoomPersistence = ReturnType<typeof openRoomPersistence>
