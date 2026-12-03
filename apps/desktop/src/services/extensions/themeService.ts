/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Loads, converts, applies, and restores VS Code color themes contributed by
 * installed extensions across both Kalynt UI CSS variables and Monaco Editor.
 */
import { useAppStore, type ExtensionThemeSelection, type ResolvedTheme } from '../../stores/appStore'
import { useNotificationStore } from '../../stores/notificationStore'
import { extensionService } from './extensionService'
import { appearance } from '../../styles/appearance'

export interface MonacoTokenRule {
    token: string
    foreground?: string
    background?: string
    fontStyle?: string
}

export interface MonacoThemeData {
    base: 'vs' | 'vs-dark' | 'hc-black' | 'hc-light'
    inherit: boolean
    rules: MonacoTokenRule[]
    colors: Record<string, string>
}

export interface MonacoThemeApplier {
    apply: (theme: LoadedExtensionTheme) => Promise<void>
    restore: (resolvedBase: ResolvedTheme) => Promise<void>
}

export interface ContributedThemeEntry {
    id: string
    label: string
    uiTheme: 'vs' | 'vs-dark' | 'hc-black' | 'hc-light'
    path: string
    extensionId: string
    extensionName?: string
}

export interface ThemeTokenColorRule {
    name?: string
    scope?: string | string[]
    settings: {
        foreground?: string
        background?: string
        fontStyle?: string
    }
}

export interface LoadedExtensionTheme {
    id: string
    extensionId: string
    extensionName: string
    label: string
    uiTheme: 'vs' | 'vs-dark' | 'hc-black' | 'hc-light'
    colors: Record<string, string>
    tokenColors: ThemeTokenColorRule[]
}

const VALID_COLOR = /^(?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|(?:rgba?|hsla?)\(\s*[0-9.%\s,/-]+\))$/

const APPLIED_CSS_VARS = [
    '--bg',
    '--surface',
    '--raised',
    '--hover',
    '--active',
    '--line',
    '--line-strong',
    '--text',
    '--text-2',
    '--text-3',
    '--text-4',
    '--focus',
    '--agent',
    '--agent-solid',
    '--primary',
    '--on-primary',
    '--success',
    '--warning',
    '--danger',
    '--info',
    '--diff-add',
    '--diff-remove'
] as const

function builtinEditorTheme(theme: ResolvedTheme): MonacoThemeData {
    const palette = appearance[theme]
    const paper = theme === 'light'
    const keyword = paper ? '614885' : 'CEAFe9'
    const type = paper ? '256153' : '9AD1BF'
    return {
        base: paper ? 'vs' : 'vs-dark',
        inherit: true,
        rules: [
            { token: 'comment', foreground: palette.muted.slice(1), fontStyle: 'italic' },
            { token: 'keyword', foreground: keyword },
            { token: 'keyword.control', foreground: keyword },
            { token: 'storage', foreground: keyword },
            { token: 'string', foreground: paper ? '376133' : 'A8D39E' },
            { token: 'number', foreground: paper ? '8D5028' : 'E6B180' },
            { token: 'regexp', foreground: paper ? '8D5028' : 'E6B180' },
            { token: 'type', foreground: type },
            { token: 'type.identifier', foreground: type },
            { token: 'tag', foreground: paper ? '943765' : 'E59DBF' },
            { token: 'attribute.name', foreground: paper ? '81581C' : 'E5BD7E' }
        ],
        colors: {
            'editor.background': palette.canvas,
            'editor.foreground': palette.text,
            'editor.lineHighlightBackground': palette.chrome,
            'editor.lineHighlightBorder': '#00000000',
            'editor.selectionBackground': palette.selection,
            'editor.inactiveSelectionBackground': palette.selection + '80',
            'editor.findMatchBackground': paper ? '#F1D98B' : '#785D2B',
            'editor.findMatchHighlightBackground': paper ? '#F1D98B70' : '#785D2B80',
            'editorCursor.foreground': palette.focus,
            'editorLineNumber.foreground': palette.muted,
            'editorLineNumber.activeForeground': palette.text,
            'editorIndentGuide.background1': palette.line,
            'editorIndentGuide.activeBackground1': palette.edge,
            'editorGutter.background': palette.canvas,
            'editorWidget.background': palette.raised,
            'editorWidget.border': palette.line,
            'editorSuggestWidget.background': palette.raised,
            'editorSuggestWidget.border': palette.line,
            'editorSuggestWidget.selectedBackground': palette.selection,
            'editorHoverWidget.background': palette.raised,
            'editorHoverWidget.border': palette.line,
            'editorStickyScroll.background': palette.chrome,
            'editorStickyScrollHover.background': palette.raised,
            'minimap.background': palette.canvas,
            'scrollbarSlider.background': palette.edge + '55',
            'scrollbarSlider.hoverBackground': palette.edge + '88',
            'scrollbarSlider.activeBackground': palette.edge + 'AA',
            'editorOverviewRuler.border': '#00000000',
            'diffEditor.insertedLineBackground': paper ? '#DCE9D1' : '#2C3E2A',
            'diffEditor.removedLineBackground': paper ? '#F3DFDE' : '#452D30',
            'focusBorder': palette.focus
        }
    }
}

export const BUILTIN_MONACO_THEMES: Record<ResolvedTheme, MonacoThemeData> = {
    light: builtinEditorTheme('light'),
    dark: builtinEditorTheme('dark'),
    black: builtinEditorTheme('black'),
    amoled: builtinEditorTheme('amoled')
}

export function uiThemeBase(uiTheme?: string): ResolvedTheme {
    return uiTheme === 'vs' || uiTheme === 'hc-light' ? 'light' : 'dark'
}

function sanitizeColor(value: string | undefined): string | undefined {
    if (!value) return undefined
    const trimmed = value.trim()
    return VALID_COLOR.test(trimmed) ? trimmed : undefined
}

function pickColor(colors: Record<string, string>, keys: string[]): string | undefined {
    for (const key of keys) {
        const val = sanitizeColor(colors[key])
        if (val) return val
    }
    return undefined
}

/** Maps a VS Code theme's `colors` table to Kalynt CSS custom properties. */
export function mapThemeToCssVariables(theme: LoadedExtensionTheme): Record<string, string> {
    const c = theme.colors ?? {}
    const vars: Record<string, string> = {}
    const assign = (cssVar: (typeof APPLIED_CSS_VARS)[number], keys: string[]) => {
        const val = pickColor(c, keys)
        if (val) vars[cssVar] = val
    }

    assign('--bg', ['editor.background'])
    assign('--surface', ['sideBar.background', 'activityBar.background', 'panel.background', 'titleBar.activeBackground', 'editor.background'])
    assign('--raised', ['editorWidget.background', 'dropdown.background', 'input.background', 'sideBar.background'])
    assign('--hover', ['list.hoverBackground', 'toolbar.hoverBackground', 'editor.lineHighlightBackground'])
    assign('--active', ['list.activeSelectionBackground', 'editor.selectionBackground', 'list.inactiveSelectionBackground'])
    assign('--line', ['panel.border', 'sideBar.border', 'editorGroup.border', 'titleBar.border'])
    assign('--line-strong', ['input.border', 'dropdown.border', 'contrastBorder', 'editorWidget.border', 'panel.border'])
    assign('--text', ['editor.foreground', 'foreground'])
    assign('--text-2', ['sideBar.foreground', 'foreground', 'editor.foreground'])
    assign('--text-3', ['descriptionForeground', 'editorLineNumber.foreground', 'tab.inactiveForeground'])
    assign('--text-4', ['editorLineNumber.foreground', 'disabledForeground'])
    assign('--focus', ['focusBorder', 'button.background'])
    assign('--agent', ['textLink.foreground', 'button.background', 'focusBorder'])
    assign('--agent-solid', ['button.background', 'focusBorder'])
    assign('--primary', ['button.background', 'textLink.foreground'])
    assign('--on-primary', ['button.foreground'])
    assign('--success', ['gitDecoration.addedResourceForeground', 'terminal.ansiGreen'])
    assign('--warning', ['editorWarning.foreground', 'gitDecoration.modifiedResourceForeground'])
    assign('--danger', ['editorError.foreground', 'errorForeground', 'gitDecoration.deletedResourceForeground'])
    assign('--info', ['editorInfo.foreground', 'textLink.foreground'])
    assign('--diff-add', ['diffEditor.insertedTextBackground'])
    assign('--diff-remove', ['diffEditor.removedTextBackground'])

    return vars
}

/**
 * Maps TextMate scopes commonly found in VS Code themes onto Monaco Monarch token names.
 * Monaco matches token prefixes, so preserving both mapped Monarch tokens and top-level
 * TextMate scopes gives broad syntax highlighting coverage.
 */
const SCOPE_TO_MONACO_TOKENS: Array<[RegExp, string[]]> = [
    [/^comment(?:\.|$)/, ['comment']],
    [/^string(?:\.|$)/, ['string']],
    [/^constant\.numeric(?:\.|$)/, ['number']],
    [/^string\.regexp(?:\.|$)/, ['regexp']],
    [/^keyword\.control(?:\.|$)/, ['keyword.control', 'keyword']],
    [/^keyword\.operator(?:\.|$)/, ['operator', 'delimiter']],
    [/^keyword(?:\.|$)/, ['keyword']],
    [/^storage(?:\.|$)/, ['storage', 'keyword']],
    [/^entity\.name\.type(?:\.|$)|^support\.type(?:\.|$)|^entity\.name\.class(?:\.|$)/, ['type', 'type.identifier']],
    [/^entity\.name\.function(?:\.|$)|^support\.function(?:\.|$)/, ['identifier.function', 'function']],
    [/^entity\.name\.tag(?:\.|$)/, ['tag']],
    [/^entity\.other\.attribute-name(?:\.|$)/, ['attribute.name']],
    [/^variable(?:\.|$)/, ['variable', 'identifier']],
    [/^constant\.language(?:\.|$)|^constant\.other(?:\.|$)/, ['constant', 'keyword']],
    [/^punctuation(?:\.|$)/, ['delimiter']]
]

function normalizeMonacoHex(color: string | undefined): string | undefined {
    const clean = sanitizeColor(color)
    if (!clean || !clean.startsWith('#')) return undefined
    return clean.slice(1)
}

/** Converts a loaded VS Code color theme into a Monaco standalone theme data object. */
export function mapThemeToMonacoData(theme: LoadedExtensionTheme): MonacoThemeData {
    const base: MonacoThemeData['base'] = theme.uiTheme === 'vs' ? 'vs'
        : theme.uiTheme === 'hc-light' ? 'hc-light'
            : theme.uiTheme === 'hc-black' ? 'hc-black'
                : 'vs-dark'

    const rules: MonacoTokenRule[] = []
    const seen = new Set<string>()

    for (const entry of theme.tokenColors ?? []) {
        const foreground = normalizeMonacoHex(entry.settings?.foreground)
        const background = normalizeMonacoHex(entry.settings?.background)
        const fontStyle = typeof entry.settings?.fontStyle === 'string' ? entry.settings.fontStyle.trim() : undefined
        if (!foreground && !background && !fontStyle) continue

        const rawScopes = Array.isArray(entry.scope)
            ? entry.scope
            : typeof entry.scope === 'string'
                ? entry.scope.split(',')
                : ['']

        for (const rawScope of rawScopes) {
            const scope = rawScope.trim()
            const targets: string[] = scope ? [scope] : ['']
            for (const [pattern, mapped] of SCOPE_TO_MONACO_TOKENS) {
                if (pattern.test(scope)) targets.push(...mapped)
            }
            for (const token of targets) {
                const key = `${token}|${foreground ?? ''}|${background ?? ''}|${fontStyle ?? ''}`
                if (seen.has(key)) continue
                seen.add(key)
                rules.push({
                    token,
                    ...(foreground ? { foreground } : {}),
                    ...(background ? { background } : {}),
                    ...(fontStyle ? { fontStyle } : {})
                })
            }
        }
    }

    const colors: Record<string, string> = {}
    for (const [key, val] of Object.entries(theme.colors ?? {})) {
        const clean = sanitizeColor(val)
        if (clean) colors[key] = clean
    }

    return {
        base,
        inherit: true,
        rules,
        colors
    }
}

let monacoApplier: MonacoThemeApplier | null = null
let activeLoadedTheme: LoadedExtensionTheme | null = null
let watchersAttached = false
let syncingTheme = false
let queuedSyncRescan: boolean | null = null

export function registerMonacoThemeApplier(applier: MonacoThemeApplier): void {
    monacoApplier = applier
    if (activeLoadedTheme) {
        void applier.apply(activeLoadedTheme)
    }
}

function clearDomThemeOverrides(): void {
    if (typeof document === 'undefined') return
    const root = document.documentElement
    for (const cssVar of APPLIED_CSS_VARS) {
        root.style.removeProperty(cssVar)
    }
    delete root.dataset.extensionTheme
}

function applyDomThemeOverrides(theme: LoadedExtensionTheme): void {
    if (typeof document === 'undefined') return
    const root = document.documentElement
    clearDomThemeOverrides()
    root.dataset.theme = uiThemeBase(theme.uiTheme)
    root.dataset.extensionTheme = theme.id
    const vars = mapThemeToCssVariables(theme)
    for (const [prop, value] of Object.entries(vars)) {
        root.style.setProperty(prop, value)
    }
}

async function applyMonacoExtensionTheme(theme: LoadedExtensionTheme): Promise<void> {
    activeLoadedTheme = theme
    if (monacoApplier) {
        await monacoApplier.apply(theme)
    }
}

export async function restoreBuiltinTheme(resolvedBase: ResolvedTheme): Promise<void> {
    const { extensionTheme, resolvedTheme } = useAppStore.getState()
    if (extensionTheme || resolvedTheme !== resolvedBase) return
    activeLoadedTheme = null
    clearDomThemeOverrides()
    if (typeof document !== 'undefined') {
        document.documentElement.dataset.theme = resolvedBase
    }
    if (monacoApplier) {
        await monacoApplier.restore(resolvedBase)
    }
}

/** Selects and applies a contributed VS Code extension theme, persisting it across restarts. */
export async function selectExtensionTheme(entry: ContributedThemeEntry | ExtensionThemeSelection): Promise<boolean> {
    const loaded = await extensionService.loadTheme(entry.extensionId, entry.id)
    if (!loaded) {
        useNotificationStore.getState().addNotification(`Couldn't load theme "${entry.label}".`, 'error')
        return false
    }
    const selection: ExtensionThemeSelection = {
        id: loaded.id,
        extensionId: loaded.extensionId,
        label: loaded.label,
        uiTheme: loaded.uiTheme
    }
    useAppStore.getState().setExtensionTheme(selection)
    applyDomThemeOverrides(loaded)
    await applyMonacoExtensionTheme(loaded)
    return true
}

/**
 * Verifies the persisted contributed theme on startup or whenever installed/enabled
 * extensions change. Falls back cleanly to built-in Dark/Light if removed or disabled.
 */
export async function syncActiveExtensionTheme(options: { rescan?: boolean } = {}): Promise<void> {
    const shouldRescan = options.rescan !== false
    if (syncingTheme) {
        queuedSyncRescan = (queuedSyncRescan ?? false) || shouldRescan
        return
    }
    syncingTheme = true
    try {
        const state = useAppStore.getState()
        const active = state.extensionTheme
        if (!active) {
            await restoreBuiltinTheme(state.resolvedTheme)
            return
        }

        // Ensure extensions are scanned at least once before checking availability,
        // but skip rescanning when already triggered by an installed-list update.
        if (shouldRescan) {
            await extensionService.scanExtensions()
        }
        const loaded = await extensionService.loadTheme(active.extensionId, active.id)
        if (useAppStore.getState().extensionTheme !== active) return
        if (loaded) {
            applyDomThemeOverrides(loaded)
            await applyMonacoExtensionTheme(loaded)
            return
        }

        // Active theme extension was uninstalled or disabled: fall back cleanly to built-in Dark/Light
        useAppStore.getState().setExtensionTheme(null)
        await restoreBuiltinTheme(useAppStore.getState().resolvedTheme)
        useNotificationStore.getState().addNotification(
            `Theme "${active.label}" is no longer available. Restored your built-in appearance.`,
            'info'
        )
    } finally {
        syncingTheme = false
        if (queuedSyncRescan !== null) {
            const nextRescan = queuedSyncRescan
            queuedSyncRescan = null
            void syncActiveExtensionTheme({ rescan: nextRescan })
        }
    }
}

/** Attaches extension lifecycle watchers once so theme removal triggers automatic fallback. */
export function ensureExtensionThemeWatchers(): void {
    if (watchersAttached) return
    watchersAttached = true
    extensionService.onContributionsChanged(() => {
        void syncActiveExtensionTheme({ rescan: false })
    })
    extensionService.onInstalledChange(() => {
        void syncActiveExtensionTheme({ rescan: false })
    })
    extensionService.onDeactivated(() => {
        void syncActiveExtensionTheme({ rescan: false })
    })
}
