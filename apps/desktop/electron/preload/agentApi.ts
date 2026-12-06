/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Cloud AI requests and the agent's main-process tools.
 */
import { ipcRenderer } from 'electron'
import { subscribe } from './subscribe'

export const agentApi = {
    ai: {
        chat: (requestId: string, request: unknown) => ipcRenderer.invoke('ai:chat', { requestId, request }),
        cancel: (requestId: string) => ipcRenderer.invoke('ai:cancel', requestId),
        models: (provider: string, refresh?: boolean) => ipcRenderer.invoke('ai:models', provider, refresh),
        verify: (provider: string, key: string) => ipcRenderer.invoke('ai:verify', { provider, key }),
        importKey: (provider: string) => ipcRenderer.invoke('ai:import-key', provider),
        keyStatus: () => ipcRenderer.invoke('ai:key-status'),
        localServerStatus: () => ipcRenderer.invoke('ai:local-server-status'),
        connectLocalServer: (input: { baseUrl: string; apiKey?: string; contextWindow?: number }) => ipcRenderer.invoke('ai:local-server-connect', input),
        disconnectLocalServer: () => ipcRenderer.invoke('ai:local-server-disconnect'),
        onEvent: (callback: (data: { requestId: string; event: unknown }) => void) => subscribe('ai:event', callback)
    },
    agent: {
        exec: (options: { id: string; command: string; cwd?: string; timeoutMs?: number; background?: boolean }) => ipcRenderer.invoke('agent:exec', options),
        execRead: (id: string) => ipcRenderer.invoke('agent:exec-read', id),
        execKill: (id: string) => ipcRenderer.invoke('agent:exec-kill', id),
        onExecOutput: (callback: (data: { id: string; data: string }) => void) => subscribe('agent:exec-output', callback),
        glob: (options: { pattern: string; path?: string; limit?: number }) => ipcRenderer.invoke('agent:glob', options),
        grep: (options: { pattern: string; path?: string; glob?: string; caseSensitive?: boolean; context?: number; maxResults?: number; filesOnly?: boolean }) => ipcRenderer.invoke('agent:grep', options),
        webSearch: (options: { query: string; count?: number }) => ipcRenderer.invoke('agent:web-search', options),
        webFetch: (options: { url: string; maxChars?: number; allowPrivate?: boolean }) => ipcRenderer.invoke('agent:web-fetch', options),
        listSessions: (spaceId?: string) => ipcRenderer.invoke('agent:sessions-list', spaceId),
        loadSession: (id: string) => ipcRenderer.invoke('agent:session-load', id),
        saveSession: (session: unknown) => ipcRenderer.invoke('agent:session-save', session),
        flushSession: (session: unknown) => ipcRenderer.sendSync('agent:session-flush', session),
        deleteSession: (id: string) => ipcRenderer.invoke('agent:session-delete', id),
        runDiagnosticsCheck: (options: { kind: 'python' | 'node' | 'tsc' | 'cargo' | 'go' | 'rustc'; file?: string; cwd?: string }) =>
            ipcRenderer.invoke('agent:diagnostics-check', options)
    },
    mcp: {
        listServers: () => ipcRenderer.invoke('mcp:list-servers'),
        refresh: () => ipcRenderer.invoke('mcp:refresh'),
        listTools: () => ipcRenderer.invoke('mcp:list-tools'),
        callTool: (options: { serverId: string; toolName: string; arguments: Record<string, unknown> }) =>
            ipcRenderer.invoke('mcp:call-tool', options),
        toggleServer: (serverId: string, enabled: boolean) =>
            ipcRenderer.invoke('mcp:toggle-server', { serverId, enabled }),
        onStatusChange: (callback: (servers: unknown[]) => void) => subscribe('mcp:status-changed', callback)
    }
}
