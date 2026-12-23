/**
 * Zero-dependency Brotli / Gzip production HTTP + WebSocket reverse-proxy server for Legato.
 *
 * - Serves `web/dist` with in-memory cached Brotli (`br`) & Gzip (`gzip`) for compressible assets.
 * - Direct local SSD zero-copy streaming for `/media/*` (covers, audio, soundfonts) with full
 *   HTTP 206 Partial Content Range, strong ETag / Last-Modified / 304, bounded LRU memory cache
 *   for small covers (<256 KB), and graceful fallback to FastAPI on cache miss.
 * - `Cache-Control: public, max-age=31536000, immutable` on `/assets/*`.
 * - `Cache-Control: public, max-age=86400` on `/audio/*`.
 * - `Cache-Control: no-cache` on `index.html` (SPA fallback for client routes).
 * - Streams `/api/*`, `/ws/*` (including full WebSocket `upgrade`), and `/media/*` cache misses
 *   directly to FastAPI (`API_TARGET`, default `http://127.0.0.1:8780`) with zero buffering.
 */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DIST_DIR = path.resolve(__dirname, 'dist')
const DATA_DIR = path.resolve(process.env.SCORE_LIB_DATA_DIR || path.resolve(__dirname, '../data'))
const SONGS_DIR = path.join(DATA_DIR, 'songs')
const SOUNDFONTS_DIR = path.join(DATA_DIR, 'soundfonts')
const PORT = Number(process.env.PORT || 5288)
const HOST = process.env.HOST || '0.0.0.0'
const API_TARGET = new URL(process.env.API_TARGET || 'http://127.0.0.1:8780')
const UPSTREAM_HOST = API_TARGET.hostname
const UPSTREAM_PORT = Number(API_TARGET.port || (API_TARGET.protocol === 'https:' ? 443 : 80))
const UPSTREAM_HOST_HEADER = API_TARGET.host

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.opus': 'audio/ogg; codecs=opus',
  '.sf2': 'application/octet-stream',
  '.sf3': 'application/octet-stream',
}

const COMPRESSIBLE_EXTS = new Set([
  '.js',
  '.mjs',
  '.css',
  '.html',
  '.svg',
  '.json',
  '.wasm',
  '.txt',
])

const STATIC_EXT_RE = /\.(?:js|mjs|css|map|wasm|woff2?|png|jpe?g|webp|svg|ico|json|mp3|sf2|sf3|txt)$/i
const MIN_COMPRESS_BYTES = 512

const SOUNDFONT_FILENAME_RE = /^[A-Za-z0-9._-]+\.(?:sf2|sf3)$/i
const SAFE_SONG_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const RANGE_RE = /^bytes=(\d*)-(\d*)$/i

// Bounded LRU memory cache for small cover thumbnails (<256 KB) to eliminate disk I/O while preventing OOM
const COVER_CACHE_MAX_FILE_BYTES = 256 * 1024
const COVER_CACHE_MAX_ENTRIES = 300
const COVER_CACHE_MAX_TOTAL_BYTES = 16 * 1024 * 1024

/** @type {Map<string, { mtimeMs: number, size: number, buf: Buffer }>} */
const coverCache = new Map()
let coverCacheTotalBytes = 0

function getCachedCover(filePath, size, mtimeMs) {
  const entry = coverCache.get(filePath)
  if (!entry) return null
  if (entry.size !== size || entry.mtimeMs !== mtimeMs) {
    coverCache.delete(filePath)
    coverCacheTotalBytes -= entry.buf.byteLength
    return null
  }
  // Refresh LRU recency
  coverCache.delete(filePath)
  coverCache.set(filePath, entry)
  return entry.buf
}

function setCachedCover(filePath, size, mtimeMs, buf) {
  if (buf.byteLength >= COVER_CACHE_MAX_FILE_BYTES || buf.byteLength > COVER_CACHE_MAX_TOTAL_BYTES) {
    return
  }
  const existing = coverCache.get(filePath)
  if (existing) {
    coverCache.delete(filePath)
    coverCacheTotalBytes -= existing.buf.byteLength
  }
  coverCache.set(filePath, { mtimeMs, size, buf })
  coverCacheTotalBytes += buf.byteLength
  while (coverCache.size > COVER_CACHE_MAX_ENTRIES || coverCacheTotalBytes > COVER_CACHE_MAX_TOTAL_BYTES) {
    const oldestKey = coverCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = coverCache.get(oldestKey)
    coverCache.delete(oldestKey)
    if (oldest) coverCacheTotalBytes -= oldest.buf.byteLength
  }
}

async function getOrLoadSmallCover(filePath, size, mtimeMs) {
  const hit = getCachedCover(filePath, size, mtimeMs)
  if (hit) return hit
  try {
    const buf = await fs.promises.readFile(filePath)
    if (buf.byteLength !== size) return null
    setCachedCover(filePath, size, mtimeMs, buf)
    return buf
  } catch {
    return null
  }
}

function matchesIfNoneMatch(headerVal, etag) {
  if (!headerVal) return false
  const raw = String(headerVal).trim()
  if (raw === '*') return true
  const normTarget = etag.replace(/^W\//, '')
  return raw.split(',').some((part) => part.trim().replace(/^W\//, '') === normTarget)
}

function parseByteRange(rangeHeader, fileSize) {
  if (fileSize <= 0) return null
  const m = RANGE_RE.exec(rangeHeader.trim())
  if (!m) return null
  const [, startStr, endStr] = m
  if (startStr === '' && endStr === '') return null

  let start
  let end
  if (startStr === '') {
    const suffix = Number.parseInt(endStr, 10)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null
    start = Math.max(0, fileSize - suffix)
    end = fileSize - 1
  } else {
    start = Number.parseInt(startStr, 10)
    if (!Number.isSafeInteger(start) || start < 0 || start >= fileSize) return null
    if (endStr === '') {
      end = fileSize - 1
    } else {
      end = Number.parseInt(endStr, 10)
      if (!Number.isSafeInteger(end) || end < start) return null
      end = Math.min(end, fileSize - 1)
    }
  }
  return { start, end }
}

async function statNonEmptyFile(filePath) {
  try {
    const st = await fs.promises.stat(filePath, { bigint: true })
    if (!st.isFile() || st.size <= 0n) return null
    return st
  } catch {
    return null
  }
}

function streamFileRange(req, res, filePath, statusCode, headers, start, end, onOpenErrorFallback) {
  const opts =
    statusCode === 206
      ? { start, end, highWaterMark: 256 * 1024 }
      : { highWaterMark: 256 * 1024 }
  const stream = fs.createReadStream(filePath, opts)
  let opened = false

  stream.on('open', () => {
    opened = true
    if (req.aborted || res.writableEnded || res.destroyed) {
      stream.destroy()
      return
    }
    res.writeHead(statusCode, headers)
    stream.pipe(res)
  })

  stream.on('error', () => {
    if (!opened && !res.headersSent && onOpenErrorFallback) {
      onOpenErrorFallback()
      return
    }
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Internal Server Error')
    } else if (!res.destroyed) {
      res.destroy()
    }
  })

  res.on('close', () => {
    if (!stream.destroyed) stream.destroy()
  })
}

/**
 * Attempt to serve `/media/*` directly from local SSD (`SCORE_LIB_DATA_DIR`).
 * Returns `true` if the response was handled (served, 304, 416, 400, or 403).
 * Returns `false` on cache miss so the caller can gracefully fall back to FastAPI.
 */
async function tryServeDirectMedia(req, res, rawPath, rawQuery) {
  if (rawPath === '/media' || rawPath === '/media/') {
    return false
  }
  if (rawPath.includes('\0') || rawPath.includes('\\')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Forbidden')
    return true
  }

  const rawSegments = rawPath.slice('/media/'.length).split('/')
  const segments = []
  for (const rawSeg of rawSegments) {
    let decoded
    try {
      decoded = decodeURIComponent(rawSeg)
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Bad Request')
      return true
    }
    if (
      decoded === '' ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('..') ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0')
    ) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden')
      return true
    }
    segments.push(decoded)
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return false
  }

  const searchParams = new URLSearchParams(rawQuery)
  const hasVersion = Boolean(searchParams.get('v'))

  let candidates = []
  let allowedRoot = null
  let cacheControl = 'public, max-age=86400'
  let forcedMime = null
  let useCoverCache = false

  if (segments.length === 2 && segments[0] === 'soundfonts') {
    const filename = segments[1]
    if (!SOUNDFONT_FILENAME_RE.test(filename)) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Invalid soundfont filename')
      return true
    }
    allowedRoot = SOUNDFONTS_DIR
    candidates = [path.resolve(SOUNDFONTS_DIR, filename)]
    cacheControl = 'public, max-age=31536000, immutable'
    forcedMime = 'application/octet-stream'
  } else if (segments.length === 2) {
    const [songId, fileKey] = segments
    if (!SAFE_SONG_ID_RE.test(songId)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden')
      return true
    }
    const songDir = path.resolve(SONGS_DIR, songId)
    if (!songDir.startsWith(SONGS_DIR + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden')
      return true
    }
    allowedRoot = songDir

    if (fileKey === 'cover') {
      const sizeParam = (searchParams.get('size') || 'sm').trim().toLowerCase()
      if (sizeParam === 'sm') {
        candidates = [path.join(songDir, 'cover_sm.webp')]
      } else if (sizeParam === 'md') {
        candidates = [path.join(songDir, 'cover_md.webp')]
      } else if (sizeParam === 'orig' || sizeParam === 'original' || sizeParam === 'full') {
        candidates = [
          path.join(songDir, 'cover.jpg'),
          path.join(songDir, 'cover.png'),
          path.join(songDir, 'cover.webp'),
          path.join(songDir, 'cover_md.webp'),
          path.join(songDir, 'cover_sm.webp'),
        ]
      } else {
        return false
      }
      cacheControl = hasVersion
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=604800'
      useCoverCache = true
    } else if (fileKey === 'cover.jpg' || fileKey === 'cover.png' || fileKey === 'cover.webp') {
      candidates = [path.join(songDir, fileKey)]
      cacheControl = hasVersion
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=604800'
      useCoverCache = true
    } else if (fileKey === 'original') {
      candidates = [
        path.join(songDir, 'audio', 'original.mp3'),
        path.join(songDir, 'audio', 'original.opus'),
      ]
      cacheControl = hasVersion
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=86400'
    } else if (fileKey === 'original.mp3' || fileKey === 'original.opus') {
      candidates = [path.join(songDir, 'audio', fileKey)]
      cacheControl = hasVersion
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=86400'
    } else if (fileKey === 'backing') {
      candidates = [
        path.join(songDir, 'mix', 'backing.mp3'),
        path.join(songDir, 'mix', 'backing.opus'),
      ]
      cacheControl = hasVersion
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=86400'
    } else if (fileKey === 'backing.mp3' || fileKey === 'backing.opus') {
      candidates = [path.join(songDir, 'mix', fileKey)]
      cacheControl = hasVersion
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=86400'
    } else if (fileKey === 'lead') {
      candidates = [
        path.join(songDir, 'mix', 'lead.mp3'),
        path.join(songDir, 'mix', 'lead.opus'),
      ]
      cacheControl = hasVersion
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=86400'
    } else if (fileKey === 'lead.mp3' || fileKey === 'lead.opus') {
      candidates = [path.join(songDir, 'mix', fileKey)]
      cacheControl = hasVersion
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=86400'
    } else {
      return false
    }
  } else {
    // Other /media/* routes (e.g. /media/:songId/stems/:name) fall back to FastAPI
    return false
  }

  let matchedPath = null
  let matchedStat = null
  for (const cand of candidates) {
    const resolved = path.resolve(cand)
    if (!allowedRoot || !resolved.startsWith(allowedRoot + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden')
      return true
    }
    const st = await statNonEmptyFile(resolved)
    if (st) {
      matchedPath = resolved
      matchedStat = st
      break
    }
  }

  if (req.aborted || res.writableEnded || res.destroyed) return true
  if (!matchedPath || !matchedStat) {
    // Cache miss on local SSD -> fall back to FastAPI for on-demand generation/transcoding
    return false
  }

  const fileSize = Number(matchedStat.size)
  const mtimeMsBig = matchedStat.mtimeNs / 1_000_000n
  const mtimeMs = Number(mtimeMsBig)
  const etag = `"${matchedStat.size.toString(16)}-${mtimeMsBig.toString(16)}"`
  const lastModified = new Date(mtimeMs).toUTCString()
  const ext = path.extname(matchedPath).toLowerCase()
  const mime = forcedMime || MIME_TYPES[ext] || 'application/octet-stream'

  if (req.privateMedia) cacheControl = 'private, no-store'
  const conditionalHeaders = {
    'Cache-Control': cacheControl,
    ETag: etag,
    'Last-Modified': lastModified,
    'Accept-Ranges': 'bytes',
    'X-Served-By': 'legato-ssd',
  }

  const inm = req.headers['if-none-match']
  if (inm) {
    if (matchesIfNoneMatch(inm, etag)) {
      res.writeHead(304, conditionalHeaders)
      res.end()
      return true
    }
  } else if (req.headers['if-modified-since']) {
    const ims = Date.parse(String(req.headers['if-modified-since']))
    if (Number.isFinite(ims) && Math.floor(mtimeMs / 1000) * 1000 <= ims) {
      res.writeHead(304, conditionalHeaders)
      res.end()
      return true
    }
  }

  const baseHeaders = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheControl,
    ETag: etag,
    'Last-Modified': lastModified,
    'X-Served-By': 'legato-ssd',
  }

  let rangeHeader = req.headers.range
  if (rangeHeader && req.headers['if-range']) {
    const ifRange = String(req.headers['if-range']).trim()
    if (ifRange !== etag && ifRange !== lastModified) {
      rangeHeader = undefined
    }
  }

  if (rangeHeader) {
    const parsed = parseByteRange(String(rangeHeader), fileSize)
    if (!parsed) {
      res.writeHead(416, {
        'Content-Range': `bytes */${fileSize}`,
        ...conditionalHeaders,
      })
      res.end()
      return true
    }
    const { start, end } = parsed
    const chunkLength = end - start + 1
    const headers = {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Content-Length': String(chunkLength),
    }
    if (req.method === 'HEAD') {
      res.writeHead(206, headers)
      res.end()
      return true
    }
    if (useCoverCache && fileSize < COVER_CACHE_MAX_FILE_BYTES) {
      const buf = await getOrLoadSmallCover(matchedPath, fileSize, mtimeMs)
      if (req.aborted || res.writableEnded || res.destroyed) return true
      if (buf) {
        res.writeHead(206, headers)
        res.end(buf.subarray(start, end + 1))
        return true
      }
    }
    streamFileRange(req, res, matchedPath, 206, headers, start, end, () => {
      proxyHttpRequest(req, res)
    })
    return true
  }

  const headers = {
    ...baseHeaders,
    'Content-Length': String(fileSize),
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, headers)
    res.end()
    return true
  }
  if (useCoverCache && fileSize < COVER_CACHE_MAX_FILE_BYTES) {
    const buf = await getOrLoadSmallCover(matchedPath, fileSize, mtimeMs)
    if (req.aborted || res.writableEnded || res.destroyed) return true
    if (buf) {
      res.writeHead(200, headers)
      res.end(buf)
      return true
    }
  }
  streamFileRange(req, res, matchedPath, 200, headers, 0, fileSize - 1, () => {
    proxyHttpRequest(req, res)
  })
  return true
}

/**
 * In-memory compressed asset cache keyed by absolute file path.
 * Entry automatically invalidates if mtimeMs or size changes on disk.
 * @type {Map<string, { mtimeMs: number, size: number, etag: string, raw: Buffer, br: Buffer | null, gzip: Buffer | null }>}
 */
const assetCache = new Map()

function isProxyPath(urlPath) {
  return (
    urlPath === '/api' ||
    urlPath.startsWith('/api/') ||
    urlPath === '/media' ||
    urlPath.startsWith('/media/') ||
    urlPath === '/ws' ||
    urlPath.startsWith('/ws/')
  )
}

function getCacheControl(relUrlPath) {
  if (relUrlPath.startsWith('/assets/')) {
    return 'public, max-age=31536000, immutable'
  }
  if (relUrlPath.startsWith('/audio/')) {
    return 'public, max-age=86400'
  }
  if (relUrlPath === '/' || relUrlPath === '/index.html') {
    return 'no-cache'
  }
  return 'public, max-age=3600'
}

function getOrLoadAsset(filePath, stat) {
  const cached = assetCache.get(filePath)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached
  }
  const raw = fs.readFileSync(filePath)
  const ext = path.extname(filePath).toLowerCase()
  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`
  let br = null
  let gzip = null
  if (COMPRESSIBLE_EXTS.has(ext) && raw.byteLength >= MIN_COMPRESS_BYTES) {
    br = zlib.brotliCompressSync(raw, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
      },
    })
    gzip = zlib.gzipSync(raw, { level: 6 })
  }
  const entry = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    etag,
    raw,
    br,
    gzip,
  }
  assetCache.set(filePath, entry)
  return entry
}

function pickEncoding(req, entry) {
  if (!entry.br && !entry.gzip) return null
  const accept = String(req.headers['accept-encoding'] || '').toLowerCase()
  if (entry.br && /\bbr\b/.test(accept)) return 'br'
  if (entry.gzip && /\bgzip\b/.test(accept)) return 'gzip'
  return null
}

function proxyHttpRequest(req, res) {
  const headers = { ...req.headers, host: req.headers.host || UPSTREAM_HOST_HEADER }
  const clientIp = req.socket?.remoteAddress || ''
  if (clientIp) {
    headers['x-forwarded-for'] = headers['x-forwarded-for']
      ? `${headers['x-forwarded-for']}, ${clientIp}`
      : clientIp
  }
  if (req.headers.host) {
    headers['x-forwarded-host'] = req.headers.host
  }

  const upstreamReq = http.request(
    {
      hostname: UPSTREAM_HOST,
      port: UPSTREAM_PORT,
      path: req.url || '/',
      method: req.method,
      headers,
    },
    (upstreamRes) => {
      if (!res.headersSent) {
        res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers)
      }
      upstreamRes.pipe(res)
    },
  )

  upstreamReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ detail: `Upstream proxy error: ${err.message}` }))
    } else if (!res.destroyed) {
      res.destroy()
    }
  })

  req.on('aborted', () => {
    upstreamReq.destroy()
  })

  req.pipe(upstreamReq)
}

function serveStaticFile(req, res, filePath, relUrlPath) {
  let stat
  try {
    stat = fs.statSync(filePath)
    if (!stat.isFile()) return false
  } catch {
    return false
  }

  const ext = path.extname(filePath).toLowerCase()
  const mime = MIME_TYPES[ext] || 'application/octet-stream'
  const cacheControl = res.getHeader('Cache-Control') || getCacheControl(relUrlPath)
  const entry = getOrLoadAsset(filePath, stat)

  const headers = {
    'Content-Type': mime,
    'Cache-Control': cacheControl,
    ETag: entry.etag,
  }
  if (COMPRESSIBLE_EXTS.has(ext)) {
    headers.Vary = 'Accept-Encoding'
  }

  if (req.headers['if-none-match'] === entry.etag) {
    res.writeHead(304, headers)
    res.end()
    return true
  }

  const enc = pickEncoding(req, entry)
  const body = enc === 'br' ? entry.br : enc === 'gzip' ? entry.gzip : entry.raw
  if (enc) {
    headers['Content-Encoding'] = enc
  }
  headers['Content-Length'] = String(body.byteLength)

  res.writeHead(200, headers)
  if (req.method === 'HEAD') {
    res.end()
  } else {
    res.end(body)
  }
  return true
}

// FastAPI owns the sessions, even when the two processes have different environments.
// Check before opening files, including Range / conditional requests and deep links.
async function allowLocalFile(req, res, media) {
  const reply = await fetch(new URL('/api/auth/session', API_TARGET), {
    headers: { cookie: req.headers.cookie || '' },
    redirect: 'error',
    signal: AbortSignal.timeout(6000),
  })
  if (!reply.ok) throw new Error('Access check unavailable')
  const session = await reply.json()
  if (session.enabled === false) return true
  if (session.enabled !== true) throw new Error('Invalid access check')
  res.setHeader('Cache-Control', 'private, no-store')
  if (!session.authenticated) {
    if (media) {
      res.writeHead(401, { 'X-Legato-Auth': 'required' })
    } else {
      res.writeHead(303, { Location: session.origin + '/api/auth/login?next=' + encodeURIComponent(req.url || '/') })
    }
    res.end()
    return false
  }
  if (media) {
    req.privateMedia = true
  } else {
    const cookie = reply.headers.get('set-cookie')
    if (cookie) res.setHeader('Set-Cookie', cookie)
  }
  return true
}

const server = http.createServer(async (req, res) => {
  const rawUrl = req.url || '/'
  const qIdx = rawUrl.indexOf('?')
  const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl
  const rawQuery = qIdx >= 0 ? rawUrl.slice(qIdx + 1) : ''

  const media = rawPath === '/media' || rawPath.startsWith('/media/')
  const publicAsset = /^\/(assets|audio)\/[\w.-]+$/.test(rawPath) && STATIC_EXT_RE.test(rawPath)
  if (media || (!isProxyPath(rawPath) && !publicAsset)) {
    try {
      if (!(await allowLocalFile(req, res, media)) || res.destroyed) return
    } catch {
      res.writeHead(503, { 'Cache-Control': 'no-store' })
      res.end('Access check unavailable')
      return
    }
  }

  if (media) {
    tryServeDirectMedia(req, res, rawPath, rawQuery)
      .then((handled) => {
        if (!handled && !req.aborted && !res.writableEnded && !res.destroyed) {
          proxyHttpRequest(req, res)
        }
      })
      .catch(() => {
        if (!req.aborted && !res.headersSent && !res.destroyed) {
          proxyHttpRequest(req, res)
        }
      })
    return
  }

  if (isProxyPath(rawPath)) {
    proxyHttpRequest(req, res)
    return
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Method Not Allowed')
    return
  }

  let decodedPath
  try {
    decodedPath = decodeURIComponent(rawPath)
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Bad Request')
    return
  }

  if (decodedPath.includes('\0')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Forbidden')
    return
  }

  const normalizedRel = decodedPath === '/' ? '/index.html' : decodedPath
  const resolvedPath = path.resolve(DIST_DIR, '.' + normalizedRel)
  if (resolvedPath !== DIST_DIR && !resolvedPath.startsWith(DIST_DIR + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Forbidden')
    return
  }

  if (serveStaticFile(req, res, resolvedPath, normalizedRel)) {
    return
  }

  // Never serve index.html for missing static assets (/assets/*, /audio/*, or file extensions)
  if (
    normalizedRel.startsWith('/assets/') ||
    normalizedRel.startsWith('/audio/') ||
    STATIC_EXT_RE.test(normalizedRel)
  ) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Not Found')
    return
  }

  // SPA client-side route fallback -> dist/index.html
  const indexPath = path.join(DIST_DIR, 'index.html')
  if (!serveStaticFile(req, res, indexPath, '/index.html')) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('dist/index.html not found — run `npm run build` first.')
  }
})

// Transparent WebSocket upgrade proxy for /ws/*
server.on('upgrade', (req, socket, head) => {
  const rawUrl = req.url || '/'
  const qIdx = rawUrl.indexOf('?')
  const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl

  if (!rawPath.startsWith('/ws')) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
    socket.destroy()
    return
  }

  const upstream = net.connect(UPSTREAM_PORT, UPSTREAM_HOST, () => {
    const lines = [`${req.method || 'GET'} ${rawUrl} HTTP/1.1`]
    const rawHeaders = req.rawHeaders || []
    let hasHost = false
    for (let i = 0; i < rawHeaders.length; i += 2) {
      const k = rawHeaders[i]
      const v = rawHeaders[i + 1]
      if (k.toLowerCase() === 'host') {
        lines.push(`Host: ${v}`)
        hasHost = true
      } else {
        lines.push(`${k}: ${v}`)
      }
    }
    if (!hasHost) lines.push(`Host: ${UPSTREAM_HOST_HEADER}`)
    lines.push('', '')
    upstream.write(lines.join('\r\n'))
    if (head && head.length > 0) {
      upstream.write(head)
    }
    upstream.pipe(socket)
    socket.pipe(upstream)
  })

  upstream.on('error', () => {
    if (!socket.destroyed) {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      socket.destroy()
    }
  })

  socket.on('error', () => {
    upstream.destroy()
  })

  socket.on('close', () => {
    upstream.destroy()
  })
})

function prewarmDistCache() {
  const walk = (dir) => {
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        walk(full)
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase()
        if (COMPRESSIBLE_EXTS.has(ext)) {
          try {
            const st = fs.statSync(full)
            getOrLoadAsset(full, st)
          } catch {
            // ignore
          }
        }
      }
    }
  }
  const t0 = Date.now()
  walk(DIST_DIR)
  console.log(`[legato-prod] pre-warmed ${assetCache.size} compressed assets in ${Date.now() - t0}ms`)
}

server.listen(PORT, HOST, () => {
  console.log(
    `[legato-prod] listening on http://${HOST}:${PORT} -> upstream ${API_TARGET.origin} (ssd media: ${DATA_DIR})`,
  )
  setImmediate(prewarmDistCache)
})
