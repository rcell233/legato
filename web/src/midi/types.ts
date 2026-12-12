export type BreathCCMode = 'CC2' | 'CC7' | 'CC11' | 'Aftertouch' | 'Velocity'

export interface MidiDeviceInfo {
  id: string
  name: string
  manufacturer: string
  state: 'connected' | 'disconnected'
}

export interface MidiInputConfig {
  deviceId: string | 'all'
  channel: number | 'all' // 1..16 or 'all'
  inputTranspose: number  // semitones applied to incoming MIDI pitch
  /** Software transpose for EWI reading Eb (-9) / Bb (-14) charts while hardware stays in Concert C */
  softTransposeSemis: number
  breathCC: BreathCCMode
  breathThreshold: number // 0..1
  monophonicLegato: boolean
  latencyMs: number       // user calibration latency compensation in ms
  pitchBendRange: number  // semitones (default 2)
}

export interface MidiNoteOnEvent {
  type: 'noteon'
  pitch: number
  rawPitch: number
  velocity: number // 0..1
  channel: number  // 1..16
  performanceTime: number
  sourceTime: number
  fromKeyboard?: boolean
}

export interface MidiNoteOffEvent {
  type: 'noteoff'
  pitch: number
  rawPitch: number
  channel: number
  performanceTime: number
  sourceTime: number
  durationSec: number
  fromKeyboard?: boolean
}

export interface MidiBreathEvent {
  type: 'breath'
  value: number // 0..1
  raw: number   // 0..127
  performanceTime: number
}

export interface MidiPitchBendEvent {
  type: 'pitchbend'
  value: number     // -1..+1
  semitones: number // value * pitchBendRange
  performanceTime: number
}

export type MidiInputEvent =
  | MidiNoteOnEvent
  | MidiNoteOffEvent
  | MidiBreathEvent
  | MidiPitchBendEvent

export interface MidiAccessStatus {
  supported: boolean
  /** True when running in a secure context (HTTPS or localhost) where Web MIDI is permitted */
  isSecureContext: boolean
  /** True when Web MIDI is unavailable specifically due to non-HTTPS LAN HTTP context */
  insecureContextBlocked: boolean
  state: 'idle' | 'requesting' | 'granted' | 'denied' | 'unsupported' | 'error'
  error: string | null
  devices: MidiDeviceInfo[]
  activeDeviceId: string | 'all'
  keyboardInputEnabled: boolean
  keyboardBaseOctave: number
  lastNotePitch: number | null
  lastRawPitch: number | null
  breathValue: number
}

export type MonitorPatchName =
  | 'Alto Sax · Breath'
  | 'Tenor Sax · Breath'
  | 'Soprano Sax'
  | 'Flute'
  | 'Warm Lead'
  | 'Synth Lead'
  | 'Lyricon'

export interface MonitorSynthConfig {
  enabled: boolean
  patch: MonitorPatchName | string
  volume: number // 0..1
  pitchBendRange: number
}

export type CalibrationPhase = 'idle' | 'ready' | 'warmup' | 'recording' | 'done'

export interface CalibrationResult {
  medianMs: number
  rawMedianMs: number
  meanMs: number
  spreadMs: number
  validSamples: number
  discardedOutliers: number
  samplesMs: number[]
  beatSamples: Array<number | null>
  outlierBeatIndices: number[]
}

export interface CalibrationProgress {
  running: boolean
  phase: CalibrationPhase
  bpm: number
  totalWarmupClicks: number
  warmupClick: number
  warmupTapped: boolean
  totalClicks: number
  currentClick: number
  capturedTaps: number
  beatSamples: Array<number | null>
  samplesMs: number[]
  lastTapDeltaMs: number | null
  result: CalibrationResult | null
  error: string | null
}

export type JudgeStrictness = 'relaxed' | 'standard' | 'strict'
export type PracticeMode = 'follow' | 'wait' | 'rhythm'
export type JudgeVerdict = 'hit' | 'early' | 'late' | 'wrong' | 'miss' | 'extra'

export interface ExpectedNote {
  id: string
  t: number
  te: number
  pitch: number // concert MIDI pitch (before song transpose)
  s?: number    // 16th-note tick
  d?: number
  tr?: 0 | 1
  grace?: boolean
}

export interface JudgeNoteResult {
  noteId: string
  expectedPitch: number
  playedPitch: number | null
  verdict: Exclude<JudgeVerdict, 'extra'>
  deltaMs: number | null
  sustainRatio: number | null
  expectedTime: number
  playedTime: number | null
  /** True when matched via ±12st AI octave-tolerant judging */
  octaveShifted?: boolean
}

export interface JudgeUserNote {
  id: string
  t: number
  te: number
  p: number
  j: 'hit' | 'early' | 'late' | 'wrong' | 'miss'
  isExtra?: boolean
  active: boolean
  matchedNoteId: string | null
  deltaMs: number | null
}

export interface JudgeStats {
  enabled: boolean
  standby: boolean
  hit: number
  early: number
  late: number
  wrong: number
  miss: number
  extra: number
  combo: number
  bestCombo: number
  totalJudged: number
  /** Count of real user Note-On events (never incremented by misses) */
  userPlayedNotes: number
  /** Non-paused active play duration in seconds since first user note */
  activePlaySec: number
  /** Fraction [0..1] of expected notes in active range/loop covered by user attempts */
  coverageRatio: number
  /** Number of distinct bars covered by user attempts in active range/loop */
  coveredBars: number
  /** True when take meets Minimum Viable Take threshold (>=8 notes && >=10s && (>=40% || >=4 bars)) */
  isViableTake: boolean
  /** Count of hits rescued by ±12st octave tolerance */
  octaveTolerantHits: number
  accuracy: number // 0..1
  meanDeviationMs: number
  stdDeviationMs: number
  meanSustain: number // 0..1
  recentDevsMs: number[]
}

export interface JudgeConfig {
  /** When false (default), judge stays in Standby mode: advance() emits zero misses */
  enabled?: boolean
  strictness: JudgeStrictness
  mode: PracticeMode
  songTranspose: number
  rate: number
  allowOctaveError?: boolean
  /** Default true: allow ±12st octave tolerance on instrumental notes (tr === 1) */
  octaveTolerantInstrumental?: boolean
  /** 16th-note ticks per bar for coveredBars calculation (default 16) */
  ticksPerBar?: number
  loopRange?: { startTime: number; endTime: number } | null
}

export interface JudgeAdvanceResult {
  newlyJudged: JudgeNoteResult[]
  waitingNote: ExpectedNote | null
}

export interface JudgeSessionPayload {
  stats: JudgeStats
  notes: JudgeNoteResult[]
  extras: Array<{ pitch: number; time: number; durationSec: number }>
  strictness: JudgeStrictness
  mode: PracticeMode
  transpose: number
  rate: number
}
