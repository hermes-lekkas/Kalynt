/*
 * SPDX-License-Identifier: AGPL-3.0-only
 */
// Ghost Text / Inline Completion Standalone Function for Monaco Editor
// Provides Copilot-like AI code suggestions as you type
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Monaco = any

import { logger } from '../utils/logger'
import { resolveFeatureModel, type AIProvider } from '../services/aiService'
import { offlineLLMService } from '../services/offlineLLMService'
import { aimeService } from '../services/aimeService'
import { useAppStore } from '../stores/appStore'
import { useModelStore } from '../stores/modelStore'
import { fastModel } from '../types/aiProviders'

// Import aiService dynamically to avoid path issues
const getAiService = async () => {
    try {
        const module = await import('../services/aiService')
        return module.aiService
    } catch (error) {
        logger.ai.warn('Failed to load AI service for ghost text', error)
        return null
    }
}

const GHOST_TEXT_LANGUAGES = [
    'typescript', 'javascript', 'typescriptreact', 'javascriptreact',
    'python', 'rust', 'go', 'cpp', 'c', 'csharp', 'java', 'kotlin', 'scala', 'swift',
    'ruby', 'php', 'dart', 'lua', 'r', 'perl', 'elixir', 'clojure', 'fsharp', 'haskell', 'zig',
    'html', 'css', 'scss', 'less', 'xml', 'svg', 'vue', 'svelte',
    'json', 'jsonc', 'yaml', 'toml', 'ini', 'dockerfile', 'makefile', 'graphql', 'prisma',
    'sql', 'shell', 'bash', 'powershell', 'bat', 'markdown', 'plaintext'
]

const MAX_PREFIX_LINES = 50
const MAX_SUFFIX_LINES = 25
const MAX_PREFIX_CHARS = 4000
const MAX_SUFFIX_CHARS = 2000
const DEBOUNCE_MS = 400
const CACHE_CAPACITY = 32
const BASE_BACKOFF_MS = 5_000
const MAX_BACKOFF_MS = 120_000

interface CancellationTokenLike {
    isCancellationRequested: boolean
    onCancellationRequested?: (listener: () => void) => { dispose: () => void }
}

interface TextModelLike {
    getValueInRange: (range: object) => string
    getLineContent: (line: number) => string
    getLineCount?: () => number
    getLineMaxColumn?: (line: number) => number
    getLanguageId: () => string
    uri?: { path?: string; fsPath?: string }
    isDisposed?: () => boolean
}

function stripMarkdownFences(text: string): string {
    const cleaned = text.replace(/^\s*```[\w+-]*\r?\n/, '').replace(/\r?\n?```\s*$/, '')
    return cleaned.replace(/(?:\r?\n)+$/, '')
}

/** Avoid duplicating immediate suffix tokens (closing parens/braces/line tail). */
function trimSuffixOverlap(completion: string, suffix: string): string {
    if (!completion || !suffix) return completion
    const firstSuffixLine = suffix.split(/\r?\n/, 1)[0]
    if (!firstSuffixLine) return completion
    const maxOverlap = Math.min(completion.length, firstSuffixLine.length, 64)
    for (let len = maxOverlap; len >= 1; len--) {
        if (completion.endsWith(firstSuffixLine.slice(0, len))) {
            return completion.slice(0, -len)
        }
    }
    return completion
}

// Standalone function to register ghost text with Monaco instance
export async function registerGhostTextProvider(
    monaco: Monaco,
    aiEnabled: boolean = true,
    provider?: AIProvider | 'offline'
) {
    if (!aiEnabled) return null

    const aiService = await getAiService()
    if (!aiService) {
        logger.ai.warn('AI service not available for ghost text')
        return null
    }

    let inFlight: AbortController | null = null
    let backoffUntil = 0
    let consecutiveFailures = 0
    const cache = new Map<string, string>()

    const getCached = (key: string): string | undefined => {
        const hit = cache.get(key)
        if (hit !== undefined) {
            cache.delete(key)
            cache.set(key, hit)
        }
        return hit
    }

    const setCached = (key: string, val: string) => {
        if (cache.has(key)) cache.delete(key)
        else if (cache.size >= CACHE_CAPACITY) {
            const oldest = cache.keys().next().value
            if (oldest !== undefined) cache.delete(oldest)
        }
        cache.set(key, val)
    }

    try {
        const completionProvider = {
            provideInlineCompletions: async (
                model: TextModelLike,
                position: { lineNumber: number; column: number },
                _context: any,
                token: CancellationTokenLike
            ) => {
                if (Date.now() < backoffUntil) {
                    return { items: [] }
                }

                // Cancel debounce immediately when Monaco cancels the request.
                const cancelledDuringDebounce = await new Promise<boolean>(resolve => {
                    if (token.isCancellationRequested) {
                        resolve(true)
                        return
                    }
                    let sub: { dispose: () => void } | undefined
                    const timer = setTimeout(() => {
                        sub?.dispose()
                        resolve(false)
                    }, DEBOUNCE_MS)
                    sub = token.onCancellationRequested?.(() => {
                        clearTimeout(timer)
                        sub?.dispose()
                        resolve(true)
                    })
                })

                if (cancelledDuringDebounce || token.isCancellationRequested || model.isDisposed?.()) {
                    return { items: [] }
                }

                const prefixRaw = model.getValueInRange({
                    startLineNumber: Math.max(1, position.lineNumber - MAX_PREFIX_LINES),
                    startColumn: 1,
                    endLineNumber: position.lineNumber,
                    endColumn: position.column
                })
                const totalLines = model.getLineCount?.() ?? position.lineNumber
                const suffixEndLine = Math.min(totalLines, position.lineNumber + MAX_SUFFIX_LINES)
                const suffixEndColumn = model.getLineMaxColumn?.(suffixEndLine) ?? 1000
                const suffixRaw = model.getValueInRange({
                    startLineNumber: position.lineNumber,
                    startColumn: position.column,
                    endLineNumber: suffixEndLine,
                    endColumn: suffixEndColumn
                })

                if (!prefixRaw.trim() && !suffixRaw.trim()) {
                    return { items: [] }
                }

                const prefix = prefixRaw.length > MAX_PREFIX_CHARS ? prefixRaw.slice(-MAX_PREFIX_CHARS) : prefixRaw
                const suffix = suffixRaw.length > MAX_SUFFIX_CHARS ? suffixRaw.slice(0, MAX_SUFFIX_CHARS) : suffixRaw
                const languageId = model.getLanguageId()

                const hasLocal = Boolean(useModelStore.getState().loadedModelId && offlineLLMService.isLoaded())
                const resolved = resolveFeatureModel('autocomplete', useAppStore.getState().apiKeys, hasLocal)
                if (!resolved) return { items: [] }
                if (provider && provider !== 'offline' && resolved.mode === 'cloud' && resolved.provider !== provider) {
                    return { items: [] }
                }

                const cacheKey = `${resolved.mode}:${resolved.provider ?? 'local'}:${resolved.model ?? ''}:${languageId}:${prefix.slice(-512)}::${suffix.slice(0, 256)}`
                const cached = getCached(cacheKey)
                if (cached !== undefined) {
                    return cached.trim() ? {
                        items: [{
                            insertText: cached,
                            range: {
                                startLineNumber: position.lineNumber,
                                startColumn: position.column,
                                endLineNumber: position.lineNumber,
                                endColumn: position.column
                            }
                        }]
                    } : { items: [] }
                }

                // Abort any superseded in-flight ghost text request.
                inFlight?.abort()
                const controller = new AbortController()
                inFlight = controller
                const cancelSub = token.onCancellationRequested?.(() => controller.abort())

                try {
                    // Zero-IPC AIME symbol context lookup for higher-accuracy FIM completions
                    const currentPath = model.uri?.fsPath || model.uri?.path
                    const symbolContext = typeof aimeService.getSymbolContextForPrefix === 'function'
                        ? aimeService.getSymbolContextForPrefix(prefix, currentPath, 900)
                        : ''

                    let rawCompletion = ''
                    if (resolved.mode === 'offline') {
                        rawCompletion = await offlineLLMService.generateFIM(prefix, suffix, {
                            language: languageId,
                            symbolContext,
                            maxTokens: 128,
                            signal: controller.signal
                        })
                    } else if (resolved.provider) {
                        const targetProvider = resolved.provider
                        const response = await aiService.chat([
                            {
                                role: 'system' as const,
                                content: 'You are an inline code completion engine (fill-in-the-middle). Return ONLY the exact code to insert at <CURSOR> between <PREFIX> and <SUFFIX>. Do not repeat <PREFIX> or <SUFFIX>, do not wrap in markdown fences, and do not explain.'
                            },
                            {
                                role: 'user' as const,
                                content: `${symbolContext ? `Relevant workspace symbols:\n${symbolContext}\n\n` : ''}Language: ${languageId}\n<PREFIX>\n${prefix}<CURSOR><SUFFIX>\n${suffix}\n</SUFFIX>`
                            }
                        ], targetProvider, {
                            model: resolved.model || fastModel(targetProvider),
                            maxTokens: 256,
                            disableThinking: true,
                            disableCache: true,
                            signal: controller.signal,
                            preserveWhitespace: true
                        })

                        if (response.error) {
                            if (response.errorType === 'auth' || response.errorType === 'rate_limit' || response.errorType === 'api') {
                                consecutiveFailures += 1
                                const delay = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, consecutiveFailures - 1))
                                backoffUntil = Date.now() + delay
                            }
                            return { items: [] }
                        }
                        rawCompletion = response.content || ''
                    }

                    consecutiveFailures = 0
                    backoffUntil = 0

                    if (token.isCancellationRequested || controller.signal.aborted || model.isDisposed?.()) {
                        return { items: [] }
                    }

                    const completion = trimSuffixOverlap(stripMarkdownFences(rawCompletion), suffix)
                    setCached(cacheKey, completion)
                    if (!completion.trim()) {
                        return { items: [] }
                    }

                    return {
                        items: [{
                            insertText: completion,
                            range: {
                                startLineNumber: position.lineNumber,
                                startColumn: position.column,
                                endLineNumber: position.lineNumber,
                                endColumn: position.column
                            }
                        }]
                    }
                } catch (error) {
                    logger.ai.debug('Failed to generate inline completion', error)
                    return { items: [] }
                } finally {
                    cancelSub?.dispose()
                    if (inFlight === controller) inFlight = null
                }
            },
            disposeInlineCompletions: () => { },
            freeInlineCompletions: () => { }
        }

        const disposables = GHOST_TEXT_LANGUAGES.map(lang =>
            monaco.languages.registerInlineCompletionsProvider(lang, completionProvider)
        )

        return {
            dispose: () => {
                inFlight?.abort()
                inFlight = null
                disposables.forEach(d => d.dispose())
            }
        }
    } catch (error) {
        logger.ai.error('Failed to register ghost text provider', error)
        return null
    }
}
