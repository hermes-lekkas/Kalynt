/* SPDX-License-Identifier: AGPL-3.0-only */
export const roomMethods = [
    'mls_status', 'mls_create', 'mls_key_package', 'mls_join', 'mls_add',
    'mls_remove', 'mls_update', 'mls_open', 'mls_seal', 'mls_process_commit', 'mls_history',
] as const
export type RoomMethod = typeof roomMethods[number]
export type RoomParams = {
    scope: string
    owner: string
    data?: string
    signature?: string
    key?: string
    passphrase?: string
}
export interface RoomReply {
    suite: number
    epoch: number | null
    result?: unknown
    active?: boolean
    owner?: string
    pending?: boolean
    passwordBound?: boolean
}
