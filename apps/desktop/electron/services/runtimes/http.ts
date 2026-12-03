/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Small HTTPS helpers that follow redirects (GitHub and most download sites redirect).
 */
import fs from 'fs'
import crypto from 'crypto'
import https from 'https'
import type { IncomingMessage } from 'http'

const HEADERS = { 'User-Agent': 'Kalynt', Accept: '*/*' }
const MAX_REDIRECTS = 8
const IDLE_TIMEOUT_MS = 60_000
const MAX_JSON_BYTES = 5 * 1024 * 1024 // 5 MB

function assertHttpsUrl(rawUrl: string): URL {
    let parsed: URL
    try {
        parsed = new URL(rawUrl)
    } catch {
        throw new Error(`Invalid download URL: ${rawUrl}`)
    }
    if (parsed.protocol !== 'https:') {
        throw new Error(`Refusing insecure non-HTTPS URL: ${parsed.protocol}//${parsed.host}`)
    }
    return parsed
}

function open(url: string, redirects = 0): Promise<{ response: IncomingMessage; finalUrl: string }> {
    return new Promise((resolve, reject) => {
        let parsed: URL
        try {
            parsed = assertHttpsUrl(url)
        } catch (err) {
            reject(err)
            return
        }
        const request = https.get(parsed, { headers: HEADERS }, response => {
            const status = response.statusCode ?? 0
            if (status >= 300 && status < 400 && response.headers.location) {
                response.resume()
                if (redirects >= MAX_REDIRECTS) return reject(new Error('Too many redirects'))
                let nextUrl: URL
                try {
                    nextUrl = assertHttpsUrl(new URL(response.headers.location, parsed).toString())
                } catch (err) {
                    reject(err)
                    return
                }
                resolve(open(nextUrl.toString(), redirects + 1))
                return
            }
            if (status !== 200) {
                response.resume()
                reject(new Error(`${parsed.host} answered HTTP ${status}`))
                return
            }
            resolve({ response, finalUrl: parsed.toString() })
        })
        request.setTimeout(IDLE_TIMEOUT_MS, () => request.destroy(new Error('The download stalled')))
        request.on('error', reject)
    })
}

export async function getJson<T>(url: string): Promise<T> {
    const { response } = await open(url)
    const chunks: Buffer[] = []
    let totalBytes = 0
    for await (const chunk of response) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        totalBytes += buf.length
        if (totalBytes > MAX_JSON_BYTES) {
            response.destroy()
            throw new Error(`JSON response exceeded maximum size of ${MAX_JSON_BYTES} bytes`)
        }
        chunks.push(buf)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T
}

export interface DownloadProgress {
    bytesDownloaded: number
    totalBytes: number
    speed: number
}

/** Downloads to `dest`; resolves with the URL it finally came from (after redirects). */
export async function downloadFile(
    url: string,
    dest: string,
    onProgress: (p: DownloadProgress) => void,
    signal?: AbortSignal,
    expectedSha256?: string
): Promise<string> {
    const { response, finalUrl } = await open(url)
    const total = Number(response.headers['content-length'] || 0)
    let received = 0
    let lastTick = Date.now()
    let lastBytes = 0
    const hash = expectedSha256 ? crypto.createHash('sha256') : null
    const file = fs.createWriteStream(dest)
    const abort = () => response.destroy(new Error('Cancelled'))
    signal?.addEventListener('abort', abort)
    try {
        await new Promise<void>((resolve, reject) => {
            response.on('data', (chunk: Buffer) => {
                received += chunk.length
                hash?.update(chunk)
                const now = Date.now()
                if (now - lastTick >= 500) {
                    onProgress({ bytesDownloaded: received, totalBytes: total, speed: Math.round((received - lastBytes) / ((now - lastTick) / 1000)) })
                    lastTick = now
                    lastBytes = received
                }
            })
            response.on('error', reject)
            response.on('aborted', () => reject(new Error('The connection dropped')))
            file.on('error', reject)
            file.on('finish', resolve)
            response.pipe(file)
        })
        if (total > 0 && received < total) {
            throw new Error('The download was incomplete')
        }
        if (expectedSha256 && hash) {
            const actual = hash.digest('hex').toLowerCase()
            const expected = expectedSha256.trim().toLowerCase()
            if (actual !== expected) {
                throw new Error(`Checksum mismatch: expected ${expected}, got ${actual}`)
            }
        }
    } catch (error) {
        file.destroy()
        try { fs.unlinkSync(dest) } catch { /* already gone or never created */ }
        throw error
    } finally {
        signal?.removeEventListener('abort', abort)
        file.close()
    }
    onProgress({ bytesDownloaded: received, totalBytes: total || received, speed: 0 })
    return finalUrl
}
