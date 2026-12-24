import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import {
  ArrowLeft,
  AudioWaveform,
  BarChart3,
  Check,
  ChevronDown,
  GalleryHorizontal,
  Headphones,
  Keyboard,
  Loader2,
  Mic2,
  Minus,
  Music2,
  Pause,
  Piano,
  Play,
  Plus,
  Repeat,
  RotateCcw,
  Rows3,
  SkipBack,
  Sparkles,
  Star,
  Timer,
  Undo2,
  Volume2,
  VolumeX,
  Waves,
  Wind,
  X,
  Zap,
} from 'lucide-react'
import { api } from '../api/client'
import { useJobs } from '../api/jobs'
import type {
  CreateSessionPayload,
  RepertoireStatus,
  SongDetailDTO,
  SongProgressDTO,
  TimeMapDTO,
} from '../api/types'
import {
  AudioEngine,
  CURATED_GM_OPTIONS,
  gmProgramLabel,
  isMelodyTrackName,
  isMidiSourceMode,
  preloadSoundFontInBackground,
  SCORE_MELODY_TRACK_KEY,
  TimeMapHelper,
  type AudioEngineState,
  type AudioSourceMode,
  type ScoreMelodyFilter,
} from '../audio'
import {
  MidiInputManager,
  MonitorSynth,
  NoteJudge,
  type BreathCCMode,
  type ExpectedNote,
  type JudgeSessionPayload,
  type JudgeStats,
  type MidiAccessStatus,
  type MidiInputEvent,
  type PracticeMode,
} from '../midi'
import { keyAtBar, prepareScore, resolveWrittenKeyChanges, type PreparedScore } from '../data/score'
import ScoreView, { type ScoreHandle } from '../components/ScoreView'
import ScorePage from '../components/ScorePage'
import RollStrip, { type LiveRollInput, type RollHandle, type UserNote } from '../components/RollStrip'
import ProgressDrawer from '../components/ProgressDrawer'
import { InspectPanel } from './Transcription'
import { Cover } from '../components/ui'
import {
  INSTRUMENT_PRESETS,
  presetById,
  suggestReadingOctave,
} from '../lib/instruments'
import { midiName, parseKey, prettyKey, transposeKey } from '../lib/theory'
import { fmtTime } from '../lib/util'
import { useSettings } from '../state'
import { AcousticSelect, InputSwitch, MicBadge, MicPanel } from '../components/InputPanel'
import { acousticById, notationText, type RecordedInput } from '../input/preferences'
import { micPerformanceTime, micSourceTime } from '../input/clock'
import { useMicrophone } from '../input/useMicrophone'

interface SongMidiTrackPref {
  programOverride?: number | null
  volume?: number
  mute?: boolean
}

interface SongMidiPrefs {
  guideProgram?: number
  tracks?: Record<string, SongMidiTrackPref>
}

function midiPrefsKey(songId: string): string {
  return `legato:midi-prefs:${songId}`
}

function loadSongMidiPrefs(songId: string): SongMidiPrefs {
  try {
    const raw = localStorage.getItem(midiPrefsKey(songId))
    if (!raw) return {}
    const parsed = JSON.parse(raw) as SongMidiPrefs
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function patchSongMidiPrefs(songId: string, updater: (prev: SongMidiPrefs) => SongMidiPrefs): void {
  try {
    const next = updater(loadSongMidiPrefs(songId))
    localStorage.setItem(midiPrefsKey(songId), JSON.stringify(next))
  } catch {
    // ignore storage quota errors
  }
}

const EMPTY_STATS: JudgeStats = {
  hit: 0,
  early: 0,
  late: 0,
  wrong: 0,
  miss: 0,
  extra: 0,
  combo: 0,
  bestCombo: 0,
  totalJudged: 0,
  accuracy: 0,
  meanDeviationMs: 0,
  stdDeviationMs: 0,
  meanSustain: 0,
  recentDevsMs: [],
  enabled: false,
  standby: true,
  userPlayedNotes: 0,
  activePlaySec: 0,
  coverageRatio: 0,
  coveredBars: 0,
  isViableTake: false,
  octaveTolerantHits: 0,
}

interface SavedToast {
  sessionId: string | number
  accuracyPct: number | null
  isAcoustic?: boolean
  inRepertoire: boolean
}

interface AcousticPrompt {
  durationSec: number
  manual?: boolean
}

export default function Practice() {
  const { id } = useParams()
  const loc = useLocation()
  const nav = useNavigate()
  const [searchParams] = useSearchParams()

  const [songDetail, setSongDetail] = useState<SongDetailDTO | null>(null)
  const [score, setScore] = useState<PreparedScore | null>(null)
  const [timeMapDto, setTimeMapDto] = useState<TimeMapDTO | null>(null)
  const [progress, setProgress] = useState<SongProgressDTO | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const activeTab: 'score' | 'inspect' = loc.pathname.endsWith('/inspect') ? 'inspect' : 'score'
  const stateFrom = (loc.state as { from?: string } | null)?.from
  const fromPath = (() => {
    if (stateFrom && stateFrom.startsWith('/')) return stateFrom
    try {
      const saved = sessionStorage.getItem('legato.practice.from')
      if (saved && saved.startsWith('/') && !saved.startsWith('/songs/')) return saved
    } catch {
      // ignore storage errors
    }
    return '/library'
  })()

  useEffect(() => {
    if (stateFrom && stateFrom.startsWith('/') && !stateFrom.startsWith('/songs/')) {
      try {
        sessionStorage.setItem('legato.practice.from', stateFrom)
      } catch {
        // ignore storage errors
      }
    }
  }, [stateFrom])

  const initMode = searchParams.get('mode')
  const initBar0 = searchParams.get('bar0') != null ? Number(searchParams.get('bar0')) : null
  const initBar1 = searchParams.get('bar1') != null ? Number(searchParams.get('bar1')) : null
  const initLoopFlag = searchParams.get('loop') === '1'
  const initTempo = searchParams.get('tempo') != null ? Number(searchParams.get('tempo')) : null
  const initPanel = searchParams.get('panel')

  const loadSongData = useCallback(async (songId: string, silent = false) => {
    if (!silent) {
      setLoading(true)
      setError(null)
    }
    try {
      const [detail, scoreDto, tmDto, progDto] = await Promise.all([
        api.getSong(songId),
        api.getScore(songId),
        api.getTimeMap(songId).catch(() => null),
        api.getSongRepertoire(songId).catch(() => null),
      ])
      setSongDetail(detail)
      setScore(
        prepareScore(
          scoreDto,
          {
            id: detail.id,
            title: detail.title,
            artist: detail.artist,
            duration: detail.duration,
          },
          tmDto,
        ),
      )
      setTimeMapDto(tmDto)
      setProgress(progDto && progDto.song ? progDto : null)
      return detail
    } catch (e) {
      if (!silent) setError(e instanceof Error ? e.message : '无法加载曲谱数据')
      return null
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!id) return
    loadSongData(id)
  }, [id, loadSongData])

  if (!id) {
    return (
      <div className="page">
        <div className="card" style={{ padding: 36 }}>
          <p className="muted">请从曲库选择一首歌开始。</p>
          <Link to="/library" className="btn primary">前往曲库</Link>
        </div>
      </div>
    )
  }

  if (loading) {
    return <div className="practice-loading"><span className="shimmer" />正在载入乐谱与音源…</div>
  }
  if (error || !score || !songDetail) {
    return (
      <div className="page">
        <div className="card" style={{ padding: 36, display: 'grid', gap: 14, justifyItems: 'start' }}>
          <h2 className="section-title">无法打开歌曲工作台</h2>
          <p className="muted" style={{ margin: 0 }}>{error || '该歌曲尚未完成转谱。'}</p>
          <div className="row">
            <button className="btn" onClick={() => nav(fromPath)}>返回</button>
            <Link to="/library" className="btn primary">返回曲库</Link>
          </div>
        </div>
      </div>
    )
  }

  return (
    <SongWorkspaceInner
      key={songDetail.id}
      song={score}
      detail={songDetail}
      setDetail={setSongDetail}
      timeMapDto={timeMapDto}
      progress={progress}
      setProgress={setProgress}
      activeTab={activeTab}
      fromPath={fromPath}
      initDrill={initMode === 'drill' || (initLoopFlag && initBar0 != null && initBar1 != null)}
      initBar0={initBar0}
      initBar1={initBar1}
      initTempo={initTempo}
      initProgressOpen={initPanel === 'progress'}
      onRefreshSong={() => loadSongData(songDetail.id, true)}
    />
  )
}

function SongWorkspaceInner({
  song,
  detail,
  setDetail,
  timeMapDto,
  progress,
  setProgress,
  activeTab,
  fromPath,
  initDrill,
  initBar0,
  initBar1,
  initTempo,
  initProgressOpen,
  onRefreshSong,
}: {
  song: PreparedScore
  detail: SongDetailDTO
  setDetail: React.Dispatch<React.SetStateAction<SongDetailDTO | null>>
  timeMapDto: TimeMapDTO | null
  progress: SongProgressDTO | null
  setProgress: React.Dispatch<React.SetStateAction<SongProgressDTO | null>>
  activeTab: 'score' | 'inspect'
  fromPath: string
  initDrill: boolean
  initBar0: number | null
  initBar1: number | null
  initTempo: number | null
  initProgressOpen: boolean
  onRefreshSong: () => Promise<SongDetailDTO | null>
}) {
  const { s: settings, set: setSettings, setSongOctave, refreshSummary, setMidiConnectedName, input, setInput } = useSettings()
  const usingMic = input.mode === 'mic'
  const usingMidi = input.mode === 'midi'
  const allowOctaveError = usingMic ? input.allowOctaveError : settings.allowOctaveError
  const acoustic = usingMic ? acousticById(input.instrument) : undefined
  const nav = useNavigate()
  const loc = useLocation()

  const ticksPerBeat = Math.max(1, 16 / (song.meter?.[1] || 4))
  const ticksPerBar = song.ticksPerBar || Math.max(4, Math.round((song.meter?.[0] || 4) * ticksPerBeat))

  // Vocal vs Instrumental melody filtering:
  // Vocal-majority songs (vocalRatio >= 0.55) hide instrumental intro/interlude/outro by default!
  const { hasBothTracks, defaultMelodyFilter } = useMemo(() => {
    let vocalCount = 0
    let instCount = 0
    for (const m of song.melody) {
      if (m.tr === 0) vocalCount += 1
      else if (m.tr === 1) instCount += 1
    }
    const both = vocalCount > 0 && instCount > 0
    const vocalRatio = vocalCount + instCount > 0 ? vocalCount / (vocalCount + instCount) : 0
    const def: 'vocal' | 'all' | 'inst' = both && vocalRatio >= 0.55 ? 'vocal' : vocalCount === 0 ? 'inst' : 'all'
    return { hasBothTracks: both, defaultMelodyFilter: def }
  }, [song.melody])

  const [melodyFilter, setMelodyFilter] = useState<ScoreMelodyFilter>(() => defaultMelodyFilter)

  const activeSong = useMemo<PreparedScore>(() => {
    if (!hasBothTracks || melodyFilter === 'all') return song
    const wantTr = melodyFilter === 'vocal' ? 0 : 1
    return {
      ...song,
      melody: song.melody.filter((m) => m.tr === wantTr),
    }
  }, [song, hasBothTracks, melodyFilter])

  const pitches = useMemo(() => activeSong.melody.map((m) => m.p), [activeSong.melody])
  const preset = useMemo(() => {
    const p = presetById(settings.instrumentPreset)
    return acoustic ? { ...p, name: acoustic.name, short: notationText(p.id), low: acoustic.low, high: acoustic.high } : p
  }, [settings.instrumentPreset, acoustic])

  const [transpose, setTranspose] = useState(0)
  const octaveSuggestion = useMemo(
    () => suggestReadingOctave(pitches, preset, transpose),
    [pitches, preset, transpose],
  )
  const savedOctave = settings.perSongOctave?.[detail.id]
  const defaultOctave = useMemo(() => suggestReadingOctave(pitches, preset).octave, [pitches, preset])

  // For physical instruments, the octave written on the page changes the
  // sounding target. It never shifts the backing track.
  const octaveKey = input.instrument + ':' + detail.id
  const saved = usingMic ? input.octaves[octaveKey] : savedOctave
  const readingOctave = saved === -12 || saved === 0 || saved === 12 ? saved : defaultOctave
  const judgeTranspose = transpose + (usingMic ? readingOctave : 0)
  const chooseOctave = (oct: -12 | 0 | 12) => {
    if (usingMic) setInput({ octaves: { ...input.octaves, [octaveKey]: oct } })
    else setSongOctave(detail.id, oct)
  }
  const semis = preset.writtenTranspose + readingOctave + transpose
  const writtenKey = transposeKey(parseKey(song.key || 'C Major'), preset.writtenTranspose + transpose)
  const writtenKeyChanges = useMemo(
    () =>
      resolveWrittenKeyChanges(
        song.keySegments,
        song.key || 'C Major',
        preset.writtenTranspose + transpose,
        song.bar0,
        song.bar1,
      ),
    [song.keySegments, song.key, preset.writtenTranspose, transpose, song.bar0, song.bar1],
  )
  const openingFifths = writtenKeyChanges[0]?.fifths ?? writtenKey.fifths
  const [activeKeyBar, setActiveKeyBar] = useState<number>(() =>
    initDrill && initBar0 != null ? initBar0 : song.bar0,
  )
  const writtenKeyChangesRef = useRef(writtenKeyChanges)
  writtenKeyChangesRef.current = writtenKeyChanges
  const lastActiveKeyBarRef = useRef(activeKeyBar)
  const activeWrittenKey = useMemo(
    () =>
      keyAtBar(writtenKeyChanges, activeKeyBar) ?? {
        bar: song.bar0,
        name: writtenKey.name,
        fifths: writtenKey.fifths,
      },
    [writtenKeyChanges, activeKeyBar, song.bar0, writtenKey.name, writtenKey.fifths],
  )

  // Entry-point contract:
  // Listen (default): full song from bar 1, loopOn=false, countIn=false, metro=false, rate=1.0, source='original', guide=0%
  // Drill (?mode=drill&bar0=X&bar1=Y&loop=1&tempo=T): locked [X,Y], loopOn=true, countIn=true, rate=T/100, source=backing if Phase 2 else original
  const hasBacking = Boolean(detail.hasMix || detail.hasStems)
  const [rate, setRate] = useState(() => {
    if (initTempo && initTempo >= 50 && initTempo <= 150) return Math.round(initTempo) / 100
    return initDrill ? 0.8 : 1.0
  })
  const [source, setSource] = useState<AudioSourceMode>(() => {
    if (activeTab === 'inspect') return 'midi'
    return initDrill ? (hasBacking ? 'backing' : 'midi_backing') : 'original'
  })
  const prevActiveTabRef = useRef(activeTab)
  const [mode, setMode] = useState<PracticeMode>('follow')
  const [loop, setLoop] = useState<{ a: number; b: number } | null>(() => {
    if (initDrill && initBar0 != null && initBar1 != null && initBar1 > initBar0) {
      return {
        a: Math.max(song.bar0, Math.min(song.bar1 - 1, initBar0)),
        b: Math.max(song.bar0 + 1, Math.min(song.bar1, initBar1)),
      }
    }
    return null
  })
  const [loopOn, setLoopOn] = useState(Boolean(initDrill && initBar0 != null && initBar1 != null && initBar1 > initBar0))
  const [countIn, setCountIn] = useState(initDrill)
  const [metro, setMetro] = useState(false)

  // Explicit, honest audio controls (ZERO hidden audio or cryptic dual-memory!)
  const [backingVol, setBackingVol] = useState(85)
  const [leadStemVol, setLeadStemVol] = useState(0)
  const [synthGuideVol, setSynthGuideVol] = useState(0)
  const [steadyTempo, setSteadyTempo] = useState(false)
  const [monitorVol, setMonitorVol] = useState(70)

  // Score view defaults to Multi-line Stand ('page'), RollStrip defaults OFF!
  const [view, setViewState] = useState<'page' | 'line'>(() => {
    const saved = localStorage.getItem('legato.scoreView')
    if (saved === 'page' || saved === 'line') return saved
    return settings.defaultScoreView || 'page'
  })
  const setView = (v: 'page' | 'line') => {
    setViewState(v)
    localStorage.setItem('legato.scoreView', v)
  }
  const [sheetSize, setSheetSize] = useState<'s' | 'm' | 'l'>(() => {
    const saved = localStorage.getItem('legato.sheetSize')
    return saved === 's' || saved === 'm' || saved === 'l' ? saved : 'm'
  })
  const updateSheetSize = (sz: 's' | 'm' | 'l') => {
    setSheetSize(sz)
    localStorage.setItem('legato.sheetSize', sz)
  }
  const [showRollByView, setShowRollByView] = useState<{ page: boolean; line: boolean }>({
    page: false,
    line: true,
  })
  const showRoll = showRollByView[view]
  const toggleShowRoll = () => setShowRollByView((prev) => ({ ...prev, [view]: !prev[view] }))

  // Popovers & Drawers
  const [openPopover, setOpenPopover] = useState<
    null | 'inst' | 'device' | 'speed' | 'backing' | 'transpose' | 'audio' | 'loop-top' | 'loop-bottom'
  >(null)
  const [secDrag, setSecDrag] = useState<{ startIdx: number; endIdx: number } | null>(null)
  const [loopPickAnchor, setLoopPickAnchor] = useState<number | null>(null)
  const [pendingTranspose, setPendingTranspose] = useState<number | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(initProgressOpen)
  const [drawerSessionId, setDrawerSessionId] = useState<string | number | null>(null)
  const [kbTest, setKbTest] = useState(false)
  const [waitingPitch, setWaitingPitch] = useState<number | null>(null)
  const [starring, setStarring] = useState(false)
  const [waitingForStems, setWaitingForStems] = useState(false)
  const [savedToast, setSavedToast] = useState<SavedToast | null>(null)
  const [acousticPrompt, setAcousticPrompt] = useState<AcousticPrompt | null>(null)

  const [engineState, setEngineState] = useState<AudioEngineState | null>(null)
  const [midiStatus, setMidiStatus] = useState<MidiAccessStatus | null>(null)
  const [stats, setStats] = useState<JudgeStats>(EMPTY_STATS)

  // Refs for zero-allocation 60fps rAF
  const scoreRef = useRef<ScoreHandle>(null)
  const rollRef = useRef<RollHandle>(null)
  const userNotes = useRef<UserNote[]>([])
  const liveRollRef = useRef<LiveRollInput>({
    pitch: null,
    breath: 0,
    active: false,
    lastPitch: null,
    releasePerfMs: 0,
  })
  const releaseRafRef = useRef<number | null>(null)
  const showRollRef = useRef(showRoll)
  showRollRef.current = showRoll
  const breath = useRef(0)
  const breathEl = useRef<HTMLDivElement>(null)
  const timeEl = useRef<HTMLSpanElement>(null)
  const barEl = useRef<HTMLSpanElement>(null)
  const playheadEl = useRef<HTMLDivElement>(null)
  const lyricCurEl = useRef<HTMLSpanElement>(null)
  const lyricNextEl = useRef<HTMLSpanElement>(null)
  const lastLyricIdxRef = useRef(-1)
  const sectionsTrackRef = useRef<HTMLDivElement>(null)
  const secDragRef = useRef<{ startIdx: number; endIdx: number; startX: number; active: boolean } | null>(null)
  const secDragCleanupRef = useRef<(() => void) | null>(null)
  const suppressSecClickRef = useRef(false)

  const engineRef = useRef<AudioEngine | null>(null)
  const midiRef = useRef<MidiInputManager | null>(null)
  const monitorRef = useRef<MonitorSynth | null>(null)
  const judgeRef = useRef<NoteJudge | null>(null)
  const performRef = useRef<((ev: MidiInputEvent) => void) | null>(null)
  const inputIdentity = {
    kind: (usingMic ? 'mic' : kbTest ? 'keyboard' : 'midi') as RecordedInput,
    acousticInstrument: acoustic?.id,
    octave: usingMic ? readingOctave : 0,
    preset: preset.id,
  }
  const identityRef = useRef(inputIdentity)
  identityRef.current = inputIdentity
  const takeInputRef = useRef(inputIdentity)

  const loopCountRef = useRef(1)
  const sessionStartRef = useRef<number>(Date.now())
  const tRef = useRef<number>(song.tickToTime((initDrill && initBar0 != null ? initBar0 : song.bar0) * ticksPerBar))
  const lastSavedTakeRef = useRef<JudgeSessionPayload | null>(null)
  const pauseSaveTimerRef = useRef<number | null>(null)
  const toastTimerRef = useRef<number | null>(null)
  const acousticPlaySecRef = useRef(0)
  const playStartWallRef = useRef<number | null>(null)
  const acousticPromptTimerRef = useRef<number | null>(null)

  const activeLoop = loopOn ? loop : null
  const activeLoopRef = useRef(activeLoop)
  activeLoopRef.current = activeLoop
  const tStart = song.tickToTime(song.bar0 * ticksPerBar)
  const tEnd = song.tickToTime(song.bar1 * ticksPerBar)

  const timeMap = useMemo(() => {
    if (timeMapDto && timeMapDto.anchors && timeMapDto.anchors.length >= 2) {
      return TimeMapHelper.fromTimeMapJson(timeMapDto)
    }
    return TimeMapHelper.fromBeats(song.beats, song.firstDownbeatIndex, song.meter)
  }, [timeMapDto, song.beats, song.firstDownbeatIndex, song.meter])

  const expectedNotes = useMemo<ExpectedNote[]>(
    () =>
      activeSong.melody.map((m) => ({
        id: m.id,
        t: m.t,
        te: m.te,
        pitch: m.p,
        s: m.s,
        d: m.d,
        tr: m.tr,
        grace: m.grace,
      })),
    [activeSong.melody],
  )

  const noteById = useMemo(() => new Map(song.melody.map((m) => [m.id, m])), [song.melody])

  // Watch WebSocket jobs for Phase 2 stems completion (auto-switch to backing!)
  const jobs = useJobs(async (ev) => {
    const sid = ev.job?.songId ?? ev.songId ?? ev.song_id
    if (ev.type === 'job_done' && sid === detail.id && (ev.stage === 'full_pipeline' || ev.stage === 'full_stems')) {
      const updated = await onRefreshSong()
      if (updated && (updated.hasMix || updated.hasStems)) {
        const eng = engineRef.current
        if (eng) {
          const curT = eng.getPresentationTime()
          const wasPlaying = eng.isPlayingFast()
          const media = updated.mediaUrls ?? { original: `/media/${encodeURIComponent(updated.id)}/original` }
          await eng.load({
            songId: updated.id,
            duration: song.duration,
            urls: {
              original: media.original || `/media/${encodeURIComponent(updated.id)}/original`,
              backing: media.backing ?? `/media/${encodeURIComponent(updated.id)}/backing`,
              lead: media.lead ?? `/media/${encodeURIComponent(updated.id)}/lead`,
              midi: api.midiUrl(updated.id, { removeMelody: false }),
            },
            hasFullMidi: updated.hasMidi,
            timeMap,
            melody: song.melody.map((m) => ({ t: m.t, te: m.te, pitch: m.p, tr: m.tr, velocity: 0.75 })),
            tracks: song.tracks.length ? song.tracks : undefined,
          })
          eng.seek(curT)
          if (waitingForStems) {
            setSource('backing')
            eng.setSourceMode('backing')
            setWaitingForStems(false)
            setOpenPopover(null)
          }
          if (wasPlaying) {
            await eng.play({ countIn: false })
          }
        }
      }
    }
  })
  const liveJob = jobs.bySong[detail.id]

  const syncUserNotes = useCallback(() => {
    const j = judgeRef.current
    if (!j) return
    userNotes.current = j.getUserNotes()
    setStats(j.getStats())
  }, [])

  const showSavedToast = useCallback((toast: SavedToast) => {
    setSavedToast(toast)
    if (toastTimerRef.current != null) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => {
      setSavedToast((cur) => (cur?.sessionId === toast.sessionId ? null : cur))
    }, 6000)
  }, [])

  const buildSessionPayload = useCallback(
    (take: JudgeSessionPayload, completed: boolean): CreateSessionPayload => {
      const lr = activeLoopRef.current
      const barStart = lr ? lr.a : song.bar0
      const barEnd = lr ? lr.b : song.bar1
      const currentStats = take.stats
      const coveredSecs = song.sections.filter((s) => s.bar1 > barStart && s.bar0 < barEnd)
      const exactSpanMatch =
        coveredSecs.length > 0 &&
        coveredSecs[0].bar0 === barStart &&
        coveredSecs[coveredSecs.length - 1].bar1 === barEnd
      const sectionLabel = exactSpanMatch
        ? coveredSecs.length === 1
          ? coveredSecs[0].label
          : `${coveredSecs[0].label} ~ ${coveredSecs[coveredSecs.length - 1].label}`
        : undefined
      const durationSec = Math.max(10, Math.round(currentStats.activePlaySec || (Date.now() - sessionStartRef.current) / 1000))
      return {
        songId: detail.id,
        startedAt: Math.floor(sessionStartRef.current / 1000),
        endedAt: Math.floor(Date.now() / 1000),
        durationSec,
        barStart,
        barEnd,
        sectionLabel,
        tempoPct: Math.round(take.rate * 100),
        keyOffset: take.transpose - takeInputRef.current.octave,
        instrument: takeInputRef.current.preset,
        source: source === 'midi' || source === 'midi_backing' ? 'midi' : source,
        mode: take.mode,
        strictness: take.strictness,
        guideVolume: source === 'backing' ? Math.max(leadStemVol, synthGuideVol) : synthGuideVol,
        scoreVisible: true,
        completed,
        accuracy: Math.round(currentStats.accuracy * 1000) / 10,
        isAcoustic: false,
        hit: currentStats.hit,
        early: currentStats.early,
        late: currentStats.late,
        wrong: currentStats.wrong,
        miss: currentStats.miss,
        maxCombo: currentStats.bestCombo,
        holdPct: Math.round((currentStats.meanSustain || 0) * 1000) / 10,
        meanDevMs: Math.round(currentStats.meanDeviationMs * 10) / 10,
        stdDevMs: Math.round(currentStats.stdDeviationMs * 10) / 10,
        stats: {
          inputKind: takeInputRef.current.kind,
          acousticInstrument: takeInputRef.current.acousticInstrument,
          readingOctave: takeInputRef.current.octave,
          loops: loopCountRef.current,
          extra: currentStats.extra,
          userPlayedNotes: currentStats.userPlayedNotes,
          octaveTolerantHits: currentStats.octaveTolerantHits,
        },
        notes: take.notes.map((n) => {
          const orig = noteById.get(n.noteId)
          const tickInSixteenths = orig?.s ?? 0
          return {
            noteId: n.noteId,
            bar: Math.floor(tickInSixteenths / ticksPerBar),
            beatPos: (((tickInSixteenths % ticksPerBeat) + ticksPerBeat) % ticksPerBeat) / ticksPerBeat,
            expectedPitch: n.expectedPitch,
            playedPitch: n.playedPitch,
            result: n.verdict,
            deltaMs: n.deltaMs ?? 0,
            holdRatio: n.sustainRatio ?? 1.0,
          }
        }),
      }
    },
    [detail.id, leadStemVol, noteById, preset.id, song.bar0, song.bar1, song.sections, source, synthGuideVol, ticksPerBar, ticksPerBeat],
  )

  const commitBestTakeIfViable = useCallback(
    async (opts?: { completed?: boolean; beacon?: boolean }) => {
      const judge = judgeRef.current
      if (!judge) return
      judge.snapshotBestTake()
      const best = judge.getBestTake()
      if (!best || !best.stats.isViableTake) return
      if (lastSavedTakeRef.current === best) return

      lastSavedTakeRef.current = best
      const body = buildSessionPayload(best, Boolean(opts?.completed))

      if (opts?.beacon && typeof navigator !== 'undefined' && 'sendBeacon' in navigator) {
        const blob = new Blob([JSON.stringify(body)], { type: 'application/json' })
        navigator.sendBeacon('/api/sessions', blob)
        return
      }

      try {
        const res = await api.createSession(body)
        if (res.progress) setProgress(res.progress)
        refreshSummary()
        showSavedToast({
          sessionId: res.sessionId,
          accuracyPct: Math.round(best.stats.accuracy * 100),
          isAcoustic: false,
          inRepertoire: Boolean(detail.inRepertoire),
        })
      } catch {
        // allow retry next opportunity
        lastSavedTakeRef.current = null
      }
    },
    [buildSessionPayload, detail.inRepertoire, refreshSummary, setProgress, showSavedToast],
  )

  const commitBestTakeRef = useRef(commitBestTakeIfViable)
  commitBestTakeRef.current = commitBestTakeIfViable

  const clearActiveInput = useCallback(() => {
    const pitch = liveRollRef.current.pitch
    if (pitch != null) {
      judgeRef.current?.onNoteOff({ type: 'noteoff', pitch, rawPitch: pitch, channel: 1,
        performanceTime: performance.now(), sourceTime: tRef.current, durationSec: 0 })
    }
    liveRollRef.current = { pitch: null, lastPitch: null, active: false, breath: 0, releasePerfMs: 0 }
    breath.current = 0
    scoreRef.current?.setLivePitch(null)
    if (showRollRef.current) rollRef.current?.draw(tRef.current)
  }, [])

  const finishInput = useCallback(() => {
    const judge = judgeRef.current
    if (!judge) return
    clearActiveInput()
    if (judge.getStats().userPlayedNotes > 0 && engineRef.current?.isPlayingFast()) {
      // Begin a fresh listening interval, excluding time already covered by a scored take.
      playStartWallRef.current = Date.now()
    }
    void commitBestTakeRef.current({ completed: false, beacon: document.hidden })
    judge.reset(true)
    judge.setEnabled(false)
    judge.seekTo(tRef.current)
    lastSavedTakeRef.current = null
    loopCountRef.current = 1
    scoreRef.current?.clearMarks()
    setWaitingPitch(null)
    setMode(prev => prev === 'wait' ? 'follow' : prev)
    engineRef.current?.resumeFromWait()
    syncUserNotes()
  }, [clearActiveInput, syncUserNotes])

  const microphone = useMicrophone(() => engineRef.current!.getContext(), (edge, ctx) => {
    const engine = engineRef.current
    if (!engine || !usingMic || activeTab !== 'score') return
    const common = {
      pitch: edge.pitch, rawPitch: edge.pitch, channel: 1,
      performanceTime: micPerformanceTime(edge.time, ctx),
      sourceTime: micSourceTime(edge.time, engine.getClockSnapshot(), input.micLatencyMs),
    }
    performRef.current?.(edge.type === 'noteon'
      ? { ...common, type: 'noteon', velocity: edge.level }
      : { ...common, type: 'noteoff', durationSec: 0 })
  }, finishInput, detail.id + ':' + activeTab)
  const mic = microphone.mic
  const inputId = usingMic ? 'mic:' + input.instrument + ':' + readingOctave : usingMidi && kbTest ? 'keyboard' : input.mode
  const priorInput = useRef(inputId)
  useEffect(() => {
    if (inputId !== priorInput.current) {
      priorInput.current = inputId
      mic.reset()
      finishInput()
    }
    if (!usingMidi) setKbTest(false)
  }, [inputId, usingMidi, mic, finishInput])

  const saveAcousticCheckIn = useCallback(
    async (durationSecOverride?: number) => {
      const dur = Math.max(1, Math.round(durationSecOverride ?? acousticPlaySecRef.current))
      const lr = activeLoopRef.current
      const body: CreateSessionPayload = {
        songId: detail.id,
        startedAt: Math.floor((Date.now() - dur * 1000) / 1000),
        endedAt: Math.floor(Date.now() / 1000),
        durationSec: dur,
        barStart: lr ? lr.a : song.bar0,
        barEnd: lr ? lr.b : song.bar1,
        tempoPct: Math.round(rate * 100),
        keyOffset: transpose,
        instrument: preset.id,
        source: source === 'midi' || source === 'midi_backing' ? 'midi' : source,
        mode: 'follow',
        strictness: settings.strictness,
        guideVolume: source === 'backing' ? Math.max(leadStemVol, synthGuideVol) : synthGuideVol,
        scoreVisible: true,
        completed: true,
        accuracy: null,
        isAcoustic: true,
        stats: { inputKind: 'manual' },
        hit: 0,
        early: 0,
        late: 0,
        wrong: 0,
        miss: 0,
        maxCombo: 0,
        holdPct: 0,
        meanDevMs: 0,
        stdDevMs: 0,
        notes: [],
      }
      setAcousticPrompt(null)
      acousticPlaySecRef.current = 0
      if (playStartWallRef.current != null) playStartWallRef.current = Date.now()
      try {
        const res = await api.createSession(body)
        if (res.progress) setProgress(res.progress)
        refreshSummary()
        showSavedToast({
          sessionId: res.sessionId,
          accuracyPct: null,
          isAcoustic: true,
          inRepertoire: Boolean(detail.inRepertoire),
        })
      } catch {
        // ignore
      }
    },
    [detail.id, detail.inRepertoire, leadStemVol, preset.id, rate, refreshSummary, setProgress, settings.strictness, showSavedToast, song.bar0, song.bar1, source, synthGuideVol, transpose],
  )

  const handleUndoSaved = async (sessionId: string | number) => {
    setSavedToast(null)
    try {
      const res = await api.deleteSession(sessionId)
      if (res.progress !== undefined) setProgress(res.progress)
      refreshSummary()
    } catch {
      // ignore
    }
  }

  const handleToggleRepertoire = useCallback(
    async (nextInRep: boolean, nextStatus?: RepertoireStatus) => {
      setStarring(true)
      try {
        const res = await api.setSongRepertoire(detail.id, {
          inRepertoire: nextInRep,
          ...(nextStatus ? { status: nextStatus } : {}),
        })
        setDetail((prev) =>
          prev
            ? {
                ...prev,
                inRepertoire: res.inRepertoire,
                repertoireStatus: res.repertoireStatus,
                repertoireAddedAt: res.repertoireAddedAt,
              }
            : prev,
        )
        setSavedToast((cur) => (cur ? { ...cur, inRepertoire: res.inRepertoire } : cur))
        refreshSummary()
      } finally {
        setStarring(false)
      }
    },
    [detail.id, refreshSummary, setDetail],
  )

  // Keep playback independent of switching microphone, MIDI, and listening.
  useEffect(() => {
    const engine = new AudioEngine()
    const judge = new NoteJudge(expectedNotes, {
      enabled: false, // Strictly Standby on entry! Zero misses when listening!
      strictness: settings.strictness,
      mode: 'follow',
      songTranspose: 0,
      rate,
      allowOctaveError,
      octaveTolerantInstrumental: !usingMic,
      ticksPerBar,
      loopRange: null,
    })

    engineRef.current = engine
    judgeRef.current = judge

    // Enforce honest default audio mixer gains (leadStem = 0 pure backing, synthGuide = 0 OFF everywhere!)
    // Sync initial source/rate BEFORE load() so drill mode never fetches unused `original` metadata
    engine.setSourceMode(source)
    engine.setRate(rate)
    engine.setBackingGain(backingVol / 100)
    engine.setLeadStemGain(leadStemVol / 100)
    engine.setSynthGuideGain(synthGuideVol / 100)
    engine.setScoreMelodyFilter(melodyFilter)
    engine.setSteadyTempo(steadyTempo)
    const savedPrefs = loadSongMidiPrefs(detail.id)
    if (typeof savedPrefs.guideProgram === 'number') {
      engine.setGuideProgram(savedPrefs.guideProgram)
    }

    const unsubEngine = engine.subscribe((st) => setEngineState(st))
    performRef.current = (ev) => {
      if (ev.type === 'breath') {
        breath.current = ev.value
        if (breathEl.current) breathEl.current.style.setProperty('--b', String(ev.value))
        if (liveRollRef.current.active && liveRollRef.current.pitch !== null) {
          liveRollRef.current.breath = ev.value
          scoreRef.current?.setLivePitch({ pitch: liveRollRef.current.pitch, breath: ev.value })
          if (!engine.isPlayingFast() && showRollRef.current) {
            rollRef.current?.draw(tRef.current)
          }
        }
        return
      }
      if (ev.type === 'noteon') {
        if (releaseRafRef.current != null) {
          cancelAnimationFrame(releaseRafRef.current)
          releaseRafRef.current = null
        }
        const bVal = Math.max(0.28, breath.current > 0.02 ? breath.current : ev.velocity || 0.78)
        liveRollRef.current = {
          pitch: ev.pitch,
          breath: bVal,
          active: true,
          lastPitch: ev.pitch,
          releasePerfMs: 0,
        }
        scoreRef.current?.setLivePitch({ pitch: ev.pitch, breath: bVal })

        if (engine.isPlayingFast() || (engine.isCountingInFast() && identityRef.current.kind !== 'mic')) {
          playStartWallRef.current = null
          takeInputRef.current = identityRef.current
          if (judge.isStandby()) {
            sessionStartRef.current = Date.now()
          }
          const res = judge.onNoteOn(ev)
          if (res) {
            scoreRef.current?.mark(res.noteId, res.verdict)
          }
          syncUserNotes()
        }

        if (!engine.isPlayingFast() && showRollRef.current) {
          rollRef.current?.draw(tRef.current)
        }
        return
      }
      if (ev.type === 'noteoff') {
        const prevPitch = liveRollRef.current.pitch ?? liveRollRef.current.lastPitch
        const relNow = performance.now()
        liveRollRef.current = {
          pitch: null,
          breath: 0,
          active: false,
          lastPitch: prevPitch,
          releasePerfMs: relNow,
        }
        scoreRef.current?.setLivePitch(null)

        if (
          engine.isPlayingFast() ||
          engine.isCountingInFast() ||
          judge.getUserNotes().some((u) => u.active)
        ) {
          judge.onNoteOff(ev)
          syncUserNotes()
        }

        if (!engine.isPlayingFast() && showRollRef.current) {
          const fadeStep = () => {
            if (liveRollRef.current.active) {
              releaseRafRef.current = null
              return
            }
            rollRef.current?.draw(tRef.current)
            if (performance.now() - liveRollRef.current.releasePerfMs < 240) {
              releaseRafRef.current = requestAnimationFrame(fadeStep)
            } else {
              releaseRafRef.current = null
            }
          }
          if (releaseRafRef.current != null) cancelAnimationFrame(releaseRafRef.current)
          releaseRafRef.current = requestAnimationFrame(fadeStep)
        }
      }
    }

    const unsubWait = judge.onWaitResolved(() => {
      setWaitingPitch(null)
      engine.resumeFromWait()
    })

    const unsubLoop = engine.onLoopRestart(() => {
      if (mic.getStatus().phase === 'live') {
        clearActiveInput()
        mic.reset()
      }
      loopCountRef.current += 1
      judge.snapshotBestTake()
      judge.resetLoopMarks(true)
      const lr = engine.getState().loop
      if (lr) judge.seekTo(lr.startTime)
      scoreRef.current?.clearMarks()
    })

    const unsubEnded = engine.onEnded(() => {
      // Only save viable takes, never passive listening.
      commitBestTakeRef.current({ completed: true })
    })

    const media = detail.mediaUrls ?? { original: `/media/${encodeURIComponent(detail.id)}/original` }
    engine
      .load({
        songId: detail.id,
        duration: song.duration,
        urls: {
          original: media.original || `/media/${encodeURIComponent(detail.id)}/original`,
          backing: media.backing ?? (detail.hasMix || detail.hasStems ? `/media/${encodeURIComponent(detail.id)}/backing` : null),
          lead: media.lead ?? (detail.hasMix || detail.hasStems ? `/media/${encodeURIComponent(detail.id)}/lead` : null),
          midi: api.midiUrl(detail.id, { removeMelody: false }),
        },
        hasFullMidi: detail.hasMidi,
        timeMap,
        melody: song.melody.map((m) => ({ t: m.t, te: m.te, pitch: m.p, tr: m.tr, velocity: 0.75 })),
        tracks: song.tracks.length ? song.tracks : undefined,
      })
      .then(() => {
        const startBar = initDrill && initBar0 != null ? initBar0 : song.bar0
        const startTime = song.tickToTime(startBar * ticksPerBar)
        tRef.current = startTime
        engine.seek(startTime)
        judge.seekTo(startTime)
      })
      .catch(() => {})

    const onPageHide = () => {
      commitBestTakeRef.current({ completed: false, beacon: true })
    }
    window.addEventListener('pagehide', onPageHide)

    return () => {
      window.removeEventListener('pagehide', onPageHide)
      commitBestTakeRef.current({ completed: false, beacon: true })
      if (pauseSaveTimerRef.current != null) window.clearTimeout(pauseSaveTimerRef.current)
      if (toastTimerRef.current != null) window.clearTimeout(toastTimerRef.current)
      if (acousticPromptTimerRef.current != null) window.clearTimeout(acousticPromptTimerRef.current)
      if (releaseRafRef.current != null) cancelAnimationFrame(releaseRafRef.current)
      unsubEngine()
      performRef.current = null
      unsubWait()
      unsubLoop()
      unsubEnded()
      engine.dispose()
      engineRef.current = null
      midiRef.current = null
      monitorRef.current = null
      judgeRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail.id])

  useEffect(() => {
    const engine = engineRef.current
    if (!usingMidi || !engine) return
    const inputCtx = engine.getContext()
    const midi = new MidiInputManager(() => inputCtx, () => engine.getClockSnapshot())
    const mon = new MonitorSynth(() => inputCtx)
    midiRef.current = midi
    monitorRef.current = mon
    const status = midi.subscribeStatus(st => {
      setMidiStatus(st)
      setMidiConnectedName(st.devices[0]?.name ?? null)
    })
    const monitor = mon.connectMidiInput(midi)
    const events = midi.onEvent(ev => {
      if (identityRef.current.kind === 'keyboard' && !('fromKeyboard' in ev && ev.fromKeyboard)) return
      if (identityRef.current.kind !== 'mic') performRef.current?.(ev)
    })
    void midi.reconnect()
    return () => {
      status()
      monitor()
      events()
      mon.dispose()
      midi.dispose()
      midiRef.current = monitorRef.current = null
      setMidiStatus(null)
    }
  }, [detail.id, usingMidi, setMidiConnectedName])
  // Keep NoteJudge synced when user toggles 人声 | 全部 | 器乐
  const melodyFilterSyncedRef = useRef(false)
  useEffect(() => {
    if (!melodyFilterSyncedRef.current) {
      melodyFilterSyncedRef.current = true
      return
    }
    const j = judgeRef.current
    if (!j) return
    j.setNotes(expectedNotes)
    j.seekTo(tRef.current)
    scoreRef.current?.clearMarks()
    userNotes.current = j.getUserNotes()
    setStats(j.getStats())
  }, [expectedNotes])

  // Strictly prevent the 6.74 MB .sf3 SoundFont from competing with song MP3 streaming bandwidth:
  // - In `original` / `backing` modes: 0 network requests; only hydrate RAM if already cached in IndexedDB.
  // - In `midi` / `midi_backing` modes: load on demand immediately (0-byte instant hit when cached in IndexedDB).
  useEffect(() => {
    if (isMidiSourceMode(source)) {
      void preloadSoundFontInBackground()
      return
    }
    void preloadSoundFontInBackground({ cacheOnly: true })
  }, [detail.id, source])

  // Default bottom playback source to `midi` whenever switching into the 转谱 (`inspect`) tab
  useEffect(() => {
    const prev = prevActiveTabRef.current
    prevActiveTabRef.current = activeTab
    if (activeTab === 'inspect' && prev !== 'inspect') {
      engineRef.current?.setSourceMode('midi')
      setSource('midi')
    }
  }, [activeTab])

  // Sync AudioEngine parameters
  useEffect(() => {
    engineRef.current?.setSourceMode(source)
  }, [source])

  useEffect(() => {
    engineRef.current?.setRate(rate)
    judgeRef.current?.setConfig({ rate })
  }, [rate])

  useEffect(() => {
    engineRef.current?.setTranspose(transpose)
    judgeRef.current?.setConfig({ songTranspose: judgeTranspose })
  }, [transpose, judgeTranspose])

  useEffect(() => {
    engineRef.current?.setBackingGain(backingVol / 100)
  }, [backingVol])

  useEffect(() => {
    engineRef.current?.setLeadStemGain(leadStemVol / 100)
  }, [leadStemVol])

  useEffect(() => {
    engineRef.current?.setSynthGuideGain(synthGuideVol / 100)
  }, [synthGuideVol])

  useEffect(() => {
    engineRef.current?.setScoreMelodyFilter(melodyFilter)
  }, [melodyFilter])

  useEffect(() => {
    engineRef.current?.setSteadyTempo(steadyTempo)
  }, [steadyTempo])

  // Restore persisted per-song MIDI track program/volume/mute once tracks load (lazy or eager)
  const restoredTrackNamesRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    const eng = engineRef.current
    const tracks = engineState?.tracks
    if (!eng || !tracks || tracks.length === 0) return
    const saved = loadSongMidiPrefs(detail.id)
    const savedTracks = saved.tracks
    if (!savedTracks) {
      for (const tr of tracks) restoredTrackNamesRef.current.add(tr.name)
      return
    }
    for (const tr of tracks) {
      if (restoredTrackNamesRef.current.has(tr.name)) continue
      restoredTrackNamesRef.current.add(tr.name)
      const pref = savedTracks[tr.name]
      if (!pref) continue
      if (pref.programOverride !== undefined) {
        eng.setTrackProgram(tr.name, pref.programOverride)
      }
      if (typeof pref.volume === 'number') {
        eng.setTrackVolume(tr.name, pref.volume)
      }
      if (typeof pref.mute === 'boolean') {
        eng.setTrackMute(tr.name, pref.mute)
      }
    }
  }, [detail.id, engineState?.tracks])

  useEffect(() => {
    engineRef.current?.setMetronome(metro)
  }, [metro])

  useEffect(() => {
    const lr = activeLoop
      ? {
          startTime: song.tickToTime(activeLoop.a * ticksPerBar),
          endTime: song.tickToTime(activeLoop.b * ticksPerBar),
        }
      : null
    engineRef.current?.setLoop(lr, Boolean(lr))
    judgeRef.current?.setConfig({ loopRange: lr })
  }, [activeLoop?.a, activeLoop?.b, song, ticksPerBar])

  useEffect(() => {
    judgeRef.current?.setConfig({
      mode,
      strictness: settings.strictness,
      allowOctaveError,
      octaveTolerantInstrumental: !usingMic,
    })
    if (mode === 'wait' && (usingMidi || microphone.live)) {
      judgeRef.current?.setEnabled(true)
      setStats((prev) => (prev.enabled ? prev : judgeRef.current?.getStats() ?? prev))
    } else {
      setWaitingPitch(null)
      engineRef.current?.resumeFromWait()
    }
  }, [mode, settings.strictness, allowOctaveError, usingMidi, usingMic, microphone.live])

  // Sync MIDI & MonitorSynth (hardware EWI handles its own transposition; 0 software MIDI pitch offset)
  useEffect(() => {
    const devs = midiRef.current?.getStatus().devices ?? []
    const matched = settings.device
      ? devs.find((d) => d.id === settings.device || d.name === settings.device)
      : null
    midiRef.current?.setConfig({
      deviceId: matched ? matched.id : settings.device || 'all',
      breathCC: (settings.breathCC as BreathCCMode) || 'CC2',
      inputTranspose: 0,
      softTransposeSemis: 0,
      latencyMs: settings.latencyMs || 0,
      monophonicLegato: true,
    })
  }, [usingMidi, settings.device, settings.breathCC, settings.latencyMs, midiStatus?.devices.length])

  useEffect(() => {
    monitorRef.current?.setEnabled(settings.monitorSynth)
    monitorRef.current?.setPatch(settings.monitorPatch)
    monitorRef.current?.setVolume(monitorVol / 100)
  }, [usingMidi, settings.monitorSynth, settings.monitorPatch, monitorVol])

  useEffect(() => {
    midiRef.current?.setKeyboardInput(usingMidi && kbTest, 4)
  }, [usingMidi, kbTest])

  // Save viable assessed takes after pausing. Listening can be logged manually.
  const isPlaying = Boolean(engineState?.playing || engineState?.waiting)
  const isPlayingOrCounting = Boolean(engineState?.playing || engineState?.waiting || engineState?.countingIn)

  useEffect(() => {
    // Discard tuning and count-in samples on the actual playback boundary.
    if (mic.getStatus().phase === 'live') {
      clearActiveInput()
      mic.reset()
    }
  }, [isPlaying, mic, clearActiveInput])

  useEffect(() => {
    if (isPlaying) {
      playStartWallRef.current = judgeRef.current?.getStats().userPlayedNotes ? null : Date.now()
      if (pauseSaveTimerRef.current != null) {
        window.clearTimeout(pauseSaveTimerRef.current)
        pauseSaveTimerRef.current = null
      }
      return
    }
    // Just paused/stopped
    if (playStartWallRef.current != null) {
      acousticPlaySecRef.current += (Date.now() - playStartWallRef.current) / 1000
      playStartWallRef.current = null
    }
    const judge = judgeRef.current
    judge?.notifyPaused()
    if (judge && judge.isEnabled()) {
      pauseSaveTimerRef.current = window.setTimeout(() => {
        commitBestTakeRef.current({ completed: false })
      }, 3000)
    }
    // Offer manual time tracking only when no notes have been played.
    if (detail.inRepertoire && (!judge || judge.getStats().userPlayedNotes === 0) && acousticPlaySecRef.current >= 60) {
      const dur = Math.round(acousticPlaySecRef.current)
      acousticPlaySecRef.current = 0
      setAcousticPrompt({ durationSec: dur })
      if (acousticPromptTimerRef.current != null) window.clearTimeout(acousticPromptTimerRef.current)
      acousticPromptTimerRef.current = window.setTimeout(() => setAcousticPrompt(null), 5000)
    }
  }, [isPlaying, detail.inRepertoire])

  // Paint helper (ZERO React setState — pure DOM refs & canvas/SVG transforms!)
  const paint = useCallback(
    (t: number) => {
      const tick = song.timeToTick(t)
      scoreRef.current?.setTick(tick)
      if (showRoll) rollRef.current?.draw(t)
      const frac = tEnd > tStart ? (t - tStart) / (tEnd - tStart) : 0
      if (playheadEl.current) playheadEl.current.style.left = `${Math.max(0, Math.min(1, frac)) * 100}%`
      if (timeEl.current) timeEl.current.textContent = fmtTime(t)
      const curBar = Math.floor(tick / ticksPerBar)
      if (barEl.current) barEl.current.textContent = String(Math.max(1, curBar - song.bar0 + 1))
      const curKey = keyAtBar(writtenKeyChangesRef.current, curBar)
      if (curKey && curKey.bar !== lastActiveKeyBarRef.current) {
        lastActiveKeyBarRef.current = curKey.bar
        setActiveKeyBar(curKey.bar)
      }
      if (breathEl.current) breathEl.current.style.setProperty('--b', String(breath.current))
      if (song.lyrics.length > 0 && lyricCurEl.current) {
        let idx = -1
        for (let i = 0; i < song.lyrics.length; i++) {
          if (song.lyrics[i].t <= t + 0.15) idx = i
          else break
        }
        if (idx !== lastLyricIdxRef.current) {
          lastLyricIdxRef.current = idx
          lyricCurEl.current.textContent = idx >= 0 ? song.lyrics[idx].text : song.lyrics[0]?.text || ''
          if (lyricNextEl.current) {
            lyricNextEl.current.textContent = idx >= 0 && song.lyrics[idx + 1] ? song.lyrics[idx + 1].text : ''
          }
        }
      }
    },
    [showRoll, song, tStart, tEnd, ticksPerBar],
  )

  // Paint once on mount / view switch so cursor & initial lyric line appear immediately
  useEffect(() => {
    paint(tRef.current)
    if (liveRollRef.current.active && liveRollRef.current.pitch !== null) {
      scoreRef.current?.setLivePitch({
        pitch: liveRollRef.current.pitch,
        breath: liveRollRef.current.breath,
      })
    }
  }, [paint, view, activeTab, showRoll])

  // ZERO-ALLOCATION 60fps rAF: runs STRICTLY while playing || waiting!
  useEffect(() => {
    if (!isPlaying) return
    let raf = 0
    const tickLoop = () => {
      const engine = engineRef.current
      const judge = judgeRef.current
      if (engine && engine.isPlayingFast()) {
        const t = engine.getPresentationTime()
        tRef.current = t
        if (judge && judge.isEnabled()) {
          // Allow for attack confirmation and input latency before expiring a note.
          const delay = usingMic && mode !== 'wait' ? (input.micLatencyMs + 65) * rate / 1000 : 0
          const adv = judge.advance(t - delay)
          if (adv.newlyJudged.length > 0) {
            for (const r of adv.newlyJudged) {
              scoreRef.current?.mark(r.noteId, r.verdict)
            }
            syncUserNotes()
          }
          if (adv.waitingNote) {
            setWaitingPitch(adv.waitingNote.pitch + transpose)
            engine.freezeForWait(adv.waitingNote.t)
          }
        }
        paint(t)
      }
      raf = requestAnimationFrame(tickLoop)
    }
    raf = requestAnimationFrame(tickLoop)
    return () => cancelAnimationFrame(raf)
  }, [isPlaying, paint, syncUserNotes, transpose, input.micLatencyMs, usingMic, mode, rate])

  const count = engineState?.countInBeat ?? null
  const caps = engineState?.capabilities

  const togglePlay = useCallback(async () => {
    const engine = engineRef.current
    if (!engine) return
    await engine.ensureResumed()
    if (engine.isCountingInFast()) {
      engine.cancelCountIn()
      return
    }
    if (engine.isPlayingFast()) {
      engine.pause()
      setWaitingPitch(null)
    } else {
      if (stats.userPlayedNotes === 0) sessionStartRef.current = Date.now()
      engine.seek(tRef.current)
      await engine.play({ countIn })
    }
  }, [countIn, stats.userPlayedNotes])

  const resetJudgements = useCallback(() => {
    clearActiveInput()
    mic.reset()
    judgeRef.current?.reset(true)
    judgeRef.current?.seekTo(tRef.current)
    userNotes.current = judgeRef.current?.getUserNotes() ?? []
    scoreRef.current?.clearMarks()
    if (showRollRef.current) rollRef.current?.draw(tRef.current)
    setStats(judgeRef.current?.getStats() ?? EMPTY_STATS)
    setWaitingPitch(null)
    loopCountRef.current = 1
    lastSavedTakeRef.current = null
    sessionStartRef.current = Date.now()
  }, [mic, clearActiveInput])

  const seekTime = useCallback(
    (sec: number) => {
      if (mic.getStatus().phase === 'live') {
        clearActiveInput()
        mic.reset()
      }
      const clamped = Math.max(0, Math.min(song.duration, sec))
      tRef.current = clamped
      engineRef.current?.seek(clamped)
      const clearedIds = judgeRef.current?.seekTo(clamped) ?? []
      if (clearedIds.length > 0) {
        scoreRef.current?.unmark?.(clearedIds)
        syncUserNotes()
      }
      setWaitingPitch(null)
      paint(clamped)
    },
    [paint, song.duration, syncUserNotes, mic, clearActiveInput],
  )

  const seekBar = useCallback(
    (bar: number) => {
      seekTime(song.tickToTime(bar * ticksPerBar))
    },
    [seekTime, song, ticksPerBar],
  )

  // Exit loop helper (commits viable take before clearing loop!)
  const exitLoop = useCallback(() => {
    if (loopOn) {
      commitBestTakeRef.current({ completed: false })
      setLoopOn(false)
      setLoopPickAnchor(null)
      setOpenPopover((cur) => (cur === 'loop-top' ? null : cur))
    }
  }, [loopOn])

  const applyLoopBars = useCallback(
    (nextA: number, nextB: number, seekMode: 'always' | 'if-outside' | 'if-paused-or-outside') => {
      const a = Math.max(song.bar0, Math.min(song.bar1 - 1, nextA))
      const b = Math.max(a + 1, Math.min(song.bar1, nextB))
      setLoop({ a, b })
      setLoopOn(true)
      if (seekMode === 'always') {
        seekBar(a)
        return
      }
      const curBar = Math.floor(song.timeToTick(tRef.current) / ticksPerBar)
      const outside = curBar < a || curBar >= b
      if (outside || (seekMode === 'if-paused-or-outside' && !engineRef.current?.isPlayingFast())) {
        seekBar(a)
      }
    },
    [seekBar, song, ticksPerBar],
  )

  // Multi-section loop coverage, adjacent expansion targets & display labels
  const loopSecMeta = useMemo(() => {
    const secs = song.sections
    if (!activeLoop) {
      return {
        firstIdx: -1,
        lastIdx: -1,
        coveredCount: 0,
        prevSecIdx: -1,
        nextSecIdx: -1,
        summaryLabel: '',
        detailTitle: '',
      }
    }
    const barsShort = `${activeLoop.a - song.bar0 + 1}–${activeLoop.b - song.bar0}小节`
    if (secs.length === 0) {
      return {
        firstIdx: -1,
        lastIdx: -1,
        coveredCount: 0,
        prevSecIdx: -1,
        nextSecIdx: -1,
        summaryLabel: `第 ${barsShort}`,
        detailTitle: `第 ${barsShort}`,
      }
    }
    let firstIdx = -1
    let lastIdx = -1
    for (let i = 0; i < secs.length; i++) {
      if (secs[i].bar1 > activeLoop.a && secs[i].bar0 < activeLoop.b) {
        if (firstIdx === -1) firstIdx = i
        lastIdx = i
      }
    }
    let prevSecIdx = -1
    for (let i = secs.length - 1; i >= 0; i--) {
      if (secs[i].bar0 < activeLoop.a) {
        prevSecIdx = i
        break
      }
    }
    let nextSecIdx = -1
    for (let i = 0; i < secs.length; i++) {
      if (secs[i].bar1 > activeLoop.b) {
        nextSecIdx = i
        break
      }
    }
    const coveredCount = firstIdx >= 0 ? lastIdx - firstIdx + 1 : 0
    let summaryLabel = `第 ${barsShort}`
    let detailTitle = `第 ${barsShort}`
    if (coveredCount === 1) {
      const s0 = secs[firstIdx]
      summaryLabel = `${s0.label} · ${barsShort}`
      detailTitle = `${s0.label}（${barsShort}）`
    } else if (coveredCount === 2) {
      const s0 = secs[firstIdx]
      const s1 = secs[lastIdx]
      summaryLabel = `${s0.label} ~ ${s1.label} · ${barsShort}`
      detailTitle = `${s0.label} ~ ${s1.label}（${barsShort}）`
    } else if (coveredCount >= 3) {
      const s0 = secs[firstIdx]
      const s1 = secs[lastIdx]
      summaryLabel = `${coveredCount} 段 · ${barsShort}`
      detailTitle = `${s0.label} ~ ${s1.label}（共 ${coveredCount} 段 · ${barsShort}）`
    }
    return { firstIdx, lastIdx, coveredCount, prevSecIdx, nextSecIdx, summaryLabel, detailTitle }
  }, [activeLoop, song.bar0, song.sections])

  const expandLoopPrev = () => {
    if (!activeLoop || loopSecMeta.prevSecIdx < 0) return
    const prevSec = song.sections[loopSecMeta.prevSecIdx]
    if (!prevSec) return
    setLoopPickAnchor(null)
    applyLoopBars(prevSec.bar0, activeLoop.b, 'if-paused-or-outside')
  }

  const expandLoopNext = () => {
    if (!activeLoop || loopSecMeta.nextSecIdx < 0) return
    const nextSec = song.sections[loopSecMeta.nextSecIdx]
    if (!nextSec) return
    setLoopPickAnchor(null)
    applyLoopBars(activeLoop.a, nextSec.bar1, 'if-outside')
  }

  const nudgeLoopBound = (which: 'a' | 'b', delta: number) => {
    setLoopPickAnchor(null)
    if (!activeLoop) {
      const curBar = Math.max(song.bar0, Math.floor(song.timeToTick(tRef.current) / ticksPerBar))
      const sec = song.sections.find((s) => curBar >= s.bar0 && curBar < s.bar1) ?? song.sections[0]
      const baseA = sec ? sec.bar0 : song.bar0
      const baseB = sec ? sec.bar1 : Math.min(song.bar1, song.bar0 + 8)
      const nextA = which === 'a' ? Math.max(song.bar0, Math.min(baseB - 1, baseA + delta)) : baseA
      const nextB = which === 'b' ? Math.max(nextA + 1, Math.min(song.bar1, baseB + delta)) : baseB
      applyLoopBars(nextA, nextB, 'if-outside')
      return
    }
    if (which === 'a') {
      const nextA = Math.max(song.bar0, Math.min(activeLoop.b - 1, activeLoop.a + delta))
      if (nextA === activeLoop.a) return
      applyLoopBars(nextA, activeLoop.b, 'if-outside')
    } else {
      const nextB = Math.max(activeLoop.a + 1, Math.min(song.bar1, activeLoop.b + delta))
      if (nextB === activeLoop.b) return
      applyLoopBars(activeLoop.a, nextB, 'if-outside')
    }
  }

  // Section Timeline Interaction Contract:
  // - Single click = Seek & EXIT old loop!
  // - Shift + Click = Extend/merge continuous loop range!
  // - Drag across >=2 sections = Select continuous [minBar0, maxBar1] loop & seek to start!
  // - Hover ↻ or Double-click = Loop that section (Shift + ↻ merges into active loop)!
  const handleSectionSeek = (secIndex: number) => {
    const sec = song.sections[secIndex]
    if (!sec) return
    exitLoop()
    seekBar(sec.bar0)
  }

  const handleSectionShiftClick = (secIndex: number) => {
    const sec = song.sections[secIndex]
    if (!sec) return
    setLoopPickAnchor(null)
    if (loopOn && loop) {
      if (sec.bar0 < loop.a || sec.bar1 > loop.b) {
        applyLoopBars(Math.min(loop.a, sec.bar0), Math.max(loop.b, sec.bar1), 'if-outside')
        return
      }
      if (sec.bar1 < loop.b) {
        applyLoopBars(loop.a, sec.bar1, 'if-outside')
      }
      return
    }
    const curBar = Math.max(song.bar0, Math.floor(song.timeToTick(tRef.current) / ticksPerBar))
    const curSec = song.sections.find((s) => curBar >= s.bar0 && curBar < s.bar1)
    if (curSec && curSec.id !== sec.id) {
      applyLoopBars(Math.min(curSec.bar0, sec.bar0), Math.max(curSec.bar1, sec.bar1), 'always')
    } else {
      applyLoopBars(sec.bar0, sec.bar1, 'always')
    }
  }

  const handleSectionLoop = (secIndex: number, shiftKey = false) => {
    const sec = song.sections[secIndex]
    if (!sec) return
    if (shiftKey && loopOn && loop) {
      handleSectionShiftClick(secIndex)
      return
    }
    setLoopPickAnchor(null)
    if (loopOn && loop && loop.a === sec.bar0 && loop.b === sec.bar1) {
      exitLoop()
      return
    }
    applyLoopBars(sec.bar0, sec.bar1, 'always')
  }

  const sectionIndexFromClientX = useCallback(
    (clientX: number): number => {
      const el = sectionsTrackRef.current
      const secs = song.sections
      if (!el || secs.length === 0) return -1
      const rect = el.getBoundingClientRect()
      const frac = Math.max(0, Math.min(0.999999, (clientX - rect.left) / Math.max(1, rect.width)))
      const totalBars = Math.max(1, song.bar1 - song.bar0)
      const targetBar = song.bar0 + frac * totalBars
      for (let i = 0; i < secs.length; i++) {
        if (targetBar >= secs[i].bar0 && targetBar < secs[i].bar1) return i
      }
      if (targetBar < secs[0].bar0) return 0
      return secs.length - 1
    },
    [song.bar0, song.bar1, song.sections],
  )

  const handleSectionMouseDown = (secIndex: number, e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || e.shiftKey) return
    if ((e.target as HTMLElement).closest('.ws-sec-loop-btn')) return
    if (song.sections.length < 2) return

    secDragCleanupRef.current?.()
    secDragRef.current = { startIdx: secIndex, endIdx: secIndex, startX: e.clientX, active: false }

    const onMove = (ev: MouseEvent) => {
      const d = secDragRef.current
      if (!d) return
      const idx = sectionIndexFromClientX(ev.clientX)
      if (idx < 0) return
      if (!d.active) {
        if (idx !== d.startIdx && Math.abs(ev.clientX - d.startX) >= 4) {
          d.active = true
          d.endIdx = idx
          setSecDrag({ startIdx: d.startIdx, endIdx: idx })
        }
      } else if (idx !== d.endIdx) {
        d.endIdx = idx
        setSecDrag({ startIdx: d.startIdx, endIdx: idx })
      }
    }

    const cleanup = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      secDragCleanupRef.current = null
    }

    const onUp = () => {
      const d = secDragRef.current
      secDragRef.current = null
      cleanup()
      setSecDrag(null)
      if (d && d.active) {
        suppressSecClickRef.current = true
        window.setTimeout(() => {
          suppressSecClickRef.current = false
        }, 0)
        if (d.startIdx !== d.endIdx) {
          const lo = Math.min(d.startIdx, d.endIdx)
          const hi = Math.max(d.startIdx, d.endIdx)
          const sLo = song.sections[lo]
          const sHi = song.sections[hi]
          if (sLo && sHi) {
            setLoopPickAnchor(null)
            applyLoopBars(sLo.bar0, sHi.bar1, 'always')
          }
        }
      }
    }

    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    secDragCleanupRef.current = cleanup
  }

  const handlePopoverSectionClick = (secIndex: number, shiftKey: boolean) => {
    const secs = song.sections
    const sec = secs[secIndex]
    if (!sec) return

    if (shiftKey && activeLoop) {
      setLoopPickAnchor(null)
      applyLoopBars(Math.min(activeLoop.a, sec.bar0), Math.max(activeLoop.b, sec.bar1), 'if-outside')
      return
    }

    if (loopPickAnchor != null && loopPickAnchor !== secIndex && secs[loopPickAnchor]) {
      const lo = Math.min(loopPickAnchor, secIndex)
      const hi = Math.max(loopPickAnchor, secIndex)
      setLoopPickAnchor(null)
      applyLoopBars(secs[lo].bar0, secs[hi].bar1, 'always')
      return
    }

    if (!activeLoop) {
      setLoopPickAnchor(secIndex)
      applyLoopBars(sec.bar0, sec.bar1, 'always')
      return
    }

    const { firstIdx, lastIdx, coveredCount } = loopSecMeta

    if (firstIdx >= 0 && secIndex === firstIdx - 1) {
      setLoopPickAnchor(null)
      applyLoopBars(sec.bar0, activeLoop.b, 'if-paused-or-outside')
      return
    }
    if (lastIdx >= 0 && secIndex === lastIdx + 1) {
      setLoopPickAnchor(null)
      applyLoopBars(activeLoop.a, sec.bar1, 'if-outside')
      return
    }

    if (coveredCount >= 2 && secIndex === firstIdx && secs[firstIdx + 1]) {
      setLoopPickAnchor(null)
      applyLoopBars(secs[firstIdx + 1].bar0, activeLoop.b, 'if-outside')
      return
    }
    if (coveredCount >= 2 && secIndex === lastIdx && secs[lastIdx - 1]) {
      setLoopPickAnchor(null)
      applyLoopBars(activeLoop.a, secs[lastIdx - 1].bar1, 'if-outside')
      return
    }

    if (coveredCount === 1 && secIndex === firstIdx && activeLoop.a === sec.bar0 && activeLoop.b === sec.bar1) {
      setLoopPickAnchor(null)
      exitLoop()
      return
    }

    setLoopPickAnchor(secIndex)
    applyLoopBars(sec.bar0, sec.bar1, 'always')
  }

  useEffect(() => () => secDragCleanupRef.current?.(), [])

  useEffect(() => {
    if (openPopover !== 'loop-top' && openPopover !== 'loop-bottom') {
      setLoopPickAnchor(null)
    }
  }, [openPopover])

  // In-place drill from ProgressDrawer (0ms, zero Verovio unmount!)
  const handleDrillInPlace = (bar0: number, bar1: number, tempoPct: number) => {
    const a = Math.max(song.bar0, Math.min(song.bar1 - 1, bar0))
    const b = Math.max(a + 1, Math.min(song.bar1, bar1))
    setLoop({ a, b })
    setLoopOn(true)
    setCountIn(true)
    if (tempoPct >= 50 && tempoPct <= 150) setRate(tempoPct / 100)
    seekBar(a)
    if (activeTab !== 'score') {
      nav(`/songs/${encodeURIComponent(detail.id)}`, { replace: true, state: loc.state })
    }
  }

  // Score bar click / drag A-B loop
  const onBarClick = (bar: number, shift: boolean) => {
    if (shift && loop) {
      setLoop({ a: Math.min(loop.a, bar), b: Math.max(loop.b, bar + 1) })
      setLoopOn(true)
      return
    }
    // Clicking a bar outside the active loop exits the loop cleanly (matching top section timeline behavior)
    if (loopOn && loop && (bar < loop.a || bar >= loop.b)) {
      exitLoop()
    }
    seekBar(bar)
  }

  const onLoopSelect = (barA: number, barB: number) => {
    const a = Math.max(song.bar0, Math.min(song.bar1 - 1, barA))
    const b = Math.max(a + 1, Math.min(song.bar1, barB))
    setLoop({ a, b })
    setLoopOn(true)
    seekBar(a)
  }

  // Honest Three Sources click handler:
  // - Clicking unready 'backing' opens the honest queue/prioritize popover
  // - Clicking 'original' / ready 'backing' / 'midi' ONLY switches source (never toggles [🔊 85%]!)
  const handleSourceClick = (target: AudioSourceMode) => {
    if (target === 'backing') {
      const ready = hasBacking || Boolean(caps?.hasBackingStems)
      if (!ready) {
        // NEVER highlight 'backing' or silently play original! Open honest popover!
        setOpenPopover((cur) => (cur === 'backing' ? null : 'backing'))
        return
      }
    }
    if (target === source) return
    engineRef.current?.setSourceMode(target)
    setSource(target)
    setOpenPopover((cur) => (cur === 'audio' ? 'audio' : null))
  }

  const handleRequestFullStems = async () => {
    setWaitingForStems(true)
    try {
      await api.prioritizeSong(detail.id, 'full_pipeline')
    } catch {
      setWaitingForStems(false)
    }
  }

  // Honest LAN HTTP Transpose Guard
  const handleTransposeStep = (delta: number) => {
    const next = Math.max(-6, Math.min(6, transpose + delta))
    if (next === transpose) return
    const pitchShiftBlocked =
      (caps && !caps.pitchShiftSupported) ||
      (typeof window !== 'undefined' && !window.isSecureContext)
    if (next !== 0 && !isMidiSourceMode(source) && pitchShiftBlocked) {
      setPendingTranspose(next)
      setOpenPopover('transpose')
      return
    }
    setTranspose(next)
  }

  // Keyboard shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      if (e.code === 'Space') {
        e.preventDefault()
        togglePlay()
      }
      if (e.key === 'Escape') {
        setOpenPopover(null)
        setDrawerOpen(false)
      }
      if (!kbTest && e.key.toLowerCase() === 'l') {
        if (loopOn) {
          exitLoop()
        } else {
          const curBar = Math.max(song.bar0, Math.floor(song.timeToTick(tRef.current) / ticksPerBar))
          const sec = song.sections.find((s) => curBar >= s.bar0 && curBar < s.bar1) ?? song.sections[0]
          if (sec) {
            setLoop({ a: sec.bar0, b: sec.bar1 })
            setLoopOn(true)
          }
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [exitLoop, kbTest, loopOn, song, ticksPerBar, togglePlay])

  // Close popovers when clicking outside
  useEffect(() => {
    if (!openPopover) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement
      if (!target.closest('.ws-popover-anchor')) {
        setOpenPopover(null)
      }
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [openPopover])

  const connectedMidiName =
    midiStatus?.devices.find((d) => d.id === midiStatus.activeDeviceId)?.name ??
    midiStatus?.devices[0]?.name ??
    null
  const midiActive = usingMidi && Boolean(connectedMidiName || kbTest)
  const hasInput = usingMic ? microphone.live : midiActive
  const audioTracks =
    engineState?.tracks ??
    song.tracks.map((t) => ({
      name: t.name,
      program: t.program,
      programOverride: null as number | null,
      suppressedByMelodyRemoval: false,
      drum: t.drum,
      noteCount: t.notes.length,
    }))
  const trackMutes = engineState?.trackMutes ?? {}
  const trackVolumes = engineState?.trackVolumes ?? {}
  const soloTrack = engineState?.soloTrack ?? null
  const guideProgram = engineState?.guideProgram ?? 66
  const isMidiMode = isMidiSourceMode(source)
  const activeTrackCount = audioTracks.filter(
    (tr) => !trackMutes[tr.name] && !(source === 'midi_backing' && tr.suppressedByMelodyRemoval),
  ).length
  const allTracksMuted = audioTracks.length > 0 && audioTracks.every((tr) => Boolean(trackMutes[tr.name]))

  const updateTrackMute = (trackName: string, muted: boolean) => {
    engineRef.current?.setTrackMute(trackName, muted)
    patchSongMidiPrefs(detail.id, (prev) => ({
      ...prev,
      tracks: {
        ...(prev.tracks ?? {}),
        [trackName]: { ...(prev.tracks?.[trackName] ?? {}), mute: muted },
      },
    }))
  }

  const updateTrackVolume = (trackName: string, volume01: number) => {
    engineRef.current?.setTrackVolume(trackName, volume01)
    patchSongMidiPrefs(detail.id, (prev) => ({
      ...prev,
      tracks: {
        ...(prev.tracks ?? {}),
        [trackName]: { ...(prev.tracks?.[trackName] ?? {}), volume: volume01 },
      },
    }))
  }

  const updateTrackProgram = (trackName: string, program: number | null) => {
    engineRef.current?.setTrackProgram(trackName, program)
    patchSongMidiPrefs(detail.id, (prev) => ({
      ...prev,
      tracks: {
        ...(prev.tracks ?? {}),
        [trackName]: { ...(prev.tracks?.[trackName] ?? {}), programOverride: program },
      },
    }))
  }

  const updateGuideProgram = (program: number) => {
    engineRef.current?.setGuideProgram(program)
    patchSongMidiPrefs(detail.id, (prev) => ({ ...prev, guideProgram: program }))
  }

  const handleToggleAllTracksMute = () => {
    const eng = engineRef.current
    if (!eng || audioTracks.length === 0) return
    const nextMuted = !allTracksMuted
    for (const tr of audioTracks) {
      eng.setTrackMute(tr.name, nextMuted)
    }
    patchSongMidiPrefs(detail.id, (prev) => {
      const tracksNext = { ...(prev.tracks ?? {}) }
      for (const tr of audioTracks) {
        tracksNext[tr.name] = { ...(tracksNext[tr.name] ?? {}), mute: nextMuted }
      }
      return { ...prev, tracks: tracksNext }
    })
  }

  const showProgressBtn = Boolean(detail.inRepertoire || (progress && progress.sessions > 0) || savedToast)
  const showLiveFeedback = Boolean(stats.enabled && (stats.userPlayedNotes > 0 || kbTest || mode === 'wait'))
  const octaveLabel = readingOctave === 12 ? '+8va' : readingOctave === -12 ? '−8va' : '原八度'

  const renderLoopRangePopover = (placement: 'top' | 'bottom') => {
    const displayA = activeLoop ? activeLoop.a : (loop?.a ?? song.bar0)
    const displayB = activeLoop ? activeLoop.b : (loop?.b ?? song.bar1)
    const barCount = Math.max(1, displayB - displayA)
    const { firstIdx, lastIdx, coveredCount, prevSecIdx, nextSecIdx } = loopSecMeta
    const prevSec = prevSecIdx >= 0 ? song.sections[prevSecIdx] : null
    const nextSec = nextSecIdx >= 0 ? song.sections[nextSecIdx] : null
    return (
      <div
        className={`ws-popover ${placement === 'top' ? 'ws-popover-loop-top' : 'ws-popover-up ws-popover-loop-bottom'} ws-loop-pop card`}
      >
        <div className="ws-audio-head" style={{ marginBottom: 8 }}>
          <span className="ws-audio-title">
            <Repeat size={14} />
            循环乐段选择
            {activeLoop ? (
              <span className="ws-sf-badge ready num">
                {activeLoop.a - song.bar0 + 1}–{activeLoop.b - song.bar0} 小节
              </span>
            ) : (
              <span className="ws-sf-badge">未开启</span>
            )}
          </span>
          <button
            type="button"
            className="ws-pop-close"
            onClick={() => setOpenPopover(null)}
            aria-label="关闭循环段落选择"
          >
            <X size={14} />
          </button>
        </div>

        <div className="ws-loop-hint">
          {loopPickAnchor != null && song.sections[loopPickAnchor]
            ? `已定起点「${song.sections[loopPickAnchor].label}」，再点另一段连选区间`
            : '点起止两段连选，或点前后相邻段快速增减 · 顶部段落条支持拖拽 / Shift+点击'}
        </div>

        {song.sections.length > 0 && (
          <div className="ws-loop-sec-grid">
            {song.sections.map((sec, i) => {
              const inRange = Boolean(activeLoop && sec.bar1 > activeLoop.a && sec.bar0 < activeLoop.b)
              const isAdj = Boolean(activeLoop && firstIdx >= 0 && (i === firstIdx - 1 || i === lastIdx + 1))
              const isEdge = Boolean(activeLoop && coveredCount >= 2 && (i === firstIdx || i === lastIdx))
              const isAnchor = loopPickAnchor === i
              return (
                <button
                  key={sec.id}
                  type="button"
                  className={`ws-loop-sec-pill k-${sec.kind} ${inRange ? 'in' : ''} ${isAdj ? 'adj' : ''} ${isEdge ? 'edge' : ''} ${isAnchor ? 'anchor' : ''}`}
                  onClick={(e) => handlePopoverSectionClick(i, e.shiftKey)}
                  title={
                    isAdj
                      ? `点击将「${sec.label}」并入当前循环`
                      : isEdge
                        ? `点击将「${sec.label}」移出循环边界`
                        : `${sec.label}（第 ${sec.bar0 - song.bar0 + 1}–${sec.bar1 - song.bar0} 小节）`
                  }
                >
                  <span className="ws-loop-sec-name">{sec.label}</span>
                  <span className="ws-loop-sec-bars num">
                    {sec.bar0 - song.bar0 + 1}–{sec.bar1 - song.bar0}
                  </span>
                </button>
              )
            })}
          </div>
        )}

        {song.sections.length > 1 && (
          <div className="ws-loop-quick-row">
            <button
              type="button"
              className="ws-loop-quick-btn"
              disabled={!activeLoop || !prevSec}
              onClick={expandLoopPrev}
              title={prevSec ? `向左并入「${prevSec.label}」` : '已包含曲首乐段'}
            >
              ← 扩一段{prevSec ? ` (${prevSec.label})` : ''}
            </button>
            <button
              type="button"
              className="ws-loop-quick-btn"
              disabled={!activeLoop || !nextSec}
              onClick={expandLoopNext}
              title={nextSec ? `向右并入「${nextSec.label}」` : '已包含曲尾乐段'}
            >
              {nextSec ? `(${nextSec.label}) ` : ''}扩一段 →
            </button>
          </div>
        )}

        <div className="ws-loop-fine-row">
          <div className="ws-loop-stepper-box">
            <span className="ws-loop-step-lbl">起点 A</span>
            <div className="ws-loop-mini-stepper">
              <button
                type="button"
                disabled={displayA <= song.bar0}
                onClick={() => nudgeLoopBound('a', -1)}
                aria-label="起点小节减 1"
              >
                <Minus size={11} />
              </button>
              <span className="num">{displayA - song.bar0 + 1}</span>
              <button
                type="button"
                disabled={displayA >= displayB - 1}
                onClick={() => nudgeLoopBound('a', 1)}
                aria-label="起点小节加 1"
              >
                <Plus size={11} />
              </button>
            </div>
          </div>

          <div className="ws-loop-stepper-box">
            <span className="ws-loop-step-lbl">终点 B</span>
            <div className="ws-loop-mini-stepper">
              <button
                type="button"
                disabled={displayB <= displayA + 1}
                onClick={() => nudgeLoopBound('b', -1)}
                aria-label="终点小节减 1"
              >
                <Minus size={11} />
              </button>
              <span className="num">{displayB - song.bar0}</span>
              <button
                type="button"
                disabled={displayB >= song.bar1}
                onClick={() => nudgeLoopBound('b', 1)}
                aria-label="终点小节加 1"
              >
                <Plus size={11} />
              </button>
            </div>
          </div>
        </div>

        <div className="ws-loop-pop-foot">
          <span className="faint num" style={{ fontSize: 11.5 }}>
            {activeLoop
              ? `共 ${barCount} 小节${coveredCount > 0 ? ` · ${coveredCount} 段` : ''}`
              : '点击任意乐段开启循环'}
          </span>
          <div className="row" style={{ gap: 6 }}>
            {song.sections.length > 1 && (
              <button
                type="button"
                className="btn ghost sm"
                style={{ height: 24, fontSize: 11.5 }}
                onClick={() => {
                  setLoopPickAnchor(null)
                  applyLoopBars(song.bar0, song.bar1, 'if-outside')
                }}
              >
                全曲
              </button>
            )}
            {activeLoop && (
              <button
                type="button"
                className="btn sm"
                style={{ height: 24, fontSize: 11.5 }}
                onClick={() => {
                  exitLoop()
                  setOpenPopover(null)
                }}
              >
                <X size={11} />退出循环
              </button>
            )}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="workspace">
      {/* ========== 1. 45px Single-Row Top Bar ========== */}
      <header className="ws-top">
        <button
          className="ws-back"
          onClick={() => nav(fromPath)}
          title="返回"
          aria-label="返回"
        >
          <ArrowLeft size={16} />
          <span className="ws-back-txt">返回</span>
        </button>

        <div className="ws-song-id">
          <Cover seed={detail.file || detail.id} hue={detail.hue} size={28} title={detail.title} coverUrl={detail.coverUrl} radius={7} />
          <div className="ws-song-text">
            <span className="ws-song-title ellipsis">{detail.title}</span>
            <span className="ws-song-artist ellipsis">{detail.artist}</span>
          </div>
        </div>

        {/* 3-Second Instrument / Key / ±8va Capsule */}
        <div className="ws-popover-anchor">
          <button
            className={`ws-capsule ${openPopover === 'inst' ? 'on' : ''}`}
            onClick={() => setOpenPopover((cur) => (cur === 'inst' ? null : 'inst'))}
            title="读谱八度与判分设置"
          >
            <Wind size={13} />
            <span>{preset.short}</span>
            <span className="ws-cap-sep">·</span>
            <span>{prettyKey(activeWrittenKey.name)}</span>
            {readingOctave !== 0 && (
              <>
                <span className="ws-cap-sep">·</span>
                <span className="ws-cap-oct">{octaveLabel}</span>
              </>
            )}
            <ChevronDown size={12} />
          </button>

          {openPopover === 'inst' && (
            <div className="ws-popover ws-popover-top card">
              <div className="ws-pop-head">
                <div>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{preset.name}</div>
                  <div className="faint" style={{ fontSize: 11.5 }}>
                    {preset.writtenTranspose !== 0
                      ? `移调记谱 +${preset.writtenTranspose} 半音 · 切歌时保持不变`
                      : '实音 C 调记谱 · 切歌时保持不变'}
                  </div>
                </div>
                <Link to="/settings" className="btn ghost sm" style={{ height: 26, fontSize: 11.5 }}>
                  设置
                </Link>
              </div>

              <div className="ws-pop-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
                {usingMic ? <AcousticSelect /> : <>
                <div style={{ fontSize: 12.5, fontWeight: 500 }}>记谱调性</div>
                <div className="seg full">
                  {INSTRUMENT_PRESETS.map((p) => (
                    <button
                      key={p.id}
                      className={preset.id === p.id ? 'on' : ''}
                      onClick={() =>
                        setSettings({
                          instrumentPreset: p.id,
                          instrument: p.id,
                          instrumentMode: 'manual',
                        })
                      }
                    >
                      {p.short}
                    </button>
                  ))}
                </div></>}
                {writtenKeyChanges.length > 1 && (
                  <div className="faint" style={{ fontSize: 11.5, lineHeight: 1.45, marginTop: 2 }}>
                    中途转调：{writtenKeyChanges.map((k) => prettyKey(k.name)).join(' → ')}
                  </div>
                )}
              </div>

              <div className="ws-pop-row">
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 500 }}>读谱八度（{usingMic ? '按谱吹奏，伴奏不变' : '仅调整谱面'}）</div>
                  <div className="faint" style={{ fontSize: 11 }}>
                    根据主要音域推荐 {octaveSuggestion.octave === 12 ? '+8va' : octaveSuggestion.octave === -12 ? '−8va' : '原八度'}，按曲记忆
                  </div>
                </div>
                <div className="seg">
                  {([-12, 0, 12] as const).map((oct) => (
                    <button
                      key={oct}
                      className={readingOctave === oct ? 'on' : ''}
                      onClick={() => chooseOctave(oct)}
                    >
                      {oct === -12 ? '−8va' : oct === 12 ? '+8va' : '原'}
                    </button>
                  ))}
                </div>
              </div>

              {input.mode !== 'listen' && <div className="ws-pop-row">
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 500 }}>八度宽容判分</div>
                  <div className="faint" style={{ fontSize: 11 }}>
                    允许相差八度的同名音，减轻转谱偏差的影响
                  </div>
                </div>
                <button
                  className={`switch ${allowOctaveError ? 'on' : ''}`}
                  onClick={() => (usingMic ? setInput : setSettings)({ allowOctaveError: !allowOctaveError })}
                  aria-label="切换八度宽容判分"
                >
                  <i />
                </button>
              </div>}
            </div>
          )}
        </div>

        {/* 2 Tabs: 乐谱 | 转谱 (shared AudioEngine, never interrupts playback!) */}
        <div className="ws-tabs" role="tablist" aria-label="工作台视图">
          <button
            role="tab"
            aria-selected={activeTab === 'score'}
            className={activeTab === 'score' ? 'on' : ''}
            onClick={() =>
              activeTab !== 'score' &&
              nav(`/songs/${encodeURIComponent(detail.id)}${loc.search}`, { replace: true, state: loc.state })
            }
          >
            <Music2 size={13} />乐谱
          </button>
          <button
            role="tab"
            aria-selected={activeTab === 'inspect'}
            className={activeTab === 'inspect' ? 'on' : ''}
            onClick={() =>
              activeTab !== 'inspect' &&
              nav(`/songs/${encodeURIComponent(detail.id)}/inspect${loc.search}`, { replace: true, state: loc.state })
            }
          >
            <AudioWaveform size={13} />转谱
          </button>
        </div>

        <span className="spacer" />

        {/* Right Actions: Star, Progress Drawer, Performance Input */}
        <div className="ws-top-right">
          <button
            className={`ws-top-btn ${detail.inRepertoire ? 'starred' : ''}`}
            disabled={starring}
            onClick={() => handleToggleRepertoire(!detail.inRepertoire)}
            title={detail.inRepertoire ? '已在我的练曲（点击移出）' : '加入我的练曲'}
          >
            <Star size={14} fill={detail.inRepertoire ? 'currentColor' : 'none'} />
            <span>{detail.inRepertoire ? '已加入练曲' : '加入练曲'}</span>
          </button>

          {showProgressBtn && (
            <button
              className={`ws-top-btn ${drawerOpen ? 'on' : ''}`}
              onClick={() => {
                setDrawerSessionId(null)
                setDrawerOpen((v) => !v)
              }}
              title="打开本曲进度与复盘抽屉"
            >
              <BarChart3 size={14} />
              <span>进度</span>
            </button>
          )}

          <div className="ws-popover-anchor">
            <button
              className={`ws-midi-dot-btn ${openPopover === 'device' ? 'on' : ''}`}
              onClick={() => setOpenPopover((cur) => (cur === 'device' ? null : 'device'))}
              aria-label="演奏输入与练习模式"
              aria-expanded={openPopover === 'device'}
              title={usingMic ? microphone.live ? '麦克风拾音中 · 记谱音与音分' : '点击开启麦克风，戴耳机练习'
                : midiActive ? connectedMidiName || '键盘测试输入' : '连接乐器 · 选择麦克风或 MIDI'}
            >
              <span className="dot" style={{ color: hasInput ? 'var(--good)' : usingMic && microphone.status.phase === 'error' ? 'var(--warn)' : 'var(--text-3)' }} />
              {usingMic && microphone.live
                ? <MicBadge mic={mic} shift={preset.writtenTranspose} fifths={activeWrittenKey.fifths} />
                : <span className="ws-midi-label">{usingMic ? '麦克风未开' : input.mode === 'listen' ? '仅听谱' : kbTest ? '键盘' : connectedMidiName ? 'MIDI' : '演奏输入'}</span>}
            </button>

            {openPopover === 'device' && (
              <div className="ws-popover ws-popover-top ws-popover-right ws-device-pop ws-input-pop card">
                <div className="ws-audio-head">
                  <span className="ws-audio-title">
                    <Wind size={14} />演奏输入与练习模式
                  </span>
                  <Link to="/settings" className="btn ghost sm" style={{ height: 24, fontSize: 11.5 }} onClick={() => setOpenPopover(null)}>
                    输入设置
                  </Link>
                </div>
                <InputSwitch />
                {usingMic && (activeTab === 'score' ? <>
                  <MicPanel control={microphone} compact fifths={activeWrittenKey.fifths} />
                  <Link className="mic-cal-link" to="/calibration">
                    <span>麦克风延迟校准</span>
                    <span>{input.calibrated ? input.micLatencyMs + ' ms' : '待校准'} ›</span>
                  </Link>
                </> : <p className="mic-help">切回「乐谱」后可开启拾音。查看转谱时麦克风保持关闭。</p>)}
                {input.mode === 'listen' && <p className="mic-help">仅听谱时不接收演奏信号，也不自动评分。</p>}
                {usingMidi && <div className="breath" ref={breathEl} style={{ marginBottom: 12 }}>
                  <div className="row" style={{ justifyContent: 'space-between', fontSize: 11.5, marginBottom: 5 }}>
                    <span className="row" style={{ gap: 6, minWidth: 0 }}>
                      <span className="dot" style={{ color: midiActive ? 'var(--good)' : midiStatus?.insecureContextBlocked ? 'var(--warn)' : 'var(--text-3)' }} />
                      <span className="ellipsis" style={{ maxWidth: 180 }}>
                        {kbTest ? '键盘测试输入' : connectedMidiName || 'MIDI 未连接'}
                      </span>
                    </span>
                    <Link
                      to="/calibration"
                      className="faint num"
                      style={{ textDecoration: 'underline' }}
                      onClick={() => setOpenPopover(null)}
                      title="前往音频延迟校准页"
                    >
                      延迟校准 · {settings.latencyMs}ms
                    </Link>
                  </div>
                  <div className="breath-bar"><i /></div>
                  {midiStatus?.insecureContextBlocked && !midiActive && (
                    <div className="faint" style={{ fontSize: 11, marginTop: 6 }}>
                      局域网 HTTP 下 Web MIDI 受限，
                      <Link to="/settings#lan-https" style={{ color: 'var(--accent)', textDecoration: 'underline' }} onClick={() => setOpenPopover(null)}>
                        查看 HTTPS 启用指引
                      </Link>
                    </div>
                  )}
                  {!midiActive && !midiStatus?.insecureContextBlocked && (
                    <button className="btn sm ghost" onClick={() => midiRef.current?.requestAccess()}>连接 MIDI</button>
                  )}
                  {midiStatus?.error && !midiStatus.insecureContextBlocked && <div className="mic-alert">{midiStatus.error}</div>}
                </div>}

                {input.mode !== 'listen' && <div className="row" style={{ justifyContent: 'space-between', marginBottom: 12 }}>
                  <span style={{ fontSize: 12.5, fontWeight: 500 }}>练习模式</span>
                  <div className="seg">
                    {([['follow', '跟奏'], ['wait', '等待'], ['rhythm', '节奏']] as const).map(([k, l]) => (
                      <button key={k} className={mode === k ? 'on' : ''} disabled={k === 'wait' && !hasInput}
                        title={k === 'wait' && !hasInput ? '请先开启麦克风或连接演奏设备' : undefined} onClick={() => setMode(k)}>{l}</button>
                    ))}
                  </div>
                </div>}

                {usingMidi && <div style={{ marginBottom: 12 }}>
                  <Fader
                    label="MIDI 乐器监听"
                    value={monitorVol}
                    onChange={setMonitorVol}
                    disabled={!midiActive || !settings.monitorSynth}
                    subtitle={
                      !midiActive
                        ? '连接 MIDI 乐器或开启键盘测试后生效'
                        : !settings.monitorSynth
                          ? '软音源监听已关闭，点击右侧可开启'
                          : undefined
                    }
                    quickToggle={
                      midiActive
                        ? {
                            on: settings.monitorSynth,
                            offText: '关',
                            onActionText: '关闭',
                            onToggle: () => setSettings({ monitorSynth: !settings.monitorSynth }),
                          }
                        : undefined
                    }
                  />
                </div>}

                <div className="divider" style={{ margin: '10px 0' }} />

                <div className="row" style={{ gap: 8 }}>
                  {usingMidi && <button
                    className={`btn sm ${kbTest ? 'primary' : ''}`}
                    style={{ flex: 1, justifyContent: 'center' }}
                    onClick={async () => {
                      await engineRef.current?.ensureResumed()
                      setKbTest((v) => !v)
                    }}
                  >
                    <Keyboard size={13} />{kbTest ? '关闭键盘测试' : '键盘测试输入'}
                  </button>}
                  {!microphone.live && stats.userPlayedNotes === 0 && <button
                    className="btn sm"
                    style={{ flex: 1, justifyContent: 'center' }}
                    onClick={() => {
                      setOpenPopover(null)
                      const start = playStartWallRef.current
                      const seconds = acousticPlaySecRef.current + (start != null ? (Date.now() - start) / 1000 : 0)
                      if (acousticPromptTimerRef.current != null) window.clearTimeout(acousticPromptTimerRef.current)
                      setSavedToast(null)
                      setAcousticPrompt({ durationSec: Math.round(seconds) || 120, manual: true })
                    }}
                    title="手动记录练习时长，不参与评分"
                  >
                    <Sparkles size={13} />手动打卡 · 只记时长
                  </button>}
                </div>

                {usingMidi && kbTest && (
                  <div className="kb-hint">
                    白键 <b>A S D F G H J K</b> · 黑键 <b>W E T Y U</b> · <b>Z / X</b> 升降八度
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </header>

      {/* ========== 2. 22–24px Sleek Section Timeline (Score Tab) ========== */}
      {activeTab === 'score' && (
        <div className="ws-sections">
          <div
            ref={sectionsTrackRef}
            className={`ws-sections-track ${secDrag ? 'is-dragging' : ''}`}
          >
            {song.sections.map((sec, i) => {
              const w = ((sec.bar1 - sec.bar0) / Math.max(1, song.bar1 - song.bar0)) * 100
              const isFullLooped = Boolean(activeLoop && sec.bar0 >= activeLoop.a && sec.bar1 <= activeLoop.b)
              const isPartialLooped = Boolean(
                activeLoop && !isFullLooped && sec.bar1 > activeLoop.a && sec.bar0 < activeLoop.b,
              )
              const dragLo = secDrag ? Math.min(secDrag.startIdx, secDrag.endIdx) : -1
              const dragHi = secDrag ? Math.max(secDrag.startIdx, secDrag.endIdx) : -1
              const isDragPreview = Boolean(secDrag && i >= dragLo && i <= dragHi)
              const isExactSingleLoop = Boolean(activeLoop && activeLoop.a === sec.bar0 && activeLoop.b === sec.bar1)
              return (
                <div
                  key={sec.id}
                  className={`ws-sec k-${sec.kind} ${isFullLooped ? 'in-loop' : isPartialLooped ? 'in-loop-partial' : ''} ${isDragPreview ? 'drag-preview' : ''}`}
                  style={{ width: `${w}%` }}
                  onMouseDown={(e) => handleSectionMouseDown(i, e)}
                  onClick={(e) => {
                    if (suppressSecClickRef.current) {
                      suppressSecClickRef.current = false
                      return
                    }
                    if (e.shiftKey) {
                      handleSectionShiftClick(i)
                      return
                    }
                    handleSectionSeek(i)
                  }}
                  onDoubleClick={(e) => {
                    e.stopPropagation()
                    handleSectionLoop(i, e.shiftKey)
                  }}
                  title={`单击跳至 ${sec.label}（退出旧循环）· 拖拽跨段连选循环 · Shift+点击合并扩展 · 点 ↻ 或双击单段循环 · 难度 ${sec.difficulty}`}
                >
                  <span className="ws-sec-label">{sec.label}</span>
                  <button
                    className={`ws-sec-loop-btn ${isFullLooped ? 'on' : ''}`}
                    title={
                      isExactSingleLoop
                        ? '退出段落循环'
                        : activeLoop
                          ? `切换循环 ${sec.label}（按住 Shift 点击可合并入当前循环）`
                          : `循环 ${sec.label}（拖拽或 Shift+点击可多段连选）`
                    }
                    aria-label={`循环 ${sec.label}`}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation()
                      handleSectionLoop(i, e.shiftKey)
                    }}
                  >
                    <Repeat size={10} />
                  </button>
                </div>
              )
            })}
            <div className="sec-playhead" ref={playheadEl} />
            {secDrag && secDrag.startIdx !== secDrag.endIdx && (() => {
              const lo = Math.min(secDrag.startIdx, secDrag.endIdx)
              const hi = Math.max(secDrag.startIdx, secDrag.endIdx)
              const sLo = song.sections[lo]
              const sHi = song.sections[hi]
              if (!sLo || !sHi) return null
              const totalBars = Math.max(1, song.bar1 - song.bar0)
              const midPct = (((sLo.bar0 + sHi.bar1) / 2 - song.bar0) / totalBars) * 100
              const clampedPct = Math.max(12, Math.min(88, midPct))
              const count = hi - lo + 1
              return (
                <div className="ws-sec-drag-tip num" style={{ left: `${clampedPct}%` }}>
                  松开循环：{sLo.label} ~ {sHi.label}（{count} 段 · {sLo.bar0 - song.bar0 + 1}–{sHi.bar1 - song.bar0}小节）
                </div>
              )
            })()}
          </div>
        </div>
      )}

      {/* ========== 3. Main Stage: ≥78% Score Canvas OR Embedded Inspect Tab ========== */}
      <div className="ws-stage">
        {activeTab === 'score' ? (
          <div className={`ws-score-shell ${showRoll ? 'with-roll' : ''} ${view === 'line' ? 'mode-line' : ''}`}>
            {/* Top-left floating Interactive Multi-Section Loop Banner (sibling of .score-card so popover is never clipped by overflow:hidden) */}
            {activeLoop && (
              <div className="ws-float-loop-anchor ws-popover-anchor">
                <div className={`ws-float-loop ${openPopover === 'loop-top' ? 'open' : ''}`}>
                  {song.sections.length > 1 && (
                    <button
                      type="button"
                      className="ws-float-loop-ext"
                      disabled={loopSecMeta.prevSecIdx < 0}
                      onClick={expandLoopPrev}
                      title={
                        loopSecMeta.prevSecIdx >= 0
                          ? `向左并入前一段：${song.sections[loopSecMeta.prevSecIdx]?.label}`
                          : '已包含曲首乐段'
                      }
                      aria-label="向左扩一段"
                    >
                      ← <span className="ws-float-ext-txt">扩一段</span>
                    </button>
                  )}

                  <button
                    type="button"
                    className="ws-float-loop-main"
                    onClick={() => setOpenPopover((cur) => (cur === 'loop-top' ? null : 'loop-top'))}
                    title={`点击选择循环乐段范围 · ${loopSecMeta.detailTitle}`}
                    aria-expanded={openPopover === 'loop-top'}
                  >
                    <Repeat size={12} />
                    <span className="ws-float-loop-label num">{loopSecMeta.summaryLabel}</span>
                    <ChevronDown size={11} className={openPopover === 'loop-top' ? 'rot' : ''} />
                  </button>

                  {song.sections.length > 1 && (
                    <button
                      type="button"
                      className="ws-float-loop-ext"
                      disabled={loopSecMeta.nextSecIdx < 0}
                      onClick={expandLoopNext}
                      title={
                        loopSecMeta.nextSecIdx >= 0
                          ? `向右并入后一段：${song.sections[loopSecMeta.nextSecIdx]?.label}`
                          : '已包含曲尾乐段'
                      }
                      aria-label="向右扩一段"
                    >
                      <span className="ws-float-ext-txt">扩一段</span> →
                    </button>
                  )}

                  <button
                    type="button"
                    className="ws-float-loop-x"
                    onClick={exitLoop}
                    title="退出循环"
                    aria-label="退出循环"
                  >
                    <X size={12} />
                  </button>
                </div>

                {openPopover === 'loop-top' && renderLoopRangePopover('top')}
              </div>
            )}

            <div className="score-card ws-score-card">
              {/* Live feedback for the selected performance input */}
              {showLiveFeedback && (
                <div className="ws-live-pill">
                  <span className="dot" style={{ color: 'var(--good)' }} />
                  <span className="num">
                    准确 <b>{Math.round(stats.accuracy * 100)}%</b>
                  </span>
                  <span className="ws-cap-sep">·</span>
                  <span className="num faint">
                    {stats.meanDeviationMs > 0 ? '+' : ''}
                    {Math.round(stats.meanDeviationMs)}ms
                  </span>
                  <span className="ws-cap-sep">·</span>
                  <span className="num faint">{stats.userPlayedNotes} 音</span>
                  <button className="ws-live-reset" onClick={resetJudgements} title="清空本次实时标记">
                    <RotateCcw size={11} />
                  </button>
                </div>
              )}

              {/* Minimal Translucent Floating View Pill (top-right corner of sheet paper) */}
              <div className="ws-float-view">
                {hasBothTracks && (
                  <>
                    <div className="ws-mini-seg" title="切换显示旋律声部">
                      {([
                        ['vocal', '人声'],
                        ['all', '全部'],
                        ['inst', '器乐'],
                      ] as const).map(([k, label]) => (
                        <button
                          key={k}
                          className={melodyFilter === k ? 'on' : ''}
                          onClick={() => setMelodyFilter(k)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                    <span className="ws-float-sep" aria-hidden="true" />
                  </>
                )}
                {view === 'page' && (
                  <div className="ws-mini-seg" title="谱面字号">
                    {(['s', 'm', 'l'] as const).map((k) => (
                      <button
                        key={k}
                        className={sheetSize === k ? 'on' : ''}
                        onClick={() => updateSheetSize(k)}
                      >
                        {k.toUpperCase()}
                      </button>
                    ))}
                  </div>
                )}
                <div className="ws-mini-seg">
                  <button className={view === 'page' ? 'on' : ''} onClick={() => setView('page')} title="多行谱架模式">
                    <Rows3 size={12} />谱架
                  </button>
                  <button className={view === 'line' ? 'on' : ''} onClick={() => setView('line')} title="单行横向滚动">
                    <GalleryHorizontal size={12} />单行
                  </button>
                </div>
                <button
                  className={`ws-mini-toggle ${showRoll ? 'on' : ''}`}
                  onClick={toggleShowRoll}
                  title="显示/隐藏钢琴卷帘对照"
                >
                  <Waves size={12} />卷帘
                </button>
              </div>

              {/* Score Canvas */}
              {view === 'page' ? (
                <ScorePage
                  ref={scoreRef}
                  song={activeSong}
                  semis={semis}
                  songTranspose={judgeTranspose}
                  fifths={openingFifths}
                  keyChanges={writtenKeyChanges}
                  loop={activeLoop}
                  allowOctaveError={allowOctaveError}
                  octaveTolerantInstrumental={!usingMic}
                  onBarClick={onBarClick}
                  onLoopSelect={onLoopSelect}
                  size={sheetSize}
                />
              ) : (
                <ScoreView
                  ref={scoreRef}
                  song={activeSong}
                  semis={semis}
                  songTranspose={judgeTranspose}
                  fifths={openingFifths}
                  keyChanges={writtenKeyChanges}
                  loop={activeLoop}
                  allowOctaveError={allowOctaveError}
                  octaveTolerantInstrumental={!usingMic}
                  onBarClick={onBarClick}
                  onLoopSelect={onLoopSelect}
                />
              )}

              {/* Count-in & Wait Mode Overlays */}
              {count != null && <div className="count-in"><span className="display">{count}</span></div>}
              {waitingPitch != null && (
                <div className="wait-pill">
                  等待吹奏：{midiName(waitingPitch + preset.writtenTranspose + readingOctave, activeWrittenKey.fifths)}（记谱）
                </div>
              )}

              {/* Subtle Synced .lrc Lyrics Ribbon (updated strictly via DOM refs, zero main-tree re-renders!) */}
              {song.lyrics.length > 0 && (
                <div className="lyric-bar ws-lyric-bar">
                  <span ref={lyricCurEl}>{song.lyrics[0]?.text || ''}</span>
                  <span ref={lyricNextEl} className="lyric-next">{song.lyrics[1]?.text || ''}</span>
                </div>
              )}
            </div>

            {/* RollStrip: OFF by default in page mode, ON by default in single-line mode */}
            {showRoll && (
              <div className="roll-card ws-roll-card">
                <RollStrip
                  ref={rollRef}
                  song={activeSong}
                  userNotes={userNotes}
                  semis={semis}
                  songTranspose={judgeTranspose}
                  fifths={openingFifths}
                  keyChanges={writtenKeyChanges}
                  allowOctaveError={allowOctaveError}
                  octaveTolerantInstrumental={!usingMic}
                  liveState={liveRollRef}
                />
              </div>
            )}
          </div>
        ) : (
          <InspectPanel
            songId={detail.id}
            engineRef={engineRef}
            engineState={engineState}
            source={source}
            onSelectSource={handleSourceClick}
            playing={isPlaying}
            onSeek={seekTime}
            synthGuideVol={synthGuideVol}
            onSynthGuideVolChange={setSynthGuideVol}
            onTrackMute={updateTrackMute}
            onTrackVolume={updateTrackVolume}
            onFullStemsReady={() => {
              onRefreshSong()
            }}
          />
        )}

        {/* Non-blocking 6-second Saved Best Take Toast */}
        {savedToast && (
          <div className="ws-toast card" role="status">
            <Check size={14} style={{ color: 'var(--good)', flexShrink: 0 }} />
            <span>
              {savedToast.isAcoustic
                ? '已保存练习时长'
                : `已记下最佳一遍 ${savedToast.accuracyPct ?? 0}%`}
            </span>
            {!savedToast.isAcoustic && (
              <button
                className="btn ghost sm"
                style={{ height: 26, fontSize: 12 }}
                onClick={() => {
                  setDrawerSessionId(savedToast.sessionId)
                  setDrawerOpen(true)
                }}
              >
                看薄弱小节
              </button>
            )}
            {!savedToast.inRepertoire && (
              <button
                className="btn ghost sm"
                style={{ height: 26, fontSize: 12, color: 'var(--accent)' }}
                onClick={() => handleToggleRepertoire(true, 'learning')}
              >
                + 加入练曲
              </button>
            )}
            <button
              className="btn ghost sm"
              style={{ height: 26, fontSize: 12 }}
              onClick={() => handleUndoSaved(savedToast.sessionId)}
            >
              <Undo2 size={12} />撤销
            </button>
          </div>
        )}

        {/* Gentle 5-second Acoustic Check-In Pill (after >= 60s continuous play on starred song without input) */}
        {acousticPrompt && !savedToast && (
          <div className="ws-toast card" role="status">
            <Sparkles size={14} style={{ color: 'var(--accent)', flexShrink: 0 }} />
            <span>{acousticPrompt.manual ? '手动打卡' : '已练习'} {fmtTime(acousticPrompt.durationSec)}，只记录时长？</span>
            <button
              className="btn primary sm"
              style={{ height: 26, fontSize: 12 }}
              onClick={() => saveAcousticCheckIn(acousticPrompt.durationSec)}
            >
              记入
            </button>
            <button
              className="btn ghost sm"
              style={{ height: 26, fontSize: 12 }}
              onClick={() => setAcousticPrompt(null)}
            >
              {acousticPrompt.manual ? '取消' : '忽略'}
            </button>
          </div>
        )}
      </div>

      {/* ========== 4. 48–50px Single-Row NEVER-WRAPPING Bottom Transport ========== */}
      <footer className="ws-transport">
        {/* Left: Rewind · Play/Pause · Time / Bar */}
        <div className="ws-tp-left">
          <button
            className="ws-tp-icon"
            title="回到起点"
            aria-label="回到起点"
            onClick={() => {
              seekBar(activeLoop?.a ?? song.bar0)
              resetJudgements()
            }}
          >
            <SkipBack size={16} />
          </button>
          <button
            className={`ws-play-btn ${isPlayingOrCounting ? 'on' : ''}`}
            onClick={togglePlay}
            title={
              engineState?.buffering
                ? '正在缓冲音频…'
                : engineState?.loading && transpose !== 0
                  ? '正在准备实时移调音频…'
                  : '播放 / 暂停 (空格)'
            }
            aria-label={isPlayingOrCounting ? '暂停' : '播放'}
          >
            {engineState?.buffering || (engineState?.loading && transpose !== 0 && !isMidiMode) ? (
              <Loader2 size={16} className="spin" />
            ) : isPlayingOrCounting ? (
              <Pause size={16} fill="currentColor" />
            ) : (
              <Play size={16} fill="currentColor" style={{ marginLeft: 2 }} />
            )}
          </button>
          <div className="ws-tp-time">
            <span className="num">
              <span ref={timeEl}>0:00</span>
              <span className="faint"> / {fmtTime(song.duration)}</span>
            </span>
            <span className="ws-tp-bar faint">
              第 <span ref={barEl} className="num">1</span> 小节
            </span>
          </div>
        </div>

        {/* Center: Speed (default 100%) · A-B Loop (OFF) · Count-In Icon (OFF) · Metronome Icon (OFF) */}
        <div className="ws-tp-center">
          <div className="ws-popover-anchor">
            <button
              className={`ws-tp-chip ${Math.abs(rate - 1) > 0.01 ? 'on' : ''}`}
              onClick={() => setOpenPopover((cur) => (cur === 'speed' ? null : 'speed'))}
              title="播放速度"
            >
              <Timer size={13} />
              <span className="num">{Math.round(rate * 100)}%</span>
            </button>
            {openPopover === 'speed' && (
              <div className="ws-popover ws-popover-up card" style={{ width: 288 }}>
                <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
                  <span className="eyebrow">速度</span>
                  <span className="num" style={{ fontWeight: 600 }}>
                    {song.meter[1] === 8 && song.meter[0] >= 6 && song.meter[0] % 3 === 0
                      ? `${Math.round(rate * 100)}% (♩.=${Math.round((song.bpm / 3) * rate)} · ${song.meter[0]}/${song.meter[1]})`
                      : `${Math.round(rate * 100)}% (${Math.round(song.bpm * rate)} BPM)`}
                  </span>
                </div>
                <div className="seg full" style={{ marginBottom: 10 }}>
                  {[0.5, 0.7, 0.8, 0.9, 1.0].map((r) => (
                    <button key={r} className={`num ${Math.abs(rate - r) < 0.01 ? 'on' : ''}`} onClick={() => setRate(r)}>
                      {Math.round(r * 100)}%
                    </button>
                  ))}
                </div>
                <input
                  type="range"
                  className="range"
                  min={50}
                  max={125}
                  step={5}
                  value={Math.round(rate * 100)}
                  onChange={(e) => setRate(+e.target.value / 100)}
                  style={{ ['--p' as never]: `${((Math.round(rate * 100) - 50) / 75) * 100}%` }}
                />
              </div>
            )}
          </div>

          <div className="ws-popover-anchor">
            <div className={`ws-tp-loop-group ${loopOn ? 'on' : ''}`}>
              <button
                type="button"
                className="ws-tp-loop-toggle"
                onClick={() => {
                  if (loopOn) {
                    exitLoop()
                  } else {
                    if (loop) {
                      setLoopOn(true)
                    } else {
                      const curBar = Math.max(song.bar0, Math.floor(song.timeToTick(tRef.current) / ticksPerBar))
                      const sec = song.sections.find((s) => curBar >= s.bar0 && curBar < s.bar1) ?? song.sections[0]
                      if (sec) {
                        setLoop({ a: sec.bar0, b: sec.bar1 })
                        setLoopOn(true)
                        seekBar(sec.bar0)
                      }
                    }
                  }
                }}
                title="开关 A-B 区间循环 (L)"
              >
                <Repeat size={13} />
                <span className="num">
                  {loopOn && activeLoop ? `${activeLoop.a - song.bar0 + 1}–${activeLoop.b - song.bar0}` : '循环'}
                </span>
              </button>
              <button
                type="button"
                className={`ws-tp-loop-caret ${openPopover === 'loop-bottom' ? 'open' : ''}`}
                onClick={() => setOpenPopover((cur) => (cur === 'loop-bottom' ? null : 'loop-bottom'))}
                title="选择多乐段循环范围与微调起止小节"
                aria-label="展开循环乐段选择器"
                aria-expanded={openPopover === 'loop-bottom'}
              >
                <ChevronDown size={11} />
              </button>
            </div>
            {openPopover === 'loop-bottom' && renderLoopRangePopover('bottom')}
          </div>

          <button
            className={`ws-tp-chip icon-only ${countIn ? 'on' : ''}`}
            onClick={() => setCountIn((v) => !v)}
            title={countIn ? '预备拍：开（播放前 4 拍倒数）' : '预备拍：关（点击开启 4 拍倒数）'}
            aria-label="预备拍"
          >
            <span className="num" style={{ fontSize: 11.5, fontWeight: 600 }}>1234</span>
          </button>

          <button
            className={`ws-tp-chip icon-only ${metro ? 'on' : ''}`}
            onClick={() => setMetro((v) => !v)}
            title={metro ? '节拍器：开' : '节拍器：关'}
            aria-label="节拍器"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 21h14l-3-18H8L5 21Z" />
              <path d="M12 17l5-9" />
            </svg>
          </button>
        </div>

        {/* Right: Global Transpose ±6 · Honest 3 Sources + Dedicated Mode Audio Controls */}
        <div className="ws-tp-right">
          {/* Global Transpose ±6 with Honest LAN HTTP Guard */}
          <div className="ws-popover-anchor">
            <div className={`ws-tp-stepper ${transpose !== 0 ? 'on' : ''}`} title="全曲变调（音谱同步 ±6 半音）">
              <button onClick={() => handleTransposeStep(-1)} aria-label="降半音"><Minus size={12} /></button>
              <span className="num">{transpose === 0 ? '原调' : `${transpose > 0 ? '+' : ''}${transpose}`}</span>
              <button onClick={() => handleTransposeStep(1)} aria-label="升半音"><Plus size={12} /></button>
            </div>

            {openPopover === 'transpose' && (
              <div className="ws-popover ws-popover-up ws-popover-right card" style={{ width: 320 }}>
                <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4 }}>局域网 HTTP 无法对原曲实时变调</div>
                <div className="faint" style={{ fontSize: 12, lineHeight: 1.55, marginBottom: 12 }}>
                  当前浏览器未处于安全上下文（AudioWorklet 受限）。为防止「谱变音不变」的严重错位，已阻止原曲单侧变调。
                </div>
                <div style={{ display: 'grid', gap: 8 }}>
                  <button
                    className="btn sm primary"
                    style={{ justifyContent: 'center' }}
                    onClick={() => {
                      setSource('midi_backing')
                      if (pendingTranspose != null) setTranspose(pendingTranspose)
                      setPendingTranspose(null)
                      setOpenPopover(null)
                    }}
                  >
                    <Piano size={13} />切换 MIDI 伴奏并变调 ({pendingTranspose && pendingTranspose > 0 ? `+${pendingTranspose}` : pendingTranspose})
                  </button>
                  <button
                    className="btn sm"
                    style={{ justifyContent: 'center' }}
                    onClick={() => {
                      setOpenPopover(null)
                      nav('/settings#lan-https')
                    }}
                  >
                    查看局域网 HTTPS 启用指引
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* 2x2 Four Sources Capsule (原曲 | 伴奏 | MIDI | MIDI伴奏) + Dedicated Audio Popover Button */}
          <div className="ws-popover-anchor">
            <div className="ws-audio-group">
              <div className="ws-src-seg" role="group" aria-label="音源选择">
                <button
                  className={source === 'original' ? 'on' : ''}
                  onClick={() => handleSourceClick('original')}
                  title="切换到原曲音频"
                >
                  <Headphones size={12} />原曲
                </button>
                <button
                  className={source === 'backing' ? 'on' : ''}
                  onClick={() => handleSourceClick('backing')}
                  title={
                    hasBacking || caps?.hasBackingStems
                      ? '切换到消音伴奏'
                      : '伴奏分离排队中（点击可插队优先生成约 25 秒）'
                  }
                >
                  <Mic2 size={12} />伴奏
                  {!(hasBacking || caps?.hasBackingStems) && <Zap size={10} className="ws-zap" />}
                </button>
                <button
                  className={source === 'midi' ? 'on' : ''}
                  onClick={() => handleSourceClick('midi')}
                  title="完整多轨 MIDI（保留全部轨道，无主旋律去除）"
                >
                  <Piano size={12} />MIDI
                </button>
                <button
                  className={source === 'midi_backing' ? 'on' : ''}
                  onClick={() => handleSourceClick('midi_backing')}
                  title="MIDI 伴奏（随谱面声部智能去除主旋律，保留和声）"
                >
                  MIDI伴奏
                </button>
              </div>

              <button
                className={`ws-audio-btn ${openPopover === 'audio' ? 'on' : ''} ${backingVol === 0 ? 'muted' : ''}`}
                onClick={() => setOpenPopover((cur) => (cur === 'audio' ? null : 'audio'))}
                title={
                  source === 'original'
                    ? '原曲音量与旋律提示音'
                    : source === 'backing'
                      ? '伴奏与原声主旋律混音'
                      : source === 'midi'
                        ? 'MIDI 全轨混音、独奏与音色'
                        : 'MIDI 伴奏混音、独奏与音色'
                }
                aria-label="音量与混音"
              >
                {backingVol === 0 ? <VolumeX size={14} /> : <Volume2 size={14} />}
                <span className="num">{backingVol}%</span>
              </button>
            </div>

            {openPopover === 'backing' && (
              <div className="ws-popover ws-popover-up ws-popover-right card" style={{ width: 320 }}>
                <div className="ws-audio-head" style={{ marginBottom: 8 }}>
                  <span className="ws-audio-title">
                    <Mic2 size={14} />尚未分离伴奏
                  </span>
                  <button className="ws-pop-close" onClick={() => setOpenPopover(null)} aria-label="关闭">
                    <X size={14} />
                  </button>
                </div>
                <div className="faint" style={{ fontSize: 12, lineHeight: 1.55, marginBottom: 12 }}>
                  这首歌正在等待分离伴奏（全库分轨后台运行中，点击可插队优先生成约 25 秒）
                </div>
                {liveJob && liveJob.status === 'running' ? (
                  <div style={{ marginBottom: 6 }}>
                    <div className="row faint" style={{ fontSize: 12, gap: 6, marginBottom: 6 }}>
                      <Loader2 size={13} className="spin" />
                      <span>{liveJob.label || '正在分离伴奏…'}</span>
                      <span className="num">{Math.round(liveJob.progress)}%</span>
                    </div>
                    <div className="bar"><i style={{ width: `${Math.max(5, liveJob.progress)}%` }} /></div>
                  </div>
                ) : (
                  <div style={{ display: 'grid', gap: 8 }}>
                    <button
                      className="btn sm primary"
                      onClick={handleRequestFullStems}
                      disabled={waitingForStems}
                      style={{ justifyContent: 'center' }}
                    >
                      <Sparkles size={13} />
                      {waitingForStems ? '已插队排队，完成后自动切换…' : '优先生成伴奏'}
                    </button>
                    <button
                      className="btn sm"
                      style={{ justifyContent: 'center' }}
                      onClick={() => {
                        setSource('midi_backing')
                        setOpenPopover(null)
                      }}
                    >
                      <Piano size={13} />先用 MIDI 伴奏
                    </button>
                  </div>
                )}
              </div>
            )}

            {openPopover === 'audio' && (
              <div className="ws-popover ws-popover-up ws-popover-right ws-audio-pop card">
                <div className="ws-audio-head">
                  <span className="ws-audio-title">
                    {source === 'original' ? (
                      <>
                        <Headphones size={14} />原曲音量
                      </>
                    ) : source === 'backing' ? (
                      <>
                        <Mic2 size={14} />伴奏混音
                        <span className="tag" style={{ fontSize: 10 }}>
                          {leadStemVol === 0 ? '纯伴奏' : '含原声引导'}
                        </span>
                      </>
                    ) : (
                      <>
                        <Piano size={14} />{source === 'midi' ? 'MIDI 全轨' : 'MIDI 伴奏'}
                        {engineState?.soundfontLoading ? (
                          <span className="ws-sf-badge loading">
                            <Loader2 size={10} className="spin" />
                            <span className="num">加载音色库 {Math.round(engineState.soundfontProgress)}%</span>
                          </span>
                        ) : caps?.midiSynthEngine === 'spessasynth' ? (
                          <span className="ws-sf-badge ready" title="SpessaSynth · GeneralUser GS 真实采样音色库">
                            GeneralUser GS
                          </span>
                        ) : (
                          <span
                            className="ws-sf-badge"
                            title="使用 localhost 或 HTTPS 可启用 GeneralUser GS 真实采样音色库"
                          >
                            基础合成
                          </span>
                        )}
                      </>
                    )}
                  </span>
                  <div className="row" style={{ gap: 4 }}>
                    {engineState?.loading && <Loader2 size={12} className="spin faint" />}
                    <button className="ws-pop-close" onClick={() => setOpenPopover(null)} aria-label="关闭混音面板">
                      <X size={14} />
                    </button>
                  </div>
                </div>

                {isMidiMode && engineState?.soundfontLoading && (
                  <div className="ws-sf-bar" aria-hidden="true">
                    <i style={{ width: `${Math.max(4, Math.min(100, engineState.soundfontProgress))}%` }} />
                  </div>
                )}

                {source === 'midi_backing' && (
                  <div className="ws-midi-ctx-pill">
                    {melodyFilter === 'vocal'
                      ? '已按谱面去除：人声旋律（保留器乐与和声）'
                      : melodyFilter === 'inst'
                        ? '已按谱面去除：器乐旋律（保留人声与和声）'
                        : '已按谱面去除：全部主旋律（保留和声）'}
                  </div>
                )}

                {source === 'original' && (
                  <div className="mixer">
                    <Fader label="原曲音量" value={backingVol} onChange={setBackingVol} />
                    <Fader
                      label="旋律提示音"
                      value={synthGuideVol}
                      onChange={setSynthGuideVol}
                      subtitle="可选 · 叠一层轻合成音帮助听清旋律"
                      quickToggle={{
                        on: synthGuideVol > 0,
                        offText: '关',
                        onActionText: '静音',
                        onToggle: () => setSynthGuideVol((v) => (v > 0 ? 0 : 25)),
                      }}
                    />
                  </div>
                )}

                {source === 'backing' && (
                  <div className="mixer">
                    <Fader label="伴奏音量" value={backingVol} onChange={setBackingVol} />
                    <Fader
                      label="原声主旋律"
                      value={leadStemVol}
                      onChange={setLeadStemVol}
                      subtitle="0% 为纯伴奏，拉高可混入原唱/原奏引导"
                      quickToggle={{
                        on: leadStemVol > 0,
                        offText: '纯伴奏',
                        onActionText: '静音',
                        onToggle: () => setLeadStemVol((v) => (v > 0 ? 0 : 35)),
                      }}
                    />
                    <Fader
                      label="旋律提示音"
                      value={synthGuideVol}
                      onChange={setSynthGuideVol}
                      subtitle="可选 · 叠一层轻合成音帮助听清旋律"
                      quickToggle={{
                        on: synthGuideVol > 0,
                        offText: '关',
                        onActionText: '静音',
                        onToggle: () => setSynthGuideVol((v) => (v > 0 ? 0 : 25)),
                      }}
                    />
                  </div>
                )}

                {isMidiMode && (
                  <div className="mixer">
                    <Fader label="MIDI 总音量" value={backingVol} onChange={setBackingVol} />

                    {source === 'midi_backing' && hasBacking && (
                      <Fader
                        label="原声主旋律"
                        value={steadyTempo ? 0 : leadStemVol}
                        onChange={(v) => {
                          if (steadyTempo && v > 0) setSteadyTempo(false)
                          setLeadStemVol(v)
                        }}
                        subtitle={
                          steadyTempo
                            ? '开启原声主旋律将自动切回跟随原曲速度'
                            : '0% 为纯 MIDI 伴奏，拉高可叠加分离的原唱/原奏音轨'
                        }
                        quickToggle={{
                          on: !steadyTempo && leadStemVol > 0,
                          offText: '关',
                          onActionText: '静音',
                          onToggle: () => {
                            if (steadyTempo) {
                              setSteadyTempo(false)
                              setLeadStemVol((v) => (v > 0 ? v : 75))
                              return
                            }
                            setLeadStemVol((v) => (v > 0 ? 0 : 75))
                          },
                        }}
                      />
                    )}

                    <button
                      type="button"
                      className={`ws-inline-toggle ${steadyTempo ? 'on' : ''}`}
                      onClick={() => setSteadyTempo((v) => !v)}
                      aria-pressed={steadyTempo}
                    >
                      <span className="ws-inline-toggle-label">
                        <span>恒定节拍</span>
                        <span className="ws-inline-toggle-sub">
                          {steadyTempo ? '无损恒定 BPM' : '跟随原曲弹性速度'}
                        </span>
                      </span>
                      <span className="ws-toggle-pill">{steadyTempo ? '开' : '关'}</span>
                    </button>

                    <div className="ws-tracks-section">
                      <div className="ws-tracks-head">
                        <span>
                          分轨混音 <span className="faint num">({activeTrackCount}/{audioTracks.length})</span>
                        </span>
                        <span className="ws-tracks-actions">
                          {soloTrack && (
                            <button
                              type="button"
                              className="ws-tracks-action accent"
                              onClick={() => engineRef.current?.setTrackSolo(null)}
                            >
                              取消独奏
                            </button>
                          )}
                          {audioTracks.length > 0 && (
                            <button type="button" className="ws-tracks-action" onClick={handleToggleAllTracksMute}>
                              {allTracksMuted ? '恢复全部' : '全部静音'}
                            </button>
                          )}
                        </span>
                      </div>

                      <div className="tracks">
                        {/* Pinned Top Row: SheetSage Score Melody (ch 14) — Default OFF */}
                        {(() => {
                          const isGuideSolo = soloTrack === SCORE_MELODY_TRACK_KEY
                          const isGuideOn = isGuideSolo || synthGuideVol > 0
                          const isGuideDimmed = !isGuideOn || (Boolean(soloTrack) && !isGuideSolo)
                          const guideSliderPct = isGuideSolo ? Math.max(75, synthGuideVol) : synthGuideVol
                          const hasPresetInList = CURATED_GM_OPTIONS.some((o) => o.program === guideProgram)
                          return (
                            <div className={`ws-track-row pinned ${isGuideDimmed ? 'muted' : ''}`}>
                              <button
                                type="button"
                                className="ws-track-mute-btn"
                                onClick={() => {
                                  if (isGuideSolo) {
                                    engineRef.current?.setTrackSolo(null)
                                    setSynthGuideVol(0)
                                  } else {
                                    setSynthGuideVol((v) => (v > 0 ? 0 : 80))
                                  }
                                }}
                                title={isGuideOn ? '关闭谱面主旋律' : '开启谱面主旋律（SheetSage）'}
                              >
                                <span className="dot" style={{ color: isGuideOn ? 'var(--accent)' : 'var(--text-3)' }} />
                                <span className="ellipsis" style={{ flex: 1 }}>谱面主旋律</span>
                                {isGuideOn && <span className="ws-track-pin-tag">核对谱面</span>}
                              </button>
                              <button
                                type="button"
                                className={`ws-track-solo ${isGuideSolo ? 'on' : ''}`}
                                onClick={() => engineRef.current?.setTrackSolo(SCORE_MELODY_TRACK_KEY)}
                                title={isGuideSolo ? '取消独奏谱面主旋律' : '独奏谱面主旋律（核对谱面）'}
                                aria-label="独奏谱面主旋律"
                                aria-pressed={isGuideSolo}
                              >
                                S
                              </button>
                              <select
                                className="ws-track-prog"
                                aria-label="谱面主旋律音色"
                                title="切换谱面主旋律音色"
                                value={String(guideProgram)}
                                onChange={(e) => updateGuideProgram(Number(e.target.value))}
                              >
                                {!hasPresetInList && (
                                  <option value={guideProgram}>{gmProgramLabel(guideProgram)}</option>
                                )}
                                {CURATED_GM_OPTIONS.map((opt) => (
                                  <option key={opt.program} value={opt.program}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                              <input
                                type="range"
                                className="range ws-track-vol"
                                min={0}
                                max={150}
                                value={Math.min(150, guideSliderPct)}
                                aria-label="谱面主旋律音量"
                                onChange={(e) => setSynthGuideVol(+e.target.value)}
                                style={{ ['--p' as never]: `${Math.min(100, (Math.min(150, guideSliderPct) / 150) * 100)}%` }}
                              />
                            </div>
                          )
                        })()}

                        {/* MIDI Tracks */}
                        {audioTracks.map((tr) => {
                          const isMelodyTr = !tr.drum && isMelodyTrackName(tr.name)
                          const maxVolPct = 150
                          const isMuted = Boolean(trackMutes[tr.name])
                          const isSolo = soloTrack === tr.name
                          const isSuppressed = source === 'midi_backing' && Boolean(tr.suppressedByMelodyRemoval)
                          const isDimmed = (Boolean(soloTrack) && !isSolo) || ((isMuted || isSuppressed) && !isSolo)
                          const volPct = Math.round((trackVolumes[tr.name] ?? 1) * 100)
                          const sliderPct = isMuted && !isSolo ? 0 : Math.min(maxVolPct, volPct)
                          return (
                            <div key={tr.name} className={`ws-track-row ${isMelodyTr ? 'is-melody' : ''} ${isDimmed ? 'muted' : ''}`}>
                              <button
                                type="button"
                                className="ws-track-mute-btn"
                                onClick={() => updateTrackMute(tr.name, !isMuted)}
                                title={isMuted ? `取消静音 ${tr.name}` : `静音 ${tr.name}`}
                              >
                                <span
                                  className="dot"
                                  style={{
                                    color: isDimmed ? 'var(--text-3)' : tr.drum ? 'var(--inst)' : 'var(--accent)',
                                  }}
                                />
                                <span className="ellipsis" style={{ flex: 1 }}>{tr.name.replace(/_/g, ' ')}</span>
                                {isSuppressed && !isSolo ? (
                                  <span className="ws-track-sup-tag">已去旋律</span>
                                ) : isMuted && !isSolo ? (
                                  <span className="ws-track-mute-tag">静音</span>
                                ) : null}
                              </button>
                              <button
                                type="button"
                                className={`ws-track-solo ${isSolo ? 'on' : ''}`}
                                onClick={() => engineRef.current?.setTrackSolo(isSolo ? null : tr.name)}
                                title={isSolo ? '取消独奏' : `独奏 ${tr.name}`}
                                aria-label={`独奏 ${tr.name}`}
                                aria-pressed={isSolo}
                              >
                                S
                              </button>
                              {!tr.drum ? (
                                <select
                                  className={`ws-track-prog ${tr.programOverride != null ? 'overridden' : ''}`}
                                  aria-label={`${tr.name} 音色`}
                                  title={`原轨：${gmProgramLabel(tr.program)}（点击切换 GM 音色）`}
                                  value={tr.programOverride == null ? '' : String(tr.programOverride)}
                                  onChange={(e) => {
                                    const raw = e.target.value
                                    updateTrackProgram(tr.name, raw === '' ? null : Number(raw))
                                  }}
                                >
                                  <option value="">原轨 · {gmProgramLabel(tr.program)}</option>
                                  {CURATED_GM_OPTIONS.map((opt) => (
                                    <option key={opt.program} value={opt.program}>
                                      {opt.label}
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                <span className="ws-track-drum-tag">打击乐</span>
                              )}
                              <input
                                type="range"
                                className="range ws-track-vol"
                                min={0}
                                max={maxVolPct}
                                value={sliderPct}
                                aria-label={`${tr.name} 音量`}
                                onChange={(e) => {
                                  const nextPct = +e.target.value
                                  if (nextPct === 0) {
                                    updateTrackMute(tr.name, true)
                                  } else {
                                    if (isMuted) updateTrackMute(tr.name, false)
                                    updateTrackVolume(tr.name, nextPct / 100)
                                  }
                                }}
                                style={{ ['--p' as never]: `${Math.min(100, (sliderPct / maxVolPct) * 100)}%` }}
                              />
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </footer>

      {/* ========== 5. Right Glass Overlay Drawer (Progress & Debrief — NEVER reflows Verovio!) ========== */}
      <ProgressDrawer
        open={drawerOpen}
        song={detail}
        progress={progress}
        initialSessionId={drawerSessionId}
        onClose={() => setDrawerOpen(false)}
        onDrillInPlace={handleDrillInPlace}
        onToggleRepertoire={handleToggleRepertoire}
      />
    </div>
  )
}

function Fader({
  label,
  value,
  onChange,
  subtitle,
  quickToggle,
  disabled,
}: {
  label: string
  value: number
  onChange: (v: number) => void
  subtitle?: string
  quickToggle?: { on: boolean; offText?: string; onActionText?: string; onToggle: () => void }
  disabled?: boolean
}) {
  return (
    <div className={`fader ${disabled ? 'disabled' : ''}`}>
      <div className="fader-head">
        <span className="fader-label">{label}</span>
        <span className="fader-right">
          {quickToggle ? (
            quickToggle.on ? (
              <>
                <span className="fader-val num">{value}%</span>
                <button
                  type="button"
                  className="fader-quick-btn on"
                  onClick={quickToggle.onToggle}
                  title="点击关闭"
                >
                  {quickToggle.onActionText ?? '静音'}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="fader-quick-btn"
                onClick={quickToggle.onToggle}
                title="点击开启"
              >
                {quickToggle.offText ?? '关'}
              </button>
            )
          ) : (
            <span className={`fader-val num ${value === 0 ? 'is-off' : ''}`}>{value}%</span>
          )}
        </span>
      </div>
      {subtitle && <div className="fader-sub">{subtitle}</div>}
      <input
        type="range"
        className="range"
        min={0}
        max={100}
        value={value}
        disabled={disabled}
        aria-label={label}
        onChange={(e) => onChange(+e.target.value)}
        style={{ ['--p' as never]: `${value}%` }}
      />
    </div>
  )
}
