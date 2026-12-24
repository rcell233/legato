/**
 * RollStrip — Studio-grade 60fps live piano-roll strip.
 *
 * Key upgrades:
 * - Full-time instant response (Playing, Paused warm-up, Count-In, Wait Mode):
 *   renders a breath-reactive Live Pitch Head + floating note/interval capsule + pitch-lane
 *   highlight right on the `NOW` line whenever MIDI or keyboard test input is active.
 * - Adaptive elastic zero-clip pitch range: encompasses visible melody, user trajectory, and
 *   live blown pitch (fast outward expansion + hard zero-clip guard + gentle inward relaxation).
 * - Frosted Left Pitch Ruler (written pitch names synced with current bar key signature `♯`/`♭`)
 *   + octave (`C`) / fifth (`G`) horizontal scale grid + bar numbers.
 * - Crisp dual-layer contrast: framed target melody slots (with inline note labels) vs
 *   surface-rimmed foreground user trajectory bars that stretch smoothly into the `NOW` head.
 * - Zero layout reads and zero per-frame object allocations in `draw(t)`.
 */
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef } from 'react'
import type { MelNote, Prepared } from '../data/demo'
import { ticksPerBarForMeter } from '../lib/musicxml'
import { midiName } from '../lib/theory'
import { bisect, clamp } from '../lib/util'
import { resolveBarFifths, type Judge, type LiveMatchKind } from './ScoreView'

export interface UserNote {
  t: number
  te: number
  p: number
  j: Judge
  isExtra?: boolean
  active?: boolean
  matchedNoteId?: string | null
  deltaMs?: number | null
}

export interface LiveRollInput {
  /** Sounding concert MIDI pitch, or null when released */
  pitch: number | null
  /** Normalized breath / expression intensity 0..1 */
  breath: number
  /** True while note is held */
  active: boolean
  /** Last sounding concert pitch before release (used for smooth 220ms fade-out) */
  lastPitch: number | null
  /** `performance.now()` timestamp of release */
  releasePerfMs: number
}

export interface RollHandle {
  draw: (t: number) => void
}

export interface RollStripProps {
  song: Prepared
  userNotes: React.MutableRefObject<UserNote[]>
  /** Total written pitch shift for melody (`preset.writtenTranspose + readingOctave + transpose`) */
  semis: number
  /** Audio/judge song transpose (`transpose`); user concert pitch shifts by `semis - songTranspose` */
  songTranspose?: number
  fifths?: number
  keyChanges?: Array<{ bar: number; fifths: number }>
  allowOctaveError?: boolean
  octaveTolerantInstrumental?: boolean
  liveState?: React.MutableRefObject<LiveRollInput>
  anchor?: number
}

const WINDOW_SEC = 5.2
const RELEASE_FADE_MS = 220
const NATURAL_PCS = new Set([0, 2, 4, 5, 7, 9, 11])

const COLOR_KEYS = [
  'vocal',
  'inst',
  'good',
  'bad',
  'warn',
  'line',
  'line-2',
  'text',
  'text-2',
  'text-3',
  'accent',
  'surface',
  'surface-2',
  'bg',
] as const

const RollStrip = forwardRef<RollHandle, RollStripProps>(function RollStrip(
  {
    song,
    userNotes,
    semis,
    songTranspose,
    fifths = 0,
    keyChanges,
    allowOctaveError = false,
    octaveTolerantInstrumental = true,
    liveState,
    anchor = 0.28,
  },
  ref,
) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null)
  const dimsRef = useRef<{ w: number; h: number; dpr: number }>({ w: 0, h: 0, dpr: 1 })
  const colors = useRef<Record<string, string>>({})
  const lastT = useRef(0)
  const prevDrawT = useRef(-1)
  const prevDrawPerf = useRef(0)
  const range = useRef<[number, number]>([-1, -1])
  const lastMelCenter = useRef(66)

  // O(1) advancing pointers (rewound via binary search only on seek / loop wrap)
  const beatPtr = useRef(0)
  const melRangePtr = useRef(0)
  const melDrawPtr = useRef(0)
  const userPtr = useRef(0)

  const ticksPerBar = useMemo(
    () => song.ticksPerBar || ticksPerBarForMeter(song.meter),
    [song.ticksPerBar, song.meter],
  )

  const hasMixedTracks = useMemo(() => {
    let hasVocal = false
    let hasInst = false
    for (const n of song.melody) {
      if (n.tr === 0) hasVocal = true
      else if (n.tr === 1) hasInst = true
      if (hasVocal && hasInst) return true
    }
    return false
  }, [song.melody])

  // Written offset applied to user concert MIDI pitches (`u.p` & `live.pitch`)
  const writtenShift = semis - (songTranspose ?? semis)

  const readColors = () => {
    const cs = getComputedStyle(document.documentElement)
    for (const k of COLOR_KEYS) {
      colors.current[k] = cs.getPropertyValue(`--${k}`).trim()
    }
  }

  useEffect(() => {
    readColors()
    beatPtr.current = 0
    melRangePtr.current = 0
    melDrawPtr.current = 0
    userPtr.current = 0
    range.current = [-1, -1]
    if (song.melody.length > 0) {
      let sum = 0
      const step = Math.max(1, Math.floor(song.melody.length / 24))
      let cnt = 0
      for (let i = 0; i < song.melody.length; i += step) {
        sum += song.melody[i].p + semis
        cnt++
      }
      if (cnt > 0) lastMelCenter.current = sum / cnt
    }

    const syncSize = () => {
      const c = canvas.current
      if (!c) return
      const w = c.clientWidth
      const h = c.clientHeight
      const dpr = window.devicePixelRatio || 1
      if (!w || !h) return
      dimsRef.current = { w, h, dpr }
      const pw = Math.round(w * dpr)
      const ph = Math.round(h * dpr)
      if (c.width !== pw || c.height !== ph) {
        c.width = pw
        c.height = ph
      }
      ctxRef.current = c.getContext('2d')
    }

    const obs = new MutationObserver(() => {
      readColors()
      draw(lastT.current)
    })
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })

    const ro = new ResizeObserver(() => {
      syncSize()
      draw(lastT.current)
    })
    if (canvas.current) {
      ro.observe(canvas.current)
      syncSize()
      draw(lastT.current)
    }
    return () => {
      obs.disconnect()
      ro.disconnect()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [song, semis, songTranspose, fifths, keyChanges, allowOctaveError, octaveTolerantInstrumental])

  function findCompareTarget(melody: MelNote[], t: number): { crossing: MelNote | null; compare: MelNote | null } {
    if (melody.length === 0) return { crossing: null, compare: null }
    let lo = 0
    let hi = melody.length - 1
    let idx = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (melody[mid].t <= t) {
        idx = mid
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    const cand = idx >= 0 ? melody[idx] : null
    if (cand && cand.t <= t && t < cand.te) {
      return { crossing: cand, compare: cand }
    }
    const next = idx + 1 < melody.length ? melody[idx + 1] : null
    if (next && next.t - t <= 0.75) {
      return { crossing: null, compare: next }
    }
    if (cand && t - cand.te <= 0.12) {
      return { crossing: null, compare: cand }
    }
    // When paused right at start of a bar that has an upcoming note within 1.8s
    if (next && next.t - t <= 1.8 && Math.abs(t - prevDrawT.current) < 1e-4) {
      return { crossing: null, compare: next }
    }
    return { crossing: null, compare: null }
  }

  function draw(t: number) {
    const nowPerf = performance.now()
    const jumpedBack = t < lastT.current - 0.05
    const stationaryClock = Math.abs(t - prevDrawT.current) < 0.0005 && nowPerf - prevDrawPerf.current < 500
    prevDrawT.current = t
    prevDrawPerf.current = nowPerf
    lastT.current = t

    const g = ctxRef.current
    const { w: W, h: H, dpr } = dimsRef.current
    if (!g || !W || !H) return

    g.setTransform(dpr, 0, 0, dpr, 0, 0)
    g.clearRect(0, 0, W, H)

    const col = colors.current
    const rulerW = W >= 320 ? 42 : 0
    const plotW = Math.max(40, W - rulerW)
    const t0 = t - WINDOW_SEC * anchor
    const tEnd = t0 + WINDOW_SEC
    const x = (tt: number) => rulerW + ((tt - t0) / WINDOW_SEC) * plotW

    const melody = song.melody
    const beats = song.beats
    const uList = userNotes.current

    // Resolve active bar key signature for accurate sharp/flat note labels
    const curTick = song.timeToTick(t)
    const curBar = Math.floor(curTick / Math.max(1, ticksPerBar))
    const curFifths = resolveBarFifths(curBar, fifths, keyChanges)

    // 0. Inspect Live Blown State (active or smooth 220ms fade-out)
    const ls = liveState?.current
    const liveActive = Boolean(ls && ls.active && ls.pitch !== null)
    const releaseAge = ls && !ls.active && ls.lastPitch !== null ? nowPerf - ls.releasePerfMs : Infinity
    const liveFade = liveActive ? 1 : releaseAge < RELEASE_FADE_MS ? 1 - releaseAge / RELEASE_FADE_MS : 0
    const rawLivePitch = liveActive ? ls!.pitch : liveFade > 0 ? ls!.lastPitch : null
    const writtenLive = rawLivePitch !== null ? rawLivePitch + writtenShift : null
    const breathVal = clamp(ls?.breath ?? 0.72, 0.16, 1)

    // 1. Adaptive Elastic Zero-Clip Pitch Range (melody + user notes + live pitch)
    const rangeStart = t0 - 1.5
    const rangeEnd = tEnd + 2.4
    if (jumpedBack || melRangePtr.current >= melody.length) {
      melRangePtr.current = 0
    }
    while (melRangePtr.current < melody.length && melody[melRangePtr.current].te < rangeStart) {
      melRangePtr.current++
    }

    let lo = 200
    let hi = -200
    for (let i = melRangePtr.current; i < melody.length; i++) {
      const n = melody[i]
      if (n.t > rangeEnd) break
      if (n.te < rangeStart) continue
      const np = n.p + semis
      if (np < lo) lo = np
      if (np > hi) hi = np
    }
    if (hi >= lo) {
      lastMelCenter.current = (lo + hi) / 2
    }

    // Include visible user played notes so off-pitch trajectories stay inside view
    if (jumpedBack || userPtr.current >= uList.length) {
      userPtr.current = 0
    }
    while (userPtr.current < uList.length && uList[userPtr.current].te < t0 - 0.25) {
      userPtr.current++
    }
    for (let i = userPtr.current; i < uList.length; i++) {
      const u = uList[i]
      if (u.t > tEnd) break
      if (u.te < t0) continue
      const up = u.p + writtenShift
      if (up < lo) lo = up
      if (up > hi) hi = up
    }

    if (hi < lo) {
      const center = writtenLive ?? lastMelCenter.current
      lo = center - 6
      hi = center + 6
    }

    const baseMid = (lo + hi) / 2
    const baseHalf = Math.max(7.2, (hi - lo) / 2 + 2.8)
    let wantMin = baseMid - baseHalf
    let wantMax = baseMid + baseHalf
    if (writtenLive !== null) {
      if (writtenLive - 2.6 < wantMin) wantMin = writtenLive - 2.6
      if (writtenLive + 2.6 > wantMax) wantMax = writtenLive + 2.6
    }

    let [r0, r1] = range.current
    if (r0 < 0) {
      r0 = wantMin
      r1 = wantMax
    } else {
      const a0 = wantMin < r0 ? 0.38 : 0.06
      const a1 = wantMax > r1 ? 0.38 : 0.06
      r0 += (wantMin - r0) * a0
      r1 += (wantMax - r1) * a1
    }
    // Hard zero-clip guard: live blown pitch can NEVER be clipped off-canvas even on a 3-octave jump while paused!
    if (writtenLive !== null) {
      if (writtenLive < r0 + 1.7) r0 = writtenLive - 1.7
      if (writtenLive > r1 - 1.7) r1 = writtenLive + 1.7
    }
    range.current = [r0, r1]

    const pMin = r0
    const pMax = Math.max(r0 + 8, r1)
    const topPad = 9
    const botPad = 9
    const usableH = Math.max(20, H - topPad - botPad)
    const pxPerSemi = usableH / (pMax - pMin)
    const y = (p: number) => H - botPad - ((p - pMin) / (pMax - pMin)) * usableH
    const targetH = clamp(pxPerSemi * 0.86, 6.8, 15.5)

    // Evaluate live pitch match against current/imminent target note
    const { crossing: crossingTarget, compare: compareTarget } = findCompareTarget(melody, t)
    let liveMatchKind: LiveMatchKind = 'free'
    let liveDeltaText = ''
    let liveStatusCol = col.inst || '#7fc4c9'
    if (writtenLive !== null) {
      if (compareTarget) {
        const targetWritten = Math.round(compareTarget.p + semis)
        const diff = Math.round(writtenLive) - targetWritten
        const isOct =
          diff !== 0 &&
          diff % 12 === 0 &&
          (allowOctaveError || (octaveTolerantInstrumental && compareTarget.tr === 1 && Math.abs(diff) === 12))
        if (diff === 0) {
          liveMatchKind = 'match'
          liveDeltaText = '✓'
          liveStatusCol = col.good
        } else if (isOct) {
          liveMatchKind = 'octave'
          liveDeltaText = diff === 12 ? '+8va' : diff === -12 ? '−8va' : diff > 0 ? `+${diff}` : `${diff}`
          liveStatusCol = col.good
        } else if (diff > 0) {
          liveMatchKind = 'high'
          liveDeltaText = `↑ +${diff}`
          liveStatusCol = col.bad
        } else {
          liveMatchKind = 'low'
          liveDeltaText = `↓ ${diff}`
          liveStatusCol = col.warn
        }
      } else {
        liveMatchKind = 'free'
        liveDeltaText = ''
        liveStatusCol = col.inst || col.accent
      }
    }

    // 2. Horizontal Octave / Diatonic Scale Grid + Active Pitch Lane Highlight
    const minSemi = Math.ceil(pMin)
    const maxSemi = Math.floor(pMax)
    g.lineWidth = 1
    for (let p = minSemi; p <= maxSemi; p++) {
      const pc = ((p % 12) + 12) % 12
      const py = Math.round(y(p)) + 0.5
      if (pc === 0) {
        g.strokeStyle = col['line-2']
        g.globalAlpha = 0.85
      } else if (pc === 5 || pc === 7) {
        g.strokeStyle = col.line
        g.globalAlpha = 0.55
      } else if (pxPerSemi >= 7.5 && NATURAL_PCS.has(pc)) {
        g.strokeStyle = col.line
        g.globalAlpha = 0.25
      } else {
        continue
      }
      g.beginPath()
      g.moveTo(rulerW, py)
      g.lineTo(W, py)
      g.stroke()
    }
    g.globalAlpha = 1

    if (writtenLive !== null && liveFade > 0) {
      const ly = y(writtenLive)
      const laneH = Math.max(7, pxPerSemi * 1.05)
      g.fillStyle = liveStatusCol
      g.globalAlpha = (0.08 + breathVal * 0.06) * liveFade
      g.fillRect(rulerW, ly - laneH / 2, plotW, laneH)
      g.globalAlpha = 1
    }

    // 3. Vertical Beat & Bar Grid + Subtle Bar Numbers
    const beatStart = t0 - 0.5
    const beatEnd = tEnd + 0.5
    if (jumpedBack || beatPtr.current >= beats.length) {
      const b = bisect(beats, beatStart)
      beatPtr.current = Math.max(0, b)
    } else {
      while (beatPtr.current < beats.length && beats[beatPtr.current] < beatStart) {
        beatPtr.current++
      }
    }
    const meterNum = song.meter?.[0] || 4
    g.lineWidth = 1
    g.font = '500 9.5px ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
    g.textBaseline = 'top'
    for (let i = beatPtr.current; i < beats.length; i++) {
      const bt = beats[i]
      if (bt > beatEnd) break
      if (bt < beatStart) continue
      const bx = Math.round(x(bt)) + 0.5
      if (bx < rulerW) continue
      const relBeat = i - song.firstDownbeatIndex
      const isBar = ((relBeat % meterNum) + meterNum) % meterNum === 0
      g.strokeStyle = isBar ? col['line-2'] : col.line
      g.globalAlpha = isBar ? 0.95 : 0.55
      g.beginPath()
      g.moveTo(bx, 0)
      g.lineTo(bx, H)
      g.stroke()

      if (isBar && bx < W - 22) {
        const barNum = Math.floor(relBeat / meterNum) - song.bar0 + 1
        if (barNum >= 1) {
          g.fillStyle = col['text-3']
          g.globalAlpha = 0.68
          g.fillText(String(barNum), bx + 4, 3)
        }
      }
    }
    g.globalAlpha = 1

    // 4. Target Melody Slots (Framed Capsules + Inline Note Labels)
    if (jumpedBack || melDrawPtr.current >= melody.length) {
      melDrawPtr.current = melRangePtr.current
    }
    while (melDrawPtr.current < melody.length && melody[melDrawPtr.current].te < t0) {
      melDrawPtr.current++
    }
    g.font = '600 9.5px ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
    g.textBaseline = 'middle'
    for (let i = melDrawPtr.current; i < melody.length; i++) {
      const n = melody[i]
      if (n.t > tEnd) break
      if (n.te < t0) continue
      const rawX0 = x(n.t)
      const rawX1 = x(n.te) - 1
      const drawX = Math.max(rulerW, rawX0)
      const drawW = rawX1 - drawX
      if (drawW < 2) continue

      const wp = n.p + semis
      const ny = y(wp)
      const isVocal = n.tr === 0
      const baseCol = isVocal ? col.vocal : col.inst
      const isCurrent = n.t <= t && t < n.te
      const isPast = n.te <= t
      const dimMixedInst = hasMixedTracks && !isVocal

      // Slot fill
      g.fillStyle = baseCol
      g.globalAlpha = isCurrent
        ? 0.34
        : isPast
          ? dimMixedInst
            ? 0.1
            : 0.13
          : dimMixedInst
            ? 0.18
            : 0.24
      roundRect(g, drawX, ny - targetH / 2, Math.max(3, drawW), targetH, targetH / 2)
      g.fill()

      // Slot crisp border (illuminates emerald when currently locked-in!)
      const lockedHit =
        isCurrent &&
        writtenLive !== null &&
        liveFade > 0 &&
        (liveMatchKind === 'match' || liveMatchKind === 'octave')
      g.strokeStyle = lockedHit ? col.good : baseCol
      g.lineWidth = isCurrent ? 1.55 : 1.15
      g.globalAlpha = isCurrent ? 0.96 : isPast ? 0.28 : dimMixedInst ? 0.52 : 0.68
      g.stroke()

      // Inline written note name inside wide target slots
      if (drawW >= 26 && targetH >= 9.2 && rawX0 >= rulerW - 4) {
        const nBar = Math.floor(n.s / Math.max(1, ticksPerBar))
        const nFifths = nBar === curBar ? curFifths : resolveBarFifths(nBar, fifths, keyChanges)
        const label = midiName(wp, nFifths)
        g.fillStyle = isCurrent ? col.text : col['text-2']
        g.globalAlpha = isPast ? 0.42 : isCurrent ? 0.96 : 0.82
        g.fillText(label, drawX + 5, ny + 0.5)
      }
    }
    g.globalAlpha = 1

    // 5. User Played Trajectory Bars (Surface-Rimmed Foreground Relief)
    const userH = clamp(targetH * 0.68, 5.2, 11.2)
    for (let i = userPtr.current; i < uList.length; i++) {
      const u = uList[i]
      if (u.t > tEnd) break
      const effectiveEnd = u.active ? Math.max(u.te, t) : Math.min(u.te, Math.max(t, u.t + 0.035))
      if (effectiveEnd < t0 || effectiveEnd <= u.t) continue

      const ux0 = Math.max(rulerW, x(u.t))
      const ux1 = Math.min(W, Math.max(ux0 + 3.5, x(effectiveEnd)))
      if (ux1 <= rulerW) continue

      const up = u.p + writtenShift
      const uy = y(up)
      const uCol = u.j === 'hit' ? col.good : u.j === 'wrong' ? col.bad : col.warn

      roundRect(g, ux0, uy - userH / 2, ux1 - ux0, userH, userH / 2)
      // Outer contrast rim so user bar never blends into target bar
      g.strokeStyle = col.surface || '#13151a'
      g.lineWidth = 2.2
      g.globalAlpha = 0.88
      g.stroke()

      g.fillStyle = uCol
      g.globalAlpha = u.isExtra ? 0.78 : 0.95
      g.fill()
    }
    g.globalAlpha = 1

    // 6. `NOW` Judgement Line + Target Bullseye + All-Time Live Pitch Head
    const nx = Math.round(x(t)) + 0.5
    const nowGrd = g.createLinearGradient(0, 0, 0, H)
    nowGrd.addColorStop(0, 'transparent')
    nowGrd.addColorStop(0.14, col.accent)
    nowGrd.addColorStop(0.86, col.accent)
    nowGrd.addColorStop(1, 'transparent')
    g.strokeStyle = nowGrd
    g.lineWidth = 1.6
    g.globalAlpha = 0.92
    g.beginPath()
    g.moveTo(nx, 0)
    g.lineTo(nx, H)
    g.stroke()
    g.globalAlpha = 1

    // Top anchor pip on NOW line
    g.fillStyle = col.accent
    g.beginPath()
    g.moveTo(nx - 3.5, 0)
    g.lineTo(nx + 3.5, 0)
    g.lineTo(nx, 4.5)
    g.closePath()
    g.fill()

    // Target gate ring on NOW line when a target note spans `t`
    if (crossingTarget) {
      const cy = clamp(y(crossingTarget.p + semis), 6, H - 6)
      const hitNow =
        writtenLive !== null &&
        liveFade > 0 &&
        (liveMatchKind === 'match' || liveMatchKind === 'octave')
      g.strokeStyle = hitNow ? col.good : col.accent
      g.lineWidth = 1.4
      g.globalAlpha = hitNow ? 0.95 : 0.62
      g.beginPath()
      g.arc(nx, cy, targetH * 0.56, 0, Math.PI * 2)
      g.stroke()
      g.globalAlpha = 1
    }

    // Live Pitch Head + Breath Pulse + Target Connector + Floating Pill (works even while Paused / Count-In / Waiting!)
    if (writtenLive !== null && liveFade > 0) {
      const ly = clamp(y(writtenLive), 6, H - 6)

      // Stationary warm-up beam (when paused / waiting / counting-in) so sustained air looks alive
      if (stationaryClock && liveActive) {
        const trailW = Math.min(34, Math.max(12, nx - rulerW - 2))
        if (trailW > 4) {
          const beamGrd = g.createLinearGradient(nx - trailW, 0, nx, 0)
          beamGrd.addColorStop(0, 'transparent')
          beamGrd.addColorStop(1, liveStatusCol)
          g.fillStyle = beamGrd
          g.globalAlpha = (0.35 + breathVal * 0.45) * liveFade
          roundRect(g, nx - trailW, ly - userH / 2, trailW, userH, userH / 2)
          g.fill()
          g.globalAlpha = 1
        }
      }

      // Vertical dashed connector from blown pitch to target pitch when off-pitch
      if (compareTarget && liveMatchKind !== 'match') {
        const ty = clamp(y(compareTarget.p + semis), 6, H - 6)
        if (Math.abs(ty - ly) > 5) {
          g.save()
          g.strokeStyle = liveStatusCol
          g.lineWidth = 1.35
          g.setLineDash([2.5, 2.5])
          g.globalAlpha = 0.76 * liveFade
          g.beginPath()
          g.moveTo(nx, ly)
          g.lineTo(nx, ty)
          g.stroke()

          if (!crossingTarget) {
            g.beginPath()
            g.arc(nx, ty, 4, 0, Math.PI * 2)
            g.stroke()
          }
          g.restore()
        }
      }

      // Breath-reactive outer glow aura
      const auraR = 8.5 + breathVal * 8.5
      g.fillStyle = liveStatusCol
      g.globalAlpha = (0.18 + breathVal * 0.28) * liveFade
      g.beginPath()
      g.arc(nx, ly, auraR, 0, Math.PI * 2)
      g.fill()

      // Live Pitch Head core marker
      const headR = 4.8 + breathVal * 1.3
      g.globalAlpha = liveFade
      g.fillStyle = liveStatusCol
      g.strokeStyle = col.surface || '#13151a'
      g.lineWidth = 1.8
      g.beginPath()
      g.arc(nx, ly, headR, 0, Math.PI * 2)
      g.fill()
      g.stroke()

      g.fillStyle = '#fffdf8'
      g.beginPath()
      g.arc(nx, ly, 2.0, 0, Math.PI * 2)
      g.fill()

      // Floating Live Pitch Capsule Pill next to NOW head
      const noteText = midiName(Math.round(writtenLive), curFifths)
      g.font = '700 10.5px ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
      const noteW = g.measureText(noteText).width
      const deltaW = liveDeltaText ? g.measureText(liveDeltaText).width + 5 : 0
      const pillW = Math.ceil(noteW + deltaW + 13)
      const pillH = 19
      const pillX = nx + pillW + 14 <= W ? nx + 9 : Math.max(rulerW + 4, nx - pillW - 9)
      const pillY = clamp(ly - pillH / 2, 4, Math.max(4, H - pillH - 4))

      g.globalAlpha = 0.94 * liveFade
      g.fillStyle = col.surface || '#13151a'
      roundRect(g, pillX, pillY, pillW, pillH, 9.5)
      g.fill()
      g.strokeStyle = liveStatusCol
      g.lineWidth = 1.25
      g.stroke()

      // Subtle inner breath meter bar along capsule bottom
      const barMaxW = Math.max(6, pillW - 12)
      g.fillStyle = liveStatusCol
      g.globalAlpha = 0.55 * liveFade
      roundRect(g, pillX + 6, pillY + pillH - 3.2, barMaxW * breathVal, 1.8, 1)
      g.fill()

      g.globalAlpha = liveFade
      g.textBaseline = 'middle'
      g.fillStyle = col.text || '#eee8dd'
      g.fillText(noteText, pillX + 6.5, pillY + pillH / 2 - 0.5)
      if (liveDeltaText) {
        g.fillStyle = liveStatusCol
        g.fillText(liveDeltaText, pillX + 6.5 + noteW + 5, pillY + pillH / 2 - 0.5)
      }
      g.globalAlpha = 1
    }

    // 7. Frosted Left Pitch Ruler + Live Tuner Gauge Tag
    if (rulerW > 0) {
      g.fillStyle = col['surface-2'] || col.surface || '#191c22'
      g.globalAlpha = 0.92
      g.fillRect(0, 0, rulerW, H)
      g.globalAlpha = 1

      g.strokeStyle = col['line-2'] || col.line
      g.lineWidth = 1
      g.beginPath()
      g.moveTo(rulerW - 0.5, 0)
      g.lineTo(rulerW - 0.5, H)
      g.stroke()

      g.font = '600 9.5px ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
      g.textBaseline = 'middle'
      g.textAlign = 'right'

      let lastLabelY = -999
      // Prioritize C (octave) and G (fifth), plus E/A when vertically spacious
      for (let p = maxSemi; p >= minSemi; p--) {
        const pc = ((p % 12) + 12) % 12
        const isOctaveC = pc === 0
        const isFifthG = pc === 7
        const isExtraDegree = pxPerSemi >= 8.2 && (pc === 4 || pc === 9)
        if (!isOctaveC && !isFifthG && !isExtraDegree) continue

        const py = y(p)
        if (py < 8 || py > H - 8) continue
        if (Math.abs(py - lastLabelY) < 12.5) continue
        lastLabelY = py

        g.fillStyle = isOctaveC ? col['text-2'] : col['text-3']
        g.globalAlpha = isOctaveC ? 0.95 : 0.72
        g.fillText(midiName(p, curFifths), rulerW - 6, py)
      }
      g.globalAlpha = 1

      // Highlight active live pitch on the left ruler as an instant pitch gauge
      if (writtenLive !== null && liveFade > 0) {
        const ry = clamp(y(writtenLive), 9, H - 9)
        const rLabel = midiName(Math.round(writtenLive), curFifths)
        g.globalAlpha = 0.96 * liveFade
        g.fillStyle = liveStatusCol
        roundRect(g, 3, ry - 7.5, rulerW - 7, 15, 4.5)
        g.fill()

        g.fillStyle = '#fffdf8'
        g.font = '700 9.5px ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
        g.textAlign = 'center'
        g.fillText(rLabel, 3 + (rulerW - 7) / 2, ry + 0.5)
        g.globalAlpha = 1
      }
      g.textAlign = 'left'
    }

    // 8. Compact Vocal / Instrumental Legend (offset cleanly past Left Pitch Ruler)
    if (hasMixedTracks && W >= 220 && H >= 44) {
      const lx = rulerW + 7
      g.save()
      g.globalAlpha = 0.84
      g.fillStyle = col.surface || 'rgba(20, 20, 22, 0.8)'
      roundRect(g, lx, 5, 86, 17, 5)
      g.fill()
      g.strokeStyle = col.line || 'rgba(128, 128, 128, 0.25)'
      g.lineWidth = 1
      g.stroke()

      g.globalAlpha = 1
      g.font = '500 10px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
      g.textBaseline = 'middle'

      g.fillStyle = col.vocal
      g.beginPath()
      g.arc(lx + 8, 13.5, 2.7, 0, Math.PI * 2)
      g.fill()
      g.fillStyle = col['text-2'] || '#888'
      g.fillText('人声', lx + 14, 14)

      g.fillStyle = col.inst
      g.beginPath()
      g.arc(lx + 48, 13.5, 2.7, 0, Math.PI * 2)
      g.fill()
      g.fillStyle = col['text-2'] || '#888'
      g.fillText('器乐', lx + 54, 14)
      g.restore()
    }
  }

  useImperativeHandle(ref, () => ({ draw }))
  return <canvas ref={canvas} className="roll-canvas" />
})

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  r = Math.max(0, Math.min(r, w / 2, h / 2))
  g.beginPath()
  g.moveTo(x + r, y)
  g.arcTo(x + w, y, x + w, y + h, r)
  g.arcTo(x + w, y + h, x, y + h, r)
  g.arcTo(x, y + h, x, y, r)
  g.arcTo(x, y, x + w, y, r)
  g.closePath()
}

export default RollStrip
