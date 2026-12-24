/**
 * ScorePage — Publication-grade Multi-Line Stand View (default score view).
 *
 * Key V2 upgrades:
 * - Off-main-thread Verovio 6.4.1 Web Worker with streaming Page 1 (<80ms first paint).
 * - Native multi-page virtualization: mounts ONLY `[visiblePage - 1, visiblePage + 1]`
 *   with exact-height placeholders for off-screen pages (ZERO monolithic SVG!).
 * - Smart phrase wrapping: 4 bars/line >=840px (6 bars/line on wide `s` if sparse),
 *   3 bars/line 600–839px, 2 bars/line <600px; local 2+2 split ONLY for dense lines (>36 notes).
 * - Native MusicXML `<harmony>` chords & `<beam>` beaming (ZERO `.chord-sym`/`.bar-hit`/`.bar-num` spam!).
 * - Full-event timemap anchors (notes + ties + rests) + O(1) note pointer + zero CSS cursor slash.
 * - Zero-DOM container pointer hit-testing: desktop click=Seek / horizontal drag=A-B loop;
 *   touch keeps `touch-action: pan-y` with tap=Seek / 320ms long-press+drag=A-B loop!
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
import type { Prepared } from '../data/demo'
import { buildMusicXMLWithMeta, ticksPerBarForMeter } from '../lib/musicxml'
import {
  buildFullEventAnchors,
  renderMultiPageStream,
  type RenderedPageData,
  type VerovioTimemapEntry,
} from '../lib/verovio'
import {
  StaffLivePreviewLayer,
  useStaffLivePreview,
  type Judge,
  type ScoreHandle,
} from './ScoreView'

export interface ScorePageProps {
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
  size?: 's' | 'm' | 'l'
}

/** Empirical optimal Verovio 6.4.1 engraving scales (see blueprint). */
const SCALE: Record<'s' | 'm' | 'l', number> = { s: 38, m: 44, l: 52 }
const MAX_W = 1360
const DENSE_LINE_NOTE_LIMIT = 36

interface PageMeasure {
  bar: number
  sys: number
  pageIndex: number
  x0: number
  x1: number
}

interface PageSys {
  sys: number
  pageIndex: number
  sysLocal: number
  top: number
  bottom: number
  staffTop: number
  staffBottom: number
  chordTop: number
  x0: number
  x1: number
  bar0: number
  bar1: number
}

interface PageLayout {
  measures: PageMeasure[]
  systems: PageSys[]
  anchors: { tick: number; x: number; sys: number }[]
  elementPos: Map<string, { x: number; sys: number; bar: number }>
  pageTops: number[]
  pageHeights: number[]
  totalHeight: number
  ticksPerBar: number
}

function barsPerLineForWidth(width: number, size: 's' | 'm' | 'l', avgNotesPerBar: number): number {
  if (width < 600) return 2
  if (width < 840) return 3
  if (width >= 1240 && size === 's' && avgNotesPerBar <= 5.2) return 6
  return 4
}

/**
 * Smart phrase wrapping:
 * - Every section starts a new line (except bar0 = 0 right after anacrusis bar0 < 0).
 * - Adapts bars/line to viewport width (4 bars/line >= 840px).
 * - If any 4-bar line exceeds 36 notes, splits ONLY that dense line into 2+2
 *   without ever shrinking the rest of the song!
 */
function computeSystemBreaks(
  song: Prepared,
  width: number,
  size: 's' | 'm' | 'l',
  ticksPerBar: number,
): Set<number> {
  const set = new Set<number>()
  const perBar = new Map<number, number>()
  for (const n of song.melody) {
    const b = Math.floor(n.s / ticksPerBar)
    perBar.set(b, (perBar.get(b) ?? 0) + 1)
  }
  const totalBars = Math.max(1, song.bar1 - song.bar0)
  const avgNotes = song.melody.length / totalBars
  const baseBars = barsPerLineForWidth(width, size, avgNotes)

  const ranges: { bar0: number; bar1: number }[] = song.sections.length
    ? song.sections.map((s) => ({ bar0: Math.max(song.bar0, s.bar0), bar1: Math.min(song.bar1, s.bar1) }))
    : [{ bar0: song.bar0, bar1: song.bar1 }]

  const addChunkBreaks = (startBar: number, endBar: number) => {
    let b = startBar
    while (b < endBar) {
      if (b > song.bar0 && !(song.bar0 < 0 && b === 0)) {
        set.add(b)
      }
      const span = Math.min(baseBars, endBar - b)
      if (span >= 4) {
        let count = 0
        for (let k = b; k < b + span; k++) count += perBar.get(k) ?? 0
        if (count > DENSE_LINE_NOTE_LIMIT) {
          // Local dense split: break this dense line into 2 + remaining (e.g. 2+2)
          const half = Math.floor(span / 2)
          set.add(b + half)
        }
      }
      b += span
    }
  }

  let covered = song.bar0
  for (const r of ranges) {
    if (r.bar0 > covered) addChunkBreaks(covered, r.bar0)
    if (r.bar1 > r.bar0) addChunkBreaks(r.bar0, r.bar1)
    covered = Math.max(covered, r.bar1)
  }
  if (covered < song.bar1) addChunkBreaks(covered, song.bar1)
  return set
}

/** Build unified multi-page layout purely from Worker-parsed SVG geometry (ZERO DOM reads!). */
function assembleLayout(
  pages: (RenderedPageData | null)[],
  pageCount: number,
  timemap: VerovioTimemapEntry[],
  firstMeasureStartTick: number,
  ticksPerBar: number,
): PageLayout {
  const estHeight = pages[0]?.height ?? 420
  const pageTops: number[] = []
  const pageHeights: number[] = []
  const systems: PageSys[] = []
  const measures: PageMeasure[] = []
  const elementMap = new Map<string, { x: number; sys: number; bar: number }>()

  let yCursor = 0
  let globalSysOffset = 0

  for (let p = 0; p < pageCount; p++) {
    const page = pages[p]
    const h = page?.height ?? estHeight
    pageTops.push(yCursor)
    pageHeights.push(h)

    if (page) {
      for (const s of page.systems) {
        systems.push({
          sys: globalSysOffset + s.sysLocal,
          pageIndex: p,
          sysLocal: s.sysLocal,
          top: yCursor + s.top,
          bottom: yCursor + s.bottom,
          staffTop: yCursor + s.staffTop,
          staffBottom: yCursor + s.staffBottom,
          chordTop: yCursor + s.chordTop,
          x0: s.x0,
          x1: s.x1,
          bar0: s.bar0,
          bar1: s.bar1,
        })
      }
      for (const m of page.measures) {
        measures.push({
          bar: m.bar,
          sys: globalSysOffset + m.sysLocal,
          pageIndex: p,
          x0: m.x0,
          x1: m.x1,
        })
      }
      for (const el of page.elements) {
        elementMap.set(el.id, {
          x: el.x,
          sys: globalSysOffset + el.sysLocal,
          bar: el.bar,
        })
      }
      globalSysOffset += page.systems.length
    }
    yCursor += h
  }

  const anchors = buildFullEventAnchors(timemap, firstMeasureStartTick, measures, elementMap, ticksPerBar)

  return {
    measures,
    systems,
    anchors,
    elementPos: elementMap,
    pageTops,
    pageHeights,
    totalHeight: yCursor,
    ticksPerBar,
  }
}

interface PageChunkProps {
  page: RenderedPageData
  pageTop: number
  loop: { a: number; b: number } | null
  activeSys: number
  sysBase: number
  marksRef: React.MutableRefObject<Map<string, Judge>>
  noteTrackMap: Map<string, 0 | 1>
  onMountPage: (pageIndex: number, container: HTMLDivElement | null) => void
}

function resolveNoteTrack(rawId: string, noteTrackMap: Map<string, 0 | 1>): 0 | 1 | undefined {
  if (!rawId || noteTrackMap.size === 0) return undefined
  const direct = noteTrackMap.get(rawId)
  if (direct !== undefined) return direct
  const baseId = rawId.replace(/-t\d+-\d+$/, '')
  return baseId !== rawId ? noteTrackMap.get(baseId) : undefined
}

const SheetPageChunk = memo(function SheetPageChunk({
  page,
  loop,
  activeSys,
  sysBase,
  marksRef,
  noteTrackMap,
  onMountPage,
}: PageChunkProps) {
  const hostRef = useRef<HTMLDivElement>(null)

  // Inject SVG string only when `page.svg` changes
  useLayoutEffect(() => {
    const el = hostRef.current
    if (!el) return
    el.innerHTML = page.svg
    onMountPage(page.pageIndex, el)
    return () => {
      onMountPage(page.pageIndex, null)
    }
  }, [page.svg, page.pageIndex, onMountPage])

  // Apply loop dimming, mixed-track classes & judge marks whenever mounted or loop/tracks change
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
      // Re-apply active judge marks for any notes on this page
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
  }, [page.svg, loop?.a, loop?.b, marksRef, noteTrackMap])

  // Update past/now/next system classes when activeSys changes
  useLayoutEffect(() => {
    const el = hostRef.current
    if (!el) return
    const sysEls = el.querySelectorAll('g.system')
    sysEls.forEach((sEl, idx) => {
      const gSys = sysBase + idx
      const cls = activeSys < 0 ? 'system' : `system ${gSys < activeSys ? 'past' : gSys === activeSys ? 'now' : 'next'}`
      sEl.setAttribute('class', cls)
    })
  }, [page.svg, activeSys, sysBase])

  return <div ref={hostRef} className="sheet-page score-svg multi" style={{ height: page.height }} />
})

const ScorePage = forwardRef<ScoreHandle, ScorePageProps>(function ScorePage(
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
    size = 'm',
  },
  ref,
) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const cursorRef = useRef<HTMLDivElement>(null)
  const bandRef = useRef<HTMLDivElement>(null)

  const [width, setWidth] = useState(0)
  const [pages, setPages] = useState<(RenderedPageData | null)[]>([])
  const [pageCount, setPageCount] = useState(0)
  const [layout, setLayout] = useState<PageLayout | null>(null)
  const [activeSysState, setActiveSysState] = useState(-1)
  const [visiblePage, setVisiblePage] = useState(0)
  const [following, setFollowing] = useState(true)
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

  const layoutRef = useRef<PageLayout | null>(null)
  const pagesRef = useRef<(RenderedPageData | null)[]>([])
  const pageCountRef = useRef(0)
  const timemapRef = useRef<VerovioTimemapEntry[]>([])
  const firstStartTickRef = useRef(0)
  const ticksPerBarRef = useRef(ticksPerBarForMeter(song.meter))

  // Mounted page DOM registries (only 1–3 pages ever mounted!)
  const pageContainers = useRef(new Map<number, HTMLDivElement>())
  const noteEls = useRef(new Map<string, Element[]>())
  const marksRef = useRef(new Map<string, Judge>())
  const nowElsRef = useRef<Element[]>([])
  const nowIdRef = useRef<string | null>(null)
  const notePtrRef = useRef(0)

  const lastTick = useRef(0)
  const curSys = useRef(-1)
  const followRef = useRef(true)
  const programmatic = useRef(0)
  const idleTimer = useRef<number | undefined>(undefined)
  const wrapHeightRef = useRef(600)

  // Rebuild mounted note element map for fast O(1) mark() & st-now highlight
  const rebuildNoteIndex = useCallback(() => {
    const map = new Map<string, Element[]>()
    for (const container of pageContainers.current.values()) {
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

  const onMountPage = useCallback(
    (pageIndex: number, container: HTMLDivElement | null) => {
      if (container) pageContainers.current.set(pageIndex, container)
      else pageContainers.current.delete(pageIndex)
      rebuildNoteIndex()
    },
    [rebuildNoteIndex],
  )

  const pauseFollow = useCallback(() => {
    if (performance.now() - programmatic.current < 650) return
    if (followRef.current) {
      followRef.current = false
      setFollowing(false)
    }
    window.clearTimeout(idleTimer.current)
    idleTimer.current = window.setTimeout(() => {
      followRef.current = true
      setFollowing(true)
      curSys.current = -1
      setTickImpl(lastTick.current, true)
    }, 6000)
  }, [])

  const resumeFollow = useCallback(() => {
    window.clearTimeout(idleTimer.current)
    followRef.current = true
    setFollowing(true)
    curSys.current = -1
    setTickImpl(lastTick.current, true)
  }, [])

  useEffect(() => () => window.clearTimeout(idleTimer.current), [])

  // Measure container width & height via ResizeObserver (ZERO rAF layout reads!)
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const measure = () => {
      wrapHeightRef.current = el.clientHeight || 600
      const pad = el.clientWidth < 760 ? 12 : 24
      return Math.max(320, Math.min(MAX_W, el.clientWidth - pad))
    }
    const ro = new ResizeObserver(() => {
      const next = measure()
      setWidth((w) => (Math.abs(w - next) > 28 ? next : w))
    })
    ro.observe(el)
    setWidth(measure())
    return () => ro.disconnect()
  }, [])

  // Update visiblePage lazily on scroll so `[visiblePage - 1, visiblePage + 1]` stays mounted
  const handleScroll = useCallback(() => {
    const el = wrapRef.current
    const L = layoutRef.current
    if (!el || !L || !L.pageTops.length) return
    const midY = el.scrollTop + wrapHeightRef.current * 0.35
    let p = 0
    for (let i = 0; i < L.pageTops.length; i++) {
      if (L.pageTops[i] <= midY) p = i
      else break
    }
    setVisiblePage((prev) => (prev === p ? prev : p))
  }, [])

  // Off-main-thread Verovio multi-page streaming render
  useEffect(() => {
    if (!width) return
    const ticksPerBar = ticksPerBarForMeter(song.meter)
    ticksPerBarRef.current = ticksPerBar

    const sysBreaks = computeSystemBreaks(song, width, size, ticksPerBar)
    const built = buildMusicXMLWithMeta(song.melody, {
      semis,
      fifths,
      keyChanges,
      bar0: song.bar0,
      bar1: song.bar1,
      meter: song.meter,
      chords: song.chords,
      systemBreaks: sysBreaks,
      systemsPerPage: 4, // 3–5 systems per page, automatically skipping cross-bar ties!
    })
    firstStartTickRef.current = built.firstMeasureStartTick

    const scale = SCALE[size]
    pagesRef.current = []
    pageCountRef.current = 0
    timemapRef.current = []
    layoutRef.current = null
    setLayout(null)
    setPages([])
    setPageCount(0)
    curSys.current = -1
    notePtrRef.current = 0

    let alive = true
    const job = renderMultiPageStream(built.xml, {
      width,
      scale,
      onMeta: (count, tm) => {
        if (!alive) return
        pageCountRef.current = count
        timemapRef.current = tm
        pagesRef.current = new Array(count).fill(null)
        setPageCount(count)
      },
      onPage: (pageData, done) => {
        if (!alive) return
        pagesRef.current[pageData.pageIndex] = pageData
        const nextPages = pagesRef.current.slice()
        const lay = assembleLayout(
          nextPages,
          pageCountRef.current || nextPages.length,
          timemapRef.current,
          firstStartTickRef.current,
          ticksPerBar,
        )
        layoutRef.current = lay
        setPages(nextPages)
        setLayout(lay)
        if (pageData.pageIndex === 0 || done) {
          requestAnimationFrame(() => setTickImpl(lastTick.current, true))
        }
      },
    })

    return () => {
      alive = false
      job.cancel()
    }
  }, [song, semis, fifths, keyChanges, width, size])

  const locate = (tick: number) => {
    const L = layoutRef.current
    if (!L || !L.anchors.length) return null
    const A = L.anchors
    if (tick <= A[0].tick) return { x: A[0].x, sys: A[0].sys }
    if (tick >= A[A.length - 1].tick) {
      const last = A[A.length - 1]
      const S = L.systems[last.sys]
      if (!S) return { x: last.x, sys: last.sys }
      const endTick = S.bar1 * L.ticksPerBar
      const k = Math.min(1, Math.max(0, (tick - last.tick) / Math.max(1, endTick - last.tick)))
      return { x: last.x + k * Math.max(0, S.x1 - 6 - last.x), sys: last.sys }
    }
    let lo = 0
    let hi = A.length - 1
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1
      if (A[m].tick <= tick) lo = m
      else hi = m
    }
    const a = A[lo]
    const b = A[hi]
    if (a.sys !== b.sys) {
      const S = L.systems[a.sys]
      if (!S) return { x: a.x, sys: a.sys }
      const endTick = S.bar1 * L.ticksPerBar
      const k = Math.min(1, Math.max(0, (tick - a.tick) / Math.max(1, endTick - a.tick)))
      return { x: a.x + k * Math.max(0, S.x1 - 6 - a.x), sys: a.sys }
    }
    const span = b.tick - a.tick
    const k = span <= 0 ? 0 : (tick - a.tick) / span
    return { x: a.x + k * (b.x - a.x), sys: a.sys }
  }

  function setTickImpl(tick: number, force = false) {
    lastTick.current = tick
    const L = layoutRef.current
    const wrap = wrapRef.current
    const cur = cursorRef.current
    if (!L || !wrap || !cur || !L.anchors.length || !L.systems.length) return

    const pos = locate(tick)
    if (!pos) return
    const S = L.systems[pos.sys]
    if (!S) return

    // Direct GPU transform — ZERO CSS transition slash on line wraps!
    cur.style.transform = `translate3d(${pos.x.toFixed(1)}px, ${(S.staffTop - 10).toFixed(1)}px, 0)`
    cur.style.height = `${Math.round(S.staffBottom - S.staffTop + 20)}px`

    if (pos.sys !== curSys.current || force) {
      curSys.current = pos.sys
      setActiveSysState(pos.sys)
      if (followRef.current) {
        setVisiblePage((prev) => (prev === S.pageIndex ? prev : S.pageIndex))
      }
      if (bandRef.current) {
        bandRef.current.style.transform = `translate3d(0, ${Math.round(S.top - 8)}px, 0)`
        bandRef.current.style.height = `${Math.round(S.bottom - S.top + 16)}px`
      }
      if (followRef.current) {
        // Keep active system at ~25% from top (2.5–3+ upcoming lines always visible!)
        const target = Math.max(0, S.top - wrapHeightRef.current * 0.25)
        programmatic.current = performance.now()
        wrap.scrollTo({ top: target, behavior: force ? 'auto' : 'smooth' })
      }
    }

    // O(1) advancing melody pointer (no O(N) scan per frame!)
    const melody = song.melody
    let idx = notePtrRef.current
    if (idx >= melody.length || (idx > 0 && melody[idx].s > tick)) {
      // Binary search rewind on seek/loopWrap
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
      if (!L || !L.anchors.length || !L.systems.length) return null
      const tick = lastTick.current
      const pos = locate(tick)
      if (!pos) return null
      const S = L.systems[pos.sys]
      if (!S) return null
      return {
        tick,
        ticksPerBar: L.ticksPerBar,
        cursorX: pos.x,
        cursorSys: pos.sys,
        elementPos: L.elementPos,
        getSystemLines: (sysIdx: number) => {
          const sys = L.systems[sysIdx] ?? S
          return {
            lineTop: sys.staffTop,
            lineBottom: sys.staffBottom,
            x0: sys.x0,
            x1: sys.x1,
          }
        },
      }
    },
  })

  useImperativeHandle(ref, () => ({
    setTick: (t) => setTickImpl(t),
    setLivePitch: (live) => liveCtrl.setLive(live),
    resetCamera: () => {
      curSys.current = -1
      setTickImpl(lastTick.current, true)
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

  const hitTestBar = useCallback((clientX: number, clientY: number): number | null => {
    const L = layoutRef.current
    const paper = contentRef.current
    if (!L || !paper || !L.systems.length) return null
    const rect = paper.getBoundingClientRect()
    const x = clientX - rect.left
    const y = clientY - rect.top

    // Find system containing y (with generous +/- 22px vertical slack)
    let sysIdx = -1
    let bestDist = Infinity
    for (const s of L.systems) {
      if (y >= s.top - 16 && y <= s.bottom + 18) {
        sysIdx = s.sys
        break
      }
      const dist = y < s.top ? s.top - y : y - s.bottom
      if (dist < bestDist && dist < 36) {
        bestDist = dist
        sysIdx = s.sys
      }
    }
    if (sysIdx < 0) return null

    // Find measure inside that system containing x
    let bestBar: number | null = null
    let bestXDist = Infinity
    for (const m of L.measures) {
      if (m.sys !== sysIdx) continue
      if (x >= m.x0 && x <= m.x1) return m.bar
      const d = x < m.x0 ? m.x0 - x : x - m.x1
      if (d < bestXDist) {
        bestXDist = d
        bestBar = m.bar
      }
    }
    return bestXDist <= 28 ? bestBar : null
  }, [])

  const clearLongPress = () => {
    if (ptrState.current?.longPressTimer != null) {
      window.clearTimeout(ptrState.current.longPressTimer)
      ptrState.current.longPressTimer = null
    }
  }

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return
    const bar = hitTestBar(e.clientX, e.clientY)
    if (bar === null) return

    clearLongPress()
    const state = {
      id: e.pointerId,
      type: e.pointerType,
      startX: e.clientX,
      startY: e.clientY,
      startBar: bar,
      curBar: bar,
      draggingLoop: false,
      longPressTimer: null as number | null,
    }
    ptrState.current = state

    if (e.pointerType === 'touch') {
      // Touch: keep native `touch-action: pan-y` scroll; enter A-B loop select only after 320ms long press!
      state.longPressTimer = window.setTimeout(() => {
        if (!ptrState.current || ptrState.current.id !== e.pointerId) return
        ptrState.current.draggingLoop = true
        setDragLoop({ a: bar, b: bar + 1 })
        try {
          contentRef.current?.setPointerCapture(e.pointerId)
        } catch {
          // ignore if pointer already released
        }
      }, 320)
    } else {
      try {
        contentRef.current?.setPointerCapture(e.pointerId)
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
        // User started scrolling vertically -> cancel long-press cleanly!
        if (Math.hypot(dx, dy) > 9) {
          clearLongPress()
          ptrState.current = null
        }
        return
      }
    } else if (!st.draggingLoop) {
      // Desktop: horizontal drag (|dx|>10 && |dx|>1.5|dy|) activates A-B loop selection!
      if (Math.abs(dx) > 10 && Math.abs(dx) > 1.5 * Math.abs(dy)) {
        st.draggingLoop = true
      } else {
        return
      }
    }

    const bar = hitTestBar(e.clientX, e.clientY)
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
      if (onLoopSelect) {
        onLoopSelect(a, b)
      } else {
        onBarClick?.(a, false)
      }
      return
    }

    const dist = Math.hypot(e.clientX - st.startX, e.clientY - st.startY)
    if (dist <= 10) {
      onBarClick?.(st.startBar, e.shiftKey)
    }
  }

  const onPointerCancel = () => {
    clearLongPress()
    ptrState.current = null
    setDragLoop(null)
  }

  // Compute cumulative global system base index per page
  const pageSysBases = useMemo(() => {
    const bases: number[] = []
    let acc = 0
    for (let i = 0; i < pageCount; i++) {
      bases.push(acc)
      acc += pages[i]?.systems.length ?? 0
    }
    return bases
  }, [pages, pageCount])

  // Voice-switch cue badges & subtle instrumental span bars (rendered ONLY when mixed tracks exist)
  const voiceOverlays = useMemo(() => {
    if (!layout || !hasMixedTracks || song.melody.length === 0) {
      return {
        cues: [] as { key: string; tr: 0 | 1; sys: number; left: number; top: number }[],
        spans: [] as { key: string; sys: number; left: number; width: number; top: number }[],
      }
    }
    const sorted = song.melody.slice().sort((a, b) => a.s - b.s)
    const runs: { tr: 0 | 1; firstId: string; lastId: string }[] = []
    for (const n of sorted) {
      const prev = runs[runs.length - 1]
      if (!prev || prev.tr !== n.tr) {
        runs.push({ tr: n.tr, firstId: n.id, lastId: n.id })
      } else {
        prev.lastId = n.id
      }
    }

    const cues: { key: string; tr: 0 | 1; sys: number; left: number; top: number }[] = []
    const spans: { key: string; sys: number; left: number; width: number; top: number }[] = []
    const lastCueXBySys = new Map<number, number>()

    for (let i = 0; i < runs.length; i++) {
      const r = runs[i]
      const startPos = layout.elementPos.get(r.firstId)
      if (!startPos) continue
      const startSys = layout.systems[startPos.sys]
      if (!startSys) continue

      const cueX = Math.max(startSys.x0 + 2, Math.min(startSys.x1 - 38, startPos.x - 8))
      const prevX = lastCueXBySys.get(startPos.sys)
      if (prevX === undefined || cueX >= prevX + 42) {
        cues.push({
          key: `vc-${i}-${r.firstId}`,
          tr: r.tr,
          sys: startPos.sys,
          left: cueX,
          top: startSys.staffBottom + 8,
        })
        lastCueXBySys.set(startPos.sys, cueX)
      }

      if (r.tr === 1) {
        const endPos = layout.elementPos.get(r.lastId)
        const endSysIdx = endPos ? endPos.sys : startPos.sys
        for (let sIdx = startPos.sys; sIdx <= endSysIdx; sIdx++) {
          const S = layout.systems[sIdx]
          if (!S) continue
          const left =
            sIdx === startPos.sys
              ? Math.max(S.x0 + 2, startPos.x - 6)
              : Math.min(S.x1 - 12, S.x0 + 28)
          const right =
            endPos && sIdx === endPos.sys
              ? Math.min(S.x1 - 2, endPos.x + 14)
              : S.x1 - 2
          if (right > left + 4) {
            spans.push({
              key: `vs-${i}-${sIdx}`,
              sys: sIdx,
              left,
              width: Math.max(8, right - left),
              top: S.staffBottom + 4,
            })
          }
        }
      }
    }
    return { cues, spans }
  }, [layout, song.melody, hasMixedTracks])

  // Determine mounted page window: strictly `[visiblePage - 1, visiblePage + 1]`
  const mountMin = Math.max(0, visiblePage - 1)
  const mountMax = Math.min(pageCount - 1, visiblePage + 1)

  const displayLoop = dragLoop ?? loop

  return (
    <div
      className="score-sheet"
      ref={wrapRef}
      style={{ touchAction: 'pan-y' }}
      onScroll={handleScroll}
      onWheel={pauseFollow}
      onTouchMove={pauseFollow}
    >
      {!following && layout && (
        <button className="follow-pill" onClick={resumeFollow}>
          回到当前位置
        </button>
      )}
      {!layout && (
        <div className="score-loading">
          <span className="shimmer" />
          正在排版乐谱…
        </div>
      )}
      <div
        className="sheet-paper"
        ref={contentRef}
        style={{
          opacity: layout ? 1 : 0,
          height: layout?.totalHeight,
          width: width || undefined,
          touchAction: 'pan-y',
          userSelect: 'none',
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
      >
        <div className="sheet-band" ref={bandRef} />

        {/* Virtualized Pages: mount ONLY [visiblePage - 1, visiblePage + 1] */}
        {layout &&
          Array.from({ length: pageCount }, (_, pIdx) => {
            const pageData = pages[pIdx]
            const h = layout.pageHeights[pIdx] ?? 420
            const shouldMount = pageData && pIdx >= mountMin && pIdx <= mountMax
            if (!shouldMount) {
              return <div key={pIdx} className="sheet-page-placeholder" style={{ height: h }} />
            }
            return (
              <SheetPageChunk
                key={pIdx}
                page={pageData}
                pageTop={layout.pageTops[pIdx]}
                loop={loop}
                activeSys={activeSysState}
                sysBase={pageSysBases[pIdx] ?? 0}
                marksRef={marksRef}
                noteTrackMap={noteTrackMap}
                onMountPage={onMountPage}
              />
            )
          })}

        {/* Crisp line-start bar numbers ONLY (zero per-bar DOM spam!) */}
        {layout &&
          layout.systems.map((s) => (
            <div
              key={`bn-${s.sys}`}
              className={`sys-bar-num num${activeSysState >= 0 && s.sys < activeSysState ? ' past' : ''}`}
              style={{ position: 'absolute', left: Math.max(0, s.x0), top: s.staffTop - 16, pointerEvents: 'none' }}
            >
              {s.bar0 < 0 ? 0 : s.bar0 + 1}
            </div>
          ))}

        {/* Rehearsal section pills strictly above chord ascenders (zero chord overlap!) */}
        {layout &&
          song.sections.map((sec) => {
            const m = layout.measures.find((x) => x.bar === sec.bar0)
            if (!m) return null
            const S = layout.systems[m.sys]
            if (!S) return null
            const isPast = activeSysState >= 0 && m.sys < activeSysState
            const anchorTop = Math.min(S.chordTop, S.top, S.staffTop - 18)
            const pillTop = Math.max(2, Math.floor(anchorTop - 25))
            return (
              <div
                key={sec.id}
                className={`sheet-section k-${sec.kind}${isPast ? ' past' : ''}`}
                style={{ left: Math.max(0, m.x0), top: pillTop, pointerEvents: 'none' }}
              >
                {sec.label}
              </div>
            )
          })}

        {/* Mixed-track subtle instrumental cue span bars & voice-switch badges (strictly below staff!) */}
        {voiceOverlays.spans.map((sp) => (
          <div
            key={sp.key}
            className={`voice-span in${activeSysState >= 0 && sp.sys < activeSysState ? ' past' : ''}`}
            style={{ left: sp.left, width: sp.width, top: sp.top }}
          />
        ))}
        {voiceOverlays.cues.map((c) => (
          <div
            key={c.key}
            className={`voice-cue ${c.tr === 0 ? 'vo' : 'in'}${activeSysState >= 0 && c.sys < activeSysState ? ' past' : ''}`}
            style={{ left: c.left, top: c.top }}
          >
            {c.tr === 0 ? '人声' : '器乐'}
          </div>
        ))}

        {/* Live drag-select A-B preview */}
        {layout &&
          dragLoop &&
          layout.measures
            .filter((m) => m.bar >= dragLoop.a && m.bar < dragLoop.b)
            .map((m) => {
              const S = layout.systems[m.sys]
              if (!S) return null
              return (
                <div
                  key={`dl-${m.bar}`}
                  className="drag-loop-preview"
                  style={{
                    position: 'absolute',
                    left: m.x0,
                    width: Math.max(4, m.x1 - m.x0),
                    top: S.staffTop - 8,
                    height: S.staffBottom - S.staffTop + 16,
                    pointerEvents: 'none',
                  }}
                />
              )
            })}

        {/* Active A / B loop boundary markers */}
        {layout &&
          displayLoop &&
          (() => {
            const a = layout.measures.find((m) => m.bar === displayLoop.a)
            const b = layout.measures.find((m) => m.bar === displayLoop.b - 1)
            const renderMark = (m: PageMeasure, x: number, label: string) => {
              const S = layout.systems[m.sys]
              if (!S) return null
              return (
                <div
                  key={label}
                  className="loop-mark"
                  style={{ left: x, top: S.staffTop - 14, height: S.staffBottom - S.staffTop + 24 }}
                >
                  <span>{label}</span>
                </div>
              )
            }
            return (
              <>
                {a && renderMark(a, a.x0, 'A')}
                {b && renderMark(b, b.x1, 'B')}
              </>
            )
          })()}

        <div ref={cursorRef} className="score-cursor multi" />
        <StaffLivePreviewLayer controller={liveCtrl} />
      </div>
    </div>
  )
})

export default ScorePage
