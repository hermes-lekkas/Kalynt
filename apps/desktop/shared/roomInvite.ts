// SPDX-License-Identifier: AGPL-3.0-only
// The full owner fingerprint travels in both the room code and its invite URL.
const secureRoom = /^v3-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}-([a-f0-9]{64})$/

export function roomOwner(id: string): string | null {
    return secureRoom.exec(id)?.[1] ?? null
}

export function parseRoomInvite(link: string) {
    if (typeof link !== 'string' || link.length > 2048) return null
    const match = /^kalynt:\/\/join\/([^/?#]+)(?:#([^#]*))?$/.exec(link.trim())
    if (!match || !roomOwner(match[1])) return null
    const params = new URLSearchParams(match[2])
    for (const [key, value] of params) {
        if (params.getAll(key).length !== 1) return null
        if (key === 'lock' && value === '1') continue
        if (key === 'n' && value.length <= 256 && !/[<>]/.test(value)) continue
        return null
    }
    return {
        roomId: match[1],
        spaceName: params.get('n') || undefined,
        passwordProtected: params.has('lock')
    }
}
