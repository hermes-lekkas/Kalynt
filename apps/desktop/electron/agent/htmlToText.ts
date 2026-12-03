/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Turns an HTML page into readable Markdown-like text for the agent: the main
 * content with headings, lists, links and code blocks kept, and scripts,
 * styles, navigation and other page chrome removed. Dependency-free.
 */

const NAMED: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
    lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', reg: '®', trade: '™', middot: '·', bull: '•', times: '×'
}

export function decodeEntities(text: string): string {
    return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
        if (code[0] === '#') {
            const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
            return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole
        }
        return NAMED[code.toLowerCase()] ?? whole
    })
}

const DROP_BLOCK_TAGS = new Set([
    'script', 'style', 'noscript', 'svg', 'template', 'iframe', 'canvas', 'select', 'textarea', 'button'
])
const DROP_VOID_TAGS = new Set(['input'])
const CHROME_TAGS = new Set(['nav', 'header', 'footer', 'aside'])

/** Linear-time scanner that removes HTML comments without multi-character regex replacement. */
function stripHtmlComments(html: string): string {
    let out = ''
    let idx = 0
    while (idx < html.length) {
        const start = html.indexOf('<!--', idx)
        if (start === -1) {
            out += html.slice(idx)
            break
        }
        out += html.slice(idx, start)
        const end = html.indexOf('-->', start + 4)
        if (end === -1) break
        idx = end + 3
    }
    return out
}

/** Linear-time scanner that drops full `<tag>...</tag>` blocks for the given lowercase tag set. */
function stripTagBlocks(html: string, blockTags: ReadonlySet<string>, voidTags?: ReadonlySet<string>): string {
    const lower = html.toLowerCase()
    let out = ''
    let idx = 0
    while (idx < html.length) {
        const lt = html.indexOf('<', idx)
        if (lt === -1) {
            out += html.slice(idx)
            break
        }
        out += html.slice(idx, lt)
        const gt = html.indexOf('>', lt + 1)
        if (gt === -1) break

        let nameStart = lt + 1
        while (nameStart < gt && /\s/.test(html[nameStart])) nameStart++
        let nameEnd = nameStart
        while (nameEnd < gt && /[a-z0-9-]/i.test(html[nameEnd])) nameEnd++
        const tag = lower.slice(nameStart, nameEnd)

        if (voidTags?.has(tag)) {
            idx = gt + 1
            continue
        }
        if (blockTags.has(tag)) {
            const closeMarker = `</${tag}`
            let closePos = lower.indexOf(closeMarker, gt + 1)
            let closeEnd = -1
            while (closePos !== -1) {
                const afterName = closePos + closeMarker.length
                const ch = lower[afterName]
                if (!ch || ch === '>' || /\s/.test(ch)) {
                    const endGt = html.indexOf('>', afterName)
                    if (endGt !== -1) closeEnd = endGt + 1
                    break
                }
                closePos = lower.indexOf(closeMarker, closePos + 1)
            }
            if (closeEnd === -1) break
            idx = closeEnd
            continue
        }

        out += html.slice(lt, gt + 1)
        idx = gt + 1
    }
    return out
}

/** Linear-time state-machine HTML tag stripper (immune to nested tag reconstruction and ReDoS). */
export function stripHtmlTags(input: string): string {
    let out = ''
    let inTag = false
    let quote: string | null = null
    for (let i = 0; i < input.length; i++) {
        const ch = input[i]
        if (!inTag) {
            if (ch === '<') {
                inTag = true
                quote = null
            } else if (ch !== '>') {
                out += ch
            }
        } else if (quote) {
            if (ch === quote) quote = null
        } else if (ch === '"' || ch === "'") {
            quote = ch
        } else if (ch === '>') {
            inTag = false
        }
    }
    return out
}

/** Allowlist only http: and https: URLs after resolving against baseUrl. */
function safeHttpHref(rawHref: string, baseUrl: string): string | null {
    const trimmed = decodeEntities(rawHref).trim()
    if (!trimmed || trimmed.startsWith('#')) return null
    try {
        const resolved = new URL(trimmed, baseUrl)
        if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null
        return resolved.toString()
    } catch {
        return null
    }
}

export function htmlToText(html: string, baseUrl: string): { title: string; text: string } {
    const rawTitle = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? ''
    const title = decodeEntities(stripHtmlTags(rawTitle).replace(/\s+/g, ' ').trim())

    let body = stripTagBlocks(stripHtmlComments(html), DROP_BLOCK_TAGS, DROP_VOID_TAGS)
    const main = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(body)
        ?? /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(body)
    body = main
        ? main[1]
        : stripTagBlocks(/<body[^>]*>([\s\S]*)<\/body>/i.exec(body)?.[1] ?? body, CHROME_TAGS)

    // Code blocks first, so their whitespace survives.
    const codeBlocks: string[] = []
    body = body.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
        codeBlocks.push(decodeEntities(stripHtmlTags(inner)).replace(/\n+$/, ''))
        return `\n\u0000CODE${codeBlocks.length - 1}\u0000\n`
    })

    body = body
        .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level: string, inner: string) => `\n\n${'#'.repeat(Number(level))} ${stripHtmlTags(inner).trim()}\n\n`)
        .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
            const text = stripHtmlTags(inner).trim()
            if (!text) return ''
            const safeUrl = safeHttpHref(href, baseUrl)
            return safeUrl ? `[${text}](${safeUrl})` : text
        })
        .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => '`' + stripHtmlTags(inner) + '`')
        .replace(/<li[^>]*>/gi, '\n- ')
        .replace(/<\/(p|div|section|ul|ol|table|tr|blockquote|li|dd|dt)>/gi, '\n')
        .replace(/<(br|hr)\s*\/?>/gi, '\n')
        .replace(/<t[dh][^>]*>/gi, ' | ')

    body = stripHtmlTags(body)

    let text = decodeEntities(body)
        .replace(/[ \t\f\v\u00a0]+/g, ' ')
        .replace(/ *\n */g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
    // Internal NUL-delimited placeholders keep code blocks out of HTML cleanup.
    // eslint-disable-next-line no-control-regex
    text = text.replace(/\u0000CODE(\d+)\u0000/g, (_m, n: string) => '```\n' + codeBlocks[Number(n)] + '\n```')
    return { title, text }
}
