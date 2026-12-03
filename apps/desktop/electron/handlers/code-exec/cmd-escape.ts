/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Building the cmd.exe command line that runs a .cmd/.bat file, escaped the
 * way cross-spawn does it (lib/util/escape.js).
 */

// cmd.exe metacharacters, escaped with ^. See http://www.robvanderwoude.com/escapechars.php
const META_CHARS = /([()\][%!^"`<>&|;, *?])/g

// npm bin shims under node_modules/.bin re-parse forwarded %* arguments through cmd.exe a second time.
const NPM_BIN_SHIM = /(?:^|[\\/])node_modules[\\/]\.bin[\\/][^\\/]+\.(?:cmd|bat)$/i

/**
 * Quotes an argument for the program (backslashes before a quote or before the
 * closing quote are doubled), then escapes every cmd.exe metacharacter with ^,
 * the quotes included, so cmd.exe passes it through as plain text.
 */
export function escapeCmdArgument(arg: string, doubleEscape = false): string {
    if (/[\r\n]/.test(arg)) {
        throw new Error('cmd.exe arguments must not contain CR or LF characters')
    }
    let quoted = ''
    let slashes = 0
    for (const ch of arg) {
        if (ch === '\\') {
            slashes++
            continue
        }
        quoted += ch === '"' ? '\\'.repeat(slashes * 2 + 1) + ch : '\\'.repeat(slashes) + ch
        slashes = 0
    }
    quoted = `"${quoted}${'\\'.repeat(slashes * 2)}"`
    const escaped = quoted.replace(META_CHARS, '^$1')
    return doubleEscape ? escaped.replace(META_CHARS, '^$1') : escaped
}

/**
 * The line cmd.exe runs for `command ...args`. The program path is quoted, not
 * caret-escaped: Windows paths can't contain quotes, and quoting keeps paths
 * with spaces (C:\Program Files\...) working.
 */
export function cmdCommandLine(command: string, args: string[]): string {
    if (/[\r\n]/.test(command)) {
        throw new Error('cmd.exe command path must not contain CR or LF characters')
    }
    const doubleEscape = NPM_BIN_SHIM.test(command)
    return [`"${command}"`, ...args.map(arg => escapeCmdArgument(arg, doubleEscape))].join(' ')
}
