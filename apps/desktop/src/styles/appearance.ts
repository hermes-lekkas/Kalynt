/* SPDX-License-Identifier: AGPL-3.0-only */
import type { ResolvedTheme } from '../stores/appStore'

// Monaco and xterm require concrete color values. Match the surface roles in tokens.css.
export const appearance = {
    light: { canvas: '#fcfcf8', chrome: '#f5f5f0', raised: '#ffffff', text: '#20221f', muted: '#59624f', line: '#d9dcd1', edge: '#7b846f', focus: '#4f682f', selection: '#d8e5c5' },
    dark: { canvas: '#191c18', chrome: '#20251e', raised: '#272d23', text: '#f5f5f0', muted: '#a8afa0', line: '#37402f', edge: '#78866e', focus: '#c5ef8b', selection: '#405333' },
    black: { canvas: '#101110', chrome: '#181918', raised: '#222422', text: '#f5f5f0', muted: '#afb5ad', line: '#333633', edge: '#747b73', focus: '#c5ef8b', selection: '#3c4934' },
    amoled: { canvas: '#000000', chrome: '#0c0d0c', raised: '#161816', text: '#f5f5f0', muted: '#afb5ad', line: '#2b2e2b', edge: '#737c72', focus: '#c5ef8b', selection: '#303d2a' }
} as const satisfies Record<ResolvedTheme, Record<string, string>>
