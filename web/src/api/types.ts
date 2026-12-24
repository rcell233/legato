/** Shared DTO types matching backend REST + WebSocket API (see board #7). */

export type SongStatus = 'ready' | 'processing' | 'queued' | 'failed' | 'cancelled'
export type RawSongStatus = 'queued' | 'processing' | 'score_ready' | 'full_ready' | 'failed' | 'cancelled'
export type MelodySource = 'vocal' | 'inst' | 'mixed' | 'unknown'
export type Stage = 'intro' | 'sectional' | 'through' | 'tempo' | 'full' | 'mastered'

export interface ProgressSummaryDTO {
  stage: Stage
  completion: number
  currentTempo: number | null
  fastest: number | null
  bottleneck: string | null
}

export type RepertoireStatus = 'queued' | 'learning' | 'mastered'

export interface SongDTO {
  id: string
  file: string
  relPath?: string
  title: string
  artist: string
  album?: string
  ext: string
  sizeMB: number
  hasLyrics: boolean
  hasCover?: boolean
  coverUrl?: string | null
  genre: string
  bpm: number
  key: string
  duration: number
  difficulty: number
  bestKeyDifficulty: number
  bestKeyOffset?: number
  melody: MelodySource
  status: SongStatus
  rawStatus: RawSongStatus
  hasScore: boolean
  hasStems: boolean
  hasMidi: boolean
  hasMix: boolean
  progress: number
  stage?: string | null
  error?: string | null
  sessions: number
  best: number
  mastery: 'new' | 'learning' | 'mastered'
  lastPracticed?: number | null
  instrument: string
  hue: number
  inRepertoire?: boolean
  repertoireStatus?: RepertoireStatus
  repertoireAddedAt?: number | null
  progressSummary?: ProgressSummaryDTO | null
}

export interface SongCounts {
  total: number
  ready: number
  scoreReady: number
  fullReady: number
  processing: number
  queued: number
  failed: number
}

export interface SongsListParams {
  page?: number
  pageSize?: number
  q?: string
  status?: string
  source?: string
  trackFilter?: string
  keyPcs?: string
  genre?: string
  maxDiff?: number
  maxBpm?: number
  allowTranspose?: boolean
  sort?: string
}

export interface SongsListResponse {
  songs: SongDTO[]
  genres: string[]
  counts: SongCounts
  total?: number
  filteredTotal?: number
  page?: number
  pageSize?: number
  totalPages?: number
  paginated?: boolean
}

export interface ScanLibraryOptions {
  enqueue?: boolean
  includeFull?: boolean
  recursive?: boolean
  requeueFailed?: boolean
  fullRescan?: boolean
}

export interface ScanLibraryResponse {
  ok?: boolean
  musicDir?: string
  mountAvailable?: boolean
  mountError?: string | null
  recursive?: boolean
  fullRescan?: boolean
  requeueFailed?: boolean
  discovered?: number
  scanned?: number
  added?: number
  updated?: number
  skipped?: number
  skippedErrors?: number
  importedPrecomputed?: string[]
  removed?: number
  total?: number
  totalSongs?: number
  queued?: number
  queuedJobs?: number
  enqueued?: number
  requeued?: number
  requeuedFailed?: number
  failed?: number
  counts?: SongCounts
}

export interface SongMediaUrls {
  original: string
  lead?: string | null
  backing?: string | null
  midi?: string | null
  cover?: string | null
}

export interface SongDetailDTO extends SongDTO {
  artifacts?: Record<string, unknown>
  mediaUrls: SongMediaUrls
}

export interface MelNoteDTO {
  id: string
  s: number
  d: number
  p: number
  tr: 0 | 1
  t: number
  te: number
  tick?: number
  dur?: number
  pitch?: number
  track?: 0 | 1
  tEnd?: number
  quantErr?: number
  confidence?: number
  grace?: boolean
  tieNext?: boolean
}

export interface ChordDTO {
  s: number
  l: string
  tick?: number
  dur?: number
  label?: string
}

export interface SectionDTO {
  id: string
  label: string
  kind: 'intro' | 'verse' | 'pre' | 'chorus' | 'bridge' | 'interlude' | 'solo' | 'outro'
  bar0: number
  bar1: number
  source: MelodySource
  difficulty: number
  nps: number
  maxLeap: number
  bpm: number
  radar: number[]
}

export interface LyricLineDTO {
  t: number
  text: string
}

export interface TrackDTO {
  name: string
  program: number
  drum: boolean
  notes: [number, number, number, number][]
}

export interface ScoreModelDTO {
  ppq?: number
  bar0: number
  bar1: number
  bpm: number
  key: string
  meter: [number, number]
  duration?: number
  beats: number[]
  firstDownbeatIndex: number
  melody: MelNoteDTO[]
  chords: ChordDTO[]
  sections: SectionDTO[]
  tracks?: TrackDTO[]
  lyrics?: LyricLineDTO[]
  keySegments?: { tick: number; key: string; major?: string }[]
  meterSegments?: { tick: number; meter: [number, number] }[]
}

export interface TimeMapDTO {
  version?: number
  ppq: number
  bpm: number
  pickupTicks: number
  firstDownbeatIndex: number
  beats: number[]
  anchors: [number, number][]
  bars?: { index: number; tick: number; t: number; meter: [number, number] }[]
}

export interface StemInfoDTO {
  name: string
  available: boolean
  url?: string | null
  peaks: number[]
}

export interface TranscriptionStageDTO {
  id?: string
  label: string
  done: boolean
  active?: boolean
}

export interface TranscriptionDTO {
  song: SongDTO
  status: RawSongStatus | SongStatus
  hasStems: boolean
  hasMidi: boolean
  stages: (string | TranscriptionStageDTO)[]
  tracks: TrackDTO[]
  stems: StemInfoDTO[]
  melody: MelNoteDTO[]
  chords: ChordDTO[]
  sections: SectionDTO[]
  beats: number[]
  firstDownbeatIndex: number
  key: string
  bpm: number
  meter: [number, number]
  duration: number
  elapsedSec?: number | null
  models?: string | Record<string, string>
}

export type SegmentLengthMode = 'long' | 'standard' | 'short' | 'all'
export type SegmentSortMode = 'recommended' | 'diff_asc' | 'diff_desc' | 'nps_asc' | 'bars_desc'
export type SegmentLevel = 'section' | 'combo' | 'phrase' | string

export interface SegmentDTO {
  id: string
  songId: string
  song: SongDTO
  level?: SegmentLevel
  label: string
  kind?: string
  bars: [number, number]
  barCount?: number
  bar0: number
  bar1: number
  tStart: number
  tEnd: number
  durationSec?: number
  bpm: number
  difficulty: number
  notesPerSec?: number
  peakNotesPerSec?: number
  effectiveNps?: number
  source: 'vocal' | 'inst' | 'mixed'
  radar: number[]
  tags: string[]
  low: number
  high: number
  breath: number
  confidence?: number
  fit: boolean
  recommendedTranspose?: number | null
  noteCount?: number
  coverage?: number
  avgConfidence?: number
  previewNotes?: { s: number; d: number; p: number; tr?: number }[]
}

export interface SegmentsListParams {
  q?: string
  kinds?: string[]
  source?: string
  bpmMin?: number
  bpmMax?: number
  dMin?: number
  dMax?: number
  tags?: string[]
  instrument?: string
  allowTranspose?: boolean
  fitOnly?: boolean
  curated?: number | boolean
  level?: string
  limit?: number
  page?: number
  pageSize?: number
  lengthMode?: SegmentLengthMode
  sort?: SegmentSortMode
}

export interface SegmentsResponse {
  totalSongsReady: number
  totalSegments: number
  filteredTotal?: number
  matched?: number
  page?: number
  pageSize?: number
  totalPages?: number
  paginated?: boolean
  lengthMode?: SegmentLengthMode
  sort?: SegmentSortMode
  segments: SegmentDTO[]
}

export interface SessionNotePayload {
  noteId: string
  bar: number
  beatPos: number
  expectedPitch: number
  playedPitch?: number | null
  result: 'hit' | 'early' | 'late' | 'wrong' | 'miss' | 'extra'
  deltaMs: number
  holdRatio: number
}

export interface CreateSessionPayload {
  songId: string
  startedAt?: number
  endedAt?: number
  durationSec: number
  barStart: number
  barEnd: number
  sectionLabel?: string
  tempoPct: number
  keyOffset: number
  instrument: string
  source: 'original' | 'backing' | 'midi'
  mode: 'follow' | 'wait' | 'rhythm'
  strictness: 'relaxed' | 'standard' | 'strict'
  guideVolume: number
  scoreVisible?: boolean
  completed: boolean
  accuracy: number | null
  isAcoustic?: boolean
  hit: number
  early: number
  late: number
  wrong: number
  miss: number
  maxCombo: number
  holdPct: number
  meanDevMs: number
  stdDevMs: number
  stats?: Record<string, unknown>
  notes: SessionNotePayload[]
}

export interface CreateSessionResponse {
  sessionId: number | string
  accuracy?: number | null
  isAcoustic?: boolean
  newRecords: string[]
  progress?: SongProgressDTO | null
}

interface PerformanceInput {
  inputKind?: import('../input/preferences').RecordedInput
  acousticInstrument?: string
  readingOctave?: -12 | 0 | 12
}

export interface SessionReportDTO {
  session: PerformanceInput & {
    id: number | string
    songId: string
    startedAt?: number
    endedAt?: number
    daysAgo?: number
    time?: string
    durationSec: number
    barStart: number
    barEnd: number
    sectionLabel?: string
    tempoPct: number
    keyOffset: number
    instrument: string
    source: string
    mode: string
    strictness: string
    guideVolume: number
    scoreVisible?: boolean
    completed?: boolean
    accuracy: number | null
    isAcoustic?: boolean
    hit: number
    early: number
    late: number
    wrong: number
    miss: number
    maxCombo: number
    holdPct: number
    meanDevMs: number
    stdDevMs: number
  }
  song: SongDTO
  barErrors: { bar: number; errorRate: number }[]
  sections?: { id: string; label: string; bar0: number; bar1: number }[]
  timingHistogram: number[]
  beatPositionStats: { label: string; meanDevMs: number; accuracy: number; count?: number }[]
  pitchConfusions: { expected: string; played: string; expectedMidi?: number; playedMidi?: number; count: number; reason?: string }[]
  history: { sessionId?: string; daysAgo: number; acc: number; speed: number }[]
  nextSteps: { title: string; detail: string; bar0?: number; bar1?: number; tempo?: number }[]
  deltaAccuracy?: number | null
  deltaStdMs?: number | null
}

export interface ProgressCellDTO {
  acc: number
  date: number
}

export interface SecProgressDTO {
  id?: string
  label: string
  bars: number
  bar0: number
  cells: (ProgressCellDTO | null)[]
}

export interface KeyProgressDTO {
  offset: number
  sections: SecProgressDTO[]
}

export interface RunLogDTO extends PerformanceInput {
  sessionId?: number | string
  daysAgo: number
  time: string
  minutes: number
  range: string
  tempo: number
  keyOffset: number
  acc: number | null
  record?: string | null
  guide: number
  memory: boolean
}

export interface NextStepDTO {
  title: string
  detail: string
  tempo: number
  section?: string
  bar0?: number
  bar1?: number
}

export interface SessionSummaryDTO extends PerformanceInput {
  id: number | string
  songId: string
  song?: SongDTO
  startedAt?: number
  endedAt?: number
  daysAgo: number
  time?: string
  durationSec: number
  barStart: number
  barEnd: number
  sectionLabel?: string
  tempoPct: number
  keyOffset: number
  instrument: string
  source: string
  mode: string
  completed?: boolean
  accuracy: number | null
  isAcoustic?: boolean
  hit?: number
  early?: number
  late?: number
  wrong?: number
  miss?: number
  meanDevMs?: number
  stdDevMs?: number
}

export interface SessionsListResponse {
  sessions: SessionSummaryDTO[]
  stats?: {
    totalMinutes: number
    totalSessions?: number
    practicedSongs: number
    tempoOrAbove?: number
    streakDays: number
  }
  calendar?: { date?: string; daysAgo: number; minutes: number }[]
}

export interface ContinuePracticeDTO {
  song: SongDTO
  sectionLabel?: string
  bar0?: number
  bar1?: number
  bestAcc?: number | null
  currentTempo?: number | null
  targetTempo?: number | null
  sessions?: number
  lastDaysAgo?: number | null
  latestSessionId?: number | string | null
  isAcoustic?: boolean
  hint?: string
}

export interface SongProgressDTO {
  practiced?: boolean
  song: SongDTO
  inRepertoire?: boolean
  repertoireStatus?: RepertoireStatus
  repertoireAddedAt?: number | null
  stale?: boolean
  stage: Stage
  stageDates: (number | null)[]
  keys: KeyProgressDTO[]
  completion: number
  currentTempo: number | null
  fastest: number | null
  bottleneck: string | null
  best: {
    daysAgo: number
    tempo: number
    keyOffset: number
    range: string
    acc: number
    guide: number
    memory: boolean
    full: boolean
    source?: string
    strictness?: string
  } | null
  history: { daysAgo: number; tempo: number }[]
  logs: RunLogDTO[]
  totalMinutes: number
  sessions: number
  lastDaysAgo: number | null
  reviewDue: boolean
  nextSteps?: NextStepDTO[]
  latestSessionId?: number | string | null
}

export interface RepertoireResponse {
  stats: {
    totalMinutes: number
    practicedSongs: number
    repertoireCount?: number
    masteredCount?: number
    tempoOrAbove: number
    streakDays: number
  }
  calendar: { date?: string; daysAgo: number; minutes: number }[]
  reviewDue: SongProgressDTO[]
  staleSongs?: SongProgressDTO[]
  continueItem?: ContinuePracticeDTO | null
  repertoire?: SongProgressDTO[]
  recentUnlisted?: SongProgressDTO[]
  items: SongProgressDTO[]
}

export interface TodayResponse {
  dateLabel: string
  continuePractice: {
    song: SongDTO
    sectionLabel: string
    bar0: number
    bar1: number
    bestAcc: number
    currentTempo: number
    targetTempo: number
    sessions: number
    hint?: string
    latestSessionId?: string
  } | null
  todayGoal: {
    minutes: number
    targetMinutes: number
    streakDays: number
    weekMinutes: number[]
  }
  reviews: {
    cardId?: string
    songId?: string
    song: SongDTO
    label: string
    bars: string
    bar0?: number
    bar1?: number
    due: string
    overdue?: boolean
    score: number
    previewNotes?: { s: number; d: number; p: number; tr?: number }[]
  }[]
  recommendations: {
    song: SongDTO
    sectionLabel?: string
    bar0?: number
    bar1?: number
    difficulty: number
    predictedAccuracy?: number
  }[]
  insight: {
    title: string
    detail: string
    sessionId?: number | string | null
    songId?: string | null
  } | null
}

export interface JobDTO {
  id: number
  songId: string
  songTitle?: string
  title?: string
  artist?: string
  hue?: number
  hasCover?: boolean
  duration?: number
  playable?: boolean
  latest?: boolean
  startedAt?: number | null
  finishedAt?: number | null
  stage: 'score_fast' | 'full_stems' | string
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
  priority: number
  progress: number
  step?: string | null
  label?: string | null
  error?: string | null
  createdAt?: number
  updatedAt?: number
}

export type GpuMode = 'remote' | 'local' | 'disabled'

export interface JobsResponse {
  counts?: Record<string, number>
  total?: number
  runningCount?: number
  jobs: JobDTO[]
  running: JobDTO[]
  queuedCount: number
  workerAlive: boolean
  gpuMode?: GpuMode
  gpuOnline?: boolean
  gpuDetail?: string | null
}

export interface HealthResponse {
  ok: boolean
  authEnabled?: boolean
  songsTotal: number
  scoreReady: number
  fullReady: number
  workerAlive: boolean
  gpuMode?: GpuMode
  gpuOnline?: boolean
  gpuDetail?: string | null
  musicDir: string
  dataDir: string
}

export interface DeviceProfileDTO {
  id: string | number
  name: string
  midiDeviceName?: string
  breathCC: string
  inputTranspose: number
  latencyMs: number
  monitorSynth: boolean
  monitorPatch: string
  isDefault?: boolean
}

export interface WsJobEvent {
  type: 'snapshot' | 'job_update' | 'job_done' | 'job_error' | 'job_cancelled' | 'scan_complete'
  jobId?: number
  status?: string
  job?: JobDTO
  jobs?: JobDTO[]
  running?: JobDTO[]
  queuedCount?: number
  workerAlive?: boolean
  gpuMode?: GpuMode
  gpuOnline?: boolean
  gpuDetail?: string | null
  songId?: string
  song_id?: string
  stage?: string
  progress?: number
  step?: string
  label?: string
  error?: string
  scanned?: number
  added?: number
  total?: number
  queued?: number
  enqueued?: number
  requeued?: number
}
