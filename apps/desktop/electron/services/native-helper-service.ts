/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import { spawn, ChildProcess } from 'child_process'
import * as path from 'path'
import * as fs from 'fs'
import { StringDecoder } from 'node:string_decoder'
import { app, BrowserWindow } from 'electron'
import { EventEmitter } from 'events'

interface JSONRPCRequest {
    jsonrpc: string
    id: number | null
    method: string
    params?: any
}

interface JSONRPCMessage {
    jsonrpc: string
    id?: number
    method?: string
    result?: any
    params?: any
    error?: { code: number; message: string }
}

class NativeHelperService extends EventEmitter {
    private process: ChildProcess | null = null
    private requestId = 0
    private pendingRequests = new Map<number, { resolve: (res: any) => void, reject: (err: Error) => void, timer: NodeJS.Timeout }>()
    private buffer = ''
    private stdoutDecoder = new StringDecoder('utf8')
    private mainWindow: BrowserWindow | null = null
    private initialized = false

    constructor() {
        super()
    }

    private ensureInitialized() {
        if (this.initialized || process.platform !== 'darwin') return
        this.initialized = true
        this.init()
    }

    private init() {
        let helperPath: string
        if (app.isPackaged) {
            helperPath = path.join(process.resourcesPath, 'bin', 'KalyntHelper')
        } else {
            const base = path.join(app.getAppPath(), '..', '..', 'packages', 'native-macos', '.build')
            const releasePath = path.join(base, 'release', 'KalyntHelper')
            const debugPath = path.join(base, 'debug', 'KalyntHelper')
            helperPath = fs.existsSync(releasePath) ? releasePath : debugPath
        }

        if (!fs.existsSync(helperPath)) {
            console.warn('[NativeHelper] Swift binary not found. Native features disabled.')
            return
        }

        try {
            const proc = spawn(helperPath)
            this.process = proc
            this.stdoutDecoder = new StringDecoder('utf8')

            proc.on('error', (error) => {
                console.error('[NativeHelper] Process error:', error)
                if (this.process === proc) this.process = null
                this.rejectAllPending(new Error(`Native helper error: ${error.message}`))
                this.emit('disconnected', error)
            })

            proc.stdin?.on('error', (error) => {
                console.error('[NativeHelper] Stdin error:', error)
            })

            proc.stdout?.on('data', (data: Buffer) => {
                this.buffer += this.stdoutDecoder.write(data)
                this.processBuffer()
            })

            proc.stderr?.on('data', (data: Buffer) => {
                console.error('[NativeHelper] Error:', data.toString('utf8'))
            })

            proc.on('close', (code) => {
                console.log(`[NativeHelper] Closed with code ${code}`)
                this.buffer += this.stdoutDecoder.end()
                if (this.buffer.trim()) this.processBuffer()
                if (this.process === proc) this.process = null
                this.buffer = ''
                this.rejectAllPending(new Error(`Native helper exited with code ${code ?? 'unknown'}`))
                this.emit('disconnected', code)
            })
        } catch (error) {
            console.error('[NativeHelper] Failed to spawn:', error)
        }
    }

    private rejectAllPending(error: Error) {
        for (const [, pending] of this.pendingRequests) {
            clearTimeout(pending.timer)
            pending.reject(error)
        }
        this.pendingRequests.clear()
    }

    private processBuffer() {
        const lines = this.buffer.split('\n')
        this.buffer = lines.pop() || ''

        for (const line of lines) {
            if (!line.trim()) continue
            try {
                const message = JSON.parse(line) as JSONRPCMessage
                
                if (message.id !== undefined && message.id !== null) {
                    // It's a response
                    const pending = this.pendingRequests.get(message.id)
                    if (pending) {
                        clearTimeout(pending.timer)
                        this.pendingRequests.delete(message.id)
                        if (message.error) {
                            pending.reject(new Error(message.error.message))
                        } else {
                            pending.resolve(message.result)
                        }
                    }
                } else if (message.method) {
                    // It's a notification/event
                    this.emit(message.method, message.params)
                }
            } catch (error) {
                console.error('[NativeHelper] Parse error:', error, line)
            }
        }
    }

    async request(method: string, params?: any, timeoutMs = 10_000): Promise<any> {
        this.ensureInitialized()
        if (!this.process || !this.process.stdin?.writable) {
            throw new Error('Native helper not running')
        }

        const id = ++this.requestId
        const req: JSONRPCRequest = {
            jsonrpc: '2.0',
            id,
            method,
            params
        }

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                const pending = this.pendingRequests.get(id)
                if (pending) {
                    this.pendingRequests.delete(id)
                    pending.reject(new Error(`Native helper request "${method}" timed out after ${timeoutMs}ms`))
                }
            }, timeoutMs)
            this.pendingRequests.set(id, { resolve, reject, timer })
            try {
                this.process?.stdin?.write(JSON.stringify(req) + '\n', (err) => {
                    if (err) {
                        const pending = this.pendingRequests.get(id)
                        if (pending) {
                            clearTimeout(pending.timer)
                            this.pendingRequests.delete(id)
                            pending.reject(err)
                        }
                    }
                })
            } catch (err) {
                clearTimeout(timer)
                this.pendingRequests.delete(id)
                reject(err instanceof Error ? err : new Error(String(err)))
            }
        })
    }

    isAvailable(): boolean {
        this.ensureInitialized()
        return this.process !== null
    }

    setMainWindow(window: BrowserWindow | null): void {
        this.mainWindow = window
    }

    getMainWindow(): BrowserWindow | null {
        return this.mainWindow
    }

    dispose() {
        this.rejectAllPending(new Error('Native helper disposed'))
        this.buffer = ''
        this.mainWindow = null
        if (this.process) {
            try { this.process.kill() } catch { /* already gone */ }
            this.process = null
        }
    }
}

export const nativeHelperService = new NativeHelperService()
