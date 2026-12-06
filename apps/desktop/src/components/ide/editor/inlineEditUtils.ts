/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Pure helpers for Cmd/Ctrl+K inline editing: prompt construction, markdown
 * fence stripping, and unified line-diff computation for the preview card.
 */

export const INLINE_EDIT_EVENT = 'kalynt-inline-edit'

export interface InlineDiffLine {
    kind: 'same' | 'add' | 'remove'
    text: string
}

/**
 * Strips a single outer markdown fenced code block (```lang ... ```) if the
 * model wrapped its output, while preserving internal indentation.
 */
export function stripCodeFences(raw: string): string {
    const trimmed = raw.trim()
    const fenceMatch = /^```[^\r\n]*\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed)
    if (fenceMatch) return fenceMatch[1]
    const emptyFence = /^```[^\r\n]*\r?\n```$/.exec(trimmed)
    if (emptyFence) return ''
    return raw.replace(/^\r?\n/, '').replace(/\r?\n$/, '')
}

/**
 * Computes a concise line-by-line unified diff using LCS (bounded to 400 lines
 * per side so large selections stay instant).
 */
export function computeInlineDiff(before: string, after: string): InlineDiffLine[] {
    if (before === after) {
        return before ? before.split(/\r?\n/).map(text => ({ kind: 'same', text })) : []
    }
    const a = before === '' ? [] : before.split(/\r?\n/)
    const b = after === '' ? [] : after.split(/\r?\n/)
    if (a.length * b.length > 160_000) {
        return [
            ...a.map(text => ({ kind: 'remove' as const, text })),
            ...b.map(text => ({ kind: 'add' as const, text }))
        ]
    }

    const m = a.length
    const n = b.length
    const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1))
    for (let i = m - 1; i >= 0; i--) {
        for (let j = n - 1; j >= 0; j--) {
            dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
        }
    }

    const out: InlineDiffLine[] = []
    let i = 0
    let j = 0
    while (i < m && j < n) {
        if (a[i] === b[j]) {
            out.push({ kind: 'same', text: a[i] })
            i++
            j++
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
            out.push({ kind: 'remove', text: a[i] })
            i++
        } else {
            out.push({ kind: 'add', text: b[j] })
            j++
        }
    }
    while (i < m) out.push({ kind: 'remove', text: a[i++] })
    while (j < n) out.push({ kind: 'add', text: b[j++] })
    return out
}

export function buildInlineEditMessages(input: {
    filePath: string
    language: string
    instruction: string
    selectedText: string
    beforeContext: string
    afterContext: string
    isInsert: boolean
}): Array<{ role: 'system' | 'user'; content: string }> {
    const modeNote = input.isInsert
        ? 'Generate ONLY the exact code to insert at the cursor position. Do not repeat surrounding context.'
        : 'Return ONLY the exact replacement code for the <selected_code> block. Preserve indentation and style.'

    return [
        {
            role: 'system',
            content: [
                'You are an expert inline code editor inside Kalynt IDE.',
                modeNote,
                'Do not include explanations, prose, or markdown code fences unless the target file itself is Markdown.'
            ].join(' ')
        },
        {
            role: 'user',
            content: [
                `File: ${input.filePath} (${input.language})`,
                `Instruction: ${input.instruction}`,
                '',
                '<context_before>',
                input.beforeContext,
                '</context_before>',
                '',
                input.isInsert ? '<cursor_insertion_point />' : `<selected_code>\n${input.selectedText}\n</selected_code>`,
                '',
                '<context_after>',
                input.afterContext,
                '</context_after>'
            ].join('\n')
        }
    ]
}
