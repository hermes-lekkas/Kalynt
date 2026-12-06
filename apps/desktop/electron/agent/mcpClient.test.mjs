/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * End-to-end stdio integration test for Kalynt's native MCP client manager.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '../../../..')

async function loadMcpModule() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kalynt-mcp-bundle-'))
    const outfile = path.join(tmpDir, 'mcpClient.mjs')
    await build({
        entryPoints: [path.join(__dirname, 'mcpClient.ts')],
        bundle: true,
        platform: 'node',
        format: 'esm',
        outfile,
        plugins: [{
            name: 'stub-electron',
            setup(b) {
                b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
                b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
                    contents: 'export const ipcMain = { handle() {} }; export const app = { getPath: () => "", getAppPath: () => "", isPackaged: false };',
                    loader: 'js'
                }))
            }
        }],
        banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' }
    })
    const mod = await import(`file://${outfile}`)
    return { mod, cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }) }
}

test('MCP client discovers .kalynt/mcp.json, connects over stdio, lists and invokes tools, and cleans up', async () => {
    const { mod, cleanup } = await loadMcpModule()
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kalynt-mcp-ws-'))
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'kalynt-mcp-ud-'))

    // Create a real minimal JSON-RPC 2.0 MCP stdio server in Node
    const mockServerPath = path.join(workspace, 'mock-mcp-server.mjs')
    fs.writeFileSync(mockServerPath, `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
    const msg = JSON.parse(line)
    if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0' } } }) + '\\n')
    } else if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_upper', description: 'Uppercases input text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] } }) + '\\n')
    } else if (msg.method === 'tools/call') {
        const text = String(msg.params?.arguments?.text ?? '').toUpperCase()
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ECHO:' + text }] } }) + '\\n')
    }
})
`)

    fs.mkdirSync(path.join(workspace, '.kalynt'), { recursive: true })
    fs.writeFileSync(path.join(workspace, '.kalynt', 'mcp.json'), `{
        // JSONC comment test + trailing comma
        "mcpServers": {
            "demo-server": {
                "command": ${JSON.stringify(process.execPath)},
                "args": [${JSON.stringify(mockServerPath)}],
            }
        }
    }`)

    const mgr = new mod.McpManager({ userDataPath: userData, getWorkspace: () => workspace })
    try {
        // Newly discovered workspace MCP servers must NOT auto-spawn without explicit user approval.
        const discovered = await mgr.refresh()
        assert.equal(discovered.length, 1)
        assert.equal(discovered[0].id, 'demo-server')
        assert.equal(discovered[0].enabled, false)
        assert.equal(discovered[0].connected, false)
        assert.equal(discovered[0].toolCount, 0)
        assert.equal(mgr.listTools().length, 0)

        // Explicitly approving/enabling connects over stdio and exposes tools.
        const approved = await mgr.toggleServer('demo-server', true)
        assert.equal(approved.ok, true)
        const servers = mgr.listServers()
        assert.equal(servers[0].enabled, true)
        assert.equal(servers[0].connected, true)
        assert.equal(servers[0].toolCount, 1)

        const tools = mgr.listTools()
        assert.equal(tools.length, 1)
        assert.equal(tools[0].qualifiedName, 'mcp__demo-server__echo_upper')

        const callRes = await mgr.callTool('demo-server', 'echo_upper', { text: 'hello kalynt' })
        assert.equal(callRes.ok, true)
        assert.equal(callRes.content, 'ECHO:HELLO KALYNT')

        // Disable server and verify tools disappear and call is blocked
        const toggled = await mgr.toggleServer('demo-server', false)
        assert.equal(toggled.ok, true)
        assert.equal(mgr.listTools().length, 0)
        const blocked = await mgr.callTool('demo-server', 'echo_upper', { text: 'blocked' })
        assert.equal(blocked.ok, false)
    } finally {
        mgr.dispose()
        await fs.promises.rm(workspace, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 })
        await fs.promises.rm(userData, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 })
        cleanup()
    }
})

void repoRoot
