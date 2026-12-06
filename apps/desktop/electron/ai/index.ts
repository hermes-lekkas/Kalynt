/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * The AI gateway: every request to a cloud model goes through the main process.
 * API keys are read from secure storage here and never cross into the renderer
 * for requests, and providers without browser (CORS) support work the same as
 * the rest.
 *
 * IPC:
 *   ai:chat      { requestId, request } -> { ok, result } | { ok: false, error }
 *                streams `ai:event` { requestId, event } to the caller meanwhile
 *   ai:cancel    requestId
 *   ai:models    provider -> { models, live, error? }
 *   ai:verify    { provider, key } -> { ok, error? }
 */
import crypto from 'node:crypto'
import { app, clipboard, dialog, type IpcMain } from 'electron'
import type { ChatRequest, ChatResult, LocalServerInput, ProviderId, StreamEvent } from '../../src/types/aiProtocol'
import { PROVIDER_IDS, isProviderId, providerInfo } from '../../src/types/aiProviders'
import { deleteSecret, readSecret, writeSecret } from '../handlers/safeStorage'
import { discoverLocalModels, localServerInput } from './localServer'
import { streamAnthropic } from './anthropic'
import { streamOpenAIResponses } from './openaiResponses'
import { streamChatCompletions } from './openaiChat'
import { streamGemini } from './gemini'
import { describeProviderError, fetchModelCatalog, fetchModelIds, mergeModels, type ModelCatalogResult } from './models'
import { ProviderError, TruncatedStreamError } from './http'

const active = new Map<string, AbortController>()
const modelCache = new Map<string, { at: number; fingerprint: string; result: ModelCatalogResult }>()
const MODEL_CACHE_MS = 10 * 60 * 1000
const SERVER_SECRET = 'localServer_connection'

const fingerprintOf = (value: string): string => crypto.createHash('sha256').update(value).digest('hex')

/** Invalidates cached model catalogs (e.g. when a provider key is changed or removed). */
export function invalidateModelCache(provider?: ProviderId): void {
    if (provider) modelCache.delete(provider)
    else modelCache.clear()
}

async function serverConfig(): Promise<Required<LocalServerInput> | null> {
    const saved = await readSecret(app.getPath('userData'), SERVER_SECRET)
    if (!saved) return null
    try { return localServerInput(JSON.parse(saved)) } catch { return null }
}

async function serverStatus() {
    const config = await serverConfig()
    return { configured: !!config, baseUrl: config?.baseUrl ?? '', hasToken: !!config?.apiKey, contextWindow: config?.contextWindow ?? 8192 }
}

/**
 * Tests point every provider at a local mock server (`<url>/<provider>`).
 * Development builds only: a packaged app always talks to the real providers.
 */
const testBaseUrl = () => (app.isPackaged ? undefined : process.env.KALYNT_AI_TEST_BASE_URL)

function baseUrl(provider: ProviderId): string {
    const override = testBaseUrl()
    if (override) return `${override.replace(/\/$/, '')}/${provider}`
    return providerInfo(provider).baseUrl
}

async function apiKey(provider: ProviderId): Promise<string> {
    const key = await readSecret(app.getPath('userData'), `apiKey_${provider}`)
    if (!key) throw new ProviderError(`Add a ${providerInfo(provider).label} API key in Settings → Models and keys.`, 401)
    if (/[\r\n]/.test(key)) throw new ProviderError(`The saved ${providerInfo(provider).label} API key contains invalid line breaks. Replace it in Settings → Models and keys.`, 400)
    return key
}

async function dispatch(request: ChatRequest, signal: AbortSignal, emit: (event: StreamEvent) => void): Promise<ChatResult> {
    if (request.provider === 'local-server') {
        const config = await serverConfig()
        if (!config) throw new ProviderError('Connect your local server in Settings → Models and keys.')
        return streamChatCompletions({ ...request, contextWindow: config.contextWindow }, { ...config, signal, emit })
    }
    const key = await apiKey(request.provider)
    const url = baseUrl(request.provider)
    switch (providerInfo(request.provider).protocol) {
        case 'anthropic':
            return streamAnthropic(request, { apiKey: key, baseURL: testBaseUrl() ? url : undefined, signal, emit })
        case 'openai-responses':
            return streamOpenAIResponses(request, { apiKey: key, baseUrl: url, signal, emit })
        case 'gemini':
            return streamGemini(request, { apiKey: key, baseUrl: url, signal, emit })
        default:
            return streamChatCompletions(request, { apiKey: key, baseUrl: url, signal, emit })
    }
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('Aborted')) }, { once: true })
})

/** Retries rate limits and server errors, but only before anything was streamed. */
async function chatWithRetry(request: ChatRequest, signal: AbortSignal, emit: (event: StreamEvent) => void): Promise<ChatResult> {
    let streamed = false
    const tracked = (event: StreamEvent) => { streamed = true; emit(event) }
    for (let attempt = 0; ; attempt++) {
        try {
            return await dispatch(request, signal, tracked)
        } catch (error) {
            const retryable = error instanceof ProviderError && error.retryable
            if (signal.aborted || !retryable || streamed || attempt >= 2) throw error
            emit({ type: 'notice', message: `${providerInfo(request.provider).label} is busy; retrying…` })
            await sleep(1500 * 2 ** attempt, signal)
        }
    }
}

function describeError(error: unknown): { error: string; status?: number } {
    return describeProviderError(error)
}

export async function listModels(provider: ProviderId, refresh = false): Promise<ModelCatalogResult> {
    if (provider === 'local-server') {
        const config = await serverConfig()
        if (!config) {
            modelCache.delete('local-server')
            return { models: [], live: false, source: 'error', fallback: false, error: 'Connect your local server in Settings → Models and keys.' }
        }
        const fingerprint = fingerprintOf(`${config.baseUrl}|${config.apiKey}|${config.contextWindow}`)
        const cached = modelCache.get(provider)
        if (!refresh && cached && cached.fingerprint === fingerprint && Date.now() - cached.at < MODEL_CACHE_MS) {
            return cached.result
        }
        try {
            const models = await discoverLocalModels(config)
            const result: ModelCatalogResult = { models, live: true, source: 'live', fallback: false, rawCount: models.length }
            modelCache.set(provider, { at: Date.now(), fingerprint, result })
            return result
        } catch (error) {
            const described = describeError(error)
            return { models: [], live: false, source: 'error', fallback: false, ...described }
        }
    }
    const key = await readSecret(app.getPath('userData'), `apiKey_${provider}`)
    if (!key) {
        modelCache.delete(provider)
        return { models: mergeModels(provider, null), live: false, source: 'fallback', fallback: true }
    }
    if (/[\r\n]/.test(key)) {
        modelCache.delete(provider)
        return { models: [], live: false, source: 'error', fallback: false, error: 'The saved API key contains invalid line breaks. Replace it in Settings → Models and keys.' }
    }
    const fingerprint = fingerprintOf(key)
    const cached = modelCache.get(provider)
    if (!refresh && cached && cached.fingerprint === fingerprint && Date.now() - cached.at < MODEL_CACHE_MS) {
        return cached.result
    }
    const result = await fetchModelCatalog(provider, key, baseUrl(provider))
    if (result.live && result.models.length > 0) {
        modelCache.set(provider, { at: Date.now(), fingerprint, result })
    } else {
        modelCache.delete(provider)
    }
    return result
}

export function registerAiHandlers(ipcMain: IpcMain): void {
    ipcMain.handle('ai:chat', async (event, payload: { requestId: string; request: ChatRequest }) => {
        const { requestId, request } = payload ?? {}
        if (!requestId || !request || !isProviderId(request.provider) || typeof request.model !== 'string' || !request.model.trim()) {
            return { ok: false, error: 'Invalid AI request.' }
        }
        const controller = new AbortController()
        active.set(requestId, controller)
        const emit = (e: StreamEvent) => {
            if (!event.sender.isDestroyed()) event.sender.send('ai:event', { requestId, event: e })
        }
        try {
            const result = await chatWithRetry(request, controller.signal, emit)
            return { ok: true, result }
        } catch (error) {
            if (controller.signal.aborted) return { ok: false, aborted: true, error: 'Stopped.' }
            if (error instanceof TruncatedStreamError) {
                console.warn(`[AI] ${request.provider}/${request.model} stream truncated before finish`)
                return {
                    ok: false,
                    incomplete: true,
                    stopReason: 'truncated' as const,
                    partial: error.partial,
                    ...describeError(error)
                }
            }
            console.error(`[AI] ${request.provider}/${request.model} failed:`, error instanceof Error ? error.message : error)
            return { ok: false, ...describeError(error) }
        } finally {
            active.delete(requestId)
        }
    })

    ipcMain.handle('ai:cancel', (_event, requestId: string) => {
        active.get(requestId)?.abort()
        return { ok: true }
    })

    // Which providers have a key. The keys themselves never leave the main process.
    ipcMain.handle('ai:key-status', async () => Object.fromEntries(await Promise.all(PROVIDER_IDS.map(async id => {
        const has = id === 'local-server' ? !!await serverConfig() : !!await readSecret(app.getPath('userData'), `apiKey_${id}`)
        if (!has) modelCache.delete(id)
        return [id, has]
    }))))

    ipcMain.handle('ai:local-server-status', () => serverStatus())
    ipcMain.handle('ai:local-server-connect', async (_event, input: LocalServerInput) => {
        try {
            const config = localServerInput(input, await serverConfig() ?? undefined)
            const models = await discoverLocalModels(config)
            await writeSecret(app.getPath('userData'), SERVER_SECRET, JSON.stringify(config))
            modelCache.set('local-server', {
                at: Date.now(),
                fingerprint: fingerprintOf(`${config.baseUrl}|${config.apiKey}|${config.contextWindow}`),
                result: { models, live: true, source: 'live', fallback: false, rawCount: models.length }
            })
            return { ok: true, models, ...await serverStatus() }
        } catch (error) { return { ok: false, ...describeError(error) } }
    })
    ipcMain.handle('ai:local-server-disconnect', async () => {
        try {
            await deleteSecret(app.getPath('userData'), SERVER_SECRET)
            modelCache.delete('local-server')
            return { ok: true }
        } catch (error) { return { ok: false, ...describeError(error) } }
    })

    ipcMain.handle('ai:models', async (_event, provider: string, refresh?: boolean) => {
        if (!isProviderId(provider)) return { models: [], live: false, source: 'error', fallback: false, error: 'Unknown provider.' }
        return listModels(provider, !!refresh)
    })

    ipcMain.handle('ai:import-key', async (_event, provider: string) => {
        if (!isProviderId(provider) || provider === 'local-server') return { ok: false, error: 'Unknown cloud provider' }
        const label = providerInfo(provider).label
        const { response } = await dialog.showMessageBox({
            type: 'question', buttons: ['Cancel', 'Verify and save'], defaultId: 0, cancelId: 0,
            title: 'Import API key', message: `Use the key on your clipboard for ${label}?`,
            detail: `Kalynt will verify it with ${label} and store it in your local vault.`,
        })
        if (response !== 1) return { ok: false, canceled: true }
        const key = clipboard.readText().trim()
        if (!key || /[\r\n]/.test(key)) return { ok: false, error: 'Copy a single API key and try again.' }
        try {
            try { await fetchModelIds(provider, key, baseUrl(provider)) }
            catch (err) { if (!(err instanceof ProviderError && err.status === 404)) throw err }
            await writeSecret(app.getPath('userData'), `apiKey_${provider}`, key)
            invalidateModelCache(provider)
            return { ok: true }
        } catch { return { ok: false, error: `Could not verify or store the ${label} key.` } }
    })
    ipcMain.handle('ai:verify', async (_event, payload: { provider: string; key: string }) => {
        const { provider, key } = payload ?? {}
        if (!isProviderId(provider) || provider === 'local-server' || typeof key !== 'string' || !key.trim()) return { ok: false, error: 'Enter a cloud provider key.' }
        const trimmed = key.trim()
        if (/[\r\n]/.test(trimmed)) return { ok: false, error: 'API keys cannot contain line breaks.' }
        try {
            await fetchModelIds(provider, trimmed, baseUrl(provider))
            modelCache.delete(provider)
            return { ok: true }
        } catch (error) {
            // A provider without a model list can't confirm the key, but didn't reject it either.
            if (error instanceof ProviderError && error.status === 404) {
                modelCache.delete(provider)
                return { ok: true }
            }
            return { ok: false, ...describeError(error) }
        }
    })
}

/** Stops every in-flight model request (used by "Stop all" and on quit). */
export function cancelAllAiRequests(): number {
    const count = active.size
    for (const controller of active.values()) controller.abort()
    active.clear()
    return count
}
