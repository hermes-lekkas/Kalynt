/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Loads Monaco from the bundled npm package instead of a CDN so the editor
 * works offline, wires its web workers through Vite, configures modern TS/JS
 * IntelliSense + workspace type syncing, connects diagnostics & LSP providers,
 * and registers WCAG-legible Kalynt editor themes.
 */
import * as monaco from 'monaco-editor'
import { loader } from '@monaco-editor/react'
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'
import JsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker'
import CssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker'
import HtmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker'
import TsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker'
import { attachMonacoDiagnostics } from '../../../stores/diagnosticsStore'
import { lspClient } from '../../../services/lspClient'
import { BUILTIN_MONACO_THEMES } from '../../../services/extensions/themeService'
import type { ResolvedTheme } from '../../../stores/appStore'
import {
    WORKSPACE_TYPE_FILE_RE,
    discoverWorkspaceTypeFilesFromApi,
    installMonacoCancellationHandler,
    isCancellationError,
    normalizeFsPath,
    prioritizeWorkspaceTypeFiles,
    resolveTsConfigBaseUrl,
    stripJsonc
} from './monacoReliability'

self.MonacoEnvironment = {
    getWorker(_workerId: string, label: string) {
        if (label === 'json') return new JsonWorker()
        if (label === 'css' || label === 'scss' || label === 'less') return new CssWorker()
        if (label === 'html' || label === 'handlebars' || label === 'razor') return new HtmlWorker()
        if (label === 'typescript' || label === 'javascript') return new TsWorker()
        return new EditorWorker()
    }
}

loader.config({ monaco })

export const EDITOR_THEMES = {
    dark: 'kalynt-dark',
    light: 'kalynt-light',
    black: 'kalynt-black',
    amoled: 'kalynt-amoled'
} as const satisfies Record<ResolvedTheme, string>

for (const preset of Object.keys(EDITOR_THEMES) as ResolvedTheme[]) {
    monaco.editor.defineTheme(EDITOR_THEMES[preset], BUILTIN_MONACO_THEMES[preset])
}

const tsLang = monaco.languages.typescript

const BASE_COMPILER_OPTIONS: monaco.languages.typescript.CompilerOptions = {
    jsx: tsLang.JsxEmit.ReactJSX,
    target: tsLang.ScriptTarget.ESNext,
    module: tsLang.ModuleKind.ESNext,
    moduleResolution: tsLang.ModuleResolutionKind.NodeJs,
    esModuleInterop: true,
    allowSyntheticDefaultImports: true,
    allowJs: true,
    resolveJsonModule: true,
    noEmit: true,
    allowNonTsExtensions: true,
    isolatedModules: true,
    skipLibCheck: true
}

function applyCompilerOptions(overrides: Partial<monaco.languages.typescript.CompilerOptions> = {}) {
    const merged: monaco.languages.typescript.CompilerOptions = {
        ...BASE_COMPILER_OPTIONS,
        ...overrides,
        noEmit: true,
        allowNonTsExtensions: true
    }
    tsLang.typescriptDefaults.setCompilerOptions(merged)
    tsLang.javascriptDefaults.setCompilerOptions(merged)
}

tsLang.typescriptDefaults.setEagerModelSync(true)
tsLang.javascriptDefaults.setEagerModelSync(true)
tsLang.typescriptDefaults.setDiagnosticsOptions({
    noSemanticValidation: false,
    noSyntaxValidation: false,
    noSuggestionDiagnostics: false
})
tsLang.javascriptDefaults.setDiagnosticsOptions({
    noSemanticValidation: false,
    noSyntaxValidation: false,
    noSuggestionDiagnostics: false
})
applyCompilerOptions()

// Wire live Monaco diagnostics feed + non-TS LSP providers + cancellation guard once.
installMonacoCancellationHandler()
attachMonacoDiagnostics(monaco)
lspClient.registerProviders(monaco)

// ---------------------------------------------------------------------------
// Workspace tsconfig.json & extraLib synchronization (bounded & debounced)
// ---------------------------------------------------------------------------
const MAX_EXTRA_LIB_FILES = 140
const MAX_EXTRA_LIB_BYTES = 128 * 1024
const MAX_TOTAL_EXTRA_LIB_BYTES = 4 * 1024 * 1024
const EXTRA_LIB_DEBOUNCE_MS = 320

let syncGeneration = 0
let syncDebounceTimer: ReturnType<typeof setTimeout> | null = null
let activeExtraLibs: monaco.IDisposable[] = []
const fileExtraLibs = new Map<string, monaco.IDisposable[]>()

function mapJsxEmit(value?: unknown): monaco.languages.typescript.JsxEmit | undefined {
    switch (String(value ?? '').toLowerCase()) {
        case 'preserve': return tsLang.JsxEmit.Preserve
        case 'react': return tsLang.JsxEmit.React
        case 'react-native': return tsLang.JsxEmit.ReactNative
        case 'react-jsx': return tsLang.JsxEmit.ReactJSX
        case 'react-jsxdev': return tsLang.JsxEmit.ReactJSXDev
        case 'none': return tsLang.JsxEmit.None
        default: return undefined
    }
}

function mapScriptTarget(value?: unknown): monaco.languages.typescript.ScriptTarget | undefined {
    switch (String(value ?? '').toLowerCase()) {
        case 'es5': return tsLang.ScriptTarget.ES5
        case 'es6':
        case 'es2015': return tsLang.ScriptTarget.ES2015
        case 'es2016': return tsLang.ScriptTarget.ES2016
        case 'es2017': return tsLang.ScriptTarget.ES2017
        case 'es2018': return tsLang.ScriptTarget.ES2018
        case 'es2019': return tsLang.ScriptTarget.ES2019
        case 'es2020': return tsLang.ScriptTarget.ES2020
        case 'es2021':
        case 'es2022':
        case 'es2023':
        case 'es2024':
        case 'esnext': return tsLang.ScriptTarget.ESNext
        default: return undefined
    }
}

function mapModuleKind(value?: unknown): monaco.languages.typescript.ModuleKind | undefined {
    switch (String(value ?? '').toLowerCase()) {
        case 'commonjs': return tsLang.ModuleKind.CommonJS
        case 'amd': return tsLang.ModuleKind.AMD
        case 'umd': return tsLang.ModuleKind.UMD
        case 'system': return tsLang.ModuleKind.System
        case 'es6':
        case 'es2015': return tsLang.ModuleKind.ES2015
        case 'es2020':
        case 'es2022':
        case 'esnext':
        case 'nodenext':
        case 'preserve': return tsLang.ModuleKind.ESNext
        default: return undefined
    }
}

function mapTsConfigOptions(
    raw: Record<string, unknown>,
    folder: string
): Partial<monaco.languages.typescript.CompilerOptions> {
    const out: Partial<monaco.languages.typescript.CompilerOptions> = {}
    const jsx = mapJsxEmit(raw.jsx)
    if (jsx !== undefined) out.jsx = jsx
    const target = mapScriptTarget(raw.target)
    if (target !== undefined) out.target = target
    const mod = mapModuleKind(raw.module)
    if (mod !== undefined) out.module = mod
    if (typeof raw.strict === 'boolean') out.strict = raw.strict
    if (typeof raw.allowJs === 'boolean') out.allowJs = raw.allowJs
    if (typeof raw.checkJs === 'boolean') out.checkJs = raw.checkJs
    if (typeof raw.esModuleInterop === 'boolean') out.esModuleInterop = raw.esModuleInterop
    if (typeof raw.allowSyntheticDefaultImports === 'boolean') {
        out.allowSyntheticDefaultImports = raw.allowSyntheticDefaultImports
    }
    if (typeof raw.resolveJsonModule === 'boolean') out.resolveJsonModule = raw.resolveJsonModule
    if (typeof raw.experimentalDecorators === 'boolean') out.experimentalDecorators = raw.experimentalDecorators
    if (typeof raw.useDefineForClassFields === 'boolean') out.useDefineForClassFields = raw.useDefineForClassFields
    if (Array.isArray(raw.lib)) {
        out.lib = raw.lib.filter((entry): entry is string => typeof entry === 'string')
    }
    let hasPaths = false
    if (raw.paths && typeof raw.paths === 'object' && !Array.isArray(raw.paths)) {
        const paths: Record<string, string[]> = {}
        for (const [alias, targets] of Object.entries(raw.paths as Record<string, unknown>)) {
            if (Array.isArray(targets)) {
                paths[alias] = targets.filter((t): t is string => typeof t === 'string')
            }
        }
        if (Object.keys(paths).length > 0) {
            out.paths = paths
            hasPaths = true
        }
    }
    const resolvedBaseUrl = resolveTsConfigBaseUrl(
        folder,
        raw.baseUrl,
        hasPaths,
        fsPath => monaco.Uri.file(fsPath).toString()
    )
    if (resolvedBaseUrl) {
        out.baseUrl = resolvedBaseUrl
    }
    return out
}

function disposeWorkspaceExtraLibs(): void {
    activeExtraLibs.forEach(d => d.dispose())
    activeExtraLibs = []
    fileExtraLibs.forEach(list => list.forEach(d => d.dispose()))
    fileExtraLibs.clear()
}

async function discoverWorkspaceTypeFiles(folder: string): Promise<string[]> {
    const api = typeof window !== 'undefined' ? window.electronAPI : undefined
    return discoverWorkspaceTypeFilesFromApi(folder, api, MAX_EXTRA_LIB_FILES * 2)
}

async function runWorkspaceTypeSync(folder: string, generation: number): Promise<void> {
    const api = typeof window !== 'undefined' ? window.electronAPI : undefined
    if (!api?.fs?.readFile) return

    const normalizedRoot = normalizeFsPath(folder)

    // 1. Read tsconfig.json (or jsconfig.json) compilerOptions if present.
    let overrides: Partial<monaco.languages.typescript.CompilerOptions> = {}
    for (const configFile of ['tsconfig.json', 'jsconfig.json']) {
        const cfgRes = await api.fs.readFile(`${normalizedRoot}/${configFile}`).catch(() => null)
        if (generation !== syncGeneration) return
        if (cfgRes?.success && typeof cfgRes.content === 'string') {
            try {
                const parsed = JSON.parse(stripJsonc(cfgRes.content.replace(/^\uFEFF/, ''))) as { compilerOptions?: Record<string, unknown> }
                if (parsed?.compilerOptions && typeof parsed.compilerOptions === 'object') {
                    overrides = mapTsConfigOptions(parsed.compilerOptions, normalizedRoot)
                }
            } catch {
                // Invalid tsconfig; fall back cleanly to defaults.
            }
            break
        }
    }
    if (generation !== syncGeneration) return
    applyCompilerOptions(overrides)

    // 2. Sync bounded workspace TS/JS files via addExtraLib.
    const candidates = await discoverWorkspaceTypeFiles(normalizedRoot)
    if (generation !== syncGeneration) return

    // Prioritize declaration files first, then TS files, then JS files.
    const prioritized = prioritizeWorkspaceTypeFiles(candidates, MAX_EXTRA_LIB_FILES)

    disposeWorkspaceExtraLibs()
    let totalBytes = 0
    const CONCURRENCY = 8

    for (let i = 0; i < prioritized.length; i += CONCURRENCY) {
        if (generation !== syncGeneration || totalBytes >= MAX_TOTAL_EXTRA_LIB_BYTES) return
        const batch = prioritized.slice(i, i + CONCURRENCY)
        const reads = await Promise.all(
            batch.map(async filePath => {
                const res = await api.fs.readFile(filePath).catch(() => null)
                if (!res?.success || typeof res.content !== 'string') return null
                return { filePath, content: res.content }
            })
        )
        if (generation !== syncGeneration) return
        for (const item of reads) {
            if (!item) continue
            const bytes = item.content.length
            if (bytes === 0 || bytes > MAX_EXTRA_LIB_BYTES) continue
            if (totalBytes + bytes > MAX_TOTAL_EXTRA_LIB_BYTES) break
            totalBytes += bytes
            const normalizedKey = normalizeFsPath(item.filePath)
            const uri = monaco.Uri.file(normalizedKey).toString()
            const dTs = tsLang.typescriptDefaults.addExtraLib(item.content, uri)
            const dJs = tsLang.javascriptDefaults.addExtraLib(item.content, uri)
            activeExtraLibs.push(dTs, dJs)
            fileExtraLibs.set(normalizedKey, [dTs, dJs])
        }
    }
}

/**
 * Syncs workspace `tsconfig.json`/`jsconfig.json` compilerOptions and TS/JS files
 * into Monaco's TypeScript/JavaScript language services (bounded & debounced).
 * Returns a cleanup function that cancels pending syncs and clears extraLibs.
 */
export function syncWorkspaceTypes(folder: string | null): () => void {
    const gen = ++syncGeneration
    if (syncDebounceTimer) {
        clearTimeout(syncDebounceTimer)
        syncDebounceTimer = null
    }
    lspClient.setWorkspace(folder)

    if (!folder) {
        disposeWorkspaceExtraLibs()
        applyCompilerOptions()
        return () => undefined
    }

    syncDebounceTimer = setTimeout(() => {
        syncDebounceTimer = null
        void runWorkspaceTypeSync(folder, gen).catch(error => {
            if (!isCancellationError(error)) {
                console.warn('[Monaco] Workspace type sync failed:', error)
            }
        })
    }, EXTRA_LIB_DEBOUNCE_MS)

    return () => {
        if (syncGeneration === gen) {
            syncGeneration++
            if (syncDebounceTimer) {
                clearTimeout(syncDebounceTimer)
                syncDebounceTimer = null
            }
            disposeWorkspaceExtraLibs()
            applyCompilerOptions()
        }
    }
}

function disposeExtraLibKey(normalized: string): void {
    const existing = fileExtraLibs.get(normalized)
    if (!existing) return
    existing.forEach(d => d.dispose())
    activeExtraLibs = activeExtraLibs.filter(d => !existing.includes(d))
    fileExtraLibs.delete(normalized)
}

/** Disposes stale extraLib entries for a deleted file or folder prefix. */
export function removeWorkspaceExtraLib(filePath: string): void {
    const normalized = normalizeFsPath(filePath)
    for (const key of Array.from(fileExtraLibs.keys())) {
        if (key === normalized || key.startsWith(`${normalized}/`)) {
            disposeExtraLibKey(key)
        }
    }
}

/** Disposes stale extraLib entries under `oldPath` after a rename or move. */
export function renameWorkspaceExtraLib(oldPath: string, _newPath?: string): void {
    removeWorkspaceExtraLib(oldPath)
}

/** Updates a single workspace file's extraLib entry when saved or edited externally. */
export function updateWorkspaceExtraLib(filePath: string, content: string): void {
    const normalized = normalizeFsPath(filePath)
    disposeExtraLibKey(normalized)
    if (!WORKSPACE_TYPE_FILE_RE.test(normalized)) return
    if (content.length === 0 || content.length > MAX_EXTRA_LIB_BYTES) return
    const uri = monaco.Uri.file(normalized).toString()
    const dTs = tsLang.typescriptDefaults.addExtraLib(content, uri)
    const dJs = tsLang.javascriptDefaults.addExtraLib(content, uri)
    activeExtraLibs.push(dTs, dJs)
    fileExtraLibs.set(normalized, [dTs, dJs])
}

export { monaco }
