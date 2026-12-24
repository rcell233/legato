/**
 * ScoreView — Publication-grade Single-Line Tiled Strip View.
 *
 * Key V2 upgrades:
 * - Off-main-thread Verovio 6.4.1 Web Worker (`breaks: 'none'`, `scale: 46–52`, `spacingNonLinear: 0.68`).
 * - Horizontal `viewBox` tile virtualization (~8 bars / <=1600px per tile) with cross-seam
 *   `<g class="tie">` & `<g class="slur">` cloning and shared `<defs>` — mounts ONLY 2–4 visible tiles!
 * - Sticky left clef + key signature badge aligned pixel-for-pixel with scrolling staff lines.
 * - Decoupled Cursor + Elastic Damped Camera: cursor locks strictly to exact `x(t)` while
 *   camera smoothly tracks beat-interpolated target (cursor breathes naturally in 22%–42% zone).
 * - Full-event timemap anchors + O(1) note pointer + zero rAF layout reads.
 * - Zero-DOM container pointer hit-testing (click=Seek, drag/long-press=A-B loop).
 */
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { MelNote, Prepared } from '../data/demo'
import { buildMusicXMLWithMeta, keyDefaultAlter, ticksPerBarForMeter } from '../lib/musicxml'
import { spell } from '../lib/theory'
import {
  buildFullEventAnchors,
  renderTiledLine,
  type LineTileData,
  type TiledLineResult,
} from '../lib/verovio'
import { clamp } from '../lib/util'

export type Judge = 'hit' | 'early' | 'late' | 'wrong' | 'miss'

export interface LivePitchInput {
  /** Sounding concert MIDI pitch (e.g. 60 = C4), or null when released */
  pitch: number | null
  /** Normalized breath / expression intensity 0..1 */
  breath: number
}

export type LiveMatchKind = 'match' | 'octave' | 'high' | 'low' | 'free'

export interface ComputedStaffPreview {
  writtenMidi: number
  step: string
  alter: number
  octave: number
  diatonicStep: number
  y: number
  staffStepPx: number
  ledgerYs: number[]
  accidental: '' | '♯' | '♭' | '♮'
  accidentalIsCourtesy: boolean
  noteLabel: string
  diffSemis: number | null
  matchKind: LiveMatchKind
  targetY: number | null
  deltaLabel: string
}

const STEP_TO_DIATONIC: Record<string, number> = { C: 0, D: 1, E: 2, F: 3, G: 4, A: 5, B: 6 }
/** Treble clef 1st (bottom) line E4 = 4 * 7 + 2 = 30; 5th (top) line F5 = 38 */
const TREBLE_BOTTOM_LINE_STEP = 30
const LEDGER_POOL_SIZE = 10

export function resolveBarFifths(
  bar: number,
  defaultFifths: number,
  keyChanges?: Array<{ bar: number; fifths: number }>,
): number {
  if (!keyChanges || keyChanges.length === 0) return defaultFifths
  let chosen = keyChanges[0].fifths
  let bestBar = -Infinity
  for (let i = 0; i < keyChanges.length; i++) {
    const kc = keyChanges[i]
    if (kc.bar <= bar && kc.bar >= bestBar) {
      bestBar = kc.bar
      chosen = kc.fifths
    }
  }
  return chosen
}

export interface ResolvedStaffTarget {
  targetNote: MelNote | null
  x: number
  sys: number
  bar: number
}

/**
 * Resolve the active target note for pitch coloring while keeping live preview X
 * strictly locked to the smooth playhead `cursorX` (zero premature teleporting!).
 */
export function resolveStaffTargetAtTick(
  melody: MelNote[],
  tick: number,
  ticksPerBar: number,
  _elementPos: Map<string, { x: number; sys: number; bar: number }>,
  cursorX: number,
  cursorSys: number,
  loop: { a: number; b: number } | null,
): ResolvedStaffTarget {
  const safeTpb = Math.max(1, ticksPerBar)
  const curBar = Math.floor(tick / safeTpb)
  if (melody.length === 0) {
    return { targetNote: null, x: cursorX, sys: cursorSys, bar: curBar }
  }

  const inLoop = (n: MelNote): boolean => {
    if (!loop) return true
    const l0 = loop.a * safeTpb
    const l1 = loop.b * safeTpb
    return n.s < l1 && n.s + n.d > l0
  }

  // Binary search for last note with s <= tick
  let lo = 0
  let hi = melody.length - 1
  let leIdx = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (melody[mid].s <= tick) {
      leIdx = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  const cand = leIdx >= 0 ? melody[leIdx] : null

  // 1. Currently inside an active target note [cand.s, cand.s + cand.d)
  if (cand && cand.s <= tick && tick < cand.s + cand.d && inLoop(cand)) {
    return {
      targetNote: cand,
      x: cursorX,
      sys: cursorSys,
      bar: curBar,
    }
  }

  // 2. Tiny early-attack anticipation window (<= 0.75 sixteenths before next note onset)
  const nextIdx = leIdx + 1
  const nextNote = nextIdx < melody.length ? melody[nextIdx] : null
  if (nextNote && inLoop(nextNote)) {
    const gap = nextNote.s - tick
    if (gap >= 0 && gap <= 0.75) {
      return {
        targetNote: nextNote,
        x: cursorX,
        sys: cursorSys,
        bar: curBar,
      }
    }
  }

  // 3. Rest / gap: no target note (free-play neutral color), cleanly on playhead cursor X
  return { targetNote: null, x: cursorX, sys: cursorSys, bar: curBar }
}

/**
 * Pure 0-allocation pitch-to-five-line-staff geometry & match feedback calculator.
 * - `lineTop` = Y of 5th line (F5, diatonic 38)
 * - `lineBottom` = Y of 1st line (E4, diatonic 30)
 */
export function computeStaffLivePreview(opts: {
  concertPitch: number
  semis: number
  songTranspose?: number
  barFifths: number
  lineTop: number
  lineBottom: number
  targetNote: MelNote | null
  allowOctaveError?: boolean
  octaveTolerantInstrumental?: boolean
}): ComputedStaffPreview {
  const {
    concertPitch,
    semis,
    songTranspose = 0,
    barFifths,
    lineTop,
    lineBottom,
    targetNote,
    allowOctaveError = false,
    octaveTolerantInstrumental = true,
  } = opts

  const writtenShift = semis - songTranspose
  const writtenMidi = clamp(Math.round(concertPitch + writtenShift), 12, 114)
  const sp = spell(writtenMidi, barFifths)
  const diatonicStep = sp.octave * 7 + (STEP_TO_DIATONIC[sp.step] ?? 0)
  const staffHeight = Math.max(8, lineBottom - lineTop)
  const staffStepPx = staffHeight / 8
  const stepToY = (dStep: number) => lineBottom - (dStep - TREBLE_BOTTOM_LINE_STEP) * staffStepPx
  const y = stepToY(diatonicStep)

  const ledgerYs: number[] = []
  if (diatonicStep <= 28) {
    for (let s = 28; s >= Math.max(12, diatonicStep); s -= 2) {
      ledgerYs.push(stepToY(s))
    }
  } else if (diatonicStep >= 40) {
    for (let s = 40; s <= Math.min(56, diatonicStep); s += 2) {
      ledgerYs.push(stepToY(s))
    }
  }

  const defAlter = keyDefaultAlter(barFifths)[sp.step] ?? 0
  let accidental: '' | '♯' | '♭' | '♮' = ''
  let accidentalIsCourtesy = false
  if (sp.alter > 0) {
    accidental = '♯'
    accidentalIsCourtesy = defAlter === sp.alter
  } else if (sp.alter < 0) {
    accidental = '♭'
    accidentalIsCourtesy = defAlter === sp.alter
  } else if (defAlter !== 0) {
    accidental = '♮'
    accidentalIsCourtesy = false
  }

  const accInLabel = sp.alter > 0 ? '♯' : sp.alter < 0 ? '♭' : defAlter !== 0 ? '♮' : ''
  const noteLabel = `${sp.step}${accInLabel}${sp.octave}`

  if (!targetNote) {
    return {
      writtenMidi,
      step: sp.step,
      alter: sp.alter,
      octave: sp.octave,
      diatonicStep,
      y,
      staffStepPx,
      ledgerYs,
      accidental,
      accidentalIsCourtesy,
      noteLabel,
      diffSemis: null,
      matchKind: 'free',
      targetY: null,
      deltaLabel: '',
    }
  }

  const writtenTarget = Math.round(targetNote.p + semis)
  const diffSemis = writtenMidi - writtenTarget
  const tsp = spell(writtenTarget, barFifths)
  const targetDiatonic = tsp.octave * 7 + (STEP_TO_DIATONIC[tsp.step] ?? 0)
  const targetY = stepToY(targetDiatonic)

  const isOctaveMatch =
    diffSemis !== 0 &&
    diffSemis % 12 === 0 &&
    (allowOctaveError || (octaveTolerantInstrumental && targetNote.tr === 1 && Math.abs(diffSemis) === 12))

  let matchKind: LiveMatchKind
  let deltaLabel: string
  if (diffSemis === 0) {
    matchKind = 'match'
    deltaLabel = '✓'
  } else if (isOctaveMatch) {
    matchKind = 'octave'
    deltaLabel =
      diffSemis === 12
        ? '+8va'
        : diffSemis === -12
          ? '−8va'
          : diffSemis > 0
            ? `+${diffSemis}`
            : `${diffSemis}`
  } else if (diffSemis > 0) {
    matchKind = 'high'
    deltaLabel = `↑ +${diffSemis}`
  } else {
    matchKind = 'low'
    deltaLabel = `↓ ${diffSemis}`
  }

  return {
    writtenMidi,
    step: sp.step,
    alter: sp.alter,
    octave: sp.octave,
    diatonicStep,
    y,
    staffStepPx,
    ledgerYs,
    accidental,
    accidentalIsCourtesy,
    noteLabel,
    diffSemis,
    matchKind,
    targetY,
    deltaLabel,
  }
}

export interface StaffPreviewGeometrySnapshot {
  tick: number
  ticksPerBar: number
  cursorX: number
  cursorSys: number
  elementPos: Map<string, { x: number; sys: number; bar: number }>
  getSystemLines: (sysIdx: number) => { lineTop: number; lineBottom: number; x0: number; x1: number } | null
}

export interface StaffLivePreviewController {
  rootRef: React.RefObject<HTMLDivElement | null>
  ledgersRef: React.RefObject<SVGGElement | null>
  headRef: React.RefObject<SVGEllipseElement | null>
  accRef: React.RefObject<SVGTextElement | null>
  setLive: (live: LivePitchInput | null) => void
  refresh: () => void
}

export function useStaffLivePreview(params: {
  melody: MelNote[]
  semis: number
  songTranspose: number
  fifths: number
  keyChanges?: Array<{ bar: number; fifths: number }>
  loop: { a: number; b: number } | null
  allowOctaveError: boolean
  octaveTolerantInstrumental: boolean
  getGeometry: () => StaffPreviewGeometrySnapshot | null
}): StaffLivePreviewController {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const ledgersRef = useRef<SVGGElement | null>(null)
  const headRef = useRef<SVGEllipseElement | null>(null)
  const accRef = useRef<SVGTextElement | null>(null)

  const liveRef = useRef<LivePitchInput | null>(null)
  const hasShownRef = useRef(false)
  const paramsRef = useRef(params)
  paramsRef.current = params

  const refresh = useCallback(() => {
    const root = rootRef.current
    if (!root) return
    const live = liveRef.current
    if (!live || live.pitch === null) {
      root.classList.remove('is-active')
      if (hasShownRef.current) root.classList.add('is-fading')
      return
    }

    const p = paramsRef.current
    const geom = p.getGeometry()
    if (!geom) return

    const resolved = resolveStaffTargetAtTick(
      p.melody,
      geom.tick,
      geom.ticksPerBar,
      geom.elementPos,
      geom.cursorX,
      geom.cursorSys,
      p.loop,
    )
    const sysLines = geom.getSystemLines(resolved.sys)
    if (!sysLines || sysLines.lineBottom - sysLines.lineTop <= 4) return

    const barFifths = resolveBarFifths(resolved.bar, p.fifths, p.keyChanges)
    const preview = computeStaffLivePreview({
      concertPitch: live.pitch,
      semis: p.semis,
      songTranspose: p.songTranspose,
      barFifths,
      lineTop: sysLines.lineTop,
      lineBottom: sysLines.lineBottom,
      targetNote: resolved.targetNote,
      allowOctaveError: p.allowOctaveError,
      octaveTolerantInstrumental: p.octaveTolerantInstrumental,
    })

    const s = preview.staffStepPx
    const x = resolved.x
    const y = preview.y

    hasShownRef.current = true
    root.dataset.kind = preview.matchKind
    root.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`
    root.classList.remove('is-fading')
    root.classList.add('is-active')

    // 1. Clean engraved tilted notehead only (no pulsing halo, no dashed lines, no text badge)
    if (headRef.current) {
      headRef.current.setAttribute('rx', (s * 1.32).toFixed(2))
      headRef.current.setAttribute('ry', (s * 0.94).toFixed(2))
    }

    // 2. Accidental glyph (♯ / ♭ / ♮) only when outside the key signature
    if (accRef.current) {
      if (preview.accidental && !preview.accidentalIsCourtesy) {
        accRef.current.textContent = preview.accidental
        const ay = preview.accidental === '♭' ? -s * 0.16 : s * 0.06
        accRef.current.setAttribute('x', (-s * 2.05).toFixed(1))
        accRef.current.setAttribute('y', ay.toFixed(1))
        accRef.current.style.fontSize = `${Math.max(12, Math.round(s * 3.3))}px`
        accRef.current.style.display = ''
      } else {
        accRef.current.textContent = ''
        accRef.current.style.display = 'none'
      }
    }

    // 3. Reusable ledger line pool (zero DOM node creation!)
    if (ledgersRef.current) {
      const children = ledgersRef.current.children
      const halfW = (s * 2.35).toFixed(1)
      const negHalfW = (-s * 2.35).toFixed(1)
      for (let i = 0; i < children.length; i++) {
        const lineEl = children[i] as SVGLineElement
        if (i < preview.ledgerYs.length) {
          const relY = (preview.ledgerYs[i] - y).toFixed(1)
          lineEl.setAttribute('x1', negHalfW)
          lineEl.setAttribute('x2', halfW)
          lineEl.setAttribute('y1', relY)
          lineEl.setAttribute('y2', relY)
          lineEl.style.display = ''
        } else {
          lineEl.style.display = 'none'
        }
      }
    }
  }, [])

  const setLive = useCallback(
    (live: LivePitchInput | null) => {
      liveRef.current = live
      refresh()
    },
    [refresh],
  )

  // Re-position if transpose / key / melody changes while holding a note
  useEffect(() => {
    if (liveRef.current && liveRef.current.pitch !== null) {
      refresh()
    }
  }, [params.semis, params.songTranspose, params.fifths, params.keyChanges, params.allowOctaveError, params.octaveTolerantInstrumental, params.melody, refresh])

  return useMemo(
    () => ({
      rootRef,
      ledgersRef,
      headRef,
      accRef,
      setLive,
      refresh,
    }),
    [setLive, refresh],
  )
}

export const StaffLivePreviewLayer = memo(function StaffLivePreviewLayer({
  controller,
}: {
  controller: StaffLivePreviewController
}) {
  return (
    <div ref={controller.rootRef} className="score-live-layer" data-kind="match" aria-hidden="true">
      <svg className="score-live-svg" overflow="visible">
        <g ref={controller.ledgersRef} className="score-live-ledgers">
          {Array.from({ length: LEDGER_POOL_SIZE }, (_, i) => (
            <line key={i} style={{ display: 'none' }} />
          ))}
        </g>
        <ellipse
          ref={controller.headRef}
          className="score-live-head"
          cx="0"
          cy="0"
          rx="5.2"
          ry="3.8"
          transform="rotate(-18)"
        />
        <text
          ref={controller.accRef}
          className="score-live-acc"
          textAnchor="end"
          dominantBaseline="central"
          style={{ display: 'none' }}
        />
      </svg>
    </div>
  )
})

export interface ScoreHandle {
  setTick: (tick: number) => void
  setLivePitch: (live: LivePitchInput | null) => void
  mark: (id: string, j: Judge) => void
  unmark?: (ids: string[]) => void
  clearMarks: () => void
  resetCamera?: () => void
}

export interface ScoreViewProps {
  song: Prepared
  semis: number
  songTranspose?: number
  fifths: number
  keyChanges?: Array<{ bar: number; fifths: number }>
  loop: { a: number; b: number } | null
  allowOctaveError?: boolean
  octaveTolerantInstrumental?: boolean
  onBarClick?: (bar: number, shift: boolean) => void
  onLoopSelect?: (barA: number, barB: number) => void
  anchor?: number
}

interface LineLayout {
  ticks: number[]
  xs: number[]
  bars: { bar: number; x0: number; x1: number }[]
  elementPos: Map<string, { x: number; sys: number; bar: number }>
  tiles: LineTileData[]
  sharedDefs: string
  stickyClefSvg: string
  stickyClefWidth: number
  staffTop: number
  staffBottom: number
  lineTop: number
  lineBottom: number
  chordTop: number
  rehearsalY: number
  contentTop: number
  width: number
  height: number
  ticksPerBar: number
}

/** Empirical optimal single-line scale: height-adaptive in 46–52 (blueprint spec). */
function computeLineScale(h: number): number {
  const safeH = Math.max(150, h)
  return clamp(Math.round(44 + (safeH - 180) * 0.045), 46, 52)
}

interface TileChunkProps {
  tile: LineTileData
  loop: { a: number; b: number } | null
  marksRef: React.MutableRefObject<Map<string, Judge>>
  noteTrackMap: Map<string, 0 | 1>
  onMountTile: (tileIndex: number, el: HTMLDivElement | null) => void
}

function resolveNoteTrack(rawId: string, noteTrackMap: Map<string, 0 | 1>): 0 | 1 | undefined {
  if (!rawId || noteTrackMap.size === 0) return undefined
  const direct = noteTrackMap.get(rawId)
  if (direct !== undefined) return direct
  const baseId = rawId.replace(/-t\d+-\d+$/, '')
  return baseId !== rawId ? noteTrackMap.get(baseId) : undefined
}

const LineTileChunk = memo(function LineTileChunk({
  tile,
  loop,
  marksRef,
  noteTrackMap,
  onMountTile,
}: TileChunkProps) {
  const hostRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const el = hostRef.current
    if (!el) return
    el.innerHTML = tile.svg
    onMountTile(tile.index, el)
    return () => {
      onMountTile(tile.index, null)
    }
  }, [tile.svg, tile.index, onMountTile])

  useLayoutEffect(() => {
    const el = hostRef.current
    if (!el) return
    el.querySelectorAll('g.measure').forEach((m) => {
      const id = m.getAttribute('id') || ''
      const bar = Number(id.slice(1))
      const out = !!loop && !Number.isNaN(bar) && (bar < loop.a || bar >= loop.b)
      m.classList.toggle('out-loop', out)
    })
    const mixed = noteTrackMap.size > 0
    el.querySelectorAll('g.note').forEach((nEl) => {
      const rawId = nEl.getAttribute('id') || ''
      const tr = mixed ? resolveNoteTrack(rawId, noteTrackMap) : undefined
      nEl.classList.toggle('tr-inst', tr === 1)
      nEl.classList.toggle('tr-vocal', tr === 0)
      if (marksRef.current.size > 0) {
        const baseId = rawId.replace(/-t\d+-\d+$/, '')
        const j = marksRef.current.get(rawId) ?? marksRef.current.get(baseId)
        if (j) nEl.classList.add(`st-${j}`)
      }
    })
    el.querySelectorAll('g.beam').forEach((bEl) => {
      const notes = bEl.querySelectorAll('g.note')
      let allInst = mixed && notes.length > 0
      if (allInst) {
        notes.forEach((nEl) => {
          if (!nEl.classList.contains('tr-inst')) allInst = false
        })
      }
      bEl.querySelectorAll(':scope > polygon').forEach((poly) => {
        const svgPoly = poly as SVGElement
        svgPoly.style.fill = allInst ? 'var(--inst)' : ''
        svgPoly.style.opacity = allInst ? '0.86' : ''
      })
    })
  }, [tile.svg, loop?.a, loop?.b, marksRef, noteTrackMap])

  return (
    <div
      ref={hostRef}
      className="score-tile score-svg"
      style={{
        position: 'absolute',
        left: tile.x0,
        top: 0,
        width: tile.width,
        paddingTop: 0,
      }}
    />
  )
})

const ScoreView = forwardRef<ScoreHandle, ScoreViewProps>(function ScoreView(
  {
    song,
    semis,
    songTranspose = 0,
    fifths,
    keyChanges,
    loop,
    allowOctaveError = false,
    octaveTolerantInstrumental = true,
    onBarClick,
    onLoopSelect,
    anchor = 0.30,
  },
  ref,
) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const cursorRef = useRef<HTMLDivElement>(null)
  const stickyRef = useRef<HTMLDivElement>(null)
  const defsRef = useRef<HTMLDivElement>(null)

  const [wrapSize, setWrapSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 })
  const [renderScale, setRenderScale] = useState(0)
  const [layout, setLayout] = useState<LineLayout | null>(null)
  const [tileRange, setTileRange] = useState<[number, number]>([0, 2])
  const [dragLoop, setDragLoop] = useState<{ a: number; b: number } | null>(null)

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

  const noteTrackMap = useMemo(() => {
    const map = new Map<string, 0 | 1>()
    if (!hasMixedTracks) return map
    for (const n of song.melody) map.set(n.id, n.tr)
    return map
  }, [song.melody, hasMixedTracks])

  const layoutRef = useRef<LineLayout | null>(null)
  const wrapWidthRef = useRef(1000)
  const wrapHeightRef = useRef(260)
  const tileRangeRef = useRef<[number, number]>([0, 2])

  // Camera state (decoupled from exact cursor)
  const camXRef = useRef(0)
  const lastFrameMsRef = useRef(0)
  const lastTickRef = useRef(0)
  const cameraInitializedRef = useRef(false)

  // Mounted tile DOM registries
  const tileContainers = useRef(new Map<number, HTMLDivElement>())
  const noteEls = useRef(new Map<string, Element[]>())
  const marksRef = useRef(new Map<string, Judge>())
  const nowElsRef = useRef<Element[]>([])
  const nowIdRef = useRef<string | null>(null)
  const notePtrRef = useRef(0)

  const rebuildNoteIndex = useCallback(() => {
    const map = new Map<string, Element[]>()
    for (const container of tileContainers.current.values()) {
      container.querySelectorAll('g.note').forEach((el) => {
        const rawId = el.getAttribute('id') || ''
        if (!rawId) return
        const baseId = rawId.includes('-t') ? rawId.slice(0, rawId.indexOf('-t')) : rawId
        let arr = map.get(baseId)
        if (!arr) {
          arr = []
          map.set(baseId, arr)
        }
        arr.push(el)
      })
    }
    noteEls.current = map
  }, [])

  const onMountTile = useCallback(
    (tileIndex: number, el: HTMLDivElement | null) => {
      if (el) tileContainers.current.set(tileIndex, el)
      else tileContainers.current.delete(tileIndex)
      rebuildNoteIndex()
    },
    [rebuildNoteIndex],
  )

  // Observe container dimensions (cached in refs -> ZERO layout reads in setTick!)
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const update = () => {
      const w = el.clientWidth
      const h = el.clientHeight
      if (!w || !h) return
      wrapWidthRef.current = w
      wrapHeightRef.current = h
      setWrapSize((prev) => (Math.abs(prev.w - w) > 8 || Math.abs(prev.h - h) > 6 ? { w, h } : prev))
      const nextScale = computeLineScale(h)
      setRenderScale((prev) => (prev === 0 || Math.abs(prev - nextScale) >= 3 ? nextScale : prev))
    }
    const ro = new ResizeObserver(update)
    ro.observe(el)
    update()
    return () => ro.disconnect()
  }, [])

  // Off-main-thread Worker tiled render
  useEffect(() => {
    if (!renderScale) return
    const ticksPerBar = ticksPerBarForMeter(song.meter)
    const built = buildMusicXMLWithMeta(song.melody, {
      semis,
      fifths,
      keyChanges,
      bar0: song.bar0,
      bar1: song.bar1,
      meter: song.meter,
      chords: song.chords,
    })

    let alive = true
    setLayout(null)
    layoutRef.current = null
    cameraInitializedRef.current = false
    notePtrRef.current = 0

    const job = renderTiledLine(built.xml, {
      scale: renderScale,
      maxBarsPerTile: 8,
      maxTileWidthPx: 1520,
    })

    job.promise
      .then((res: TiledLineResult) => {
        if (!alive) return
        const measures = res.measures.map((m) => ({ bar: m.bar, x0: m.x0, x1: m.x1, sys: 0 }))
        const elementMap = new Map<string, { x: number; sys: number; bar: number }>()
        for (const el of res.elements) {
          elementMap.set(el.id, { x: el.x, sys: 0, bar: el.bar })
        }
        const anchors = buildFullEventAnchors(
          res.timemap,
          built.firstMeasureStartTick,
          measures,
          elementMap,
          ticksPerBar,
        )
        const T = anchors.map((a) => a.tick)
        const X = anchors.map((a) => a.x)

        const anchorTop = Math.min(res.chordTop, res.staffTop)
        const rehearsalY = Math.max(2, Math.floor(anchorTop - 27))
        const bottomPad = hasMixedTracks ? 30 : 12
        const midY = (rehearsalY + res.staffBottom + bottomPad) / 2
        const contentTop = Math.max(12, Math.round(wrapHeightRef.current / 2 - midY))

        const lay: LineLayout = {
          ticks: T,
          xs: X,
          bars: measures.map((m) => ({ bar: m.bar, x0: m.x0, x1: m.x1 })),
          elementPos: elementMap,
          tiles: res.tiles,
          sharedDefs: res.sharedDefs,
          stickyClefSvg: res.stickyClefSvg,
          stickyClefWidth: res.stickyClefWidth,
          staffTop: res.staffTop,
          staffBottom: res.staffBottom,
          lineTop: res.lineTop,
          lineBottom: res.lineBottom,
          chordTop: res.chordTop,
          rehearsalY,
          contentTop,
          width: res.width,
          height: res.height,
          ticksPerBar,
        }
        layoutRef.current = lay
        setLayout(lay)
        updateVisibleTiles(0, lay)
        requestAnimationFrame(() => setTickImpl(lastTickRef.current, true))
      })
      .catch(() => {
        // Stale canceled job or parse failure handled cleanly
      })

    return () => {
      alive = false
      job.cancel()
    }
  }, [song, semis, fifths, keyChanges, renderScale])

  // Inject shared <defs> and sticky left clef SVG once per layout
  useLayoutEffect(() => {
    if (!layout) return
    if (defsRef.current) {
      defsRef.current.innerHTML = `<svg width="0" height="0" style="position:absolute;pointer-events:none;overflow:hidden" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">${layout.sharedDefs}</svg>`
    }
    if (stickyRef.current) {
      stickyRef.current.innerHTML = layout.stickyClefSvg
    }
  }, [layout])

  // Re-center vertically when viewport height changes without re-engraving
  useLayoutEffect(() => {
    const L = layoutRef.current
    if (!L) return
    const bottomPad = hasMixedTracks ? 30 : 12
    const midY = (L.rehearsalY + L.staffBottom + bottomPad) / 2
    const contentTop = Math.max(12, Math.round(wrapHeightRef.current / 2 - midY))
    if (Math.abs(contentTop - L.contentTop) > 1) {
      const next = { ...L, contentTop }
      layoutRef.current = next
      setLayout(next)
    }
    updateVisibleTiles(camXRef.current, layoutRef.current!)
  }, [wrapSize.w, wrapSize.h, hasMixedTracks])

  function updateVisibleTiles(camX: number, L: LineLayout) {
    if (!L.tiles.length) return
    const vw = wrapWidthRef.current
    const leftBound = camX - 600
    const rightBound = camX + vw + 1200
    let lo = L.tiles.length - 1
    let hi = 0
    for (let i = 0; i < L.tiles.length; i++) {
      const t = L.tiles[i]
      if (t.x1 >= leftBound && t.x0 <= rightBound) {
        if (i < lo) lo = i
        if (i > hi) hi = i
      }
    }
    if (lo > hi) {
      lo = 0
      hi = Math.min(L.tiles.length - 1, 2)
    }
    const prev = tileRangeRef.current
    if (prev[0] !== lo || prev[1] !== hi) {
      tileRangeRef.current = [lo, hi]
      setTileRange([lo, hi])
    }
  }

  const tickToX = (tick: number, L: LineLayout): number => {
    const { ticks: T, xs: X } = L
    if (!T.length) return 0
    if (tick <= T[0]) return X[0]
    if (tick >= T[T.length - 1]) {
      const lastBar = L.bars[L.bars.length - 1]
      if (!lastBar) return X[X.length - 1]
      const endTick = (lastBar.bar + 1) * L.ticksPerBar
      const k = clamp((tick - T[T.length - 1]) / Math.max(1, endTick - T[T.length - 1]), 0, 1)
      return X[X.length - 1] + k * Math.max(0, lastBar.x1 - 8 - X[X.length - 1])
    }
    let lo = 0
    let hi = T.length - 1
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1
      if (T[m] <= tick) lo = m
      else hi = m
    }
    const span = T[hi] - T[lo]
    return span <= 0 ? X[lo] : X[lo] + ((tick - T[lo]) / span) * (X[hi] - X[lo])
  }

  /** Smooth beat-uniform camera target inside the current bar (absorbs 16th-note visual bursts). */
  const tickToSmoothCameraTargetX = (tick: number, L: LineLayout): number => {
    const bar = Math.floor(tick / L.ticksPerBar)
    const idx = bar - (L.bars[0]?.bar ?? 0)
    const b = L.bars[idx]
    if (!b) return tickToX(tick, L)
    const frac = clamp((tick - bar * L.ticksPerBar) / L.ticksPerBar, 0, 1)
    return b.x0 + frac * (b.x1 - b.x0)
  }

  function setTickImpl(tick: number, snapCamera = false) {
    const prevTick = lastTickRef.current
    lastTickRef.current = tick
    const L = layoutRef.current
    const content = contentRef.current
    const cursor = cursorRef.current
    if (!L || !content || !cursor || !L.ticks.length) return

    const vw = wrapWidthRef.current
    const maxScroll = Math.max(0, L.width - vw * 0.65)
    const cursorX = tickToX(tick, L)
    const smoothX = tickToSmoothCameraTargetX(tick, L)
    const desiredCam = clamp(smoothX - vw * anchor, 0, maxScroll)

    const now = performance.now()
    const dt = lastFrameMsRef.current > 0 ? clamp((now - lastFrameMsRef.current) / 1000, 0.004, 0.05) : 0.016
    lastFrameMsRef.current = now

    const isJump =
      snapCamera ||
      !cameraInitializedRef.current ||
      Math.abs(tick - prevTick) > L.ticksPerBar * 0.75

    if (isJump) {
      camXRef.current = clamp(cursorX - vw * anchor, 0, maxScroll)
      cameraInitializedRef.current = true
    } else {
      // Decoupled elastic damped spring camera: cursor breathes naturally in [22%, 42%] zone!
      let cam = camXRef.current
      const screenFrac = vw > 0 ? (cursorX - cam) / vw : anchor
      const inComfortZone = screenFrac >= 0.22 && screenFrac <= 0.42
      const lambda = inComfortZone ? 4.2 : 11.5
      const alpha = 1 - Math.exp(-lambda * dt)
      cam = cam + (desiredCam - cam) * alpha

      // Soft guardrail so cursor never drifts outside [18%, 46%] when scrolling is available
      const minCam = cursorX - vw * 0.46
      const maxCam = cursorX - vw * 0.18
      if (cam < minCam) cam += (minCam - cam) * Math.min(1, dt * 16)
      else if (cam > maxCam) cam += (maxCam - cam) * Math.min(1, dt * 16)

      camXRef.current = clamp(cam, 0, maxScroll)
    }

    // Apply GPU transforms (zero layout reads!)
    content.style.transform = `translate3d(${(-camXRef.current).toFixed(2)}px, 0, 0)`
    cursor.style.transform = `translate3d(${cursorX.toFixed(2)}px, 0, 0)`

    // Show sticky clef only once bar 0 clef scrolls off left edge
    if (stickyRef.current) {
      stickyRef.current.style.opacity = camXRef.current > 18 ? '1' : '0'
    }

    updateVisibleTiles(camXRef.current, L)

    // O(1) advancing melody note pointer
    const melody = song.melody
    let idx = notePtrRef.current
    if (idx >= melody.length || (idx > 0 && melody[idx].s > tick)) {
      let lo = 0
      let hi = melody.length - 1
      let ans = 0
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (melody[mid].s <= tick) {
          ans = mid
          lo = mid + 1
        } else {
          hi = mid - 1
        }
      }
      idx = ans
    }
    while (idx + 1 < melody.length && melody[idx + 1].s <= tick) idx++
    notePtrRef.current = idx

    const cand = melody[idx]
    const curNote = cand && cand.s <= tick && tick < cand.s + cand.d ? cand : undefined
    const nextId = curNote?.id ?? null
    const nextEls = curNote ? (noteEls.current.get(curNote.id) ?? []) : []
    if (nextId !== nowIdRef.current || nextEls.length !== nowElsRef.current.length) {
      for (const prevEl of nowElsRef.current) prevEl.classList.remove('st-now')
      for (const nextEl of nextEls) nextEl.classList.add('st-now')
      nowElsRef.current = nextEls
      nowIdRef.current = nextId
    }
    liveCtrl.refresh()
  }

  const liveCtrl = useStaffLivePreview({
    melody: song.melody,
    semis,
    songTranspose,
    fifths,
    keyChanges,
    loop,
    allowOctaveError,
    octaveTolerantInstrumental,
    getGeometry: () => {
      const L = layoutRef.current
      if (!L || !L.ticks.length) return null
      const tick = lastTickRef.current
      const cursorX = tickToX(tick, L)
      return {
        tick,
        ticksPerBar: L.ticksPerBar,
        cursorX,
        cursorSys: 0,
        elementPos: L.elementPos,
        getSystemLines: () => ({
          lineTop: L.lineTop,
          lineBottom: L.lineBottom,
          x0: camXRef.current,
          x1: Math.min(L.width, camXRef.current + wrapWidthRef.current - 16),
        }),
      }
    },
  })

  useImperativeHandle(ref, () => ({
    setTick: (t) => setTickImpl(t, false),
    setLivePitch: (live) => liveCtrl.setLive(live),
    resetCamera: () => {
      cameraInitializedRef.current = false
      setTickImpl(lastTickRef.current, true)
    },
    mark: (id, j) => {
      marksRef.current.set(id, j)
      noteEls.current.get(id)?.forEach((e) => {
        e.classList.remove('st-hit', 'st-early', 'st-late', 'st-wrong', 'st-miss')
        e.classList.add(`st-${j}`)
      })
    },
    unmark: (ids) => {
      for (const id of ids) {
        marksRef.current.delete(id)
        noteEls.current.get(id)?.forEach((e) => {
          e.classList.remove('st-hit', 'st-early', 'st-late', 'st-wrong', 'st-miss')
        })
      }
    },
    clearMarks: () => {
      marksRef.current.clear()
      noteEls.current.forEach((els) =>
        els.forEach((e) => e.classList.remove('st-hit', 'st-early', 'st-late', 'st-wrong', 'st-miss')),
      )
    },
  }))

  // ==================== Zero-DOM Pointer Hit-Testing (Seek + A-B Drag Loop) ====================
  const ptrState = useRef<{
    id: number
    type: string
    startX: number
    startY: number
    startBar: number
    curBar: number
    draggingLoop: boolean
    longPressTimer: number | null
  } | null>(null)

  const hitTestBar = useCallback((clientX: number): number | null => {
    const L = layoutRef.current
    const wrap = wrapRef.current
    if (!L || !wrap || !L.bars.length) return null
    const rect = wrap.getBoundingClientRect()
    const x = clientX - rect.left + camXRef.current
    let lo = 0
    let hi = L.bars.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const b = L.bars[mid]
      if (x < b.x0) hi = mid - 1
      else if (x > b.x1) lo = mid + 1
      else return b.bar
    }
    const clampIdx = clamp(lo, 0, L.bars.length - 1)
    return L.bars[clampIdx].bar
  }, [])

  const clearLongPress = () => {
    if (ptrState.current?.longPressTimer != null) {
      window.clearTimeout(ptrState.current.longPressTimer)
      ptrState.current.longPressTimer = null
    }
  }

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return
    const bar = hitTestBar(e.clientX)
    if (bar === null) return

    clearLongPress()
    const st = {
      id: e.pointerId,
      type: e.pointerType,
      startX: e.clientX,
      startY: e.clientY,
      startBar: bar,
      curBar: bar,
      draggingLoop: false,
      longPressTimer: null as number | null,
    }
    ptrState.current = st

    if (e.pointerType === 'touch') {
      st.longPressTimer = window.setTimeout(() => {
        if (!ptrState.current || ptrState.current.id !== e.pointerId) return
        ptrState.current.draggingLoop = true
        setDragLoop({ a: bar, b: bar + 1 })
        try {
          wrapRef.current?.setPointerCapture(e.pointerId)
        } catch {
          // ignore
        }
      }, 320)
    } else {
      try {
        wrapRef.current?.setPointerCapture(e.pointerId)
      } catch {
        // ignore
      }
    }
  }

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = ptrState.current
    if (!st || st.id !== e.pointerId) return
    const dx = e.clientX - st.startX
    const dy = e.clientY - st.startY

    if (st.type === 'touch') {
      if (!st.draggingLoop) {
        if (Math.hypot(dx, dy) > 9) {
          clearLongPress()
          ptrState.current = null
        }
        return
      }
    } else if (!st.draggingLoop) {
      if (Math.abs(dx) > 10 && Math.abs(dx) > 1.5 * Math.abs(dy)) {
        st.draggingLoop = true
      } else {
        return
      }
    }

    const bar = hitTestBar(e.clientX)
    if (bar !== null) {
      st.curBar = bar
      const a = Math.min(st.startBar, bar)
      const b = Math.max(st.startBar, bar) + 1
      setDragLoop((prev) => (prev && prev.a === a && prev.b === b ? prev : { a, b }))
    }
  }

  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = ptrState.current
    if (!st || st.id !== e.pointerId) return
    clearLongPress()
    ptrState.current = null

    if (st.draggingLoop) {
      const a = Math.min(st.startBar, st.curBar)
      const b = Math.max(st.startBar, st.curBar) + 1
      setDragLoop(null)
      if (onLoopSelect) onLoopSelect(a, b)
      else onBarClick?.(a, false)
      return
    }

    if (Math.hypot(e.clientX - st.startX, e.clientY - st.startY) <= 10) {
      onBarClick?.(st.startBar, e.shiftKey)
    }
  }

  const onPointerCancel = () => {
    clearLongPress()
    ptrState.current = null
    setDragLoop(null)
  }

  const outLoop = (bar: number) => !!loop && (bar < loop.a || bar >= loop.b)
  const displayLoop = dragLoop ?? loop
  const visibleTiles = layout ? layout.tiles.slice(tileRange[0], tileRange[1] + 1) : []

  // Voice-switch cues & subtle instrumental span bars (rendered ONLY when mixed vocal+inst tracks exist)
  const voiceOverlays = useMemo(() => {
    if (!layout || !hasMixedTracks || song.melody.length === 0) {
      return { cues: [] as { key: string; tr: 0 | 1; bar: number; left: number; top: number }[], spans: [] as { key: string; bar: number; left: number; width: number; top: number }[] }
    }
    const sorted = song.melody.slice().sort((a, b) => a.s - b.s)
    const barMap = new Map<number, { bar: number; x0: number; x1: number }>()
    for (const b of layout.bars) barMap.set(b.bar, b)

    const runs: { tr: 0 | 1; firstId: string; lastId: string; bar0: number; bar1: number }[] = []
    for (const n of sorted) {
      const b = Math.floor(n.s / layout.ticksPerBar)
      const prev = runs[runs.length - 1]
      if (!prev || prev.tr !== n.tr) {
        runs.push({ tr: n.tr, firstId: n.id, lastId: n.id, bar0: b, bar1: b })
      } else {
        prev.lastId = n.id
        prev.bar1 = b
      }
    }

    const cues: { key: string; tr: 0 | 1; bar: number; left: number; top: number }[] = []
    const spans: { key: string; bar: number; left: number; width: number; top: number }[] = []
    const cueTop = layout.staffBottom + 8
    const spanTop = layout.staffBottom + 4
    let lastCueX = -999

    for (let i = 0; i < runs.length; i++) {
      const r = runs[i]
      const startPos = layout.elementPos.get(r.firstId)
      const endPos = layout.elementPos.get(r.lastId)
      const startBar = barMap.get(startPos?.bar ?? r.bar0)
      const endBar = barMap.get(endPos?.bar ?? r.bar1)
      const left = startPos
        ? Math.max(startBar ? startBar.x0 + 2 : 0, startPos.x - 8)
        : startBar
          ? startBar.x0 + 6
          : 0

      if (i === 0 || left >= lastCueX + 42) {
        cues.push({
          key: `vc-${i}-${r.firstId}`,
          tr: r.tr,
          bar: startPos?.bar ?? r.bar0,
          left,
          top: cueTop,
        })
        lastCueX = left
      }

      if (r.tr === 1) {
        const sLeft = startPos
          ? Math.max(startBar ? startBar.x0 + 2 : 0, startPos.x - 6)
          : startBar?.x0 ?? left
        const sRight = endPos
          ? Math.min(endBar ? endBar.x1 - 2 : endPos.x + 16, endPos.x + 16)
          : endBar?.x1 ?? sLeft + 24
        if (sRight > sLeft + 4) {
          spans.push({
            key: `vs-${i}-${r.firstId}`,
            bar: startPos?.bar ?? r.bar0,
            left: sLeft,
            width: Math.max(8, sRight - sLeft),
            top: spanTop,
          })
        }
      }
    }
    return { cues, spans }
  }, [layout, song.melody, hasMixedTracks])

  return (
    <div
      className="score-wrap"
      ref={wrapRef}
      style={{ userSelect: 'none' }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
    >
      {/* Shared SMuFL <defs> mounted once for all virtualized tiles */}
      <div ref={defsRef} aria-hidden="true" />

      {!layout && (
        <div className="score-loading">
          <span className="shimmer" />
          正在排版乐谱…
        </div>
      )}

      {/* Sticky left clef + key signature badge */}
      <div
        ref={stickyRef}
        className="score-sticky-clef score-svg"
        style={{
          position: 'absolute',
          left: 0,
          top: layout ? layout.contentTop : 0,
          width: layout ? layout.stickyClefWidth : 0,
          opacity: 0,
          paddingTop: 0,
          pointerEvents: 'none',
          zIndex: 5,
          background: 'linear-gradient(to right, var(--surface) 80%, transparent)',
          transition: 'opacity 140ms ease',
        }}
      />

      <div
        className="score-content"
        ref={contentRef}
        style={{
          opacity: layout ? 1 : 0,
          top: layout ? layout.contentTop : 0,
          width: layout?.width,
          height: layout?.height,
        }}
      >
        {/* Virtualized horizontal viewBox SVG tiles (only 2–4 tiles mounted!) */}
        {visibleTiles.map((tile) => (
          <LineTileChunk
            key={tile.index}
            tile={tile}
            loop={loop}
            marksRef={marksRef}
            noteTrackMap={noteTrackMap}
            onMountTile={onMountTile}
          />
        ))}

        {/* Mixed-track subtle instrumental cue span bars & voice-switch badges (strictly below staff!) */}
        {voiceOverlays.spans.map((sp) => (
          <div
            key={sp.key}
            className={`voice-span in${outLoop(sp.bar) ? ' out' : ''}`}
            style={{ left: sp.left, width: sp.width, top: sp.top }}
          />
        ))}
        {voiceOverlays.cues.map((c) => (
          <div
            key={c.key}
            className={`voice-cue ${c.tr === 0 ? 'vo' : 'in'}${outLoop(c.bar) ? ' out' : ''}`}
            style={{ left: c.left, top: c.top }}
          >
            {c.tr === 0 ? '人声' : '器乐'}
          </div>
        ))}

        {/* Rehearsal section pills */}
        {layout &&
          song.sections.map((s) => {
            const b = layout.bars.find((x) => x.bar === s.bar0)
            if (!b) return null
            return (
              <div
                key={s.id}
                className={`rehearsal k-${s.kind}${outLoop(s.bar0) ? ' out' : ''}`}
                style={{ left: b.x0 + (displayLoop && displayLoop.a === s.bar0 ? 16 : 0), top: layout.rehearsalY }}
              >
                {s.label}
              </div>
            )
          })}

        {/* Live drag-select A-B preview */}
        {layout &&
          dragLoop &&
          (() => {
            const a = layout.bars.find((b) => b.bar === dragLoop.a)
            const b = layout.bars.find((bar) => bar.bar === dragLoop.b - 1)
            if (!a || !b) return null
            return (
              <div
                className="drag-loop-preview"
                style={{
                  left: a.x0,
                  width: Math.max(4, b.x1 - a.x0),
                  top: layout.lineTop - 8,
                  height: layout.staffBottom - layout.lineTop + 16,
                }}
              />
            )
          })()}

        {/* Active A / B loop boundary markers */}
        {layout &&
          displayLoop &&
          (() => {
            const a = layout.bars.find((b) => b.bar === displayLoop.a)
            const b = layout.bars.find((bar) => bar.bar === displayLoop.b - 1)
            return (
              <>
                {a && (
                  <div
                    className="loop-mark"
                    style={{
                      left: a.x0,
                      top: layout.lineTop - 14,
                      height: layout.staffBottom - layout.lineTop + 22,
                    }}
                  >
                    <span>A</span>
                  </div>
                )}
                {b && (
                  <div
                    className="loop-mark"
                    style={{
                      left: b.x1,
                      top: layout.lineTop - 14,
                      height: layout.staffBottom - layout.lineTop + 22,
                    }}
                  >
                    <span>B</span>
                  </div>
                )}
              </>
            )
          })()}

        <div
          ref={cursorRef}
          className="score-cursor"
          style={{
            top: layout ? layout.staffTop - 10 : 0,
            height: layout ? layout.staffBottom - layout.staffTop + 24 : 0,
          }}
        />
        <StaffLivePreviewLayer controller={liveCtrl} />
      </div>
      <div className="score-fade left" />
      <div className="score-fade right" />
    </div>
  )
})

export default ScoreView
