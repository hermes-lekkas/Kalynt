/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Optional AI inline completions ("ghost text"). Off by default because it
 * sends the code above the cursor to a cloud provider while you type.
 */
import { useEffect } from 'react'
import { useAppStore } from '../../../stores/appStore'
import { useModelStore } from '../../../stores/modelStore'
import { registerGhostTextProvider } from '../../../hooks/useGhostText'
import { MODEL_ROUTING_EVENT, resolveFeatureModel, type AIProvider } from '../../../services/aiService'
import { offlineLLMService } from '../../../services/offlineLLMService'
import { monaco } from './monacoSetup'
import { isCancellationError } from './monacoReliability'
import { INLINE_COMPLETIONS_EVENT, inlineCompletionsEnabled } from './inlineCompletionsPref'

type ActiveTarget = AIProvider | 'offline'

// Shared singleton registration so split editors never register duplicate global providers.
let consumers = 0
let activeDisposable: { dispose: () => void } | null = null
let activeTarget: ActiveTarget | null = null
let registrationSeq = 0

async function syncRegistration(target: ActiveTarget | null) {
    const seq = ++registrationSeq
    const enabled = consumers > 0 && !!target && inlineCompletionsEnabled()
    if (!enabled) {
        activeDisposable?.dispose()
        activeDisposable = null
        activeTarget = null
        return
    }
    if (activeDisposable && activeTarget === target) return
    activeDisposable?.dispose()
    activeDisposable = null
    activeTarget = null
    try {
        const registered = await registerGhostTextProvider(monaco, true, target)
        if (seq !== registrationSeq || consumers === 0 || !inlineCompletionsEnabled()) {
            registered?.dispose()
            return
        }
        activeDisposable = registered
        activeTarget = target
    } catch (error) {
        if (!isCancellationError(error)) {
            console.warn('[InlineCompletions] Failed to register provider:', error)
        }
    }
}

/** Registers the completion provider while enabled and either a local GGUF model or cloud key is ready. */
export function useInlineCompletions() {
    const apiKeys = useAppStore(s => s.apiKeys)
    const loadedModelId = useModelStore(s => s.loadedModelId)
    useAppStore(s => s.modelChoiceRevision)
    const hasLocal = Boolean(loadedModelId && offlineLLMService.isLoaded())
    const resolved = resolveFeatureModel('autocomplete', apiKeys, hasLocal)
    const target: ActiveTarget | null = resolved
        ? (resolved.mode === 'offline' ? 'offline' : resolved.provider ?? null)
        : null

    useEffect(() => {
        consumers++
        const recompute = () => {
            const curKeys = useAppStore.getState().apiKeys
            const curLocal = Boolean(useModelStore.getState().loadedModelId && offlineLLMService.isLoaded())
            const next = resolveFeatureModel('autocomplete', curKeys, curLocal)
            const nextTarget: ActiveTarget | null = next
                ? (next.mode === 'offline' ? 'offline' : next.provider ?? null)
                : null
            void syncRegistration(nextTarget)
        }
        void syncRegistration(target)
        window.addEventListener(INLINE_COMPLETIONS_EVENT, recompute)
        window.addEventListener(MODEL_ROUTING_EVENT, recompute)
        return () => {
            consumers = Math.max(0, consumers - 1)
            window.removeEventListener(INLINE_COMPLETIONS_EVENT, recompute)
            window.removeEventListener(MODEL_ROUTING_EVENT, recompute)
            if (consumers === 0) void syncRegistration(null)
        }
    }, [target])
}
