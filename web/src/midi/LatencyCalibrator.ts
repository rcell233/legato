import type { MidiInputManager } from './MidiInputManager'
import type { CalibrationProgress, CalibrationResult } from './types'

export interface CalibrationStartOptions {
  /** Preparation delay in seconds before warm-up beat 1 sounds (default 1.2s) */
  prepDelaySec?: number
  /** Warm-up count-in beats before recorded beats begin (default 4) */
  warmupClicks?: number
  /** Recorded calibration beats (default 8) */
  clicks?: number
  /** Tempo in BPM (default 96) */
  bpm?: number
  /** Optional MIDI input source */
  midi?: MidiInputManager
  /** Listen to Spacebar taps as well (default true) */
  listenSpaceKey?: boolean
}

function median(sorted: number[]): number {
  const n = sorted.length
  if (n === 0) return 0
  const mid = Math.floor(n / 2)
  return n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/**
 * Audio-to-input latency calibrator with dedicated preparation & warm-up count-in phase.
 *
 * Workflow:
 * 1. `ready` phase (~1.2s): gives the player time to move hands from mouse to EWI / keyboard & warms up AudioContext.
 * 2. `warmup` phase (default 4 beats): steady count-in woodblock ticks so the player locks into the groove before beat 1.
 * 3. `recording` phase (default 8 beats): crisp metronome clicks capturing per-beat attack offsets.
 * 4. `done` phase: discards timing outliers via MAD and computes median latency (ms) and spread.
 *
 * Clock reference:
 * Anchors `expectedPerfMs` to the exact `AudioContext` render clock (`perfNow + (clickCtx - ctx.currentTime) * 1000`),
 * matching `AudioEngine.sourceToCtxTime()` + `MidiInputManager.performanceTimeToSourceTime()` 1:1 (including Web Audio
 * output buffer latency + OS/headphone latency + MIDI transport latency).
 */
export class LatencyCalibrator {
  private readonly getContext: () => AudioContext
  private progress: CalibrationProgress = {
    running: false,
    phase: 'idle',
    bpm: 96,
    totalWarmupClicks: 4,
    warmupClick: 0,
    warmupTapped: false,
    totalClicks: 8,
    currentClick: 0,
    capturedTaps: 0,
    beatSamples: Array.from({ length: 8 }, () => null),
    samplesMs: [],
    lastTapDeltaMs: null,
    result: null,
    error: null,
  }

  private warmupPerfTimes: number[] = []
  private clickPerfTimes: number[] = []
  private matchedClicks = new Set<number>()
  private timers: number[] = []
  private unsubMidi: (() => void) | null = null
  private keyDownListener: ((e: KeyboardEvent) => void) | null = null
  private keyUpListener: ((e: KeyboardEvent) => void) | null = null
  private pendingResolve: ((res: CalibrationResult) => void) | null = null
  private runToken = 0
  private readonly listeners = new Set<(p: CalibrationProgress) => void>()

  constructor(getContext: () => AudioContext) {
    this.getContext = getContext
  }

  getProgress(): CalibrationProgress {
    return {
      ...this.progress,
      beatSamples: this.progress.beatSamples.slice(),
      samplesMs: this.progress.samplesMs.slice(),
    }
  }

  subscribe(cb: (p: CalibrationProgress) => void): () => void {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  private emit(): void {
    const snap = this.getProgress()
    for (const cb of this.listeners) cb(snap)
  }

  async start(options?: CalibrationStartOptions): Promise<CalibrationResult> {
    this.stop()

    const ctx = this.getContext()
    if (ctx.state === 'suspended') {
      await ctx.resume()
    }

    const prepDelaySec = Math.max(0.4, Math.min(3.0, options?.prepDelaySec ?? 1.2))
    const totalWarmupClicks = Math.max(0, Math.min(12, Math.round(options?.warmupClicks ?? 4)))
    const totalClicks = Math.max(4, Math.min(16, Math.round(options?.clicks ?? 8)))
    const bpm = Math.max(50, Math.min(160, Math.round(options?.bpm ?? 96)))
    const intervalSec = 60 / bpm
    const token = ++this.runToken

    this.warmupPerfTimes = []
    this.clickPerfTimes = []
    this.matchedClicks.clear()
    this.progress = {
      running: true,
      phase: 'ready',
      bpm,
      totalWarmupClicks,
      warmupClick: 0,
      warmupTapped: false,
      totalClicks,
      currentClick: 0,
      capturedTaps: 0,
      beatSamples: Array.from({ length: totalClicks }, () => null),
      samplesMs: [],
      lastTapDeltaMs: null,
      result: null,
      error: null,
    }
    this.emit()

    // Anchor wall-clock performance.now() <-> AudioContext render clock
    const perfBase = performance.now()
    const ctxBase = ctx.currentTime
    const firstWarmupCtx = ctxBase + prepDelaySec
    const firstRecordCtx = firstWarmupCtx + totalWarmupClicks * intervalSec

    // Schedule warm-up count-in beats
    for (let w = 0; w < totalWarmupClicks; w++) {
      const warmCtx = firstWarmupCtx + w * intervalSec
      this.scheduleWarmupSound(ctx, warmCtx, w === 0)
      const expectedPerfMs = perfBase + (warmCtx - ctxBase) * 1000
      this.warmupPerfTimes.push(expectedPerfMs)

      const delayMs = Math.max(0, (warmCtx - ctx.currentTime) * 1000)
      const t = window.setTimeout(() => {
        if (token !== this.runToken) return
        this.progress.phase = 'warmup'
        this.progress.warmupClick = w + 1
        this.emit()
      }, delayMs)
      this.timers.push(t)
    }

    // Schedule recorded calibration beats
    for (let i = 0; i < totalClicks; i++) {
      const clickCtx = firstRecordCtx + i * intervalSec
      this.scheduleRecordClickSound(ctx, clickCtx, i % 4 === 0)
      const expectedPerfMs = perfBase + (clickCtx - ctxBase) * 1000
      this.clickPerfTimes.push(expectedPerfMs)

      const delayMs = Math.max(0, (clickCtx - ctx.currentTime) * 1000)
      const t = window.setTimeout(() => {
        if (token !== this.runToken) return
        this.progress.phase = 'recording'
        this.progress.currentClick = i + 1
        this.emit()
      }, delayMs)
      this.timers.push(t)
    }

    // Listen to MIDI note-ons
    if (options?.midi) {
      this.unsubMidi = options.midi.onEvent((ev) => {
        if (ev.type === 'noteon') {
          this.recordTap(ev.performanceTime)
        }
      })
    }

    // Listen to Spacebar taps (capture both keydown & keyup so focused buttons never re-click)
    if (options?.listenSpaceKey !== false && typeof window !== 'undefined') {
      this.keyDownListener = (e: KeyboardEvent) => {
        if (e.code === 'Space') {
          const target = e.target as HTMLElement | null
          if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
          e.preventDefault()
          e.stopPropagation()
          if (!e.repeat) {
            this.recordTap(typeof e.timeStamp === 'number' && e.timeStamp > 0 ? e.timeStamp : performance.now())
          }
        }
      }
      this.keyUpListener = (e: KeyboardEvent) => {
        if (e.code === 'Space') {
          const target = e.target as HTMLElement | null
          if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
          e.preventDefault()
          e.stopPropagation()
        }
      }
      window.addEventListener('keydown', this.keyDownListener, { capture: true })
      window.addEventListener('keyup', this.keyUpListener, { capture: true })
    }

    return new Promise<CalibrationResult>((resolve) => {
      this.pendingResolve = resolve
      const lastClickCtx = firstRecordCtx + (totalClicks - 1) * intervalSec
      const finishDelayMs = (lastClickCtx - ctx.currentTime + Math.max(0.55, intervalSec * 0.85)) * 1000
      const endTimer = window.setTimeout(() => {
        if (token !== this.runToken) return
        this.finish()
      }, Math.max(500, finishDelayMs))
      this.timers.push(endTimer)
    })
  }

  recordTap(perfTimeMs?: number): void {
    if (!this.progress.running || this.clickPerfTimes.length === 0) return
    const tapMs = perfTimeMs ?? performance.now()

    // Check proximity to warm-up clicks so warm-up beat 4 never gets stolen as an early beat 1
    let minWarmAbs = Infinity
    for (let w = 0; w < this.warmupPerfTimes.length; w++) {
      const d = tapMs - this.warmupPerfTimes[w]
      if (d >= -160 && d <= 400) {
        const abs = Math.abs(d)
        if (abs < minWarmAbs) minWarmAbs = abs
      }
    }

    // Find closest unmatched recorded click within realistic human + hardware window [-140ms, +420ms]
    let bestIdx = -1
    let bestAbs = Infinity
    let bestDelta = 0
    for (let i = 0; i < this.clickPerfTimes.length; i++) {
      if (this.matchedClicks.has(i)) continue
      const delta = tapMs - this.clickPerfTimes[i]
      if (delta >= -140 && delta <= 420) {
        const abs = Math.abs(delta)
        if (abs < bestAbs) {
          bestAbs = abs
          bestIdx = i
          bestDelta = delta
        }
      }
    }

    if (bestIdx >= 0 && bestAbs <= minWarmAbs) {
      this.matchedClicks.add(bestIdx)
      const rounded = Math.round(bestDelta)
      this.progress.beatSamples[bestIdx] = rounded
      this.progress.samplesMs.push(rounded)
      this.progress.capturedTaps = this.progress.samplesMs.length
      this.progress.lastTapDeltaMs = rounded
      this.emit()
      return
    }

    // Otherwise if we're in ready/warmup or matched a warm-up beat, acknowledge input is alive
    if (minWarmAbs < Infinity || tapMs < this.clickPerfTimes[0]) {
      if (!this.progress.warmupTapped) {
        this.progress.warmupTapped = true
        this.emit()
      }
    }
  }

  private finish(): void {
    const beatSamples = this.progress.beatSamples.slice()
    const entries: Array<{ idx: number; val: number }> = []
    for (let i = 0; i < beatSamples.length; i++) {
      const v = beatSamples[i]
      if (v !== null) entries.push({ idx: i, val: v })
    }

    const resolve = this.pendingResolve
    this.cleanupListeners()

    let result: CalibrationResult
    if (entries.length === 0) {
      const ctx = this.getContext()
      const estOut = Math.round(((ctx.outputLatency || ctx.baseLatency || 0.025) * 1000) + 12)
      result = {
        medianMs: estOut,
        rawMedianMs: estOut,
        meanMs: estOut,
        spreadMs: 0,
        validSamples: 0,
        discardedOutliers: 0,
        samplesMs: [],
        beatSamples,
        outlierBeatIndices: [],
      }
      this.progress = {
        ...this.progress,
        running: false,
        phase: 'done',
        result,
        error: '未检测到电吹管吹奏或空格拍击，请确认 MIDI 已连接（或使用空格键 / 屏幕按钮跟拍）',
      }
    } else {
      const sortedVals = entries.map((e) => e.val).sort((a, b) => a - b)
      const med = median(sortedVals)
      const absDevs = sortedVals.map((v) => Math.abs(v - med)).sort((a, b) => a - b)
      const mad = Math.max(10, median(absDevs))

      // Discard outliers > 2.5 * MAD (keep all if <= 3 samples or if filtering leaves < 2)
      const filteredEntries =
        entries.length > 3 ? entries.filter((e) => Math.abs(e.val - med) <= 2.5 * mad) : entries
      const keptEntries = filteredEntries.length >= 2 ? filteredEntries : entries
      const keptIdxSet = new Set(keptEntries.map((e) => e.idx))
      const outlierBeatIndices = entries.filter((e) => !keptIdxSet.has(e.idx)).map((e) => e.idx)

      const keptSorted = keptEntries.map((e) => e.val).sort((a, b) => a - b)
      const rawMedianMs = Math.round(median(keptSorted))
      const finalMedian = Math.max(0, Math.min(400, rawMedianMs))
      const mean = keptSorted.reduce((a, b) => a + b, 0) / keptSorted.length
      const variance = keptSorted.reduce((a, b) => a + (b - mean) ** 2, 0) / keptSorted.length
      const spreadMs = Math.round(Math.sqrt(variance))

      result = {
        medianMs: finalMedian,
        rawMedianMs,
        meanMs: Math.round(mean),
        spreadMs,
        validSamples: keptSorted.length,
        discardedOutliers: outlierBeatIndices.length,
        samplesMs: keptSorted,
        beatSamples,
        outlierBeatIndices,
      }
      this.progress = {
        ...this.progress,
        running: false,
        phase: 'done',
        result,
        error: keptSorted.length < 3 ? '有效采样少于 3 拍，建议再测一次以获得更稳结果（也可手动应用）' : null,
      }
    }

    this.emit()
    resolve?.(result)
  }

  stop(): void {
    this.runToken++
    this.cleanupListeners()
    if (this.progress.running) {
      this.progress = { ...this.progress, running: false, phase: 'idle' }
      this.emit()
    }
  }

  private cleanupListeners(): void {
    for (const t of this.timers) clearTimeout(t)
    this.timers = []
    this.unsubMidi?.()
    this.unsubMidi = null
    if (typeof window !== 'undefined') {
      if (this.keyDownListener) {
        window.removeEventListener('keydown', this.keyDownListener, { capture: true })
        this.keyDownListener = null
      }
      if (this.keyUpListener) {
        window.removeEventListener('keyup', this.keyUpListener, { capture: true })
        this.keyUpListener = null
      }
    }
    this.pendingResolve = null
  }

  /** Soft woodblock / rim count-in tick for warm-up beats */
  private scheduleWarmupSound(ctx: AudioContext, when: number, accented: boolean): void {
    const osc = ctx.createOscillator()
    const env = ctx.createGain()
    osc.type = 'sine'
    const freq = accented ? 880 : 660
    osc.frequency.setValueAtTime(freq, when)
    osc.frequency.exponentialRampToValueAtTime(freq * 0.72, when + 0.028)
    env.gain.setValueAtTime(0.0001, when)
    env.gain.linearRampToValueAtTime(accented ? 0.34 : 0.24, when + 0.002)
    env.gain.exponentialRampToValueAtTime(0.0001, when + 0.045)
    osc.connect(env)
    env.connect(ctx.destination)
    osc.start(when)
    osc.stop(when + 0.05)
  }

  /** Crisp metronome click for recorded calibration beats */
  private scheduleRecordClickSound(ctx: AudioContext, when: number, accented: boolean): void {
    const osc = ctx.createOscillator()
    const env = ctx.createGain()
    osc.type = 'triangle'
    const freq = accented ? 1680 : 1160
    osc.frequency.setValueAtTime(freq, when)
    osc.frequency.exponentialRampToValueAtTime(freq * 0.65, when + 0.026)
    env.gain.setValueAtTime(0.0001, when)
    env.gain.linearRampToValueAtTime(accented ? 0.48 : 0.34, when + 0.002)
    env.gain.exponentialRampToValueAtTime(0.0001, when + 0.05)
    osc.connect(env)
    env.connect(ctx.destination)
    osc.start(when)
    osc.stop(when + 0.056)
  }

  dispose(): void {
    this.stop()
    this.listeners.clear()
  }
}

export interface VerifyHitSample {
  id: number
  rawMs: number
  compMs: number
  pitch: number | null
}

export interface VerifyMetronomeState {
  running: boolean
  bpm: number
  beatInBar: number // 1..4 (0 when idle)
  lastRawMs: number | null
  lastCompMs: number | null
  recentHits: VerifyHitSample[]
}

/**
 * Continuous verification metronome: plays a steady 4/4 beat and evaluates every
 * incoming MIDI note-on / Spacebar / screen tap against the current calibrated `latencyMs`
 * so the player can visually verify in real time that compensated offsets center around 0ms.
 */
export class LatencyVerifier {
  private readonly getContext: () => AudioContext
  private readonly getLatencyMs: () => number
  private state: VerifyMetronomeState = {
    running: false,
    bpm: 96,
    beatInBar: 0,
    lastRawMs: null,
    lastCompMs: null,
    recentHits: [],
  }

  private scheduledBeats: Array<{ index: number; perfMs: number; matched: boolean }> = []
  private nextBeatIndex = 0
  private nextBeatCtx = 0
  private perfBase = 0
  private ctxBase = 0
  private lookaheadTimer: number | null = null
  private uiTimers: number[] = []
  private unsubMidi: (() => void) | null = null
  private keyDownListener: ((e: KeyboardEvent) => void) | null = null
  private keyUpListener: ((e: KeyboardEvent) => void) | null = null
  private hitSeq = 0
  private runToken = 0
  private readonly listeners = new Set<(st: VerifyMetronomeState) => void>()

  constructor(getContext: () => AudioContext, getLatencyMs: () => number) {
    this.getContext = getContext
    this.getLatencyMs = getLatencyMs
  }

  getState(): VerifyMetronomeState {
    return { ...this.state, recentHits: this.state.recentHits.slice() }
  }

  subscribe(cb: (st: VerifyMetronomeState) => void): () => void {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  private emit(): void {
    const snap = this.getState()
    for (const cb of this.listeners) cb(snap)
  }

  async start(options?: { bpm?: number; midi?: MidiInputManager; listenSpaceKey?: boolean }): Promise<void> {
    this.stop()
    const ctx = this.getContext()
    if (ctx.state === 'suspended') {
      await ctx.resume()
    }

    const bpm = Math.max(50, Math.min(160, Math.round(options?.bpm ?? 96)))
    const token = ++this.runToken
    this.scheduledBeats = []
    this.nextBeatIndex = 0
    this.perfBase = performance.now()
    this.ctxBase = ctx.currentTime
    this.nextBeatCtx = this.ctxBase + 0.18

    this.state = {
      running: true,
      bpm,
      beatInBar: 0,
      lastRawMs: null,
      lastCompMs: null,
      recentHits: [],
    }
    this.emit()

    const tick = () => {
      if (token !== this.runToken || !this.state.running) return
      const intervalSec = 60 / this.state.bpm
      const horizon = ctx.currentTime + 0.22
      while (this.nextBeatCtx <= horizon) {
        const idx = this.nextBeatIndex++
        const when = this.nextBeatCtx
        this.nextBeatCtx += intervalSec
        const isDownbeat = idx % 4 === 0
        this.scheduleClick(ctx, when, isDownbeat)

        const perfMs = this.perfBase + (when - this.ctxBase) * 1000
        this.scheduledBeats.push({ index: idx, perfMs, matched: false })
        if (this.scheduledBeats.length > 24) {
          this.scheduledBeats.shift()
        }

        const delayMs = Math.max(0, (when - ctx.currentTime) * 1000)
        const ut = window.setTimeout(() => {
          if (token !== this.runToken || !this.state.running) return
          this.state.beatInBar = (idx % 4) + 1
          this.emit()
        }, delayMs)
        this.uiTimers.push(ut)
        if (this.uiTimers.length > 32) {
          this.uiTimers.splice(0, this.uiTimers.length - 24)
        }
      }
    }

    tick()
    this.lookaheadTimer = window.setInterval(tick, 75)

    if (options?.midi) {
      this.unsubMidi = options.midi.onEvent((ev) => {
        if (ev.type === 'noteon') {
          this.recordAttack(ev.performanceTime, ev.pitch)
        }
      })
    }

    if (options?.listenSpaceKey !== false && typeof window !== 'undefined') {
      this.keyDownListener = (e: KeyboardEvent) => {
        if (e.code === 'Space') {
          const target = e.target as HTMLElement | null
          if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
          e.preventDefault()
          e.stopPropagation()
          if (!e.repeat) {
            this.recordAttack(
              typeof e.timeStamp === 'number' && e.timeStamp > 0 ? e.timeStamp : performance.now(),
              null,
            )
          }
        }
      }
      this.keyUpListener = (e: KeyboardEvent) => {
        if (e.code === 'Space') {
          const target = e.target as HTMLElement | null
          if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
          e.preventDefault()
          e.stopPropagation()
        }
      }
      window.addEventListener('keydown', this.keyDownListener, { capture: true })
      window.addEventListener('keyup', this.keyUpListener, { capture: true })
    }
  }

  setBpm(bpm: number): void {
    const clamped = Math.max(50, Math.min(160, Math.round(bpm)))
    if (clamped === this.state.bpm) return
    this.state.bpm = clamped
    this.emit()
  }

  recordAttack(perfTimeMs?: number, pitch: number | null = null): void {
    if (!this.state.running || this.scheduledBeats.length === 0) return
    const tapMs = perfTimeMs ?? performance.now()
    const latencyMs = this.getLatencyMs()
    const halfIntervalMs = (30 / this.state.bpm) * 1000

    // Match against the beat closest to the compensated attack timestamp
    const compTapMs = tapMs - latencyMs
    let bestBeat: { index: number; perfMs: number; matched: boolean } | null = null
    let bestAbs = Infinity
    for (const b of this.scheduledBeats) {
      if (b.matched) continue
      const abs = Math.abs(compTapMs - b.perfMs)
      if (abs <= halfIntervalMs && abs < bestAbs) {
        bestAbs = abs
        bestBeat = b
      }
    }

    if (!bestBeat) return
    bestBeat.matched = true
    const rawMs = Math.round(tapMs - bestBeat.perfMs)
    const compMs = Math.round(compTapMs - bestBeat.perfMs)
    const sample: VerifyHitSample = {
      id: ++this.hitSeq,
      rawMs,
      compMs,
      pitch,
    }
    this.state = {
      ...this.state,
      lastRawMs: rawMs,
      lastCompMs: compMs,
      recentHits: [...this.state.recentHits.slice(-9), sample],
    }
    this.emit()
  }

  stop(): void {
    this.runToken++
    if (this.lookaheadTimer !== null) {
      clearInterval(this.lookaheadTimer)
      this.lookaheadTimer = null
    }
    for (const t of this.uiTimers) clearTimeout(t)
    this.uiTimers = []
    this.unsubMidi?.()
    this.unsubMidi = null
    if (typeof window !== 'undefined') {
      if (this.keyDownListener) {
        window.removeEventListener('keydown', this.keyDownListener, { capture: true })
        this.keyDownListener = null
      }
      if (this.keyUpListener) {
        window.removeEventListener('keyup', this.keyUpListener, { capture: true })
        this.keyUpListener = null
      }
    }
    if (this.state.running) {
      this.state = { ...this.state, running: false, beatInBar: 0 }
      this.emit()
    }
  }

  private scheduleClick(ctx: AudioContext, when: number, accented: boolean): void {
    const osc = ctx.createOscillator()
    const env = ctx.createGain()
    osc.type = 'triangle'
    const freq = accented ? 1560 : 1080
    osc.frequency.setValueAtTime(freq, when)
    osc.frequency.exponentialRampToValueAtTime(freq * 0.66, when + 0.025)
    env.gain.setValueAtTime(0.0001, when)
    env.gain.linearRampToValueAtTime(accented ? 0.42 : 0.28, when + 0.002)
    env.gain.exponentialRampToValueAtTime(0.0001, when + 0.048)
    osc.connect(env)
    env.connect(ctx.destination)
    osc.start(when)
    osc.stop(when + 0.055)
  }

  dispose(): void {
    this.stop()
    this.listeners.clear()
  }
}
