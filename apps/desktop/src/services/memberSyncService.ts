/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
// Member Sync Service - P2P synchronization of member data via Yjs
// SECURITY FIX V-004: Encrypt moderation actions in awareness channel & reject plaintext downgrade
// SECURITY FIX V-005: Cryptographic ECDSA ownership proofs (no unkeyed SHA-256)
// SECURITY FIX V-006: Peer authentication & strict role/permission moderation authorization
import * as Y from 'yjs'
import { Awareness } from 'y-protocols/awareness'
import {
    WorkspaceRole,
    WorkspaceMember,
    MemberPermissions,
    DEFAULT_PERMISSIONS,
    ModerationAction,
    canKick,
    canBan,
    canManageRole
} from '../types/permissions'
import { useMemberStore } from '../stores/memberStore'
import { useAppStore } from '../stores/appStore'
import { useNotificationStore } from '../stores/notificationStore'
import { useUiStore } from '../stores/uiStore'
import { p2pService, normalizeRoomId } from './p2pService'
import { roomOwner } from './secureRoomId'
import { securityLog } from './auditLogService'
import {
    encryptRoomMessage,
    decryptRoomMessage,
    disableRoomEncryption,
    getRoomEncryptionState,
    isRoomEncryptionReady
} from './encryptedProvider'
import {
    initializeLocalIdentity,
    getLocalIdentity,
    registerPeer,
    isPeerTrusted,
    createIdentityAnnouncement,
    signPayload,
    verifyPayloadSignature,
    cleanupRoom as cleanupPeerAuth
} from './peerAuthService'

const ownerProofVersion = (room: string) => roomOwner(room) ? 'ed25519-mldsa87-v3' : 'ecdsa-p256-v1'
const PINNED_OWNER_STORAGE_PREFIX = 'kalynt-pinned-owner-'
const MAX_ACTION_AGE_MS = 5 * 60 * 1000
const MAX_FUTURE_SKEW_MS = 60 * 1000

interface AtomicOwnerClaim {
    ownerId: string
    ownerTimestamp: string
    ownerPeerId: string
    ownerPublicKey: string
    ownerSignature: string
    ownerProofVersion: string
}

export interface RoleGrantRecord {
    userId: string
    role: WorkspaceRole
    grantedBy: string
    grantedAt: number
    initiatorPeerId: string
    initiatorPublicKey: string
    signature: string
}

function hasLocalStorage(): boolean {
    try {
        return typeof localStorage !== 'undefined'
    } catch {
        return false
    }
}

function loadPinnedOwner(normalizedSpaceId: string): VerifiedOwnerInfo | null {
    if (!hasLocalStorage()) return null
    try {
        const raw = localStorage.getItem(`${PINNED_OWNER_STORAGE_PREFIX}${normalizedSpaceId}`)
        if (!raw) return null
        const parsed = JSON.parse(raw) as Partial<VerifiedOwnerInfo>
        if (
            typeof parsed.ownerId === 'string' &&
            typeof parsed.ownerPeerId === 'string' &&
            typeof parsed.ownerPublicKey === 'string' &&
            typeof parsed.ownerTimestamp === 'number' &&
            Number.isFinite(parsed.ownerTimestamp) &&
            parsed.ownerTimestamp > 0
        ) {
            return {
                ownerId: parsed.ownerId,
                ownerPeerId: parsed.ownerPeerId,
                ownerPublicKey: parsed.ownerPublicKey,
                ownerTimestamp: parsed.ownerTimestamp
            }
        }
    } catch {
        // Ignore storage read/parse errors
    }
    return null
}

function savePinnedOwner(normalizedSpaceId: string, owner: VerifiedOwnerInfo): void {
    if (!hasLocalStorage()) return
    try {
        localStorage.setItem(`${PINNED_OWNER_STORAGE_PREFIX}${normalizedSpaceId}`, JSON.stringify(owner))
    } catch {
        // Ignore storage quota/availability errors
    }
}

interface SignedModerationEnvelope {
    action: ModerationAction
    peerId: string
    publicKey: string
    signature: string
}

interface AwarenessState {
    user?: {
        id: string
        name: string
        role?: WorkspaceRole
    }
    moderation?: ModerationAction | SignedModerationEnvelope
    encryptedModeration?: string // Base64 AES-GCM encrypted SignedModerationEnvelope
    peerIdentity?: {
        type: 'identity'
        peerId: string
        publicKey: string
        timestamp: number
    }
}

interface VerifiedOwnerInfo {
    ownerId: string
    ownerPeerId: string
    ownerPublicKey: string
    ownerTimestamp: number
}

// Serializable member data for Y.Map
interface SyncedMember {
    userId: string
    displayName: string
    role: WorkspaceRole
    permissions: MemberPermissions
    joinedAt: number
    isBanned: boolean
    bannedAt?: number
    bannedBy?: string
    banReason?: string
    peerId?: string
    publicKey?: string
}

// Durable signed ban record persisted in doc.getMap('bannedRecords')
export interface BannedMemberRecord {
    userId: string
    targetPeerId?: string
    displayName: string
    role: WorkspaceRole
    joinedAt: number
    bannedAt: number
    bannedBy: string
    bannedByName?: string
    reason?: string
    initiatorPeerId: string
    initiatorPublicKey: string
    signature: string
}

export function buildBanRecordPayload(
    spaceId: string,
    record: Pick<BannedMemberRecord, 'userId' | 'bannedBy' | 'bannedAt' | 'reason' | 'targetPeerId'>
): string {
    const base = `kalynt-ban-record-v1:${normalizeRoomId(spaceId)}:${record.userId}:${record.bannedBy}:${record.bannedAt}:${record.reason ?? ''}`
    return record.targetPeerId ? `${base}:${record.targetPeerId}` : base
}

export function buildRoleGrantPayload(
    spaceId: string,
    record: Pick<RoleGrantRecord, 'userId' | 'role' | 'grantedBy' | 'grantedAt'>
): string {
    return `kalynt-role-grant-v1:${normalizeRoomId(spaceId)}:${record.userId}:${record.role}:${record.grantedBy}:${record.grantedAt}`
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
    const CHUNK = 0x8000
    let binary = ''
    for (let i = 0; i < bytes.length; i += CHUNK) {
        binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + CHUNK, bytes.length)))
    }
    return btoa(binary)
}

function base64ToUint8Array(base64: string): Uint8Array {
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i)
    }
    return bytes
}

function buildOwnerProofPayload(spaceId: string, ownerId: string, timestamp: string, peerId: string): string {
    return `kalynt-owner-v1:${normalizeRoomId(spaceId)}:${ownerId}:${timestamp}:${peerId}`
}

function buildModerationPayload(spaceId: string, action: ModerationAction): string {
    const reason = action.type === 'ban' ? (action.reason ?? '') : ''
    return `kalynt-mod-v1:${normalizeRoomId(spaceId)}:${action.type}:${action.targetUserId}:${action.initiatorId}:${action.timestamp}:${reason}`
}

function isSignedModerationEnvelope(value: unknown): value is SignedModerationEnvelope {
    if (!value || typeof value !== 'object') return false
    const candidate = value as Partial<SignedModerationEnvelope>
    return (
        !!candidate.action &&
        typeof candidate.action === 'object' &&
        typeof candidate.peerId === 'string' &&
        typeof candidate.publicKey === 'string' &&
        typeof candidate.signature === 'string'
    )
}

function isEncryptedRoom(spaceId: string): boolean {
    const state = getRoomEncryptionState(spaceId)
    return isRoomEncryptionReady(spaceId) || state?.enabled === true
}

async function encryptModerationPayload(
    spaceId: string,
    payload: SignedModerationEnvelope
): Promise<string | null> {
    if (!isRoomEncryptionReady(spaceId)) {
        return null
    }
    try {
        const data = new TextEncoder().encode(JSON.stringify(payload))
        const encrypted = await encryptRoomMessage(spaceId, data)
        return uint8ArrayToBase64(encrypted)
    } catch (e) {
        console.error('[MemberSync] Failed to encrypt moderation action:', e)
        return null
    }
}

async function decryptModerationPayload(
    spaceId: string,
    encryptedData: string
): Promise<SignedModerationEnvelope | ModerationAction | null> {
    if (!isRoomEncryptionReady(spaceId)) {
        return null
    }
    try {
        const encrypted = base64ToUint8Array(encryptedData)
        const decrypted = await decryptRoomMessage(spaceId, encrypted)
        return JSON.parse(new TextDecoder().decode(decrypted)) as SignedModerationEnvelope | ModerationAction
    } catch (e) {
        console.error('[MemberSync] Failed to decrypt moderation action:', e)
        return null
    }
}

class MemberSyncService {
    private spaceDocs: Map<string, Y.Doc> = new Map()
    private spaceStoreKeys: Map<string, string> = new Map()
    private spaceAwareness: Map<string, Awareness> = new Map()
    private spaceAwarenessCleanups: Map<string, () => void> = new Map()
    private spaceLocalUsers: Map<string, { userId: string; displayName: string }> = new Map()
    private unsubscribers: Map<string, () => void> = new Map()
    private verifiedOwners: Map<string, VerifiedOwnerInfo> = new Map()
    private verifiedBans: Map<string, Map<string, BannedMemberRecord>> = new Map()
    private verifiedRoleGrants: Map<string, Map<string, RoleGrantRecord>> = new Map()
    private moderationClearTimers: Map<string, ReturnType<typeof setTimeout>> = new Map()
    private processingActions: Set<string> = new Set()
    private handledRemoteActions: Map<string, Set<string>> = new Map()
    private banningInProgress: Set<string> = new Set()
    private lastDisplayName: string = useMemberStore.getState().displayName

    private resolveSpaceKey(spaceId: string): string {
        return normalizeRoomId(spaceId)
    }

    private getStoreKey(normalizedKey: string): string {
        return this.spaceStoreKeys.get(normalizedKey) ?? normalizedKey
    }

    constructor() {
        // Process pending moderation actions queued through useMemberStore
        // and propagate local display-name updates into active Y.Docs & awareness.
        useMemberStore.subscribe((state) => {
            if (state.displayName && state.displayName !== this.lastDisplayName) {
                this.lastDisplayName = state.displayName
                this.propagateDisplayName(state.displayName)
            }

            Object.entries(state.spaceMembers).forEach(([spaceId, spaceInfo]) => {
                if (spaceInfo.pendingActions.length > 0) {
                    const action = spaceInfo.pendingActions[0]
                    const actionKey = `${normalizeRoomId(spaceId)}:${action.type}:${action.targetUserId}:${action.timestamp}`

                    if (this.processingActions.has(actionKey)) {
                        return
                    }

                    this.processingActions.add(actionKey)

                    this.processAction(spaceId, action)
                        .catch((error) => {
                            console.error('[MemberSync] Failed to process action:', error)
                        })
                        .finally(() => {
                            this.processingActions.delete(actionKey)
                        })
                }
            })
        })
    }

    private propagateDisplayName(displayName: string): void {
        for (const [key, localUser] of this.spaceLocalUsers) {
            if (localUser.displayName === displayName) continue
            localUser.displayName = displayName

            const doc = this.spaceDocs.get(key)
            if (doc) {
                const membersMap = doc.getMap<SyncedMember>('members')
                const existing = membersMap.get(localUser.userId)
                if (existing && existing.displayName !== displayName) {
                    doc.transact(() => {
                        membersMap.set(localUser.userId, {
                            ...existing,
                            displayName
                        })
                    })
                }
            }

            const awareness = this.spaceAwareness.get(key)
            if (awareness) {
                const role = doc ? (this.getResolvedRole(key, doc, localUser.userId) || 'member') : 'member'
                awareness.setLocalStateField('user', {
                    id: localUser.userId,
                    name: displayName,
                    role
                })
            }
        }
    }

    private async processAction(spaceId: string, action: ModerationAction) {
        const store = useMemberStore.getState()

        let success = false
        switch (action.type) {
            case 'kick':
                success = await this.kickMember(spaceId, action.targetUserId)
                break
            case 'ban':
                success = await this.banMember(spaceId, action.targetUserId, action.reason)
                break
            case 'unban':
                success = await this.unbanMember(spaceId, action.targetUserId)
                break
        }

        if (store.popPendingAction(spaceId)) {
            if (success) {
                console.log('[MemberSync] Processed pending action:', action.type)
            } else {
                console.warn('[MemberSync] Failed to process action:', action.type)
            }
        }
    }

    /**
     * Extract atomic `ownerClaim` JSON first (resistant to multi-key CRDT tearing),
     * falling back to legacy 6-key format for existing rooms.
     */
    private readOwnerClaimFields(ownerRef: Y.Map<string>): AtomicOwnerClaim | null {
        const atomicRaw = ownerRef.get('ownerClaim')
        if (typeof atomicRaw === 'string' && atomicRaw) {
            try {
                const parsed = JSON.parse(atomicRaw) as Partial<AtomicOwnerClaim>
                if (
                    typeof parsed.ownerId === 'string' &&
                    typeof parsed.ownerTimestamp === 'string' &&
                    typeof parsed.ownerPeerId === 'string' &&
                    typeof parsed.ownerPublicKey === 'string' &&
                    typeof parsed.ownerSignature === 'string' &&
                    typeof parsed.ownerProofVersion === 'string'
                ) {
                    return parsed as AtomicOwnerClaim
                }
            } catch {
                // Fall back to legacy fields if malformed
            }
        }

        const ownerId = ownerRef.get('ownerId')
        const ownerTimestamp = ownerRef.get('ownerTimestamp')
        const ownerPeerId = ownerRef.get('ownerPeerId')
        const ownerPublicKey = ownerRef.get('ownerPublicKey')
        const ownerSignature = ownerRef.get('ownerSignature')
        const ownerProofVersion = ownerRef.get('ownerProofVersion')
        if (
            ownerId &&
            ownerTimestamp &&
            ownerPeerId &&
            ownerPublicKey &&
            ownerSignature &&
            ownerProofVersion
        ) {
            return {
                ownerId,
                ownerTimestamp,
                ownerPeerId,
                ownerPublicKey,
                ownerSignature,
                ownerProofVersion
            }
        }
        return null
    }

    /**
     * Verify the ECDSA ownership proof recorded in `metadata` Y.Map.
     * Rejects unkeyed SHA-256 or unsigned ownership claims.
     */
    private async verifyOwnerProof(
        spaceId: string,
        ownerRef: Y.Map<string>
    ): Promise<VerifiedOwnerInfo | null> {
        const key = normalizeRoomId(spaceId)
        const claim = this.readOwnerClaimFields(ownerRef)
        const owner = roomOwner(key)
        if (!claim || claim.ownerProofVersion !== ownerProofVersion(key) ||
            (owner && (claim.ownerPeerId !== owner || claim.ownerId !== owner))) {
            return null
        }

        const parsedTimestamp = Number(claim.ownerTimestamp)
        if (!Number.isFinite(parsedTimestamp) || parsedTimestamp <= 0) {
            return null
        }

        const payload = buildOwnerProofPayload(key, claim.ownerId, claim.ownerTimestamp, claim.ownerPeerId)
        const valid = await verifyPayloadSignature(payload, claim.ownerSignature, claim.ownerPublicKey, claim.ownerPeerId)
        if (!valid) {
            securityLog.peerRejected(claim.ownerPeerId, key, 'invalid_owner_ecdsa_proof')
            console.warn('[MemberSync] Rejected forged/invalid ECDSA owner proof for space:', key)
            return null
        }

        await registerPeer(key, claim.ownerPeerId, claim.ownerPublicKey)
        return {
            ownerId: claim.ownerId,
            ownerPeerId: claim.ownerPeerId,
            ownerPublicKey: claim.ownerPublicKey,
            ownerTimestamp: parsedTimestamp
        }
    }

    private getPinnedOwner(spaceId: string): VerifiedOwnerInfo | null {
        const key = normalizeRoomId(spaceId)
        const inMemory = this.verifiedOwners.get(key)
        if (inMemory) return inMemory
        if (roomOwner(key)) return null // V3 signs its owner metadata again on every load.
        const persisted = loadPinnedOwner(key)
        if (persisted) {
            this.verifiedOwners.set(key, persisted)
            return persisted
        }
        return null
    }

    private pinVerifiedOwner(spaceId: string, owner: VerifiedOwnerInfo): void {
        const key = normalizeRoomId(spaceId)
        this.verifiedOwners.set(key, owner)
        if (!roomOwner(key)) savePinnedOwner(key, owner)
    }

    private async refreshVerifiedOwner(spaceId: string, ownerRef: Y.Map<string>): Promise<VerifiedOwnerInfo | null> {
        const key = normalizeRoomId(spaceId)
        const existing = this.getPinnedOwner(key)
        const verified = await this.verifyOwnerProof(key, ownerRef)

        if (!verified) {
            return existing ?? null
        }

        // Once a room has a verified pinned owner, NEVER allow a competing remote ownerId
        // (even with a backdated smaller ownerTimestamp) to hijack ownership.
        if (!existing) {
            this.pinVerifiedOwner(key, verified)
            return verified
        }

        if (
            verified.ownerId === existing.ownerId &&
            verified.ownerPeerId === existing.ownerPeerId &&
            verified.ownerPublicKey === existing.ownerPublicKey
        ) {
            return existing
        }

        securityLog.peerRejected(verified.ownerPeerId, key, 'competing_owner_hijack_attempt')
        console.warn('[MemberSync] Rejected competing owner claim against pinned owner:', verified.ownerId)
        return existing
    }

    private async verifyRoleGrantRecord(
        spaceId: string,
        doc: Y.Doc,
        record: RoleGrantRecord
    ): Promise<boolean> {
        const key = normalizeRoomId(spaceId)
        if (
            !record ||
            typeof record.userId !== 'string' ||
            typeof record.role !== 'string' ||
            typeof record.grantedBy !== 'string' ||
            typeof record.grantedAt !== 'number' ||
            typeof record.initiatorPeerId !== 'string' ||
            typeof record.initiatorPublicKey !== 'string' ||
            typeof record.signature !== 'string'
        ) {
            return false
        }
        if (record.role === 'owner' || (roomOwner(key) && record.grantedBy !== record.initiatorPeerId)) return false

        const ownerRef = doc.getMap<string>('metadata')
        const verifiedOwner = this.getPinnedOwner(key) || await this.refreshVerifiedOwner(key, ownerRef)
        if (!verifiedOwner) return false

        // Admin grants MUST be cryptographically signed by the verified room owner
        if (record.role === 'admin') {
            if (
                record.grantedBy !== verifiedOwner.ownerId ||
                record.initiatorPeerId !== verifiedOwner.ownerPeerId ||
                record.initiatorPublicKey !== verifiedOwner.ownerPublicKey
            ) {
                securityLog.peerRejected(record.initiatorPeerId, key, 'unauthorized_admin_role_grant')
                return false
            }
        } else if (record.grantedBy === verifiedOwner.ownerId) {
            if (
                record.initiatorPeerId !== verifiedOwner.ownerPeerId ||
                record.initiatorPublicKey !== verifiedOwner.ownerPublicKey
            ) {
                return false
            }
        } else {
            const membersMap = doc.getMap<SyncedMember>('members')
            const granter = membersMap.get(record.grantedBy)
            if (!granter?.peerId || granter.peerId !== record.initiatorPeerId) {
                return false
            }
            const granterRole = this.getResolvedRole(key, doc, record.grantedBy)
            if (!granterRole || !canManageRole(granterRole, record.role)) {
                return false
            }
        }

        const payload = buildRoleGrantPayload(key, record)
        return verifyPayloadSignature(payload, record.signature, record.initiatorPublicKey, record.initiatorPeerId)
    }

    private async refreshVerifiedRoleGrants(spaceId: string, doc: Y.Doc): Promise<void> {
        const key = normalizeRoomId(spaceId)
        if (this.spaceDocs.get(key) !== doc) return

        const roleGrantsMap = doc.getMap<RoleGrantRecord>('roleGrants')
        const verified = new Map<string, RoleGrantRecord>()
        const entries = Array.from(roleGrantsMap.entries())

        for (const [uid, record] of entries) {
            if (!record) continue
            const ok = await this.verifyRoleGrantRecord(key, doc, record)
            if (ok && record.userId === uid) {
                verified.set(uid, record)
            }
        }

        if (this.spaceDocs.get(key) !== doc) return
        this.verifiedRoleGrants.set(key, verified)
    }

    private async refreshVerifiedBans(spaceId: string, doc: Y.Doc): Promise<void> {
        const key = normalizeRoomId(spaceId)
        if (this.spaceDocs.get(key) !== doc) return

        const bannedRecordsMap = doc.getMap<BannedMemberRecord>('bannedRecords')
        const verified = new Map<string, BannedMemberRecord>()
        const entries = Array.from(bannedRecordsMap.entries())

        for (const [uid, record] of entries) {
            if (!record) continue
            const ok = await this.verifyBanRecord(key, doc, record)
            if (ok) {
                verified.set(record.userId || uid, record)
            }
        }

        if (this.spaceDocs.get(key) !== doc) return
        this.verifiedBans.set(key, verified)
    }

    private getResolvedRole(spaceId: string, doc: Y.Doc, userId: string): WorkspaceRole | null {
        const key = normalizeRoomId(spaceId)
        const verifiedOwner = this.getPinnedOwner(key)
        if (verifiedOwner && verifiedOwner.ownerId === userId) {
            return 'owner'
        }
        const membersMap = doc.getMap<SyncedMember>('members')
        const member = membersMap.get(userId)
        if (!member) return null
        // Never trust a self-asserted 'owner' role in membersMap without a verified owner proof
        if (member.role === 'owner') {
            return verifiedOwner?.ownerId === userId ? 'owner' : 'member'
        }
        // Require a verified owner-signed RoleGrantRecord before resolving any peer as 'admin'
        if (member.role === 'admin') {
            const grant = this.verifiedRoleGrants.get(key)?.get(userId)
            return grant && grant.role === 'admin' ? 'admin' : 'member'
        }
        return member.role
    }

    private async verifyBanRecord(
        spaceId: string,
        doc: Y.Doc,
        record: BannedMemberRecord
    ): Promise<boolean> {
        const key = normalizeRoomId(spaceId)
        if (
            !record ||
            typeof record.userId !== 'string' ||
            typeof record.bannedBy !== 'string' ||
            typeof record.bannedAt !== 'number' ||
            typeof record.initiatorPeerId !== 'string' ||
            typeof record.initiatorPublicKey !== 'string' ||
            typeof record.signature !== 'string'
        ) {
            return false
        }

        if (roomOwner(key) && (record.bannedBy !== record.initiatorPeerId || record.userId !== record.targetPeerId)) return false

        const ownerRef = doc.getMap<string>('metadata')
        const verifiedOwner = this.getPinnedOwner(key) || await this.refreshVerifiedOwner(key, ownerRef)
        if (verifiedOwner && record.userId === verifiedOwner.ownerId) {
            return false
        }
        if (verifiedOwner && record.targetPeerId && record.targetPeerId === verifiedOwner.ownerPeerId) {
            return false
        }

        const payload = buildBanRecordPayload(key, record)
        const sigValid = await verifyPayloadSignature(
            payload,
            record.signature,
            record.initiatorPublicKey,
            record.initiatorPeerId
        )
        if (!sigValid) {
            securityLog.peerRejected(record.initiatorPeerId, key, 'invalid_ban_record_signature')
            return false
        }

        let initiatorRole: WorkspaceRole | null = null
        if (verifiedOwner && record.bannedBy === verifiedOwner.ownerId) {
            if (
                verifiedOwner.ownerPeerId !== record.initiatorPeerId ||
                verifiedOwner.ownerPublicKey !== record.initiatorPublicKey
            ) {
                securityLog.peerRejected(record.initiatorPeerId, key, 'ban_record_owner_impersonation')
                return false
            }
            initiatorRole = 'owner'
        } else {
            const membersMap = doc.getMap<SyncedMember>('members')
            const initiatorMember = membersMap.get(record.bannedBy)
            // Fail closed when initiatorMember.peerId is missing or mismatched
            if (!initiatorMember?.peerId || initiatorMember.peerId !== record.initiatorPeerId) {
                securityLog.peerRejected(record.initiatorPeerId, key, 'ban_record_member_impersonation')
                return false
            }
            initiatorRole = this.getResolvedRole(key, doc, record.bannedBy)
        }

        if (!initiatorRole) return false
        const targetRole: WorkspaceRole = record.role === 'owner' ? 'member' : (record.role || 'member')
        return canBan(initiatorRole, targetRole)
    }

    private findMatchingBanRecord(
        bannedRecordsMap: Y.Map<BannedMemberRecord>,
        userId: string,
        localPeerId?: string | null
    ): BannedMemberRecord | undefined {
        const direct = bannedRecordsMap.get(userId)
        if (direct) return direct
        if (!localPeerId) return undefined
        for (const [, record] of bannedRecordsMap.entries()) {
            if (record && record.targetPeerId && record.targetPeerId === localPeerId) {
                return record
            }
        }
        return undefined
    }

    private async enforceLocalBanIfNeeded(
        spaceId: string,
        doc: Y.Doc,
        userId: string
    ): Promise<boolean> {
        const key = normalizeRoomId(spaceId)
        if (this.banningInProgress.has(key)) return true
        if (this.spaceDocs.get(key) !== doc) return false

        const ownerRef = doc.getMap<string>('metadata')
        const verifiedOwner = this.getPinnedOwner(key) || await this.refreshVerifiedOwner(key, ownerRef)
        const localPeerId = getLocalIdentity()?.peerId
        if (verifiedOwner && (verifiedOwner.ownerId === userId || (localPeerId && verifiedOwner.ownerPeerId === localPeerId))) {
            return false
        }

        // ONLY enforce bans backed by a cryptographically verified bannedRecords entry (ignore unsigned bannedMap alone)
        const bannedRecordsMap = doc.getMap<BannedMemberRecord>('bannedRecords')
        const record = this.findMatchingBanRecord(bannedRecordsMap, userId, localPeerId)
        if (!record) return false

        const valid = await this.verifyBanRecord(key, doc, record)
        if (!valid) {
            console.warn('[MemberSync] Ignored invalid/unauthorized durable ban record for:', userId)
            return false
        }

        // Re-check after async verification in case space closed or ban was lifted
        if (this.spaceDocs.get(key) !== doc || this.banningInProgress.has(key)) return false
        if (!this.findMatchingBanRecord(bannedRecordsMap, userId, localPeerId)) return false

        this.banningInProgress.add(key)
        console.warn('[MemberSync] Enforcing durable ban for local user:', userId)
        this.handleBanned(key, record.reason)
        return true
    }

    private attachAwareness(
        spaceId: string,
        doc: Y.Doc,
        awareness: Awareness,
        userId: string,
        displayName: string
    ): void {
        const prevCleanup = this.spaceAwarenessCleanups.get(spaceId)
        if (prevCleanup) {
            prevCleanup()
            this.spaceAwarenessCleanups.delete(spaceId)
        }

        this.spaceAwareness.set(spaceId, awareness)

        const membersMap = doc.getMap<SyncedMember>('members')
        const role = this.getResolvedRole(spaceId, doc, userId) || 'member'

        awareness.setLocalStateField('user', {
            id: userId,
            name: displayName,
            role
        })

        const identityAnnouncement = createIdentityAnnouncement()
        if (identityAnnouncement) {
            awareness.setLocalStateField('peerIdentity', identityAnnouncement)
        }

        const awarenessHandler = async ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }) => {
            if (this.spaceAwareness.get(spaceId) !== awareness) return
            const states = awareness.getStates() as Map<number, AwarenessState>

            if (removed.length > 0) {
                console.log('[MemberSync] Peers disconnected:', removed.length)
            }

            for (const clientId of [...added, ...updated]) {
                if (clientId === awareness.clientID) continue
                const state = states.get(clientId)
                if (!state) continue

                // Register peer ECDSA identity (SPKI -> SHA-256[0..16] === peerId is self-authenticating,
                // so static announcements remain valid across long-running sessions without 5-min expiry)
                if (state.peerIdentity) {
                    const { peerId, publicKey } = state.peerIdentity
                    if (typeof peerId === 'string' && peerId && typeof publicKey === 'string' && publicKey) {
                        if (!isPeerTrusted(spaceId, peerId)) {
                            const registered = await registerPeer(
                                spaceId,
                                peerId,
                                publicKey,
                                state.user?.name
                            )
                            if (registered) {
                                console.log('[MemberSync] Registered peer:', peerId.substring(0, 8))
                            }
                        }
                    }
                }

                const encryptedRoom = isEncryptedRoom(spaceId)

                // Encrypted moderation path
                if (state.encryptedModeration) {
                    if (!isRoomEncryptionReady(spaceId)) {
                        console.warn('[MemberSync] Cannot verify encrypted moderation before room key is ready')
                        continue
                    }
                    const decrypted = await decryptModerationPayload(spaceId, state.encryptedModeration)
                    if (decrypted) {
                        await this.verifyAndHandleModeration(spaceId, decrypted, state, doc, userId, true)
                    } else {
                        securityLog.peerRejected(state.peerIdentity?.peerId || 'unknown', spaceId, 'moderation_decrypt_failed')
                    }
                    continue
                }

                // Plaintext moderation path — strictly REJECTED in encrypted rooms
                if (state.moderation) {
                    if (encryptedRoom) {
                        securityLog.peerRejected(
                            state.peerIdentity?.peerId || 'unknown',
                            spaceId,
                            'plaintext_moderation_in_encrypted_room'
                        )
                        console.warn('[MemberSync] Rejected plaintext moderation action in encrypted room')
                        continue
                    }
                    await this.verifyAndHandleModeration(spaceId, state.moderation, state, doc, userId, false)
                }
            }

            // Refresh online presence in store whenever awareness changes
            if (added.length > 0 || updated.length > 0 || removed.length > 0) {
                const ownerId = this.getPinnedOwner(spaceId)?.ownerId || ''
                this.syncMembersToStore(spaceId, doc, membersMap, ownerId)
            }
        }

        awareness.on('change', awarenessHandler)
        this.spaceAwarenessCleanups.set(spaceId, () => {
            try {
                awareness.off('change', awarenessHandler)
            } catch {
                // Ignore if awareness already destroyed
            }
        })
    }

    /**
     * Rebind live Awareness after a WebrtcProvider reconnect (e.g. room password change)
     * so presence and moderation actions stay connected to the active provider.
     */
    updateAwareness(spaceId: string, awareness: Awareness): void {
        const key = this.resolveSpaceKey(spaceId)
        const doc = this.spaceDocs.get(key)
        const localUser = this.spaceLocalUsers.get(key)
        if (!doc || !localUser) return
        if (this.spaceAwareness.get(key) === awareness) return

        this.attachAwareness(key, doc, awareness, localUser.userId, localUser.displayName)
        const membersMap = doc.getMap<SyncedMember>('members')
        const ownerId = this.getPinnedOwner(key)?.ownerId || ''
        this.syncMembersToStore(key, doc, membersMap, ownerId)
        console.log('[MemberSync] Updated awareness binding for space:', key)
    }

    /**
     * Initialize member sync for a space with ECDSA identity and verified ownership.
     */
    async initializeSpace(
        spaceId: string,
        doc: Y.Doc,
        awareness: Awareness,
        userId: string,
        displayName: string
    ): Promise<void> {
        const key = this.resolveSpaceKey(spaceId)
        const genesisOwner = roomOwner(key)
        if (genesisOwner && p2pService.getRoomAuthInfo(key).status !== 'authenticated') return
        if (this.spaceDocs.has(key)) {
            if (this.spaceAwareness.get(key) !== awareness) {
                this.updateAwareness(key, awareness)
            }
            console.log('[MemberSync] Already initialized for space:', key)
            return
        }

        console.log('[MemberSync] Initializing for space:', key)

        this.spaceDocs.set(key, doc)
        this.spaceStoreKeys.set(key, spaceId)
        this.spaceAwareness.set(key, awareness)
        this.spaceLocalUsers.set(key, { userId, displayName })
        this.handledRemoteActions.set(key, new Set())
        this.verifiedBans.set(key, new Map())
        this.verifiedRoleGrants.set(key, new Map())
        this.banningInProgress.delete(key)

        let localIdentity = getLocalIdentity()
        try {
            localIdentity = await initializeLocalIdentity()
            if (localIdentity) {
                console.log('[MemberSync] Local peer identity:', localIdentity.peerId.substring(0, 8) + '...')
            }
        } catch (e) {
            console.error('[MemberSync] Failed to initialize peer identity:', e)
        }

        const membersMap = doc.getMap<SyncedMember>('members')
        const bannedRecordsMap = doc.getMap<BannedMemberRecord>('bannedRecords')
        const roleGrantsMap = doc.getMap<RoleGrantRecord>('roleGrants')
        const ownerRef = doc.getMap<string>('metadata')

        // Bail if cleaned up while awaiting identity init
        if (this.spaceDocs.get(key) !== doc) return

        if (genesisOwner) {
            if (!localIdentity || p2pService.getRoomAuthInfo(key).status !== 'authenticated') {
                this.cleanup(key)
                return
            }
            userId = localIdentity.peerId
            useMemberStore.setState({ userId, localUserId: userId })
            this.spaceLocalUsers.set(key, { userId, displayName })
        }

        // Load any locally pinned owner first, then verify existing owner proof or create an atomic ECDSA claim
        const pinnedOwner = this.getPinnedOwner(key)
        const existingClaim = this.readOwnerClaimFields(ownerRef)
        let verifiedOwner: VerifiedOwnerInfo | null = pinnedOwner

        if (!existingClaim && !pinnedOwner && (!genesisOwner || localIdentity?.peerId === genesisOwner)) {
            // Check verified durable ban records before claiming ownership
            await this.refreshVerifiedBans(key, doc)
            if (this.findMatchingBanRecord(bannedRecordsMap, userId, localIdentity?.peerId)) {
                const enforced = await this.enforceLocalBanIfNeeded(key, doc, userId)
                if (enforced) return
            }

            const timestamp = Date.now().toString()
            const peerId = localIdentity?.peerId
            if (peerId) {
                const payload = buildOwnerProofPayload(key, userId, timestamp, peerId)
                const signed = await signPayload(payload)
                if (signed) {
                    const atomicClaim: AtomicOwnerClaim = {
                        ownerId: userId,
                        ownerTimestamp: timestamp,
                        ownerPeerId: signed.peerId,
                        ownerPublicKey: signed.publicKey,
                        ownerSignature: signed.signature,
                        ownerProofVersion: ownerProofVersion(key)
                    }
                    doc.transact(() => {
                        // Atomic JSON claim prevents multi-key CRDT tearing; legacy keys kept for backward compatibility
                        ownerRef.set('ownerClaim', JSON.stringify(atomicClaim))
                        ownerRef.set('ownerId', userId)
                        ownerRef.set('ownerTimestamp', timestamp)
                        ownerRef.set('ownerPeerId', signed.peerId)
                        ownerRef.set('ownerPublicKey', signed.publicKey)
                        ownerRef.set('ownerSignature', signed.signature)
                        ownerRef.set('ownerProofVersion', ownerProofVersion(key))
                    })
                    verifiedOwner = {
                        ownerId: userId,
                        ownerPeerId: signed.peerId,
                        ownerPublicKey: signed.publicKey,
                        ownerTimestamp: Number(timestamp)
                    }
                    this.pinVerifiedOwner(key, verifiedOwner)
                    await registerPeer(key, signed.peerId, signed.publicKey, displayName)
                    console.log('[MemberSync] Set as owner with ECDSA proof:', userId)
                }
            }
        } else {
            verifiedOwner = await this.refreshVerifiedOwner(key, ownerRef)
            if (!verifiedOwner) {
                console.warn('[MemberSync] Existing owner record failed ECDSA verification for space:', key)
            }
        }

        if (this.spaceDocs.get(key) !== doc) return

        // Verify signed role grants & durable ban records before registering local member
        await this.refreshVerifiedRoleGrants(key, doc)
        await this.refreshVerifiedBans(key, doc)
        if (this.spaceDocs.get(key) !== doc) return

        // Enforce cryptographically verified durable ban on startup/rejoin (never blocks verified owner)
        if (
            verifiedOwner?.ownerId !== userId &&
            this.findMatchingBanRecord(bannedRecordsMap, userId, localIdentity?.peerId)
        ) {
            const enforced = await this.enforceLocalBanIfNeeded(key, doc, userId)
            if (enforced) return
        }

        const effectiveOwnerId = verifiedOwner?.ownerId || ''
        const isOwner = effectiveOwnerId === userId
        const existingMember = membersMap.get(userId)
        const resolvedExistingRole = existingMember ? this.getResolvedRole(key, doc, userId) : null
        const role: WorkspaceRole = isOwner ? 'owner' : (resolvedExistingRole || 'member')

        if (
            !existingMember ||
            (localIdentity && existingMember.peerId !== localIdentity.peerId) ||
            (displayName && existingMember.displayName !== displayName)
        ) {
            doc.transact(() => {
                membersMap.set(userId, {
                    userId,
                    displayName: displayName || existingMember?.displayName || 'Anonymous User',
                    role,
                    permissions: existingMember?.permissions || { ...DEFAULT_PERMISSIONS[role] },
                    joinedAt: existingMember?.joinedAt || Date.now(),
                    isBanned: false,
                    peerId: localIdentity?.peerId,
                    publicKey: localIdentity?.publicKey
                })
            })
            console.log('[MemberSync] Registered local member:', userId, role)
        }

        const memberObserver = () => {
            if (this.spaceDocs.get(key) !== doc) return
            const ownerId = this.getPinnedOwner(key)?.ownerId || ''
            this.syncMembersToStore(key, doc, membersMap, ownerId)
        }

        const bannedRecordsObserver = () => {
            void this.refreshVerifiedBans(key, doc).then(() => {
                if (this.spaceDocs.get(key) !== doc) return
                const ownerId = this.getPinnedOwner(key)?.ownerId || ''
                this.syncMembersToStore(key, doc, membersMap, ownerId)
                const myPeerId = getLocalIdentity()?.peerId
                if (ownerId !== userId && this.findMatchingBanRecord(bannedRecordsMap, userId, myPeerId)) {
                    void this.enforceLocalBanIfNeeded(key, doc, userId)
                }
            })
        }

        const roleGrantsObserver = () => {
            void this.refreshVerifiedRoleGrants(key, doc).then(() => {
                if (this.spaceDocs.get(key) !== doc) return
                const ownerId = this.getPinnedOwner(key)?.ownerId || ''
                this.syncMembersToStore(key, doc, membersMap, ownerId)
            })
        }

        const ownerObserver = () => {
            void this.refreshVerifiedOwner(key, ownerRef).then(async (owner) => {
                if (this.spaceDocs.get(key) !== doc) return
                await this.refreshVerifiedRoleGrants(key, doc)
                await this.refreshVerifiedBans(key, doc)
                if (this.spaceDocs.get(key) !== doc) return
                const ownerId = owner?.ownerId || ''
                this.syncMembersToStore(key, doc, membersMap, ownerId)
                const myPeerId = getLocalIdentity()?.peerId
                if (ownerId !== userId && this.findMatchingBanRecord(bannedRecordsMap, userId, myPeerId)) {
                    void this.enforceLocalBanIfNeeded(key, doc, userId)
                }
            })
        }

        membersMap.observe(memberObserver)
        bannedRecordsMap.observe(bannedRecordsObserver)
        roleGrantsMap.observe(roleGrantsObserver)
        ownerRef.observe(ownerObserver)

        // Attach to whichever awareness is currently latest (may have swapped while awaiting identity init)
        const activeAwareness = this.spaceAwareness.get(key) || awareness
        this.attachAwareness(key, doc, activeAwareness, userId, displayName)

        // Initial reactive store sync
        this.syncMembersToStore(key, doc, membersMap, effectiveOwnerId)

        this.unsubscribers.set(key, () => {
            membersMap.unobserve(memberObserver)
            bannedRecordsMap.unobserve(bannedRecordsObserver)
            roleGrantsMap.unobserve(roleGrantsObserver)
            ownerRef.unobserve(ownerObserver)
            const cleanupAwareness = this.spaceAwarenessCleanups.get(key)
            if (cleanupAwareness) {
                cleanupAwareness()
                this.spaceAwarenessCleanups.delete(key)
            }
        })

        console.log('[MemberSync] Initialization complete for:', key)
    }

    /**
     * Sync Y.Map members and cryptographically verified durable banned records to Zustand store
     * using IMMUTABLE setState updates so subscribed React components always re-render on P2P changes.
     * Unsigned `banned` Y.Map entries without verified `bannedRecords` are strictly ignored.
     */
    private syncMembersToStore(
        spaceId: string,
        doc: Y.Doc,
        membersMap: Y.Map<SyncedMember>,
        ownerId: string
    ): void {
        const key = normalizeRoomId(spaceId)
        const storeKey = this.getStoreKey(key)
        const verifiedBansMap = this.verifiedBans.get(key) ?? new Map<string, BannedMemberRecord>()

        const bannedUsersSet = new Set<string>()
        const bannedPeerIdsSet = new Set<string>()
        verifiedBansMap.forEach((record, uid) => {
            if (record && uid !== ownerId) {
                bannedUsersSet.add(uid)
                if (record.targetPeerId) bannedPeerIdsSet.add(record.targetPeerId)
            }
        })

        const members: WorkspaceMember[] = []
        membersMap.forEach((member, id) => {
            if (roomOwner(key) && (!member || id !== member.userId || id !== member.peerId || !/^[0-9a-f]{64}$/.test(id))) return
            const isBannedById = bannedUsersSet.has(member.userId)
            const isBannedByPeer = Boolean(member.peerId && bannedPeerIdsSet.has(member.peerId))
            if ((isBannedById || isBannedByPeer) && member.userId !== ownerId) return

            const safeRole: WorkspaceRole =
                this.getResolvedRole(key, doc, member.userId) ?? 'member'
            members.push({
                ...member,
                role: safeRole,
                isBanned: false,
                isOnline: this.isUserOnline(key, member.userId)
            })
        })

        const bannedMembersById = new Map<string, WorkspaceMember>()
        verifiedBansMap.forEach((record, uid) => {
            if (!record || uid === ownerId) return
            const safeRole: WorkspaceRole = record.role === 'owner' ? 'member' : (record.role || 'member')
            bannedMembersById.set(uid, {
                userId: record.userId || uid,
                displayName: record.displayName || uid,
                role: safeRole,
                permissions: { ...DEFAULT_PERMISSIONS.viewer },
                joinedAt: record.joinedAt || record.bannedAt || Date.now(),
                isOnline: false,
                isBanned: true,
                bannedAt: record.bannedAt,
                bannedBy: record.bannedByName || record.bannedBy,
                banReason: record.reason
            })
        })

        const bannedMembers = Array.from(bannedMembersById.values()).sort(
            (a, b) => (b.bannedAt ?? 0) - (a.bannedAt ?? 0)
        )
        const bannedUsers = Array.from(bannedUsersSet)

        useMemberStore.setState((state) => {
            const currentInfo = state.spaceMembers[storeKey] ?? state.spaceMembers[key]
            const nextInfo = {
                ownerId,
                members,
                bannedUsers,
                bannedMembers,
                pendingActions: currentInfo?.pendingActions ?? []
            }
            const nextSpaceMembers = {
                ...state.spaceMembers,
                [storeKey]: nextInfo
            }
            if (storeKey !== key) {
                nextSpaceMembers[key] = nextInfo
            }
            return { spaceMembers: nextSpaceMembers }
        })
    }

    private isUserOnline(spaceId: string, userId: string): boolean {
        const awareness = this.spaceAwareness.get(spaceId)
        if (!awareness) return false

        const states = awareness.getStates() as Map<number, AwarenessState>
        for (const [, state] of states) {
            if (state.user?.id === userId) return true
        }
        return false
    }

    /**
     * Cryptographically authenticate the moderation sender before checking
     * role/permission authorization in `handleModerationAction`.
     */
    private async verifyAndHandleModeration(
        spaceId: string,
        rawPayload: SignedModerationEnvelope | ModerationAction,
        senderState: AwarenessState,
        doc: Y.Doc,
        myUserId: string,
        wasEncrypted: boolean
    ): Promise<void> {
        if (!isSignedModerationEnvelope(rawPayload)) {
            securityLog.peerRejected(
                senderState.peerIdentity?.peerId || 'unknown',
                spaceId,
                'unsigned_moderation_action'
            )
            console.warn('[MemberSync] Rejected unsigned moderation action')
            return
        }

        const { action, peerId, publicKey, signature } = rawPayload
        if (!action?.type || !action.targetUserId || !action.initiatorId || typeof action.timestamp !== 'number') {
            return
        }

        // Deduplicate already-processed remote actions
        const dedupKey = `${action.type}:${action.initiatorId}:${action.targetUserId}:${action.timestamp}`
        const handled = this.handledRemoteActions.get(spaceId)
        if (handled?.has(dedupKey)) return

        // Verify timestamp freshness
        const now = Date.now()
        if (now - action.timestamp > MAX_ACTION_AGE_MS || action.timestamp - now > MAX_FUTURE_SKEW_MS) {
            console.warn('[MemberSync] Rejected stale moderation action from:', action.initiatorId)
            return
        }

        // Verify sender's awareness user/identity matches the signed moderation claims
        if (senderState.user?.id && senderState.user.id !== action.initiatorId) {
            securityLog.peerRejected(peerId, spaceId, 'moderation_initiator_mismatch')
            console.warn('[MemberSync] Rejected moderation with mismatched initiatorId')
            return
        }
        if (senderState.peerIdentity?.peerId && senderState.peerIdentity.peerId !== peerId) {
            securityLog.peerRejected(peerId, spaceId, 'moderation_peer_id_mismatch')
            console.warn('[MemberSync] Rejected moderation with mismatched peerId')
            return
        }

        // Verify ECDSA signature and peerId binding
        if (roomOwner(spaceId) && action.initiatorId !== peerId) return
        const canonicalPayload = buildModerationPayload(spaceId, action)
        const signatureValid = await verifyPayloadSignature(canonicalPayload, signature, publicKey, peerId)
        if (!signatureValid) {
            securityLog.peerRejected(peerId, spaceId, 'invalid_moderation_signature')
            console.warn('[MemberSync] Rejected moderation action with invalid ECDSA signature')
            return
        }

        // In encrypted rooms, sender must also be registered/trusted via peerAuth
        if (wasEncrypted && !isPeerTrusted(spaceId, peerId)) {
            const registered = await registerPeer(spaceId, peerId, publicKey, senderState.user?.name)
            if (!registered) {
                securityLog.peerRejected(peerId, spaceId, 'untrusted_moderation_peer')
                return
            }
        }

        // Ensure signing key matches the registered owner/member identity (fail closed if peerId missing)
        const ownerRef = doc.getMap<string>('metadata')
        const verifiedOwner = this.getPinnedOwner(spaceId) || await this.refreshVerifiedOwner(spaceId, ownerRef)
        const membersMap = doc.getMap<SyncedMember>('members')
        const initiatorMember = membersMap.get(action.initiatorId)

        if (verifiedOwner && action.initiatorId === verifiedOwner.ownerId) {
            if (verifiedOwner.ownerPeerId !== peerId || verifiedOwner.ownerPublicKey !== publicKey) {
                securityLog.peerRejected(peerId, spaceId, 'owner_key_impersonation')
                console.warn('[MemberSync] Rejected moderation impersonating workspace owner')
                return
            }
        } else if (!initiatorMember?.peerId || initiatorMember.peerId !== peerId) {
            securityLog.peerRejected(peerId, spaceId, 'member_key_impersonation')
            console.warn('[MemberSync] Rejected moderation with missing or mismatched initiator peerId')
            return
        }

        handled?.add(dedupKey)
        if (handled && handled.size > 500) {
            const first = handled.values().next().value
            if (first !== undefined) handled.delete(first)
        }

        this.handleModerationAction(spaceId, action, doc, myUserId)
    }

    /**
     * Enforce strict role/permission authorization before acting on any moderation event.
     * Guests, viewers, members, or unverified peers can NEVER kick/ban an admin or owner,
     * and nobody can ever kick or ban the workspace owner.
     */
    private handleModerationAction(
        spaceId: string,
        action: ModerationAction,
        doc: Y.Doc,
        myUserId: string
    ): void {
        const verifiedOwner = this.getPinnedOwner(spaceId)
        const verifiedOwnerId = verifiedOwner?.ownerId || null
        const initiatorRole = this.getResolvedRole(spaceId, doc, action.initiatorId)

        if (!initiatorRole) {
            securityLog.peerRejected(action.initiatorId, spaceId, 'moderation_unknown_initiator')
            console.warn('[MemberSync] Rejected moderation from unknown initiator:', action.initiatorId)
            return
        }

        const targetRole: WorkspaceRole =
            verifiedOwnerId && action.targetUserId === verifiedOwnerId
                ? 'owner'
                : this.getResolvedRole(spaceId, doc, action.targetUserId) || 'member'

        if (action.type === 'kick') {
            if (
                action.initiatorId === action.targetUserId ||
                targetRole === 'owner' ||
                (verifiedOwnerId !== null && action.targetUserId === verifiedOwnerId) ||
                !canKick(initiatorRole, targetRole)
            ) {
                securityLog.peerRejected(action.initiatorId, spaceId, 'unauthorized_kick')
                console.warn(
                    `[MemberSync] Rejected unauthorized kick: ${action.initiatorId} (${initiatorRole}) -> ${action.targetUserId} (${targetRole})`
                )
                return
            }
        } else if (action.type === 'ban') {
            if (
                action.initiatorId === action.targetUserId ||
                targetRole === 'owner' ||
                (verifiedOwnerId !== null && action.targetUserId === verifiedOwnerId) ||
                !canBan(initiatorRole, targetRole)
            ) {
                securityLog.peerRejected(action.initiatorId, spaceId, 'unauthorized_ban')
                console.warn(
                    `[MemberSync] Rejected unauthorized ban: ${action.initiatorId} (${initiatorRole}) -> ${action.targetUserId} (${targetRole})`
                )
                return
            }
        } else if (action.type === 'unban') {
            if (initiatorRole !== 'owner' && initiatorRole !== 'admin') {
                securityLog.peerRejected(action.initiatorId, spaceId, 'unauthorized_unban')
                console.warn(`[MemberSync] Rejected unauthorized unban from ${action.initiatorId} (${initiatorRole})`)
                return
            }
        } else {
            return
        }

        console.log('[MemberSync] Applying authorized moderation action:', action.type, 'by', initiatorRole)

        if (action.targetUserId === myUserId) {
            if (action.type === 'kick') {
                console.warn('[MemberSync] Removed from workspace by authorized moderator')
                this.handleKicked(spaceId)
            } else if (action.type === 'ban') {
                console.warn('[MemberSync] Banned from workspace by authorized moderator')
                doc.transact(() => {
                    const bannedMap = doc.getMap<boolean>('banned')
                    bannedMap.set(myUserId, true)
                })
                this.handleBanned(spaceId, action.reason)
            }
        }

        if (action.type === 'unban') {
            doc.transact(() => {
                const bannedMap = doc.getMap<boolean>('banned')
                const bannedRecordsMap = doc.getMap<BannedMemberRecord>('bannedRecords')
                bannedMap.delete(action.targetUserId)
                bannedRecordsMap.delete(action.targetUserId)
            })
        }
    }

    /**
     * Leave the space cleanly without blocking `alert()` or `window.location.reload()`.
     */
    private leaveRemovedSpace(spaceId: string): void {
        const key = this.resolveSpaceKey(spaceId)
        this.cleanup(key)
        p2pService.disconnect(key)
        disableRoomEncryption(key)

        const ui = useUiStore.getState()
        ui.closeCollaboration()

        const app = useAppStore.getState()
        if (app.currentSpace && normalizeRoomId(app.currentSpace.id) === key) {
            app.setCurrentSpace(null)
        }
    }

    private handleKicked(spaceId: string): void {
        useNotificationStore.getState().addNotification(
            'You have been removed from this workspace.',
            'warning',
            8000
        )
        this.leaveRemovedSpace(spaceId)
    }

    private handleBanned(spaceId: string, reason?: string): void {
        const suffix = reason ? ` Reason: ${reason}` : ''
        useNotificationStore.getState().addNotification(
            `You have been banned from this workspace.${suffix}`,
            'error',
            10000
        )
        this.leaveRemovedSpace(spaceId)
    }

    private async broadcastModerationAction(
        spaceId: string,
        awareness: Awareness,
        action: ModerationAction
    ): Promise<boolean> {
        const canonical = buildModerationPayload(spaceId, action)
        const signed = await signPayload(canonical)
        if (!signed) {
            console.error('[MemberSync] Cannot sign moderation action without peer identity')
            return false
        }

        const envelope: SignedModerationEnvelope = {
            action,
            peerId: signed.peerId,
            publicKey: signed.publicKey,
            signature: signed.signature
        }

        if (isEncryptedRoom(spaceId)) {
            const encrypted = await encryptModerationPayload(spaceId, envelope)
            if (!encrypted) {
                console.error('[MemberSync] Refusing to send plaintext moderation in encrypted room')
                return false
            }
            awareness.setLocalStateField('encryptedModeration', encrypted)
            awareness.setLocalStateField('moderation', null)
        } else {
            awareness.setLocalStateField('moderation', envelope)
            awareness.setLocalStateField('encryptedModeration', null)
        }

        const key = normalizeRoomId(spaceId)
        const existingTimer = this.moderationClearTimers.get(key)
        if (existingTimer) {
            clearTimeout(existingTimer)
            this.moderationClearTimers.delete(key)
        }

        const timer = setTimeout(() => {
            this.moderationClearTimers.delete(key)
            if (this.spaceAwareness.get(key) !== awareness) return
            awareness.setLocalStateField('moderation', null)
            awareness.setLocalStateField('encryptedModeration', null)
        }, 1000)
        const maybeTimer = timer as unknown as { unref?: () => void }
        maybeTimer.unref?.()
        this.moderationClearTimers.set(key, timer)

        return true
    }

    async kickMember(spaceId: string, targetUserId: string): Promise<boolean> {
        const key = this.resolveSpaceKey(spaceId)
        const awareness = this.spaceAwareness.get(key)
        const doc = this.spaceDocs.get(key)
        const store = useMemberStore.getState()

        if (!awareness || !doc) {
            console.error('[MemberSync] No awareness/doc for space:', spaceId)
            return false
        }

        const myUserId = store.userId
        const myRole = this.getResolvedRole(key, doc, myUserId)
        const targetRole = this.getResolvedRole(key, doc, targetUserId) || 'member'
        if (!myRole || myUserId === targetUserId || !canKick(myRole, targetRole)) {
            console.warn('[MemberSync] Local kick blocked: insufficient permissions')
            return false
        }

        const kickAction: ModerationAction = {
            type: 'kick',
            targetUserId,
            initiatorId: myUserId,
            timestamp: Date.now()
        }

        if (roomOwner(key)) {
            if (myUserId !== roomOwner(key)) return false
            await p2pService.removeRoomMember(key, targetUserId)
        }
        const sent = await this.broadcastModerationAction(key, awareness, kickAction)
        if (!sent) return false

        doc.transact(() => {
            const membersMap = doc.getMap<SyncedMember>('members')
            membersMap.delete(targetUserId)
        })

        console.log('[MemberSync] Kicked member:', targetUserId)
        return true
    }

    async banMember(spaceId: string, targetUserId: string, reason?: string): Promise<boolean> {
        const key = this.resolveSpaceKey(spaceId)
        const awareness = this.spaceAwareness.get(key)
        const doc = this.spaceDocs.get(key)
        const store = useMemberStore.getState()

        if (!awareness || !doc) {
            console.error('[MemberSync] No awareness/doc for space:', spaceId)
            return false
        }

        const myUserId = store.userId
        const myRole = this.getResolvedRole(key, doc, myUserId)
        const targetRole = this.getResolvedRole(key, doc, targetUserId) || 'member'
        if (!myRole || myUserId === targetUserId || !canBan(myRole, targetRole)) {
            console.warn('[MemberSync] Local ban blocked: insufficient permissions')
            return false
        }

        const bannedAt = Date.now()
        const membersMap = doc.getMap<SyncedMember>('members')
        const targetMember = membersMap.get(targetUserId)

        const banRecordPayload = buildBanRecordPayload(key, {
            userId: targetUserId,
            targetPeerId: roomOwner(key) ? targetUserId : targetMember?.peerId,
            bannedBy: myUserId,
            bannedAt,
            reason
        })
        const signedRecord = await signPayload(banRecordPayload)
        if (!signedRecord) {
            console.error('[MemberSync] Cannot sign durable ban record without peer identity')
            return false
        }

        const banRecord: BannedMemberRecord = {
            userId: targetUserId,
            targetPeerId: roomOwner(key) ? targetUserId : targetMember?.peerId,
            displayName: targetMember?.displayName || targetUserId,
            role: targetMember?.role === 'owner' ? 'member' : (targetMember?.role || 'member'),
            joinedAt: targetMember?.joinedAt || bannedAt,
            bannedAt,
            bannedBy: myUserId,
            bannedByName: store.displayName,
            reason,
            initiatorPeerId: signedRecord.peerId,
            initiatorPublicKey: signedRecord.publicKey,
            signature: signedRecord.signature
        }

        const banAction: ModerationAction = {
            type: 'ban',
            targetUserId,
            initiatorId: myUserId,
            reason,
            timestamp: bannedAt
        }

        if (roomOwner(key)) {
            if (myUserId !== roomOwner(key)) return false
            await p2pService.removeRoomMember(key, targetUserId)
        }
        const sent = await this.broadcastModerationAction(key, awareness, banAction)
        if (!sent) return false

        // Pre-cache our locally verified signed ban record so synchronous store reads reflect it immediately
        let verifiedMap = this.verifiedBans.get(key)
        if (!verifiedMap) {
            verifiedMap = new Map()
            this.verifiedBans.set(key, verifiedMap)
        }
        verifiedMap.set(targetUserId, banRecord)

        doc.transact(() => {
            const bannedMap = doc.getMap<boolean>('banned')
            const bannedRecordsMap = doc.getMap<BannedMemberRecord>('bannedRecords')
            bannedMap.set(targetUserId, true)
            bannedRecordsMap.set(targetUserId, banRecord)
            membersMap.delete(targetUserId)
        })

        const ownerId = this.getPinnedOwner(key)?.ownerId || ''
        this.syncMembersToStore(key, doc, membersMap, ownerId)

        console.log('[MemberSync] Banned member:', targetUserId, reason)
        return true
    }

    async unbanMember(spaceId: string, targetUserId: string): Promise<boolean> {
        const key = this.resolveSpaceKey(spaceId)
        const doc = this.spaceDocs.get(key)
        const awareness = this.spaceAwareness.get(key)
        const store = useMemberStore.getState()

        if (!doc) {
            console.error('[MemberSync] No doc for space:', spaceId)
            return false
        }

        const myUserId = store.userId
        const myRole = this.getResolvedRole(key, doc, myUserId)
        if (myRole !== 'owner' && myRole !== 'admin') {
            console.warn('[MemberSync] Local unban blocked: insufficient permissions')
            return false
        }

        if (awareness) {
            const unbanAction: ModerationAction = {
                type: 'unban',
                targetUserId,
                initiatorId: myUserId,
                timestamp: Date.now()
            }
            const sent = await this.broadcastModerationAction(key, awareness, unbanAction)
            if (!sent) return false
        }

        this.verifiedBans.get(key)?.delete(targetUserId)

        doc.transact(() => {
            const bannedMap = doc.getMap<boolean>('banned')
            const bannedRecordsMap = doc.getMap<BannedMemberRecord>('bannedRecords')
            bannedMap.delete(targetUserId)
            bannedRecordsMap.delete(targetUserId)
        })

        const membersMap = doc.getMap<SyncedMember>('members')
        const ownerId = this.getPinnedOwner(key)?.ownerId || ''
        this.syncMembersToStore(key, doc, membersMap, ownerId)

        console.log('[MemberSync] Unbanned member:', targetUserId)
        return true
    }

    private async writeSignedRoleGrant(
        key: string,
        doc: Y.Doc,
        targetUserId: string,
        role: WorkspaceRole,
        grantedBy: string
    ): Promise<void> {
        const grantedAt = Date.now()
        const payload = buildRoleGrantPayload(key, {
            userId: targetUserId,
            role,
            grantedBy,
            grantedAt
        })
        const signed = await signPayload(payload)
        if (!signed || this.spaceDocs.get(key) !== doc) return

        const record: RoleGrantRecord = {
            userId: targetUserId,
            role,
            grantedBy,
            grantedAt,
            initiatorPeerId: signed.peerId,
            initiatorPublicKey: signed.publicKey,
            signature: signed.signature
        }

        let grants = this.verifiedRoleGrants.get(key)
        if (!grants) {
            grants = new Map()
            this.verifiedRoleGrants.set(key, grants)
        }
        grants.set(targetUserId, record)

        doc.transact(() => {
            const roleGrantsMap = doc.getMap<RoleGrantRecord>('roleGrants')
            roleGrantsMap.set(targetUserId, record)
        })
    }

    updateMemberRole(spaceId: string, targetUserId: string, role: WorkspaceRole): boolean {
        const key = this.resolveSpaceKey(spaceId)
        const doc = this.spaceDocs.get(key)
        if (!doc) {
            console.error('[MemberSync] No doc for space:', spaceId)
            return false
        }

        const myUserId = useMemberStore.getState().userId
        const myRole = this.getResolvedRole(key, doc, myUserId)
        const targetRole = this.getResolvedRole(key, doc, targetUserId)
        if (
            !myRole ||
            !targetRole ||
            role === 'owner' ||
            targetRole === 'owner' ||
            myUserId === targetUserId ||
            !canManageRole(myRole, targetRole) ||
            !canManageRole(myRole, role)
        ) {
            console.warn('[MemberSync] Role change blocked: insufficient permissions')
            return false
        }

        if (role !== 'admin') {
            this.verifiedRoleGrants.get(key)?.delete(targetUserId)
        }

        doc.transact(() => {
            const membersMap = doc.getMap<SyncedMember>('members')
            const member = membersMap.get(targetUserId)
            if (member) {
                membersMap.set(targetUserId, {
                    ...member,
                    role,
                    permissions: { ...DEFAULT_PERMISSIONS[role] }
                })
            }
        })

        void this.writeSignedRoleGrant(key, doc, targetUserId, role, myUserId)

        console.log('[MemberSync] Updated role:', targetUserId, role)
        return true
    }

    updateMemberPermissions(
        spaceId: string,
        targetUserId: string,
        permissions: Partial<MemberPermissions>
    ): boolean {
        const key = this.resolveSpaceKey(spaceId)
        const doc = this.spaceDocs.get(key)
        if (!doc) {
            console.error('[MemberSync] No doc for space:', spaceId)
            return false
        }

        const myUserId = useMemberStore.getState().userId
        const myRole = this.getResolvedRole(key, doc, myUserId)
        const targetRole = this.getResolvedRole(key, doc, targetUserId)
        if (
            !myRole ||
            !targetRole ||
            targetRole === 'owner' ||
            myUserId === targetUserId ||
            !canManageRole(myRole, targetRole)
        ) {
            console.warn('[MemberSync] Permission update blocked: insufficient permissions')
            return false
        }

        doc.transact(() => {
            const membersMap = doc.getMap<SyncedMember>('members')
            const member = membersMap.get(targetUserId)
            if (member) {
                membersMap.set(targetUserId, {
                    ...member,
                    permissions: { ...member.permissions, ...permissions }
                })
            }
        })

        console.log('[MemberSync] Updated permissions:', targetUserId, permissions)
        return true
    }

    getMemberPermissions(spaceId: string, userId: string): MemberPermissions {
        const key = this.resolveSpaceKey(spaceId)
        const doc = this.spaceDocs.get(key)
        if (!doc) {
            return DEFAULT_PERMISSIONS.member
        }

        const membersMap = doc.getMap<SyncedMember>('members')
        const member = membersMap.get(userId)

        return member?.permissions || DEFAULT_PERMISSIONS.member
    }

    isUserBanned(spaceId: string, userId: string): boolean {
        const key = this.resolveSpaceKey(spaceId)
        const verified = this.verifiedBans.get(key)
        if (!verified) return false
        if (verified.has(userId)) return true
        const localUser = this.spaceLocalUsers.get(key)
        const localPeerId = getLocalIdentity()?.peerId
        if (localUser?.userId === userId && localPeerId) {
            for (const record of verified.values()) {
                if (record.targetPeerId && record.targetPeerId === localPeerId) {
                    return true
                }
            }
        }
        return false
    }

    getOnlineUsers(spaceId: string): string[] {
        const key = this.resolveSpaceKey(spaceId)
        const awareness = this.spaceAwareness.get(key)
        if (!awareness) return []

        const online: string[] = []
        const states = awareness.getStates() as Map<number, AwarenessState>
        states.forEach(state => {
            if (state.user?.id) {
                online.push(state.user.id)
            }
        })
        return online
    }

    cleanup(spaceId: string): void {
        const key = this.resolveSpaceKey(spaceId)
        const unsubscribe = this.unsubscribers.get(key)
        if (unsubscribe) {
            unsubscribe()
            this.unsubscribers.delete(key)
        }

        const awarenessCleanup = this.spaceAwarenessCleanups.get(key)
        if (awarenessCleanup) {
            awarenessCleanup()
            this.spaceAwarenessCleanups.delete(key)
        }

        const clearTimer = this.moderationClearTimers.get(key)
        if (clearTimer) {
            clearTimeout(clearTimer)
            this.moderationClearTimers.delete(key)
        }

        cleanupPeerAuth(key)

        this.spaceDocs.delete(key)
        this.spaceStoreKeys.delete(key)
        this.spaceAwareness.delete(key)
        this.spaceLocalUsers.delete(key)
        this.verifiedOwners.delete(key)
        this.verifiedBans.delete(key)
        this.verifiedRoleGrants.delete(key)
        this.handledRemoteActions.delete(key)
        this.banningInProgress.delete(key)

        console.log('[MemberSync] Cleaned up:', key)
    }
}

export const memberSyncService = new MemberSyncService()
