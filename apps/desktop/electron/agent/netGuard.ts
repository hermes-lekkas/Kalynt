/*
 * SPDX-License-Identifier: AGPL-3.0-only
 *
 * Keeps agent web requests on the public internet unless the user approved
 * a local address. The renderer asks before fetching URLs that name this
 * machine or the local network; this catches the rest: public names that
 * resolve to private addresses, and redirects that lead there.
 */
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export class PrivateAddressError extends Error {
    constructor(readonly url: string) {
        super(`${url} is on this computer or the local network. Fetch that URL directly so the user can approve it.`)
    }
}

function privateV4Octets(a: number, b: number, c: number): boolean {
    return a === 0
        || a === 10
        || a === 127
        || (a === 100 && b >= 64 && b <= 127)
        || (a === 169 && b === 254)
        || (a === 172 && b >= 16 && b <= 31)
        || (a === 192 && b === 0 && c === 0)
        || (a === 192 && b === 168)
        || (a === 198 && (b === 18 || b === 19))
        || a >= 224
}

function privateV4(address: string): boolean {
    const [a, b, c] = address.split('.').map(Number)
    return privateV4Octets(a, b, c)
}

function expandIPv6(address: string): number[] | null {
    // Convert trailing dotted-quad IPv4 suffix (e.g. ::ffff:127.0.0.1) to two 16-bit groups.
    let work = address
    const lastColon = work.lastIndexOf(':')
    if (lastColon >= 0 && work.slice(lastColon + 1).includes('.')) {
        const v4 = work.slice(lastColon + 1)
        if (isIP(v4) !== 4) return null
        const [a, b, c, d] = v4.split('.').map(Number)
        work = `${work.slice(0, lastColon)}:${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
    }
    const halves = work.split('::')
    if (halves.length > 2) return null
    const left = halves[0] ? halves[0].split(':') : []
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
    const missing = 8 - left.length - right.length
    if (halves.length === 1 && missing !== 0) return null
    if (halves.length === 2 && missing < 0) return null
    const groups = [...left, ...new Array<string>(Math.max(0, missing)).fill('0'), ...right]
    if (groups.length !== 8) return null
    const out: number[] = []
    for (const g of groups) {
        const n = parseInt(g, 16)
        if (!Number.isFinite(n) || n < 0 || n > 0xffff) return null
        out.push(n)
    }
    return out
}

/** Loopback, private, link-local, carrier-grade NAT, special-purpose RFC 6890, multicast and unspecified addresses. */
export function isPrivateAddress(raw: string): boolean {
    const address = raw.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '')
    if (isIP(address) === 4) return privateV4(address)
    if (isIP(address) !== 6) return false
    const h = expandIPv6(address)
    if (!h) return true
    const [h0, h1, h2, h3, h4, h5, h6, h7] = h

    // ::/96 (unspecified ::, loopback ::1, and deprecated IPv4-compatible ::w.x.y.z / ::7f00:1)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true
    // IPv4-mapped ::ffff:0:0/96
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
        return privateV4Octets(h6 >> 8, h6 & 255, h7 >> 8)
    }
    // IPv4-translated ::ffff:0:0:0/96 (SIIT)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) {
        return privateV4Octets(h6 >> 8, h6 & 255, h7 >> 8)
    }
    // Discard prefix 100::/64
    if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true
    // 6to4 2002::/16
    if (h0 === 0x2002) return true
    // Teredo 2001:0000::/32
    if (h0 === 0x2001 && h1 === 0x0000) return true
    // NAT64 64:ff9b::/96 and 64:ff9b:1::/48
    if (h0 === 0x0064 && h1 === 0xff9b) return true
    // Unique local fc00::/7, link-local fe80::/10, multicast ff00::/8
    if ((h0 & 0xfe00) === 0xfc00 || (h0 & 0xffc0) === 0xfe80 || (h0 & 0xff00) === 0xff00) return true

    return false
}

export interface ResolvedRecord {
    address: string
    family: 4 | 6
}

export interface ResolvedPublicHost {
    address: string
    family: 4 | 6
    records: ResolvedRecord[]
}

/**
 * Validates that the URL's host is public and returns all validated pinned IP
 * records so the caller can connect with Happy Eyeballs without DNS-rebinding TOCTOU.
 */
export async function resolvePublicUrl(url: URL): Promise<ResolvedPublicHost> {
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
    if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
        throw new PrivateAddressError(url.href)
    }
    const ipVersion = isIP(host)
    if (ipVersion === 4 || ipVersion === 6) {
        if (isPrivateAddress(host)) throw new PrivateAddressError(url.href)
        return { address: host, family: ipVersion, records: [{ address: host, family: ipVersion }] }
    }
    const records = await lookup(host, { all: true, verbatim: true })
    if (!records.length || records.some(r => isPrivateAddress(r.address))) {
        throw new PrivateAddressError(url.href)
    }
    const mapped: ResolvedRecord[] = records.map(r => ({ address: r.address, family: r.family === 6 ? 6 : 4 }))
    return { address: mapped[0].address, family: mapped[0].family, records: mapped }
}

/**
 * Resolves a host that the user explicitly approved for a direct local/private
 * fetch, returning pinned records without rejecting private addresses.
 */
export async function resolveApprovedUrl(url: URL): Promise<ResolvedPublicHost> {
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
    if (!host) throw new Error('That is not a valid URL.')
    const ipVersion = isIP(host)
    if (ipVersion === 4 || ipVersion === 6) {
        return { address: host, family: ipVersion, records: [{ address: host, family: ipVersion }] }
    }
    const records = await lookup(host, { all: true, verbatim: true })
    if (!records.length) throw new Error(`Could not resolve ${host}.`)
    const mapped: ResolvedRecord[] = records.map(r => ({ address: r.address, family: r.family === 6 ? 6 : 4 }))
    return { address: mapped[0].address, family: mapped[0].family, records: mapped }
}

/** Throws PrivateAddressError when the URL's host is, or resolves to, a private address. */
export async function assertPublicUrl(url: URL): Promise<void> {
    await resolvePublicUrl(url)
}
