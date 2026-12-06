// SPDX-License-Identifier: AGPL-3.0-only
import * as Y from 'yjs'
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness'
import { fromBase64, toBase64 } from 'lib0/buffer'
import * as decoding from 'lib0/decoding'
import { MlsRelayMailbox, type Envelope } from './mlsRelayMailbox'
import { roomOwner } from './secureRoomId'

export interface MlsSessionStatus {
    state: 'starting' | 'waiting' | 'active' | 'removed' | 'error'
    epoch: number | null
    suite: number
    error?: string
}

type Bridge = NonNullable<Window['electronAPI']['nativeVault']>
type Operation = Parameters<Bridge['room']>[0]
type Params = Omit<Parameters<Bridge['room']>[1], 'scope' | 'owner'>
type PacketKind = 'sync' | 'reply' | 'update' | 'presence'
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const suite = 0x0022

function record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object') throw new Error('Invalid MLS reply.')
    return value as Record<string, unknown>
}

function asString(value: unknown): string {
    if (typeof value !== 'string') throw new Error('Invalid MLS reply.')
    return value
}

export class MlsRoomSession {
    private readonly mailbox = new MlsRelayMailbox(message => this.accept(message))
    readonly relayDoc = this.mailbox.doc
    readonly awareness: Awareness
    readonly owner: string
    status: MlsSessionStatus = { state: 'starting', epoch: null, suite }
    private readonly bridge: Bridge
    private me = ''
    private joinRequest?: Envelope
    private queue = Promise.resolve()
    private started?: Promise<void>
    private stopped = false
    private timer?: ReturnType<typeof setInterval>
    private flushTimer?: ReturnType<typeof setTimeout>
    private lastRefresh = 0
    private lastHistory = 0
    private queuedMessages = 0
    private queuedBytes = 0
    private pendingEdits: Uint8Array[] = []
    private presenceDirty = false
    private readonly clientIds = new Map<number, string>()

    constructor(private roomId: string, private doc: Y.Doc, private password?: string,
        private notify?: (status: MlsSessionStatus) => void, bridge = window.electronAPI?.nativeVault) {
        const owner = roomOwner(roomId)
        if (!owner || !bridge?.room) {
            this.mailbox.destroy()
            throw new Error('A v3 room invitation and the desktop vault are required.')
        }
        this.owner = owner
        this.bridge = bridge
        this.awareness = new Awareness(doc)
        doc.on('update', this.onEdit)
        this.awareness.on('update', this.onPresence)
    }

    private call(method: Operation, params: Params = {}) {
        if (this.stopped) throw new Error('Room session closed.')
        return this.bridge.room(method, { ...params, owner: this.owner, scope: this.roomId })
    }

    private serialize<T>(job: () => Promise<T>): Promise<T> {
        const result = this.queue.then(async () => {
            if (this.stopped) throw new Error('Room session closed.')
            return job()
        })
        this.queue = result.then(() => undefined, () => undefined)
        return result
    }

    private set(state: MlsSessionStatus['state'], epoch: number | null, error?: string) {
        if (this.stopped) return
        this.status = { state, epoch, suite, error }
        this.notify?.(this.status)
    }

    start(): Promise<void> {
        return this.started ??= this.serialize(async () => {
            this.me = (await this.bridge.identity()).peerId
            const s = await this.call('mls_status')
            if (s.suite !== suite || s.owner !== this.owner) throw new Error('Unsupported MLS room configuration.')
            if (s.epoch !== null) {
                this.set(s.active ? 'active' : 'removed', s.epoch)
            } else if (this.owner === this.me) {
                const created = await this.call('mls_create', { passphrase: this.password })
                this.set('active', created.epoch)
            } else {
                const { result } = await this.call('mls_key_package', { passphrase: this.password })
                const kp = record(result)
                this.joinRequest = { v: 3, kind: 'request', epoch: 0, data: asString(kp.data),
                    signature: asString(kp.signature), to: this.me }
                this.set('waiting', null)
            }
            this.password = undefined
            if (this.stopped) return
            this.timer = setInterval(() => this.refresh(), 15_000)
            ;(this.timer as unknown as { unref?: () => void }).unref?.()
            this.refresh()
        }).catch(error => {
            this.set('error', this.status.epoch, error instanceof Error ? error.message : 'MLS startup failed.')
            throw error
        })
    }

    // Untrusted relay data is bounded before it gets a place in the native operation queue.
    private accept(message: Envelope) {
        if (this.stopped || !this.started || this.status.state === 'removed') return
        const bytes = (message.data?.length ?? 0) + (message.signature?.length ?? 0)
        if (this.queuedMessages >= 128 || this.queuedBytes + bytes > 32 * 1024 * 1024) return
        this.queuedMessages++
        this.queuedBytes += bytes
        void this.serialize(() => this.receive(message)).catch(() => {
            // Invalid MLS, stale frames and denied joins have no effect on the application document.
        }).finally(() => {
            this.queuedMessages--
            this.queuedBytes -= bytes
        })
    }

    private async receive(m: Envelope) {
        if (m.kind === 'welcome' && this.status.state === 'waiting' && m.to === this.me) {
            const joined = await this.call('mls_join', { data: m.data })
            this.joinRequest = undefined
            this.set('active', joined.epoch)
            this.lastRefresh = 0
            this.refresh()
            return
        }
        if (this.status.state !== 'active' || this.status.epoch === null) return
        const epoch = this.status.epoch
        if (m.kind === 'request' && this.me === this.owner) {
            const added = await this.call('mls_add', { data: m.data, signature: m.signature, key: m.to })
            const entry = record(added.result)
            const admittedEpoch = typeof entry.epoch === 'number' ? entry.epoch : added.epoch
            if (admittedEpoch === null) throw new Error('Missing admission epoch.')
            this.send({ kind: 'commit', epoch: admittedEpoch, data: asString(entry.commit) })
            this.send({ kind: 'welcome', epoch: admittedEpoch, to: asString(entry.peerId), data: asString(entry.welcome) })
            this.set('active', Math.max(epoch, admittedEpoch))
            return
        }
        if (m.kind === 'history' && this.me === this.owner && m.epoch < epoch) {
            const { result } = await this.call('mls_history', { key: String(m.epoch) })
            if (!Array.isArray(result)) return
            for (const { epoch: n, commit } of result) this.send({ kind: 'commit', epoch: n, data: commit })
            return
        }
        if (m.kind === 'commit' && this.me !== this.owner && m.epoch === epoch + 1) {
            await this.call('mls_process_commit', { data: m.data })
            const s = await this.call('mls_status')
            this.set(s.active ? 'active' : 'removed', s.epoch)
            this.clearRemotePresence()
            if (s.active) this.refresh()
            return
        }
        if (m.epoch > epoch && this.me !== this.owner) {
            this.requestHistory()
            return
        }
        if (m.kind !== 'application' || m.epoch !== epoch) return
        const { result } = await this.call('mls_open', { data: m.data })
        const opened = record(result)
        const sender = asString(opened.sender)
        if (this.stopped) return
        const packet = record(JSON.parse(decoder.decode(fromBase64(asString(opened.data)))))
        if (packet.to && packet.to !== this.me) return
        const bytes = fromBase64(asString(packet.data))
        switch (packet.kind) {
            case 'sync':
            case 'reply': {
                const missing = Y.encodeStateAsUpdate(this.doc, bytes)
                if (missing.length > 2) await this.seal('update', missing, sender)
                if (packet.kind === 'sync') {
                    await this.seal('reply', Y.encodeStateVector(this.doc), sender)
                    await this.publishPresence(sender)
                }
                break
            }
            case 'update': Y.applyUpdate(this.doc, bytes, this); break
            case 'presence': this.applyPresence(sender, bytes); break
        }
    }

    // Awareness records may describe only their MLS author and one client at a time.
    private applyPresence(sender: string, bytes: Uint8Array) {
        if (bytes.length > 256 * 1024) return
        const reader = decoding.createDecoder(bytes)
        if (decoding.readVarUint(reader) !== 1) return
        const id = decoding.readVarUint(reader)
        if (id === this.awareness.clientID) return
        const clock = decoding.readVarUint(reader)
        const state = JSON.parse(decoding.readVarString(reader))
        if (decoding.hasContent(reader) || !Number.isSafeInteger(clock) ||
            (state !== null && (typeof state !== 'object' || Array.isArray(state))) ||
            (state?.peerIdentity && state.peerIdentity.peerId !== sender)) return
        const known = this.clientIds.get(id)
        if (known && known !== sender) return
        if (!known && this.clientIds.size >= 256) return
        this.clientIds.set(id, sender)
        applyAwarenessUpdate(this.awareness, bytes, this)
    }

    private clearRemotePresence() {
        removeAwarenessStates(this.awareness, [...this.clientIds.keys()], this)
        this.clientIds.clear()
    }

    private send(m: Omit<Envelope, 'v'>) {
        if (!this.stopped) this.mailbox.send({ ...m, v: 3 })
    }

    private async seal(kind: PacketKind, bytes: Uint8Array, to?: string) {
        const packet = encoder.encode(JSON.stringify({ kind, to, data: toBase64(bytes) }))
        const sealed = await this.call('mls_seal', { data: toBase64(packet) })
        if (sealed.epoch === null) throw new Error('Missing active MLS epoch.')
        this.send({ kind: 'application', epoch: sealed.epoch, data: asString(sealed.result) })
    }

    private publishPresence(to?: string) {
        return this.seal('presence', encodeAwarenessUpdate(this.awareness, [this.awareness.clientID]), to)
    }

    private requestHistory() {
        if (this.status.epoch === null || Date.now() - this.lastHistory < 1000) return
        this.lastHistory = Date.now()
        this.send({ kind: 'history', epoch: this.status.epoch })
    }

    refresh() {
        if (this.stopped || Date.now() - this.lastRefresh < 1000) return
        this.lastRefresh = Date.now()
        void this.serialize(async () => {
            if (this.joinRequest) this.send(this.joinRequest)
            if (this.status.state === 'active') {
                if (this.me !== this.owner) this.requestHistory()
                await this.seal('sync', Y.encodeStateVector(this.doc))
                await this.publishPresence()
            }
        }).catch(error => this.localError(error))
    }

    private localError(error: unknown) {
        if (!this.stopped) this.notify?.({ ...this.status, error: error instanceof Error ? error.message : 'Room synchronization failed.' })
    }

    private onEdit = (bytes: Uint8Array, origin: unknown) => {
        if (origin === this || this.status.state !== 'active') return
        this.pendingEdits.push(bytes)
        this.scheduleFlush()
    }

    private onPresence = (changes: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
        if (origin === this || this.status.state !== 'active' ||
            ![...changes.added, ...changes.updated, ...changes.removed].includes(this.awareness.clientID)) return
        this.presenceDirty = true
        this.scheduleFlush()
    }

    private scheduleFlush() {
        if (this.flushTimer || this.stopped) return
        this.flushTimer = setTimeout(() => {
            void this.serialize(async () => {
                if (this.status.state !== 'active') return
                const edits = this.pendingEdits.splice(0)
                if (edits.length) await this.seal('update', edits.length === 1 ? edits[0] : Y.mergeUpdates(edits))
                if (this.presenceDirty) {
                    this.presenceDirty = false
                    await this.publishPresence()
                }
            }).catch(error => this.localError(error)).finally(() => {
                this.flushTimer = undefined
                if (this.status.state === 'active' && (this.pendingEdits.length || this.presenceDirty)) this.scheduleFlush()
            })
        }, 40)
    }

    removeMember(peerId: string) { return this.commit('mls_remove', { key: peerId }) }
    updateKeys() { return this.commit('mls_update') }
    private commit(method: 'mls_remove' | 'mls_update', params: Params = {}) {
        return this.serialize(async () => {
            const reply = await this.call(method, params)
            if (reply.epoch === null) throw new Error('Missing commit epoch.')
            this.send({ kind: 'commit', epoch: reply.epoch, data: asString(reply.result) })
            this.set('active', reply.epoch)
            this.clearRemotePresence()
            this.refresh()
        })
    }

    destroy() {
        this.stopped = true
        clearInterval(this.timer)
        clearTimeout(this.flushTimer)
        this.doc.off('update', this.onEdit)
        this.awareness.off('update', this.onPresence)
        this.awareness.destroy()
        this.pendingEdits = []
        this.password = undefined
        this.joinRequest = undefined
        this.mailbox.destroy()
    }
}
