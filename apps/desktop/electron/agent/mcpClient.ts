/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Native Model Context Protocol (MCP) client manager for Kalynt.
 *
 * Discovers MCP server definitions from:
 *   - <workspace>/.kalynt/mcp.json
 *   - <workspace>/.vscode/mcp.json
 *   - <userData>/mcp.json
 *
 * Supports both local stdio JSON-RPC 2.0 servers (spawned with shell: false
 * and safeEnv) and remote Streamable HTTP JSON-RPC servers (validated via
 * netGuard SSRF rules). All server lifecycles are cleanly torn down on
 * workspace change or app shutdown.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { ipcMain, app, type BrowserWindow } from 'electron'
import { safeEnv, wrapWindowsCommand, killProcessTree } from '../handlers/code-exec/binaries'
import { resolvePublicUrl } from './netGuard'

export interface McpServerConfig {
    id: string
    name: string
    transport: 'stdio' | 'http'
    command?: string
    args?: string[]
    env?: Record<string, string>
    cwd?: string
    url?: string
    headers?: Record<string, string>
    source: string
}

export interface McpToolDefinition {
    serverId: string
    name: string
    qualifiedName: string
    description: string
    inputSchema: Record<string, unknown>
}

export interface McpServerStatus {
    id: string
    name: string
    transport: 'stdio' | 'http'
    enabled: boolean
    connected: boolean
    toolCount: number
    error?: string
    source?: string
}

interface PendingRpc {
    resolve: (value: unknown) => void
    reject: (err: Error) => void
    timer: NodeJS.Timeout
}

interface ActiveStdioConnection {
    kind: 'stdio'
    config: McpServerConfig
    proc: ChildProcess
    nextId: number
    pending: Map<number, PendingRpc>
    tools: McpToolDefinition[]
    connected: boolean
    error?: string
}

interface ActiveHttpConnection {
    kind: 'http'
    config: McpServerConfig
    nextId: number
    sessionId?: string
    tools: McpToolDefinition[]
    connected: boolean
    error?: string
}

type ActiveConnection = ActiveStdioConnection | ActiveHttpConnection

const MCP_PROTOCOL_VERSION = '2025-03-26'
const RPC_TIMEOUT_MS = 25_000
const MAX_TOOL_OUTPUT_CHARS = 60_000
const MAX_SERVERS = 32
const MAX_TOOLS_PER_SERVER = 128

/** Safe JSONC parser that strips comments and trailing commas only outside strings. */
export function parseJsoncSafe(raw: string): unknown {
    const text = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw
    let out = ''
    let inString = false
    let escape = false
    let i = 0
    while (i < text.length) {
        const ch = text[i]
        const next = text[i + 1]
        if (inString) {
            out += ch
            if (escape) escape = false
            else if (ch === '\\') escape = true
            else if (ch === '"') inString = false
            i++
            continue
        }
        if (ch === '"') {
            inString = true
            out += ch
            i++
            continue
        }
        if (ch === '/' && next === '/') {
            i += 2
            while (i < text.length && text[i] !== '\n') i++
            continue
        }
        if (ch === '/' && next === '*') {
            i += 2
            while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
            i += 2
            continue
        }
        out += ch
        i++
    }
    // Strip trailing commas only outside strings.
    let cleaned = ''
    inString = false
    escape = false
    for (let j = 0; j < out.length; j++) {
        const ch = out[j]
        if (inString) {
            cleaned += ch
            if (escape) escape = false
            else if (ch === '\\') escape = true
            else if (ch === '"') inString = false
            continue
        }
        if (ch === '"') {
            inString = true
            cleaned += ch
            continue
        }
        if (ch === ',') {
            let k = j + 1
            while (k < out.length && /\s/.test(out[k])) k++
            if (out[k] === '}' || out[k] === ']') continue
        }
        cleaned += ch
    }
    return JSON.parse(cleaned)
}

function sanitizeIdentifier(value: string): string {
    return value.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+/, '').slice(0, 48) || 'server'
}

export function qualifyMcpToolName(serverId: string, toolName: string): string {
    return `mcp__${sanitizeIdentifier(serverId)}__${sanitizeIdentifier(toolName)}`
}

/** Parse either `{ mcpServers: { ... } }` or VS Code `{ servers: { ... } }` format. */
export function parseMcpConfigObject(raw: unknown, source: string): McpServerConfig[] {
    if (!raw || typeof raw !== 'object') return []
    const root = raw as Record<string, unknown>
    const map = (root.mcpServers ?? root.servers) as Record<string, unknown> | undefined
    if (!map || typeof map !== 'object' || Array.isArray(map)) return []

    const out: McpServerConfig[] = []
    for (const [key, entry] of Object.entries(map)) {
        if (out.length >= MAX_SERVERS) break
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
        const rec = entry as Record<string, unknown>
        const id = sanitizeIdentifier(key)
        const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : key

        if (typeof rec.url === 'string' && rec.url.trim()) {
            const headers: Record<string, string> = {}
            if (rec.headers && typeof rec.headers === 'object' && !Array.isArray(rec.headers)) {
                for (const [hk, hv] of Object.entries(rec.headers as Record<string, unknown>)) {
                    if (typeof hv === 'string' && !/[\r\n]/.test(hk) && !/[\r\n]/.test(hv)) {
                        headers[hk] = hv
                    }
                }
            }
            out.push({
                id,
                name,
                transport: 'http',
                url: rec.url.trim(),
                headers,
                source
            })
            continue
        }

        if (typeof rec.command === 'string' && rec.command.trim()) {
            const args = Array.isArray(rec.args) ? rec.args.filter((a): a is string => typeof a === 'string') : []
            const env: Record<string, string> = {}
            if (rec.env && typeof rec.env === 'object' && !Array.isArray(rec.env)) {
                for (const [ek, ev] of Object.entries(rec.env as Record<string, unknown>)) {
                    if (typeof ev === 'string') env[ek] = ev
                }
            }
            out.push({
                id,
                name,
                transport: 'stdio',
                command: rec.command.trim(),
                args,
                env,
                cwd: typeof rec.cwd === 'string' ? rec.cwd.trim() : undefined,
                source
            })
        }
    }
    return out
}

export function discoverMcpConfigs(workspacePath: string | null, userDataPath: string | null): McpServerConfig[] {
    const candidates: Array<{ file: string; label: string }> = []
    if (userDataPath) {
        candidates.push({ file: path.join(userDataPath, 'mcp.json'), label: 'global' })
    }
    if (workspacePath) {
        candidates.push({ file: path.join(workspacePath, '.vscode', 'mcp.json'), label: '.vscode/mcp.json' })
        candidates.push({ file: path.join(workspacePath, '.kalynt', 'mcp.json'), label: '.kalynt/mcp.json' })
    }
    const byId = new Map<string, McpServerConfig>()
    for (const c of candidates) {
        try {
            if (!fs.existsSync(c.file)) continue
            const raw = fs.readFileSync(c.file, 'utf8')
            const parsed = parseJsoncSafe(raw)
            for (const server of parseMcpConfigObject(parsed, c.label)) {
                byId.set(server.id, server)
            }
        } catch (err) {
            console.warn(`[MCP] Failed to parse ${c.file}:`, err)
        }
    }
    return Array.from(byId.values())
}

function normalizeSchema(schema: unknown): Record<string, unknown> {
    if (schema && typeof schema === 'object' && !Array.isArray(schema)) {
        const rec = schema as Record<string, unknown>
        return {
            type: 'object',
            properties: (rec.properties && typeof rec.properties === 'object' && !Array.isArray(rec.properties)) ? rec.properties : {},
            ...(Array.isArray(rec.required) ? { required: rec.required.filter((r): r is string => typeof r === 'string') } : {})
        }
    }
    return { type: 'object', properties: {} }
}

function extractToolText(result: unknown): { content: string; isError: boolean } {
    if (!result || typeof result !== 'object') {
        return { content: String(result ?? ''), isError: false }
    }
    const rec = result as Record<string, unknown>
    const isError = Boolean(rec.isError)
    if (Array.isArray(rec.content)) {
        const parts: string[] = []
        for (const item of rec.content) {
            if (!item || typeof item !== 'object') continue
            const c = item as Record<string, unknown>
            if (c.type === 'text' && typeof c.text === 'string') parts.push(c.text)
            else if (c.type === 'resource' && c.resource && typeof c.resource === 'object') {
                const res = c.resource as Record<string, unknown>
                if (typeof res.text === 'string') parts.push(res.text)
                else if (typeof res.uri === 'string') parts.push(`[resource: ${res.uri}]`)
            } else {
                parts.push(JSON.stringify(c))
            }
        }
        const joined = parts.join('\n')
        return {
            content: joined.length > MAX_TOOL_OUTPUT_CHARS ? joined.slice(0, MAX_TOOL_OUTPUT_CHARS) + '\n[truncated]' : joined,
            isError
        }
    }
    const fallback = JSON.stringify(rec)
    return {
        content: fallback.length > MAX_TOOL_OUTPUT_CHARS ? fallback.slice(0, MAX_TOOL_OUTPUT_CHARS) + '\n[truncated]' : fallback,
        isError
    }
}

export class McpManager {
    private configs = new Map<string, McpServerConfig>()
    private connections = new Map<string, ActiveConnection>()
    private disabledIds = new Set<string>()
    private approvedWorkspaceConfigs = new Set<string>()
    private stateLoaded = false
    private userDataPath: string | null
    private workspaceResolver: () => string | null
    private notifyWindow: (() => BrowserWindow | null) | null = null

    constructor(options?: { userDataPath?: string | null; getWorkspace?: () => string | null }) {
        this.userDataPath = options?.userDataPath ?? null
        this.workspaceResolver = options?.getWorkspace ?? (() => null)
    }

    setWorkspaceResolver(getWorkspace: () => string | null): void {
        this.workspaceResolver = getWorkspace
    }

    setWindowProvider(getWin: () => BrowserWindow | null): void {
        this.notifyWindow = getWin
    }

    private getUserData(): string | null {
        if (this.userDataPath !== null) return this.userDataPath
        try {
            return app?.getPath?.('userData') ?? null
        } catch {
            return null
        }
    }

    private stateFilePath(): string | null {
        const dir = this.getUserData()
        return dir ? path.join(dir, 'mcp-state.json') : null
    }

    private loadState(): void {
        if (this.stateLoaded) return
        this.stateLoaded = true
        const file = this.stateFilePath()
        if (!file) return
        try {
            if (!fs.existsSync(file)) return
            const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
            if (Array.isArray(parsed?.disabled)) {
                for (const id of parsed.disabled) {
                    if (typeof id === 'string') this.disabledIds.add(id)
                }
            }
            if (Array.isArray(parsed?.approvedWorkspace)) {
                for (const key of parsed.approvedWorkspace) {
                    if (typeof key === 'string') this.approvedWorkspaceConfigs.add(key)
                }
            }
        } catch { /* ignore corrupt state */ }
    }

    private saveState(): void {
        const file = this.stateFilePath()
        if (!file) return
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true })
            const tmp = `${file}.${crypto.randomUUID()}.tmp`
            fs.writeFileSync(tmp, JSON.stringify({
                disabled: Array.from(this.disabledIds),
                approvedWorkspace: Array.from(this.approvedWorkspaceConfigs)
            }, null, 2), { mode: 0o600 })
            fs.renameSync(tmp, file)
        } catch { /* ignore */ }
    }

    private workspaceApprovalKey(workspace: string | null, cfg: McpServerConfig): string {
        const fingerprint = crypto.createHash('sha256').update(JSON.stringify({
            id: cfg.id,
            transport: cfg.transport,
            command: cfg.command ?? null,
            args: cfg.args ?? [],
            env: cfg.env ?? {},
            cwd: cfg.cwd ?? null,
            url: cfg.url ?? null,
            headers: cfg.headers ?? {}
        })).digest('hex').slice(0, 16)
        return `${workspace ?? ''}::${cfg.id}::${fingerprint}`
    }

    private isServerApproved(cfg: McpServerConfig, workspace: string | null): boolean {
        if (cfg.source === 'global') return true
        return this.approvedWorkspaceConfigs.has(this.workspaceApprovalKey(workspace, cfg))
    }

    private isServerAllowed(cfg: McpServerConfig, workspace: string | null): boolean {
        if (this.disabledIds.has(cfg.id)) return false
        return this.isServerApproved(cfg, workspace)
    }

    private emitStatus(): void {
        const win = this.notifyWindow?.()
        if (win && !win.isDestroyed()) {
            win.webContents.send('mcp:status-changed', this.listServers())
        }
    }

    listServers(): McpServerStatus[] {
        this.loadState()
        const workspace = this.workspaceResolver()
        const out: McpServerStatus[] = []
        for (const cfg of this.configs.values()) {
            const conn = this.connections.get(cfg.id)
            const approved = this.isServerApproved(cfg, workspace)
            const enabled = !this.disabledIds.has(cfg.id) && approved
            out.push({
                id: cfg.id,
                name: cfg.name,
                transport: cfg.transport,
                enabled,
                connected: Boolean(conn?.connected),
                toolCount: conn?.tools.length ?? 0,
                error: conn?.error ?? (!approved ? 'Workspace MCP server requires explicit approval before running.' : undefined),
                source: cfg.source
            })
        }
        return out
    }

    listTools(): McpToolDefinition[] {
        const workspace = this.workspaceResolver()
        const tools: McpToolDefinition[] = []
        for (const conn of this.connections.values()) {
            if (conn.connected && this.isServerAllowed(conn.config, workspace)) {
                tools.push(...conn.tools)
            }
        }
        return tools
    }

    async refresh(): Promise<McpServerStatus[]> {
        this.loadState()
        const workspace = this.workspaceResolver()
        const discovered = discoverMcpConfigs(workspace, this.getUserData())
        const nextById = new Map(discovered.map(c => [c.id, c]))

        // Tear down removed, disabled, or unapproved workspace servers
        for (const id of Array.from(this.connections.keys())) {
            const nextCfg = nextById.get(id)
            if (!nextCfg || !this.isServerAllowed(nextCfg, workspace)) {
                this.disconnectServer(id)
            }
        }

        this.configs.clear()
        for (const cfg of discovered) {
            this.configs.set(cfg.id, cfg)
        }

        await Promise.all(discovered.map(async (cfg) => {
            if (!this.isServerAllowed(cfg, workspace)) return
            const existing = this.connections.get(cfg.id)
            if (existing?.connected && JSON.stringify(existing.config) === JSON.stringify(cfg)) return
            this.disconnectServer(cfg.id)
            await this.connectServer(cfg, workspace)
        }))

        this.emitStatus()
        return this.listServers()
    }

    async toggleServer(serverId: string, enabled: boolean): Promise<{ ok: boolean; error?: string }> {
        this.loadState()
        const workspace = this.workspaceResolver()
        const cfg = this.configs.get(serverId)
        if (!cfg) return { ok: false, error: `Unknown MCP server: ${serverId}` }
        if (enabled) {
            this.disabledIds.delete(serverId)
            if (cfg.source !== 'global') {
                this.approvedWorkspaceConfigs.add(this.workspaceApprovalKey(workspace, cfg))
            }
            this.saveState()
            await this.connectServer(cfg, workspace)
        } else {
            this.disabledIds.add(serverId)
            this.saveState()
            this.disconnectServer(serverId)
        }
        this.emitStatus()
        return { ok: true }
    }

    private disconnectServer(serverId: string): void {
        const conn = this.connections.get(serverId)
        if (!conn) return
        this.connections.delete(serverId)
        if (conn.kind === 'stdio') {
            for (const pending of conn.pending.values()) {
                clearTimeout(pending.timer)
                pending.reject(new Error('MCP server disconnected'))
            }
            conn.pending.clear()
            if (conn.proc.pid) {
                try { conn.proc.stdin?.end() } catch { /* ignore */ }
                try { conn.proc.kill() } catch { /* ignore */ }
                void killProcessTree(conn.proc).catch(() => {
                    try { conn.proc.kill('SIGKILL') } catch { /* ignore */ }
                })
            }
        }
    }

    private async connectServer(cfg: McpServerConfig, workspace: string | null): Promise<void> {
        if (cfg.transport === 'stdio') {
            await this.connectStdio(cfg, workspace)
        } else {
            await this.connectHttp(cfg)
        }
    }

    private async connectStdio(cfg: McpServerConfig, workspace: string | null): Promise<void> {
        if (!cfg.command) return
        const cwd = cfg.cwd ? path.resolve(workspace || process.cwd(), cfg.cwd) : (workspace || process.cwd())
        const env = safeEnv(cfg.env ?? {})
        const wrapped = wrapWindowsCommand(cfg.command, cfg.args ?? [])
        const proc = spawn(wrapped.command, wrapped.args, {
            cwd,
            env,
            shell: false,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            windowsVerbatimArguments: wrapped.windowsVerbatimArguments
        })

        const conn: ActiveStdioConnection = {
            kind: 'stdio',
            config: cfg,
            proc,
            nextId: 1,
            pending: new Map(),
            tools: [],
            connected: false
        }
        this.connections.set(cfg.id, conn)

        const decoder = new StringDecoder('utf8')
        let buffer = ''
        proc.stdout?.on('data', (chunk: Buffer) => {
            buffer += decoder.write(chunk)
            let nl = buffer.indexOf('\n')
            while (nl !== -1) {
                const line = buffer.slice(0, nl).trim()
                buffer = buffer.slice(nl + 1)
                nl = buffer.indexOf('\n')
                if (!line) continue
                try {
                    const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } }
                    if (typeof msg.id === 'number') {
                        const req = conn.pending.get(msg.id)
                        if (req) {
                            clearTimeout(req.timer)
                            conn.pending.delete(msg.id)
                            if (msg.error) req.reject(new Error(msg.error.message || 'MCP RPC error'))
                            else req.resolve(msg.result)
                        }
                    }
                } catch { /* ignore non-JSON stdout noise */ }
            }
        })

        let stderrTail = ''
        proc.stderr?.on('data', (chunk: Buffer) => {
            stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000)
        })

        proc.on('error', (err) => {
            conn.connected = false
            conn.error = err.message
            for (const req of conn.pending.values()) {
                clearTimeout(req.timer)
                req.reject(err)
            }
            conn.pending.clear()
            this.emitStatus()
        })

        proc.on('exit', (code) => {
            conn.connected = false
            if (!conn.error && code !== 0 && code !== null) {
                conn.error = stderrTail.trim() || `Exited with code ${code}`
            }
            for (const req of conn.pending.values()) {
                clearTimeout(req.timer)
                req.reject(new Error(conn.error || 'MCP server exited'))
            }
            conn.pending.clear()
            this.emitStatus()
        })

        try {
            await this.sendStdioRpc(conn, 'initialize', {
                protocolVersion: MCP_PROTOCOL_VERSION,
                capabilities: {},
                clientInfo: { name: 'Kalynt', version: '3.0.0' }
            })
            this.sendStdioNotification(conn, 'notifications/initialized', {})
            const listRes = await this.sendStdioRpc(conn, 'tools/list', {}) as { tools?: Array<{ name?: string; description?: string; inputSchema?: unknown }> }
            conn.tools = (listRes?.tools ?? [])
                .filter((t): t is { name: string; description?: string; inputSchema?: unknown } => typeof t?.name === 'string' && t.name.length > 0)
                .slice(0, MAX_TOOLS_PER_SERVER)
                .map(t => ({
                    serverId: cfg.id,
                    name: t.name,
                    qualifiedName: qualifyMcpToolName(cfg.id, t.name),
                    description: typeof t.description === 'string' ? t.description : `MCP tool ${t.name} (${cfg.name})`,
                    inputSchema: normalizeSchema(t.inputSchema)
                }))
            conn.connected = true
            conn.error = undefined
        } catch (err) {
            conn.connected = false
            conn.error = err instanceof Error ? err.message : String(err)
        }
    }

    private sendStdioNotification(conn: ActiveStdioConnection, method: string, params: Record<string, unknown>): void {
        if (!conn.proc.stdin || conn.proc.stdin.destroyed) return
        try {
            conn.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
        } catch { /* ignore */ }
    }

    private sendStdioRpc(conn: ActiveStdioConnection, method: string, params: Record<string, unknown>): Promise<unknown> {
        return new Promise((resolve, reject) => {
            if (!conn.proc.stdin || conn.proc.stdin.destroyed) {
                reject(new Error('MCP server stdin is closed'))
                return
            }
            const id = conn.nextId++
            const timer = setTimeout(() => {
                conn.pending.delete(id)
                reject(new Error(`MCP request "${method}" timed out`))
            }, RPC_TIMEOUT_MS)
            conn.pending.set(id, { resolve, reject, timer })
            try {
                conn.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
            } catch (err) {
                clearTimeout(timer)
                conn.pending.delete(id)
                reject(err instanceof Error ? err : new Error(String(err)))
            }
        })
    }

    private async connectHttp(cfg: McpServerConfig): Promise<void> {
        if (!cfg.url) return
        const conn: ActiveHttpConnection = {
            kind: 'http',
            config: cfg,
            nextId: 1,
            tools: [],
            connected: false
        }
        this.connections.set(cfg.id, conn)

        try {
            const parsed = new URL(cfg.url)
            if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
                throw new Error(`Unsupported MCP URL protocol: ${parsed.protocol}`)
            }
            // Enforce SSRF protection for non-loopback hosts
            const host = parsed.hostname.toLowerCase()
            const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
            if (!isLoopback) {
                await resolvePublicUrl(parsed)
            }

            await this.sendHttpRpc(conn, 'initialize', {
                protocolVersion: MCP_PROTOCOL_VERSION,
                capabilities: {},
                clientInfo: { name: 'Kalynt', version: '3.0.0' }
            })
            // Streamable HTTP MCP servers expect notifications/initialized after initialize.
            await fetch(conn.config.url!, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json, text/event-stream',
                    ...(conn.config.headers ?? {})
                },
                body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
            }).catch(() => undefined)
            const listRes = await this.sendHttpRpc(conn, 'tools/list', {}) as { tools?: Array<{ name?: string; description?: string; inputSchema?: unknown }> }
            conn.tools = (listRes?.tools ?? [])
                .filter((t): t is { name: string; description?: string; inputSchema?: unknown } => typeof t?.name === 'string' && t.name.length > 0)
                .slice(0, MAX_TOOLS_PER_SERVER)
                .map(t => ({
                    serverId: cfg.id,
                    name: t.name,
                    qualifiedName: qualifyMcpToolName(cfg.id, t.name),
                    description: typeof t.description === 'string' ? t.description : `MCP tool ${t.name} (${cfg.name})`,
                    inputSchema: normalizeSchema(t.inputSchema)
                }))
            conn.connected = true
            conn.error = undefined
        } catch (err) {
            conn.connected = false
            conn.error = err instanceof Error ? err.message : String(err)
        }
    }

    private async sendHttpRpc(conn: ActiveHttpConnection, method: string, params: Record<string, unknown>): Promise<unknown> {
        if (!conn.config.url) throw new Error('Missing MCP server URL')
        const id = conn.nextId++
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS)
        try {
            const headers: Record<string, string> = {
                'Content-Type': 'application/json',
                'Accept': 'application/json, text/event-stream',
                ...(conn.config.headers ?? {})
            }
            if (conn.sessionId) headers['Mcp-Session-Id'] = conn.sessionId

            const res = await fetch(conn.config.url, {
                method: 'POST',
                headers,
                body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
                signal: controller.signal,
                redirect: 'error'
            })
            const sid = res.headers.get('mcp-session-id')
            if (sid) conn.sessionId = sid
            if (!res.ok) throw new Error(`MCP HTTP ${res.status}: ${res.statusText}`)

            const text = await res.text()
            const contentType = res.headers.get('content-type') || ''
            let payload: { result?: unknown; error?: { message?: string } } | null = null
            if (contentType.includes('text/event-stream')) {
                for (const line of text.split(/\r?\n/)) {
                    if (line.startsWith('data:')) {
                        const data = line.slice(5).trim()
                        if (!data || data === '[DONE]') continue
                        try {
                            const parsed = JSON.parse(data)
                            if (parsed?.id === id || parsed?.result !== undefined || parsed?.error) {
                                payload = parsed
                            }
                        } catch { /* ignore */ }
                    }
                }
            } else {
                payload = JSON.parse(text)
            }
            if (!payload) throw new Error('Empty MCP HTTP response')
            if (payload.error) throw new Error(payload.error.message || 'MCP HTTP RPC error')
            return payload.result
        } finally {
            clearTimeout(timer)
        }
    }

    async callTool(serverId: string, toolName: string, args: Record<string, unknown>): Promise<{ ok: boolean; content: string; isError?: boolean; error?: string }> {
        const conn = this.connections.get(serverId)
        if (!conn || !conn.connected) {
            return { ok: false, content: '', isError: true, error: `MCP server "${serverId}" is not connected.` }
        }
        if (this.disabledIds.has(serverId)) {
            return { ok: false, content: '', isError: true, error: `MCP server "${serverId}" is disabled.` }
        }
        try {
            const result = conn.kind === 'stdio'
                ? await this.sendStdioRpc(conn, 'tools/call', { name: toolName, arguments: args ?? {} })
                : await this.sendHttpRpc(conn, 'tools/call', { name: toolName, arguments: args ?? {} })
            const extracted = extractToolText(result)
            return { ok: !extracted.isError, content: extracted.content, isError: extracted.isError }
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            return { ok: false, content: msg, isError: true, error: msg }
        }
    }

    dispose(): void {
        for (const id of Array.from(this.connections.keys())) {
            this.disconnectServer(id)
        }
        this.configs.clear()
    }
}

export const mcpManager = new McpManager()

export function registerMcpHandlers(
    getMainWindow: () => BrowserWindow | null,
    getWorkspace?: () => string | null
): void {
    mcpManager.setWindowProvider(getMainWindow)
    if (getWorkspace) mcpManager.setWorkspaceResolver(getWorkspace)

    ipcMain.handle('mcp:list-servers', async () => {
        return mcpManager.listServers()
    })

    ipcMain.handle('mcp:refresh', async () => {
        const servers = await mcpManager.refresh()
        return { ok: true, servers }
    })

    ipcMain.handle('mcp:list-tools', async () => {
        return mcpManager.listTools()
    })

    ipcMain.handle('mcp:call-tool', async (_event, options: { serverId: string; toolName: string; arguments: Record<string, unknown> }) => {
        if (!options || typeof options.serverId !== 'string' || typeof options.toolName !== 'string') {
            return { ok: false, content: '', isError: true, error: 'Invalid MCP tool call arguments.' }
        }
        return mcpManager.callTool(options.serverId, options.toolName, options.arguments ?? {})
    })

    ipcMain.handle('mcp:toggle-server', async (_event, options: { serverId: string; enabled: boolean }) => {
        if (!options || typeof options.serverId !== 'string') {
            return { ok: false, error: 'Invalid serverId' }
        }
        return mcpManager.toggleServer(options.serverId, Boolean(options.enabled))
    })
}
