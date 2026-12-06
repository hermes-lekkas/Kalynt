/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Which agent actions need the user's approval.
 *
 *   ask        edits, deletions and commands ask first (default)
 *   auto-edit  file edits apply directly; deletions and commands still ask
 *   full-auto  everything runs without asking, except commands that look
 *              destructive or need elevated rights, which always ask
 *
 * Reading, searching, planning and web search never ask; fetching a URL on
 * this machine or the local network, or running workspace build checkers via
 * get_diagnostics (tsc, cargo check, go vet), does.
 */
import { isProjectDiagnostic } from './diagnostics'
import { isPrivateUrl } from './tools/webTools'
import type { AgentTool } from './tools'

export type AgentMode = 'ask' | 'auto-edit' | 'full-auto'

export const AGENT_MODES: Array<{ id: AgentMode; label: string; hint: string }> = [
    { id: 'ask', label: 'Ask before changes', hint: 'Approve each edit and command.' },
    { id: 'auto-edit', label: 'Auto-edit', hint: 'Edits apply directly; commands still ask.' },
    { id: 'full-auto', label: 'Full auto', hint: 'Runs edits and commands without asking. Risky commands still ask.' }
]

export interface ApprovalDecision {
    allow: boolean
    /** Don't ask again this conversation for this tool (or similar commands). */
    remember?: boolean
    /** Optional note for the agent when declining ("use pnpm instead"). */
    feedback?: string
}

/** Commands that always need a person to confirm. */
const DANGEROUS = [
    /\bsudo\b/,
    /\bsu\s+-/,
    // rm with both recursive and force flags (combined, separated, or long)
    /\brm\b(?=.*\s(?:-[a-z]*r[a-z]*|--recursive)\b)(?=.*\s(?:-[a-z]*f[a-z]*|--force)\b)/i,
    /\brm\s+(?:--?[a-z0-9-]+\s+)*[/~*]/i,
    /\bmkfs(?:\.[a-z0-9]+)?\b/i,
    /\bdd\b.*\b(?:if|of)=/,
    /\bformat\s+[a-z]:/i,
    /\bFormat-Volume\b/i,
    /\bdel\s+\/[sq]/i,
    /\brmdir\s+\/s/i,
    /\b(?:Remove-Item|ri|rd)\b.*\s-(?:r|rec|recurse)\b/i,
    /\b(?:iex|Invoke-Expression)\b/i,
    // git push --force / -f / +refspec, including global flags like `git -C dir push`
    /\bgit\b[^\n|;&]*\bpush\b[^\n|;&]*(?:\s(?:--force(?:-with-lease)?|-f)\b|\s(?:\+[^\s:]+|[^\s:]+:\+[^\s]+))/i,
    /\bgit\b[^\n|;&]*\breset\s+--hard\b/,
    /\bgit\b[^\n|;&]*\bclean\b[^\n|;&]*\s(?:-[a-z]*f[a-z]*|--force)\b/i,
    // chmod recursive 777 / 0777 in any flag order
    /\bchmod\b(?=.*\s(?:-R|--recursive)\b)(?=.*\s0?777\b)/,
    /\bchown\b.*\s(?:-R|--recursive)\b/,
    /\bfind\b.*\s-delete\b/,
    /:\(\)\s*\{\s*:\|:&\s*\};:/,
    /\bshutdown\b/,
    /\breboot\b/,
    /\bcurl\b[^|]*\|\s*(?:ba|z|da|k)?sh\b/i,
    /\bwget\b[^|]*\|\s*(?:ba|z|da|k)?sh\b/i,
    /\bnpm\s+publish\b/,
    /\bdocker\s+system\s+prune\b/
]

export const isDangerousCommand = (command: string) => DANGEROUS.some(re => re.test(command))

/** Interpreters given inline code: allowing "similar" would allow any program. */
const INLINE_CODE_RULES: Array<[RegExp, RegExp]> = [
    [/^(?:python(?:\d+(?:\.\d+)*)?|py)$/, /\s(?:-[a-z]*c\b|--command\b)/i],
    [/^(?:node|nodejs)$/, /\s(?:-[a-z]*[ep]\b|--eval\b|--print\b|-r\b|--require\b|--import\b|--loader\b)/i],
    [/^(?:deno|bun)$/, /\s(?:eval\b|-[a-z]*[ep]\b|--eval\b|--print\b)/i],
    [/^(?:ruby|perl)$/, /\s(?:-[a-z]*e\b|--eval\b)/i],
    [/^php$/, /\s(?:-[a-z]*r\b|--run\b)/i],
    [/^(?:bash|sh|zsh|dash|ksh|fish)$/, /\s(?:-[a-z]*c\b|--command\b)/i],
    [/^(?:pwsh|powershell)$/, /\s-(?:c|co|com|comm|comma|comman|command|e|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)\b/i],
    [/^cmd$/, /\s\/[ck]\b/i]
]

function commandBase(word: string): string {
    return word.replace(/^["']|["']$/g, '').split(/[\\/]/).pop()?.replace(/\.exe$/i, '').toLowerCase() ?? ''
}

function isInlineCode(trimmed: string): boolean {
    const firstSpace = trimmed.search(/\s/)
    if (firstSpace < 0) return false
    const base = commandBase(trimmed.slice(0, firstSpace))
    const rest = trimmed.slice(firstSpace)
    return INLINE_CODE_RULES.some(([interp, flag]) => interp.test(base) && flag.test(rest))
}

/** Single-word bare commands that are strictly read-only and safe to remember alone. */
const SAFE_BARE_COMMANDS = new Set(['ls', 'pwd', 'cat', 'echo', 'rg', 'grep'])

const THREE_WORD_TOOLS = new Set([
    'npm', 'pnpm', 'yarn', 'bun', 'npx', 'git', 'cargo', 'go',
    'python', 'python3', 'pip', 'uv', 'dotnet', 'make', 'mvn', 'gradle', 'gradlew'
])

/**
 * "npm run test -- --watch" -> "npm run test": what "allow similar" remembers.
 * Empty when the command shouldn't be remembered at all (multiline, shell
 * operators, env-var prefixes, inline code execution, or bare non-read-only binaries).
 */
export function commandPrefix(command: string): string {
    if (/[\r\n\0]/.test(command)) return ''
    const trimmed = command.trim()
    if (!trimmed || isInlineCode(trimmed) || /[;&|`$<>]/.test(trimmed)) return ''
    const words = trimmed.split(/\s+/)
    // Never strip or auto-allow leading ENV=val assignments or `env` wrappers
    // (e.g. `LD_PRELOAD=/tmp/x.so npm test` must not match a remembered `npm test`).
    if (!words.length || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) return ''
    const base = commandBase(words[0])
    if (base === 'env') return ''
    if (words.length === 1) {
        return SAFE_BARE_COMMANDS.has(base) ? words[0] : ''
    }
    const take = THREE_WORD_TOOLS.has(base) ? 3 : 2
    // Preserve all tokens including `-`-prefixed flags so e.g. `git -c ...` never
    // collapses onto a remembered `git status` prefix.
    return words.slice(0, take).join(' ')
}

/** "localhost:5173" for http://localhost:5173/x; empty when it isn't a URL. */
export function urlHost(url: unknown): string {
    try { return new URL(String(url ?? '')).host } catch { return '' }
}

export class ApprovalMemory {
    private readonly tools = new Set<string>()
    private readonly commands = new Set<string>()

    /** Local web addresses are remembered per host, everything else per tool. */
    private key(tool: AgentTool, args: Record<string, unknown>): string {
        return tool.kind === 'web' ? `${tool.name}:${urlHost(args.url)}` : tool.name
    }

    remember(tool: AgentTool, args: Record<string, unknown>) {
        if (tool.kind === 'execute') {
            const prefix = commandPrefix(String(args.command ?? ''))
            if (prefix) this.commands.add(prefix)
        } else this.tools.add(this.key(tool, args))
    }

    allows(tool: AgentTool, args: Record<string, unknown>): boolean {
        if (tool.kind === 'execute') {
            const command = String(args.command ?? '')
            const prefix = commandPrefix(command)
            return !!prefix && !isDangerousCommand(command) && this.commands.has(prefix)
        }
        return this.tools.has(this.key(tool, args))
    }

    clear() {
        this.tools.clear()
        this.commands.clear()
    }
}

export function needsApproval(tool: AgentTool, args: Record<string, unknown>, mode: AgentMode, memory: ApprovalMemory): boolean {
    switch (tool.kind) {
        case 'read':
            if (tool.name === 'get_diagnostics') {
                // Normalize raw path (strip whitespace, quotes, trailing slashes) identically to resolvePath()
                // so a padded path cannot bypass project-wide diagnostic command approval.
                const rawPath = String(args.path ?? '').trim().replace(/^["']|["']$/g, '').replace(/[\\/]+$/, '')
                if (isProjectDiagnostic(rawPath)) {
                    return mode !== 'full-auto' && !memory.allows(tool, args)
                }
            }
            return false
        case 'search':
        case 'plan':
            return false
        case 'web':
            return tool.name === 'web_fetch' && isPrivateUrl(args.url) && !memory.allows(tool, args)
        case 'edit':
            return mode === 'ask' && !memory.allows(tool, args)
        case 'delete':
            return mode !== 'full-auto' && !memory.allows(tool, args)
        case 'execute': {
            if (tool.name === 'stop_command') return false
            const command = String(args.command ?? '')
            if (isDangerousCommand(command)) return true
            return mode !== 'full-auto' && !memory.allows(tool, args)
        }
    }
}
