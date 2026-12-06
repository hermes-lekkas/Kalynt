/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Creating and configuring the main BrowserWindow: platform quirks, the
 * Content-Security-Policy applied to every response, and RAM-saving
 * lifecycle hooks.
 */
import { BrowserWindow, session, shell } from 'electron'
import type { BrowserWindow as BrowserWindowType } from 'electron'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sendToWindow } from './utils/window'

// VITE_DEV_SERVER_URL
export const VITE_DEV_SERVER_URL = process.env['VITE_DEV_SERVER_URL']

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['https:', 'http:', 'mailto:'])
const ALLOWED_PERMISSIONS = new Set([
    'clipboard-read',
    'clipboard-sanitized-write',
    'notifications',
    'media',
    'fullscreen'
])

function isAllowedExternalUrl(raw: string): string | null {
    const trimmed = raw.trim()
    if (!trimmed) return null
    try {
        const parsed = new URL(trimmed)
        if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) return null
        if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.hostname) return null
        return parsed.toString()
    } catch {
        return null
    }
}

function isAllowedAppNavigation(targetUrl: string): boolean {
    try {
        const parsed = new URL(targetUrl)
        if (VITE_DEV_SERVER_URL) {
            const devOrigin = new URL(VITE_DEV_SERVER_URL).origin
            return parsed.origin === devOrigin
        }
        if (parsed.protocol !== 'file:') return false
        const targetFile = path.resolve(fileURLToPath(parsed))
        const expectedIndex = path.resolve(__dirname, '../dist/index.html')
        if (process.platform === 'win32') {
            return targetFile.toLowerCase() === expectedIndex.toLowerCase()
        }
        return targetFile === expectedIndex
    } catch {
        return false
    }
}

// Register the CSP header hook and permission handler once on the default session (not per window).
let cspRegistered = false

function ensureCspHeaders() {
    if (cspRegistered) return
    cspRegistered = true

    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
        callback(ALLOWED_PERMISSIONS.has(permission))
    })

    // SECURITY FIX: Add Content Security Policy headers (deduplicating any existing CSP headers)
    // HIGH-003: Strengthened CSP with additional directives
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
        const cleanedHeaders: Record<string, string[]> = {}
        if (details.responseHeaders) {
            for (const [key, value] of Object.entries(details.responseHeaders)) {
                if (key.toLowerCase() !== 'content-security-policy') {
                    cleanedHeaders[key] = value
                }
            }
        }
        callback({
            responseHeaders: {
                ...cleanedHeaders,
                'Content-Security-Policy': [
                    "default-src 'self';" +
                    // Monaco and the bundler need eval; React DevTools runs on 8097 in development.
                    "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:" + (VITE_DEV_SERVER_URL ? ' http://localhost:8097' : '') + ';' +
                    "style-src 'self' 'unsafe-inline';" +
                    "img-src 'self' data: blob: https:;" +
                    "font-src 'self' data:;" +
                    // Built-in signaling server, public signaling (wss) and cloud AI / GitHub / model APIs (https).
                    "connect-src 'self' ws://localhost:4444 wss: https:" + (VITE_DEV_SERVER_URL ? ' ws://localhost:* http://localhost:*' : '') + ';' +
                    "media-src 'self' blob:;" +
                    "worker-src 'self' blob:;" +
                    "object-src 'none';" +
                    "base-uri 'self';" +
                    "form-action 'self';" +
                    "frame-ancestors 'none';"
                ]
            }
        })
    })
}

// Window management
export function createAppWindow(): BrowserWindowType {
    const isLinux = process.platform === 'linux'
    const isMac = process.platform === 'darwin'

    ensureCspHeaders()

    const win = new BrowserWindow({
        width: 1400,
        height: 900,
        minWidth: 800,
        minHeight: 600,
        // Keep frame: true on macOS (required by titleBarStyle: 'hiddenInset' so
        // native traffic lights render cleanly) and on Linux for WM compatibility;
        // use frameless window with custom WindowControls on Windows.
        frame: isLinux || isMac,
        titleBarStyle: isMac ? 'hiddenInset' : 'default',
        ...(isMac && { trafficLightPosition: { x: 16, y: 14 } }),
        icon: path.join(__dirname, VITE_DEV_SERVER_URL
            ? (isLinux ? '../public/Kalynt.png' : '../public/Kalynt_256x256.ico')
            : (isLinux ? '../dist/Kalynt.png' : '../dist/Kalynt_256x256.ico')),
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,  // SECURITY FIX: Enable sandbox on all platforms for production security
            spellcheck: false,  // RAM: Saves ~20-30MB (no dictionary loaded)
            v8CacheOptions: 'bypassHeatCheck',  // RAM: Faster V8 code caching, less heap growth
            backgroundThrottling: true,  // RAM: Throttle timers/requestAnimationFrame when hidden
        },
        transparent: false,
        backgroundColor: '#20251e',
        show: false
    })

    win.webContents.setWindowOpenHandler(({ url }) => {
        const safeUrl = isAllowedExternalUrl(url)
        if (safeUrl) {
            void shell.openExternal(safeUrl).catch(err => {
                console.warn('[AppWindow] Failed to open external URL:', err)
            })
        } else {
            console.warn('[AppWindow] Blocked window.open for disallowed URL:', String(url).slice(0, 120))
        }
        return { action: 'deny' }
    })

    win.webContents.on('will-navigate', (event, url) => {
        if (!isAllowedAppNavigation(url)) {
            event.preventDefault()
            console.warn('[AppWindow] Blocked will-navigate away from app origin:', String(url).slice(0, 120))
        }
    })

    win.webContents.on('will-redirect', (event, url) => {
        if (!isAllowedAppNavigation(url)) {
            event.preventDefault()
            console.warn('[AppWindow] Blocked will-redirect away from app origin:', String(url).slice(0, 120))
        }
    })

    const emitMaximized = () => {
        if (!win.isDestroyed()) {
            sendToWindow(win, 'window:maximized-changed', win.isMaximized())
        }
    }
    const emitFullScreen = () => {
        if (!win.isDestroyed()) {
            sendToWindow(win, 'window:fullscreen-changed', win.isFullScreen())
            sendToWindow(win, 'window:maximized-changed', win.isMaximized())
        }
    }
    win.on('maximize', emitMaximized)
    win.on('unmaximize', emitMaximized)
    win.on('enter-full-screen', emitFullScreen)
    win.on('leave-full-screen', emitFullScreen)

    win.once('ready-to-show', () => {
        win.show()

        // RAM Optimization: Clear old Chromium session data on startup
        session.defaultSession.clearStorageData({
            storages: ['cachestorage', 'shadercache', 'serviceworkers'],
        }).catch(() => { /* ignore */ })
    })

    // RAM Optimization: Working set trimming on minimize/restore
    // When minimized, trigger aggressive GC + clear renderer back/forward cache
    win.on('minimize', () => {
        // Trigger GC in each renderer
        sendToWindow(win, 'performance:request-gc', undefined)
        // Trigger main process GC
        if (typeof globalThis.gc === 'function') {
            try { globalThis.gc() } catch { /* ignore */ }
        }
        // Clear Chromium back-forward cache to free page snapshots
        session.defaultSession.clearCache().catch(() => { /* ignore */ })
    })

    if (VITE_DEV_SERVER_URL) {
        void win.loadURL(VITE_DEV_SERVER_URL)
        // RAM: Only open DevTools if explicitly requested (saves ~50MB)
        if (process.argv.includes('--devtools')) {
            win.webContents.openDevTools()
        }
    } else {
        void win.loadFile(path.join(__dirname, '../dist/index.html'))
    }

    win.on('closed', () => {
        // The caller drops its reference to the window here.
    })

    return win
}
