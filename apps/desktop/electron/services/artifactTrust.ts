/* SPDX-License-Identifier: AGPL-3.0-only */
import { app } from 'electron'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { withVault } from '../handlers/safeStorage'
import { rustCoreService as core } from './rustCoreService'

export interface TrustProof { manifest: string; signature: string }

export async function verifyArtifact(proof: TrustProof, kind: 'plugin' | 'release', id: string, version: string,
    file: string, filename: string, directory = false): Promise<void> {
    const params = { ...proof, kind, id, version, path: file }
    await withVault(app.getPath('userData'), () => directory
        ? core.cryptoCall('trust_verify_directory', params)
        : core.cryptoCall('trust_verify_file', { ...params, filename }))
}

async function optionalText(file: string): Promise<string | null> {
    try {
        const stat = await fs.lstat(file)
        if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error('Invalid trust companion')
        return await fs.readFile(file, 'utf8')
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw e
    }
}

export async function readProof(manifestPath: string, signaturePath: string): Promise<TrustProof | null> {
    const [manifest, signature] = await Promise.all([optionalText(manifestPath), optionalText(signaturePath)])
    if (manifest === null && signature === null) return null
    if (!manifest || !signature) throw new Error('Incomplete trust signature')
    return { manifest, signature }
}

async function fetchBounded(url: string, token?: string, accept = 'application/octet-stream') {
    const headers: Record<string, string> = { Accept: accept }
    if (token) headers.Authorization = `Bearer ${token}`
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(20000) })
    if (!response.ok || !response.body) throw new Error('Required signed release metadata is unavailable')
    const reader = response.body.getReader()
    const chunks: Buffer[] = []
    let size = 0
    try {
        for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            size += value.byteLength
            if (size > 2 * 1024 * 1024) throw new Error('Oversized release metadata')
            chunks.push(Buffer.from(value))
        }
    } finally { await reader.cancel() }
    return Buffer.concat(chunks).toString('utf8')
}

export async function releaseProof(file: string, version: string, token?: string): Promise<TrustProof> {
    const filename = path.basename(file)
    const repository = 'https://api.github.com/repos/Hermes-Lekkas/Kalynt/releases'
    const raw = await fetchBounded(`${repository}/tags/v${encodeURIComponent(version)}`, token, 'application/vnd.github+json')
    const release = JSON.parse(raw) as { assets: { id: number; name: string }[] }
    const asset = async (suffix: string) => {
        const entry = release.assets.find(a => a.name === filename + suffix)
        if (!entry || !Number.isSafeInteger(entry.id) || entry.id <= 0) throw new Error('Release is missing a signed companion')
        return fetchBounded(`${repository}/assets/${entry.id}`, token)
    }
    const [manifest, signature] = await Promise.all([asset('.trust.json'), asset('.slh-dsa.sig')])
    return { manifest, signature }
}
