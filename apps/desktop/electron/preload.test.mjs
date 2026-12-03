/* SPDX-License-Identifier: AGPL-3.0-only */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kalynt-preload-test-'))
after(() => fs.rm(root, { recursive: true, force: true }))

test('sandboxed preload bundles without Node built-in requires and exposes electronAPI cleanly', async () => {
    const entry = fileURLToPath(new URL('./preload.ts', import.meta.url))
    const outFile = path.join(root, 'preload.cjs')

    await build({
        entryPoints: [entry],
        bundle: true,
        outfile: outFile,
        platform: 'node',
        format: 'cjs',
        external: ['electron', 'node:*']
    })

    const code = await fs.readFile(outFile, 'utf8')
    const exposed = new Map()
    const sent = []
    const listeners = new Map()

    const mockElectron = {
        contextBridge: {
            exposeInMainWorld: (key, api) => exposed.set(key, api)
        },
        ipcRenderer: {
            invoke: async () => ({}),
            sendSync: () => ({}),
            send: (ch, payload) => sent.push({ ch, payload }),
            on: (ch, fn) => {
                if (!listeners.has(ch)) listeners.set(ch, new Set())
                listeners.get(ch).add(fn)
            },
            removeListener: (ch, fn) => listeners.get(ch)?.delete(fn),
            removeAllListeners: (ch) => listeners.delete(ch)
        }
    }

    // Mimic Electron's sandboxed preload require(): only 'electron' is allowed.
    const sandboxRequire = (id) => {
        if (id === 'electron') return mockElectron
        throw new Error(`module not found: ${id}`)
    }

    const sandboxContext = vm.createContext({
        require: sandboxRequire,
        exports: {},
        module: { exports: {} },
        process: { platform: process.platform },
        crypto: globalThis.crypto,
        globalThis: { crypto: globalThis.crypto },
        Map,
        Date,
        Error,
        Object,
        Array,
        String,
        Number,
        Boolean
    })

    vm.runInContext(code, sandboxContext, { filename: 'preload.cjs' })

    const api = exposed.get('electronAPI')
    assert.ok(api, 'window.electronAPI must be exposed in sandboxed preload')
    assert.equal(typeof api.fs?.readFile, 'function')
    assert.equal(typeof api.mcp?.listTools, 'function')
    assert.equal(typeof api.rustCoreStatus, 'function')

    const reqId = api.generateCompletionStream({ prompt: 'hi' }, () => {}, () => {})
    assert.match(reqId, /^[0-9a-f-]{36}$/i, `Expected UUID requestId, got ${reqId}`)
    assert.equal(sent.length, 1)
    assert.equal(sent[0].payload.requestId, reqId)
})
