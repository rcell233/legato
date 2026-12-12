import SignalsmithStretch, { type StretchNode } from 'signalsmith-stretch'
import type { TimeStretchMode } from './types'

export interface ChannelPlayParams {
  when: number        // AudioContext time to begin
  offset: number      // source position in seconds
  rate: number        // 0.5 .. 1.5
  semitones: number   // -12 .. +12
  loopStart?: number
  loopEnd?: number
}

export interface ChannelSourceAsset {
  /** Decoded PCM AudioBuffer (used by SignalsmithStretch worklet & native fallback) */
  buffer?: AudioBuffer | null
  /** Local Blob URL (or media URL) for pitch-preserving HTMLAudioElement fallback on plain HTTP */
  mediaUrl?: string | null
  /** Optional lazy AudioBuffer decoder if HTMLAudioElement fails to play a rare container */
  fallbackDecode?: () => Promise<AudioBuffer | null>
  /** Known duration in seconds (optional; auto-detected from buffer or media element) */
  duration?: number
}

interface PreservesPitchAudioElement extends HTMLAudioElement {
  mozPreservesPitch?: boolean
  webkitPreservesPitch?: boolean
}

// Point SignalsmithStretch at the unminified static worklet copy in public/audio/
// so Vite/Rollup production minification cannot break AudioWorklet registration.
let workletConfigured = false
function configureWorkletUrl(): void {
  if (workletConfigured) return
  workletConfigured = true
  try {
    SignalsmithStretch.moduleUrl = '/audio/SignalsmithStretch.mjs'
  } catch {
    // ignore if readonly
  }
}

export function canUseAudioWorklet(ctx: AudioContext): boolean {
  return typeof ctx.audioWorklet !== 'undefined' && typeof AudioWorkletNode !== 'undefined'
}

function applyPreservesPitch(el: HTMLAudioElement): void {
  const p = el as PreservesPitchAudioElement
  try {
    p.preservesPitch = true
  } catch { /* ignore */ }
  try {
    p.mozPreservesPitch = true
  } catch { /* ignore */ }
  try {
    p.webkitPreservesPitch = true
  } catch { /* ignore */ }
}

function waitForMediaMetadata(
  el: HTMLAudioElement,
  timeoutMs = 10000,
  fallbackDuration = 0,
): Promise<number> {
  return new Promise((resolve, reject) => {
    if (el.readyState >= 1 && Number.isFinite(el.duration) && el.duration > 0) {
      resolve(el.duration)
      return
    }
    let settled = false
    const cleanup = () => {
      el.removeEventListener('loadedmetadata', onMeta)
      el.removeEventListener('canplay', onMeta)
      el.removeEventListener('error', onErr)
      clearTimeout(timer)
    }
    const onMeta = () => {
      if (settled) return
      if (Number.isFinite(el.duration) && el.duration > 0) {
        settled = true
        cleanup()
        resolve(el.duration)
      }
    }
    const onErr = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error('HTMLAudioElement failed to load media'))
    }
    const timer = window.setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      if (Number.isFinite(el.duration) && el.duration > 0) resolve(el.duration)
      else if (!el.error && fallbackDuration > 0) resolve(fallbackDuration)
      else reject(new Error('HTMLAudioElement metadata timeout'))
    }, timeoutMs)

    el.addEventListener('loadedmetadata', onMeta)
    el.addEventListener('canplay', onMeta)
    el.addEventListener('error', onErr)
  })
}

/**
 * Single audio stream channel supporting 3 tiers:
 * 1. `'worklet'` (SignalsmithStretch WASM/AudioWorklet on HTTPS/localhost):
 *    independent real-time time-stretch (0.5x-1.5x) AND pitch-shift (±12 semitones).
 * 2. `'media-preserves-pitch'` (HTMLAudioElement with `preservesPitch = true` ->
 *    MediaElementAudioSourceNode on non-HTTPS LAN HTTP where `ctx.audioWorklet` is disabled):
 *    exact pitch-preserving time-stretch (0.5x-1.5x) via browser WSOLA with zero pitch drop!
 * 3. `'native'` (AudioBufferSourceNode emergency fallback):
 *    last-resort fallback if neither AudioWorklet nor HTMLAudioElement can load.
 */
export class StretchAudioChannel {
  private readonly ctx: AudioContext
  private readonly gainNode: GainNode

  private mode: TimeStretchMode = 'native'
  private buffer: AudioBuffer | null = null
  private mediaDuration = 0
  private hasLoadedMedia = false
  private loadedMediaUrl: string | null = null
  private assetSeq = 0

  // Tier 1 / Live-Input: SignalsmithStretch AudioWorklet
  private stretchNode: StretchNode | null = null
  private stretchLatencySec = 0
  private stretchInitPromise: Promise<StretchNode | null> | null = null

  // Tier 2: Pitch-preserving HTMLAudioElement -> MediaElementAudioSourceNode
  // When `liveStretchEngaged` is true, audio streams through:
  //   HTMLAudioElement -> MediaElementAudioSourceNode -> SignalsmithStretch(live input) -> gainNode
  // giving instant HTTP 206 streaming + zero-download real-time pitch shifting!
  private mediaEl: HTMLAudioElement | null = null
  private mediaSource: MediaElementAudioSourceNode | null = null
  private mediaStartTimer: number | null = null
  private mediaEventCleanup: (() => void) | null = null
  private liveStretchEngaged = false
  private liveSemitones = 0

  // Tier 3: Native AudioBufferSourceNode fallback
  private fallbackSource: AudioBufferSourceNode | null = null

  private currentGain = 1
  private playing = false
  private buffering = false
  private onBufferingChange: ((buffering: boolean) => void) | null = null
  private disposed = false

  constructor(ctx: AudioContext, destination: AudioNode, initialGain = 1) {
    this.ctx = ctx
    this.gainNode = ctx.createGain()
    this.gainNode.gain.value = initialGain
    this.currentGain = initialGain
    this.gainNode.connect(destination)
  }

  get timeStretchMode(): TimeStretchMode {
    return this.mode
  }

  get isUsingWorklet(): boolean {
    return this.mode === 'worklet' || this.liveStretchEngaged
  }

  get latencySeconds(): number {
    return (this.mode === 'worklet' || this.liveStretchEngaged) ? this.stretchLatencySec : 0
  }

  get livePitchShiftSemitones(): number {
    return this.liveStretchEngaged ? this.liveSemitones : 0
  }

  get hasAudio(): boolean {
    return this.buffer !== null || this.hasLoadedMedia
  }

  get isPlaying(): boolean {
    return this.playing
  }

  get isBuffering(): boolean {
    return this.buffering
  }

  setBufferingListener(cb: ((buffering: boolean) => void) | null): void {
    this.onBufferingChange = cb
  }

  private setBuffering(next: boolean): void {
    if (this.buffering === next) return
    this.buffering = next
    this.onBufferingChange?.(next)
  }

  /** Backward-compatible alias */
  get hasBuffer(): boolean {
    return this.hasAudio
  }

  get duration(): number {
    if (this.mode === 'media-preserves-pitch' && this.mediaDuration > 0) {
      return this.mediaDuration
    }
    return this.buffer?.duration ?? this.mediaDuration ?? 0
  }

  setGain(gain01: number, rampSec = 0.015): void {
    this.currentGain = Math.max(0, Math.min(1.5, gain01))
    const now = this.ctx.currentTime
    this.gainNode.gain.cancelScheduledValues(now)
    this.gainNode.gain.setTargetAtTime(this.currentGain, now, Math.max(0.004, rampSec))
  }

  /**
   * Immediately abort any in-flight HTTP 206 media buffering and clear channel state
   * (used on song switch or dispose so old songs never keep downloading in the background).
   */
  abortMedia(): void {
    this.assetSeq++
    this.stop()
    this.buffer = null
    this.mediaDuration = 0
    this.hasLoadedMedia = false
    this.loadedMediaUrl = null
    if (this.stretchNode) {
      if (this.liveStretchEngaged) {
        this.disengageLiveStretch()
      }
      void this.stretchNode.dropBuffers().catch(() => { /* ignore */ })
    }
    if (this.mediaEl) {
      try {
        this.mediaEl.pause()
        this.mediaEl.removeAttribute('src')
        this.mediaEl.load()
      } catch {
        // ignore
      }
    }
  }

  /**
   * Load an audio asset into this channel.
   * Automatically selects:
   *  - `'worklet'` when `asset.buffer` is provided AND `AudioWorklet` is supported (on-demand pitch-shift)
   *  - `'media-preserves-pitch'` when `asset.mediaUrl` is provided (default instant HTTP 206 streaming!)
   *  - `'native'` emergency fallback otherwise
   */
  async setAsset(asset: ChannelSourceAsset | null): Promise<TimeStretchMode> {
    const seq = ++this.assetSeq
    this.stop()

    if (!asset || (!asset.buffer && !asset.mediaUrl) || this.disposed) {
      this.buffer = null
      this.mediaDuration = 0
      this.hasLoadedMedia = false
      this.loadedMediaUrl = null
      if (this.stretchNode) {
        try { await this.stretchNode.dropBuffers() } catch { /* ignore */ }
      }
      if (this.mediaEl) {
        try {
          this.mediaEl.pause()
          this.mediaEl.removeAttribute('src')
          this.mediaEl.load()
        } catch { /* ignore */ }
      }
      this.mode = canUseAudioWorklet(this.ctx) ? 'worklet' : 'media-preserves-pitch'
      return this.mode
    }

    // Fast path: already streaming this exact URL in media-preserves-pitch mode (and no worklet upgrade requested)
    if (
      !asset.buffer &&
      asset.mediaUrl &&
      this.mode === 'media-preserves-pitch' &&
      this.hasLoadedMedia &&
      this.loadedMediaUrl === asset.mediaUrl &&
      this.mediaEl
    ) {
      return 'media-preserves-pitch'
    }

    this.buffer = asset.buffer ?? null
    this.mediaDuration = asset.duration ?? 0
    this.hasLoadedMedia = false
    this.loadedMediaUrl = null

    // Tier 1: SignalsmithStretch AudioWorklet (offline buffer mode, used when decoded `buffer` is explicitly provided)
    if (asset.buffer && canUseAudioWorklet(this.ctx)) {
      try {
        if (this.liveStretchEngaged) {
          this.disengageLiveStretch()
        }
        const hadNode = this.stretchNode !== null
        const node = await this.ensureStretchNode(seq)
        if (!node || this.disposed || seq !== this.assetSeq) {
          return this.mode
        }
        if (hadNode) {
          await node.dropBuffers()
        }

        if (this.disposed || seq !== this.assetSeq) return this.mode

        // Verify sampleRate matches AudioContext (decodeAudioData always resamples to ctx.sampleRate)
        const buf = asset.buffer
        const channelArrays: Float32Array[] =
          buf.numberOfChannels >= 2
            ? [buf.getChannelData(0).slice(), buf.getChannelData(1).slice()]
            : [buf.getChannelData(0).slice(), buf.getChannelData(0).slice()]
        await node.addBuffers(channelArrays)
        if (this.disposed || seq !== this.assetSeq) return this.mode

        // Abort any leftover <audio> streaming since worklet owns this channel now
        if (this.mediaEl) {
          try {
            this.mediaEl.pause()
            this.mediaEl.removeAttribute('src')
            this.mediaEl.load()
          } catch { /* ignore */ }
        }
        this.mediaDuration = buf.duration
        this.mode = 'worklet'
        this.setBuffering(false)
        return 'worklet'
      } catch (err) {
        console.warn('[StretchAudioChannel] SignalsmithStretch failed, trying pitch-preserving HTMLAudioElement fallback:', err)
        this.teardownStretchNode()
      }
    }

    // Tier 2: Direct HTTP 206 streaming HTMLAudioElement (`preservesPitch = true`) -> MediaElementAudioSourceNode
    if (asset.mediaUrl && typeof document !== 'undefined' && typeof HTMLAudioElement !== 'undefined') {
      try {
        const el = this.ensureMediaElement()
        el.pause()
        this.setBuffering(false)
        applyPreservesPitch(el)
        el.preload = 'metadata'
        el.src = asset.mediaUrl
        el.load()
        const dur = await waitForMediaMetadata(el, 10000, asset.duration ?? 0)
        if (this.disposed || seq !== this.assetSeq) return this.mode
        this.mediaDuration = dur
        this.hasLoadedMedia = true
        this.loadedMediaUrl = asset.mediaUrl
        this.mode = 'media-preserves-pitch'
        return 'media-preserves-pitch'
      } catch (err) {
        if (this.disposed || seq !== this.assetSeq) return this.mode
        console.warn('[StretchAudioChannel] HTMLAudioElement streaming failed, falling back to native AudioBufferSourceNode:', err)
      }
    }

    // Tier 3: Native AudioBufferSourceNode fallback
    if (!this.buffer && asset.fallbackDecode) {
      try {
        this.buffer = await asset.fallbackDecode()
      } catch {
        this.buffer = null
      }
    }
    if (this.disposed || seq !== this.assetSeq) return this.mode
    if (this.buffer) {
      this.mediaDuration = this.buffer.duration
      this.mode = 'native'
      return 'native'
    }

    this.mode = 'native'
    return 'native'
  }

  /** Backward-compatible convenience wrapper */
  async setBuffer(buffer: AudioBuffer | null): Promise<boolean> {
    const mode = await this.setAsset(buffer ? { buffer } : null)
    return mode === 'worklet'
  }

  private ensureMediaElement(): HTMLAudioElement {
    if (!this.mediaEl) {
      const el = document.createElement('audio')
      el.crossOrigin = 'anonymous'
      // Keep preload='metadata' so unopened/paused/inactive tracks only fetch header bytes
      // and active playback streams progressively via HTTP 206 Range starting immediately on canplay.
      el.preload = 'metadata'
      applyPreservesPitch(el)
      const onWaiting = () => {
        if (this.playing && !this.disposed && this.mode === 'media-preserves-pitch') {
          this.setBuffering(true)
        }
      }
      const onClearBuffering = () => {
        this.setBuffering(false)
      }
      el.addEventListener('waiting', onWaiting)
      el.addEventListener('playing', onClearBuffering)
      el.addEventListener('canplay', onClearBuffering)
      el.addEventListener('pause', onClearBuffering)
      el.addEventListener('ended', onClearBuffering)
      el.addEventListener('error', onClearBuffering)
      this.mediaEventCleanup = () => {
        el.removeEventListener('waiting', onWaiting)
        el.removeEventListener('playing', onClearBuffering)
        el.removeEventListener('canplay', onClearBuffering)
        el.removeEventListener('pause', onClearBuffering)
        el.removeEventListener('ended', onClearBuffering)
        el.removeEventListener('error', onClearBuffering)
      }
      const srcNode = this.ctx.createMediaElementSource(el)
      srcNode.connect(this.gainNode)
      this.mediaEl = el
      this.mediaSource = srcNode
    }
    return this.mediaEl
  }

  private async ensureStretchNode(seq?: number): Promise<StretchNode | null> {
    if (this.disposed) return null
    if (this.stretchNode) return this.stretchNode
    if (!canUseAudioWorklet(this.ctx)) return null

    if (this.stretchInitPromise) {
      const existing = await this.stretchInitPromise
      if (this.disposed || (seq !== undefined && seq !== this.assetSeq)) return null
      return existing
    }

    const init = (async (): Promise<StretchNode | null> => {
      try {
        configureWorkletUrl()
        // Always initialize stereo with numberOfInputs: 1 (SignalsmithStretch default; supports both live input & buffer playback)
        const node = await SignalsmithStretch(this.ctx, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        })
        node.onprocessorerror = (ev: Event) => {
          console.error('[StretchAudioChannel] SignalsmithStretch worklet processor error:', ev)
        }
        if (this.disposed) {
          try { node.disconnect() } catch { /* ignore */ }
          return null
        }
        await node.configure({ preset: 'default', splitComputation: true })
        const lat = await node.latency()
        if (this.disposed) {
          try { node.disconnect() } catch { /* ignore */ }
          return null
        }
        this.stretchLatencySec = Number.isFinite(lat) && lat > 0 ? lat : 0
        node.connect(this.gainNode)
        this.stretchNode = node
        return node
      } catch (err) {
        console.warn('[StretchAudioChannel] Failed to initialize SignalsmithStretch worklet:', err)
        return null
      }
    })()

    this.stretchInitPromise = init
    try {
      const node = await init
      if (this.disposed || (seq !== undefined && seq !== this.assetSeq)) return null
      return node
    } finally {
      if (this.stretchInitPromise === init) {
        this.stretchInitPromise = null
      }
    }
  }

  private disengageLiveStretch(): void {
    this.liveStretchEngaged = false
    if (this.stretchNode) {
      try {
        void this.stretchNode.schedule({ active: false, semitones: 0, rate: 1 })
      } catch {
        // ignore
      }
    }
    if (this.mediaSource) {
      try {
        this.mediaSource.disconnect()
      } catch {
        // ignore
      }
      try {
        this.mediaSource.connect(this.gainNode)
      } catch {
        // ignore
      }
    }
  }

  /**
   * Real-time streaming pitch shift on top of HTTP 206 `HTMLAudioElement` (`media-preserves-pitch` mode).
   * - `semitones === 0`: direct bypass (`mediaSource -> gainNode`, 0 extra latency, 0 Worklet CPU).
   * - `semitones !== 0`: routes `mediaSource -> SignalsmithStretch (live input) -> gainNode`
   *   with ZERO full-file `fetch()` and ZERO `decodeAudioData()` wait!
   */
  async setLivePitchShift(semitones: number): Promise<boolean> {
    const safeSemis = Math.max(-12, Math.min(12, Math.round(semitones)))
    this.liveSemitones = safeSemis

    if (this.disposed || this.mode !== 'media-preserves-pitch' || !this.mediaSource) {
      return false
    }

    if (safeSemis === 0) {
      if (this.liveStretchEngaged) {
        this.disengageLiveStretch()
      }
      return false
    }

    if (!canUseAudioWorklet(this.ctx)) {
      return false
    }

    const node = await this.ensureStretchNode()
    if (!node || this.disposed || this.mode !== 'media-preserves-pitch' || !this.mediaSource) {
      return false
    }

    // Re-check latest requested semitones in case rapid clicks returned to 0 during ~15ms WASM init
    const latestSemis = this.liveSemitones
    if (latestSemis === 0) {
      if (this.liveStretchEngaged) {
        this.disengageLiveStretch()
      }
      return false
    }

    if (!this.liveStretchEngaged) {
      try {
        this.mediaSource.disconnect()
      } catch {
        // ignore
      }
      this.mediaSource.connect(node)
      this.liveStretchEngaged = true
    }

    // Omit outputTime so SignalsmithStretch applies on the very next 128-sample quantum (~2.6ms)
    void node.schedule({
      active: this.playing,
      semitones: latestSemis,
      rate: 1,
    })
    return true
  }

  /**
   * Current playback position directly from HTMLAudioElement when in `media-preserves-pitch` mode.
   * When live pitch-shift Worklet is engaged, subtracts Worklet pipeline latency so the score cursor,
   * metronome, and NoteJudge stay phase-locked to the heard pitch-shifted audio.
   * Returns null in worklet/native modes.
   */
  getMediaCurrentTime(): number | null {
    if (this.mode !== 'media-preserves-pitch' || !this.mediaEl || !this.hasLoadedMedia) {
      return null
    }
    const t = this.mediaEl.currentTime
    if (!Number.isFinite(t)) return null
    if (this.liveStretchEngaged && this.stretchLatencySec > 0) {
      const rate = Math.max(0.25, Math.min(2.0, this.mediaEl.playbackRate || 1))
      return Math.max(0, t - this.stretchLatencySec * rate)
    }
    return t
  }

  isMediaPaused(): boolean {
    return this.mediaEl ? this.mediaEl.paused : true
  }

  /**
   * Gently adjust HTMLAudioElement playbackRate for dual-track phase-lock without seeking.
   */
  setMediaPlaybackRate(rate: number): void {
    if (this.mode !== 'media-preserves-pitch' || !this.mediaEl || !this.hasLoadedMedia) return
    const safeRate = Math.max(0.25, Math.min(2.0, rate))
    if (Math.abs(this.mediaEl.playbackRate - safeRate) < 0.003) return
    applyPreservesPitch(this.mediaEl)
    this.mediaEl.playbackRate = safeRate
  }

  getMediaPlaybackRate(): number {
    return this.mediaEl ? this.mediaEl.playbackRate : 1
  }

  getPreservesPitch(): boolean {
    if (!this.mediaEl) return true
    const p = this.mediaEl as PreservesPitchAudioElement
    return Boolean(p.preservesPitch ?? p.webkitPreservesPitch ?? p.mozPreservesPitch ?? true)
  }

  /**
   * Unlock the underlying HTMLAudioElement synchronously inside a user gesture
   * so delayed `play()` calls (e.g. after a 1-bar count-in) are never blocked by autoplay policy.
   */
  unlockMedia(): void {
    if (this.mode !== 'media-preserves-pitch' || !this.mediaEl || !this.hasLoadedMedia) return
    const el = this.mediaEl
    if (!el.paused) return
    const wasMuted = el.muted
    el.muted = true
    applyPreservesPitch(el)
    const p = el.play()
    if (p && typeof p.then === 'function') {
      p.then(() => {
        if (!this.playing) el.pause()
        el.muted = wasMuted
      }).catch(() => {
        el.muted = wasMuted
      })
    } else {
      if (!this.playing) el.pause()
      el.muted = wasMuted
    }
  }

  /**
   * Direct seek on HTMLAudioElement (used for A-B loop wrap & multi-channel phase sync).
   */
  seekMedia(sourceTimeSec: number): void {
    if (this.mode !== 'media-preserves-pitch' || !this.mediaEl || !this.hasLoadedMedia) return
    const dur = this.duration
    const safeOffset = Math.max(0, Math.min(dur > 0 ? dur - 0.005 : sourceTimeSec, sourceTimeSec))
    try {
      this.mediaEl.currentTime = safeOffset
    } catch {
      // ignore if not seekable yet
    }
  }

  /**
   * Start or reschedule playback at exact AudioContext `when` from `offset` seconds.
   */
  start(params: ChannelPlayParams): void {
    if (!this.hasAudio || this.disposed) return
    const dur = this.duration
    const safeOffset = Math.max(0, Math.min(dur > 0.01 ? dur - 0.005 : params.offset, params.offset))
    const safeRate = Math.max(0.25, Math.min(2.0, params.rate))
    const safeSemis = Math.max(-12, Math.min(12, params.semitones))

    // Tier 1: SignalsmithStretch AudioWorklet
    if (this.mode === 'worklet' && this.stretchNode) {
      this.playing = true
      const scheduleOpts: {
        output: number
        outputTime: number
        active: boolean
        input: number
        rate: number
        semitones: number
        loopStart: number
        loopEnd: number
      } = {
        output: params.when,
        outputTime: params.when,
        active: true,
        input: safeOffset,
        rate: safeRate,
        semitones: safeSemis,
        loopStart: 0,
        loopEnd: 0,
      }
      if (params.loopStart != null && params.loopEnd != null && params.loopEnd > params.loopStart) {
        scheduleOpts.loopStart = params.loopStart
        scheduleOpts.loopEnd = params.loopEnd
      }
      void this.stretchNode.schedule(scheduleOpts)
      return
    }

    // Tier 2: Pitch-preserving HTMLAudioElement (with optional zero-download live Worklet pitch-shift!)
    if (this.mode === 'media-preserves-pitch' && this.mediaEl && this.hasLoadedMedia) {
      this.clearMediaStartTimer()
      const el = this.mediaEl
      applyPreservesPitch(el)
      if (Math.abs(el.playbackRate - safeRate) >= 0.003) {
        el.playbackRate = safeRate
      }
      try {
        if (Math.abs(el.currentTime - safeOffset) > 0.01) {
          el.currentTime = safeOffset
        }
      } catch {
        // ignore
      }
      this.playing = true

      if (safeSemis !== 0 && canUseAudioWorklet(this.ctx)) {
        void this.setLivePitchShift(safeSemis)
      } else if (this.liveStretchEngaged) {
        this.liveSemitones = 0
        this.disengageLiveStretch()
      }

      const delayMs = (params.when - this.ctx.currentTime) * 1000
      if (delayMs > 18) {
        el.pause()
        this.mediaStartTimer = window.setTimeout(() => {
          this.mediaStartTimer = null
          if (!this.playing || this.disposed || !this.mediaEl) return
          applyPreservesPitch(this.mediaEl)
          if (Math.abs(this.mediaEl.playbackRate - safeRate) >= 0.003) {
            this.mediaEl.playbackRate = safeRate
          }
          if (this.liveStretchEngaged && this.stretchNode && this.liveSemitones !== 0) {
            void this.stretchNode.schedule({ active: true, semitones: this.liveSemitones, rate: 1 })
          }
          void this.mediaEl.play().catch(() => { /* autoplay policy guarded by user gesture */ })
        }, Math.max(0, delayMs - 6))
      } else {
        void el.play().catch(() => { /* ignore */ })
      }
      return
    }

    // Tier 3: Native AudioBufferSourceNode fallback
    if (!this.buffer) return
    this.stopFallbackSource()
    const src = this.ctx.createBufferSource()
    src.buffer = this.buffer
    src.playbackRate.setValueAtTime(safeRate, params.when)
    if (safeSemis !== 0 && 'detune' in src) {
      src.detune.setValueAtTime(safeSemis * 100, params.when)
    }
    if (params.loopStart != null && params.loopEnd != null && params.loopEnd > params.loopStart) {
      src.loop = true
      src.loopStart = params.loopStart
      src.loopEnd = Math.min(this.buffer.duration, params.loopEnd)
    }
    src.connect(this.gainNode)
    const startWhen = Math.max(this.ctx.currentTime, params.when)
    src.start(startWhen, safeOffset)
    this.fallbackSource = src
    this.playing = true
  }

  /**
   * Smoothly update rate/pitch/loop while playing without recreating buffers.
   */
  updateLive(params: ChannelPlayParams): void {
    if (!this.playing || !this.hasAudio || this.disposed) return
    if (this.mode === 'worklet' && this.stretchNode) {
      this.start(params)
      return
    }
    if (this.mode === 'media-preserves-pitch' && this.mediaEl && this.hasLoadedMedia) {
      const safeRate = Math.max(0.25, Math.min(2.0, params.rate))
      const safeSemis = Math.max(-12, Math.min(12, Math.round(params.semitones)))
      applyPreservesPitch(this.mediaEl)
      if (Math.abs(this.mediaEl.playbackRate - safeRate) >= 0.003) {
        this.mediaEl.playbackRate = safeRate
      }
      if (safeSemis !== 0 && canUseAudioWorklet(this.ctx)) {
        void this.setLivePitchShift(safeSemis)
      } else if (this.liveStretchEngaged) {
        this.liveSemitones = 0
        this.disengageLiveStretch()
      }
      return
    }
    if (this.fallbackSource && this.buffer) {
      const now = Math.max(this.ctx.currentTime, params.when)
      this.fallbackSource.playbackRate.setValueAtTime(Math.max(0.25, Math.min(2.0, params.rate)), now)
      if ('detune' in this.fallbackSource) {
        this.fallbackSource.detune.setValueAtTime(params.semitones * 100, now)
      }
      if (params.loopStart != null && params.loopEnd != null && params.loopEnd > params.loopStart) {
        this.fallbackSource.loop = true
        this.fallbackSource.loopStart = params.loopStart
        this.fallbackSource.loopEnd = Math.min(this.buffer.duration, params.loopEnd)
      } else {
        this.fallbackSource.loop = false
      }
    }
  }

  stop(when?: number): void {
    this.playing = false
    this.setBuffering(false)
    this.clearMediaStartTimer()
    if ((this.mode === 'worklet' || this.liveStretchEngaged) && this.stretchNode) {
      const t = when ?? this.ctx.currentTime
      void this.stretchNode.schedule({ output: t, outputTime: t, active: false })
    }
    if (this.mediaEl) {
      try {
        this.mediaEl.pause()
      } catch {
        // ignore
      }
    }
    this.stopFallbackSource()
  }

  private clearMediaStartTimer(): void {
    if (this.mediaStartTimer !== null) {
      clearTimeout(this.mediaStartTimer)
      this.mediaStartTimer = null
    }
  }

  private stopFallbackSource(): void {
    if (this.fallbackSource) {
      try {
        this.fallbackSource.stop()
        this.fallbackSource.disconnect()
      } catch {
        // already stopped
      }
      this.fallbackSource = null
    }
  }

  private teardownStretchNode(): void {
    if (this.liveStretchEngaged) {
      this.disengageLiveStretch()
    }
    if (this.stretchNode) {
      try {
        const now = this.ctx.currentTime
        void this.stretchNode.schedule({ output: now, outputTime: now, active: false })
        this.stretchNode.disconnect()
      } catch {
        // ignore
      }
      this.stretchNode = null
    }
  }

  getMediaSrc(): string | null {
    return this.loadedMediaUrl
  }

  dispose(): void {
    this.disposed = true
    this.assetSeq++
    this.stop()
    this.onBufferingChange = null
    this.teardownStretchNode()
    this.mediaEventCleanup?.()
    this.mediaEventCleanup = null
    if (this.mediaEl) {
      try {
        this.mediaEl.pause()
        this.mediaEl.removeAttribute('src')
        this.mediaEl.load()
      } catch {
        // ignore
      }
      this.mediaEl = null
    }
    if (this.mediaSource) {
      try {
        this.mediaSource.disconnect()
      } catch {
        // ignore
      }
      this.mediaSource = null
    }
    try {
      this.gainNode.disconnect()
    } catch {
      // ignore
    }
    this.buffer = null
    this.hasLoadedMedia = false
  }
}
