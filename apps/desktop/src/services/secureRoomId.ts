// SPDX-License-Identifier: AGPL-3.0-only
import { roomOwner } from '../../shared/roomInvite'
export { roomOwner }

export async function newSecureRoomId(): Promise<string> {
    const vault = window.electronAPI?.nativeVault
    if (!vault) throw new Error('Open the desktop app and unlock the vault to create a shared workspace.')
    const { peerId } = await vault.identity()
    const id = `v3-${crypto.randomUUID()}-${peerId}`
    if (!roomOwner(id)) throw new Error('The local peer identity could not be verified.')
    return id
}
