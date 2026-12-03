/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * electron-builder afterPack hook.
 *
 * node-llama-cpp ships outside app.asar (extraResources) so its native
 * binaries can load. extraResources only copies the node-llama-cpp and
 * @node-llama-cpp folders, though, and npm hoists most of node-llama-cpp's
 * own dependencies to the repository's root node_modules. Without them the
 * packaged app fails to load the local AI engine ("Cannot find module
 * 'graceful-fs'"). This hook copies that dependency closure next to it.
 */
const fs = require('node:fs')
const path = require('node:path')

const ENGINE = 'node-llama-cpp'

/** Node's lookup: walk up from `fromDir` through each node_modules folder. */
function resolvePackageDir(name, fromDir) {
    for (let dir = fromDir; ; dir = path.dirname(dir)) {
        const candidate = path.join(dir, 'node_modules', name)
        if (fs.existsSync(path.join(candidate, 'package.json'))) return fs.realpathSync(candidate)
        if (path.dirname(dir) === dir) return null
    }
}

/** Every installed package node-llama-cpp needs at runtime, as real paths. */
function dependencyClosure(engineDir) {
    const seen = new Set([engineDir])
    const queue = [engineDir]
    while (queue.length) {
        const dir = queue.pop()
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
        const names = Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })
        for (const name of names) {
            const found = resolvePackageDir(name, dir)
            // Optional platform packages for other OSes are simply not installed.
            if (!found || seen.has(found)) continue
            seen.add(found)
            queue.push(found)
        }
    }
    return seen
}

exports.default = async function afterPack(context) {
    const desktopDir = context.packager.info.appDir
    const engineDir = resolvePackageDir(ENGINE, desktopDir)
    if (!engineDir) throw new Error(`[after-pack] ${ENGINE} is not installed`)

    // Anchor at the outermost node_modules containing the engine (or repo root)
    // so both hoisted and workspace-local transitive dependencies copy cleanly.
    const rootModules = path.dirname(engineDir)
    const repoRootModules = path.resolve(desktopDir, '..', '..', 'node_modules')
    const target = path.join(context.packager.getResourcesDir(context.appOutDir), 'node_modules')

    let copied = 0
    for (const dir of dependencyClosure(engineDir)) {
        let relative = path.relative(rootModules, dir)
        if (relative.startsWith('..') && fs.existsSync(repoRootModules)) {
            const alt = path.relative(repoRootModules, dir)
            if (!alt.startsWith('..')) relative = alt
        }
        // extraResources already copied node-llama-cpp itself (without nested node_modules) and @node-llama-cpp/*
        if (relative === ENGINE || relative.startsWith(`@node-llama-cpp${path.sep}`)) continue
        if (relative.startsWith('..')) {
            const marker = `${path.sep}node_modules${path.sep}`
            const idx = dir.lastIndexOf(marker)
            if (idx === -1) throw new Error(`[after-pack] ${dir} is outside ${rootModules}`)
            relative = dir.slice(idx + marker.length)
        }
        const dest = path.join(target, relative)
        if (fs.existsSync(dest)) continue
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        fs.cpSync(dir, dest, { recursive: true, dereference: true })
        copied++
    }
    console.log(`  • after-pack      copied ${copied} ${ENGINE} dependencies into resources/node_modules`)

    // Ensure node-pty's macOS/Linux spawn-helper retains executable permissions after unpacking.
    if (context.electronPlatformName !== 'win32') {
        const unpackedPty = path.join(context.packager.getResourcesDir(context.appOutDir), 'app.asar.unpacked', 'node_modules', 'node-pty')
        if (fs.existsSync(unpackedPty)) {
            const stack = [unpackedPty]
            while (stack.length) {
                const cur = stack.pop()
                for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
                    const full = path.join(cur, entry.name)
                    if (entry.isDirectory()) stack.push(full)
                    else if (entry.name === 'spawn-helper') {
                        try { fs.chmodSync(full, 0o755) } catch { /* ignore */ }
                    }
                }
            }
        }
    }

    // Bundle the compiled Rust native-core daemon into resources/bin/ when built.
    const isWin = context.electronPlatformName === 'win32'
    const rustBinName = isWin ? 'kalynt-core.exe' : 'kalynt-core'
    const rustBinSrc = path.resolve(desktopDir, '..', '..', 'packages', 'native-core', 'target', 'release', rustBinName)
    if (fs.existsSync(rustBinSrc)) {
        const binDir = path.join(context.packager.getResourcesDir(context.appOutDir), 'bin')
        fs.mkdirSync(binDir, { recursive: true })
        const rustBinDest = path.join(binDir, rustBinName)
        fs.copyFileSync(rustBinSrc, rustBinDest)
        if (!isWin) fs.chmodSync(rustBinDest, 0o755)
        console.log(`  • after-pack      bundled Rust native core into resources/bin/${rustBinName}`)
    } else {
        console.log(`  • after-pack      Rust native core binary not found at ${rustBinSrc}; packaged app will use JS fallback`)
    }
}
