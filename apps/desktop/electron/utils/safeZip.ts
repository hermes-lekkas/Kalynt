/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Zero-dependency, security-hardened ZIP extractor using only Node built-ins.
 * Prevents zip-slip path traversal, symlink escape, and zip-bomb resource exhaustion.
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

export interface SafeZipOptions {
    maxFiles?: number
    maxTotalBytes?: number
    maxSingleFileBytes?: number
}

export interface SafeZipResult {
    filesExtracted: number
    totalBytes: number
}

const DEFAULT_MAX_FILES = 20_000
const DEFAULT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024 // 1 GiB
const DEFAULT_MAX_SINGLE_FILE_BYTES = 256 * 1024 * 1024 // 256 MiB

const SIG_LOCAL_FILE_HEADER = 0x04034b50
const SIG_CENTRAL_DIR_HEADER = 0x02014b50
const SIG_EOCD = 0x06054b50
const SIG_ZIP64_EOCD_LOCATOR = 0x07064b50
const SIG_ZIP64_EOCD = 0x06064b50

const MAX_EOCD_SEARCH = 22 + 65_535
const UINT16_MAX = 0xffff
const UINT32_MAX = 0xffffffff

// Standard IEEE 802.3 CRC-32 lookup table (compatible with all Node versions).
const CRC32_TABLE = (() => {
    const table = new Uint32Array(256)
    for (let i = 0; i < 256; i++) {
        let c = i
        for (let k = 0; k < 8; k++) {
            c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
        }
        table[i] = c >>> 0
    }
    return table
})()

function crc32(buf: Buffer): number {
    let crc = 0xffffffff
    for (let i = 0; i < buf.length; i++) {
        crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
    }
    return (crc ^ 0xffffffff) >>> 0
}

function readExact(fd: number, size: number, position: number): Buffer {
    const buf = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
        const bytesRead = fs.readSync(fd, buf, offset, size - offset, position + offset)
        if (bytesRead <= 0) {
            throw new Error('Unexpected end of ZIP archive')
        }
        offset += bytesRead
    }
    return buf
}

function toSafeNumber(value: bigint, label: string): number {
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error(`ZIP64 ${label} exceeds safe integer range`)
    }
    return Number(value)
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
    const rel = path.relative(baseDir, targetPath)
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

interface CentralDirEntry {
    fileName: string
    flags: number
    compressionMethod: number
    expectedCrc32: number
    compressedSize: number
    uncompressedSize: number
    externalAttributes: number
    localHeaderOffset: number
}

interface EocdInfo {
    totalEntries: number
    cdSize: number
    cdOffset: number
}

function locateEocd(fd: number, fileSize: number): EocdInfo {
    if (fileSize < 22) {
        throw new Error('Invalid ZIP archive: file is too small')
    }
    const readSize = Math.min(fileSize, MAX_EOCD_SEARCH)
    const tailStart = fileSize - readSize
    const tail = readExact(fd, readSize, tailStart)

    let eocdPos = -1
    for (let i = tail.length - 22; i >= 0; i--) {
        if (tail.readUInt32LE(i) === SIG_EOCD) {
            const commentLen = tail.readUInt16LE(i + 20)
            if (i + 22 + commentLen === tail.length) {
                eocdPos = i
                break
            }
        }
    }
    if (eocdPos === -1) {
        throw new Error('Invalid ZIP archive: End of Central Directory record not found')
    }

    const diskNumber = tail.readUInt16LE(eocdPos + 4)
    const cdDiskNumber = tail.readUInt16LE(eocdPos + 6)
    let totalEntries = tail.readUInt16LE(eocdPos + 10)
    let cdSize = tail.readUInt32LE(eocdPos + 12)
    let cdOffset = tail.readUInt32LE(eocdPos + 16)

    const needsZip64 =
        diskNumber === UINT16_MAX ||
        cdDiskNumber === UINT16_MAX ||
        totalEntries === UINT16_MAX ||
        cdSize === UINT32_MAX ||
        cdOffset === UINT32_MAX

    if (needsZip64) {
        const locatorOffset = tailStart + eocdPos - 20
        if (locatorOffset < 0) {
            throw new Error('Invalid ZIP64 archive: missing EOCD locator')
        }
        const locator = readExact(fd, 20, locatorOffset)
        if (locator.readUInt32LE(0) !== SIG_ZIP64_EOCD_LOCATOR) {
            throw new Error('Invalid ZIP64 archive: bad EOCD locator signature')
        }
        const zip64EocdOffset = toSafeNumber(locator.readBigUInt64LE(8), 'EOCD offset')
        if (zip64EocdOffset + 56 > fileSize) {
            throw new Error('Invalid ZIP64 archive: EOCD record out of bounds')
        }
        const zip64Eocd = readExact(fd, 56, zip64EocdOffset)
        if (zip64Eocd.readUInt32LE(0) !== SIG_ZIP64_EOCD) {
            throw new Error('Invalid ZIP64 archive: bad EOCD signature')
        }
        totalEntries = toSafeNumber(zip64Eocd.readBigUInt64LE(32), 'entry count')
        cdSize = toSafeNumber(zip64Eocd.readBigUInt64LE(40), 'central directory size')
        cdOffset = toSafeNumber(zip64Eocd.readBigUInt64LE(48), 'central directory offset')
    }

    if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > fileSize) {
        throw new Error('Invalid ZIP archive: central directory exceeds archive bounds')
    }

    return { totalEntries, cdSize, cdOffset }
}

function parseCentralDirectory(
    fd: number,
    eocd: EocdInfo,
    maxFiles: number
): CentralDirEntry[] {
    if (eocd.totalEntries > maxFiles) {
        throw new Error(`ZIP archive contains ${eocd.totalEntries} entries, exceeding limit of ${maxFiles}`)
    }
    // Cap central directory buffer to avoid allocating unbounded memory on malformed headers.
    const maxCdBytes = Math.max(64 * 1024 * 1024, maxFiles * 4096)
    if (eocd.cdSize > maxCdBytes) {
        throw new Error(`ZIP central directory size (${eocd.cdSize} bytes) exceeds safety limit`)
    }

    const cdBuf = readExact(fd, eocd.cdSize, eocd.cdOffset)
    const entries: CentralDirEntry[] = []
    let pos = 0

    for (let i = 0; i < eocd.totalEntries; i++) {
        if (pos + 46 > cdBuf.length) {
            throw new Error('Invalid ZIP archive: truncated central directory header')
        }
        if (cdBuf.readUInt32LE(pos) !== SIG_CENTRAL_DIR_HEADER) {
            throw new Error('Invalid ZIP archive: bad central directory entry signature')
        }

        const flags = cdBuf.readUInt16LE(pos + 8)
        const compressionMethod = cdBuf.readUInt16LE(pos + 10)
        const expectedCrc32 = cdBuf.readUInt32LE(pos + 16)
        let compressedSize = cdBuf.readUInt32LE(pos + 20)
        let uncompressedSize = cdBuf.readUInt32LE(pos + 24)
        const fileNameLen = cdBuf.readUInt16LE(pos + 28)
        const extraLen = cdBuf.readUInt16LE(pos + 30)
        const commentLen = cdBuf.readUInt16LE(pos + 32)
        const externalAttributes = cdBuf.readUInt32LE(pos + 38)
        let localHeaderOffset = cdBuf.readUInt32LE(pos + 42)

        const nameStart = pos + 46
        const extraStart = nameStart + fileNameLen
        const nextPos = extraStart + extraLen + commentLen
        if (nextPos > cdBuf.length) {
            throw new Error('Invalid ZIP archive: central directory entry out of bounds')
        }

        const fileName = cdBuf.subarray(nameStart, extraStart).toString('utf8')

        // Parse ZIP64 extended information extra field (header ID 0x0001) when needed.
        if (
            uncompressedSize === UINT32_MAX ||
            compressedSize === UINT32_MAX ||
            localHeaderOffset === UINT32_MAX
        ) {
            let ex = extraStart
            const exEnd = extraStart + extraLen
            while (ex + 4 <= exEnd) {
                const headerId = cdBuf.readUInt16LE(ex)
                const dataSize = cdBuf.readUInt16LE(ex + 2)
                const dataStart = ex + 4
                if (dataStart + dataSize > exEnd) break
                if (headerId === 0x0001) {
                    let cur = dataStart
                    if (uncompressedSize === UINT32_MAX && cur + 8 <= dataStart + dataSize) {
                        uncompressedSize = toSafeNumber(cdBuf.readBigUInt64LE(cur), 'uncompressed size')
                        cur += 8
                    }
                    if (compressedSize === UINT32_MAX && cur + 8 <= dataStart + dataSize) {
                        compressedSize = toSafeNumber(cdBuf.readBigUInt64LE(cur), 'compressed size')
                        cur += 8
                    }
                    if (localHeaderOffset === UINT32_MAX && cur + 8 <= dataStart + dataSize) {
                        localHeaderOffset = toSafeNumber(cdBuf.readBigUInt64LE(cur), 'local header offset')
                    }
                    break
                }
                ex = dataStart + dataSize
            }
        }

        entries.push({
            fileName,
            flags,
            compressionMethod,
            expectedCrc32,
            compressedSize,
            uncompressedSize,
            externalAttributes,
            localHeaderOffset
        })
        pos = nextPos
    }

    return entries
}

function validateEntryPath(rawName: string): { segments: string[]; isDirectory: boolean } {
    if (rawName.includes('\0')) {
        throw new Error('ZIP entry path contains NUL byte')
    }
    const normalized = rawName.replace(/\\/g, '/')
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
        throw new Error(`ZIP entry uses an absolute path: ${rawName}`)
    }
    const isDirectory = normalized.endsWith('/')
    const rawSegments = normalized.split('/')
    const segments: string[] = []
    for (const seg of rawSegments) {
        if (seg === '' || seg === '.') continue
        if (seg === '..') {
            throw new Error(`ZIP entry attempts path traversal: ${rawName}`)
        }
        segments.push(seg)
    }
    return { segments, isDirectory }
}

/**
 * Safely extracts a ZIP archive to `targetDir` using only Node built-in modules.
 * Enforces strict path containment, symlink rejection, and decompression bounds.
 */
export async function extractZipSafely(
    zipPath: string,
    targetDir: string,
    options?: SafeZipOptions
): Promise<SafeZipResult> {
    const maxFiles = options?.maxFiles ?? DEFAULT_MAX_FILES
    const maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
    const maxSingleFileBytes = options?.maxSingleFileBytes ?? DEFAULT_MAX_SINGLE_FILE_BYTES

    fs.mkdirSync(targetDir, { recursive: true })
    const realTargetDir = fs.realpathSync(targetDir)

    const fd = fs.openSync(zipPath, 'r')
    try {
        const fileSize = fs.fstatSync(fd).size
        const eocd = locateEocd(fd, fileSize)
        const entries = parseCentralDirectory(fd, eocd, maxFiles)

        let filesExtracted = 0
        let totalBytes = 0

        for (const entry of entries) {
            // Reject encrypted entries.
            if ((entry.flags & 0x01) !== 0) {
                throw new Error(`Encrypted ZIP entries are not supported: ${entry.fileName}`)
            }

            // Inspect POSIX file mode in upper 16 bits of external attributes.
            const unixMode = (entry.externalAttributes >>> 16) & 0xffff
            const fileType = unixMode & 0o170000
            if (fileType === 0o120000) {
                throw new Error(`ZIP entry is a symbolic link, which is forbidden: ${entry.fileName}`)
            }
            if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
                throw new Error(`ZIP entry has unsupported special file type: ${entry.fileName}`)
            }

            const { segments, isDirectory } = validateEntryPath(entry.fileName)
            if (segments.length === 0) {
                continue
            }

            const destPath = path.resolve(realTargetDir, ...segments)
            if (!isInsideDir(realTargetDir, destPath)) {
                throw new Error(`ZIP entry escapes target directory: ${entry.fileName}`)
            }

            if (isDirectory || fileType === 0o040000) {
                fs.mkdirSync(destPath, { recursive: true })
                const realDir = fs.realpathSync(destPath)
                if (!isInsideDir(realTargetDir, realDir)) {
                    throw new Error(`ZIP directory resolves outside target directory: ${entry.fileName}`)
                }
                continue
            }

            filesExtracted++
            if (filesExtracted > maxFiles) {
                throw new Error(`ZIP archive exceeds maximum file count of ${maxFiles}`)
            }
            if (entry.uncompressedSize > maxSingleFileBytes) {
                throw new Error(`ZIP entry "${entry.fileName}" exceeds maximum single-file size (${maxSingleFileBytes} bytes)`)
            }
            if (entry.compressedSize > maxSingleFileBytes + 1024 * 1024) {
                throw new Error(`ZIP entry "${entry.fileName}" compressed size exceeds safety limit`)
            }
            if (totalBytes + entry.uncompressedSize > maxTotalBytes) {
                throw new Error(`ZIP archive exceeds maximum total extracted size (${maxTotalBytes} bytes)`)
            }

            // Read Local File Header to determine exact start of compressed payload.
            if (entry.localHeaderOffset < 0 || entry.localHeaderOffset + 30 > fileSize) {
                throw new Error(`Invalid local header offset for ZIP entry: ${entry.fileName}`)
            }
            const lfh = readExact(fd, 30, entry.localHeaderOffset)
            if (lfh.readUInt32LE(0) !== SIG_LOCAL_FILE_HEADER) {
                throw new Error(`Bad local file header signature for ZIP entry: ${entry.fileName}`)
            }
            const lfhNameLen = lfh.readUInt16LE(26)
            const lfhExtraLen = lfh.readUInt16LE(28)
            const dataOffset = entry.localHeaderOffset + 30 + lfhNameLen + lfhExtraLen
            if (dataOffset + entry.compressedSize > fileSize) {
                throw new Error(`ZIP entry payload exceeds archive bounds: ${entry.fileName}`)
            }

            const compressedData = entry.compressedSize > 0
                ? readExact(fd, entry.compressedSize, dataOffset)
                : Buffer.alloc(0)

            let fileContent: Buffer
            if (entry.compressionMethod === 0) {
                fileContent = compressedData
            } else if (entry.compressionMethod === 8) {
                const remainingBudget = Math.min(maxSingleFileBytes, maxTotalBytes - totalBytes)
                fileContent = zlib.inflateRawSync(compressedData, {
                    maxOutputLength: remainingBudget
                })
            } else {
                throw new Error(`Unsupported ZIP compression method (${entry.compressionMethod}) for: ${entry.fileName}`)
            }

            if (fileContent.length > maxSingleFileBytes) {
                throw new Error(`ZIP entry "${entry.fileName}" expanded beyond maximum single-file size`)
            }
            totalBytes += fileContent.length
            if (totalBytes > maxTotalBytes) {
                throw new Error(`ZIP archive expanded beyond maximum total extracted size (${maxTotalBytes} bytes)`)
            }
            if (fileContent.length !== entry.uncompressedSize) {
                throw new Error(`ZIP entry "${entry.fileName}" size mismatch (expected ${entry.uncompressedSize}, got ${fileContent.length})`)
            }
            if (crc32(fileContent) !== entry.expectedCrc32) {
                throw new Error(`ZIP entry "${entry.fileName}" failed CRC32 integrity check`)
            }

            const parentDir = path.dirname(destPath)
            fs.mkdirSync(parentDir, { recursive: true })
            const realParent = fs.realpathSync(parentDir)
            if (!isInsideDir(realTargetDir, realParent)) {
                throw new Error(`ZIP entry parent resolves outside target directory: ${entry.fileName}`)
            }

            // Refuse to overwrite through a pre-existing symlink.
            try {
                const existingStat = fs.lstatSync(destPath)
                if (existingStat.isSymbolicLink() || existingStat.isDirectory()) {
                    throw new Error(`Refusing to overwrite symlink or directory at: ${entry.fileName}`)
                }
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
            }

            const finalDest = path.join(realParent, path.basename(destPath))
            fs.writeFileSync(finalDest, fileContent)

            if (process.platform !== 'win32') {
                const isExecutable = (unixMode & 0o111) !== 0
                fs.chmodSync(finalDest, isExecutable ? 0o755 : 0o644)
            }
        }

        return { filesExtracted, totalBytes }
    } finally {
        fs.closeSync(fd)
    }
}
