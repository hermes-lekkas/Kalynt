/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * HTTP helpers shared by the provider adapters: JSON requests with readable
 * errors, and a server-sent-events reader that copes with lines split across
 * network chunks.
 */

import type { ChatResult } from '../../src/types/aiProtocol'

export class ProviderError extends Error {
    constructor(message: string, readonly status?: number, readonly retryable = false) {
        super(message)
        this.name = 'ProviderError'
    }
}

/** Raised when a streaming response closes before a real terminal finish signal. */
export class TruncatedStreamError extends ProviderError {
    readonly incomplete = true as const
    readonly stopReason = 'truncated' as const
    constructor(
        message: string,
        readonly partial: ChatResult,
        retryable = false
    ) {
        super(message, undefined, retryable)
        this.name = 'TruncatedStreamError'
    }
}

/** Pulls the most useful message out of an error body from any provider. */
export function errorMessage(body: unknown, status: number): string {
    const b = body as Record<string, any> | null
    const candidates = [
        b?.error?.message,
        typeof b?.error === 'string' ? b.error : undefined,
        b?.message,
        Array.isArray(b) ? b[0]?.error?.message : undefined,
        b?.detail
    ]
    const message = candidates.find(m => typeof m === 'string' && m.trim())
    return message ? String(message) : `The provider returned HTTP ${status}.`
}

const RETRYABLE = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529])
const CONNECT_TIMEOUT_MS = 30_000
const STREAM_IDLE_TIMEOUT_MS = 90_000
type RedirectMode = 'follow' | 'error' | 'manual'

/** POSTs JSON and throws a ProviderError with the provider's own message on failure. */
export async function postJson(url: string, body: unknown, headers: Record<string, string>, signal: AbortSignal, redirect: RedirectMode = 'follow'): Promise<Response> {
    const connectController = new AbortController()
    const connectTimer = setTimeout(() => connectController.abort(), CONNECT_TIMEOUT_MS)
    const requestSignal = AbortSignal.any([signal, connectController.signal])
    let response: Response
    try {
        response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify(body),
            signal: requestSignal, redirect
        })
        clearTimeout(connectTimer)
    } catch (error) {
        clearTimeout(connectTimer)
        if (signal.aborted) throw error
        if (connectController.signal.aborted) {
            throw new ProviderError('The connection to the provider timed out. Check your network and try again.', 408, true)
        }
        throw new ProviderError(`Couldn't reach the provider: ${error instanceof Error ? error.message : String(error)}`, undefined, true)
    }
    if (!response.ok) {
        const text = await response.text().catch(() => '')
        let parsed: unknown = null
        try { parsed = JSON.parse(text) } catch { parsed = text ? { message: text.slice(0, 400) } : null }
        throw new ProviderError(errorMessage(parsed, response.status), response.status, RETRYABLE.has(response.status))
    }
    return response
}

export async function getJson(url: string, headers: Record<string, string>, signal?: AbortSignal, redirect: RedirectMode = 'follow'): Promise<any> {
    const timeout = AbortSignal.timeout(15000)
    try {
        const response = await fetch(url, { headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect })
        const text = await response.text()
        let parsed: unknown
        try { parsed = JSON.parse(text) } catch {
            if (response.ok) throw new ProviderError('The provider returned an unreadable response. Check the endpoint and try again.')
            parsed = { message: text.slice(0, 300) }
        }
        if (!response.ok) throw new ProviderError(errorMessage(parsed, response.status), response.status)
        return parsed
    } catch (error) {
        if (error instanceof ProviderError || signal?.aborted) throw error
        if (timeout.aborted) throw new ProviderError('The connection timed out. Check the server or your network and try again.', 408)
        throw new ProviderError(`Couldn't reach the provider. Check that the server is running and the address is correct. ${error instanceof Error ? error.message : ''}`)
    }
}

export interface SseMessage {
    event?: string
    data: string
}

/**
 * Reads a server-sent-events body. Network chunks can end mid-line or
 * mid-character, so the unfinished tail is carried into the next chunk.
 */
export async function readSse(
    response: Response,
    onMessage: (message: SseMessage) => void,
    idleTimeoutMs: number = STREAM_IDLE_TIMEOUT_MS
): Promise<void> {
    if (!response.body) throw new ProviderError('The provider sent an empty response.')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let event: string | undefined
    let data: string[] = []

    const dispatch = () => {
        if (data.length) onMessage({ event, data: data.join('\n') })
        event = undefined
        data = []
    }

    const readChunk = (): ReturnType<typeof reader.read> => {
        if (idleTimeoutMs <= 0) return reader.read()
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new ProviderError('The provider stream stalled without sending data. Try again.', 408, true))
            }, idleTimeoutMs)
            reader.read().then(
                result => { clearTimeout(timer); resolve(result) },
                err => { clearTimeout(timer); reject(err) }
            )
        })
    }

    try {
        for (;;) {
            const { done, value } = await readChunk()
            buffer += done ? decoder.decode() : decoder.decode(value, { stream: true })
            const lines = buffer.split(/\r?\n/)
            buffer = done ? '' : lines.pop() ?? ''
            for (const line of lines) {
                if (line === '') dispatch()
                else if (line.startsWith('data:')) data.push(line.slice(line.startsWith('data: ') ? 6 : 5))
                else if (line.startsWith('event:')) event = line.slice(6).trim()
                // Comments (":") and other fields are ignored.
            }
            if (done) {
                dispatch()
                return
            }
        }
    } finally {
        await reader.cancel().catch(() => {})
        try { reader.releaseLock() } catch { /* lock already released */ }
    }
}

/** Parses tool-call arguments, keeping the raw text when the model sent invalid JSON. */
export function parseArguments(raw: string | undefined): { args: Record<string, unknown>; error?: string } {
    const text = (raw ?? '').trim()
    if (!text) return { args: {} }
    try {
        const parsed = JSON.parse(text)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { args: parsed as Record<string, unknown> }
        return { args: {}, error: 'Tool arguments must be a JSON object.' }
    } catch {
        return { args: {}, error: `Tool arguments were not valid JSON: ${text.slice(0, 200)}` }
    }
}
