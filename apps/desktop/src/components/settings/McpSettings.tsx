/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Settings UI for Kalynt's native Model Context Protocol (MCP) client.
 */
import { useCallback, useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { Badge, Button, Switch } from '../ui'
import { SettingsPage, SettingsSection, SettingRow } from './parts'

interface McpServerRow {
    id: string
    name: string
    transport: 'stdio' | 'http'
    enabled: boolean
    connected: boolean
    toolCount: number
    error?: string
    source?: string
}

const EXAMPLE_CONFIG = `{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
    }
  }
}`

export function McpSettings() {
    const [servers, setServers] = useState<McpServerRow[]>([])
    const [loading, setLoading] = useState(false)
    const [error, setError] = useState<string | null>(null)

    const load = useCallback(async (refresh = false) => {
        const mcp = window.electronAPI?.mcp
        if (!mcp) return
        setLoading(true)
        setError(null)
        try {
            if (refresh) {
                const res = await mcp.refresh()
                setServers(res.servers ?? [])
            } else {
                const list = await mcp.listServers()
                setServers(list ?? [])
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err))
        } finally {
            setLoading(false)
        }
    }, [])

    useEffect(() => {
        void load(false)
        const unsub = window.electronAPI?.mcp?.onStatusChange?.((next) => {
            if (Array.isArray(next)) setServers(next as McpServerRow[])
        })
        return () => { unsub?.() }
    }, [load])

    const toggle = async (serverId: string, enabled: boolean) => {
        const res = await window.electronAPI?.mcp?.toggleServer(serverId, enabled)
        if (res && !res.ok && res.error) setError(res.error)
        else await load(false)
    }

    return (
        <SettingsPage
            title="MCP Servers"
            description="Connect local stdio or remote HTTP Model Context Protocol servers to give the Kalynt AI Agent extra tools behind your approval rules."
        >
            <SettingsSection
                title="Discovered servers"
                description="Loaded from .kalynt/mcp.json, .vscode/mcp.json, or your global user-data mcp.json."
                actions={
                    <Button size="sm" variant="ghost" onClick={() => void load(true)} disabled={loading}>
                        <RefreshCw size={13} className={loading ? 'spin' : undefined} />
                        {loading ? 'Refreshing…' : 'Refresh'}
                    </Button>
                }
            >
                {error && <p className="set-error" role="alert">{error}</p>}
                {servers.length === 0 ? (
                    <p className="set-muted">
                        No MCP servers configured yet. Add a <code>.kalynt/mcp.json</code> or <code>.vscode/mcp.json</code> file in your workspace, then click Refresh.
                    </p>
                ) : (
                    servers.map(s => (
                        <SettingRow
                            key={s.id}
                            label={
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                                    <span>{s.name}</span>
                                    <Badge tone={s.connected ? 'success' : s.enabled ? 'warning' : 'neutral'}>
                                        {s.connected ? `Connected · ${s.toolCount} tool${s.toolCount === 1 ? '' : 's'}` : s.enabled ? 'Disconnected' : 'Disabled'}
                                    </Badge>
                                    <Badge tone="neutral">{s.transport}</Badge>
                                </span>
                            }
                            description={s.error ? s.error : `Source: ${s.source || 'workspace'}`}
                            control={
                                <Switch
                                    checked={s.enabled}
                                    onChange={(next) => void toggle(s.id, next)}
                                    label={`Enable MCP server ${s.name}`}
                                />
                            }
                        />
                    ))
                )}
            </SettingsSection>

            <SettingsSection
                title="Configuration format"
                description="Place this in .kalynt/mcp.json (or .vscode/mcp.json). Every MCP tool call goes through Kalynt's approval gate."
            >
                <pre style={{ margin: 0, padding: '10px 12px', borderRadius: 6, background: 'var(--bg)', fontSize: 12, overflowX: 'auto' }}>
                    {EXAMPLE_CONFIG}
                </pre>
            </SettingsSection>
        </SettingsPage>
    )
}
