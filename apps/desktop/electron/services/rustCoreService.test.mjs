/* SPDX-License-Identifier: AGPL-3.0-only */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)
const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kalynt-rust-core-test-'))

async function loadRustCoreModule() {
    const entry = fileURLToPath(new URL('./rustCoreService.ts', import.meta.url))
    const outFile = path.join(tmpRoot, 'rustCoreService.bundle.cjs')
    await build({
        entryPoints: [entry],
        bundle: true,
        outfile: outFile,
        platform: 'node',
        format: 'cjs',
    })
    return require(outFile)
}

const { rustCoreService, RustCoreService } = await loadRustCoreModule()

after(async () => {
    rustCoreService.dispose()
    await fs.rm(tmpRoot, { recursive: true, force: true })
})

test('ping, isAvailable, and getStatus succeed against built kalynt-core binary', async () => {
    assert.equal(rustCoreService.isAvailable(), true, 'kalynt-core binary should be discovered')

    const pong = await rustCoreService.ping()
    assert.ok(pong, 'ping should return non-null result')
    assert.equal(pong.pong, true)
    assert.equal(pong.version, '2.1.0')

    const status = rustCoreService.getStatus()
    assert.equal(status.available, true)
    assert.equal(status.running, true)
    assert.equal(status.version, '2.1.0')
    assert.ok(status.binaryPath && status.binaryPath.includes('kalynt-core'))
    assert.equal(status.consecutiveFailures, 0)
})

test('sha256File matches official FIPS 180-4 vectors and node:crypto on large binary files', async () => {
    const abcPath = path.join(tmpRoot, 'abc.txt')
    await fs.writeFile(abcPath, 'abc', 'utf8')
    const abcRes = await rustCoreService.sha256File(abcPath)
    assert.ok(abcRes)
    assert.equal(abcRes.bytes, 3)
    assert.equal(
        abcRes.sha256,
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )

    const binPath = path.join(tmpRoot, 'random-200k.bin')
    const randomBuf = crypto.randomBytes(200 * 1024 + 37)
    await fs.writeFile(binPath, randomBuf)
    const expectedHash = crypto.createHash('sha256').update(randomBuf).digest('hex')

    const binRes = await rustCoreService.sha256File(binPath)
    assert.ok(binRes)
    assert.equal(binRes.bytes, randomBuf.length)
    assert.equal(binRes.sha256, expectedHash)
})

test('copyPath preserves non-UTF-8 binary .dat bytes (0x80..0xFF) and enforces overwrite & self-copy guards', async () => {
    const copyDir = path.join(tmpRoot, 'copy-case')
    await fs.mkdir(copyDir, { recursive: true })

    // Craft a binary .dat file specifically containing invalid UTF-8 bytes 0x80..0xFF plus 0x00..0x7F
    const rawBytes = Buffer.alloc(65_536)
    for (let i = 0; i < rawBytes.length; i++) {
        rawBytes[i] = i < 32_768 ? (0x80 + (i % 128)) : (i % 256)
    }
    const srcDat = path.join(copyDir, 'payload.dat')
    const dstDat = path.join(copyDir, 'payload-copied.dat')
    await fs.writeFile(srcDat, rawBytes)

    const copied = await rustCoreService.copyPath({
        source: srcDat,
        destination: dstDat,
        overwrite: false,
    })
    assert.ok(copied, 'copyPath should succeed on fresh destination')
    assert.equal(copied.filesCopied, 1)
    assert.equal(copied.bytesCopied, rawBytes.length)

    const dstBytes = await fs.readFile(dstDat)
    assert.equal(Buffer.compare(dstBytes, rawBytes), 0, 'Copied binary .dat bytes must match bit-for-bit')

    // Overwrite = false must fail cleanly (returning null) without corrupting existing target
    const overwriteRejected = await rustCoreService.copyPath({
        source: srcDat,
        destination: dstDat,
        overwrite: false,
    })
    assert.equal(overwriteRejected, null)

    // Overwrite = true must succeed
    const overwriteAllowed = await rustCoreService.copyPath({
        source: srcDat,
        destination: dstDat,
        overwrite: true,
    })
    assert.ok(overwriteAllowed)
    assert.equal(overwriteAllowed.filesCopied, 1)

    // Copying directory into its own descendant must be rejected cleanly
    const selfRejected = await rustCoreService.copyPath({
        source: copyDir,
        destination: path.join(copyDir, 'nested-into-self'),
        overwrite: true,
    })
    assert.equal(selfRejected, null)
})

test('search handles >1.5MB text file cleanly and skips binary files', async () => {
    const searchDir = path.join(tmpRoot, 'search-case')
    await fs.mkdir(path.join(searchDir, 'src'), { recursive: true })
    await fs.mkdir(path.join(searchDir, 'node_modules', 'ignored'), { recursive: true })

    // Build a >1.5MB file (~1.65MB) with target token near the bottom
    const lineChunk = 'const fillerPaddingValue = "kalynt_benchmark_padding_text_0123456789";\n'
    const repeatCount = 24_000
    const largeText = `${lineChunk.repeat(repeatCount)}export const KALYNT_TARGET_MARKER = "found_it";\n`
    assert.ok(Buffer.byteLength(largeText, 'utf8') > 1_500_000, 'Test file must exceed 1.5MB')
    await fs.writeFile(path.join(searchDir, 'src', 'huge.ts'), largeText, 'utf8')

    // Binary file containing NUL byte AND the search token — must be skipped!
    const binPayload = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0xff, 0xfe]),
        Buffer.from('KALYNT_TARGET_MARKER', 'utf8'),
    ])
    await fs.writeFile(path.join(searchDir, 'src', 'blob.dat'), binPayload)

    // Excluded directory file — must not be searched!
    await fs.writeFile(
        path.join(searchDir, 'node_modules', 'ignored', 'skip.ts'),
        'export const KALYNT_TARGET_MARKER = "should_skip";\n',
        'utf8',
    )

    const res = await rustCoreService.search({
        root: searchDir,
        pattern: 'kalynt_target_marker',
        caseSensitive: false,
        wholeWord: true,
    })

    assert.ok(res, 'search should return a valid result')
    assert.equal(res.filesSearched, 1)
    assert.equal(res.skippedBinary, 1)
    assert.equal(res.skippedOversize, 0)
    assert.equal(res.truncated, false)
    assert.equal(res.matches.length, 1)
    assert.equal(res.matches[0].file, 'src/huge.ts')
    assert.equal(res.matches[0].line, repeatCount + 1)
    assert.equal(res.matches[0].column, 14)
    assert.equal(res.matches[0].matchLength, 'kalynt_target_marker'.length)
    assert.ok(res.matches[0].lineText.includes('KALYNT_TARGET_MARKER'))
})

test('glob matches files, excludes default dirs, sorts by mtime desc, and respects limit', async () => {
    const globDir = path.join(tmpRoot, 'glob-case')
    await fs.mkdir(path.join(globDir, 'src', 'nested'), { recursive: true })
    await fs.mkdir(path.join(globDir, 'dist'), { recursive: true })

    const older = path.join(globDir, 'src', 'older.ts')
    const newer = path.join(globDir, 'src', 'nested', 'newer.ts')
    const excluded = path.join(globDir, 'dist', 'bundle.ts')

    await fs.writeFile(older, 'export const oldVal = 1;\n', 'utf8')
    await fs.writeFile(newer, 'export const newVal = 2;\n', 'utf8')
    await fs.writeFile(excluded, 'export const distVal = 3;\n', 'utf8')

    // Explicitly set distinct mtimes so ordering is deterministic
    const tOld = new Date(Date.now() - 60_000)
    const tNew = new Date(Date.now())
    await fs.utimes(older, tOld, tOld)
    await fs.utimes(newer, tNew, tNew)

    const all = await rustCoreService.glob({
        root: globDir,
        pattern: '**/*.ts',
    })
    assert.ok(all)
    assert.equal(all.total, 2)
    assert.equal(all.truncated, false)
    assert.deepEqual(all.files, ['src/nested/newer.ts', 'src/older.ts'])

    const limited = await rustCoreService.glob({
        root: globDir,
        pattern: '**/*.ts',
        limit: 1,
    })
    assert.ok(limited)
    assert.equal(limited.total, 2)
    assert.equal(limited.truncated, true)
    assert.deepEqual(limited.files, ['src/nested/newer.ts'])
})

test('indexWorkspace extracts multi-language symbols in parallel', async () => {
    const idxDir = path.join(tmpRoot, 'index-case')
    await fs.mkdir(path.join(idxDir, 'src'), { recursive: true })

    await fs.writeFile(
        path.join(idxDir, 'src', 'App.tsx'),
        [
            'export interface AppProps { title: string }',
            'export const APP_VERSION = "2.1.0"',
            'export const AppShell = ({ title }: AppProps) => <h1>{title}</h1>',
            'export function computeTotal(a: number, b: number) {',
            '    return a + b',
            '}',
        ].join('\n'),
        'utf8',
    )

    await fs.writeFile(
        path.join(idxDir, 'src', 'engine.rs'),
        [
            'pub struct SearchEngine { pub threads: usize }',
            'pub trait Indexer { fn run(&self); }',
            'impl Indexer for SearchEngine {',
            '    fn run(&self) {}',
            '}',
        ].join('\n'),
        'utf8',
    )

    await fs.writeFile(
        path.join(idxDir, 'src', 'worker.py'),
        [
            'MAX_JOBS = 16',
            'class WorkerPool:',
            '    def execute(self, job):',
            '        return job',
        ].join('\n'),
        'utf8',
    )

    const res = await rustCoreService.indexWorkspace({ root: idxDir })
    assert.ok(res, 'indexWorkspace should return result')
    assert.equal(res.files.length, 3)
    assert.equal(typeof res.durationMs, 'number')

    const appFile = res.files.find((f) => f.relativePath === 'src/App.tsx')
    assert.ok(appFile)
    assert.equal(appFile.language, 'tsx')
    assert.ok(appFile.symbols.some((s) => s.name === 'AppProps' && s.kind === 'interface'))
    assert.ok(appFile.symbols.some((s) => s.name === 'APP_VERSION' && s.kind === 'const'))
    assert.ok(appFile.symbols.some((s) => s.name === 'AppShell' && s.kind === 'component'))
    assert.ok(appFile.symbols.some((s) => s.name === 'computeTotal' && s.kind === 'function'))

    const rsFile = res.files.find((f) => f.relativePath === 'src/engine.rs')
    assert.ok(rsFile)
    assert.equal(rsFile.language, 'rust')
    assert.ok(rsFile.symbols.some((s) => s.name === 'SearchEngine' && s.kind === 'struct'))
    assert.ok(rsFile.symbols.some((s) => s.name === 'Indexer' && s.kind === 'trait'))
    assert.ok(rsFile.symbols.some((s) => s.name === 'SearchEngine' && s.kind === 'impl'))
    assert.ok(rsFile.symbols.some((s) => s.name === 'run' && s.kind === 'method'))

    const pyFile = res.files.find((f) => f.relativePath === 'src/worker.py')
    assert.ok(pyFile)
    assert.equal(pyFile.language, 'python')
    assert.ok(pyFile.symbols.some((s) => s.name === 'MAX_JOBS' && s.kind === 'const'))
    assert.ok(pyFile.symbols.some((s) => s.name === 'WorkerPool' && s.kind === 'class'))
    assert.ok(pyFile.symbols.some((s) => s.name === 'execute' && s.kind === 'method'))
})

test('unavailable binary falls back cleanly with null results', async () => {
    const missing = new RustCoreService(path.join(tmpRoot, 'does-not-exist-kalynt-core'))
    try {
        assert.equal(missing.isAvailable(), false)
        assert.equal(missing.getStatus().available, false)
        assert.equal(missing.getStatus().binaryPath, null)
        assert.equal(await missing.ping(), null)
        assert.equal(await missing.sha256File(path.join(tmpRoot, 'abc.txt')), null)
        assert.equal(await missing.search({ root: tmpRoot, pattern: 'abc' }), null)
    } finally {
        missing.dispose()
    }
})
