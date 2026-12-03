/* SPDX-License-Identifier: AGPL-3.0-only */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('./safeZip.ts', import.meta.url))],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm'
})
const { extractZipSafely } = await import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`
)

const tempDirs = []
after(async () => {
    await Promise.all(tempDirs.map(d => fs.rm(d, { recursive: true, force: true })))
})

function crc32(buf) {
    let crc = 0xffffffff
    for (let i = 0; i < buf.length; i++) {
        crc ^= buf[i]
        for (let k = 0; k < 8; k++) {
            crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1)
        }
    }
    return (crc ^ 0xffffffff) >>> 0
}

function buildZip(entries) {
    const locals = []
    const centrals = []
    let offset = 0

    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, 'utf8')
        const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '', 'utf8')
        const method = entry.deflate ? 8 : 0
        const compressed = entry.deflate ? zlib.deflateRawSync(raw) : raw
        const sum = crc32(raw)
        const externalAttrs = entry.externalAttributes ?? 0

        const local = Buffer.alloc(30 + nameBuf.length)
        local.writeUInt32LE(0x04034b50, 0)
        local.writeUInt16LE(20, 4)
        local.writeUInt16LE(0, 6)
        local.writeUInt16LE(method, 8)
        local.writeUInt16LE(0, 10)
        local.writeUInt16LE(0, 12)
        local.writeUInt32LE(sum, 14)
        local.writeUInt32LE(compressed.length, 18)
        local.writeUInt32LE(raw.length, 22)
        local.writeUInt16LE(nameBuf.length, 26)
        local.writeUInt16LE(0, 28)
        nameBuf.copy(local, 30)

        const central = Buffer.alloc(46 + nameBuf.length)
        central.writeUInt32LE(0x02014b50, 0)
        central.writeUInt16LE((3 << 8) | 20, 4) // Unix creator
        central.writeUInt16LE(20, 6)
        central.writeUInt16LE(0, 8)
        central.writeUInt16LE(method, 10)
        central.writeUInt16LE(0, 12)
        central.writeUInt16LE(0, 14)
        central.writeUInt32LE(sum, 16)
        central.writeUInt32LE(compressed.length, 20)
        central.writeUInt32LE(raw.length, 24)
        central.writeUInt16LE(nameBuf.length, 28)
        central.writeUInt16LE(0, 30)
        central.writeUInt16LE(0, 32)
        central.writeUInt16LE(0, 34)
        central.writeUInt16LE(0, 36)
        central.writeUInt32LE(externalAttrs >>> 0, 38)
        central.writeUInt32LE(offset, 42)
        nameBuf.copy(central, 46)

        locals.push(local, compressed)
        centrals.push(central)
        offset += local.length + compressed.length
    }

    const centralDir = Buffer.concat(centrals)
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(0, 4)
    eocd.writeUInt16LE(0, 6)
    eocd.writeUInt16LE(entries.length, 8)
    eocd.writeUInt16LE(entries.length, 10)
    eocd.writeUInt32LE(centralDir.length, 12)
    eocd.writeUInt32LE(offset, 16)
    eocd.writeUInt16LE(0, 20)

    return Buffer.concat([...locals, centralDir, eocd])
}

test('K11 safeZip: extracts stored and deflated entries preserving binary bytes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kalynt-safezip-'))
    tempDirs.push(dir)
    const zipPath = path.join(dir, 'ok.zip')
    const outDir = path.join(dir, 'out')
    const binary = Buffer.from([0x00, 0xff, 0xfe, 0x89, 0x50, 0x4e, 0x47])
    await fs.writeFile(zipPath, buildZip([
        { name: 'dir/hello.txt', data: 'hello world\n', deflate: true },
        { name: 'raw.bin', data: binary, deflate: false }
    ]))

    const res = await extractZipSafely(zipPath, outDir)
    assert.equal(res.filesExtracted, 2)
    assert.equal(await fs.readFile(path.join(outDir, 'dir/hello.txt'), 'utf8'), 'hello world\n')
    assert.deepEqual(await fs.readFile(path.join(outDir, 'raw.bin')), binary)
})

test('K11 safeZip: rejects zip-slip path traversal and symlink entries', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kalynt-safezip-'))
    tempDirs.push(dir)

    const slipZip = path.join(dir, 'slip.zip')
    await fs.writeFile(slipZip, buildZip([{ name: '../escape.txt', data: 'evil' }]))
    await assert.rejects(extractZipSafely(slipZip, path.join(dir, 'out1')), /traversal/i)

    const symZip = path.join(dir, 'sym.zip')
    await fs.writeFile(symZip, buildZip([{
        name: 'link.txt',
        data: '/etc/passwd',
        externalAttributes: (0o120777 << 16) >>> 0
    }]))
    await assert.rejects(extractZipSafely(symZip, path.join(dir, 'out2')), /symbolic link|symlink/i)
})

test('K11 safeZip: rejects zip-bomb archives exceeding byte cap', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kalynt-safezip-'))
    tempDirs.push(dir)

    const bombZip = path.join(dir, 'bomb.zip')
    await fs.writeFile(bombZip, buildZip([{ name: 'huge.txt', data: Buffer.alloc(64 * 1024, 0x41), deflate: true }]))
    await assert.rejects(
        extractZipSafely(bombZip, path.join(dir, 'out'), { maxTotalBytes: 1024, maxSingleFileBytes: 1024 }),
        /exceeds/i
    )
})
