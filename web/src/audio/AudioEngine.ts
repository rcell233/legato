import { HeardLatencyTracker, MediaClockPLL } from './mediaClockPll'
import {
  filterMelodyFromTracks,
  isVocalHarmonyTrackName,
  isVocalMelodyTrackName,
  normalizeTracks,
  parseMidiArrayBuffer,
} from './midiParser'
import {
  canUseSpessaSynth,
  disposeSpessaForContext,
  ensureSpessaReady,
  getSpessaIfReady,
  getSpessaState,
  subscribeSpessaState,
} from './spessaBridge'
import { canUseAudioWorklet, StretchAudioChannel, type ChannelSourceAsset } from './stretchPlayer'
import { SynthEngine } from './synth'
import { TimeMapHelper } from './timemap'
import {
  isMidiSourceMode,
  SCORE_MELODY_TRACK_KEY,
  type AudioCapabilities,
  type AudioEngineState,
  type AudioLoadInput,
  type AudioMediaUrls,
  type AudioSourceMode,
  type ClockSnapshot,
  type LoopRegion,
  type MidiSynthEngineType,
  type MidiTrackData,
  type PlayOptions,
  type ScoreMelodyFilter,
  type SynthNoteEvent,
  type TimeStretchMode,
} from './types'

const MAX_BUFFER_CACHE = 24
const SCHEDULER_INTERVAL_MS = 25
/** 200ms lookahead guarantees >115ms scheduling headroom even after ~80ms Worker SpessaSynth latency compensation. */
const SCHEDULER_LOOKAHEAD_SEC = 0.20
/** Grace window before start/seek/loop downbeat to catch anticipated beat-1 attacks (e.g. -9ms to -45ms). */
const START_PICKUP_GRACE_SEC = 0.06

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

/**
 * Master Clock & Multi-Track Audio Engine for Legato.
 *
 * Uses a single Web Audio `AudioContext` as the authoritative clock (`ctx.currentTime` +
 * `getOutputTimestamp()` / `outputLatency`), supporting:
 * - `original`: original song audio + optional synth guide melody
 * - `backing`: phase-locked `backing` + `lead` streams (auto-falls back to `original` or `midi`)
 * - `midi`: multi-track Web Audio GM synth with per-track mute/volume, melody removal,
 *           lossless tempo/pitch change, and optional steady-tempo straightening
 * - Real-time SignalsmithStretch WASM/AudioWorklet time-stretch & pitch-shift (+ native fallback)
 * - Accurate Web Audio metronome & 1-bar count-in
 * - Sample-accurate A-B loop & Wait-mode freeze/resume
 */
export class AudioEngine {
  private ctx: AudioContext | null = null
  private audioMasterGain: GainNode | null = null
  private synth: SynthEngine | null = null

  private originalChannel: StretchAudioChannel | null = null
  private backingChannel: StretchAudioChannel | null = null
  private leadChannel: StretchAudioChannel | null = null

  // LRU in-memory decoded AudioBuffer cache keyed by URL (used ONLY for on-demand Worklet pitch-shift)
  private readonly bufferCache = new Map<string, AudioBuffer>()

  // Loaded song data & lazy source URLs
  private songId = ''
  private duration = 0
  private timeMap: TimeMapHelper = TimeMapHelper.fromBeats([0, 0.5, 1, 1.5], 0, [4, 4])
  private melody: SynthNoteEvent[] = []
  private urls: AudioMediaUrls = {}
  private explicitTracksInput: MidiTrackData[] | null = null
  private hasFullMidiOverride: boolean | undefined = undefined
  private rawTracks: MidiTrackData[] = []
  private filteredTracks: MidiTrackData[] = []
  private suppressedTracks = new Set<string>()
  private loadSeq = 0
  private sourceSwitchToken = 0
  private loadPromise: Promise<AudioCapabilities> | null = null
  private sourcePrepPromise: Promise<void> | null = null
  private playIntentToken = 0
  private disposed = false

  // Per-source lazy load state for the current song
  private originalState: 'unloaded' | 'streaming' | 'worklet' | 'failed' = 'unloaded'
  private backingState: 'unloaded' | 'streaming' | 'worklet' | 'failed' = 'unloaded'
  private leadState: 'unloaded' | 'streaming' | 'worklet' | 'failed' = 'unloaded'
  private midiState: 'unloaded' | 'loaded' | 'failed' = 'unloaded'
  private midiFromExternal = false
  private leadOverlayLoadPromise: Promise<void> | null = null
  private leadOverlayLoadingWorklet = false
  private lastBackingLeadResyncHeardCtx = -Infinity
  private pendingResumeAfterPrep = false
  private prepTargetMode: AudioSourceMode | null = null
  private prepTargetWorklet = false

  // Playback & clock state
  private loading = false
  private buffering = false
  private bufferingHoldTime: number | null = null
  private playing = false
  private waiting = false
  private countingIn = false
  private countInBeat: number | null = null
  private countInTimers: number[] = []
  private countInToken = 0

  private sourceMode: AudioSourceMode = 'original'
  private rate = 1.0
  private transpose = 0
  private backingGain = 0.85
  private leadStemGain = 0.0
  private synthGuideGain = 0.0
  private metronomeEnabled = false
  private metronomeVolume = 0.7
  private steadyTempo = false
  private removeMelodyInMidi = true
  private scoreMelodyFilter: ScoreMelodyFilter = 'vocal'
  private soloTrack: string | null = null
  private guideProgram = 66
  private loop: LoopRegion | null = null
  private loopEnabled = false
  private trackMutes: Record<string, boolean> = {}
  private trackVolumes: Record<string, number> = {}
  private trackProgramOverrides: Record<string, number | null> = {}
  private midiSynthEngine: MidiSynthEngineType = 'basic'
  private soundfontLoading = false
  private soundfontProgress = 0
  private unsubSpessa: (() => void) | null = null
  private error: string | null = null

  // Master clock anchors (unified heard-time domain + edge-sampled rate-limited PLL)
  private readonly latencyTracker = new HeardLatencyTracker()
  private readonly pll = new MediaClockPLL()
  private startSteadyQ = 0
  private pausedSourceTime = 0

  // Lookahead scheduler state
  private schedulerTimer: number | null = null
  private scheduledUntilSourceT = 0
  private scheduledUntilSteadyQ = 0

  // Capabilities
  private capabilities: AudioCapabilities = {
    originalLoaded: false,
    backingLoaded: false,
    leadLoaded: false,
    midiLoaded: false,
    hasBackingStems: false,
    hasFullMidi: false,
    midiSynthEngine: 'basic',
    usingStretchWorklet: false,
    timeStretchMode: 'media-preserves-pitch',
    pitchShiftSupported: true,
    effectiveSource: 'original',
    fallbackReason: null,
    outputLatencySec: 0,
    stretchLatencySec: 0,
  }

  // Event listeners
  private readonly stateListeners = new Set<(s: AudioEngineState) => void>()
  private readonly loopRestartListeners = new Set<() => void>()
  private readonly endedListeners = new Set<() => void>()
  private readonly countInListeners = new Set<(remaining: number | null, beatIndex: number) => void>()

  /** Get or lazily create the single shared AudioContext */
  getContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      this.ctx = new AudioCtx({ latencyHint: 'interactive' })
      this.audioMasterGain = this.ctx.createGain()
      this.audioMasterGain.gain.value = 0.95
      this.audioMasterGain.connect(this.ctx.destination)

      this.synth = new SynthEngine(this.ctx)
      this.synth.setMidiBusGain(this.backingGain)
      this.synth.setGuideProgram(this.guideProgram)
      this.synth.setGuideGain(this.getEffectiveGuideGain())
      this.synth.setMetronomeGain(this.metronomeVolume)

      this.originalChannel = new StretchAudioChannel(this.ctx, this.audioMasterGain, this.backingGain)
      this.backingChannel = new StretchAudioChannel(this.ctx, this.audioMasterGain, this.backingGain)
      this.leadChannel = new StretchAudioChannel(this.ctx, this.audioMasterGain, this.leadStemGain)
      const onBuf = () => this.handleChannelBufferingChange()
      this.originalChannel.setBufferingListener(onBuf)
      this.backingChannel.setBufferingListener(onBuf)
      this.leadChannel.setBufferingListener(onBuf)

      // Sync SpessaSynth loading/ready status whenever lazy SoundFont load runs on this AudioContext
      if (!this.unsubSpessa) {
        this.unsubSpessa = subscribeSpessaState((st, pct) => {
          if (this.disposed || !this.ctx) return
          const isReady = getSpessaIfReady(this.ctx) !== null
          const nextEngine: MidiSynthEngineType = isReady ? 'spessasynth' : 'basic'
          const nextLoading = st === 'loading'
          const nextPct = isReady ? 100 : pct
          const changed =
            nextEngine !== this.midiSynthEngine ||
            nextLoading !== this.soundfontLoading ||
            nextPct !== this.soundfontProgress
          this.midiSynthEngine = nextEngine
          this.soundfontLoading = nextLoading
          this.soundfontProgress = nextPct
          this.capabilities.midiSynthEngine = nextEngine
          if (isReady) {
            this.synth?.syncSpessaChannels()
          }
          if (changed) this.emitState()
        })
      }
    }
    return this.ctx
  }

  /**
   * Lazily trigger GeneralUser-GS.sf2 + SpessaSynth initialization (WorkletSynthesizer on
   * Secure Context, or Web Worker SpessaSynthProcessor on plain LAN HTTP).
   * Called ONLY when entering MIDI mode or explicitly raising `synthGuideGain > 0`.
   */
  private triggerLazySpessaLoad(): void {
    const ctx = this.ctx
    if (!ctx || this.disposed) return
    if (!canUseSpessaSynth(ctx)) {
      this.midiSynthEngine = 'basic'
      this.soundfontLoading = false
      this.soundfontProgress = 0
      this.capabilities.midiSynthEngine = 'basic'
      return
    }
    const existing = getSpessaIfReady(ctx)
    if (existing) {
      if (this.midiSynthEngine !== 'spessasynth') {
        this.midiSynthEngine = 'spessasynth'
        this.soundfontLoading = false
        this.soundfontProgress = 100
        this.capabilities.midiSynthEngine = 'spessasynth'
        this.synth?.syncSpessaChannels()
        this.emitState()
      }
      return
    }
    const curState = getSpessaState(ctx)
    if (curState.state === 'fallback') return

    void ensureSpessaReady(ctx).then((inst) => {
      if (this.disposed || this.ctx !== ctx) return
      if (inst) {
        this.midiSynthEngine = 'spessasynth'
        this.soundfontLoading = false
        this.soundfontProgress = 100
        this.capabilities.midiSynthEngine = 'spessasynth'
        this.synth?.configureSpessaTracks(
          this.rawTracks.map((tr) => ({
            name: tr.name,
            program: this.trackProgramOverrides[tr.name] ?? tr.program,
            drum: tr.drum,
          })),
        )
        this.applyMixerGains()
        this.emitState()
      } else {
        this.midiSynthEngine = 'basic'
        this.soundfontLoading = false
        this.soundfontProgress = 0
        this.capabilities.midiSynthEngine = 'basic'
        this.emitState()
      }
    })
  }

  async ensureResumed(): Promise<AudioContext> {
    const ctx = this.getContext()
    if (ctx.state === 'suspended') {
      await ctx.resume()
    }
    return ctx
  }

  /**
   * Register song metadata & lazy URLs, and load ONLY the active audio source using
   * instant native HTTP 206 streaming (zero eager downloads of unused stems or MIDI).
   */
  load(input: AudioLoadInput): Promise<AudioCapabilities> {
    this.loadSeq++
    this.sourceSwitchToken++
    this.sourcePrepPromise = null
    this.leadOverlayLoadPromise = null
    this.leadOverlayLoadingWorklet = false
    this.lastBackingLeadResyncHeardCtx = -Infinity
    this.pendingResumeAfterPrep = false
    this.prepTargetMode = null
    this.prepTargetWorklet = false
    const seq = this.loadSeq
    const promise = this.loadInternal(input, seq)
    this.loadPromise = promise
    void promise.finally(() => {
      if (this.loadPromise === promise) {
        this.loadPromise = null
      }
    })
    return promise
  }

  private async loadInternal(input: AudioLoadInput, seq: number): Promise<AudioCapabilities> {
    this.stopInternal(false)
    this.cancelCountIn()

    // Abort any in-flight HTTP 206 buffering from the previous song immediately
    this.originalChannel?.abortMedia()
    this.backingChannel?.abortMedia()
    this.leadChannel?.abortMedia()

    this.songId = input.songId
    this.duration = Math.max(0.5, input.duration || 0)
    this.timeMap = input.timeMap
    this.melody = (input.melody ?? []).slice().sort((a, b) => a.t - b.t)
    this.urls = { ...(input.urls ?? {}) }
    this.explicitTracksInput = input.tracks && input.tracks.length > 0 ? normalizeTracks(input.tracks) : null
    this.hasFullMidiOverride = input.hasFullMidi

    this.rawTracks = []
    this.filteredTracks = []
    this.suppressedTracks.clear()
    this.soloTrack = null
    this.trackMutes = {}
    this.trackVolumes = {}
    this.trackProgramOverrides = {}
    this.originalState = 'unloaded'
    this.backingState = 'unloaded'
    this.leadState = 'unloaded'
    this.midiState = 'unloaded'
    this.midiFromExternal = false

    this.pausedSourceTime = 0
    this.error = null
    this.loading = true

    const ctx = this.getContext()
    const initialSwitchToken = this.sourceSwitchToken
    this.recomputeCapabilities(ctx)
    this.recomputeEffectiveSource()
    this.emitState()

    // Load ONLY the currently active source mode (zero eager fetch of backing/lead/midi in original mode!)
    const needWorklet = this.needsStretchWorklet(ctx)
    await this.ensureSourceReady(this.sourceMode, needWorklet, seq, ctx)

    if (seq !== this.loadSeq || this.disposed) {
      return this.capabilities
    }

    if (this.sourceSwitchToken === initialSwitchToken) {
      this.recomputeCapabilities(ctx)
      this.recomputeEffectiveSource()
      this.pll.resetSpan(0, this.getHeardContextTime(), false)
      this.applyMixerGains()
      this.loading = false
      this.emitState()
    }
    return { ...this.capabilities }
  }

  /**
   * True ONLY when real-time pitch transposition (`transpose !== 0`) is needed on a Secure Context.
   * For `transpose === 0` (including speed changes like 0.75x / 0.85x / 1.25x), always stay on
   * native HTTP 206 streaming `HTMLAudioElement` (`preservesPitch = true`) for instant playback
   * without waiting for a full-file fetch + decodeAudioData!
   */
  private needsStretchWorklet(ctx: AudioContext | null): boolean {
    return (
      ctx !== null &&
      canUseAudioWorklet(ctx) &&
      this.transpose !== 0
    )
  }

  /**
   * Apply real-time live-input pitch shifting (`HTMLAudioElement -> MediaElementAudioSourceNode
   * -> SignalsmithStretch -> gainNode`) across all loaded streaming channels with ZERO full-file
   * download, ZERO decodeAudioData(), and ZERO playback interruption!
   */
  private async applyLivePitchShiftToStreamingChannels(semitones: number, ctx: AudioContext | null): Promise<void> {
    if (!ctx || this.disposed) return
    const channels = [this.originalChannel, this.backingChannel, this.leadChannel].filter(
      (ch): ch is StretchAudioChannel => Boolean(ch && ch.hasAudio && ch.timeStretchMode === 'media-preserves-pitch'),
    )
    if (channels.length === 0) return

    const seq = this.loadSeq
    await Promise.all(channels.map((ch) => ch.setLivePitchShift(semitones)))
    if (this.disposed || seq !== this.loadSeq) return
    this.recomputeCapabilities(ctx)
    this.recomputeEffectiveSource()
    this.emitState()
  }

  /**
   * Lazily upgrade `original` or `backing` to offline-buffer SignalsmithStretch Worklet ONLY
   * when streaming `HTMLAudioElement` live-input is unavailable (e.g. non-DOM fallback).
   * In all browsers with `HTMLAudioElement`, pitch-shifting streams live via `setLivePitchShift()`
   * without downloading the full song!
   */
  private triggerWorkletUpgradeIfNeeded(eff: AudioSourceMode, ctx: AudioContext | null): boolean {
    if (!ctx || !this.songId) return false
    if (eff !== 'original' && eff !== 'backing') return false
    if (!this.needsStretchWorklet(ctx)) return false
    if (this.isSourceReadyFor(eff, true)) return false

    const wasPlaying = this.playing && !this.countingIn && !this.waiting
    if (wasPlaying) {
      this.pendingResumeAfterPrep = true
    }

    // If the exact same (eff, worklet) upgrade is already in flight, let it finish and pick up latest rate/transpose!
    if (this.sourcePrepPromise && this.prepTargetMode === eff && this.prepTargetWorklet) {
      this.emitState()
      return true
    }

    const curT = wasPlaying ? this.getPresentationTime() : this.pausedSourceTime
    const seq = this.loadSeq
    const switchToken = ++this.sourceSwitchToken
    const intentBefore = this.playIntentToken
    this.pausedSourceTime = curT
    if (wasPlaying) {
      this.stopInternal(false)
    }
    this.loading = true
    this.prepTargetMode = eff
    this.prepTargetWorklet = true
    this.recomputeEffectiveSource()
    this.emitState()

    const prep = (async () => {
      await this.ensureSourceReady(eff, true, seq, ctx)
      if (this.disposed || seq !== this.loadSeq || switchToken !== this.sourceSwitchToken) return
      this.recomputeCapabilities(ctx)
      this.recomputeEffectiveSource()
      this.applyMixerGains()
      this.loading = false
      const shouldResume = this.pendingResumeAfterPrep && this.playIntentToken === intentBefore
      this.pendingResumeAfterPrep = false
      if (shouldResume) {
        this.startPlaybackAt(this.pausedSourceTime, ctx.currentTime + this.getStartLookaheadSec())
      } else {
        this.emitState()
      }
    })()
    this.sourcePrepPromise = prep
    void prep.finally(() => {
      if (this.sourcePrepPromise === prep) {
        this.sourcePrepPromise = null
        this.prepTargetMode = null
        this.prepTargetWorklet = false
      }
    })
    return true
  }

  private isSourceReadyFor(mode: AudioSourceMode, _needWorklet: boolean): boolean {
    // Both `'streaming'` (HTMLAudioElement + live-input SignalsmithStretch) and `'worklet'` (offline buffer)
    // support real-time pitch shifting with ZERO full-file re-download!
    if (mode === 'original') {
      if (!this.urls.original) return true
      return this.originalState === 'streaming' || this.originalState === 'worklet'
    }
    if (mode === 'backing') {
      if (!this.urls.backing) return this.isSourceReadyFor('original', _needWorklet)
      const backOk = this.backingState === 'streaming' || this.backingState === 'worklet'
      // Strictly lazy: in pure backing mode (`leadStemGain === 0`), NEVER require or download `lead.mp3`!
      const leadOk = !(this.leadStemGain > 0.005 && this.urls.lead)
        ? true
        : this.leadState === 'streaming' || this.leadState === 'worklet' || this.leadState === 'failed'
      return backOk && leadOk
    }
    if (mode === 'midi_backing') {
      const midiReady = this.midiState === 'loaded' || this.midiState === 'failed'
      if (!midiReady) return false
      if (this.leadStemGain > 0.005 && !this.steadyTempo && this.urls.lead) {
        return this.leadState === 'streaming' || this.leadState === 'worklet' || this.leadState === 'failed'
      }
      return true
    }
    return this.midiState === 'loaded' || this.midiState === 'failed'
  }

  private async ensureSourceReady(
    mode: AudioSourceMode,
    needWorklet: boolean,
    seq: number,
    ctx: AudioContext,
  ): Promise<void> {
    if (mode === 'original') {
      if (this.urls.original) {
        const ok = await this.loadChannelForUrl(
          this.originalChannel!,
          this.urls.original,
          needWorklet,
          seq,
          ctx,
          (st) => { this.originalState = st },
        )
        if (seq !== this.loadSeq || this.disposed) return
        if (ok) return
      } else {
        this.originalState = 'failed'
      }
      // Graceful fallback only if original URL is missing or failed
      if (this.urls.backing) {
        const ok = await this.loadBackingAndLead(needWorklet, seq, ctx)
        if (seq !== this.loadSeq || this.disposed) return
        if (ok) return
      }
      await this.ensureMidiLoaded(seq)
      return
    }

    if (mode === 'backing') {
      if (this.urls.backing) {
        const ok = await this.loadBackingAndLead(needWorklet, seq, ctx)
        if (seq !== this.loadSeq || this.disposed) return
        if (ok) return
      } else {
        this.backingState = 'failed'
      }
      // Graceful fallback to original or MIDI if backing is missing/failed
      if (this.urls.original) {
        const ok = await this.loadChannelForUrl(
          this.originalChannel!,
          this.urls.original,
          needWorklet,
          seq,
          ctx,
          (st) => { this.originalState = st },
        )
        if (seq !== this.loadSeq || this.disposed) return
        if (ok) return
      }
      await this.ensureMidiLoaded(seq)
      return
    }

    // MIDI / MIDI Backing mode: lazy fetch & parse .mid + lazily initialize GeneralUser-GS SoundFont
    this.triggerLazySpessaLoad()
    const tasks: Array<Promise<unknown>> = [this.ensureMidiLoaded(seq)]
    // Strictly lazy: in `midi_backing`, load lead audio stem ONLY when leadStemGain > 0 && !steadyTempo
    if (
      mode === 'midi_backing' &&
      this.leadStemGain > 0.005 &&
      !this.steadyTempo &&
      this.urls.lead &&
      this.leadState !== 'failed' &&
      !(needWorklet ? this.leadState === 'worklet' : this.leadState === 'streaming' || this.leadState === 'worklet')
    ) {
      tasks.push(
        this.loadChannelForUrl(
          this.leadChannel!,
          this.urls.lead,
          needWorklet,
          seq,
          ctx,
          (st) => { this.leadState = st },
        ),
      )
    }
    await Promise.all(tasks)
  }

  private shouldUseLeadOverlayInMidiBacking(): boolean {
    return (
      this.capabilities.effectiveSource === 'midi_backing' &&
      this.leadStemGain > 0.005 &&
      !this.steadyTempo &&
      this.soloTrack === null
    )
  }

  /**
   * Synchronize `leadChannel` running state while playing in `backing` or `midi_backing` (join live
   * smoothly without restarting playback, or stop immediately when muted/soloed/steadyTempo/switched to `midi`).
   */
  private syncLeadOverlayPlaybackState(): void {
    const ctx = this.ctx
    if (!ctx || !this.playing || this.waiting || this.countingIn) return
    const eff = this.capabilities.effectiveSource
    if (eff === 'backing') {
      if (this.leadStemGain > 0.005 && this.capabilities.leadLoaded && this.leadChannel) {
        if (!this.leadChannel.isPlaying) {
          const backingMediaT = this.backingChannel?.getMediaCurrentTime()
          const curT =
            backingMediaT !== null && backingMediaT !== undefined
              ? backingMediaT
              : this.getCurrentSourceTime()
          const leadSec = this.leadChannel.timeStretchMode === 'worklet'
            ? Math.max(0.05, this.leadChannel.latencySeconds + 0.01)
            : 0
          const when = ctx.currentTime + leadSec
          const offset = leadSec > 0 ? curT + leadSec * this.rate : curT
          this.leadChannel.start({
            when,
            offset,
            rate: this.rate,
            semitones: this.transpose,
            loopStart: this.loopEnabled && this.loop ? this.loop.startTime : undefined,
            loopEnd: this.loopEnabled && this.loop ? this.loop.endTime : undefined,
          })
        }
      } else {
        this.leadChannel?.stop()
      }
      return
    }
    if (!isMidiSourceMode(eff)) return

    if (this.shouldUseLeadOverlayInMidiBacking() && this.capabilities.leadLoaded && this.leadChannel) {
      if (!this.leadChannel.isPlaying) {
        const curT = this.getCurrentSourceTime()
        const nowHeard = this.getHeardContextTime()
        const leadSec = this.leadChannel.timeStretchMode === 'worklet'
          ? Math.max(0.05, this.leadChannel.latencySeconds + 0.01)
          : 0
        const when = ctx.currentTime + leadSec
        const whenHeard = nowHeard + leadSec
        const offset = leadSec > 0 ? this.projectSourceTimeAtHeard(whenHeard) : curT
        // Re-anchor continuously with a 180ms settle window so `sampleMediaEdge` adopts `lead.mp3`
        // as the single untouched master timeline with zero backward cursor teleport!
        this.pll.reanchorForRateChange(curT, nowHeard)
        this.leadChannel.start({
          when,
          offset,
          rate: this.rate,
          semitones: this.transpose,
          loopStart: this.loopEnabled && this.loop ? this.loop.startTime : undefined,
          loopEnd: this.loopEnabled && this.loop ? this.loop.endTime : undefined,
        })
      }
    } else {
      this.leadChannel?.stop()
    }
  }

  /**
   * Lazily load (or upgrade to Worklet if transposed on Secure Context) the separated lead stem
   * ONLY when `leadStemGain > 0.005 && urls.lead` in `backing` or `midi_backing` (`!steadyTempo`).
   */
  private triggerLazyLeadOverlayLoadIfNeeded(): void {
    const ctx = this.ctx
    if (!ctx || this.disposed || !this.songId) return
    const eff = this.capabilities.effectiveSource
    if (eff !== 'backing' && eff !== 'midi_backing') return
    const wantLead =
      eff === 'backing'
        ? this.leadStemGain > 0.005 && Boolean(this.urls.lead)
        : this.leadStemGain > 0.005 && !this.steadyTempo && Boolean(this.urls.lead)
    if (!wantLead) {
      this.leadChannel?.stop()
      return
    }

    const needWorklet = this.needsStretchWorklet(ctx)
    const ready = this.leadState === 'streaming' || this.leadState === 'worklet'
    if (ready) {
      if (this.leadChannel?.timeStretchMode === 'media-preserves-pitch') {
        void this.leadChannel.setLivePitchShift(needWorklet ? this.transpose : 0)
      }
      this.syncLeadOverlayPlaybackState()
      return
    }
    if (this.leadState === 'failed') return
    if (this.leadOverlayLoadPromise && (!needWorklet || this.leadOverlayLoadingWorklet)) return

    const seq = this.loadSeq
    const url = this.urls.lead!
    this.leadOverlayLoadingWorklet = needWorklet
    const p = (async () => {
      const ok = await this.loadChannelForUrl(
        this.leadChannel!,
        url,
        needWorklet,
        seq,
        ctx,
        (st) => { this.leadState = st },
      )
      if (this.disposed || seq !== this.loadSeq) return
      this.recomputeCapabilities(ctx)
      this.recomputeEffectiveSource()
      this.applyMixerGains()
      if (ok) {
        this.syncLeadOverlayPlaybackState()
      }
      this.emitState()
    })()
    this.leadOverlayLoadPromise = p
    void p.finally(() => {
      if (this.leadOverlayLoadPromise === p) {
        this.leadOverlayLoadPromise = null
        this.leadOverlayLoadingWorklet = false
      }
    })
  }

  private async loadBackingAndLead(needWorklet: boolean, seq: number, ctx: AudioContext): Promise<boolean> {
    const backingReady = this.backingState === 'streaming' || this.backingState === 'worklet'
    const tasks: Array<Promise<boolean>> = [
      backingReady
        ? Promise.resolve(true)
        : this.loadChannelForUrl(
            this.backingChannel!,
            this.urls.backing!,
            needWorklet,
            seq,
            ctx,
            (st) => { this.backingState = st },
          ),
    ]
    // Strictly lazy: in pure backing mode (`leadStemGain === 0`), NEVER download `lead.mp3`!
    if (this.leadStemGain > 0.005 && this.urls.lead) {
      const leadReady = this.leadState === 'streaming' || this.leadState === 'worklet'
      if (!leadReady) {
        tasks.push(
          this.loadChannelForUrl(
            this.leadChannel!,
            this.urls.lead,
            needWorklet,
            seq,
            ctx,
            (st) => { this.leadState = st },
          ),
        )
      }
    }
    const [backingOk] = await Promise.all(tasks)
    return backingOk
  }

  private async loadChannelForUrl(
    channel: StretchAudioChannel,
    url: string,
    needWorklet: boolean,
    seq: number,
    ctx: AudioContext,
    setState: (st: 'streaming' | 'worklet' | 'failed') => void,
  ): Promise<boolean> {
    // Always prefer instant HTTP 206 streaming via HTMLAudioElement (`preservesPitch = true`),
    // zero full-file fetch().arrayBuffer() and zero decodeAudioData() — even when transpose !== 0!
    // When transpose !== 0 on Secure Context, engage live-input SignalsmithStretch directly on the stream!
    const mode = await channel.setAsset({
      buffer: null,
      mediaUrl: url,
      duration: this.duration,
      fallbackDecode: () => this.fetchAndDecodeAudioBuffer(url, ctx),
    })
    if (seq !== this.loadSeq || this.disposed) return false
    if (channel.hasAudio) {
      if (mode === 'media-preserves-pitch' && needWorklet && canUseAudioWorklet(ctx)) {
        await channel.setLivePitchShift(this.transpose)
        if (seq !== this.loadSeq || this.disposed) return false
      }
      setState(mode === 'worklet' ? 'worklet' : 'streaming')
      return true
    }
    setState('failed')
    return false
  }

  private async ensureMidiLoaded(seq: number): Promise<void> {
    if (this.midiState === 'loaded') return

    let tracks: MidiTrackData[] = []
    let fromExternalMidi = false
    if (this.explicitTracksInput && this.explicitTracksInput.length > 0) {
      tracks = this.explicitTracksInput
      fromExternalMidi = true
    } else if (this.urls.midi) {
      const parsed = await this.fetchAndParseMidi(this.urls.midi)
      if (seq !== this.loadSeq || this.disposed) return
      if (parsed && parsed.tracks.length > 0) {
        tracks = normalizeTracks(parsed.tracks)
        fromExternalMidi = true
      }
    }

    if (tracks.length === 0 && this.melody.length > 0) {
      // Guarantee MIDI mode always plays something even if Stage B tsumugi.mid isn't generated yet
      tracks = [
        {
          name: 'Melody Guide',
          program: 66, // Tenor Sax
          drum: false,
          notes: this.melody.map((m) => [m.t, Math.max(0.04, m.te - m.t), m.pitch, m.velocity ?? 0.8]),
        },
      ]
    }

    this.midiFromExternal = fromExternalMidi
    this.rawTracks = tracks
    this.recomputeMidiBackingFilter()

    const nextMutes: Record<string, boolean> = {}
    const nextVols: Record<string, number> = {}
    for (const tr of this.rawTracks) {
      nextMutes[tr.name] = this.trackMutes[tr.name] ?? false
      nextVols[tr.name] = this.trackVolumes[tr.name] ?? 1
    }
    this.trackMutes = nextMutes
    this.trackVolumes = nextVols
    this.synth?.configureSpessaTracks(
      this.rawTracks.map((tr) => ({
        name: tr.name,
        program: this.trackProgramOverrides[tr.name] ?? tr.program,
        drum: tr.drum,
      })),
    )
    this.syncAllTrackGainsToSynth()
    this.midiState = tracks.length > 0 ? 'loaded' : 'failed'
  }

  /**
   * Recompute `filteredTracks` and `suppressedTracks` for `midi_backing` strictly
   * following `scoreMelodyFilter` (`'vocal' | 'inst' | 'all'`).
   *
   * Rules:
   * - `vocal_harmony` is NEVER suppressed and NEVER note-filtered!
   * - `vocal`: if song has `tr === 0` vocal melody, suppress `melody` track + filter `tr === 0` notes from other non-drum non-harmony tracks.
   * - `inst`: if song has both vocal & inst, KEEP `melody` & `vocal_harmony` untouched and filter ONLY `tr === 1` notes from other non-drum tracks; if pure instrumental (`!hasVocal`), suppress `melody` if present + filter `tr === 1` notes.
   * - `all`: suppress `melody` (keep `vocal_harmony`) + filter all melody notes from other non-drum non-harmony tracks.
   * - Phase 1 fallback safety: if only synthetic `'Melody Guide'` exists, never silence it completely.
   */
  private recomputeMidiBackingFilter(): void {
    const tracks = this.rawTracks
    this.suppressedTracks.clear()

    if (tracks.length === 0) {
      this.filteredTracks = []
      return
    }

    const isFallbackOnly =
      !this.midiFromExternal &&
      tracks.length === 1 &&
      tracks[0].name === 'Melody Guide'

    if (isFallbackOnly) {
      this.filteredTracks = tracks
      return
    }

    const hasTrTags = this.melody.some((n) => n.tr !== undefined)
    const vocalNotes = hasTrTags ? this.melody.filter((n) => n.tr === 0) : this.melody
    const instNotes = hasTrTags ? this.melody.filter((n) => n.tr === 1) : []
    const hasVocal = vocalNotes.length > 0
    const hasInst = instNotes.length > 0

    let notesToFilter: SynthNoteEvent[] = []
    let suppressVocalTrack = false
    let skipVocalTrackFromNoteFilter = false

    if (this.scoreMelodyFilter === 'vocal') {
      if (hasVocal) {
        suppressVocalTrack = true
        notesToFilter = vocalNotes
      }
    } else if (this.scoreMelodyFilter === 'inst') {
      if (hasVocal && hasInst) {
        // Keep vocal `melody` & `vocal_harmony` untouched; filter ONLY instrumental melody
        suppressVocalTrack = false
        skipVocalTrackFromNoteFilter = true
        notesToFilter = instNotes
      } else {
        // Pure instrumental song: suppress `melody` if present + filter instrumental notes
        suppressVocalTrack = true
        notesToFilter = hasInst ? instNotes : this.melody
      }
    } else {
      // 'all': suppress `melody` (still keep `vocal_harmony`!) + filter all melody notes
      suppressVocalTrack = true
      notesToFilter = this.melody
    }

    if (suppressVocalTrack) {
      for (const tr of tracks) {
        if (!tr.drum && isVocalMelodyTrackName(tr.name)) {
          this.suppressedTracks.add(tr.name)
        }
      }
    }

    const filtered = notesToFilter.length > 0
      ? filterMelodyFromTracks(tracks, notesToFilter, 0.085, (tr) => {
          if (isVocalHarmonyTrackName(tr.name)) return true
          if (skipVocalTrackFromNoteFilter && isVocalMelodyTrackName(tr.name)) return true
          return false
        })
      : tracks

    const remainingNotes = filtered.reduce(
      (acc, tr) => acc + (this.suppressedTracks.has(tr.name) ? 0 : tr.notes.length),
      0,
    )
    if (remainingNotes === 0) {
      this.suppressedTracks.clear()
      this.filteredTracks = tracks
    } else {
      this.filteredTracks = filtered
    }
  }

  /** Return SheetSage melody notes matching the active `scoreMelodyFilter` for `ch 14` (`谱面主旋律`). */
  private getGuideMelodyNotes(): SynthNoteEvent[] {
    if (this.melody.length === 0 || this.scoreMelodyFilter === 'all') {
      return this.melody
    }
    const hasTrTags = this.melody.some((n) => n.tr !== undefined)
    if (!hasTrTags) return this.melody
    const wantTr = this.scoreMelodyFilter === 'vocal' ? 0 : 1
    return this.melody.filter((n) => n.tr === wantTr)
  }

  private getEffectiveGuideGain(): number {
    if (this.soloTrack === SCORE_MELODY_TRACK_KEY) {
      return Math.max(0.75, this.synthGuideGain)
    }
    if (this.soloTrack !== null) {
      return 0
    }
    return this.synthGuideGain > 0.005 ? clamp(this.synthGuideGain, 0, 1.5) : 0
  }

  private getEffectiveTrackGain(trackName: string): number {
    if (this.soloTrack === SCORE_MELODY_TRACK_KEY) return 0
    if (this.soloTrack !== null) {
      return this.soloTrack === trackName ? Math.max(0.8, this.trackVolumes[trackName] ?? 1) : 0
    }
    if (this.capabilities.effectiveSource === 'midi_backing' && this.suppressedTracks.has(trackName)) {
      return 0
    }
    if (this.trackMutes[trackName]) return 0
    return clamp(this.trackVolumes[trackName] ?? 1, 0, 1.5)
  }

  private syncAllTrackGainsToSynth(): void {
    if (!this.synth) return
    for (const tr of this.rawTracks) {
      this.synth.setTrackGain(tr.name, this.getEffectiveTrackGain(tr.name))
    }
  }

  private detectFullMidi(tracks: MidiTrackData[], fromExternalMidi: boolean): boolean {
    return (
      fromExternalMidi &&
      (tracks.length >= 3 ||
        (tracks.length >= 2 && tracks.some((tr) => tr.drum || !/^(chords?|melody(\s+guide)?)$/i.test(tr.name))))
    )
  }

  private recomputeCapabilities(ctx: AudioContext): void {
    const origLoaded = Boolean(this.originalChannel?.hasAudio)
    const backingLoaded = Boolean(this.backingChannel?.hasAudio)
    const leadLoaded = Boolean(this.leadChannel?.hasAudio)

    const maxAudioDur = Math.max(
      this.originalChannel?.duration ?? 0,
      this.backingChannel?.duration ?? 0,
      this.leadChannel?.duration ?? 0,
    )
    if (maxAudioDur > 0 && (!this.duration || Math.abs(maxAudioDur - this.duration) > 1)) {
      this.duration = Math.max(this.duration, maxAudioDur)
    }

    const workletCapable = canUseAudioWorklet(ctx)
    const activeChannel =
      this.sourceMode === 'backing'
        ? (backingLoaded ? this.backingChannel : origLoaded ? this.originalChannel : null)
        : this.sourceMode === 'original'
          ? (origLoaded ? this.originalChannel : backingLoaded ? this.backingChannel : null)
          : null

    const timeStretchMode: TimeStretchMode = activeChannel
      ? activeChannel.timeStretchMode
      : 'media-preserves-pitch'
    const usingStretch =
      Boolean(activeChannel?.isUsingWorklet) ||
      (this.sourceMode === 'midi_backing' && Boolean(this.leadChannel?.isUsingWorklet))
    const stretchLat = usingStretch
      ? Math.max(
          this.originalChannel?.latencySeconds ?? 0,
          this.backingChannel?.latencySeconds ?? 0,
          this.leadChannel?.latencySeconds ?? 0,
        )
      : 0

    const hasBackingStems = backingLoaded || (Boolean(this.urls.backing) && this.backingState !== 'failed')
    const hasFullMidi =
      this.hasFullMidiOverride !== undefined
        ? Boolean(this.hasFullMidiOverride)
        : this.midiState === 'loaded'
          ? this.detectFullMidi(this.rawTracks, this.midiFromExternal)
          : Boolean(this.explicitTracksInput && this.detectFullMidi(this.explicitTracksInput, true))

    const midiLoaded =
      this.rawTracks.length > 0 ||
      Boolean(this.urls.midi && this.midiState !== 'failed') ||
      Boolean(this.explicitTracksInput?.length) ||
      this.melody.length > 0

    this.capabilities = {
      originalLoaded: origLoaded,
      backingLoaded,
      leadLoaded,
      midiLoaded,
      hasBackingStems,
      hasFullMidi,
      midiSynthEngine: getSpessaIfReady(ctx) ? 'spessasynth' : this.midiSynthEngine,
      usingStretchWorklet: usingStretch,
      timeStretchMode,
      pitchShiftSupported: workletCapable || isMidiSourceMode(this.sourceMode),
      effectiveSource: this.sourceMode,
      fallbackReason: null,
      outputLatencySec: this.getOutputLatencySec(),
      stretchLatencySec: stretchLat,
    }
  }

  /**
   * Fetch & decode an audio URL into a cached PCM AudioBuffer.
   * Invoked ONLY on demand when upgrading to SignalsmithStretch Worklet (`transpose !== 0` on Secure Context)
   * or as a last-resort fallback if HTMLAudioElement fails to decode.
   */
  private async fetchAndDecodeAudioBuffer(url: string, ctx: AudioContext): Promise<AudioBuffer | null> {
    const cachedBuf = this.bufferCache.get(url)
    if (cachedBuf) {
      this.bufferCache.delete(url)
      this.bufferCache.set(url, cachedBuf)
      return cachedBuf
    }

    try {
      const resp = await fetch(url)
      if (!resp.ok) return null
      const arr = await resp.arrayBuffer()
      if (arr.byteLength < 64) return null
      const decoded = await ctx.decodeAudioData(arr.slice(0))
      this.cacheBuffer(url, decoded)
      return decoded
    } catch {
      return null
    }
  }

  private cacheBuffer(url: string, decoded: AudioBuffer): void {
    this.bufferCache.set(url, decoded)
    if (this.bufferCache.size > MAX_BUFFER_CACHE) {
      const oldestKey = this.bufferCache.keys().next().value
      if (oldestKey) this.bufferCache.delete(oldestKey)
    }
  }

  private async fetchAndParseMidi(url: string): Promise<{ tracks: MidiTrackData[]; duration: number } | null> {
    try {
      const resp = await fetch(url)
      if (!resp.ok) return null
      const arr = await resp.arrayBuffer()
      if (arr.byteLength < 14) return null
      return parseMidiArrayBuffer(arr)
    } catch {
      return null
    }
  }

  private recomputeEffectiveSource(): void {
    const c = this.capabilities
    let eff: AudioSourceMode = this.sourceMode
    let reason: string | null = null

    const origAvailable = c.originalLoaded || (Boolean(this.urls.original) && this.originalState === 'unloaded')
    const backAvailable = c.backingLoaded || (Boolean(this.urls.backing) && this.backingState === 'unloaded')

    if (this.sourceMode === 'backing') {
      if (backAvailable) {
        eff = 'backing'
      } else if (origAvailable) {
        eff = 'original'
        reason = '分轨伴奏尚未生成，已自动回退到原曲音频'
      } else if (c.midiLoaded) {
        eff = 'midi'
        reason = '音频文件不可用，已自动回退到 MIDI 软音源'
      }
    } else if (this.sourceMode === 'original') {
      if (origAvailable) {
        eff = 'original'
      } else if (backAvailable) {
        eff = 'backing'
        reason = '原曲音频不可用，已使用伴奏混音'
      } else if (c.midiLoaded) {
        eff = 'midi'
        reason = '原曲音频不可用，已自动回退到 MIDI 软音源'
      }
    } else {
      eff = this.sourceMode
    }

    const workletCapable = this.ctx ? canUseAudioWorklet(this.ctx) : false
    c.effectiveSource = eff
    c.pitchShiftSupported = isMidiSourceMode(eff) || workletCapable
    if (!reason && !isMidiSourceMode(eff) && !workletCapable && this.transpose !== 0) {
      reason = '当前非 HTTPS 访问已启用保调变速；实时音频移调请使用 localhost/HTTPS 或切换 MIDI 音源'
    }
    c.fallbackReason = reason
  }

  private getOutputLatencySec(): number {
    if (!this.ctx) return 0
    const outLat = typeof this.ctx.outputLatency === 'number' && Number.isFinite(this.ctx.outputLatency)
      ? this.ctx.outputLatency
      : 0
    const baseLat = typeof this.ctx.baseLatency === 'number' && Number.isFinite(this.ctx.baseLatency)
      ? this.ctx.baseLatency
      : 0
    return outLat > 0 ? outLat : baseLat
  }

  /**
   * Unified monotonic heard-time baseline:
   * `heardCtx = ctx.currentTime - smoothedLatencySec` (EMA alpha = 0.05 on `ctx.currentTime - ts.contextTime`).
   * Zero allocations on the 60fps hot path.
   */
  private getHeardContextTime(): number {
    const ctx = this.ctx
    if (!ctx) return 0
    let tsContextTime: number | undefined
    if (typeof ctx.getOutputTimestamp === 'function') {
      const ts = ctx.getOutputTimestamp()
      if (ts && typeof ts.contextTime === 'number' && ts.contextTime > 0 && Number.isFinite(ts.contextTime)) {
        tsContextTime = ts.contextTime
      }
    }
    return this.latencyTracker.computeHeardContextTime(ctx.currentTime, tsContextTime, this.getOutputLatencySec())
  }

  /**
   * Zero-allocation scalar read for 60fps rAF rendering loops.
   * Uses unified heard-time baseline + edge-sampled rate-limited PLL + strict visual monotonic guard.
   */
  getPresentationTime(): number {
    if (!this.playing || this.waiting || this.countingIn || !this.ctx) {
      return this.pausedSourceTime
    }
    if (this.buffering && this.bufferingHoldTime !== null) {
      return this.bufferingHoldTime
    }
    const heardCtx = this.getHeardContextTime()

    // Steady-tempo MIDI mode advances linearly in quarter-notes `q`
    if (this.isSteadyMidiActive()) {
      const elapsed = Math.max(0, heardCtx - this.pll.anchorHeardCtx)
      const qPerSec = (this.timeMap.medianBpm / 60) * this.rate
      const qNow = this.startSteadyQ + elapsed * qPerSec
      let t = this.timeMap.q2t(qNow)
      let loopSpan: number | undefined
      if (this.loopEnabled && this.loop && this.loop.endTime > this.loop.startTime) {
        loopSpan = this.loop.endTime - this.loop.startTime
        if (t >= this.loop.endTime) {
          const qLoopStart = this.timeMap.t2q(this.loop.startTime)
          const qLoopEnd = this.timeMap.t2q(this.loop.endTime)
          const spanQ = Math.max(0.25, qLoopEnd - qLoopStart)
          const wrappedQ = qLoopStart + (((qNow - qLoopStart) % spanQ) + spanQ) % spanQ
          t = this.timeMap.q2t(wrappedQ)
        }
      }
      const clamped = clamp(t, 0, Math.max(this.duration, t))
      return this.pll.guardExternalTime(clamped, loopSpan)
    }

    const hasLoop = this.loopEnabled && this.loop !== null && this.loop.endTime > this.loop.startTime
    return this.pll.evaluatePresentationTime(
      heardCtx,
      this.rate,
      this.duration,
      hasLoop,
      hasLoop ? this.loop!.startTime : 0,
      hasLoop ? this.loop!.endTime : 0,
    )
  }

  /** Zero-allocation fast scalar check for 60fps rAF loops (true while playing or frozen in Wait mode). */
  isPlayingFast(): boolean {
    return this.playing
  }

  /** Zero-allocation fast scalar check: true when frozen in Wait mode. */
  isWaitingFast(): boolean {
    return this.waiting
  }

  /** Zero-allocation fast scalar check: true during count-in clicks. */
  isCountingInFast(): boolean {
    return this.countingIn
  }

  /**
   * Authoritative master clock: current source audio time (seconds).
   */
  getCurrentSourceTime(): number {
    return this.getPresentationTime()
  }

  getClockSnapshot(): ClockSnapshot {
    const ctx = this.ctx
    const outLat = this.latencyTracker.getSmoothedLatencySec(this.getOutputLatencySec())
    const sourceTime = this.getPresentationTime()
    return {
      playing: this.playing && !this.countingIn,
      waiting: this.waiting,
      sourceTime,
      contextTime: ctx ? ctx.currentTime : 0,
      rate: this.pll.getEffectiveRate(this.rate),
      outputLatencySec: outLat,
      startCtxTime: this.pll.anchorHeardCtx,
      startSourceTime: this.pll.anchorSourceTime,
    }
  }

  private isSteadyMidiActive(): boolean {
    return isMidiSourceMode(this.capabilities.effectiveSource) && this.steadyTempo
  }

  /**
   * Start playback (with optional 1-bar Web Audio count-in).
   * If a song `load()` is currently in flight, awaits its completion before starting
   * so clicking Play early never falls back prematurely to MIDI or silence.
   */
  async play(options?: PlayOptions): Promise<void> {
    if (this.disposed) return
    // Guard against double play() calls restarting from stale pausedSourceTime
    if (this.playing && !this.waiting && !this.countingIn) return
    if (this.playing && this.waiting) {
      this.resumeFromWait()
      return
    }

    const expectedSeq = this.loadSeq
    const myPlayToken = ++this.playIntentToken
    // Unlock active lead HTMLAudioElement inside user gesture only when leadStemGain > 0
    if ((this.sourceMode === 'backing' || this.sourceMode === 'midi_backing') && this.leadStemGain > 0.005) {
      this.leadChannel?.unlockMedia()
    }
    const ctx = await this.ensureResumed()
    if (this.disposed || this.playIntentToken !== myPlayToken || this.loadSeq !== expectedSeq) return

    while (this.loading && (this.loadPromise || this.sourcePrepPromise)) {
      const inflight = this.loadPromise ?? this.sourcePrepPromise
      if (!inflight) break
      await inflight
      if (this.disposed || this.playIntentToken !== myPlayToken || this.loadSeq !== expectedSeq) return
    }

    if (this.playing && !this.waiting && !this.countingIn) return
    this.cancelCountIn()

    // If paused past end or outside active loop, snap to loop start / 0
    if (this.loopEnabled && this.loop && (this.pausedSourceTime < this.loop.startTime || this.pausedSourceTime >= this.loop.endTime - 0.05)) {
      this.pausedSourceTime = this.loop.startTime
    } else if (this.pausedSourceTime >= this.duration - 0.05) {
      this.pausedSourceTime = this.loopEnabled && this.loop ? this.loop.startTime : 0
    }

    if (this.transpose !== 0 && canUseAudioWorklet(ctx)) {
      await this.applyLivePitchShiftToStreamingChannels(this.transpose, ctx)
      if (this.disposed || this.playIntentToken !== myPlayToken || this.loadSeq !== expectedSeq) return
    }

    const doCountIn = Boolean(options?.countIn)
    if (doCountIn) {
      // Unlock ONLY the active HTMLAudioElement(s) inside the user gesture before count-in delay
      // (never wake inactive tracks so they never trigger unwanted HTTP 206 streaming)
      const eff = this.capabilities.effectiveSource
      if (eff === 'original') {
        this.originalChannel?.unlockMedia()
      } else if (eff === 'backing') {
        this.backingChannel?.unlockMedia()
        if (this.leadStemGain > 0.005) this.leadChannel?.unlockMedia()
      } else if (eff === 'midi_backing' && this.shouldUseLeadOverlayInMidiBacking()) {
        this.leadChannel?.unlockMedia()
      }

      const bars = Math.max(1, options?.countInBars ?? 1)
      const beatsPerBar = Math.max(1, this.timeMap.meter[0] || 4)
      const totalClicks = beatsPerBar * bars
      const beatDurSource = this.timeMap.beatDurationAt(this.pausedSourceTime)
      const clickIntervalSec = clamp(beatDurSource / this.rate, 0.18, 2.0)

      const token = ++this.countInToken
      this.countingIn = true
      this.countInBeat = totalClicks
      this.emitState()

      const firstClickCtx = ctx.currentTime + 0.06
      for (let i = 0; i < totalClicks; i++) {
        const clickCtx = firstClickCtx + i * clickIntervalSec
        const isAccent = i % beatsPerBar === 0
        this.synth?.scheduleClick(clickCtx, isAccent, 1.05)

        const delayMs = Math.max(0, (clickCtx - ctx.currentTime) * 1000)
        const remaining = totalClicks - i
        const timer = window.setTimeout(() => {
          if (token !== this.countInToken) return
          this.countInBeat = remaining
          this.emitState()
          for (const cb of this.countInListeners) cb(remaining, i)
        }, delayMs)
        this.countInTimers.push(timer)
      }

      // Start playback right on the downbeat after the last count-in beat
      const startPlayCtx = firstClickCtx + totalClicks * clickIntervalSec
      const startDelayMs = Math.max(0, (startPlayCtx - ctx.currentTime) * 1000 - 35)
      const startTimer = window.setTimeout(() => {
        if (token !== this.countInToken) return
        this.countingIn = false
        this.countInBeat = null
        for (const cb of this.countInListeners) cb(null, totalClicks)
        this.startPlaybackAt(this.pausedSourceTime, Math.max(ctx.currentTime + 0.02, startPlayCtx))
      }, startDelayMs)
      this.countInTimers.push(startTimer)
      return
    }

    const lookahead = this.capabilities.timeStretchMode === 'worklet'
      ? Math.max(0.06, this.capabilities.stretchLatencySec + 0.015)
      : this.capabilities.timeStretchMode === 'media-preserves-pitch'
        ? 0
        : 0.03
    this.startPlaybackAt(this.pausedSourceTime, ctx.currentTime + lookahead)
  }

  cancelCountIn(): void {
    this.countInToken++
    for (const id of this.countInTimers) clearTimeout(id)
    this.countInTimers = []
    if (this.countingIn) {
      this.countingIn = false
      this.countInBeat = null
      for (const cb of this.countInListeners) cb(null, -1)
      this.emitState()
    }
  }

  private startPlaybackAt(sourceTimeSec: number, whenCtx: number): void {
    const ctx = this.getContext()
    this.stopAudioNodesOnly()
    this.synth?.allNotesOff()

    const clampedStart = clamp(sourceTimeSec, 0, Math.max(0, this.duration))
    this.startSteadyQ = this.timeMap.t2q(clampedStart)
    const eff = this.capabilities.effectiveSource
    const leadOverlayActive =
      eff === 'midi_backing' &&
      this.shouldUseLeadOverlayInMidiBacking() &&
      this.capabilities.leadLoaded &&
      this.leadChannel !== null
    const minLead =
      this.capabilities.timeStretchMode === 'media-preserves-pitch' ||
      (leadOverlayActive && this.leadChannel!.timeStretchMode === 'media-preserves-pitch')
        ? 0
        : 0.01
    let scheduleWhenCtx = Math.max(ctx.currentTime + minLead, whenCtx)
    // Pure MIDI (no active real-audio master): add SpessaSynth pipeline lead so Beat-1 notes fire with headroom.
    // When `leadChannel` IS active in `midi_backing`, `lead.mp3` is the single untouched master timeline (start immediately!).
    if (isMidiSourceMode(eff) && !leadOverlayActive) {
      const spessaLat = getSpessaIfReady(ctx)?.pipelineLatencySec ?? 0
      if (spessaLat > 0.02) {
        scheduleWhenCtx = Math.max(ctx.currentTime + spessaLat, scheduleWhenCtx)
      }
    }
    this.lastBackingLeadResyncHeardCtx = -Infinity
    const leadSec = Math.max(0, scheduleWhenCtx - ctx.currentTime)
    // Anchor strictly in the unified heardCtx domain so startup has zero freeze or jump
    const startHeardCtx = this.getHeardContextTime() + leadSec

    this.pll.resetSpan(clampedStart, startHeardCtx, true)
    const pickupStart = Math.max(0, clampedStart - START_PICKUP_GRACE_SEC)
    this.scheduledUntilSourceT = pickupStart
    this.scheduledUntilSteadyQ = this.timeMap.t2q(pickupStart)
    this.buffering = false
    this.bufferingHoldTime = null
    this.playing = true
    this.waiting = false

    this.applyMixerGains()
    this.launchAudioChannels(scheduleWhenCtx, clampedStart)
    this.startScheduler()
    this.emitState()
  }

  private launchAudioChannels(whenCtx: number, sourceOffset: number): void {
    const eff = this.capabilities.effectiveSource
    if (eff === 'midi') return

    const loopStart = this.loopEnabled && this.loop ? this.loop.startTime : undefined
    const loopEnd = this.loopEnabled && this.loop ? this.loop.endTime : undefined
    const params = {
      when: whenCtx,
      offset: sourceOffset,
      rate: this.rate,
      semitones: this.transpose,
      loopStart,
      loopEnd,
    }

    if (eff === 'original') {
      this.originalChannel?.start(params)
    } else if (eff === 'backing') {
      this.backingChannel?.start(params)
      if (this.leadStemGain > 0.005 && this.capabilities.leadLoaded) {
        this.leadChannel?.start(params)
      }
    } else if (eff === 'midi_backing') {
      if (this.shouldUseLeadOverlayInMidiBacking() && this.capabilities.leadLoaded) {
        this.leadChannel?.start(params)
      }
    }
  }

  private stopAudioNodesOnly(): void {
    this.originalChannel?.stop()
    this.backingChannel?.stop()
    this.leadChannel?.stop()
  }

  private stopInternal(emit = true): void {
    this.stopScheduler()
    this.stopAudioNodesOnly()
    this.synth?.allNotesOff()
    this.buffering = false
    this.bufferingHoldTime = null
    this.playing = false
    this.waiting = false
    if (emit) this.emitState()
  }

  pause(): void {
    this.playIntentToken++
    this.pendingResumeAfterPrep = false
    this.cancelCountIn()
    if (!this.playing) return
    this.pausedSourceTime = this.getPresentationTime()
    this.pll.resetMonotonicGuard(this.pausedSourceTime)
    this.stopInternal(true)
  }

  stop(): void {
    this.playIntentToken++
    this.pendingResumeAfterPrep = false
    this.cancelCountIn()
    this.pausedSourceTime = this.loopEnabled && this.loop ? this.loop.startTime : 0
    this.pll.resetSpan(this.pausedSourceTime, this.getHeardContextTime(), false)
    this.stopInternal(true)
  }

  seek(sourceTimeSec: number): void {
    const target = clamp(sourceTimeSec, 0, Math.max(0, this.duration))
    this.pausedSourceTime = target
    if (this.playing && !this.countingIn && !this.waiting && this.ctx) {
      const lookahead = this.capabilities.timeStretchMode === 'worklet'
        ? Math.max(0.05, this.capabilities.stretchLatencySec + 0.01)
        : this.capabilities.timeStretchMode === 'media-preserves-pitch'
          ? 0
          : 0.025
      this.startPlaybackAt(target, this.ctx.currentTime + lookahead)
    } else {
      this.pll.resetSpan(target, this.getHeardContextTime(), false)
      this.startSteadyQ = this.timeMap.t2q(target)
      this.seekActiveMediaChannels(target)
      this.emitState()
    }
  }

  /** Wait-mode helper: freeze clock & audio cleanly at expected note onset */
  freezeForWait(sourceTimeSec: number): void {
    if (!this.playing || this.waiting) return
    this.pausedSourceTime = clamp(sourceTimeSec, 0, Math.max(0, this.duration))
    this.stopScheduler()
    this.stopAudioNodesOnly()
    this.synth?.allNotesOff()
    this.waiting = true
    this.emitState()
  }

  /** Wait-mode helper: immediately resume from frozen onset without count-in */
  resumeFromWait(): void {
    if (!this.playing || !this.waiting || !this.ctx) return
    this.waiting = false
    const lookahead = this.capabilities.timeStretchMode === 'worklet'
      ? Math.max(0.035, this.capabilities.stretchLatencySec * 0.6)
      : 0.015
    this.startPlaybackAt(this.pausedSourceTime, this.ctx.currentTime + lookahead)
  }

  // ---------- Controls ----------

  private getStartLookaheadSec(): number {
    return this.capabilities.timeStretchMode === 'worklet'
      ? Math.max(0.06, this.capabilities.stretchLatencySec + 0.015)
      : this.capabilities.timeStretchMode === 'media-preserves-pitch'
        ? 0
        : 0.03
  }

  setSourceMode(mode: AudioSourceMode): void {
    if (this.sourceMode === mode) return
    const prevMode = this.sourceMode
    const wasPlaying = this.playing && !this.countingIn && !this.waiting
    const curT = this.getPresentationTime()
    this.sourceMode = mode
    this.removeMelodyInMidi = mode === 'midi_backing'

    // Clear Solo when leaving MIDI modes so guide/track solo never leaks into Original/Backing
    if (!isMidiSourceMode(mode) && this.soloTrack !== null) {
      this.soloTrack = null
    }

    const ctx = this.ctx
    const needWorklet = this.needsStretchWorklet(ctx)

    // If the target source hasn't been loaded yet for this song, lazily load it on demand!
    if (ctx && this.songId && !this.isSourceReadyFor(mode, needWorklet)) {
      const seq = this.loadSeq
      const switchToken = ++this.sourceSwitchToken
      const intentBefore = this.playIntentToken
      const resumeDesired = wasPlaying || this.pendingResumeAfterPrep
      this.pendingResumeAfterPrep = resumeDesired
      this.pausedSourceTime = curT
      if (wasPlaying) {
        this.stopInternal(false)
      }
      this.loading = true
      this.prepTargetMode = mode
      this.prepTargetWorklet = needWorklet
      this.recomputeCapabilities(ctx)
      this.recomputeEffectiveSource()
      this.emitState()

      const prep = (async () => {
        await this.ensureSourceReady(mode, needWorklet, seq, ctx)
        if (this.disposed || seq !== this.loadSeq || switchToken !== this.sourceSwitchToken) return
        this.recomputeCapabilities(ctx)
        this.recomputeEffectiveSource()
        this.applyMixerGains()
        this.loading = false
        const shouldResume = this.pendingResumeAfterPrep && this.playIntentToken === intentBefore
        this.pendingResumeAfterPrep = false
        if (shouldResume) {
          this.startPlaybackAt(this.pausedSourceTime, ctx.currentTime + this.getStartLookaheadSec())
        } else {
          this.emitState()
        }
      })()
      this.sourcePrepPromise = prep
      void prep.finally(() => {
        if (this.sourcePrepPromise === prep) {
          this.sourcePrepPromise = null
          this.prepTargetMode = null
          this.prepTargetWorklet = false
        }
      })
      return
    }

    if (ctx) this.recomputeCapabilities(ctx)
    this.recomputeEffectiveSource()
    this.applyMixerGains()
    if (isMidiSourceMode(mode)) {
      this.triggerLazySpessaLoad()
    }

    if (wasPlaying && ctx) {
      // Seamless 0ms switch between 'midi' and 'midi_backing' without restarting clock anchor
      if (isMidiSourceMode(prevMode) && isMidiSourceMode(mode)) {
        this.synth?.allNotesOff()
        this.scheduledUntilSourceT = curT - 0.001
        this.scheduledUntilSteadyQ = this.timeMap.t2q(curT) - 0.0001
        if (mode === 'midi') {
          this.leadChannel?.stop()
        } else {
          this.triggerLazyLeadOverlayLoadIfNeeded()
        }
        this.emitState()
      } else {
        this.startPlaybackAt(curT, ctx.currentTime + this.getStartLookaheadSec())
      }
    } else {
      if (mode === 'midi') {
        this.leadChannel?.stop()
      } else if (mode === 'midi_backing') {
        this.triggerLazyLeadOverlayLoadIfNeeded()
      }
      this.emitState()
    }
  }

  /** Project exact source time at a future heard-time timestamp `whenHeardCtx` along the active master clock. */
  private projectSourceTimeAtHeard(whenHeardCtx: number, rateForProjection = this.rate): number {
    let t = this.pll.anchorSourceTime + Math.max(0, whenHeardCtx - this.pll.anchorHeardCtx) * rateForProjection * (1 + this.pll.rateTrim)
    if (this.loopEnabled && this.loop && this.loop.endTime > this.loop.startTime && t >= this.loop.endTime) {
      const span = this.loop.endTime - this.loop.startTime
      t = this.loop.startTime + (((t - this.loop.startTime) % span) + span) % span
    }
    return clamp(t, 0, Math.max(0, this.duration))
  }

  private getLiveScheduleLeadSec(): number {
    return this.capabilities.timeStretchMode === 'worklet'
      ? Math.max(0.04, this.capabilities.stretchLatencySec + 0.01)
      : 0.03
  }

  setRate(newRate: number): void {
    const r = clamp(newRate, 0.5, 1.5)
    if (Math.abs(r - this.rate) < 1e-4) return
    const curT = this.getPresentationTime()
    this.rate = r

    const ctx = this.ctx
    const eff = this.capabilities.effectiveSource
    // Only upgrade to SignalsmithStretch Worklet when transpose !== 0;
    // when transpose === 0, keep native HTTP 206 streaming HTMLAudioElement (`preservesPitch = true`)!
    if (this.triggerWorkletUpgradeIfNeeded(eff, ctx)) {
      return
    }

    if (
      eff === 'midi_backing' &&
      this.needsStretchWorklet(ctx) &&
      this.leadStemGain > 0.005 &&
      !this.steadyTempo &&
      this.urls.lead &&
      this.leadState !== 'worklet' &&
      this.leadState !== 'failed'
    ) {
      this.triggerLazyLeadOverlayLoadIfNeeded()
    }

    if (this.playing && !this.countingIn && !this.waiting && ctx) {
      if (this.isSteadyMidiActive()) {
        const when = ctx.currentTime + 0.03
        this.startPlaybackAt(curT, when)
      } else if (!isMidiSourceMode(this.capabilities.effectiveSource) && this.capabilities.timeStretchMode === 'media-preserves-pitch') {
        // Re-anchor continuously at curT (zero snap/jump) and open 180ms PLL settle window
        const nowHeard = this.getHeardContextTime()
        this.pll.reanchorForRateChange(curT, nowHeard)
        this.scheduledUntilSourceT = this.pll.anchorSourceTime - 0.001
        this.synth?.allNotesOff()
        const params = {
          when: ctx.currentTime,
          offset: this.pll.anchorSourceTime,
          rate: this.rate,
          semitones: this.transpose,
          loopStart: this.loopEnabled && this.loop ? this.loop.startTime : undefined,
          loopEnd: this.loopEnabled && this.loop ? this.loop.endTime : undefined,
        }
        const eff = this.capabilities.effectiveSource
        if (eff === 'original') this.originalChannel?.updateLive(params)
        else if (eff === 'backing') {
          this.backingChannel?.updateLive(params)
          if (this.leadStemGain > 0.005 && this.capabilities.leadLoaded && this.leadChannel?.isPlaying) {
            this.leadChannel.updateLive(params)
          }
        } else if (eff === 'midi_backing' && this.shouldUseLeadOverlayInMidiBacking() && this.capabilities.leadLoaded && this.leadChannel?.isPlaying) {
          this.leadChannel.updateLive(params)
        }
      } else {
        const leadSec = this.getLiveScheduleLeadSec()
        const nowHeard = this.getHeardContextTime()
        const when = ctx.currentTime + leadSec
        // Continuous re-anchor at nowHeard so visual clock has zero jump/freeze and aligns with worklet at `when`
        this.pll.reanchorForRateChange(curT, nowHeard)
        const offsetAtWhen = this.projectSourceTimeAtHeard(nowHeard + leadSec, this.rate)
        this.scheduledUntilSourceT = this.pll.anchorSourceTime - 0.001
        this.synth?.allNotesOff()
        const params = {
          when,
          offset: offsetAtWhen,
          rate: this.rate,
          semitones: this.transpose,
          loopStart: this.loopEnabled && this.loop ? this.loop.startTime : undefined,
          loopEnd: this.loopEnabled && this.loop ? this.loop.endTime : undefined,
        }
        const eff = this.capabilities.effectiveSource
        if (eff === 'original') this.originalChannel?.updateLive(params)
        else if (eff === 'backing') {
          this.backingChannel?.updateLive(params)
          if (this.leadStemGain > 0.005 && this.capabilities.leadLoaded && this.leadChannel?.isPlaying) {
            this.leadChannel.updateLive(params)
          }
        } else if (eff === 'midi_backing' && this.shouldUseLeadOverlayInMidiBacking() && this.capabilities.leadLoaded && this.leadChannel?.isPlaying) {
          this.leadChannel.updateLive(params)
        }
      }
    }
    this.emitState()
  }

  setTranspose(semitones: number): void {
    const s = clamp(Math.round(semitones), -12, 12)
    if (s === this.transpose) return
    this.transpose = s

    const ctx = this.ctx
    const eff = this.capabilities.effectiveSource
    const workletCapable = ctx !== null && canUseAudioWorklet(ctx)

    // Instant zero-download live-input pitch shift on all loaded streaming HTMLAudioElement channels!
    if (ctx && workletCapable) {
      void this.applyLivePitchShiftToStreamingChannels(s, ctx)
    }

    if (ctx) this.recomputeCapabilities(ctx)
    this.recomputeEffectiveSource()

    if (!this.playing && eff === 'midi_backing' && s !== 0 && workletCapable && this.leadStemGain > 0.005 && !this.steadyTempo && this.urls.lead) {
      this.triggerLazyLeadOverlayLoadIfNeeded()
    }

    if (this.playing && !this.countingIn && !this.waiting && ctx) {
      const leadSec = this.getLiveScheduleLeadSec()
      const when = ctx.currentTime + leadSec
      const whenHeard = this.getHeardContextTime() + leadSec
      const activeEff = this.capabilities.effectiveSource
      if (isMidiSourceMode(activeEff)) {
        this.synth?.allNotesOff()
        if (activeEff === 'midi_backing' && this.shouldUseLeadOverlayInMidiBacking()) {
          if (this.leadState === 'unloaded' && this.urls.lead) {
            this.triggerLazyLeadOverlayLoadIfNeeded()
          } else if (this.capabilities.leadLoaded && this.leadChannel?.isPlaying) {
            const offsetAtWhen = this.projectSourceTimeAtHeard(whenHeard)
            this.leadChannel.updateLive({
              when,
              offset: offsetAtWhen,
              rate: this.rate,
              semitones: this.transpose,
              loopStart: this.loopEnabled && this.loop ? this.loop.startTime : undefined,
              loopEnd: this.loopEnabled && this.loop ? this.loop.endTime : undefined,
            })
          }
        }
      } else if (this.capabilities.timeStretchMode === 'worklet' || this.capabilities.timeStretchMode === 'native') {
        const offsetAtWhen = this.projectSourceTimeAtHeard(whenHeard)
        const params = {
          when,
          offset: offsetAtWhen,
          rate: this.rate,
          semitones: this.transpose,
          loopStart: this.loopEnabled && this.loop ? this.loop.startTime : undefined,
          loopEnd: this.loopEnabled && this.loop ? this.loop.endTime : undefined,
        }
        if (activeEff === 'original') this.originalChannel?.updateLive(params)
        else if (activeEff === 'backing') {
          this.backingChannel?.updateLive(params)
          if (this.leadStemGain > 0.005 && this.capabilities.leadLoaded && this.leadChannel?.isPlaying) {
            this.leadChannel.updateLive(params)
          }
        }
      }
    }
    this.emitState()
  }

  setBackingGain(gain01: number): void {
    this.backingGain = clamp(gain01, 0, 1.2)
    this.applyMixerGains()
    this.emitState()
  }

  /**
   * Control separated original vocal/lead audio stem (`lead.mp3`) volume in `backing` & `midi_backing` modes.
   * Defaults to `0.0` (pure backing; zero requests to `/media/{id}/lead`). Never triggers the synthetic MIDI guide voice.
   */
  setLeadStemGain(gain01: number): void {
    this.leadStemGain = clamp(gain01, 0, 1.2)
    this.applyMixerGains()
    const eff = this.capabilities.effectiveSource
    if (eff === 'backing') {
      if (this.leadStemGain > 0.005) {
        this.leadChannel?.unlockMedia()
        this.triggerLazyLeadOverlayLoadIfNeeded()
      } else {
        this.leadChannel?.stop()
      }
    } else if (eff === 'midi_backing') {
      if (this.leadStemGain > 0.005 && !this.steadyTempo) {
        this.leadChannel?.unlockMedia()
        this.triggerLazyLeadOverlayLoadIfNeeded()
      } else {
        this.leadChannel?.stop()
      }
    }
    this.emitState()
  }

  /**
   * Control optional synthetic melody cue volume across all modes (`0..1.5`).
   * Defaults to `0.0` (OFF everywhere) so ghost synth melody can never play unexpectedly.
   */
  setSynthGuideGain(gain01: number): void {
    this.synthGuideGain = clamp(gain01, 0, 1.5)
    if (this.synthGuideGain > 0.005) {
      this.triggerLazySpessaLoad()
    }
    this.applyMixerGains()
    this.emitState()
  }

  /** Backward-compatible alias returning `synthGuideGain`. */
  getGuideGainForMode(_mode: AudioSourceMode): number {
    return this.synthGuideGain
  }

  /** Backward-compatible alias forwarding to `setSynthGuideGain`. */
  setGuideGainForMode(_mode: AudioSourceMode, gain01: number): void {
    this.setSynthGuideGain(gain01)
  }

  /** Backward-compatible alias forwarding to `setSynthGuideGain`. */
  setGuideGain(gain01: number): void {
    this.setSynthGuideGain(gain01)
  }

  setMetronome(enabled: boolean, volume?: number): void {
    this.metronomeEnabled = enabled
    if (volume != null) {
      this.metronomeVolume = clamp(volume, 0, 1.2)
      this.synth?.setMetronomeGain(this.metronomeVolume)
    }
    this.emitState()
  }

  setLoop(loop: LoopRegion | null, enabled?: boolean): void {
    this.loop = loop && loop.endTime > loop.startTime + 0.05 ? { ...loop } : null
    if (enabled !== undefined) this.loopEnabled = enabled && this.loop !== null
    else if (!this.loop) this.loopEnabled = false

    this.syncLoopToChannels()
    this.emitState()
  }

  setLoopEnabled(enabled: boolean): void {
    this.loopEnabled = enabled && this.loop !== null
    this.syncLoopToChannels()
    this.emitState()
  }

  private syncLoopToChannels(): void {
    if (!this.playing || this.waiting || this.countingIn || !this.ctx) return
    const eff = this.capabilities.effectiveSource
    if (eff === 'midi') return
    if (eff === 'midi_backing' && (!this.shouldUseLeadOverlayInMidiBacking() || !this.capabilities.leadLoaded || !this.leadChannel?.isPlaying)) {
      return
    }
    const leadSec = this.getLiveScheduleLeadSec()
    const when = this.ctx.currentTime + leadSec
    const whenHeard = this.getHeardContextTime() + leadSec
    const offsetAtWhen = this.projectSourceTimeAtHeard(whenHeard)
    const params = {
      when,
      offset: offsetAtWhen,
      rate: this.rate,
      semitones: this.transpose,
      loopStart: this.loopEnabled && this.loop ? this.loop.startTime : undefined,
      loopEnd: this.loopEnabled && this.loop ? this.loop.endTime : undefined,
    }
    if (eff === 'original') this.originalChannel?.updateLive(params)
    else if (eff === 'backing') {
      this.backingChannel?.updateLive(params)
      if (this.leadStemGain > 0.005 && this.capabilities.leadLoaded && this.leadChannel?.isPlaying) {
        this.leadChannel.updateLive(params)
      }
    } else if (eff === 'midi_backing') {
      this.leadChannel?.updateLive(params)
    }
  }

  setTrackMute(trackName: string, muted: boolean): void {
    this.trackMutes = { ...this.trackMutes, [trackName]: muted }
    if (muted && this.soloTrack === trackName) {
      this.soloTrack = null
      this.applyMixerGains()
    } else {
      this.synth?.setTrackGain(trackName, this.getEffectiveTrackGain(trackName))
    }
    this.emitState()
  }

  setTrackVolume(trackName: string, volume01: number): void {
    const v = clamp(volume01, 0, 1.5)
    this.trackVolumes = { ...this.trackVolumes, [trackName]: v }
    this.synth?.setTrackGain(trackName, this.getEffectiveTrackGain(trackName))
    this.emitState()
  }

  /**
   * Toggle per-track Solo (`S`). Pass `SCORE_MELODY_TRACK_KEY` (`'__score_melody__'`) to solo
   * the pinned SheetSage score melody (`ch 14`), a MIDI track name to solo that track, or `null`
   * (or the already-soloed key) to restore full mix.
   */
  setTrackSolo(trackKey: string | null): void {
    const nextSolo = trackKey !== null && this.soloTrack === trackKey ? null : trackKey
    if (nextSolo === this.soloTrack) return
    this.soloTrack = nextSolo
    if (nextSolo === SCORE_MELODY_TRACK_KEY) {
      this.triggerLazySpessaLoad()
    }
    this.applyMixerGains()
    if (this.capabilities.effectiveSource === 'midi_backing') {
      if (this.soloTrack !== null) {
        this.leadChannel?.stop()
      } else {
        this.triggerLazyLeadOverlayLoadIfNeeded()
      }
    }
    if (this.playing && !this.waiting && !this.countingIn && isMidiSourceMode(this.capabilities.effectiveSource) && this.ctx) {
      const curT = this.getPresentationTime()
      this.synth?.allNotesOff()
      this.scheduledUntilSourceT = curT - 0.001
      this.scheduledUntilSteadyQ = this.timeMap.t2q(curT) - 0.0001
    }
    this.emitState()
  }

  /**
   * Set the GM instrument program (0..127) for the pinned `谱面主旋律` (`ch 14`) voice.
   */
  setGuideProgram(program: number): void {
    const p = clamp(Math.round(program), 0, 127)
    if (p === this.guideProgram) return
    this.guideProgram = p
    this.synth?.setGuideProgram(p)
    this.emitState()
  }

  /**
   * Sync the score's vocal/instrumental/all melody filter to AudioEngine so BOTH `midi_backing`
   * melody removal and the pinned `谱面主旋律` (`ch 14`) track follow the exact engraved score.
   */
  setScoreMelodyFilter(filter: ScoreMelodyFilter): void {
    if (this.scoreMelodyFilter === filter) return
    this.scoreMelodyFilter = filter
    this.recomputeMidiBackingFilter()
    this.applyMixerGains()
    if (
      this.playing &&
      !this.waiting &&
      !this.countingIn &&
      (this.capabilities.effectiveSource === 'midi_backing' || this.getEffectiveGuideGain() > 0.005) &&
      this.ctx
    ) {
      const curT = this.getPresentationTime()
      this.synth?.allNotesOff()
      this.scheduledUntilSourceT = curT - 0.001
      this.scheduledUntilSteadyQ = this.timeMap.t2q(curT) - 0.0001
    }
    this.emitState()
  }

  /**
   * Override a non-drum MIDI track's GM instrument program (0..127), or pass `null`
   * to restore the track's original MIDI program. Updates live immediately!
   */
  setTrackProgram(trackName: string, program: number | null): void {
    const tr = this.rawTracks.find((t) => t.name === trackName)
    if (tr?.drum) return
    const nextOverride = program === null ? null : clamp(Math.round(program), 0, 127)
    if ((this.trackProgramOverrides[trackName] ?? null) === nextOverride) return
    this.trackProgramOverrides = { ...this.trackProgramOverrides, [trackName]: nextOverride }
    const effectiveProg = nextOverride ?? tr?.program ?? 0
    this.synth?.setTrackProgram(trackName, effectiveProg)
    this.emitState()
  }

  setSteadyTempo(enabled: boolean): void {
    if (this.steadyTempo === enabled) return
    const curT = this.getCurrentSourceTime()
    this.steadyTempo = enabled
    if (enabled) {
      this.leadChannel?.stop()
    }
    this.applyMixerGains()
    if (this.playing && !this.waiting && !this.countingIn && isMidiSourceMode(this.capabilities.effectiveSource) && this.ctx) {
      this.startPlaybackAt(curT, this.ctx.currentTime + 0.03)
      if (!enabled) {
        this.triggerLazyLeadOverlayLoadIfNeeded()
      }
    } else {
      if (!enabled) {
        this.triggerLazyLeadOverlayLoadIfNeeded()
      }
      this.emitState()
    }
  }

  setRemoveMelodyInMidi(enabled: boolean): void {
    if (this.removeMelodyInMidi === enabled) return
    this.removeMelodyInMidi = enabled
    if (isMidiSourceMode(this.sourceMode)) {
      this.setSourceMode(enabled ? 'midi_backing' : 'midi')
      return
    }
    this.emitState()
  }

  private applyMixerGains(): void {
    const eff = this.capabilities.effectiveSource
    const effGuide = this.getEffectiveGuideGain()
    if (eff === 'original') {
      this.originalChannel?.setGain(this.backingGain)
      this.backingChannel?.setGain(0)
      this.leadChannel?.setGain(0)
      this.synth?.setMidiBusGain(0)
      this.synth?.setGuideGain(effGuide > 0 ? effGuide * 0.65 : 0)
    } else if (eff === 'backing') {
      this.originalChannel?.setGain(0)
      this.backingChannel?.setGain(this.backingGain)
      this.leadChannel?.setGain(this.capabilities.leadLoaded ? this.leadStemGain : 0)
      this.synth?.setMidiBusGain(0)
      this.synth?.setGuideGain(effGuide)
    } else {
      // MIDI & MIDI Backing modes (`leadChannel` is ONLY audible in `midi_backing` when !steadyTempo & !soloTrack)
      const leadOverlayGain =
        eff === 'midi_backing' &&
        this.capabilities.leadLoaded &&
        !this.steadyTempo &&
        this.soloTrack === null
          ? this.leadStemGain
          : 0
      this.originalChannel?.setGain(0)
      this.backingChannel?.setGain(0)
      this.leadChannel?.setGain(leadOverlayGain)
      this.synth?.setMidiBusGain(this.backingGain)
      this.synth?.setGuideGain(effGuide)
      this.syncAllTrackGainsToSynth()
    }
  }

  // ---------- Lookahead Scheduler (MIDI tracks + Guide Melody + Metronome + Loop/End) ----------

  private startScheduler(): void {
    this.stopScheduler()
    this.schedulerTick()
    this.schedulerTimer = window.setInterval(() => this.schedulerTick(), SCHEDULER_INTERVAL_MS)
  }

  private stopScheduler(): void {
    if (this.schedulerTimer !== null) {
      clearInterval(this.schedulerTimer)
      this.schedulerTimer = null
    }
  }

  private getPrimaryActiveChannel(): StretchAudioChannel | null {
    const eff = this.capabilities.effectiveSource
    if (eff === 'original') return this.originalChannel
    if (eff === 'backing') return this.backingChannel
    if (
      eff === 'midi_backing' &&
      this.shouldUseLeadOverlayInMidiBacking() &&
      this.capabilities.leadLoaded &&
      this.leadChannel &&
      !this.leadChannel.isMediaPaused()
    ) {
      return this.leadChannel
    }
    return null
  }

  private isPrimaryChannelBuffering(): boolean {
    const eff = this.capabilities.effectiveSource
    if (eff === 'original') return Boolean(this.originalChannel?.isBuffering)
    if (eff === 'backing') {
      return Boolean(
        this.backingChannel?.isBuffering ||
        (this.leadStemGain > 0.005 && this.leadChannel?.isBuffering),
      )
    }
    if (eff === 'midi_backing') {
      return Boolean(this.shouldUseLeadOverlayInMidiBacking() && this.leadChannel?.isBuffering)
    }
    return false
  }

  private handleChannelBufferingChange(): void {
    if (this.disposed) return
    const next = this.playing && !this.waiting && !this.countingIn && this.isPrimaryChannelBuffering()
    if (next === this.buffering) return
    if (next) {
      const primary = this.getPrimaryActiveChannel()
      const mediaT = primary?.getMediaCurrentTime()
      const curT = this.getPresentationTime()
      this.bufferingHoldTime =
        mediaT !== null && mediaT !== undefined ? Math.max(mediaT, curT) : curT
      this.buffering = true
    } else {
      const primary = this.getPrimaryActiveChannel()
      const mediaT = primary?.getMediaCurrentTime()
      const resumeT =
        mediaT !== null && mediaT !== undefined
          ? mediaT
          : (this.bufferingHoldTime ?? this.pausedSourceTime)
      this.buffering = false
      this.bufferingHoldTime = null
      if (this.playing && !this.waiting && !this.countingIn && this.ctx) {
        this.pll.resetSpan(resumeT, this.getHeardContextTime(), true)
        this.scheduledUntilSourceT = Math.max(0, resumeT - START_PICKUP_GRACE_SEC)
      }
    }
    this.emitState()
  }

  private seekActiveMediaChannels(sourceTimeSec: number): void {
    const eff = this.capabilities.effectiveSource
    if (eff === 'original') {
      this.originalChannel?.seekMedia(sourceTimeSec)
    } else if (eff === 'backing') {
      this.backingChannel?.seekMedia(sourceTimeSec)
      if (this.leadStemGain > 0.005 && this.capabilities.leadLoaded) {
        this.leadChannel?.seekMedia(sourceTimeSec)
      }
    } else if (eff === 'midi_backing' && this.capabilities.leadLoaded && this.shouldUseLeadOverlayInMidiBacking()) {
      this.leadChannel?.seekMedia(sourceTimeSec)
    }
  }

  /**
   * Single-timeline edge-sampled PLL:
   * Whenever real audio (`original.mp3`, `backing.mp3`, OR `lead.mp3` in `midi_backing`) is playing
   * via `HTMLAudioElement`, that real audio IS the single untouched master timeline.
   * MIDI scheduling & visual cursor gently follow it — NEVER warping `lead.mp3`'s `playbackRate`
   * and NEVER mid-stream seeking `lead.mp3`!
   */
  private syncMediaClockIfNeeded(heardCtx: number): void {
    const primary = this.getPrimaryActiveChannel()
    if (!primary || primary.timeStretchMode !== 'media-preserves-pitch' || primary.isMediaPaused()) return

    const mediaT = primary.getMediaCurrentTime()
    if (mediaT === null) return

    // Avoid fighting an imminent loop wrap
    const nearLoopEnd = Boolean(
      this.loopEnabled && this.loop && Math.abs(mediaT - this.loop.endTime) < 0.06,
    )
    if (!nearLoopEnd) {
      this.pll.sampleMediaEdge(mediaT, heardCtx, this.rate, this.duration)
    }

    // In `backing` mode (`backing.mp3` + `lead.mp3`): NEVER bend `lead.mp3`'s playbackRate!
    // Keep `lead.playbackRate === this.rate` always (zero WSOLA pitch warble/pops).
    // Only on extreme desync (> 250ms, e.g. tab wake, with >= 4s cooldown) do a one-shot seek.
    if (
      this.capabilities.effectiveSource === 'backing' &&
      this.capabilities.leadLoaded &&
      this.leadChannel &&
      this.leadChannel.timeStretchMode === 'media-preserves-pitch' &&
      !this.leadChannel.isMediaPaused()
    ) {
      const leadT = this.leadChannel.getMediaCurrentTime()
      if (
        leadT !== null &&
        Math.abs(mediaT - leadT) > 0.25 &&
        heardCtx - this.lastBackingLeadResyncHeardCtx >= 4.0
      ) {
        this.lastBackingLeadResyncHeardCtx = heardCtx
        this.leadChannel.seekMedia(mediaT)
      }
    }
  }

  private schedulerTick(): void {
    if (!this.playing || this.waiting || this.countingIn || !this.ctx) return
    if (this.buffering) return

    const heardNow = this.getHeardContextTime()
    const heardHorizon = heardNow + SCHEDULER_LOOKAHEAD_SEC

    if (this.isSteadyMidiActive()) {
      this.scheduleSteadyMidiWindow(heardNow, heardHorizon)
      return
    }

    this.syncMediaClockIfNeeded(heardNow)

    const currentSourceT = this.pll.evaluateRaw(heardNow, this.rate)
    const horizonSourceT = this.pll.evaluateRaw(heardHorizon, this.rate)

    // Handle active A-B loop boundary
    if (this.loopEnabled && this.loop && this.loop.endTime > this.loop.startTime) {
      const { startTime: loopA, endTime: loopB } = this.loop
      let effectiveHorizonT = horizonSourceT
      if (currentSourceT >= loopB) {
        if (!isMidiSourceMode(this.capabilities.effectiveSource) && this.capabilities.timeStretchMode === 'media-preserves-pitch') {
          // HTMLAudioElement has no native loopStart/loopEnd; seek explicitly and reset PLL span
          this.seekActiveMediaChannels(loopA)
          this.pll.resetSpan(loopA, heardNow, true)
          this.scheduledUntilSourceT = Math.max(0, loopA - START_PICKUP_GRACE_SEC)
          this.synth?.allNotesOff()
          for (const cb of this.loopRestartListeners) cb()
          effectiveHorizonT = loopA + Math.max(0, heardHorizon - heardNow) * this.rate
        } else {
          // Advance master clock anchor cleanly on natural wrap; if seeked past loopB,
          // NEVER back-date loopEndHeard into the past (which would dump the whole loop at nowCtx = loud "duang" chord!)
          const span = loopB - loopA
          const effRate = this.pll.getEffectiveRate(this.rate)
          const spanCtx = span / this.rate
          let loopEndHeard =
            this.pll.anchorSourceTime >= loopB - 0.01
              ? heardNow
              : this.pll.anchorHeardCtx + (loopB - this.pll.anchorSourceTime) / effRate
          while (loopEndHeard + spanCtx <= heardNow) {
            loopEndHeard += spanCtx
          }
          if (!Number.isFinite(loopEndHeard) || heardNow - loopEndHeard > 0.35 || loopEndHeard > heardNow + 0.1) {
            loopEndHeard = heardNow
          }
          const hasMediaLeadMaster = Boolean(
            this.capabilities.effectiveSource === 'midi_backing' &&
            this.leadChannel &&
            this.leadChannel.isPlaying &&
            this.leadChannel.timeStretchMode === 'media-preserves-pitch',
          )
          const wrapAnchorHeard = hasMediaLeadMaster ? heardNow : loopEndHeard
          this.pll.resetSpan(loopA, wrapAnchorHeard, hasMediaLeadMaster)
          this.scheduledUntilSourceT = Math.max(0, loopA - START_PICKUP_GRACE_SEC)
          this.synth?.allNotesOff()
          if (hasMediaLeadMaster) {
            this.leadChannel!.seekMedia(loopA)
          }
          for (const cb of this.loopRestartListeners) cb()
          // Immediately compute horizon for the new pass (bounded to lookahead so we never burst-schedule stale notes)
          effectiveHorizonT = loopA + Math.min(SCHEDULER_LOOKAHEAD_SEC + 0.05, Math.max(0, heardHorizon - wrapAnchorHeard)) * this.rate
        }
      }
      // Schedule up to min(effectiveHorizonT, loopB) (keep pickupStart below anchorSourceTime on first tick)
      const windowStart = this.scheduledUntilSourceT
      const windowEnd = Math.min(effectiveHorizonT, loopB)
      if (windowEnd > windowStart) {
        this.scheduleEventsInSourceRange(windowStart, windowEnd)
        this.scheduledUntilSourceT = windowEnd
      }
      return
    }

    // Handle end of song
    if (currentSourceT >= this.duration) {
      this.pausedSourceTime = this.duration
      this.stopInternal(true)
      for (const cb of this.endedListeners) cb()
      return
    }

    const windowStart = this.scheduledUntilSourceT
    const windowEnd = Math.min(horizonSourceT, this.duration)
    if (windowEnd > windowStart) {
      this.scheduleEventsInSourceRange(windowStart, windowEnd)
      this.scheduledUntilSourceT = windowEnd
    }
  }

  private sourceToCtxTime(sourceT: number): number {
    const effRate = this.pll.getEffectiveRate(this.rate)
    const heardAtSource = this.pll.anchorHeardCtx + (sourceT - this.pll.anchorSourceTime) / effRate
    return heardAtSource + this.latencyTracker.getSmoothedLatencySec(this.getOutputLatencySec())
  }

  private scheduleEventsInSourceRange(t0: number, t1: number): void {
    const synth = this.synth
    if (!synth) return
    const eff = this.capabilities.effectiveSource
    const nowCtx = this.ctx?.currentTime ?? 0
    const anchorT = this.pll.anchorSourceTime
    const anchorCtx = Math.max(nowCtx, this.sourceToCtxTime(anchorT))

    // 1. Metronome clicks (never emit an extra click in the pre-anchor pickup grace window)
    if (this.metronomeEnabled) {
      const metroStart = Math.max(t0, anchorT - 0.005)
      if (t1 > metroStart) {
        const beats = this.timeMap.getBeatsInRange(metroStart, t1)
        for (const b of beats) {
          const when = b.time < anchorT ? anchorCtx : this.sourceToCtxTime(b.time)
          synth.scheduleClick(when, b.isDownbeat, 1.0)
        }
      }
    }

    // 2. MIDI & MIDI Backing multi-track notes
    if (isMidiSourceMode(eff)) {
      const useBackingFilter = eff === 'midi_backing'
      for (let ti = 0; ti < this.rawTracks.length; ti++) {
        const rawTr = this.rawTracks[ti]
        if (this.getEffectiveTrackGain(rawTr.name) <= 0.001) continue
        // In `midi_backing`, soloing a track auditions its raw notes; otherwise play filtered track & skip suppressed tracks
        const tr =
          useBackingFilter && this.soloTrack !== rawTr.name
            ? (this.filteredTracks[ti] ?? rawTr)
            : rawTr
        if (useBackingFilter && this.soloTrack !== rawTr.name && this.suppressedTracks.has(rawTr.name)) {
          continue
        }
        const notes = tr.notes
        let i = lowerBoundTuple(notes, t0)
        for (; i < notes.length; i++) {
          const [onset, dur, pitch, vel] = notes[i]
          if (onset >= t1) break
          if (onset < t0) continue
          if (tr.drum) {
            if (onset < anchorT) {
              if (onset < anchorT - START_PICKUP_GRACE_SEC) continue
              synth.scheduleDrum({ trackKey: tr.name, pitch, velocity: vel, startTime: anchorCtx })
            } else {
              synth.scheduleDrum({ trackKey: tr.name, pitch, velocity: vel, startTime: this.sourceToCtxTime(onset) })
            }
          } else {
            const shiftedPitch = clamp(pitch + this.transpose, 21, 108)
            if (onset < anchorT) {
              const remaining = onset + dur - anchorT
              if (remaining <= 0.01) continue
              synth.scheduleNote({
                trackKey: tr.name,
                program: this.trackProgramOverrides[tr.name] ?? tr.program,
                pitch: shiftedPitch,
                velocity: vel,
                startTime: anchorCtx,
                duration: Math.max(0.03, remaining / this.rate),
              })
            } else {
              synth.scheduleNote({
                trackKey: tr.name,
                program: this.trackProgramOverrides[tr.name] ?? tr.program,
                pitch: shiftedPitch,
                velocity: vel,
                startTime: this.sourceToCtxTime(onset),
                duration: Math.max(0.03, dur / this.rate),
              })
            }
          }
        }
      }
    }

    // 3. Pinned `谱面主旋律` (`ch 14`) — strictly driven by effective guide gain (0 by default; >=0.75 when soloed)
    const effGuide = this.getEffectiveGuideGain()
    if (effGuide > 0.005) {
      const guideNotes = this.getGuideMelodyNotes()
      if (guideNotes.length > 0) {
        let i = lowerBoundMelody(guideNotes, t0)
        for (; i < guideNotes.length; i++) {
          const m = guideNotes[i]
          if (m.t >= t1) break
          if (m.t < t0) continue
          if (m.t < anchorT) {
            const remaining = m.te - anchorT
            if (remaining <= 0.01) continue
            synth.scheduleNote({
              isGuide: true,
              program: this.guideProgram,
              pitch: clamp(m.pitch + this.transpose, 21, 108),
              velocity: m.velocity ?? 0.82,
              startTime: anchorCtx,
              duration: Math.max(0.04, remaining / this.rate),
            })
          } else {
            const when = this.sourceToCtxTime(m.t)
            synth.scheduleNote({
              isGuide: true,
              program: this.guideProgram,
              pitch: clamp(m.pitch + this.transpose, 21, 108),
              velocity: m.velocity ?? 0.82,
              startTime: when,
              duration: Math.max(0.04, (m.te - m.t) / this.rate),
            })
          }
        }
      }
    }
  }

  private scheduleSteadyMidiWindow(heardNow: number, heardHorizon: number): void {
    const synth = this.synth
    if (!synth) return
    const lat = this.latencyTracker.getSmoothedLatencySec(this.getOutputLatencySec())
    const qPerSec = (this.timeMap.medianBpm / 60) * this.rate
    const currentQ = this.startSteadyQ + Math.max(0, heardNow - this.pll.anchorHeardCtx) * qPerSec
    const horizonQ = this.startSteadyQ + Math.max(0, heardHorizon - this.pll.anchorHeardCtx) * qPerSec
    const qToCtx = (q: number) => this.pll.anchorHeardCtx + (q - this.startSteadyQ) / qPerSec + lat

    if (this.loopEnabled && this.loop && this.loop.endTime > this.loop.startTime) {
      const qA = this.timeMap.t2q(this.loop.startTime)
      const qB = this.timeMap.t2q(this.loop.endTime)
      let effectiveHorizonQ = horizonQ
      if (currentQ >= qB) {
        const spanQ = Math.max(0.25, qB - qA)
        const spanCtx = spanQ / qPerSec
        let loopEndHeard = this.pll.anchorHeardCtx + (qB - this.startSteadyQ) / qPerSec
        while (loopEndHeard + spanCtx <= heardNow) {
          loopEndHeard += spanCtx
        }
        this.startSteadyQ = qA
        this.pll.resetSpan(this.loop.startTime, loopEndHeard, false)
        this.scheduledUntilSteadyQ = this.timeMap.t2q(Math.max(0, this.loop.startTime - START_PICKUP_GRACE_SEC))
        synth.allNotesOff()
        for (const cb of this.loopRestartListeners) cb()
        // Immediately compute horizon for the new pass so beat-1 events are not delayed by a tick
        effectiveHorizonQ = qA + Math.max(0, heardHorizon - loopEndHeard) * qPerSec
      }
      const wStartQ = this.scheduledUntilSteadyQ
      const wEndQ = Math.min(effectiveHorizonQ, qB)
      if (wEndQ > wStartQ) {
        this.scheduleSteadyEventsInQRange(wStartQ, wEndQ, qPerSec, qToCtx)
        this.scheduledUntilSteadyQ = wEndQ
      }
      return
    }

    const endQ = this.timeMap.t2q(this.duration)
    if (currentQ >= endQ) {
      this.pausedSourceTime = this.duration
      this.stopInternal(true)
      for (const cb of this.endedListeners) cb()
      return
    }

    const wStartQ = this.scheduledUntilSteadyQ
    const wEndQ = Math.min(horizonQ, endQ)
    if (wEndQ > wStartQ) {
      this.scheduleSteadyEventsInQRange(wStartQ, wEndQ, qPerSec, qToCtx)
      this.scheduledUntilSteadyQ = wEndQ
    }
  }

  private scheduleSteadyEventsInQRange(
    q0: number,
    q1: number,
    qPerSec: number,
    qToCtx: (q: number) => number,
  ): void {
    const synth = this.synth!
    const t0 = this.timeMap.q2t(q0)
    const t1 = this.timeMap.q2t(q1)
    const nowCtx = this.ctx?.currentTime ?? 0
    const anchorT = this.pll.anchorSourceTime
    const anchorCtx = Math.max(nowCtx, qToCtx(this.startSteadyQ))

    // Metronome clicks on exact quarter-note/beat grid (never emit an extra click before startSteadyQ)
    if (this.metronomeEnabled) {
      const metroQ0 = Math.max(q0, this.startSteadyQ - 0.01)
      if (q1 > metroQ0) {
        const beatStepQ = 4 / (this.timeMap.meter[1] || 4)
        const bpb = Math.max(1, this.timeMap.meter[0] || 4)
        const firstIdx = Math.ceil(metroQ0 / beatStepQ - 1e-6)
        const lastIdx = Math.floor(q1 / beatStepQ - 1e-6)
        for (let idx = firstIdx; idx <= lastIdx; idx++) {
          const bq = idx * beatStepQ
          if (bq < metroQ0 || bq >= q1) continue
          const isAccent = ((idx % bpb) + bpb) % bpb === 0
          const when = bq < this.startSteadyQ ? anchorCtx : qToCtx(bq)
          synth.scheduleClick(when, isAccent, 1.0)
        }
      }
    }

    const useBackingFilter = this.capabilities.effectiveSource === 'midi_backing'
    for (let ti = 0; ti < this.rawTracks.length; ti++) {
      const rawTr = this.rawTracks[ti]
      if (this.getEffectiveTrackGain(rawTr.name) <= 0.001) continue
      const tr =
        useBackingFilter && this.soloTrack !== rawTr.name
          ? (this.filteredTracks[ti] ?? rawTr)
          : rawTr
      if (useBackingFilter && this.soloTrack !== rawTr.name && this.suppressedTracks.has(rawTr.name)) {
        continue
      }
      const notes = tr.notes
      let i = lowerBoundTuple(notes, t0)
      for (; i < notes.length; i++) {
        const [onset, dur, pitch, vel] = notes[i]
        if (onset >= t1) break
        if (onset < t0) continue
        if (tr.drum) {
          if (onset < anchorT) {
            if (onset < anchorT - START_PICKUP_GRACE_SEC) continue
            synth.scheduleDrum({ trackKey: tr.name, pitch, velocity: vel, startTime: anchorCtx })
          } else {
            synth.scheduleDrum({ trackKey: tr.name, pitch, velocity: vel, startTime: qToCtx(this.timeMap.t2q(onset)) })
          }
        } else if (onset < anchorT) {
          if (onset + dur <= anchorT + 0.01) continue
          const nq1 = this.timeMap.t2q(onset + dur)
          const durSec = Math.max(0.03, (nq1 - this.startSteadyQ) / qPerSec)
          synth.scheduleNote({
            trackKey: tr.name,
            program: this.trackProgramOverrides[tr.name] ?? tr.program,
            pitch: clamp(pitch + this.transpose, 21, 108),
            velocity: vel,
            startTime: anchorCtx,
            duration: durSec,
          })
        } else {
          const nq0 = this.timeMap.t2q(onset)
          const nq1 = this.timeMap.t2q(onset + dur)
          const when = qToCtx(nq0)
          const durSec = Math.max(0.03, (nq1 - nq0) / qPerSec)
          synth.scheduleNote({
            trackKey: tr.name,
            program: this.trackProgramOverrides[tr.name] ?? tr.program,
            pitch: clamp(pitch + this.transpose, 21, 108),
            velocity: vel,
            startTime: when,
            duration: durSec,
          })
        }
      }
    }

    const effGuide = this.getEffectiveGuideGain()
    if (effGuide > 0.005) {
      const guideNotes = this.getGuideMelodyNotes()
      if (guideNotes.length > 0) {
        let i = lowerBoundMelody(guideNotes, t0)
        for (; i < guideNotes.length; i++) {
          const m = guideNotes[i]
          if (m.t >= t1) break
          if (m.t < t0) continue
          if (m.t < anchorT) {
            if (m.te <= anchorT + 0.01) continue
            const mq1 = this.timeMap.t2q(m.te)
            synth.scheduleNote({
              isGuide: true,
              program: this.guideProgram,
              pitch: clamp(m.pitch + this.transpose, 21, 108),
              velocity: m.velocity ?? 0.82,
              startTime: anchorCtx,
              duration: Math.max(0.04, (mq1 - this.startSteadyQ) / qPerSec),
            })
          } else {
            const mq0 = this.timeMap.t2q(m.t)
            const mq1 = this.timeMap.t2q(m.te)
            synth.scheduleNote({
              isGuide: true,
              program: this.guideProgram,
              pitch: clamp(m.pitch + this.transpose, 21, 108),
              velocity: m.velocity ?? 0.82,
              startTime: qToCtx(mq0),
              duration: Math.max(0.04, (mq1 - mq0) / qPerSec),
            })
          }
        }
      }
    }
  }

  // ---------- Subscriptions ----------

  getState(): AudioEngineState {
    return {
      loading: this.loading,
      buffering: this.buffering,
      playing: this.playing,
      waiting: this.waiting,
      countingIn: this.countingIn,
      countInBeat: this.countInBeat,
      sourceMode: this.sourceMode,
      rate: this.rate,
      transpose: this.transpose,
      backingGain: this.backingGain,
      leadStemGain: this.leadStemGain,
      synthGuideGain: this.synthGuideGain,
      guideGain: this.synthGuideGain,
      originalGuideGain: this.synthGuideGain,
      backingGuideGain: this.synthGuideGain,
      midiGuideGain: this.synthGuideGain,
      metronomeEnabled: this.metronomeEnabled,
      metronomeVolume: this.metronomeVolume,
      steadyTempo: this.steadyTempo,
      removeMelodyInMidi: this.sourceMode === 'midi_backing',
      scoreMelodyFilter: this.scoreMelodyFilter,
      soloTrack: this.soloTrack,
      guideProgram: this.guideProgram,
      loop: this.loop ? { ...this.loop } : null,
      loopEnabled: this.loopEnabled,
      tracks: this.rawTracks.map((tr) => ({
        name: tr.name,
        program: tr.program,
        programOverride: this.trackProgramOverrides[tr.name] ?? null,
        drum: tr.drum,
        noteCount: tr.notes.length,
        suppressedByMelodyRemoval:
          this.capabilities.effectiveSource === 'midi_backing' &&
          this.suppressedTracks.has(tr.name),
      })),
      trackMutes: { ...this.trackMutes },
      trackVolumes: { ...this.trackVolumes },
      midiSynthEngine: this.midiSynthEngine,
      soundfontLoading: this.soundfontLoading,
      soundfontProgress: this.soundfontProgress,
      capabilities: { ...this.capabilities },
      error: this.error,
    }
  }

  subscribe(listener: (state: AudioEngineState) => void): () => void {
    this.stateListeners.add(listener)
    return () => {
      this.stateListeners.delete(listener)
    }
  }

  onLoopRestart(cb: () => void): () => void {
    this.loopRestartListeners.add(cb)
    return () => {
      this.loopRestartListeners.delete(cb)
    }
  }

  onEnded(cb: () => void): () => void {
    this.endedListeners.add(cb)
    return () => {
      this.endedListeners.delete(cb)
    }
  }

  onCountIn(cb: (remaining: number | null, beatIndex: number) => void): () => void {
    this.countInListeners.add(cb)
    return () => {
      this.countInListeners.delete(cb)
    }
  }

  private emitState(): void {
    const snap = this.getState()
    for (const cb of this.stateListeners) cb(snap)
  }

  dispose(): void {
    this.disposed = true
    this.playIntentToken++
    this.loadSeq++
    this.sourceSwitchToken++
    this.loadPromise = null
    this.sourcePrepPromise = null
    this.leadOverlayLoadPromise = null
    this.leadOverlayLoadingWorklet = false
    this.lastBackingLeadResyncHeardCtx = -Infinity
    this.pendingResumeAfterPrep = false
    this.prepTargetMode = null
    this.prepTargetWorklet = false
    this.cancelCountIn()
    this.stopInternal(false)
    this.latencyTracker.reset()
    this.originalChannel?.abortMedia()
    this.backingChannel?.abortMedia()
    this.leadChannel?.abortMedia()
    this.originalChannel?.dispose()
    this.backingChannel?.dispose()
    this.leadChannel?.dispose()
    this.synth?.dispose()
    this.unsubSpessa?.()
    this.unsubSpessa = null
    this.stateListeners.clear()
    this.loopRestartListeners.clear()
    this.endedListeners.clear()
    this.countInListeners.clear()
    this.bufferCache.clear()
    if (this.ctx) {
      disposeSpessaForContext(this.ctx)
      void this.ctx.close()
      this.ctx = null
    }
  }
}

function lowerBoundTuple(notes: [number, number, number, number][], target: number): number {
  let lo = 0
  let hi = notes.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (notes[mid][0] < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

function lowerBoundMelody(notes: SynthNoteEvent[], target: number): number {
  let lo = 0
  let hi = notes.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (notes[mid].t < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

let sharedInstance: AudioEngine | null = null
export function getSharedAudioEngine(): AudioEngine {
  if (!sharedInstance) sharedInstance = new AudioEngine()
  return sharedInstance
}
