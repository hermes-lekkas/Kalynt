/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * What goes into a user's message besides their words: files they mentioned
 * with @ (inlined so the agent doesn't need to read them first) and which
 * file is open in the editor. The chat shows only what the user typed.
 */
import { useEditorStatusStore } from '../../stores/editorStatusStore'
import { useDiagnosticsStore } from '../../stores/diagnosticsStore'
import { useWorkspaceFolderStore } from '../../stores/workspaceFolderStore'
import { relativePath } from './tools/paths'
import { getRecentTerminalSnapshot, loadProjectRules } from './projectRules'
import type { PromptEnvironment } from './systemPrompt'

const MENTION = /@\[([^\]]+)\]\((local|ctx):\/\/([^)]+)\)/g
const MAX_ATTACHMENT_CHARS = 100_000
const MAX_ATTACHMENTS = 8
const MAX_GIT_DIFF_CHARS = 12_000

export interface ComposedMessage {
    content: string
    display: string
    /** Files whose full content is now in the conversation. */
    attached: string[]
}

export interface ComposeOptions {
    planFirst?: boolean
}

async function resolveVirtualContext(kind: string, folder: string | null): Promise<string | null> {
    if (kind === 'problems') {
        const items = useDiagnosticsStore.getState().items
        if (items.length === 0) return '<attached_problems>No active editor, LSP, or build diagnostics.</attached_problems>'
        const lines = items.slice(0, 60).map(item =>
            `[${item.severity.toUpperCase()}] ${relativePath(folder, item.file)}:${item.line}:${item.column} ${item.message}${item.source ? ` (${item.source})` : ''}`
        )
        return `<attached_problems count="${items.length}">\n${lines.join('\n')}\n</attached_problems>`
    }

    if (kind === 'terminal') {
        const recent = getRecentTerminalSnapshot()
        if (!recent) return '<attached_terminal>No recent integrated terminal output captured.</attached_terminal>'
        return `<attached_terminal>\n${recent}\n</attached_terminal>`
    }

    if (kind === 'git') {
        const git = window.electronAPI?.git
        if (!folder || !git) return '<attached_git>Git status unavailable (no open repository).</attached_git>'
        const [statusRes, diffRes] = await Promise.all([
            git.status(folder).catch(() => null),
            git.diff({ repoPath: folder }).catch(() => null)
        ])
        const summary: string[] = []
        if (statusRes?.success) {
            const branch = statusRes.current || 'HEAD'
            const files = Array.isArray(statusRes.files)
                ? statusRes.files.map((f: { path?: string; index?: string; working_dir?: string }) => `${f.index || ' '}${f.working_dir || ' '} ${f.path || ''}`).slice(0, 80)
                : []
            summary.push(`Branch: ${branch}`, files.length ? `Changed files:\n${files.join('\n')}` : 'Working tree clean.')
        }
        const rawDiff = typeof diffRes?.diff === 'string' ? diffRes.diff : ''
        if (rawDiff.trim()) {
            const clipped = rawDiff.length > MAX_GIT_DIFF_CHARS ? `${rawDiff.slice(0, MAX_GIT_DIFF_CHARS)}\n…(truncated)` : rawDiff
            summary.push(`Diff:\n${clipped}`)
        }
        return `<attached_git>\n${summary.join('\n\n') || 'No git changes found.'}\n</attached_git>`
    }

    return null
}

export async function composeMessage(
    text: string,
    folder: string | null,
    spaceId: string,
    options?: ComposeOptions
): Promise<ComposedMessage> {
    const fs = window.electronAPI?.fs
    const parts: string[] = [text]
    const attached: string[] = []
    const seen = new Set<string>()

    for (const match of text.matchAll(MENTION)) {
        const scheme = match[2]
        let target = match[3]
        try { target = decodeURIComponent(target) } catch { /* keep raw */ }
        const key = `${scheme}:${target}`
        if (seen.has(key) || seen.size >= MAX_ATTACHMENTS) continue
        seen.add(key)

        if (scheme === 'ctx') {
            const block = await resolveVirtualContext(target, folder)
            if (block) parts.push(block)
            continue
        }

        if (!fs) continue
        const read = await fs.readFile(target).catch(() => null)
        const rel = relativePath(folder, target)
        if (!read?.success) {
            parts.push(`(The user mentioned ${rel}, but it could not be read.)`)
            continue
        }
        const content = String(read.content ?? '')
        if (content.length > MAX_ATTACHMENT_CHARS) {
            parts.push(`(The user mentioned ${rel}; it is large, so read the parts you need with read_file.)`)
            continue
        }
        attached.push(target)
        parts.push(`<attached_file path="${rel}">\n${content}\n</attached_file>`)
    }

    if (options?.planFirst) {
        parts.push('<plan_mode>Plan before editing: inspect the relevant files, call update_plan with a concise step-by-step plan, and present the plan for approval before editing files or running mutating commands.</plan_mode>')
    }

    const activeFile = useWorkspaceFolderStore.getState().getRecord(spaceId).activeFile
    if (activeFile) {
        const { line, selectionLength } = useEditorStatusStore.getState()
        parts.push(`<editor_context>The user has ${relativePath(folder, activeFile)} open in the editor (cursor on line ${line}${selectionLength ? `, ${selectionLength} characters selected` : ''}). It may or may not be relevant.</editor_context>`)
    }

    return { content: parts.join('\n\n'), display: text, attached }
}

export async function promptEnvironment(folder: string | null): Promise<PromptEnvironment> {
    const electron = window.electronAPI
    let shell: string | undefined
    let isGitRepo = false
    try { shell = (await electron?.terminal?.getDefaultShell?.())?.shell } catch { /* unknown */ }
    if (folder) {
        try { isGitRepo = !!(await electron?.fs?.stat(`${folder}/.git`))?.success } catch { /* not a repo */ }
    }
    const rules = await loadProjectRules(folder)
    return {
        workspace: folder,
        platform: electron?.platform ?? 'unknown',
        shell: shell ? shell.split(/[\\/]/).pop() : undefined,
        isGitRepo,
        date: new Date().toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }),
        projectRules: rules.promptBlock || undefined
    }
}
