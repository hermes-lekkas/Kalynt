/**
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Simple text requests to cloud models, for features other than the agent
 * (inline completions, task breakdown, code review, fixes). Requests go
 * through the main-process AI gateway (services/agent/aiClient), which holds
 * the API keys and speaks each provider's protocol.
 */
import type { Effort, ProviderId } from '../types/aiProtocol'
import { PROVIDER_IDS, defaultModel, isProviderId, providerInfo } from '../types/aiProviders'
import { chat as gatewayChat, verifyKey as gatewayVerify, AiRequestError } from './agent/aiClient'

export type AIProvider = ProviderId

export interface AIMessage {
    role: 'user' | 'assistant' | 'system'
    content: string
}

export type AIErrorType = 'network' | 'timeout' | 'auth' | 'rate_limit' | 'api' | 'unknown'

export interface AIResponse {
    content: string
    provider: AIProvider
    model: string
    error?: string
    errorType?: AIErrorType
    usage?: { promptTokens: number; completionTokens: number; totalTokens: number }
}

export interface StreamCallbacks {
    onToken: (token: string) => void
    onComplete: (content: string) => void
    onError: (error: string) => void
}

export interface ChatOptions {
    model?: string
    maxTokens?: number
    temperature?: number
    /** Ask for deeper reasoning. */
    thinking?: boolean
    /** Disable provider thinking/reasoning tokens for fast low-latency helpers (e.g. ghost text). */
    disableThinking?: boolean
    /** Disable ephemeral prompt-cache write markers for one-shot helpers. */
    disableCache?: boolean
    /** Abort this request without cancelling unrelated requests. */
    signal?: AbortSignal
    /** Keep leading/trailing whitespace (needed for inline completions and code fixes). */
    preserveWhitespace?: boolean
}

export type FeatureRouteKey = 'autocomplete' | 'review'

export interface FeatureModelRoute {
    mode: 'inherit' | 'offline' | 'cloud'
    provider?: ProviderId
    model?: string
}

export type FeatureRoutingConfig = Record<FeatureRouteKey, FeatureModelRoute>

const MODEL_ROUTING_KEY = 'kalynt-model-routing'
export const MODEL_ROUTING_EVENT = 'kalynt-model-routing-changed'

const DEFAULT_ROUTING: FeatureRoutingConfig = {
    autocomplete: { mode: 'inherit' },
    review: { mode: 'inherit' }
}

export function getModelRouting(): FeatureRoutingConfig {
    try {
        const raw = JSON.parse(localStorage.getItem(MODEL_ROUTING_KEY) || 'null')
        if (!raw || typeof raw !== 'object') return { ...DEFAULT_ROUTING }
        const normalize = (entry: unknown): FeatureModelRoute => {
            if (!entry || typeof entry !== 'object') return { mode: 'inherit' }
            const rec = entry as Record<string, unknown>
            const mode = rec.mode === 'offline' || rec.mode === 'cloud' ? rec.mode : 'inherit'
            const provider = isProviderId(rec.provider) ? rec.provider : undefined
            const model = typeof rec.model === 'string' && rec.model.trim() ? rec.model.trim() : undefined
            return { mode, provider, model }
        }
        return {
            autocomplete: normalize((raw as Record<string, unknown>).autocomplete),
            review: normalize((raw as Record<string, unknown>).review)
        }
    } catch {
        return { ...DEFAULT_ROUTING }
    }
}

export function setModelRouting(next: Partial<FeatureRoutingConfig>): FeatureRoutingConfig {
    const current = getModelRouting()
    const merged: FeatureRoutingConfig = {
        autocomplete: next.autocomplete ?? current.autocomplete,
        review: next.review ?? current.review
    }
    try {
        localStorage.setItem(MODEL_ROUTING_KEY, JSON.stringify(merged))
        if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent(MODEL_ROUTING_EVENT, { detail: merged }))
        }
    } catch { /* storage unavailable */ }
    return merged
}

export interface ResolvedFeatureModel {
    mode: 'offline' | 'cloud'
    provider?: AIProvider
    model?: string
}

/**
 * Resolves the target model for a background feature (autocomplete or review),
 * honoring per-feature routing overrides before falling back to the active model.
 */
export function resolveFeatureModel(
    feature: FeatureRouteKey,
    apiKeys: Partial<Record<ProviderId, boolean>>,
    hasLoadedLocalModel: boolean
): ResolvedFeatureModel | null {
    const route = getModelRouting()[feature]
    if (route.mode === 'offline') {
        return hasLoadedLocalModel ? { mode: 'offline' } : null
    }
    if (route.mode === 'cloud' && route.provider && apiKeys[route.provider]) {
        return { mode: 'cloud', provider: route.provider, model: route.model }
    }
    // Inherit from active agent model choice
    try {
        const saved = JSON.parse(localStorage.getItem('kalynt-agent-model') || 'null')
        if (saved?.mode === 'offline') {
            return hasLoadedLocalModel ? { mode: 'offline' } : null
        }
    } catch { /* fall through */ }
    const provider = pickProvider(apiKeys)
    if (provider) return { mode: 'cloud', provider }
    return hasLoadedLocalModel ? { mode: 'offline' } : null
}

/**
 * The provider for background features (task steps, completions): the one the
 * agent uses when it has a key, otherwise the first provider with a key.
 */
export function pickProvider(apiKeys: Partial<Record<ProviderId, boolean>>): AIProvider | null {
    try {
        const saved = JSON.parse(localStorage.getItem('kalynt-agent-model') || 'null')
        if (saved?.mode === 'offline') return null
        if (saved?.provider === 'local-server') return saved.mode === 'cloud' && apiKeys['local-server'] && saved.cloudModel ? 'local-server' : null
        const provider: unknown = saved?.mode === 'cloud' ? saved.provider : null
        if (isProviderId(provider) && apiKeys[provider] && (provider !== 'local-server' || !!saved.cloudModel)) return provider
    } catch { /* fall through */ }
    return PROVIDER_IDS.find(p => p !== 'local-server' && !!apiKeys[p]) ?? null
}

/** Generous default when a caller does not specify a cap; explicit caller limits are respected. */
const DEFAULT_OUTPUT_TOKENS = 8000

function toRequest(messages: AIMessage[], provider: AIProvider, options?: ChatOptions) {
    let model = options?.model || defaultModel(provider)
    if (!model && provider === 'local-server') {
        try {
            const saved = JSON.parse(localStorage.getItem('kalynt-agent-model') || 'null')
            if (saved?.provider === provider && typeof saved.cloudModel === 'string') model = saved.cloudModel
        } catch { /* The gateway will report the missing model. */ }
    }
    const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n') || 'You are a helpful assistant.'
    const items = messages.filter(m => m.role !== 'system').map(m => m.role === 'user'
        ? { role: 'user' as const, content: m.content }
        : { role: 'assistant' as const, text: m.content, toolCalls: [], provider, model })
    const effort: Effort = options?.thinking ? 'high' : 'low'
    const maxTokens = options?.maxTokens !== undefined && options.maxTokens > 0
        ? options.maxTokens
        : (provider === 'local-server' ? 2048 : DEFAULT_OUTPUT_TOKENS)
    return {
        model,
        request: {
            provider,
            model,
            system,
            items,
            effort,
            maxTokens,
            temperature: options?.temperature,
            disableThinking: options?.disableThinking,
            disableCache: options?.disableCache
        }
    }
}

function errorType(error: unknown): AIErrorType {
    if (!(error instanceof AiRequestError)) return 'unknown'
    const status = error.status
    if (status === 401 || status === 403) return 'auth'
    if (status === 429) return 'rate_limit'
    if (status === 408 || /timed? ?out/i.test(error.message)) return 'timeout'
    if (status && status >= 400) return 'api'
    return /reach|network|fetch/i.test(error.message) ? 'network' : 'unknown'
}

class AIService {
    private readonly controllers = new Set<AbortController>()

    getContextWindow(provider: AIProvider): number {
        const info = providerInfo(provider)
        return (info.models.find(m => m.recommended) ?? info.models[0])?.contextWindow ?? (provider === 'local-server' ? 8192 : 128_000)
    }

    async verifyKey(provider: AIProvider, key: string): Promise<boolean> {
        return (await gatewayVerify(provider, key)).ok
    }

    async chat(messages: AIMessage[], provider: AIProvider = 'anthropic', options?: ChatOptions): Promise<AIResponse> {
        const { model, request } = toRequest(messages, provider, options)
        const controller = new AbortController()
        this.controllers.add(controller)
        const onAbort = () => controller.abort()
        if (options?.signal) {
            if (options.signal.aborted) controller.abort()
            else options.signal.addEventListener('abort', onAbort, { once: true })
        }
        try {
            const result = await gatewayChat(request, () => {}, controller.signal)
            if (result.stopReason === 'refusal') return { content: '', provider, model, error: 'The model declined this request.', errorType: 'api' }
            return {
                content: options?.preserveWhitespace ? result.assistant.text : result.assistant.text.trim(),
                provider,
                model: result.assistant.model,
                usage: result.usage ? {
                    promptTokens: result.usage.inputTokens,
                    completionTokens: result.usage.outputTokens,
                    totalTokens: result.usage.inputTokens + result.usage.outputTokens
                } : undefined
            }
        } catch (error) {
            return { content: '', provider, model, error: error instanceof Error ? error.message : String(error), errorType: errorType(error) }
        } finally {
            options?.signal?.removeEventListener('abort', onAbort)
            this.controllers.delete(controller)
        }
    }

    async chatStream(messages: AIMessage[], callbacks: StreamCallbacks, provider: AIProvider = 'anthropic', options?: ChatOptions): Promise<string> {
        const { request } = toRequest(messages, provider, options)
        const controller = new AbortController()
        this.controllers.add(controller)
        const onAbort = () => controller.abort()
        if (options?.signal) {
            if (options.signal.aborted) controller.abort()
            else options.signal.addEventListener('abort', onAbort, { once: true })
        }
        try {
            const result = await gatewayChat(request, event => { if (event.type === 'text') callbacks.onToken(event.delta) }, controller.signal)
            const text = result.assistant.text
            callbacks.onComplete(text)
            return text
        } catch (error) {
            if (!(error instanceof AiRequestError && error.aborted)) callbacks.onError(error instanceof Error ? error.message : String(error))
            return ''
        } finally {
            options?.signal?.removeEventListener('abort', onAbort)
            this.controllers.delete(controller)
        }
    }

    cancelStream() {
        for (const controller of this.controllers) controller.abort()
        this.controllers.clear()
    }
}

export const aiService = new AIService()
