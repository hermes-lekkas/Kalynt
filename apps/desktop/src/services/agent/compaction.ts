/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Keeps long conversations within the model's context window. When the
 * transcript grows past the budget, the model writes a summary of the work
 * so far and the conversation continues from that summary alone ("simple
 * compaction"). Earlier turns stay visible in the chat but are no longer sent.
 */
import type { ChatRequest, ChatResult, StreamEvent } from '../../types/aiProtocol'
import { estimateTokens, type AgentSession } from './session'
import type { RunTarget } from './runner'

/** Even with 1M-token models, very long contexts are slow and costly. */
const MAX_BUDGET = 400_000
const DEFAULT_WINDOW = 128_000
const LOCAL_SERVER_DEFAULT_WINDOW = 16_384

const PROMPT = `Summarize this conversation so that you can continue the work with only your summary. Include:
- the user's goals, requirements and preferences;
- what has been done: files created or changed (with paths) and how, commands run and their results;
- the current state, including any errors still open;
- decisions made and why;
- what remains to be done, in order.
Be specific (paths, function names, exact error messages). Don't use tools.`

type ChatFn = (request: ChatRequest, onEvent: (event: StreamEvent) => void, signal?: AbortSignal) => Promise<ChatResult>

function effectiveWindow(target: RunTarget): number {
    if (target.contextWindow && target.contextWindow > 0) return target.contextWindow
    return target.provider === 'local-server' ? LOCAL_SERVER_DEFAULT_WINDOW : DEFAULT_WINDOW
}

export function compactionBudget(target: RunTarget): number {
    return Math.floor(Math.min(effectiveWindow(target), MAX_BUDGET) * 0.75)
}

function trimItemsForBudget(items: AgentSession['items'], maxTokens: number): AgentSession['items'] {
    const maxChars = Math.max(4000, Math.floor(maxTokens * 3.2))
    const cloned = items.map(item => ({ ...item }))
    const totalChars = () => cloned.reduce((sum, it) => {
        if (it.role === 'user') return sum + it.content.length
        if (it.role === 'tool') return sum + it.content.length
        return sum + it.text.length
    }, 0)

    // First truncate oldest verbose tool outputs.
    for (let i = 0; i < cloned.length && totalChars() > maxChars; i++) {
        const it = cloned[i]
        if (it.role === 'tool' && it.content.length > 600) {
            it.content = it.content.slice(0, 500) + '\n[truncated for compaction]'
        }
    }
    // If still oversized, trim oldest user attachments while keeping recent turns.
    for (let i = 0; i < cloned.length - 2 && totalChars() > maxChars; i++) {
        const it = cloned[i]
        if (it.role === 'user' && it.content.length > 1500) {
            it.content = it.content.slice(0, 1200) + '\n[truncated for compaction]'
        }
    }
    return cloned
}

export async function compactIfNeeded(session: AgentSession, target: RunTarget, chat: ChatFn, signal: AbortSignal): Promise<boolean> {
    if (estimateTokens(session) < compactionBudget(target)) return false
    const last = session.items[session.items.length - 1]
    // Never in the middle of a tool round.
    if (!last || last.role === 'assistant') return false

    const windowTokens = effectiveWindow(target)
    const maxInputTokens = Math.floor(windowTokens * 0.85)
    const baseItems = estimateTokens(session) > maxInputTokens
        ? trimItemsForBudget(session.items, maxInputTokens)
        : session.items

    const summarize = (items: AgentSession['items']) => chat({
        provider: target.provider === 'local' ? 'anthropic' : target.provider,
        model: target.model,
        system: session.system ?? '',
        items: [...items, { role: 'user', content: PROMPT }],
        effort: 'low',
        disableThinking: true,
        disableCache: true,
        maxTokens: target.provider === 'local-server' ? Math.min(2048, Math.floor(windowTokens / 4)) : 12000
    }, () => {}, signal)

    let result: ChatResult
    try {
        result = await summarize(baseItems)
    } catch (err) {
        if (signal.aborted) throw err
        // Retry once with aggressive trimming so oversized tool outputs never brick the session.
        const trimmed = trimItemsForBudget(baseItems, Math.floor(windowTokens * 0.5))
        result = await summarize(trimmed)
    }
    const summary = result.assistant.text.trim()
    if (!summary) return false

    const moved = session.items.length
    session.archive = [...(session.archive ?? []), ...session.items]
    session.items = [{
        role: 'user',
        content: `This conversation was summarized to save space. Summary of the work so far:\n\n${summary}\n\nContinue from here.`,
        display: 'Earlier messages were summarized to save space.'
    }]
    // Keep existing notes anchored to their original transcript positions across compactions.
    const reindexed = (session.notes ?? []).map(n => ({ ...n, at: n.at - moved }))
    session.notes = [...reindexed, { at: 0, text: 'Earlier messages were summarized to stay within the model\'s context window.' }]
    return true
}
