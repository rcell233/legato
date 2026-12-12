import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import {
  ArrowDownUp,
  AudioWaveform,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  FileText,
  FolderInput,
  LayoutGrid,
  List,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Star,
  TriangleAlert,
  X,
  Zap,
} from 'lucide-react'
import { api } from '../api/client'
import { useJobs } from '../api/jobs'
import type { RepertoireStatus, ScanLibraryResponse, SongCounts, SongDTO } from '../api/types'
import { presetShortLabel, writtenKey } from '../data/library'
import { Cover, DiffMeter, SourceTag } from '../components/ui'
import { Select } from '../components/Select'
import { fmtTime } from '../lib/util'
import { preloadVerovioWorker } from '../lib/verovio'
import { useSettings } from '../state'
import '../styles/library.css'

let libraryIdlePreheated = false

const PAGE_SIZE_OPTIONS = [30, 50, 100] as const
type PageSize = (typeof PAGE_SIZE_OPTIONS)[number]
const DEFAULT_PAGE_SIZE: PageSize = 50

type StatusFilter =
  | 'all'
  | 'ready'
  | 'in_queue'
  | 'pending'
  | 'processing'
  | 'queued'
  | 'failed'
  | 'starred'
type SourceFilter = 'all' | 'vocal' | 'inst'
type SortMode = 'recent' | 'added' | 'title' | 'artist' | 'diff' | 'bpm'
type ViewMode = 'list' | 'grid'

const VALID_STATUSES = new Set<StatusFilter>([
  'all',
  'ready',
  'in_queue',
  'pending',
  'processing',
  'queued',
  'failed',
  'starred',
])
const VALID_SORTS = new Set<SortMode>(['recent', 'added', 'title', 'artist', 'diff', 'bpm'])

const PREFS_STORAGE_KEY = 'legato:library:prefs'
const SESSION_STATE_KEY = 'legato:library:view-state'
const SCROLL_STORAGE_KEY = 'legato:library:scroll'

const REP_STATUS_LABEL: Record<RepertoireStatus, string> = {
  queued: '想练',
  learning: '练习中',
  mastered: '已拿下',
}

const SORT_OPTIONS: { value: SortMode; label: string }[] = [
  { value: 'recent', label: '默认排序' },
  { value: 'added', label: '最新入库' },
  { value: 'title', label: '按歌名' },
  { value: 'artist', label: '按艺人' },
  { value: 'diff', label: '按难度' },
  { value: 'bpm', label: '按 BPM' },
]

interface PersistedLibraryState {
  page: number
  pageSize: PageSize
  q: string
  status: StatusFilter
  source: SourceFilter
  genre: string
  maxDiff: number
  bpm: number
  sort: SortMode
  view: ViewMode
}

interface ScanFeedbackState {
  tone: 'ok' | 'warn' | 'error'
  title: string
  detail?: string
  total?: number
  discovered?: number
  added?: number
  updated?: number
  queued?: number
  requeued?: number
}

function normalizePageSize(n: number): PageSize {
  if (n === 30 || n === 50 || n === 100) return n
  return DEFAULT_PAGE_SIZE
}

function normalizeStatus(raw: unknown): StatusFilter {
  return typeof raw === 'string' && VALID_STATUSES.has(raw as StatusFilter)
    ? (raw as StatusFilter)
    : 'all'
}

function normalizeSort(raw: unknown): SortMode {
  return typeof raw === 'string' && VALID_SORTS.has(raw as SortMode)
    ? (raw as SortMode)
    : 'recent'
}

function loadLocalPrefs(): { pageSize: PageSize; view: ViewMode } {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_STORAGE_KEY) || '{}') as {
      pageSize?: number
      view?: string
    }
    return {
      pageSize: normalizePageSize(Number(raw.pageSize)),
      view: raw.view === 'grid' ? 'grid' : 'list',
    }
  } catch {
    return { pageSize: DEFAULT_PAGE_SIZE, view: 'list' }
  }
}

const RECOGNIZED_QUERY_KEYS = ['page', 'pageSize', 'q', 'status', 'source', 'genre', 'diff', 'bpm', 'sort', 'view']

function parseStateFromSearch(
  sp: URLSearchParams,
  fallbackPrefs: { pageSize: PageSize; view: ViewMode },
): PersistedLibraryState {
  const rawPage = parseInt(sp.get('page') || '1', 10)
  const rawSize = parseInt(sp.get('pageSize') || String(fallbackPrefs.pageSize), 10)
  const rawSource = sp.get('source')
  const rawDiff = parseInt(sp.get('diff') || '10', 10)
  const rawBpm = parseInt(sp.get('bpm') || '220', 10)
  const rawView = sp.get('view')

  return {
    page: Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1,
    pageSize: normalizePageSize(rawSize),
    q: sp.get('q') || '',
    status: normalizeStatus(sp.get('status')),
    source: rawSource === 'vocal' || rawSource === 'inst' ? rawSource : 'all',
    genre: sp.get('genre') || 'all',
    maxDiff: Number.isFinite(rawDiff) ? Math.min(10, Math.max(1, rawDiff)) : 10,
    bpm: Number.isFinite(rawBpm) ? Math.min(220, Math.max(60, rawBpm)) : 220,
    sort: normalizeSort(sp.get('sort')),
    view: rawView === 'grid' || rawView === 'list' ? rawView : fallbackPrefs.view,
  }
}

function readInitialState(search: string): PersistedLibraryState {
  const prefs = loadLocalPrefs()
  const sp = new URLSearchParams(search)
  const hasUrlParams = RECOGNIZED_QUERY_KEYS.some((k) => sp.has(k))
  if (hasUrlParams) {
    return parseStateFromSearch(sp, prefs)
  }
  try {
    const saved = sessionStorage.getItem(SESSION_STATE_KEY)
    if (saved) {
      const parsed = JSON.parse(saved) as Partial<PersistedLibraryState>
      return {
        page: typeof parsed.page === 'number' && parsed.page >= 1 ? Math.floor(parsed.page) : 1,
        pageSize: normalizePageSize(Number(parsed.pageSize ?? prefs.pageSize)),
        q: typeof parsed.q === 'string' ? parsed.q : '',
        status: normalizeStatus(parsed.status),
        source: parsed.source === 'vocal' || parsed.source === 'inst' ? parsed.source : 'all',
        genre: typeof parsed.genre === 'string' && parsed.genre ? parsed.genre : 'all',
        maxDiff: typeof parsed.maxDiff === 'number' ? Math.min(10, Math.max(1, parsed.maxDiff)) : 10,
        bpm: typeof parsed.bpm === 'number' ? Math.min(220, Math.max(60, parsed.bpm)) : 220,
        sort: normalizeSort(parsed.sort),
        view: parsed.view === 'grid' || parsed.view === 'list' ? parsed.view : prefs.view,
      }
    }
  } catch {
    // ignore storage parse failure
  }
  return parseStateFromSearch(sp, prefs)
}

function buildSearchParams(st: PersistedLibraryState): URLSearchParams {
  const sp = new URLSearchParams()
  if (st.page > 1) sp.set('page', String(st.page))
  if (st.pageSize !== DEFAULT_PAGE_SIZE) sp.set('pageSize', String(st.pageSize))
  if (st.q.trim()) sp.set('q', st.q.trim())
  if (st.status !== 'all') sp.set('status', st.status)
  if (st.source !== 'all') sp.set('source', st.source)
  if (st.genre !== 'all') sp.set('genre', st.genre)
  if (st.maxDiff < 10) sp.set('diff', String(st.maxDiff))
  if (st.bpm < 220) sp.set('bpm', String(st.bpm))
  if (st.sort !== 'recent') sp.set('sort', st.sort)
  if (st.view !== 'list') sp.set('view', st.view)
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

export default function Library() {
  const nav = useNavigate()
  const loc = useLocation()
  const [, setSearchParams] = useSearchParams()
  const { s, summary, refreshSummary } = useSettings()

  const initRef = useRef<PersistedLibraryState | null>(null)
  if (!initRef.current) {
    initRef.current = readInitialState(loc.search)
  }
  const init = initRef.current

  const [songs, setSongs] = useState<SongDTO[]>([])
  const [genres, setGenres] = useState<string[]>([])
  const [counts, setCounts] = useState<SongCounts | null>(null)
  const [serverPageMeta, setServerPageMeta] = useState<{
    isPaginated: boolean
    total: number
    filteredTotal: number
    totalPages: number
  } | null>(null)

  const [initialLoading, setInitialLoading] = useState(true)
  const [fetching, setFetching] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [scanning, setScanning] = useState(false)
  const [scanFeedback, setScanFeedback] = useState<ScanFeedbackState | null>(null)
  const [uploading, setUploading] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  const [showQueue, setShowQueue] = useState(false)
  const [continueDismissed, setContinueDismissed] = useState(false)
  const [starringIds, setStarringIds] = useState<Record<string, boolean>>({})

  // Filter, sort & pagination state
  const [page, setPage] = useState<number>(init.page)
  const [pageSize, setPageSize] = useState<PageSize>(init.pageSize)
  const [qInput, setQInput] = useState<string>(init.q)
  const [debouncedQ, setDebouncedQ] = useState<string>(init.q.trim())
  const [view, setView] = useState<ViewMode>(init.view)
  const [status, setStatus] = useState<StatusFilter>(init.status)
  const [source, setSource] = useState<SourceFilter>(init.source)
  const [genre, setGenre] = useState<string>(init.genre)
  const [maxDiffInput, setMaxDiffInput] = useState<number>(init.maxDiff)
  const [maxDiff, setMaxDiff] = useState<number>(init.maxDiff)
  const [bpmInput, setBpmInput] = useState<number>(init.bpm)
  const [bpm, setBpm] = useState<number>(init.bpm)
  const [sort, setSort] = useState<SortMode>(init.sort)
  const [jumpInput, setJumpInput] = useState<string>('')

  const searchRef = useRef<HTMLInputElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const listTopRef = useRef<HTMLDivElement>(null)
  const reloadTimer = useRef<number | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const reqSeqRef = useRef(0)
  const hasLoadedOnceRef = useRef(false)
  const prevLocSearchRef = useRef<string>(loc.search)
  const pendingTargetSearchRef = useRef<string | null>(null)

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    window.setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 4200)
  }, [])

  // Debounce search query input and reset to page 1 on change
  useEffect(() => {
    const trimmed = qInput.trim()
    if (trimmed === debouncedQ) return
    const timer = window.setTimeout(() => {
      setDebouncedQ(trimmed)
      setPage(1)
    }, 260)
    return () => window.clearTimeout(timer)
  }, [qInput, debouncedQ])

  // Debounce range sliders so dragging stays silky smooth without spamming requests
  useEffect(() => {
    if (maxDiffInput === maxDiff) return
    const timer = window.setTimeout(() => {
      setMaxDiff(maxDiffInput)
      setPage(1)
    }, 180)
    return () => window.clearTimeout(timer)
  }, [maxDiffInput, maxDiff])

  useEffect(() => {
    if (bpmInput === bpm) return
    const timer = window.setTimeout(() => {
      setBpm(bpmInput)
      setPage(1)
    }, 180)
    return () => window.clearTimeout(timer)
  }, [bpmInput, bpm])

  // 1) URL -> State: only react to genuine external navigation (Back/Forward or explicit /library link)
  useEffect(() => {
    if (loc.search === prevLocSearchRef.current) return
    prevLocSearchRef.current = loc.search
    if (pendingTargetSearchRef.current !== null && loc.search === pendingTargetSearchRef.current) {
      pendingTargetSearchRef.current = null
      return
    }
    pendingTargetSearchRef.current = null
    const prefs = loadLocalPrefs()
    const next = parseStateFromSearch(new URLSearchParams(loc.search), prefs)
    try {
      sessionStorage.setItem(SESSION_STATE_KEY, JSON.stringify(next))
    } catch {
      // ignore storage quota errors
    }
    setPage(next.page)
    setPageSize(next.pageSize)
    setQInput(next.q)
    setDebouncedQ(next.q.trim())
    setStatus(next.status)
    setSource(next.source)
    setGenre(next.genre)
    setMaxDiffInput(next.maxDiff)
    setMaxDiff(next.maxDiff)
    setBpmInput(next.bpm)
    setBpm(next.bpm)
    setSort(next.sort)
    setView(next.view)
  }, [loc.search])

  // 2) State -> URL & Storage: does NOT depend on loc.search so it can never oscillate with Effect 1
  useEffect(() => {
    const snapshot: PersistedLibraryState = {
      page,
      pageSize,
      q: debouncedQ,
      status,
      source,
      genre,
      maxDiff,
      bpm,
      sort,
      view,
    }
    try {
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify({ pageSize, view }))
      sessionStorage.setItem(SESSION_STATE_KEY, JSON.stringify(snapshot))
    } catch {
      // ignore storage quota errors
    }
    const sp = buildSearchParams(snapshot)
    const nextSearch = sp.toString() ? `?${sp.toString()}` : ''
    if (nextSearch !== prevLocSearchRef.current && nextSearch !== pendingTargetSearchRef.current) {
      pendingTargetSearchRef.current = nextSearch
      setSearchParams(sp, { replace: true })
    }
  }, [page, pageSize, debouncedQ, status, source, genre, maxDiff, bpm, sort, view, setSearchParams])

  const load = useCallback(
    async (silent = false) => {
      if (!silent) {
        abortRef.current?.abort()
      }
      const controller = new AbortController()
      if (!silent) {
        abortRef.current = controller
      }
      const reqId = ++reqSeqRef.current

      if (!silent) {
        if (!hasLoadedOnceRef.current) {
          setInitialLoading(true)
        } else {
          setFetching(true)
        }
      }

      try {
        const res = await api.listSongs(
          {
            page,
            pageSize,
            q: debouncedQ || undefined,
            status: status !== 'all' ? status : undefined,
            source: source !== 'all' ? source : undefined,
            trackFilter: source !== 'all' ? source : undefined,
            genre: genre !== 'all' ? genre : undefined,
            maxDiff: maxDiff < 10 ? maxDiff : undefined,
            maxBpm: bpm < 220 ? bpm : undefined,
            allowTranspose: s.allowTranspose,
            sort,
          },
          silent ? undefined : { signal: controller.signal },
        )

        if (reqId !== reqSeqRef.current) return

        const rawSongs = res.songs ?? []
        setSongs(rawSongs)
        if (res.genres && res.genres.length > 0) {
          setGenres(res.genres)
        } else if (!hasLoadedOnceRef.current) {
          setGenres(res.genres ?? [])
        }
        if (res.counts) {
          setCounts(res.counts)
        }

        const hasServerMeta =
          typeof res.page === 'number' ||
          typeof res.totalPages === 'number' ||
          typeof res.filteredTotal === 'number'
        const isServerPaginated =
          res.paginated === true ||
          (res.paginated !== false && hasServerMeta && rawSongs.length <= pageSize)

        if (isServerPaginated) {
          const filteredTotal =
            typeof res.filteredTotal === 'number'
              ? res.filteredTotal
              : typeof res.total === 'number'
                ? res.total
                : rawSongs.length
          const total =
            typeof res.total === 'number'
              ? res.total
              : res.counts?.total ?? filteredTotal
          const totalPages =
            typeof res.totalPages === 'number' && res.totalPages >= 1
              ? res.totalPages
              : Math.max(1, Math.ceil(filteredTotal / pageSize))

          setServerPageMeta({
            isPaginated: true,
            total,
            filteredTotal,
            totalPages,
          })

          if (page > totalPages) {
            setPage(totalPages)
          } else if (typeof res.page === 'number' && res.page >= 1 && res.page !== page && rawSongs.length > 0) {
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
        setError(e instanceof Error ? e.message : '无法连接后端服务')
      } finally {
        if (reqId === reqSeqRef.current) {
          setInitialLoading(false)
          setFetching(false)
        }
      }
    },
    [page, pageSize, debouncedQ, status, source, genre, maxDiff, bpm, s.allowTranspose, sort],
  )

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    return () => {
      abortRef.current?.abort()
    }
  }, [])

  // Low-priority idle preheat of Practice route + Verovio WASM worker once the song list has rendered
  useEffect(() => {
    if (libraryIdlePreheated || initialLoading || songs.length === 0) return
    let idleId: number | null = null
    const timerId = window.setTimeout(() => {
      const run = () => {
        if (libraryIdlePreheated) return
        libraryIdlePreheated = true
        void import('./Practice')
        preloadVerovioWorker()
      }
      if (typeof window.requestIdleCallback === 'function') {
        idleId = window.requestIdleCallback(run, { timeout: 2500 })
      } else {
        run()
      }
    }, 1500)
    return () => {
      window.clearTimeout(timerId)
      if (idleId != null && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId)
      }
    }
  }, [initialLoading, songs.length])

  const scheduleReload = useCallback(() => {
    if (reloadTimer.current != null) window.clearTimeout(reloadTimer.current)
    reloadTimer.current = window.setTimeout(() => {
      reloadTimer.current = null
      void load(true)
      void refreshSummary()
    }, 450)
  }, [load, refreshSummary])

  const jobs = useJobs((ev) => {
    if (ev.type === 'job_done' || ev.type === 'job_error' || ev.type === 'scan_complete') {
      scheduleReload()
    }
  })

  // Keyboard "/" focuses search
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '/' && (e.target as HTMLElement).tagName !== 'INPUT') {
        e.preventDefault()
        searchRef.current?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const isSongFullyReady = (x: SongDTO) =>
    x.status === 'ready' && Boolean(x.hasScore) && Boolean(x.hasMix) && Boolean(x.hasMidi)

  const liveSongs = useMemo(() => {
    return songs.map((song) => {
      const live = jobs.bySong[song.id]
      if (!live) return song
      if (live.status === 'running') {
        return {
          ...song,
          status: isSongFullyReady(song) ? song.status : ('processing' as const),
          progress: live.progress,
          stage: live.label || live.step || '完整识别（转谱 + 伴奏分离）',
        }
      }
      if (live.status === 'failed' && !isSongFullyReady(song)) {
        return { ...song, status: 'failed' as const, error: live.error || song.error }
      }
      return song
    })
  }, [songs, jobs.bySong])

  // Client-side filter/sort fallback when backend returns an unpaginated list
  const clientFilteredList = useMemo(() => {
    if (serverPageMeta?.isPaginated) return liveSongs
    const qLower = debouncedQ.toLowerCase()
    let l = liveSongs.filter((x) => {
      if (
        qLower &&
        !(x.title + ' ' + x.artist + ' ' + (x.album || '') + ' ' + (x.relPath || x.file || '') + ' ' + (x.genre || ''))
          .toLowerCase()
          .includes(qLower)
      ) {
        return false
      }
      const isReady = isSongFullyReady(x)
      if (status === 'ready' && !isReady) return false
      if (status === 'in_queue' && x.status !== 'processing' && x.status !== 'queued') return false
      if (status === 'pending' && isReady) return false
      if (status === 'processing' && x.status !== 'processing') return false
      if (status === 'queued' && x.status !== 'queued') return false
      if (status === 'failed' && x.status !== 'failed') return false
      if (status === 'starred' && !x.inRepertoire) return false
      if (source === 'vocal' && x.melody === 'inst') return false
      if (source === 'inst' && x.melody === 'vocal') return false
      if (genre !== 'all' && x.genre !== genre) return false
      const d = s.allowTranspose ? x.bestKeyDifficulty || x.difficulty : x.difficulty
      if (maxDiff < 10 && isReady && d > maxDiff) return false
      if (bpm < 220 && isReady && x.bpm > 0 && x.bpm > bpm) return false
      return true
    })
    if (sort === 'diff') {
      l = [...l].sort((a, b) => (a.difficulty || 99) - (b.difficulty || 99))
    } else if (sort === 'bpm') {
      l = [...l].sort((a, b) => (a.bpm || 999) - (b.bpm || 999))
    } else if (sort === 'title') {
      l = [...l].sort((a, b) => a.title.localeCompare(b.title, 'zh-Hans-CN'))
    } else if (sort === 'artist') {
      l = [...l].sort((a, b) => (a.artist || '').localeCompare(b.artist || '', 'zh-Hans-CN'))
    }
    return l
  }, [serverPageMeta, liveSongs, debouncedQ, status, source, genre, maxDiff, bpm, sort, s.allowTranspose])

  const filteredTotal = serverPageMeta?.isPaginated ? serverPageMeta.filteredTotal : clientFilteredList.length
  const totalPages = serverPageMeta?.isPaginated
    ? serverPageMeta.totalPages
    : Math.max(1, Math.ceil(filteredTotal / pageSize))
  const safePage = Math.min(Math.max(1, page), totalPages)

  // Clamp page in client-fallback mode if filter shrinks result count (including empty result -> page 1)
  useEffect(() => {
    if (!serverPageMeta?.isPaginated && !initialLoading && page > totalPages) {
      setPage(totalPages)
    }
  }, [serverPageMeta, initialLoading, page, totalPages])

  // Final visible slice: strictly capped to pageSize so DOM never mounts hundreds/thousands of rows
  const pageSongs = useMemo(() => {
    if (serverPageMeta?.isPaginated) {
      return liveSongs.slice(0, pageSize)
    }
    const start = (safePage - 1) * pageSize
    return clientFilteredList.slice(start, start + pageSize)
  }, [serverPageMeta, liveSongs, clientFilteredList, safePage, pageSize])

  const effectiveCounts = counts ?? (summary.counts.total > 0 ? summary.counts : null)
  const totalLibraryCount =
    effectiveCounts?.total ??
    serverPageMeta?.total ??
    liveSongs.length
  const readyCount =
    effectiveCounts?.ready ??
    liveSongs.filter((x) => isSongFullyReady(x)).length
  const failedCount =
    effectiveCounts?.failed ??
    liveSongs.filter((x) => x.status === 'failed').length
  const inQueueCount =
    effectiveCounts != null
      ? (effectiveCounts.processing ?? 0) + (effectiveCounts.queued ?? 0)
      : liveSongs.filter((x) => x.status === 'processing' || x.status === 'queued').length

  const rangeStart = filteredTotal === 0 ? 0 : (safePage - 1) * pageSize + 1
  const rangeEnd = filteredTotal === 0 ? 0 : Math.min(filteredTotal, (safePage - 1) * pageSize + pageSongs.length)
  const pageItems = useMemo(() => buildPageItems(safePage, totalPages), [safePage, totalPages])

  const hasActiveFilters =
    Boolean(debouncedQ) ||
    status !== 'all' ||
    source !== 'all' ||
    genre !== 'all' ||
    maxDiff < 10 ||
    bpm < 220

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
      setPage(clamped)
      scrollToListTop()
    },
    [page, totalPages, scrollToListTop],
  )

  const handlePageSizeChange = (nextSize: PageSize) => {
    if (nextSize === pageSize) return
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

  const resetAllFilters = () => {
    setQInput('')
    setDebouncedQ('')
    setStatus('all')
    setSource('all')
    setGenre('all')
    setMaxDiffInput(10)
    setMaxDiff(10)
    setBpmInput(220)
    setBpm(220)
    setPage(1)
  }

  const activeQueue =
    jobs.running.length > 0
      ? jobs.running
      : liveSongs
          .filter((x) => x.status === 'processing')
          .map((x) => ({
            id: 0,
            songId: x.id,
            songTitle: x.title,
            stage: 'full_pipeline',
            status: 'running' as const,
            priority: 0,
            progress: x.progress,
            label: x.stage || '完整识别中',
          }))
  const songMap = useMemo(() => new Map(liveSongs.map((x) => [x.id, x])), [liveSongs])

  const formatScanResult = (res: ScanLibraryResponse): ScanFeedbackState => {
    const total = res.total ?? res.totalSongs ?? res.counts?.total ?? res.scanned
    const discovered = res.discovered ?? res.scanned
    const added = res.added ?? 0
    const updated = res.updated ?? 0
    const queued = res.queued ?? res.queuedJobs ?? res.enqueued
    const requeued = res.requeuedFailed ?? res.requeued

    if (res.mountAvailable === false) {
      return {
        tone: 'warn',
        title: '本地曲库目录暂不可访问，已对库内曲目执行排队检查',
        detail: res.mountError || (res.musicDir ? `请检查音乐目录路径 ${res.musicDir}` : undefined),
        total,
        discovered,
        added,
        updated,
        queued,
        requeued,
      }
    }

    const parts: string[] = []
    if (total != null) parts.push(`曲库共 ${total} 首`)
    if (added > 0) parts.push(`新增 ${added} 首`)
    if (queued != null && queued > 0) parts.push(`排队转谱 ${queued} 首`)
    if (requeued != null && requeued > 0 && requeued !== queued) parts.push(`失败重排 ${requeued} 首`)

    return {
      tone: 'ok',
      title: '本地曲库全量扫描已完成',
      detail: parts.length > 0 ? parts.join(' · ') : '曲库已是最新状态',
      total,
      discovered,
      added,
      updated,
      queued,
      requeued,
    }
  }

  const handleScan = async () => {
    setScanning(true)
    try {
      const res = await api.scanLibrary({
        enqueue: true,
        includeFull: true,
        recursive: true,
        fullRescan: true,
        requeueFailed: true,
      })
      if (res.counts) {
        setCounts(res.counts)
      }
      const fb = formatScanResult(res)
      setScanFeedback(fb)
      showToast(fb.detail ? `${fb.title}：${fb.detail}` : fb.title)
      await Promise.all([load(true), refreshSummary()])
    } catch (e) {
      const errMsg = `扫描失败：${e instanceof Error ? e.message : '未知错误'}`
      setScanFeedback({ tone: 'error', title: errMsg })
      showToast(errMsg)
    } finally {
      setScanning(false)
    }
  }

  const handleUpload = async (file: File) => {
    setUploading(true)
    try {
      const res = await api.uploadSong(file)
      showToast(`已导入《${res.title || res.song?.title || file.name}》，已加入优先转谱队列`)
      await Promise.all([load(true), refreshSummary()])
    } catch (e) {
      showToast(`导入失败：${e instanceof Error ? e.message : '未知错误'}`)
    } finally {
      setUploading(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const handlePrioritize = async (e: React.MouseEvent, x: SongDTO, stage?: 'full_pipeline' | 'score_fast' | 'full_stems') => {
    e.stopPropagation()
    try {
      await api.prioritizeSong(x.id, stage ?? 'full_pipeline')
      showToast(`已优先排队完整识别（转谱 + 伴奏分离）：《${x.title}》`)
      scheduleReload()
    } catch (err) {
      showToast(`操作失败：${err instanceof Error ? err.message : '未知错误'}`)
    }
  }

  const handleToggleStar = async (e: React.MouseEvent, x: SongDTO) => {
    e.stopPropagation()
    if (starringIds[x.id]) return
    const nextInRep = !x.inRepertoire
    setStarringIds((prev) => ({ ...prev, [x.id]: true }))
    setSongs((prev) =>
      prev.map((item) =>
        item.id === x.id
          ? {
              ...item,
              inRepertoire: nextInRep,
              repertoireStatus: nextInRep ? item.repertoireStatus || 'queued' : item.repertoireStatus,
            }
          : item,
      ),
    )
    try {
      const res = await api.setSongRepertoire(x.id, { inRepertoire: nextInRep })
      setSongs((prev) =>
        prev.map((item) =>
          item.id === x.id
            ? {
                ...item,
                inRepertoire: res.inRepertoire,
                repertoireStatus: res.repertoireStatus,
                repertoireAddedAt: res.repertoireAddedAt,
              }
            : item,
        ),
      )
      showToast(
        res.inRepertoire
          ? res.queuedFullStemsJobId
            ? `已加入「我的练曲」：《${x.title}》（后台自动准备伴奏）`
            : `已加入「我的练曲」：《${x.title}》`
          : `已移出「我的练曲」：《${x.title}》`,
      )
      void refreshSummary()
    } catch (err) {
      setSongs((prev) => prev.map((item) => (item.id === x.id ? x : item)))
      showToast(`收藏操作失败：${err instanceof Error ? err.message : '未知错误'}`)
    } finally {
      setStarringIds((prev) => ({ ...prev, [x.id]: false }))
    }
  }

  const restoredScrollRef = useRef(false)

  // Restore saved scroll position once the initial page of songs renders
  useEffect(() => {
    if (initialLoading || restoredScrollRef.current) return
    restoredScrollRef.current = true
    try {
      const raw = sessionStorage.getItem(SCROLL_STORAGE_KEY)
      if (!raw) return
      const savedTop = Number(raw)
      if (!Number.isFinite(savedTop) || savedTop <= 0) return
      sessionStorage.removeItem(SCROLL_STORAGE_KEY)
      requestAnimationFrame(() => {
        const mainEl = document.querySelector('main.main')
        if (mainEl) mainEl.scrollTop = savedTop
      })
    } catch {
      // ignore storage errors
    }
  }, [initialLoading])

  const getLiveReturnUrl = useCallback(() => {
    const liveSnapshot: PersistedLibraryState = {
      page,
      pageSize,
      q: qInput.trim(),
      status,
      source,
      genre,
      maxDiff: maxDiffInput,
      bpm: bpmInput,
      sort,
      view,
    }
    try {
      sessionStorage.setItem(SESSION_STATE_KEY, JSON.stringify(liveSnapshot))
      const mainEl = document.querySelector('main.main')
      if (mainEl && mainEl.scrollTop > 0) {
        sessionStorage.setItem(SCROLL_STORAGE_KEY, String(Math.round(mainEl.scrollTop)))
      } else {
        sessionStorage.removeItem(SCROLL_STORAGE_KEY)
      }
    } catch {
      // ignore storage errors
    }
    const qs = buildSearchParams(liveSnapshot).toString()
    return qs ? `/library?${qs}` : '/library'
  }, [page, pageSize, qInput, status, source, genre, maxDiffInput, bpmInput, sort, view])

  const openSong = (x: SongDTO) => {
    if (isSongFullyReady(x)) {
      nav(`/songs/${encodeURIComponent(x.id)}`, { state: { from: getLiveReturnUrl() } })
    }
  }

  const continueItem = !continueDismissed ? summary.continueItem : null
  const isQueueTabActive =
    status === 'in_queue' || status === 'pending' || status === 'processing' || status === 'queued'

  return (
    <div className="page fade-in">
      <div className="page-bar">
        <h1 className="page-bar-title">曲库</h1>
        <div className="subnav-tabs" role="tablist" aria-label="曲库视图">
          <Link to="/library" className="subnav-tab active" role="tab" aria-selected="true">
            全部曲目
          </Link>
          <Link to="/library/segments" className="subnav-tab" role="tab" aria-selected="false">
            精选乐段
          </Link>
        </div>
        <span className="spacer" />
        <div className="row">
          <button
            className="btn lib-rescan-btn"
            onClick={handleScan}
            disabled={scanning}
            title={`重新全量扫描本地曲库目录 (${s.wslPath || './music'}) 并自动将未就绪/失败曲目加入转谱队列`}
          >
            <RefreshCw size={14} className={scanning ? 'spin' : ''} />
            {scanning ? '全量扫描中…' : '重新扫描曲库'}
          </button>
          <button className="btn primary" onClick={() => fileRef.current?.click()} disabled={uploading}>
            <FolderInput size={15} />
            {uploading ? '上传中…' : '导入'}
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="audio/*,.flac,.mp3,.wav,.m4a,.aac,.ogg,.opus,.ape,.wma,.aiff,.alac"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0]
              if (f) void handleUpload(f)
            }}
          />
        </div>
      </div>

      {/* Structured Full-Rescan Progress & Result Banner */}
      {(scanning || scanFeedback) && (
        <div
          className={`lib-scan-banner card ${
            scanFeedback?.tone === 'error'
              ? 'is-error'
              : scanFeedback?.tone === 'warn'
                ? 'is-warn'
                : ''
          }`}
          role="status"
        >
          <span className="lib-scan-icon">
            {scanning ? (
              <RefreshCw size={15} className="spin" />
            ) : scanFeedback?.tone === 'ok' ? (
              <CheckCircle2 size={15} />
            ) : (
              <TriangleAlert size={15} />
            )}
          </span>
          <div className="lib-scan-body">
            {scanning ? (
              <>
                <span className="lib-scan-title">正在全量扫描本地曲库目录并排队未转谱曲目…</span>
                <span className="faint" style={{ fontSize: 12 }}>
                  正在递归遍历 <code>{s.wslPath || './music'}</code> 下全部子目录音频文件
                </span>
              </>
            ) : scanFeedback ? (
              <>
                <span className="lib-scan-title">{scanFeedback.title}</span>
                {scanFeedback.tone === 'warn' && scanFeedback.detail && (
                  <span className="faint" style={{ fontSize: 12 }}>{scanFeedback.detail}</span>
                )}
                {scanFeedback.tone !== 'error' && (
                  <span className="lib-scan-metrics num">
                    {scanFeedback.total != null && (
                      <span className="lib-scan-pill">
                        总曲目 <b>{scanFeedback.total}</b> 首
                      </span>
                    )}
                    {scanFeedback.discovered != null && scanFeedback.discovered !== scanFeedback.total && (
                      <span className="lib-scan-pill">
                        发现音频 <b>{scanFeedback.discovered}</b>
                      </span>
                    )}
                    <span className={`lib-scan-pill ${(scanFeedback.added ?? 0) > 0 ? 'good' : ''}`}>
                      新增 <b>+{scanFeedback.added ?? 0}</b> 首
                    </span>
                    {(scanFeedback.updated ?? 0) > 0 && (
                      <span className="lib-scan-pill">
                        更新 <b>{scanFeedback.updated}</b> 首
                      </span>
                    )}
                    {scanFeedback.queued != null && (
                      <span className={`lib-scan-pill ${scanFeedback.queued > 0 ? 'accent' : ''}`}>
                        排队转谱 <b>{scanFeedback.queued}</b> 首
                      </span>
                    )}
                    {scanFeedback.requeued != null &&
                      scanFeedback.requeued > 0 &&
                      scanFeedback.requeued !== scanFeedback.queued && (
                        <span className="lib-scan-pill accent">
                          失败重排 <b>{scanFeedback.requeued}</b> 首
                        </span>
                      )}
                  </span>
                )}
              </>
            ) : null}
          </div>
          {!scanning && (
            <button
              className="btn icon ghost sm"
              onClick={() => setScanFeedback(null)}
              title="关闭扫描提示"
              aria-label="关闭扫描提示"
            >
              <X size={14} />
            </button>
          )}
        </div>
      )}

      {toast && !scanFeedback && (
        <div className="toast-inline card" role="status">
          {toast}
        </div>
      )}

      {error && (
        <div className="card" style={{ padding: '14px 18px', marginBottom: 16, borderColor: 'var(--bad)' }}>
          <div className="row" style={{ gap: 10 }}>
            <TriangleAlert size={16} style={{ color: 'var(--bad)' }} />
            <span>加载曲库失败：{error}</span>
            <span className="spacer" />
            <button className="btn sm" onClick={() => void load()}>重试</button>
          </div>
        </div>
      )}

      {/* 一条工具栏：搜索 + 全部筛选 + 排序/视图 */}
      <div ref={listTopRef} className="toolbar">
        <div className="toolbar-filters">
        <label className="search lib-search-wrap tb-search">
          <Search size={15} />
          <input
            ref={searchRef}
            placeholder="搜索歌曲、艺人、专辑、路径…"
            value={qInput}
            onChange={(e) => setQInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                const trimmed = qInput.trim()
                if (trimmed !== debouncedQ) {
                  setDebouncedQ(trimmed)
                  setPage(1)
                }
              } else if (e.key === 'Escape' && qInput) {
                setQInput('')
                setDebouncedQ('')
                setPage(1)
              }
            }}
          />
          {qInput ? (
            <button
              type="button"
              className="lib-search-clear"
              title="清空搜索"
              aria-label="清空搜索"
              onClick={(e) => {
                e.preventDefault()
                setQInput('')
                setDebouncedQ('')
                setPage(1)
                searchRef.current?.focus()
              }}
            >
              <X size={11} />
            </button>
          ) : (
            <span className="kbd">/</span>
          )}
        </label>
        <Select
          label="状态"
          value={isQueueTabActive ? 'in_queue' : status}
          onChange={(v) => {
            setStatus(v as typeof status)
            setPage(1)
          }}
          options={[
            { value: 'all', label: '全部', hint: totalLibraryCount || undefined },
            { value: 'ready', label: '可练习', hint: readyCount || undefined },
            { value: 'in_queue', label: '转谱队列', hint: inQueueCount || undefined },
            ...(failedCount > 0 || status === 'failed' ? [{ value: 'failed', label: '待重试', hint: failedCount || undefined }] : []),
          ]}
        />
        <Select
          label="旋律"
          value={source}
          onChange={(v) => {
            setSource(v as typeof source)
            setPage(1)
          }}
          options={[
            { value: 'all', label: '全部' },
            { value: 'vocal', label: '人声' },
            { value: 'inst', label: '器乐' },
          ]}
        />
        {genres.length > 0 && (
          <Select
            label="风格"
            value={genre}
            onChange={(v) => {
              setGenre(v)
              setPage(1)
            }}
            options={[{ value: 'all', label: '全部' }, ...genres.map((g) => ({ value: g, label: g }))]}
          />
        )}
        <div className="filter-range">
          <span className="faint">难度 ≤</span>
          <input
            type="range"
            className="range"
            min={1}
            max={10}
            value={maxDiffInput}
            onChange={(e) => setMaxDiffInput(+e.target.value)}
            style={{ ['--p' as never]: `${((maxDiffInput - 1) / 9) * 100}%` }}
          />
          <span className="num tb-val">{maxDiffInput}</span>
        </div>
        <div className="filter-range">
          <span className="faint">BPM ≤</span>
          <input
            type="range"
            className="range"
            min={60}
            max={220}
            value={bpmInput}
            onChange={(e) => setBpmInput(+e.target.value)}
            style={{ ['--p' as never]: `${((bpmInput - 60) / 160) * 100}%` }}
          />
          <span className="num tb-val">{bpmInput >= 220 ? '不限' : bpmInput}</span>
        </div>
        </div>
        <div className="toolbar-display">
        <Select
          icon={<ArrowDownUp size={13} />}
          title="排序方式"
          value={sort}
          align="end"
          onChange={(v) => {
            setSort(normalizeSort(v))
            setPage(1)
          }}
          options={SORT_OPTIONS}
        />
        <div className="seg">
          <button className={view === 'list' ? 'on' : ''} onClick={() => setView('list')} title="列表视图" aria-label="列表视图">
            <List size={14} />
          </button>
          <button className={view === 'grid' ? 'on' : ''} onClick={() => setView('grid')} title="封面视图" aria-label="封面视图">
            <LayoutGrid size={14} />
          </button>
        </div>
        </div>
      </div>

      {!initialLoading && (
        <div className="result-line num">
          <span>
            共 <strong>{filteredTotal}</strong> 首
          </span>
          {hasActiveFilters && totalLibraryCount > filteredTotal && <span className="faint">（全库 {totalLibraryCount} 首）</span>}
          <span className="faint">
            · 已识别 {readyCount}
            {inQueueCount > 0 && ` · 后台识别中 ${inQueueCount}`}
            {failedCount > 0 && ` · 待重试 ${failedCount}`}
          </span>
          {hasActiveFilters && (
            <button className="result-reset" onClick={resetAllFilters} title="清空搜索与筛选条件">
              <RotateCcw size={11} />清除筛选
            </button>
          )}
          {fetching && (
            <span className="lib-fetching-tag">
              <Loader2 size={12} className="spin" />更新中…
            </span>
          )}
        </div>
      )}

      {initialLoading ? (
        <div className="card" style={{ padding: 48, textAlign: 'center' }}>
          <div className="practice-loading"><span className="shimmer" />正在加载曲库…</div>
        </div>
      ) : pageSongs.length === 0 ? (
        <div className="card" style={{ padding: 48, textAlign: 'center', display: 'grid', gap: 12, justifyItems: 'center' }}>
          <div className="display" style={{ fontSize: 22 }}>
            {totalLibraryCount === 0 && !hasActiveFilters ? '曲库还是空的' : '没有符合当前筛选条件的曲目'}
          </div>
          <div className="muted" style={{ fontSize: 13 }}>
            {totalLibraryCount === 0 && !hasActiveFilters
              ? '点击右上角「重新扫描曲库」遍历本地曲库目录，或手动导入音频文件。'
              : '尝试放宽难度 / BPM 上限、切换状态标签或清空搜索词。'}
          </div>
          {totalLibraryCount === 0 && !hasActiveFilters ? (
            <button className="btn primary" onClick={handleScan} disabled={scanning}>
              <RefreshCw size={15} className={scanning ? 'spin' : ''} />立即全量扫描曲库
            </button>
          ) : (
            hasActiveFilters && (
              <button className="btn" onClick={resetAllFilters}>
                <RotateCcw size={14} />清空筛选条件
              </button>
            )
          )}
        </div>
      ) : (
        <>
          <div className={`lib-list-container ${fetching ? 'is-fetching' : ''}`}>
            {view === 'list' ? (
              <div className="table card">
                <div className="tr th lib-tr">
                  <span />
                  <span>歌曲</span>
                  <span>风格</span>
                  <span>旋律</span>
                  <span className="num">BPM</span>
                  <span>
                    记谱调 <span className="faint">({presetShortLabel(s.instrumentPreset)})</span>
                  </span>
                  <span>难度</span>
                  <span>状态</span>
                  <span />
                </div>
                {pageSongs.map((x) => {
                  const isPlayable = isSongFullyReady(x)
                  const liveJob = jobs.bySong[x.id]
                  const diffVal = s.allowTranspose ? x.bestKeyDifficulty || x.difficulty : x.difficulty
                  const starred = Boolean(x.inRepertoire)
                  return (
                    <div key={x.id} className={`tr lib-tr ${!isPlayable ? 'pending' : ''}`} onClick={() => openSong(x)}>
                      <button
                        className={`star-btn ${starred ? 'on' : ''}`}
                        title={starred ? '已加入「我的练曲」（点击移出）' : '加入「我的练曲」'}
                        aria-label={starred ? '移出我的练曲' : '加入我的练曲'}
                        disabled={starringIds[x.id]}
                        onClick={(e) => void handleToggleStar(e, x)}
                      >
                        <Star size={15} fill={starred ? 'currentColor' : 'none'} />
                      </button>
                      <span className="cell-song">
                        <Cover seed={x.file || x.id} hue={x.hue} size={42} title={x.title} coverUrl={x.coverUrl} radius={9} />
                        <span style={{ minWidth: 0 }}>
                          <span className="title ellipsis">
                            {x.title}
                            {x.hasLyrics && <FileText size={11} className="faint" style={{ marginLeft: 6, flexShrink: 0 }} />}
                            {(x.hasMix || x.hasStems) && (
                              <span
                                className="tag"
                                style={{ marginLeft: 6, fontSize: 10, padding: '1px 6px' }}
                                title="已备好消音伴奏"
                              >
                                伴奏
                              </span>
                            )}
                          </span>
                          <span className="sub ellipsis">
                            {x.artist}
                            {x.duration > 0 && (
                              <>
                                {' · '}
                                <span className="num">{fmtTime(x.duration)}</span>
                              </>
                            )}
                          </span>
                        </span>
                      </span>
                      <span className="muted ellipsis">{x.genre || '—'}</span>
                      <span>
                        {isPlayable ? <SourceTag m={x.melody} /> : <span className="faint" style={{ fontSize: 12 }}>待识别</span>}
                      </span>
                      <span className="num">{isPlayable && x.bpm ? Math.round(x.bpm) : '—'}</span>
                      <span className="num">
                        {isPlayable ? writtenKey(x, s.instrumentPreset) : <span className="faint">—</span>}
                      </span>
                      <span className="row" style={{ gap: 8 }}>
                        {isPlayable && diffVal > 0 ? (
                          <>
                            <DiffMeter value={diffVal} />
                            <span className="num faint" style={{ fontSize: 12 }}>{diffVal}</span>
                          </>
                        ) : (
                          <span className="faint" style={{ fontSize: 12 }}>—</span>
                        )}
                      </span>
                      <span>
                        {isPlayable ? (
                          liveJob && liveJob.status === 'running' ? (
                            <span className="row faint" style={{ gap: 6, fontSize: 12 }}>
                              <Loader2 size={12} className="spin" />
                              {liveJob.label || '生成伴奏'} {Math.round(liveJob.progress)}%
                            </span>
                          ) : starred ? (
                            <button
                              className={`rep-badge st-${x.repertoireStatus || 'queued'}`}
                              title="查看本曲练习进度"
                              onClick={(e) => {
                                e.stopPropagation()
                                nav(`/songs/${encodeURIComponent(x.id)}?panel=progress`, { state: { from: getLiveReturnUrl() } })
                              }}
                            >
                              {REP_STATUS_LABEL[x.repertoireStatus || 'queued']}
                              {x.sessions > 0 && <span className="num"> · {x.sessions}次</span>}
                            </button>
                          ) : x.sessions > 0 ? (
                            <button
                              className="rep-badge st-muted"
                              title="查看历史练习"
                              onClick={(e) => {
                                e.stopPropagation()
                                nav(`/songs/${encodeURIComponent(x.id)}?panel=progress`, { state: { from: getLiveReturnUrl() } })
                              }}
                            >
                              试吹 {x.sessions} 次
                            </button>
                          ) : (
                            <span className="faint" style={{ fontSize: 12 }}>可练习</span>
                          )
                        ) : x.status === 'processing' ? (
                          <span className="row faint" style={{ gap: 6, fontSize: 12 }}>
                            <Loader2 size={12} className="spin" />
                            {x.stage || '识别中'} {Math.round(x.progress || 0)}%
                          </span>
                        ) : x.status === 'queued' ? (
                          <button
                            className="btn ghost sm"
                            style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                            onClick={(e) => void handlePrioritize(e, x, 'full_pipeline')}
                          >
                            <Zap size={11} />优先识别
                          </button>
                        ) : (
                          <button
                            className="btn ghost sm"
                            style={{ height: 24, padding: '0 8px', fontSize: 12, color: 'var(--bad)' }}
                            title={x.error || '识别失败，点击重新排队'}
                            onClick={(e) => void handlePrioritize(e, x, 'full_pipeline')}
                          >
                            <TriangleAlert size={12} />重试
                          </button>
                        )}
                      </span>
                      <span className="row-actions" style={{ display: 'flex', gap: 4, justifyContent: 'flex-end' }}>
                        {isPlayable && (
                          <>
                            <button
                              className="btn icon sm ghost"
                              title="转谱检视"
                              onClick={(e) => {
                                e.stopPropagation()
                                nav(`/songs/${encodeURIComponent(x.id)}/inspect`, { state: { from: getLiveReturnUrl() } })
                              }}
                            >
                              <AudioWaveform size={13} />
                            </button>
                            <button className="btn icon sm play" title="听谱 / 吹奏">
                              <Play size={13} fill="currentColor" />
                            </button>
                          </>
                        )}
                      </span>
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="grid">
                {pageSongs.map((x) => {
                  const isPlayable = isSongFullyReady(x)
                  const starred = Boolean(x.inRepertoire)
                  return (
                    <div key={x.id} className={`tile ${!isPlayable ? 'pending' : ''}`} onClick={() => openSong(x)}>
                      <div className="tile-cover">
                        <Cover seed={x.file || x.id} hue={x.hue} size="100%" title={x.title} coverUrl={x.coverUrl} radius={16} />
                        <button
                          className={`tile-star ${starred ? 'on' : ''}`}
                          title={starred ? '移出我的练曲' : '加入我的练曲'}
                          onClick={(e) => void handleToggleStar(e, x)}
                        >
                          <Star size={14} fill={starred ? 'currentColor' : 'none'} />
                        </button>
                        {isPlayable && (
                          <button className="tile-play" title="打开乐谱">
                            <Play size={16} fill="currentColor" />
                          </button>
                        )}
                        {x.status === 'processing' && (
                          <div className="tile-progress">
                            <div className="bar"><i style={{ width: `${Math.max(4, x.progress || 0)}%` }} /></div>
                          </div>
                        )}
                      </div>
                      <div className="title ellipsis">{x.title}</div>
                      <div className="sub ellipsis">{x.artist}</div>
                      <div className="row" style={{ gap: 8, marginTop: 8 }}>
                        {isPlayable ? (
                          <>
                            <DiffMeter value={x.difficulty || 1} width={48} />
                            <span className="faint num" style={{ fontSize: 11.5 }}>
                              {x.bpm ? `${Math.round(x.bpm)} BPM` : ''}
                            </span>
                          </>
                        ) : x.status === 'queued' ? (
                          <button
                            className="btn ghost sm"
                            style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                            onClick={(e) => void handlePrioritize(e, x, 'score_fast')}
                          >
                            <Sparkles size={11} />优先转谱
                          </button>
                        ) : (
                          <span className="faint" style={{ fontSize: 11.5 }}>
                            {x.status === 'processing' ? `${Math.round(x.progress || 0)}%` : '失败'}
                          </span>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          {/* Full Bottom Pagination Bar */}
          <nav className="lib-pagination" aria-label="曲库分页导航">
            <div className="lib-page-info num">
              <span>
                显示第 <strong>{rangeStart}–{rangeEnd}</strong> 首 · 共 <strong>{filteredTotal}</strong> 首
              </span>
              <div className="lib-pagesize-group">
                <div className="lib-pagesize-seg" role="group" aria-label="切换每页曲目数">
                  {PAGE_SIZE_OPTIONS.map((sz) => (
                    <button
                      key={sz}
                      type="button"
                      className={`num ${pageSize === sz ? 'on' : ''}`}
                      onClick={() => handlePageSizeChange(sz)}
                    >
                      {sz} 首/页
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="lib-page-nav">
              <button
                type="button"
                className="lib-page-btn nav-edge hide-sm"
                disabled={safePage <= 1}
                onClick={() => goToPage(1)}
                title="首页"
                aria-label="首页"
              >
                <ChevronsLeft size={14} />首页
              </button>
              <button
                type="button"
                className="lib-page-btn nav-edge"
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
                    className={`lib-page-btn num ${item === safePage ? 'active' : ''}`}
                    aria-current={item === safePage ? 'page' : undefined}
                    onClick={() => goToPage(item)}
                  >
                    {item}
                  </button>
                ) : (
                  <span key={item} className="lib-page-ellipsis" aria-hidden="true">
                    …
                  </span>
                ),
              )}

              <button
                type="button"
                className="lib-page-btn nav-edge"
                disabled={safePage >= totalPages}
                onClick={() => goToPage(safePage + 1)}
                title="下一页"
                aria-label="下一页"
              >
                下一页<ChevronRight size={14} />
              </button>
              <button
                type="button"
                className="lib-page-btn nav-edge hide-sm"
                disabled={safePage >= totalPages}
                onClick={() => goToPage(totalPages)}
                title="末页"
                aria-label="末页"
              >
                末页<ChevronsRight size={14} />
              </button>
            </div>

            {totalPages > 1 && (
              <form className="lib-page-jump num" onSubmit={handleJumpSubmit}>
                <span>跳至</span>
                <input
                  type="number"
                  min={1}
                  max={totalPages}
                  className="lib-page-jump-input num"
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
  )
}
