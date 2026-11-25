/**
 * SSRF-safe image download.
 *  - https only, default port only, no credentials in the URL
 *  - every resolved IP is checked (private, loopback, link-local, metadata…)
 *    inside the socket's DNS lookup, so DNS rebinding cannot slip through
 *  - redirects are followed manually (max 3) and re-validated
 *  - size cap enforced on Content-Length and while streaming; timeout
 *  - type decided from the file's magic bytes (JPEG/PNG/GIF/WebP/AVIF only; SVG refused)
 */
import https from 'node:https'
import dns from 'node:dns'
import net from 'node:net'
import { PublisherError } from '../util/misc.mjs'

const blocked = new net.BlockList()
for (const [addr, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(addr, prefix, 'ipv4')
for (const [addr, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32], ['64:ff9b::', 96], ['100::', 64],
]) blocked.addSubnet(addr, prefix, 'ipv6')

export function isBlockedAddress(address) {
  const family = net.isIP(address)
  if (!family) return true
  if (family === 6) {
    const mapped = address.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped) return blocked.check(mapped[1], 'ipv4')
    return blocked.check(address, 'ipv6')
  }
  return blocked.check(address, 'ipv4')
}

/** Validates the URL shape before any network access. Throws PublisherError. */
export function assertSafeUrl(raw) {
  let url
  try {
    url = new URL(String(raw))
  } catch {
    throw new PublisherError(`"${String(raw).slice(0, 80)}" is not a valid image URL.`, { code: 'IMAGE_URL_INVALID' })
  }
  if (url.protocol !== 'https:') throw new PublisherError(`Image URL must use https: ${url.href.slice(0, 80)}`, { code: 'IMAGE_URL_INVALID' })
  if (url.username || url.password) throw new PublisherError('Image URLs must not contain a username or password.', { code: 'IMAGE_URL_INVALID' })
  if (url.port && url.port !== '443') throw new PublisherError(`Image URL uses a non-standard port: ${url.host}`, { code: 'IMAGE_URL_INVALID' })
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new PublisherError(`Image host is not allowed: ${host}`, { code: 'IMAGE_URL_BLOCKED' })
  }
  if (net.isIP(host) && isBlockedAddress(host)) throw new PublisherError(`Image host is not allowed: ${host}`, { code: 'IMAGE_URL_BLOCKED' })
  return url
}

function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err)
    const bad = addresses.find((a) => isBlockedAddress(a.address))
    if (bad || !addresses.length) {
      const e = new Error(`Blocked address for ${hostname}`)
      e.code = 'EBLOCKED'
      return callback(e)
    }
    if (options && options.all) return callback(null, addresses)
    return callback(null, addresses[0].address, addresses[0].family)
  })
}

// ── Type + size detection from bytes ────────────────────────────────────────

export function sniffImage(buf) {
  if (buf.length < 12) return null
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' }
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' }
  if (buf.subarray(0, 4).toString('ascii') === 'GIF8') return { mime: 'image/gif', ext: 'gif' }
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return { mime: 'image/webp', ext: 'webp' }
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp' && /^avi[fs]$/.test(buf.subarray(8, 12).toString('ascii'))) return { mime: 'image/avif', ext: 'avif' }
  return null
}

export function imageDimensions(buf, mime) {
  try {
    if (mime === 'image/png') return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    if (mime === 'image/gif') return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) }
    if (mime === 'image/webp') {
      const chunk = buf.subarray(12, 16).toString('ascii')
      if (chunk === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) }
      if (chunk === 'VP8L') {
        const b = buf.readUInt32LE(21)
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 }
      }
      if (chunk === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff }
    }
    if (mime === 'image/jpeg') {
      let i = 2
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i++; continue }
        const marker = buf[i + 1]
        if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
          return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) }
        }
        i += 2 + buf.readUInt16BE(i + 2)
      }
    }
  } catch {
    // fall through
  }
  return { width: undefined, height: undefined }
}

// ── Download ────────────────────────────────────────────────────────────────

function requestOnce(url, { maxBytes, timeoutMs, headers }) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      { method: 'GET', lookup: safeLookup, headers: { 'user-agent': 'rytsense-blog-publisher/1.0', accept: 'image/*', ...headers }, timeout: timeoutMs },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume()
          return resolve({ redirect: new URL(res.headers.location, url).href })
        }
        if (res.statusCode !== 200) {
          res.resume()
          return reject(new PublisherError(`Image download failed (HTTP ${res.statusCode}): ${url.href.slice(0, 100)}`, { code: 'IMAGE_HTTP', recoverable: res.statusCode >= 500 }))
        }
        const declared = Number(res.headers['content-length'] || 0)
        if (declared > maxBytes) {
          res.destroy()
          return reject(new PublisherError(`Image is larger than ${Math.round(maxBytes / 1048576)} MB: ${url.href.slice(0, 100)}`, { code: 'IMAGE_TOO_LARGE' }))
        }
        const chunks = []
        let size = 0
        res.on('data', (c) => {
          size += c.length
          if (size > maxBytes) {
            res.destroy()
            reject(new PublisherError(`Image is larger than ${Math.round(maxBytes / 1048576)} MB: ${url.href.slice(0, 100)}`, { code: 'IMAGE_TOO_LARGE' }))
          } else chunks.push(c)
        })
        res.on('end', () => resolve({ buffer: Buffer.concat(chunks), headerType: res.headers['content-type'] || '' }))
        res.on('error', reject)
      },
    )
    req.on('timeout', () => req.destroy(new PublisherError(`Image download timed out: ${url.href.slice(0, 100)}`, { code: 'IMAGE_TIMEOUT', recoverable: true })))
    req.on('error', (err) => {
      if (err instanceof PublisherError) return reject(err)
      if (err.code === 'EBLOCKED') return reject(new PublisherError(`Image host resolves to a private or internal address and is not allowed: ${url.hostname}`, { code: 'IMAGE_URL_BLOCKED' }))
      reject(new PublisherError(`Could not reach image host ${url.hostname} (${err.code || 'network error'}).`, { code: 'IMAGE_NETWORK', recoverable: true }))
    })
    req.end()
  })
}

export async function safeFetchImage(rawUrl, { maxBytes = 10 * 1024 * 1024, timeoutMs = 20000, maxRedirects = 3, headers = {} } = {}) {
  let url = assertSafeUrl(rawUrl)
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const result = await requestOnce(url, { maxBytes, timeoutMs, headers })
    if (result.redirect) {
      url = assertSafeUrl(result.redirect)
      continue
    }
    const type = sniffImage(result.buffer)
    if (!type) {
      const hint = /svg/i.test(result.headerType) ? ' SVG files are not accepted; use PNG, JPEG or WebP.' : ''
      throw new PublisherError(`The file at ${url.href.slice(0, 100)} is not a supported image (JPEG, PNG, GIF, WebP, AVIF).${hint}`, { code: 'IMAGE_TYPE' })
    }
    return { buffer: result.buffer, ...type, ...imageDimensions(result.buffer, type.mime), finalUrl: url.href, bytes: result.buffer.length }
  }
  throw new PublisherError(`Too many redirects for image ${String(rawUrl).slice(0, 100)}`, { code: 'IMAGE_REDIRECTS' })
}
