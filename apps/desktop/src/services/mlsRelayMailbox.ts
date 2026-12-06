// SPDX-License-Identifier: AGPL-3.0-only
import * as Y from 'yjs'

// A disposable transport document carries a single replaceable mailbox per connection.
// A reconnect uses MLS commit history and Yjs state vectors to recover missed messages.
const CHUNK = 32 * 1024
const MAX_MESSAGE = 24 * 1024 * 1024
const MAX_BUFFERED = 2 * MAX_MESSAGE
const uuid = /^[0-9a-f-]{36}$/
const kinds = ['request', 'welcome', 'commit', 'application', 'history'] as const
export type Envelope = {
    v: 3
    kind: typeof kinds[number]
    epoch: number
    data?: string
    signature?: string
    to?: string
}

function decode(message: string): Envelope | undefined {
    try {
        const value = JSON.parse(message)
        if (value?.v !== 3 || !kinds.includes(value.kind) ||
            !Number.isSafeInteger(value.epoch) || value.epoch < 0 ||
            (value.kind !== 'history' && typeof value.data !== 'string') ||
            (value.kind === 'request' && typeof value.signature !== 'string') ||
            (value.kind === 'welcome' && (typeof value.to !== 'string' || !/^[0-9a-f]{64}$/.test(value.to)))) return
        return value
    } catch { return }
}

export class MlsRelayMailbox {
    readonly doc = new Y.Doc()
    private readonly map = this.doc.getMap<unknown>('mls-v3')
    private readonly slot = crypto.randomUUID()
    private readonly fragments = new Map<string, { parts: Map<number, string>; count: number; since: number; size: number }>()
    private buffered = 0

    constructor(private receive: (envelope: Envelope) => void) {
        this.map.observe(this.changed)
    }

    send(envelope: Envelope) {
        const raw = JSON.stringify(envelope)
        if (raw.length > MAX_MESSAGE) throw new Error('MLS message exceeds the transport limit.')
        const id = crypto.randomUUID()
        const count = Math.ceil(raw.length / CHUNK)
        for (let i = 0; i < count; i++) {
            this.doc.transact(() => {
                this.map.set(this.slot, { id, i, count, text: raw.slice(i * CHUNK, (i + 1) * CHUNK) })
            }, this)
        }
    }

    private forget(id: string) {
        const prev = this.fragments.get(id)
        if (prev) this.buffered -= prev.size
        this.fragments.delete(id)
    }

    private changed = (event: Y.YMapEvent<unknown>) => {
        if (event.transaction.origin === this) return
        let inspected = 0
        for (const key of event.keysChanged) {
            if (++inspected > 128) break
            if (!uuid.test(key)) continue
            const value = this.map.get(key) as Record<string, unknown> | undefined
            if (!value || typeof value !== 'object') continue
            const { id, i, count, text } = value
            if (typeof id !== 'string' || !uuid.test(id) || typeof text !== 'string' || text.length > CHUNK ||
                typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > MAX_MESSAGE / CHUNK ||
                typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= count) continue
            let raw = text
            if (count > 1) {
                for (const [k, item] of this.fragments) if (Date.now() - item.since > 30_000) this.forget(k)
                let entry = this.fragments.get(id)
                if ((!entry && this.fragments.size >= 32) || this.buffered + text.length > MAX_BUFFERED) continue
                if (!entry) {
                    entry = { parts: new Map(), count, since: Date.now(), size: 0 }
                    this.fragments.set(id, entry)
                }
                if (entry.count !== count || entry.parts.has(i)) continue
                entry.parts.set(i, text)
                entry.size += text.length
                this.buffered += text.length
                if (entry.parts.size !== count) continue
                raw = Array.from({ length: count }, (_, n) => entry.parts.get(n)).join('')
                this.forget(id)
            }
            const envelope = decode(raw)
            if (envelope) this.receive(envelope)
        }
    }

    destroy() {
        this.map.unobserve(this.changed)
        this.fragments.clear()
        this.doc.destroy()
    }
}
