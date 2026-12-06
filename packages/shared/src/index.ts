/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
// Kalynt Shared Types

// Space Types
export interface Space {
    id: string
    name: string
    emoji: string
    memberCount: number
    unreadCount: number
    createdAt: number
    encryptionKey?: string
}

// Peer Types
export interface Peer {
    id: string
    name: string
    avatar?: string
    status: PeerStatus
    lastSeen?: number
    publicKey?: string
}

export type PeerStatus = 'online' | 'away' | 'offline' | 'busy'

// Task Types
export interface Task {
    id: string
    title: string
    description?: string
    status: TaskStatus
    assignee?: string
    priority: TaskPriority
    dueDate?: string
    createdAt: number
    updatedAt: number
}

export type TaskStatus = 'todo' | 'in-progress' | 'done'
export type TaskPriority = 'low' | 'medium' | 'high'

// Message Types
export interface Message {
    id: string
    content: string
    sender: string
    senderId: string
    timestamp: number
    channelId: string
    encrypted: boolean
}

export interface Channel {
    id: string
    name: string
    spaceId: string
    type: 'text' | 'voice'
}

// Document Types (CRDT)
export interface Document {
    id: string
    title: string
    spaceId: string
    createdAt: number
    updatedAt: number
    version: number
}

// Utility Types
export interface SyncState {
    isSyncing: boolean
    lastSyncedAt?: number
    pendingChanges: number
    connectedPeers: number
}

// Event Types for IPC
export type IPCEvent =
    | { type: 'peer-connected'; peer: Peer }
    | { type: 'peer-disconnected'; peerId: string }
    | { type: 'document-updated'; documentId: string; version: number }
    | { type: 'message-received'; message: Message }
    | { type: 'sync-complete'; spaceId: string }
