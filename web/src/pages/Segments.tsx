import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router-dom'
import {
  ArrowDownUp,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Headphones,
  Loader2,
  Play,
  RotateCcw,
  Search,
  Square,
  Wind,
  X,
} from 'lucide-react'
import { api } from '../api/client'
import type { SegmentDTO, SegmentLengthMode, SegmentSortMode } from '../api/types'
import { Cover, DiffMeter, MiniRoll, diffColor } from '../components/ui'
import { midiName } from '../lib/theory'
import { useSettings } from '../state'
import { Select } from '../components/Select'
import '../styles/segments.css'

const KINDS = ['Chorus', 'Solo', 'Verse', 'Pre-Chorus', 'Bridge', 'Interlude']
const TAGS = ['快速经过句', '大跳', '长音', '切分密集', '三连音', '高音区', '低音区', 'Swing', '半音进行']

const PAGE_SIZE_OPTIONS = [24, 48] as const
type PageSize = (typeof PAGE_SIZE_OPTIONS)[number]
const DEFAULT_PAGE_SIZE: PageSize = 24
const DEFAULT_LENGTH_MODE: SegmentLengthMode = 'long'
const DEFAULT_SORT: SegmentSortMode = 'recommended'

const LENGTH_OPTIONS: { value: SegmentLengthMode; label: string; range: string }[] = [
  { value: 'long', label: '长连段', range: '12–32 小节' },
  { value: 'standard', label: '标准乐段', range: '8–16 小节' },
  { value: 'short', label: '短句', range: '4–8 小节' },
  { value: 'all', label: '全部', range: '不限长度' },
]

const SORT_OPTIONS: { value: SegmentSortMode; label: string }[] = [
  { value: 'recommended', label: '推荐排序' },
  { value: 'diff_asc', label: '难度从低到高' },
  { value: 'diff_desc', label: '难度从高到低' },
  { value: 'nps_asc', label: '密度从疏到密' },
  { value: 'bars_desc', label: '长度从长到短' },
]

const VALID_LENGTH_MODES = new Set<SegmentLengthMode>(['long', 'standard', 'short', 'all'])
const VALID_SORT_MODES = new Set<SegmentSortMode>(['recommended', 'diff_asc', 'diff_desc', 'nps_asc', 'bars_desc'])

const SEG_STATE_KEY = 'legato:segments:view-state'
const SEG_SCROLL_KEY = 'legato:segments:scroll'
const RECOGNIZED_QUERY_KEYS = [
  'page',
  'pageSize',
  'lengthMode',
  'sort',
  'q',
  'kinds',
  'source',
  'bpmMin',
  'bpmMax',
  'dMin',
  'dMax',
  'tags',
  'fit',
]

interface PersistedSegmentsState {
  page: number
  pageSize: PageSize
  lengthMode: SegmentLengthMode
  sort: SegmentSortMode
  q: string
  kinds: string[]
  source: 'all' | 'vocal' | 'inst'
  bpmMin: number
  bpmMax: number
  dMin: number
  dMax: number
  tags: string[]
  fitOnly: boolean
}

function normalizePageSize(n: number): PageSize {
  return n === 48 ? 48 : DEFAULT_PAGE_SIZE
}

function normalizeLengthMode(raw: unknown): SegmentLengthMode {
  return typeof raw === 'string' && VALID_LENGTH_MODES.has(raw as SegmentLengthMode)
    ? (raw as SegmentLengthMode)
    : DEFAULT_LENGTH_MODE
}

function normalizeSortMode(raw: unknown): SegmentSortMode {
  return typeof raw === 'string' && VALID_SORT_MODES.has(raw as SegmentSortMode)
    ? (raw as SegmentSortMode)
    : DEFAULT_SORT
}

function clampInt(n: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}

function parseSegmentsStateFromSearch(sp: URLSearchParams): PersistedSegmentsState {
  const src = sp.get('source')
  const rawBpmMin = sp.has('bpmMin') ? Number(sp.get('bpmMin')) : 60
  const rawBpmMax = sp.has('bpmMax') ? Number(sp.get('bpmMax')) : 220
  const rawDMin = sp.has('dMin') ? Number(sp.get('dMin')) : 1
  const rawDMax = sp.has('dMax') ? Number(sp.get('dMax')) : 10
  const bpmMin = clampInt(rawBpmMin, 60, 220, 60)
  const bpmMax = Math.max(bpmMin, clampInt(rawBpmMax, 60, 220, 220))
  const dMin = clampInt(rawDMin, 1, 10, 1)
  const dMax = Math.max(dMin, clampInt(rawDMax, 1, 10, 10))
  return {
    page: clampInt(parseInt(sp.get('page') || '1', 10), 1, 9999, 1),
    pageSize: normalizePageSize(parseInt(sp.get('pageSize') || String(DEFAULT_PAGE_SIZE), 10)),
    lengthMode: normalizeLengthMode(sp.get('lengthMode')),
    sort: normalizeSortMode(sp.get('sort')),
    q: sp.get('q') || '',
    kinds: (sp.get('kinds') || '').split(',').filter(Boolean),
    source: src === 'vocal' || src === 'inst' ? src : 'all',
    bpmMin,
    bpmMax,
    dMin,
    dMax,
    tags: (sp.get('tags') || '').split(',').filter(Boolean),
    fitOnly: sp.get('fit') === '1',
  }
}

function readSegmentsInitialState(search: string): PersistedSegmentsState {
  const sp = new URLSearchParams(search)
  const hasUrl = RECOGNIZED_QUERY_KEYS.some((k) => sp.has(k))
  if (hasUrl) {
    return parseSegmentsStateFromSearch(sp)
  }
  try {
    const raw = sessionStorage.getItem(SEG_STATE_KEY)
    if (raw) {
      const p = JSON.parse(raw) as Partial<PersistedSegmentsState>
      const bpmMin = typeof p.bpmMin === 'number' ? clampInt(p.bpmMin, 60, 220, 60) : 60
      const bpmMax = typeof p.bpmMax === 'number' ? Math.max(bpmMin, clampInt(p.bpmMax, 60, 220, 220)) : 220
      const dMin = typeof p.dMin === 'number' ? clampInt(p.dMin, 1, 10, 1) : 1
      const dMax = typeof p.dMax === 'number' ? Math.max(dMin, clampInt(p.dMax, 1, 10, 10)) : 10
      return {
        page: typeof p.page === 'number' ? clampInt(p.page, 1, 9999, 1) : 1,
        pageSize: normalizePageSize(Number(p.pageSize ?? DEFAULT_PAGE_SIZE)),
        lengthMode: normalizeLengthMode(p.lengthMode),
        sort: normalizeSortMode(p.sort),
        q: typeof p.q === 'string' ? p.q : '',
        kinds: Array.isArray(p.kinds) ? p.kinds.filter((x): x is string => typeof x === 'string') : [],
        source: p.source === 'vocal' || p.source === 'inst' ? p.source : 'all',
        bpmMin,
        bpmMax,
        dMin,
        dMax,
        tags: Array.isArray(p.tags) ? p.tags.filter((x): x is string => typeof x === 'string') : [],
        fitOnly: Boolean(p.fitOnly),
      }
    }
  } catch {
    // ignore storage errors
  }
  return {
    page: 1,
    pageSize: DEFAULT_PAGE_SIZE,
    lengthMode: DEFAULT_LENGTH_MODE,
    sort: DEFAULT_SORT,
    q: '',
    kinds: [],
    source: 'all',
    bpmMin: 60,
    bpmMax: 220,
    dMin: 1,
    dMax: 10,
    tags: [],
    fitOnly: false,
  }
}

function buildSegmentsSearchParams(st: PersistedSegmentsState): URLSearchParams {
  const sp = new URLSearchParams()
  if (st.page > 1) sp.set('page', String(st.page))
  if (st.pageSize !== DEFAULT_PAGE_SIZE) sp.set('pageSize', String(st.pageSize))
  if (st.lengthMode !== DEFAULT_LENGTH_MODE) sp.set('lengthMode', st.lengthMode)
  if (st.sort !== DEFAULT_SORT) sp.set('sort', st.sort)
  if (st.q.trim()) sp.set('q', st.q.trim())
  if (st.kinds.length) sp.set('kinds', st.kinds.join(','))
  if (st.source !== 'all') sp.set('source', st.source)
  if (st.bpmMin !== 60) sp.set('bpmMin', String(st.bpmMin))
  if (st.bpmMax !== 220) sp.set('bpmMax', String(st.bpmMax))
  if (st.dMin !== 1) sp.set('dMin', String(st.dMin))
  if (st.dMax !== 10) sp.set('dMax', String(st.dMax))
  if (st.tags.length) sp.set('tags', st.tags.join(','))
  if (st.fitOnly) sp.set('fit', '1')
  return sp
}

function buildPageItems(current: number, total: number): (number | 'ellipsis-left' | 'ellipsis-right')[] {
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => i + 1)
  }
  if (current <= 4) {
    return [1, 2, 3, 4, 5, 'ellipsis-right', total]
  }
  if (current >= total - 3) {
    return [1, 'ellipsis-left', total - 4, total - 3, total - 2, total - 1, total]
  }
  return [1, 'ellipsis-left', current - 1, current, current + 1, 'ellipsis-right', total]
}

function segmentBarCount(g: SegmentDTO): number {
  if (typeof g.barCount === 'number' && g.barCount > 0) return Math.round(g.barCount)
  const b0 = g.bars?.[0] ?? g.bar0 + 1
  const b1 = g.bars?.[1] ?? g.bar1
  return Math.max(1, b1 - b0 + 1)
}

function segmentDurationSec(g: SegmentDTO): number {
  if (typeof g.durationSec === 'number' && Number.isFinite(g.durationSec) && g.durationSec > 0) {
    return g.durationSec
  }
  const span = Math.max(0, (g.tEnd || 0) - (g.tStart || 0))
  if (span > 0) return span
  const bars = segmentBarCount(g)
  return (bars * 4 * 60) / Math.max(40, g.bpm || 120)
}

function segmentNps(g: SegmentDTO): number | null {
  if (typeof g.notesPerSec === 'number' && Number.isFinite(g.notesPerSec) && g.notesPerSec >= 0) {
    return g.notesPerSec
  }
  const dur = segmentDurationSec(g)
  if (typeof g.noteCount === 'number' && g.noteCount > 0 && dur > 0) {
    return g.noteCount / dur
  }
  return null
}

function matchesLengthMode(bars: number, mode: SegmentLengthMode): boolean {
  if (mode === 'all') return true
  if (mode === 'long') return bars >= 12 && bars <= 32
  if (mode === 'standard') return bars >= 8 && bars <= 16
  return bars >= 4 && bars <= 8
}

export default function Segments() {
  const { s } = useSettings()
  const loc = useLocation()
  const [, setSearchParams] = useSearchParams()

  const initRef = useRef<PersistedSegmentsState | null>(null)
  if (!initRef.current) {
    initRef.current = readSegmentsInitialState(loc.search)
  }
  const init = initRef.current

  const [page, setPage] = useState<number>(init.page)
  const [pageSize, setPageSize] = useState<PageSize>(init.pageSize)
  const [lengthMode, setLengthMode] = useState<SegmentLengthMode>(init.lengthMode)
  const [sort, setSort] = useState<SegmentSortMode>(init.sort)
  const [qInput, setQInput] = useState<string>(init.q)
  const [debouncedQ, setDebouncedQ] = useState<string>(init.q.trim())
  const [kinds, setKinds] = useState<string[]>(init.kinds)
  const [source, setSource] = useState<'all' | 'vocal' | 'inst'>(init.source)
  const [bpmMinInput, setBpmMinInput] = useState<number>(init.bpmMin)
  const [bpmMaxInput, setBpmMaxInput] = useState<number>(init.bpmMax)
  const [bpmMin, setBpmMin] = useState<number>(init.bpmMin)
  const [bpmMax, setBpmMax] = useState<number>(init.bpmMax)
  const [dMinInput, setDMinInput] = useState<number>(init.dMin)
  const [dMaxInput, setDMaxInput] = useState<number>(init.dMax)
  const [dMin, setDMin] = useState<number>(init.dMin)
  const [dMax, setDMax] = useState<number>(init.dMax)
  const [tags, setTags] = useState<string[]>(init.tags)
  const [fitOnly, setFitOnly] = useState<boolean>(init.fitOnly)
  const [jumpInput, setJumpInput] = useState<string>('')

  const [segments, setSegments] = useState<SegmentDTO[]>([])
  const [totalSongsReady, setTotalSongsReady] = useState(0)
  const [totalSegments, setTotalSegments] = useState(0)
  const [serverPageMeta, setServerPageMeta] = useState<{
    isPaginated: boolean
    filteredTotal: number
    totalPages: number
  } | null>(null)

  const [initialLoading, setInitialLoading] = useState(true)
  const [fetching, setFetching] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [auditionId, setAuditionId] = useState<string | null>(null)

  const audioRef = useRef<HTMLAudioElement | null>(null)
  const stopTimer = useRef<number | null>(null)
  const listTopRef = useRef<HTMLDivElement | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const reqSeqRef = useRef(0)
  const hasLoadedOnceRef = useRef(false)
  const restoredScrollRef = useRef(false)
  const prevLocSearchRef = useRef<string>(loc.search)
  const pendingTargetSearchRef = useRef<string | null>(null)

  const stopAudition = useCallback(() => {
    if (stopTimer.current != null) {
      window.clearTimeout(stopTimer.current)
      stopTimer.current = null
    }
    if (audioRef.current) {
      audioRef.current.pause()
      audioRef.current = null
    }
    setAuditionId(null)
  }, [])

  useEffect(() => stopAudition, [stopAudition])

  // Debounce search query input and reset to page 1
  useEffect(() => {
    const trimmed = qInput.trim()
    if (trimmed === debouncedQ) return
    const timer = window.setTimeout(() => {
      setDebouncedQ(trimmed)
      setPage(1)
    }, 220)
    return () => window.clearTimeout(timer)
  }, [qInput, debouncedQ])

  // Debounce BPM & Difficulty range sliders and reset to page 1
  useEffect(() => {
    if (bpmMinInput === bpmMin && bpmMaxInput === bpmMax) return
    const timer = window.setTimeout(() => {
      setBpmMin(bpmMinInput)
      setBpmMax(bpmMaxInput)
      setPage(1)
    }, 180)
    return () => window.clearTimeout(timer)
  }, [bpmMinInput, bpmMaxInput, bpmMin, bpmMax])

  useEffect(() => {
    if (dMinInput === dMin && dMaxInput === dMax) return
    const timer = window.setTimeout(() => {
      setDMin(dMinInput)
      setDMax(dMaxInput)
      setPage(1)
    }, 180)
    return () => window.clearTimeout(timer)
  }, [dMinInput, dMaxInput, dMin, dMax])

  // 1) URL -> State: react only to genuine external navigation (Back/Forward)
  useEffect(() => {
    if (loc.search === prevLocSearchRef.current) return
    prevLocSearchRef.current = loc.search
    if (pendingTargetSearchRef.current !== null && loc.search === pendingTargetSearchRef.current) {
      pendingTargetSearchRef.current = null
      return
    }
    pendingTargetSearchRef.current = null
    const next = parseSegmentsStateFromSearch(new URLSearchParams(loc.search))
    try {
      sessionStorage.setItem(SEG_STATE_KEY, JSON.stringify(next))
    } catch {
      // ignore storage errors
    }
    setPage(next.page)
    setPageSize(next.pageSize)
    setLengthMode(next.lengthMode)
    setSort(next.sort)
    setQInput(next.q)
    setDebouncedQ(next.q.trim())
    setKinds(next.kinds)
    setSource(next.source)
    setBpmMinInput(next.bpmMin)
    setBpmMaxInput(next.bpmMax)
    setBpmMin(next.bpmMin)
    setBpmMax(next.bpmMax)
    setDMinInput(next.dMin)
    setDMaxInput(next.dMax)
    setDMin(next.dMin)
    setDMax(next.dMax)
    setTags(next.tags)
    setFitOnly(next.fitOnly)
  }, [loc.search])

  // 2) State -> URL & sessionStorage (independent of loc.search to prevent loops)
  useEffect(() => {
    const snap: PersistedSegmentsState = {
      page,
      pageSize,
      lengthMode,
      sort,
      q: debouncedQ,
      kinds,
      source,
      bpmMin,
      bpmMax,
      dMin,
      dMax,
      tags,
      fitOnly,
    }
    try {
      sessionStorage.setItem(SEG_STATE_KEY, JSON.stringify(snap))
    } catch {
      // ignore storage errors
    }
    const nextSp = buildSegmentsSearchParams(snap)
    const nextSearch = nextSp.toString() ? `?${nextSp.toString()}` : ''
    if (nextSearch !== prevLocSearchRef.current && nextSearch !== pendingTargetSearchRef.current) {
      pendingTargetSearchRef.current = nextSearch
      setSearchParams(nextSp, { replace: true })
    }
  }, [page, pageSize, lengthMode, sort, debouncedQ, kinds, source, bpmMin, bpmMax, dMin, dMax, tags, fitOnly, setSearchParams])

  // Restore saved scroll position once initial data finishes rendering
  useEffect(() => {
    if (initialLoading || restoredScrollRef.current) return
    restoredScrollRef.current = true
    try {
      const raw = sessionStorage.getItem(SEG_SCROLL_KEY)
      if (!raw) return
      const savedTop = Number(raw)
      if (!Number.isFinite(savedTop) || savedTop <= 0) return
      sessionStorage.removeItem(SEG_SCROLL_KEY)
      requestAnimationFrame(() => {
        const mainEl = document.querySelector('main.main')
        if (mainEl) mainEl.scrollTop = savedTop
      })
    } catch {
      // ignore storage errors
    }
  }, [initialLoading])

  const loadSegments = useCallback(async () => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const reqId = ++reqSeqRef.current

    if (!hasLoadedOnceRef.current) {
      setInitialLoading(true)
    } else {
      setFetching(true)
    }

    try {
      const res = await api.listSegments(
        {
          curated: 1,
          page,
          pageSize,
          lengthMode,
          sort,
          q: debouncedQ || undefined,
          kinds: kinds.length ? kinds : undefined,
          source: source === 'all' ? undefined : source,
          bpmMin,
          bpmMax,
          dMin,
          dMax,
          tags: tags.length ? tags : undefined,
          instrument: s.instrumentPreset,
          allowTranspose: s.allowTranspose,
          fitOnly: fitOnly || undefined,
        },
        { signal: controller.signal },
      )

      if (reqId !== reqSeqRef.current) return

      const raw = res.segments ?? []
      setSegments(raw)
      setTotalSongsReady(res.totalSongsReady ?? 0)
      setTotalSegments(res.totalSegments ?? raw.length)

      const hasServerMeta =
        typeof res.page === 'number' ||
        typeof res.totalPages === 'number' ||
        typeof res.filteredTotal === 'number'
      const isServerPaginated =
        res.paginated === true ||
        (res.paginated !== false && hasServerMeta && raw.length <= pageSize)

      if (isServerPaginated) {
        const filteredTotal =
          typeof res.filteredTotal === 'number'
            ? res.filteredTotal
            : typeof res.totalSegments === 'number'
              ? res.totalSegments
              : raw.length
        const totalPages =
          typeof res.totalPages === 'number' && res.totalPages >= 1
            ? res.totalPages
            : Math.max(1, Math.ceil(filteredTotal / pageSize))

        setServerPageMeta({
          isPaginated: true,
          filteredTotal,
          totalPages,
        })

        if (page > totalPages) {
          setPage(totalPages)
        } else if (typeof res.page === 'number' && res.page >= 1 && res.page !== page && raw.length > 0) {
          setPage(res.page)
        }
      } else {
        setServerPageMeta(null)
      }

      hasLoadedOnceRef.current = true
      setError(null)
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return
      if (reqId !== reqSeqRef.current) return
      setError(e instanceof Error ? e.message : '加载精选乐段失败')
    } finally {
      if (reqId === reqSeqRef.current) {
        setInitialLoading(false)
        setFetching(false)
      }
    }
  }, [
    page,
    pageSize,
    lengthMode,
    sort,
    debouncedQ,
    kinds,
    source,
    bpmMin,
    bpmMax,
    dMin,
    dMax,
    tags,
    fitOnly,
    s.instrumentPreset,
    s.allowTranspose,
  ])

  useEffect(() => {
    void loadSegments()
  }, [loadSegments])

  useEffect(() => {
    return () => {
      abortRef.current?.abort()
    }
  }, [])

  // Client-side filter/sort/slice fallback if backend has not yet returned paginated metadata
  const clientFallbackList = useMemo(() => {
    if (serverPageMeta?.isPaginated) return segments
    let list = segments.filter((g) => matchesLengthMode(segmentBarCount(g), lengthMode))
    if (sort === 'diff_asc') {
      list = [...list].sort((a, b) => (a.difficulty || 0) - (b.difficulty || 0))
    } else if (sort === 'diff_desc') {
      list = [...list].sort((a, b) => (b.difficulty || 0) - (a.difficulty || 0))
    } else if (sort === 'nps_asc') {
      list = [...list].sort((a, b) => (segmentNps(a) ?? 99) - (segmentNps(b) ?? 99))
    } else if (sort === 'bars_desc') {
      list = [...list].sort((a, b) => segmentBarCount(b) - segmentBarCount(a))
    }
    return list
  }, [serverPageMeta, segments, lengthMode, sort])

  const filteredTotal = serverPageMeta?.isPaginated ? serverPageMeta.filteredTotal : clientFallbackList.length
  const totalPages = serverPageMeta?.isPaginated
    ? serverPageMeta.totalPages
    : Math.max(1, Math.ceil(filteredTotal / pageSize))
  const safePage = Math.min(Math.max(1, page), totalPages)

  useEffect(() => {
    if (!serverPageMeta?.isPaginated && !initialLoading && page > totalPages) {
      setPage(totalPages)
    }
  }, [serverPageMeta, initialLoading, page, totalPages])

  // Strict DOM cap: never render more than pageSize cards at once
  const pageSegments = useMemo(() => {
    if (serverPageMeta?.isPaginated) {
      return segments.slice(0, pageSize)
    }
    const start = (safePage - 1) * pageSize
    return clientFallbackList.slice(start, start + pageSize)
  }, [serverPageMeta, segments, clientFallbackList, safePage, pageSize])

  const rangeStart = filteredTotal === 0 ? 0 : (safePage - 1) * pageSize + 1
  const rangeEnd = filteredTotal === 0 ? 0 : Math.min(filteredTotal, (safePage - 1) * pageSize + pageSegments.length)
  const pageItems = useMemo(() => buildPageItems(safePage, totalPages), [safePage, totalPages])

  const currentFromUrl = useMemo(() => {
    const qs = buildSegmentsSearchParams({
      page: safePage,
      pageSize,
      lengthMode,
      sort,
      q: debouncedQ,
      kinds,
      source,
      bpmMin,
      bpmMax,
      dMin,
      dMax,
      tags,
      fitOnly,
    }).toString()
    return qs ? `/library/segments?${qs}` : '/library/segments'
  }, [safePage, pageSize, lengthMode, sort, debouncedQ, kinds, source, bpmMin, bpmMax, dMin, dMax, tags, fitOnly])

  const saveSegmentsScroll = () => {
    try {
      const mainEl = document.querySelector('main.main')
      if (mainEl && mainEl.scrollTop > 0) {
        sessionStorage.setItem(SEG_SCROLL_KEY, String(Math.round(mainEl.scrollTop)))
      } else {
        sessionStorage.removeItem(SEG_SCROLL_KEY)
      }
    } catch {
      // ignore storage errors
    }
  }

  const scrollToListTop = useCallback(() => {
    const mainEl = document.querySelector('main.main')
    if (mainEl && listTopRef.current) {
      const mainRect = mainEl.getBoundingClientRect()
      const targetRect = listTopRef.current.getBoundingClientRect()
      const targetScrollTop = mainEl.scrollTop + (targetRect.top - mainRect.top) - 16
      if (mainEl.scrollTop > targetScrollTop + 40) {
        mainEl.scrollTo({ top: Math.max(0, targetScrollTop), behavior: 'smooth' })
      }
    }
  }, [])

  const goToPage = useCallback(
    (nextPage: number) => {
      const clamped = Math.min(Math.max(1, Math.floor(nextPage)), totalPages)
      if (clamped === page) return
      stopAudition()
      setPage(clamped)
      scrollToListTop()
    },
    [page, totalPages, scrollToListTop, stopAudition],
  )

  const handlePageSizeChange = (nextSize: PageSize) => {
    if (nextSize === pageSize) return
    stopAudition()
    setPageSize(nextSize)
    setPage(1)
    scrollToListTop()
  }

  const handleJumpSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const parsed = parseInt(jumpInput.trim(), 10)
    if (!Number.isFinite(parsed)) return
    goToPage(parsed)
    setJumpInput('')
  }

  const toggleFilterItem = (arr: string[], v: string, set: (x: string[]) => void) => {
    set(arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v])
    setPage(1)
  }

  const hasActiveFilters =
    Boolean(debouncedQ) ||
    lengthMode !== DEFAULT_LENGTH_MODE ||
    sort !== DEFAULT_SORT ||
    kinds.length > 0 ||
    source !== 'all' ||
    bpmMin !== 60 ||
    bpmMax !== 220 ||
    dMin !== 1 ||
    dMax !== 10 ||
    tags.length > 0 ||
    fitOnly

  const resetAllFilters = () => {
    setQInput('')
    setDebouncedQ('')
    setLengthMode(DEFAULT_LENGTH_MODE)
    setSort(DEFAULT_SORT)
    setKinds([])
    setSource('all')
    setBpmMinInput(60)
    setBpmMaxInput(220)
    setBpmMin(60)
    setBpmMax(220)
    setDMinInput(1)
    setDMaxInput(10)
    setDMin(1)
    setDMax(10)
    setTags([])
    setFitOnly(false)
    setPage(1)
  }

  const toggleAudition = (g: SegmentDTO) => {
    if (auditionId === g.id) {
      stopAudition()
      return
    }
    stopAudition()
    const audio = new Audio(`/media/${encodeURIComponent(g.songId)}/original`)
    audioRef.current = audio
    setAuditionId(g.id)
    audio.addEventListener('loadedmetadata', () => {
      audio.currentTime = Math.max(0, g.tStart || 0)
      audio.play().catch(() => setAuditionId(null))
      const durMs = Math.max(2000, Math.min(30000, segmentDurationSec(g) * 1000))
      stopTimer.current = window.setTimeout(stopAudition, durMs)
    })
    audio.addEventListener('error', () => setAuditionId(null))
    audio.addEventListener('ended', () => setAuditionId(null))
  }

  const badgeCount = filteredTotal > 0 ? filteredTotal : totalSegments

  return (
    <div className="page fade-in">
      <div className="page-bar">
        <h1 className="page-bar-title">精选乐段</h1>
        <div className="subnav-tabs" role="tablist" aria-label="曲库视图">
          <Link to="/library" className="subnav-tab" role="tab" aria-selected="false">
            全部曲目
          </Link>
          <Link to="/library/segments" className="subnav-tab active" role="tab" aria-selected="true">
            精选乐段
          </Link>
        </div>
      </div>

      <div className="seg-layout">
        <aside className="filter-panel card">
          <div className="seg-fp-head">
            <span className="fp-panel-title">搜索与筛选</span>
            {hasActiveFilters && (
              <button type="button" className="seg-reset-link" onClick={resetAllFilters}>
                <RotateCcw size={11} />清除全部
              </button>
            )}
          </div>
          <label className="search seg-search-wrap panel-search">
            <Search size={15} />
            <input
              placeholder="搜索 Solo、副歌、歌名或艺人…"
              value={qInput}
              onChange={(e) => setQInput(e.target.value)}
            />
            {qInput && (
              <button
                type="button"
                className="seg-search-clear"
                aria-label="清空搜索"
                onClick={() => {
                  setQInput('')
                  setDebouncedQ('')
                  setPage(1)
                }}
              >
                <X size={12} />
              </button>
            )}
          </label>
          <div className="fp-group">
            <div className="fp-title">乐段长度</div>
            <div className="seg-length-list" role="radiogroup" aria-label="乐段长度档位">
              {LENGTH_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={lengthMode === opt.value}
                  className={`seg-length-opt ${lengthMode === opt.value ? 'on' : ''}`}
                  onClick={() => {
                    if (lengthMode !== opt.value) {
                      setLengthMode(opt.value)
                      setPage(1)
                    }
                  }}
                >
                  <span className="seg-length-name">{opt.label}</span>
                  <span className="seg-length-range num">{opt.range}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="fp-group">
            <div className="fp-title">段落类型</div>
            <div className="chips-wrap">
              {KINDS.map((k) => (
                <button
                  key={k}
                  type="button"
                  className={`chip ${kinds.includes(k) ? 'on' : ''}`}
                  onClick={() => toggleFilterItem(kinds, k, setKinds)}
                >
                  {k}
                </button>
              ))}
            </div>
          </div>

          <div className="fp-group">
            <div className="fp-title">旋律来源</div>
            <div className="seg full">
              {([['all', '全部'], ['vocal', '含人声'], ['inst', '纯器乐']] as const).map(([k, l]) => (
                <button
                  key={k}
                  type="button"
                  className={source === k ? 'on' : ''}
                  onClick={() => {
                    if (source !== k) {
                      setSource(k)
                      setPage(1)
                    }
                  }}
                >
                  {l}
                </button>
              ))}
            </div>
          </div>

          <DualRange
            title="速度 BPM"
            min={60}
            max={220}
            lo={bpmMinInput}
            hi={bpmMaxInput}
            setLo={setBpmMinInput}
            setHi={setBpmMaxInput}
          />
          <DualRange
            title="难度"
            min={1}
            max={10}
            lo={dMinInput}
            hi={dMaxInput}
            setLo={setDMinInput}
            setHi={setDMaxInput}
          />

          <div className="fp-group">
            <div className="fp-title">技巧标签</div>
            <div className="chips-wrap">
              {TAGS.map((t) => (
                <button
                  key={t}
                  type="button"
                  className={`chip ${tags.includes(t) ? 'on' : ''}`}
                  onClick={() => toggleFilterItem(tags, t, setTags)}
                >
                  {t}
                </button>
              ))}
            </div>
          </div>

          <div className="fp-group">
            <label className="switch-row">
              <span>
                <Wind size={14} style={{ verticalAlign: -2, marginRight: 6 }} />
                仅看适配音域
              </span>
              <button
                type="button"
                className={`switch ${fitOnly ? 'on' : ''}`}
                onClick={() => {
                  setFitOnly((v) => !v)
                  setPage(1)
                }}
                aria-pressed={fitOnly}
              >
                <i />
              </button>
            </label>
          </div>
        </aside>

        <div className="seg-main-col" ref={listTopRef}>
          {error && (
            <div className="card" style={{ padding: 20, marginBottom: 16, borderColor: 'var(--bad)' }}>
              {error}
            </div>
          )}

          {!initialLoading && (
            <div className="seg-meta-bar">
              <div className="seg-meta-summary num">
                {filteredTotal > 0 ? (
                  <span>
                    显示第 <strong>{rangeStart}–{rangeEnd}</strong> 段 · 共 <strong>{filteredTotal}</strong> 段
                  </span>
                ) : (
                  <span>共 <strong>0</strong> 段匹配</span>
                )}
                {fetching && (
                  <span className="seg-fetching-tag">
                    <Loader2 size={12} className="spin" />更新中…
                  </span>
                )}
              </div>

              <div className="seg-meta-controls">
                <Select
                  icon={<ArrowDownUp size={13} />}
                  title="排序方式"
                  value={sort}
                  align="end"
                  onChange={(v) => {
                    setSort(normalizeSortMode(v))
                    setPage(1)
                  }}
                  options={SORT_OPTIONS}
                />

              </div>
            </div>
          )}

          {initialLoading ? (
            <div className="card" style={{ padding: 48 }}>
              <div className="practice-loading">
                <span className="shimmer" />正在检索精选乐段…
              </div>
            </div>
          ) : pageSegments.length === 0 ? (
            <div className="card" style={{ padding: 48, textAlign: 'center', display: 'grid', gap: 12, justifyItems: 'center' }}>
              <div className="display" style={{ fontSize: 22 }}>没有找到匹配的乐段</div>
              <div className="muted" style={{ fontSize: 13 }}>
                {totalSongsReady === 0
                  ? '请先在曲库中完成至少一首歌曲的转谱。'
                  : '尝试切换乐段长度档位，或放宽速度、难度与技巧标签筛选条件。'}
              </div>
              {totalSongsReady > 0 && (
                <div className="row" style={{ gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
                  {lengthMode !== 'all' && (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => {
                        setLengthMode('all')
                        setPage(1)
                      }}
                    >
                      查看全部长度
                    </button>
                  )}
                  {hasActiveFilters && (
                    <button type="button" className="btn sm ghost" onClick={resetAllFilters}>
                      <RotateCcw size={13} />重置筛选条件
                    </button>
                  )}
                </div>
              )}
            </div>
          ) : (
            <>
              <div className={`seg-list-container ${fetching ? 'is-fetching' : ''}`}>
                <div className="seg-grid">
                  {pageSegments.map((g) => {
                    const playing = auditionId === g.id
                    const b0 = g.bars?.[0] ?? g.bar0 + 1
                    const b1 = g.bars?.[1] ?? g.bar1
                    const barCount = segmentBarCount(g)
                    const durSec = Math.max(1, Math.round(segmentDurationSec(g)))
                    const nps = segmentNps(g)
                    const npsText = nps !== null ? nps.toFixed(1) : '—'
                    const isCombo = g.level === 'combo' || g.label.includes(' + ')
                    const densityTitle =
                      nps !== null && typeof g.peakNotesPerSec === 'number'
                        ? `有效平均 ${nps.toFixed(2)} 音/秒 · 局部峰值 ${g.peakNotesPerSec.toFixed(2)} 音/秒`
                        : undefined

                    return (
                      <div key={g.id} className="segcard card">
                        <div className="row" style={{ gap: 10 }}>
                          <Cover
                            seed={g.song?.file || g.songId}
                            hue={g.song?.hue ?? 35}
                            size={36}
                            title={g.song?.title}
                            coverUrl={g.song?.coverUrl}
                            radius={8}
                          />
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div className="ellipsis" style={{ fontSize: 13.5, fontWeight: 500 }}>
                              {g.song?.title || g.songId}
                            </div>
                            <div className="faint ellipsis" style={{ fontSize: 11.5 }}>
                              {g.song?.artist || ''}
                            </div>
                          </div>
                          <span className={`tag ${g.source === 'inst' ? 'inst' : 'vocal'}`}>
                            <span className="dot" />
                            {g.source === 'vocal' ? '人声' : g.source === 'mixed' ? '混合' : '纯器乐'}
                          </span>
                        </div>

                        <div className="segcard-head-clean">
                          <div className="segcard-title-wrap">
                            <div className="display segcard-label" title={g.label}>
                              {g.label}
                            </div>
                            {isCombo && (
                              <span className="seg-combo-badge" title="相邻乐段自动合并的连贯长连段">
                                连段
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="segcard-len-line num">
                          <span className="segcard-len-pill">
                            {barCount} 小节 · ~{durSec}s
                          </span>
                          <span className="faint">
                            第 {b0}–{b1} 小节
                          </span>
                        </div>

                        {g.previewNotes && g.previewNotes.length > 0 && (
                          <MiniRoll
                            notes={g.previewNotes}
                            width={300}
                            height={36}
                            color={g.source === 'inst' ? 'var(--inst)' : 'var(--vocal)'}
                          />
                        )}

                        <div className="segcard-stats-v2">
                          <div>
                            <span className="faint">难度</span>
                            <span className="row" style={{ gap: 5 }}>
                              <DiffMeter value={g.difficulty} width={40} />
                              <b className="num" style={{ color: diffColor(g.difficulty) }}>
                                {g.difficulty}
                                <span className="segcard-diff-den">/10</span>
                              </b>
                            </span>
                          </div>
                          <div title={densityTitle}>
                            <span className="faint">音符密度</span>
                            <b className="num">{nps !== null ? `${npsText} 音/秒` : '—'}</b>
                          </div>
                          <div>
                            <span className="faint">BPM</span>
                            <b className="num">{Math.round(g.bpm)}</b>
                          </div>
                          <div>
                            <span className="faint">音域</span>
                            <b className="num">
                              {g.low > 0 && g.high > 0 ? `${midiName(g.low)}–${midiName(g.high)}` : '—'}
                            </b>
                          </div>
                        </div>

                        {(g.tags?.length || (!g.fit && s.allowTranspose && g.recommendedTranspose)) ? (
                          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
                            {(g.tags ?? []).slice(0, 4).map((t) => (
                              <span key={t} className="tag">{t}</span>
                            ))}
                            {!g.fit && s.allowTranspose && g.recommendedTranspose ? (
                              <span className="tag accent">
                                建议 {g.recommendedTranspose > 0 ? `+${g.recommendedTranspose}` : g.recommendedTranspose} 半音
                              </span>
                            ) : null}
                          </div>
                        ) : null}

                        <div className="segcard-actions">
                          <button
                            type="button"
                            className={`btn sm ${playing ? 'on' : 'ghost'}`}
                            onClick={() => toggleAudition(g)}
                          >
                            {playing ? <Square size={12} fill="currentColor" /> : <Headphones size={13} />}
                            {playing ? '停止' : '试听'}
                          </button>
                          <Link
                            to={`/songs/${encodeURIComponent(g.songId)}?mode=drill&bar0=${g.bar0}&bar1=${g.bar1}&loop=1&tempo=80`}
                            state={{ from: currentFromUrl }}
                            onClick={saveSegmentsScroll}
                            className="btn sm primary"
                          >
                            <Play size={12} fill="currentColor" />专项练此段
                          </Link>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>

              <nav className="seg-pagination" aria-label="精选乐段分页导航">
                <div className="seg-page-info num">
                  <span>
                    第 <strong>{rangeStart}–{rangeEnd}</strong> 段 · 共 <strong>{filteredTotal}</strong> 段
                  </span>
                  <div className="seg-pagesize-group">
                    <div className="seg-pagesize-seg" role="group" aria-label="切换每页显示乐段数">
                      {PAGE_SIZE_OPTIONS.map((sz) => (
                        <button
                          key={sz}
                          type="button"
                          className={`num ${pageSize === sz ? 'on' : ''}`}
                          onClick={() => handlePageSizeChange(sz)}
                        >
                          {sz} 条/页
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="seg-page-nav">
                  <button
                    type="button"
                    className="seg-page-btn nav-edge hide-sm"
                    disabled={safePage <= 1}
                    onClick={() => goToPage(1)}
                    title="首页"
                    aria-label="首页"
                  >
                    <ChevronsLeft size={14} />首页
                  </button>
                  <button
                    type="button"
                    className="seg-page-btn nav-edge"
                    disabled={safePage <= 1}
                    onClick={() => goToPage(safePage - 1)}
                    title="上一页"
                    aria-label="上一页"
                  >
                    <ChevronLeft size={14} />上一页
                  </button>

                  {pageItems.map((item) =>
                    typeof item === 'number' ? (
                      <button
                        key={item}
                        type="button"
                        className={`seg-page-btn num ${item === safePage ? 'active' : ''}`}
                        aria-current={item === safePage ? 'page' : undefined}
                        onClick={() => goToPage(item)}
                      >
                        {item}
                      </button>
                    ) : (
                      <span key={item} className="seg-page-ellipsis" aria-hidden="true">
                        …
                      </span>
                    ),
                  )}

                  <button
                    type="button"
                    className="seg-page-btn nav-edge"
                    disabled={safePage >= totalPages}
                    onClick={() => goToPage(safePage + 1)}
                    title="下一页"
                    aria-label="下一页"
                  >
                    下一页<ChevronRight size={14} />
                  </button>
                  <button
                    type="button"
                    className="seg-page-btn nav-edge hide-sm"
                    disabled={safePage >= totalPages}
                    onClick={() => goToPage(totalPages)}
                    title="末页"
                    aria-label="末页"
                  >
                    末页<ChevronsRight size={14} />
                  </button>
                </div>

                {totalPages > 1 && (
                  <form className="seg-page-jump num" onSubmit={handleJumpSubmit}>
                    <span>跳至</span>
                    <input
                      type="number"
                      min={1}
                      max={totalPages}
                      className="seg-page-jump-input num"
                      placeholder={String(safePage)}
                      aria-label="输入跳转页码"
                      value={jumpInput}
                      onChange={(e) => setJumpInput(e.target.value)}
                    />
                    <span>/ {totalPages} 页</span>
                    <button type="submit" className="btn sm" disabled={!jumpInput.trim()} style={{ height: 30 }}>
                      跳转
                    </button>
                  </form>
                )}
              </nav>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function DualRange({
  title,
  min,
  max,
  lo,
  hi,
  setLo,
  setHi,
}: {
  title: string
  min: number
  max: number
  lo: number
  hi: number
  setLo: (v: number) => void
  setHi: (v: number) => void
}) {
  const p = (v: number) => ((v - min) / (max - min)) * 100
  return (
    <div className="fp-group">
      <div className="fp-title row" style={{ justifyContent: 'space-between' }}>
        <span>{title}</span>
        <span className="num muted">{lo} – {hi}</span>
      </div>
      <div className="dual">
        <div className="dual-track"><i style={{ left: `${p(lo)}%`, right: `${100 - p(hi)}%` }} /></div>
        <input type="range" min={min} max={max} value={lo} onChange={(e) => setLo(Math.min(+e.target.value, hi))} />
        <input type="range" min={min} max={max} value={hi} onChange={(e) => setHi(Math.max(+e.target.value, lo))} />
      </div>
    </div>
  )
}
