/**
 * Zero-Teleport Monotonic Clock Baseline & Edge-Sampled Rate-Limited PLL.
 *
 * Designed for 60fps zero-allocation presentation timing across both:
 * - Web Audio AudioWorklet / Synth (authoritative AudioContext clock)
 * - Plain LAN HTTP `HTMLAudioElement` (`preservesPitch = true`), whose `currentTime`
 *   updates in coarse 50–250ms staircases.
 */

export const PLL_DEADBAND_SEC = 0.015
export const PLL_RESYNC_THRESHOLD_SEC = 0.35
export const PLL_TRIM_GAIN = 1.4
export const PLL_MAX_RATE_TRIM = 0.05
export const PLL_SETTLE_WINDOW_SEC = 0.18
export const LATENCY_EMA_ALPHA = 0.05
export const MAX_LATENCY_SEC = 0.25

export const LEAD_LOCK_GAIN = 0.15
export const LEAD_LOCK_MAX_TRIM = 0.02
export const LEAD_LOCK_DEADBAND_SEC = 0.035
export const LEAD_LOCK_MIN_RATE_STEP = 0.005
export const LEAD_LOCK_EVAL_INTERVAL_SEC = 0.25
export const LEAD_LOCK_STARTUP_SETTLE_SEC = 0.35
export const LEAD_LOCK_SEEK_THRESHOLD_SEC = 0.22
export const LEAD_LOCK_SEEK_COOLDOWN_SEC = 3.0

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

/**
 * Maintains an EMA-smoothed output latency estimate so `heardCtx = ctx.currentTime - smoothedLatencySec`
 * stays smooth and monotonic without inheriting raw `getOutputTimestamp().contextTime` jitter.
 */
export class HeardLatencyTracker {
  private smoothedLatencySec: number | null = null

  reset(): void {
    this.smoothedLatencySec = null
  }

  /**
   * Update EMA when `tsContextTime > 0` and return `heardCtx = max(0, ctxCurrentTime - latency)`.
   * Zero allocations on the hot path.
   */
  computeHeardContextTime(
    ctxCurrentTime: number,
    tsContextTime: number | null | undefined,
    fallbackLatencySec: number,
  ): number {
    if (
      typeof tsContextTime === 'number' &&
      tsContextTime > 0 &&
      Number.isFinite(tsContextTime)
    ) {
      const sampleLat = clamp(ctxCurrentTime - tsContextTime, 0, MAX_LATENCY_SEC)
      if (this.smoothedLatencySec === null) {
        this.smoothedLatencySec = sampleLat
      } else {
        this.smoothedLatencySec += LATENCY_EMA_ALPHA * (sampleLat - this.smoothedLatencySec)
      }
    }
    const lat = this.smoothedLatencySec !== null
      ? this.smoothedLatencySec
      : clamp(fallbackLatencySec, 0, MAX_LATENCY_SEC)
    return Math.max(0, ctxCurrentTime - lat)
  }

  getSmoothedLatencySec(fallbackLatencySec = 0): number {
    return this.smoothedLatencySec !== null
      ? this.smoothedLatencySec
      : clamp(fallbackLatencySec, 0, MAX_LATENCY_SEC)
  }
}

export type PllSampleAction = 'ignored-no-edge' | 'ignored-settle' | 'deadband' | 'trimmed' | 'resynced'

export interface LeadPhaseLockDecision {
  action: 'trim' | 'seek'
  rate: number
  targetTime?: number
}

/**
 * Edge-sampled rate-limited PLL with strict visual monotonic guard.
 *
 * Guarantees ZERO backward cursor teleports within any continuous playback span
 * (the monotonic guard resets ONLY on explicit `resetSpan()` calls: seek, stop, pause,
 * load, or loopWrap).
 */
export class MediaClockPLL {
  anchorHeardCtx = 0
  anchorSourceTime = 0
  rateTrim = 0

  private lastObservedMediaT: number | null = null
  private settleUntilHeardCtx = 0
  private prevDisplayT: number | null = null
  private lastLeadSeekHeardCtx = -Infinity
  private lastObservedLeadT: number | null = null
  private lastLeadEvalHeardCtx = -Infinity
  private leadSettleUntilHeardCtx = 0

  /**
   * Anchor a new continuous playback span (called on play, seek, loopWrap, stop, load).
   * Resets the visual monotonic guard and opens the 180ms settle window.
   */
  resetSpan(sourceTimeSec: number, heardCtx: number, openSettleWindow = true): void {
    this.anchorSourceTime = Math.max(0, sourceTimeSec)
    this.anchorHeardCtx = heardCtx
    this.rateTrim = 0
    this.lastObservedMediaT = null
    this.settleUntilHeardCtx = openSettleWindow ? heardCtx + PLL_SETTLE_WINDOW_SEC : heardCtx
    this.prevDisplayT = this.anchorSourceTime
    this.lastLeadSeekHeardCtx = -Infinity
    this.resetLeadLock(heardCtx, openSettleWindow)
  }

  /**
   * Reset lead-stem phase-lock state & open startup settle window (350ms) when lead audio
   * joins live, seeks, wraps, or changes playback rate.
   */
  resetLeadLock(heardCtx: number, openSettleWindow = true): void {
    this.lastObservedLeadT = null
    this.lastLeadEvalHeardCtx = -Infinity
    this.leadSettleUntilHeardCtx = openSettleWindow ? heardCtx + LEAD_LOCK_STARTUP_SETTLE_SEC : heardCtx
  }

  /**
   * Re-anchor clock continuously when playback rate changes mid-stream.
   * Preserves `prevDisplayT` so the visual monotonic guard stays unbroken.
   */
  reanchorForRateChange(sourceTimeSec: number, heardCtx: number): void {
    this.anchorSourceTime = Math.max(0, sourceTimeSec)
    this.anchorHeardCtx = heardCtx
    this.rateTrim = 0
    this.lastObservedMediaT = null
    this.settleUntilHeardCtx = heardCtx + PLL_SETTLE_WINDOW_SEC
    this.resetLeadLock(heardCtx, true)
  }

  /**
   * Reset only the visual monotonic guard (e.g. on loop wrap or steady-tempo toggle).
   */
  resetMonotonicGuard(initialDisplayT: number | null = null): void {
    this.prevDisplayT = initialDisplayT
  }

  /** Effective visual playback rate including active PLL trim. */
  getEffectiveRate(baseRate: number): number {
    return baseRate * (1 + this.rateTrim)
  }

  /** Raw unwrapped source time from the PLL linear model (zero allocation). */
  evaluateRaw(heardCtx: number, baseRate: number): number {
    const elapsed = Math.max(0, heardCtx - this.anchorHeardCtx)
    return this.anchorSourceTime + elapsed * baseRate * (1 + this.rateTrim)
  }

  /**
   * Evaluate presentation time with loop wrapping and strict visual monotonic guard.
   * Zero object allocations — safe to call every 60fps rAF frame.
   */
  evaluatePresentationTime(
    heardCtx: number,
    baseRate: number,
    duration: number,
    loopEnabled: boolean,
    loopStart: number,
    loopEnd: number,
  ): number {
    let rawT = this.evaluateRaw(heardCtx, baseRate)
    let wrappedThisEval = false

    if (loopEnabled && loopEnd > loopStart) {
      if (rawT >= loopEnd) {
        const span = loopEnd - loopStart
        rawT = loopStart + (((rawT - loopStart) % span) + span) % span
        // Detect wrap crossing so monotonic guard resets cleanly for the new pass
        if (this.prevDisplayT !== null && rawT < this.prevDisplayT - span * 0.5) {
          wrappedThisEval = true
        }
      }
    }

    const clamped = clamp(rawT, 0, Math.max(duration, rawT))
    if (this.prevDisplayT === null || wrappedThisEval) {
      this.prevDisplayT = clamped
      return clamped
    }

    // Strict visual monotonic guard: NEVER move backward during a continuous playback span
    const displayT = clamped >= this.prevDisplayT ? clamped : this.prevDisplayT
    this.prevDisplayT = displayT
    return displayT
  }

  /**
   * Apply monotonic guard to an externally computed presentation time (e.g. steady-tempo MIDI mode).
   */
  guardExternalTime(rawDisplayT: number, loopSpan?: number): number {
    if (this.prevDisplayT === null) {
      this.prevDisplayT = rawDisplayT
      return rawDisplayT
    }
    if (loopSpan && loopSpan > 0 && rawDisplayT < this.prevDisplayT - loopSpan * 0.5) {
      this.prevDisplayT = rawDisplayT
      return rawDisplayT
    }
    const displayT = rawDisplayT >= this.prevDisplayT ? rawDisplayT : this.prevDisplayT
    this.prevDisplayT = displayT
    return displayT
  }

  /**
   * Edge-sampled rate-limited PLL update driven by `HTMLAudioElement.currentTime`.
   *
   * - Ignores repeated identical `mediaT` values (staircase flat plateaus).
   * - Ignores samples inside the 180ms settle window after play/seek/loopWrap/rateChange.
   * - `|err| < 15ms`: deadband (returns trim to 0 cleanly).
   * - `15ms <= |err| < 350ms`: NEVER snaps position; gently trims rate within ±5%.
   * - `|err| >= 350ms`: one-shot resync (e.g. tab wake); monotonic guard still protects against backward jump.
   */
  sampleMediaEdge(
    mediaT: number,
    heardCtx: number,
    baseRate: number,
    duration: number,
  ): PllSampleAction {
    if (this.lastObservedMediaT === null) {
      this.lastObservedMediaT = mediaT
      return 'ignored-no-edge'
    }

    // Edge detection: only sample when HTMLAudioElement.currentTime actually stepped
    if (mediaT === this.lastObservedMediaT) {
      return 'ignored-no-edge'
    }
    this.lastObservedMediaT = mediaT

    // Settle window after play / seek / loopWrap / rate change
    if (heardCtx < this.settleUntilHeardCtx) {
      return 'ignored-settle'
    }

    const predictedT = this.evaluateRaw(heardCtx, baseRate)
    const err = mediaT - predictedT
    const absErr = Math.abs(err)

    if (absErr < PLL_DEADBAND_SEC) {
      if (this.rateTrim !== 0) {
        // Re-anchor continuously at predictedT with zero trim
        this.anchorSourceTime = Math.max(0, predictedT)
        this.anchorHeardCtx = heardCtx
        this.rateTrim = 0
      }
      return 'deadband'
    }

    if (absErr < PLL_RESYNC_THRESHOLD_SEC) {
      // Never snap position: re-anchor at current predictedT and apply rate-limited trim
      const newTrim = clamp(err * PLL_TRIM_GAIN, -PLL_MAX_RATE_TRIM, PLL_MAX_RATE_TRIM)
      this.anchorSourceTime = Math.max(0, predictedT)
      this.anchorHeardCtx = heardCtx
      this.rateTrim = newTrim
      return 'trimmed'
    }

    // Large desync (>= 350ms, e.g. tab wake): clean one-shot resync
    this.anchorSourceTime = clamp(mediaT, 0, Math.max(duration, mediaT))
    this.anchorHeardCtx = heardCtx
    this.rateTrim = 0
    this.settleUntilHeardCtx = heardCtx + PLL_SETTLE_WINDOW_SEC
    return 'resynced'
  }

  /**
   * Edge-sampled, 250ms-throttled, 350ms-settled lead-stem phase-lock evaluator.
   * Returns `null` when inside the startup settle window, when `leadT` has not stepped,
   * or when `< 250ms` has elapsed since the previous evaluation (never runs at 40Hz!).
   */
  evaluateLeadPhaseLockEdge(
    mediaT: number,
    leadT: number,
    baseRate: number,
    heardCtx: number,
  ): LeadPhaseLockDecision | null {
    if (heardCtx < this.leadSettleUntilHeardCtx) {
      this.lastObservedLeadT = leadT
      return null
    }
    if (this.lastObservedLeadT === null) {
      this.lastObservedLeadT = leadT
      return null
    }
    if (leadT === this.lastObservedLeadT) {
      return null
    }
    if (heardCtx - this.lastLeadEvalHeardCtx < LEAD_LOCK_EVAL_INTERVAL_SEC) {
      return null
    }
    this.lastObservedLeadT = leadT
    this.lastLeadEvalHeardCtx = heardCtx
    return this.computeLeadPhaseLock(mediaT, leadT, baseRate, heardCtx)
  }

  /**
   * Zero-pop dual-track (`backing + lead` or `midi_backing + lead`) phase-lock decision.
   * - `|diff| < 35ms`: deadband -> exact `baseRate` (e.g. 1.0, bypassing Chromium WSOLA stretcher!)
   * - `35ms <= |diff| < 220ms`: quantized `0.005` trim steps (`±0.5%`, `±1.0%`, `±1.5%`, `±2.0%`)
   * - `|diff| >= 220ms`: one-shot seek with 3.0s cooldown + 350ms post-seek settle window.
   */
  computeLeadPhaseLock(
    mediaT: number,
    leadT: number,
    baseRate: number,
    heardCtx: number,
  ): LeadPhaseLockDecision {
    const diff = mediaT - leadT
    const absDiff = Math.abs(diff)
    if (absDiff < LEAD_LOCK_DEADBAND_SEC) {
      return {
        action: 'trim',
        rate: baseRate,
      }
    }
    if (
      absDiff >= LEAD_LOCK_SEEK_THRESHOLD_SEC &&
      heardCtx - this.lastLeadSeekHeardCtx >= LEAD_LOCK_SEEK_COOLDOWN_SEC
    ) {
      this.lastLeadSeekHeardCtx = heardCtx
      this.leadSettleUntilHeardCtx = heardCtx + LEAD_LOCK_STARTUP_SETTLE_SEC
      return {
        action: 'seek',
        targetTime: mediaT,
        rate: baseRate,
      }
    }
    const rawTrim = clamp(diff * LEAD_LOCK_GAIN, -LEAD_LOCK_MAX_TRIM, LEAD_LOCK_MAX_TRIM)
    let quantizedTrim = Math.round(rawTrim / LEAD_LOCK_MIN_RATE_STEP) * LEAD_LOCK_MIN_RATE_STEP
    if (quantizedTrim === 0) {
      quantizedTrim = Math.sign(diff) * LEAD_LOCK_MIN_RATE_STEP
    }
    return {
      action: 'trim',
      rate: baseRate * (1 + quantizedTrim),
    }
  }
}
