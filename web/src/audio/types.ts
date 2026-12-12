import type { TimeMapHelper } from './timemap'

export type AudioSourceMode = 'original' | 'backing' | 'midi' | 'midi_backing'
export type ScoreMelodyFilter = 'vocal' | 'inst' | 'all'
export type TimeStretchMode = 'worklet' | 'media-preserves-pitch' | 'native'
export type MidiSynthEngineType = 'spessasynth' | 'basic'

/** Special track key representing the pinned SheetSage score melody channel (`ch 14`) */
export const SCORE_MELODY_TRACK_KEY = '__score_melody__'

export function isMidiSourceMode(mode: AudioSourceMode): boolean {
  return mode === 'midi' || mode === 'midi_backing'
}

export interface AudioTrackInfo {
  name: string
  program: number
  /** Optional GM program override (0..127), or null when using the track's original MIDI program */
  programOverride: number | null
  drum: boolean
  noteCount: number
  /** True in `midi_backing` mode when this track (e.g. `melody`) is suppressed by smart melody removal */
  suppressedByMelodyRemoval: boolean
}

export interface TimeMapBar {
  index: number
  tick: number
  t: number
  meter: [number, number]
}

export interface TimeMapData {
  version?: number
  ppq: number
  /** Sorted [sourceTimeSec, tick] pairs */
  anchors: [number, number][]
  bars?: TimeMapBar[]
  pickupTicks?: number
}

export interface AudioMediaUrls {
  original?: string | null
  backing?: string | null
  lead?: string | null
  midi?: string | null
}

export interface SynthNoteEvent {
  t: number
  te: number
  pitch: number
  velocity?: number // 0..1
  /** Track tag from SheetSage: 0 = vocal melody, 1 = instrumental melody */
  tr?: 0 | 1
}

export interface MidiTrackData {
  name: string
  program: number
  drum: boolean
  /** [onsetSec, durationSec, pitch, velocity(0..127 or 0..1)] */
  notes: [number, number, number, number][]
}

export interface AudioLoadInput {
  songId: string
  duration: number
  urls?: AudioMediaUrls
  timeMap: TimeMapHelper
  /** Expected melody notes for synth guide track & optional MIDI melody removal */
  melody?: SynthNoteEvent[]
  /** Multi-track MIDI data (if already loaded as JSON; falls back to urls.midi if omitted) */
  tracks?: MidiTrackData[]
  /** Explicit Phase 2 full multi-track MIDI flag (auto-detected if omitted) */
  hasFullMidi?: boolean
}

export interface LoopRegion {
  startTime: number // source seconds
  endTime: number   // source seconds
}

export interface AudioCapabilities {
  originalLoaded: boolean
  backingLoaded: boolean
  leadLoaded: boolean
  midiLoaded: boolean
  /** True only when Phase 2 separated backing stems actually loaded */
  hasBackingStems: boolean
  /** True when multi-track accompaniment MIDI (Phase 2) is loaded, false for chord-only/melody fallback */
  hasFullMidi: boolean
  /** Active MIDI synthesizer engine ('spessasynth' with GeneralUser-GS or 'basic' fallback) */
  midiSynthEngine: MidiSynthEngineType
  usingStretchWorklet: boolean
  timeStretchMode: TimeStretchMode
  pitchShiftSupported: boolean
  effectiveSource: AudioSourceMode
  fallbackReason: string | null
  outputLatencySec: number
  stretchLatencySec: number
}

export interface ClockSnapshot {
  playing: boolean
  waiting: boolean
  sourceTime: number
  contextTime: number
  rate: number
  outputLatencySec: number
  startCtxTime: number
  startSourceTime: number
}

export interface AudioEngineState {
  loading: boolean
  /** True when active HTTP 206 streaming <audio> is waiting for network bytes (clears immediately on canplay/playing) */
  buffering: boolean
  playing: boolean
  waiting: boolean
  countingIn: boolean
  countInBeat: number | null
  sourceMode: AudioSourceMode
  rate: number
  transpose: number
  /** Master volume (0..1.2, default 0.85) for the active source (original / backing / midi) */
  backingGain: number
  /** Separated original lead stem volume (`lead.mp3`) in backing mode (default 0.0 = pure backing) */
  leadStemGain: number
  /** Optional synthetic melody cue volume across all modes (default 0.0 = OFF, never auto-plays) */
  synthGuideGain: number
  /** Backward-compatible alias reflecting synthGuideGain */
  guideGain: number
  /** Backward-compatible alias reflecting synthGuideGain */
  originalGuideGain: number
  /** Backward-compatible alias reflecting synthGuideGain */
  backingGuideGain: number
  /** Backward-compatible alias reflecting synthGuideGain */
  midiGuideGain: number
  metronomeEnabled: boolean
  metronomeVolume: number
  steadyTempo: boolean
  removeMelodyInMidi: boolean
  scoreMelodyFilter: ScoreMelodyFilter
  /** Currently soloed track (`null`, `SCORE_MELODY_TRACK_KEY`, or a MIDI track name) */
  soloTrack: string | null
  /** GM program (0..127) for the pinned `谱面主旋律` channel (`ch 14`) */
  guideProgram: number
  loop: LoopRegion | null
  loopEnabled: boolean
  tracks: AudioTrackInfo[]
  trackMutes: Record<string, boolean>
  trackVolumes: Record<string, number>
  midiSynthEngine: MidiSynthEngineType
  soundfontLoading: boolean
  soundfontProgress: number
  capabilities: AudioCapabilities
  error: string | null
}

export interface PlayOptions {
  countIn?: boolean
  countInBars?: number
}
