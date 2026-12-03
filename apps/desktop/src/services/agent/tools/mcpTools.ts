/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Bridges discovered main-process MCP tools into Kalynt's AgentTool contract.
 * Every MCP tool runs with `kind: 'execute'` so it passes through Kalynt's
 * approval gate before invoking external stdio or HTTP MCP servers.
 */
import type { JsonSchema } from '../../../types/aiProtocol'
import { cleanError, fail, type AgentTool } from './types'

export interface McpDiscoveredTool {
    serverId: string
    name: string
    qualifiedName: string
    description: string
    inputSchema: Record<string, unknown>
}

function toJsonSchema(raw: Record<string, unknown>): JsonSchema {
    const props = raw?.properties && typeof raw.properties === 'object' && !Array.isArray(raw.properties)
        ? (raw.properties as Record<string, unknown>)
        : {}
    const required = Array.isArray(raw?.required)
        ? raw.required.filter((r): r is string => typeof r === 'string')
        : undefined
    return {
        type: 'object',
        properties: props,
        ...(required && required.length > 0 ? { required } : {})
    }
}

export function wrapMcpTool(def: McpDiscoveredTool): AgentTool {
    return {
        name: def.qualifiedName,
        kind: 'execute',
        description: `[MCP: ${def.serverId}] ${def.description || def.name}`,
        parameters: toJsonSchema(def.inputSchema),
        title(args) {
            const keys = Object.keys(args || {})
            const summary = keys.length > 0 ? ` (${keys.slice(0, 2).join(', ')})` : ''
            return `MCP ${def.serverId}:${def.name}${summary}`
        },
        async preview(args) {
            const rendered = JSON.stringify(args ?? {}, null, 2)
            return {
                type: 'text',
                text: `MCP server: ${def.serverId}\nTool: ${def.name}\nArguments:\n${rendered.slice(0, 1500)}`
            }
        },
        async execute(args, ctx) {
            if (ctx.signal.aborted) return fail('Canceled.')
            const mcp = window.electronAPI?.mcp
            if (!mcp) return fail('MCP is only available in the desktop app.')
            try {
                const res = await mcp.callTool({
                    serverId: def.serverId,
                    toolName: def.name,
                    arguments: args ?? {}
                })
                if (!res.ok || res.isError) {
                    const errText = res.content || res.error || 'MCP tool returned an error.'
                    return fail(errText, { type: 'text', text: errText })
                }
                const text = res.content || '(empty result)'
                return { content: text, display: { type: 'text', text } }
            } catch (err) {
                return fail(`MCP tool failed: ${cleanError(err)}`)
            }
        }
    }
}

/** Fetches active MCP tools from main process; returns [] safely when unavailable. */
export async function loadMcpAgentTools(): Promise<AgentTool[]> {
    try {
        const list = await window.electronAPI?.mcp?.listTools?.()
        if (!Array.isArray(list) || list.length === 0) return []
        return list.map(wrapMcpTool)
    } catch {
        return []
    }
}
