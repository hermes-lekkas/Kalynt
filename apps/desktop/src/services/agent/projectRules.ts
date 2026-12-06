/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Loads workspace-scoped project rules and skills (`KALYNT.md`,
 * `.kalynt/rules/*.md`, `.kalynt/skills/<name>/SKILL.md`) for injection into
 * the agent's system prompt, and maintains a bounded ANSI-stripped ring buffer
 * of recent integrated terminal output for `@terminal` context mentions.
 */

export interface ProjectRulesResult {
    count: number
    sources: string[]
    promptBlock: string
}

const MAX_RULE_FILE_CHARS = 8_000
const MAX_TOTAL_RULES_CHARS = 24_000
const MAX_TERMINAL_CHARS = 6_000

const ANSI_ESCAPE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g')

let lastTerminalId: string | null = null
const terminalBuffers = new Map<string, string>()

export function stripAnsi(text: string): string {
    return text.replace(ANSI_ESCAPE, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

export function recordTerminalSnapshot(tabId: string, chunk: string): void {
    if (!tabId || !chunk) return
    lastTerminalId = tabId
    const prev = terminalBuffers.get(tabId) ?? ''
    const merged = prev + stripAnsi(chunk)
    terminalBuffers.set(tabId, merged.length > MAX_TERMINAL_CHARS ? merged.slice(-MAX_TERMINAL_CHARS) : merged)
}

export function clearTerminalSnapshot(tabId: string): void {
    terminalBuffers.delete(tabId)
    if (lastTerminalId === tabId) lastTerminalId = null
}

export function getRecentTerminalSnapshot(): string {
    if (lastTerminalId && terminalBuffers.has(lastTerminalId)) {
        return (terminalBuffers.get(lastTerminalId) ?? '').trim()
    }
    const lastEntry = Array.from(terminalBuffers.values()).pop()
    return (lastEntry ?? '').trim()
}

export function formatRulesBlock(entries: Array<{ source: string; content: string }>): ProjectRulesResult {
    const sources: string[] = []
    const sections: string[] = []
    let remaining = MAX_TOTAL_RULES_CHARS

    for (const entry of entries) {
        const cleaned = entry.content.trim()
        if (!cleaned || remaining <= 0) continue
        const clipped = cleaned.slice(0, Math.min(MAX_RULE_FILE_CHARS, remaining))
        remaining -= clipped.length
        sources.push(entry.source)
        sections.push(`## ${entry.source}\n${clipped}`)
    }

    return {
        count: sources.length,
        sources,
        promptBlock: sections.join('\n\n')
    }
}

export async function loadProjectRules(folder: string | null): Promise<ProjectRulesResult> {
    if (!folder) return { count: 0, sources: [], promptBlock: '' }
    const fs = window.electronAPI?.fs
    if (!fs) return { count: 0, sources: [], promptBlock: '' }

    const root = folder.replace(/[\\/]+$/, '')
    const entries: Array<{ source: string; content: string }> = []

    const tryRead = async (relPath: string) => {
        const res = await fs.readFile(`${root}/${relPath}`).catch(() => null)
        if (res?.success && typeof res.content === 'string' && res.content.trim()) {
            entries.push({ source: relPath, content: res.content })
        }
    }

    await tryRead('KALYNT.md')
    await tryRead('.kalynt/rules.md')

    const rulesDir = await fs.readDir(`${root}/.kalynt/rules`).catch(() => null)
    if (rulesDir?.success && Array.isArray(rulesDir.items)) {
        const items = rulesDir.items as Array<{ isFile?: boolean; name: string }>
        const mdFiles = items
            .filter(item => item.isFile && /\.md$/i.test(item.name))
            .map(item => item.name)
            .sort((a: string, b: string) => a.localeCompare(b))
        for (const name of mdFiles) {
            await tryRead(`.kalynt/rules/${name}`)
        }
    }

    const skillsDir = await fs.readDir(`${root}/.kalynt/skills`).catch(() => null)
    if (skillsDir?.success && Array.isArray(skillsDir.items)) {
        const items = skillsDir.items as Array<{ isDirectory?: boolean; name: string }>
        const dirs = items
            .filter(item => item.isDirectory)
            .map(item => item.name)
            .sort((a: string, b: string) => a.localeCompare(b))
        for (const dir of dirs) {
            await tryRead(`.kalynt/skills/${dir}/SKILL.md`)
        }
    }

    return formatRulesBlock(entries)
}
