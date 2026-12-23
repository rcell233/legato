import { useEffect, useRef, useState } from 'react'
import type { MelodySource } from '../api/types'
import { hash } from '../lib/util'

function resolveCoverUrl(coverUrl: string, size: number | string): string {
  const hashIdx = coverUrl.indexOf('#')
  const baseAndQuery = hashIdx >= 0 ? coverUrl.slice(0, hashIdx) : coverUrl
  const hashPart = hashIdx >= 0 ? coverUrl.slice(hashIdx) : ''
  const qIdx = baseAndQuery.indexOf('?')
  const pathname = qIdx >= 0 ? baseAndQuery.slice(0, qIdx) : baseAndQuery
  const query = qIdx >= 0 ? baseAndQuery.slice(qIdx + 1) : ''

  if (!/^\/media\/[^/]+\/cover$/i.test(pathname)) {
    return coverUrl
  }

  const params = new URLSearchParams(query)
  if (!params.has('size')) {
    const variant = typeof size === 'number' && size <= 120 ? 'sm' : 'md'
    params.set('size', variant)
  }
  const qs = params.toString()
  return `${pathname}${qs ? `?${qs}` : ''}${hashPart}`
}

// Native lazy loading can request dozens of covers on every filter change.
// Leave connections available for the next library query on slower links.
const waitingCovers = new Map<HTMLImageElement, string>()
const loadingCovers = new Set<HTMLImageElement>()

function loadVisibleCovers() {
  for (const [image, url] of waitingCovers) {
    if (loadingCovers.size >= 3) break
    waitingCovers.delete(image)
    if (!image.isConnected) continue
    loadingCovers.add(image)
    image.src = url
  }
}

function releaseCover(image: HTMLImageElement) {
  waitingCovers.delete(image)
  if (loadingCovers.delete(image)) loadVisibleCovers()
}

function observeCover(image: HTMLImageElement, url: string) {
  const observer = new IntersectionObserver(([entry]) => {
    if (!image.isConnected || image.hasAttribute('src')) return
    if (!entry.isIntersecting) {
      waitingCovers.delete(image)
      return
    }
    waitingCovers.set(image, url)
    loadVisibleCovers()
  }, { rootMargin: '120px' })
  observer.observe(image)
  return () => {
    observer.disconnect()
    releaseCover(image)
    image.removeAttribute('src')
  }
}

export function Cover({ seed, hue, size = 56, title, radius = 12, coverUrl, queued = false }: { seed: string; hue: number; size?: number | string; title?: string; radius?: number; coverUrl?: string | null; queued?: boolean }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null)
  const ref = useRef<HTMLImageElement>(null)
  const resolvedUrl = coverUrl ? resolveCoverUrl(coverUrl, size) : null
  const deferred = queued && typeof IntersectionObserver !== 'undefined'
  useEffect(() => {
    if (deferred && ref.current && resolvedUrl && failedSrc !== resolvedUrl) {
      return observeCover(ref.current, resolvedUrl)
    }
  }, [deferred, resolvedUrl, failedSrc])
  if (resolvedUrl && failedSrc !== resolvedUrl) {
    return (
      <img
        ref={ref}
        src={deferred ? undefined : resolvedUrl}
        alt={deferred ? '' : title || ''}
        width={typeof size === 'number' ? size : undefined}
        height={typeof size === 'number' ? size : undefined}
        loading={deferred ? 'eager' : 'lazy'}
        decoding="async"
        fetchPriority="low"
        onLoad={deferred ? (e) => releaseCover(e.currentTarget) : undefined}
        onError={(e) => {
          if (deferred) releaseCover(e.currentTarget)
          setFailedSrc(resolvedUrl)
        }}
        style={{
          width: size,
          height: size,
          borderRadius: radius,
          objectFit: 'cover',
          display: 'block',
          flexShrink: 0,
          background: `hsl(${hue} 24% 20%)`,
        }}
      />
    )
  }
  const h = hash(seed)
  const h2 = (hue + 40 + (h % 60)) % 360
  const variant = h % 3
  const id = `g${h.toString(36)}`
  const ch = (title || seed).trim().charAt(0).toUpperCase()
  return (
    <svg viewBox="0 0 100 100" width={size} height={size} style={{ borderRadius: radius, display: 'block', flexShrink: 0 }} aria-hidden>
      <defs>
        <linearGradient id={`${id}a`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={`hsl(${hue} 32% 34%)`} />
          <stop offset="1" stopColor={`hsl(${h2} 28% 16%)`} />
        </linearGradient>
        <radialGradient id={`${id}b`} cx={0.25 + (h % 50) / 100} cy="0.2" r="0.9">
          <stop offset="0" stopColor={`hsl(${h2} 50% 70% / .45)`} />
          <stop offset="1" stopColor="transparent" />
        </radialGradient>
      </defs>
      <rect width="100" height="100" fill={`url(#${id}a)`} />
      <rect width="100" height="100" fill={`url(#${id}b)`} />
      {variant === 0 && [18, 28, 38, 48, 58].map((r) => (
        <circle key={r} cx="78" cy="82" r={r} fill="none" stroke="rgba(255,255,255,.10)" strokeWidth="0.7" />
      ))}
      {variant === 1 && Array.from({ length: 9 }, (_, i) => (
        <path key={i} d={`M -5 ${60 + i * 5} Q 30 ${40 + i * 5 - (h % 20)} 55 ${62 + i * 5} T 110 ${55 + i * 5}`} fill="none" stroke="rgba(255,255,255,.09)" strokeWidth="0.7" />
      ))}
      {variant === 2 && Array.from({ length: 5 }, (_, i) => (
        <line key={i} x1="10" x2="90" y1={58 + i * 6} y2={58 + i * 6} stroke="rgba(255,255,255,.12)" strokeWidth="0.6" />
      ))}
      {variant === 2 && <ellipse cx={30 + (h % 40)} cy={64 + (h % 3) * 6} rx="5" ry="3.6" transform={`rotate(-20 ${30 + (h % 40)} ${64 + (h % 3) * 6})`} fill="rgba(255,255,255,.55)" />}
      <text x="12" y="36" fontFamily="Fraunces Variable, serif" fontSize="30" fill="rgba(255,255,255,.88)" fontWeight="300">{ch}</text>
    </svg>
  )
}

export function DiffMeter({ value, max = 10, width = 64 }: { value: number; max?: number; width?: number }) {
  const n = 10
  return (
    <span className="diff-meter" style={{ width }} title={`难度 ${value}/${max}`}>
      {Array.from({ length: n }, (_, i) => (
        <i key={i} className={i < value ? 'on' : ''} style={i < value ? { background: diffColor(value) } : undefined} />
      ))}
    </span>
  )
}

export function diffColor(v: number) {
  if (v <= 3) return 'var(--good)'
  if (v <= 6) return 'var(--accent)'
  return 'var(--bad)'
}

export function Radar({ values, size = 120, labels }: { values: number[]; size?: number; labels?: string[] }) {
  const n = values.length
  const c = size / 2
  const r = size / 2 - (labels ? 22 : 6)
  const pt = (i: number, v: number) => {
    const a = (Math.PI * 2 * i) / n - Math.PI / 2
    return [c + Math.cos(a) * r * v, c + Math.sin(a) * r * v]
  }
  const poly = values.map((v, i) => pt(i, Math.max(0.08, v)).join(',')).join(' ')
  return (
    <svg width={size} height={size} className="radar">
      {[0.33, 0.66, 1].map((k) => (
        <polygon key={k} points={values.map((_, i) => pt(i, k).join(',')).join(' ')} fill="none" stroke="var(--line-2)" strokeWidth="1" />
      ))}
      {values.map((_, i) => {
        const [x, y] = pt(i, 1)
        return <line key={i} x1={c} y1={c} x2={x} y2={y} stroke="var(--line)" />
      })}
      <polygon points={poly} fill="color-mix(in srgb, var(--accent) 22%, transparent)" stroke="var(--accent)" strokeWidth="1.4" strokeLinejoin="round" />
      {labels && labels.map((l, i) => {
        const [x, y] = pt(i, 1.28)
        return <text key={l} x={x} y={y + 3.5} textAnchor="middle" fontSize="10" fill="var(--text-3)">{l}</text>
      })}
    </svg>
  )
}

export function MiniRoll({ notes, width = 220, height = 44, color = 'var(--accent)', lane }: { notes: { s: number; d: number; p: number; tr?: number }[]; width?: number; height?: number; color?: string; lane?: boolean }) {
  if (!notes.length) return <svg width={width} height={height} />
  const s0 = notes[0].s, s1 = Math.max(...notes.map((n) => n.s + n.d))
  const p0 = Math.min(...notes.map((n) => n.p)) - 1, p1 = Math.max(...notes.map((n) => n.p)) + 1
  const x = (s: number) => ((s - s0) / (s1 - s0)) * width
  const y = (p: number) => height - ((p - p0) / (p1 - p0)) * height
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      height={height}
      preserveAspectRatio="none"
      className="miniroll"
      style={{ width: '100%', maxWidth: '100%', display: 'block' }}
    >
      {notes.map((n, i) => (
        <rect key={i} x={x(n.s)} y={y(n.p) - 1.6} width={Math.max(1.5, x(n.s + n.d) - x(n.s) - 1)} height={3.2} rx={1.6}
          fill={lane ? (n.tr === 0 ? 'var(--vocal)' : 'var(--inst)') : color} opacity={0.9} />
      ))}
    </svg>
  )
}

export function Ring({ value, size = 64, stroke = 5, color = 'var(--accent)', children }: { value: number; size?: number; stroke?: number; color?: string; children?: React.ReactNode }) {
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  return (
    <div style={{ position: 'relative', width: size, height: size }}>
      <svg width={size} height={size} style={{ transform: 'rotate(-90deg)' }}>
        <circle cx={size / 2} cy={size / 2} r={r} stroke="var(--line-2)" strokeWidth={stroke} fill="none" />
        <circle cx={size / 2} cy={size / 2} r={r} stroke={color} strokeWidth={stroke} fill="none" strokeLinecap="round"
          strokeDasharray={c} strokeDashoffset={c * (1 - Math.max(0, Math.min(1, value)))} style={{ transition: 'stroke-dashoffset .4s var(--ease)' }} />
      </svg>
      <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center' }}>{children}</div>
    </div>
  )
}

export function MasteryTag({ m }: { m: 'new' | 'learning' | 'mastered' }) {
  if (m === 'mastered') return <span className="tag" style={{ color: 'var(--good)', background: 'var(--good-soft)' }}>已掌握</span>
  if (m === 'learning') return <span className="tag accent">练习中</span>
  return <span className="tag">未练习</span>
}

export function SourceTag({ m }: { m: MelodySource }) {
  if (m === 'unknown') return <span className="tag">未识别</span>
  if (m === 'vocal') return <span className="tag vocal"><span className="dot" />人声旋律</span>
  if (m === 'inst') return <span className="tag inst"><span className="dot" />纯器乐</span>
  return (
    <span className="tag" style={{ gap: 6 }}>
      <span className="dot" style={{ color: 'var(--vocal)' }} />
      <span className="dot" style={{ color: 'var(--inst)', marginLeft: -3 }} />人声 + 器乐
    </span>
  )
}
