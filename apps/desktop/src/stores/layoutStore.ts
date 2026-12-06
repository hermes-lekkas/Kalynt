/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Persisted interface layout: which regions are open, their sizes, and editor
 * display preferences. Pure UI state — nothing here reaches the main process.
 */
import { create } from 'zustand'
import { persist, createJSONStorage, type StateStorage } from 'zustand/middleware'

export type MainView = 'code' | 'tasks' | 'history' | 'files'
export type SidePanel = 'files' | 'search' | 'git' | 'debug' | 'outline'
export type BottomTab = 'problems' | 'terminal' | 'output' | 'build' | 'debug'

const VALID_SIDE_PANELS: ReadonlySet<SidePanel> = new Set(['files', 'search', 'git', 'debug', 'outline'])
const VALID_BOTTOM_TABS: ReadonlySet<BottomTab> = new Set(['problems', 'terminal', 'output', 'build', 'debug'])

function sanitizeSidePanel(value: unknown): SidePanel {
    return typeof value === 'string' && VALID_SIDE_PANELS.has(value as SidePanel)
        ? (value as SidePanel)
        : 'files'
}

function sanitizeBottomTab(value: unknown): BottomTab {
    return typeof value === 'string' && VALID_BOTTOM_TABS.has(value as BottomTab)
        ? (value as BottomTab)
        : 'terminal'
}
export const COMPACT_LAYOUT_QUERY = '(max-width: 1090px)'

export type RightTab = 'agent' | 'team'
export type AutoSaveMode = 'off' | 'afterDelay' | 'onFocusChange'
export type LineNumbersMode = 'on' | 'off' | 'relative'
export type RenderWhitespaceMode = 'none' | 'selection' | 'boundary' | 'all'

export const LAYOUT_LIMITS = {
    sidebar: { min: 180, max: 520, default: 232 },
    right: { min: 280, max: 720, default: 352 },
    bottom: { min: 120, max: 640, default: 192 }
} as const

export const EDITOR_PREF_DEFAULTS = {
    wordWrap: true,
    minimap: false,
    stickyScroll: true,
    editorFontSize: 13,
    tabSize: 2,
    insertSpaces: true,
    autoSave: 'off' as AutoSaveMode,
    formatOnSave: false,
    lineNumbers: 'on' as LineNumbersMode,
    renderWhitespace: 'selection' as RenderWhitespaceMode,
    fontFamily: '',
    inlineBlame: true
} as const

export interface EditorPrefs {
    wordWrap: boolean
    minimap: boolean
    stickyScroll: boolean
    editorFontSize: number
    splitEditor: boolean
    splitRatio: number
    tabSize: number
    insertSpaces: boolean
    autoSave: AutoSaveMode
    formatOnSave: boolean
    lineNumbers: LineNumbersMode
    renderWhitespace: RenderWhitespaceMode
    fontFamily: string
    inlineBlame: boolean
}

interface LayoutState extends EditorPrefs {
    mainView: MainView

    compact: boolean
    drawer: 'side' | 'right' | null
    setCompact: (compact: boolean) => void
    closeDrawer: () => void

    sidebarOpen: boolean
    sidebarWidth: number
    sidePanel: SidePanel

    bottomOpen: boolean
    bottomHeight: number
    bottomTab: BottomTab

    rightOpen: boolean
    rightWidth: number
    rightTab: RightTab

    setMainView: (view: MainView) => void
    setSidebarOpen: (open: boolean) => void
    setSidebarWidth: (width: number) => void
    /** Opens the side bar on a panel, or closes it when that panel is already showing. */
    toggleSidePanel: (panel: SidePanel) => void
    showSidePanel: (panel: SidePanel) => void
    setBottomOpen: (open: boolean) => void
    setBottomHeight: (height: number) => void
    showBottomTab: (tab: BottomTab) => void
    setBottomTab: (tab: BottomTab) => void
    setRightOpen: (open: boolean) => void
    setRightWidth: (width: number) => void
    showRightTab: (tab: RightTab) => void
    setRightTab: (tab: RightTab) => void
    setEditorPref: (pref: Partial<EditorPrefs>) => void
}

function createDebouncedStorage(delayMs = 200): StateStorage {
    const pending = new Map<string, string>()
    let timer: ReturnType<typeof setTimeout> | null = null

    const flush = () => {
        if (timer !== null) {
            clearTimeout(timer)
            timer = null
        }
        if (pending.size === 0) return
        try {
            pending.forEach((value, key) => {
                localStorage.setItem(key, value)
            })
        } catch {
            // Storage may be unavailable or full; fail silently for UI layout state.
        }
        pending.clear()
    }

    if (typeof window !== 'undefined') {
        window.addEventListener('pagehide', flush)
        window.addEventListener('beforeunload', flush)
    }

    return {
        getItem: (name) => {
            if (pending.has(name)) return pending.get(name)!
            try {
                return localStorage.getItem(name)
            } catch {
                return null
            }
        },
        setItem: (name, value) => {
            pending.set(name, value)
            if (timer !== null) clearTimeout(timer)
            timer = setTimeout(flush, delayMs)
        },
        removeItem: (name) => {
            pending.delete(name)
            try {
                localStorage.removeItem(name)
            } catch {
                // Ignore storage errors.
            }
        }
    }
}

const debouncedStorage = createDebouncedStorage(200)

export const sidebarVisible = (state: LayoutState) => state.compact ? state.drawer === 'side' : state.sidebarOpen
export const rightPanelVisible = (state: LayoutState) => state.compact ? state.drawer === 'right' : state.rightOpen

export const useLayoutStore = create<LayoutState>()(
    persist(
        (set, get) => ({
            mainView: 'code',

            compact: typeof window !== 'undefined' && window.matchMedia?.(COMPACT_LAYOUT_QUERY).matches === true,
            drawer: null,
            setCompact: compact => set({ compact, drawer: null }),
            closeDrawer: () => set({ drawer: null }),

            sidebarOpen: true,
            sidebarWidth: LAYOUT_LIMITS.sidebar.default,
            sidePanel: 'files',

            bottomOpen: false,
            bottomHeight: LAYOUT_LIMITS.bottom.default,
            bottomTab: 'terminal',

            rightOpen: true,
            rightWidth: LAYOUT_LIMITS.right.default,
            rightTab: 'agent',

            ...EDITOR_PREF_DEFAULTS,
            splitEditor: false,
            splitRatio: 0.5,

            setMainView: mainView => set({ mainView }),
            setSidebarOpen: sidebarOpen => set(get().compact ? { drawer: sidebarOpen ? 'side' : null } : { sidebarOpen }),
            setSidebarWidth: sidebarWidth => set({ sidebarWidth }),
            toggleSidePanel: panel => {
                const state = get()
                if (sidebarVisible(state) && state.sidePanel === panel) state.setSidebarOpen(false)
                else state.showSidePanel(panel)
            },
            showSidePanel: panel => set(get().compact
                ? { drawer: 'side', sidePanel: panel }
                : { sidebarOpen: true, sidePanel: panel }),
            setBottomOpen: bottomOpen => set(bottomOpen ? { bottomOpen, drawer: null } : { bottomOpen }),
            setBottomHeight: bottomHeight => set({ bottomHeight }),
            showBottomTab: bottomTab => set({ bottomOpen: true, bottomTab }),
            setBottomTab: bottomTab => set({ bottomTab }),
            setRightOpen: rightOpen => set(get().compact ? { drawer: rightOpen ? 'right' : null } : { rightOpen }),
            setRightWidth: rightWidth => set({ rightWidth }),
            showRightTab: rightTab => set(get().compact ? { drawer: 'right', rightTab } : { rightOpen: true, rightTab }),
            setRightTab: rightTab => set({ rightTab }),
            setEditorPref: pref => set(pref)
        }),
        {
            name: 'kalynt-layout',
            version: 3,
            storage: createJSONStorage(() => debouncedStorage),
            partialize: ({ compact: _compact, drawer: _drawer, ...layout }) => layout,
            migrate: (persisted) => {
                const state = (persisted && typeof persisted === 'object' ? persisted : {}) as Partial<LayoutState>
                return {
                    ...EDITOR_PREF_DEFAULTS,
                    ...state,
                    sidePanel: sanitizeSidePanel(state.sidePanel),
                    bottomTab: sanitizeBottomTab(state.bottomTab)
                }
            },
            merge: (persisted, current) => {
                const state = (persisted && typeof persisted === 'object' ? persisted : {}) as Partial<LayoutState>
                return {
                    ...current,
                    ...state,
                    compact: current.compact,
                    drawer: null,
                    sidePanel: sanitizeSidePanel(state.sidePanel ?? current.sidePanel),
                    bottomTab: sanitizeBottomTab(state.bottomTab ?? current.bottomTab)
                }
            }
        }
    )
)
