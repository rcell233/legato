/** Local, monophonic pitch detection. All time stamps are AudioContext seconds. */
export type AnalyzerOptions = { referenceHz: number; gateDb: number }
export type Measurement = { hz: number | null; db: number; clarity: number; clipped: boolean }
export type MicEdge = { type: 'noteon' | 'noteoff'; pitch: number; time: number; level: number }
export type PitchFrame = Measurement & { pitch: number | null; cents: number | null; edges: MicEdge[]; time: number }

const silent = (db: number, clipped: boolean): Measurement => ({ hz: null, db, clarity: 0, clipped })

// A pair of low-pass biquads keeps upper partials from aliasing during decimation.
function lowPass(sampleRate: number, cutoff: number, q: number) {
  const w = 2 * Math.PI * cutoff / sampleRate
  const alpha = Math.sin(w) / (2 * q)
  const a0 = 1 + alpha
  const b = (1 - Math.cos(w)) / (2 * a0)
  const a1 = -2 * Math.cos(w) / a0
  const a2 = (1 - alpha) / a0
  let z1 = 0, z2 = 0
  return (x: number) => {
    const y = b * x + z1
    z1 = 2 * b * x - a1 * y + z2
    z2 = b * x - a2 * y
    return y
  }
}

/** Streaming YIN. The fixed comparison length avoids favoring long periods. */
export class PitchDetector {
  private readonly step: number
  private readonly rate: number
  private readonly width: number
  private readonly maxLag: number
  private readonly minLag: number
  private readonly data: Float32Array
  private readonly fine: Float32Array
  private readonly meanDiff: Float64Array
  private readonly normalized: Float64Array
  private readonly filter1: (x: number) => number
  private readonly filter2: (x: number) => number
  private phase = 0
  private fill = 0
  private mean = 0
  private readonly dc: number

  constructor(sampleRate: number) {
    this.step = Math.max(1, Math.floor(sampleRate / 12000))
    this.rate = sampleRate / this.step
    this.width = Math.ceil(this.rate * 0.021)
    this.minLag = Math.max(2, Math.floor(this.rate / 2200))
    this.maxLag = Math.ceil(this.rate / 55)
    this.meanDiff = new Float64Array(this.maxLag + 2)
    this.normalized = new Float64Array(this.maxLag + 2)
    this.data = new Float32Array(this.width + this.maxLag + 1)
    this.fine = new Float32Array((this.data.length + 2) * this.step)
    this.filter1 = lowPass(sampleRate, this.rate * 0.37, 0.5412)
    this.filter2 = lowPass(sampleRate, this.rate * 0.37, 1.3066)
    this.dc = 1 - Math.exp(-2 * Math.PI * 32 / sampleRate)
  }

  /** Refine only plausible periods against the full-rate filtered samples.
   * Decimation alone can make a fractional period look worse than a multiple
   * that happens to land on the integer sample grid, especially for bright reeds. */
  private refine(lag: number) {
    const step = this.step
    const x = this.fine
    const last = x.length - 1 - this.phase
    const stop = last - this.width * step
    const difference = (delay: number) => {
      let err = 0
      for (let i = last; i > stop; i -= step) {
        const delta = x[i] - x[i - delay]
        err += delta * delta
      }
      return err
    }
    const center = Math.round(lag * step)
    const span = Math.ceil(step / 2)
    let best = center
    let mid = Infinity
    for (let i = center - span; i <= center + span; i++) {
      const d = difference(i)
      if (d < mid) { mid = d; best = i }
    }
    const left = difference(best - 1), right = difference(best + 1)
    const curve = left + right - 2 * mid
    const shift = curve > 1e-12 ? Math.max(-0.5, Math.min(0.5, (left - right) / (2 * curve))) : 0
    const mean = this.meanDiff[Math.round(lag)]
    const error = Math.max(0, mid - 0.5 * curve * shift * shift)
    return { period: (best + shift) / step, error: mean > 1e-12 ? error / mean : 1 }
  }
  /** Called every ~10 ms. Uses a recent RMS gate and a ~40 ms analysis window. */
  measure(samples: Float32Array, gateDb: number): Measurement {
    const data = this.data
    const n = Math.floor((this.phase + samples.length) / this.step)
    if (n < data.length) data.copyWithin(0, n)
    const fine = this.fine
    if (samples.length < fine.length) fine.copyWithin(0, samples.length)
    let index = fine.length - samples.length
    let dst = data.length - n
    let square = 0, peak = 0
    for (const raw of samples) {
      this.mean += this.dc * (raw - this.mean)
      const x = this.filter2(this.filter1(raw - this.mean))
      if (index >= 0) fine[index] = x
      index++
      square += x * x
      peak = Math.max(peak, Math.abs(raw))
      if (++this.phase === this.step) {
        this.phase = 0
        if (dst >= 0) data[dst] = x
        dst++
      }
    }
    this.fill = Math.min(data.length, this.fill + n)
    const db = Math.max(-100, 10 * Math.log10(square / Math.max(1, samples.length)))
    const clipped = peak >= 0.985
    if (db < gateDb || this.fill < data.length) return silent(db, clipped)

    const norm = this.normalized
    let sum = 0
    norm[0] = 1
    for (let lag = 1; lag <= this.maxLag + 1; lag++) {
      let err = 0
      for (let i = data.length - this.width; i < data.length; i++) {
        const delta = data[i] - data[i - lag]
        err += delta * delta
      }
      sum += err
      this.meanDiff[lag] = sum / lag
      norm[lag] = sum > 1e-12 ? err * lag / sum : 1
    }

    let best: { period: number; error: number } | null = null
    for (let lag = this.minLag; lag <= this.maxLag; lag++) {
      if (norm[lag] >= norm[lag - 1] || norm[lag] > norm[lag + 1] || norm[lag] > 0.65) continue
      const candidate = this.refine(lag)
      if (candidate.period < this.rate / 2250 || candidate.period > this.rate / 54) continue
      if (!best || candidate.error < best.error) best = candidate
      if (best.error < 0.14) break
    }
    if (!best || best.error > 0.22) return silent(db, clipped)

    // Require a substantial improvement to prefer a weak fundamental over
    // a dominant second or third harmonic. Leave clean single tones alone.
    if (best.error > 0.02) {
      for (let k = 2; k <= 3; k++) {
        const center = Math.round(best.period * k)
        const radius = Math.max(1, Math.ceil(center * 0.025))
        if (center - radius > this.maxLag) break
        let lag = Math.min(center, this.maxLag)
        for (let i = center - radius; i <= Math.min(center + radius, this.maxLag); i++) {
          if (norm[i] < norm[lag]) lag = i
        }
        const longer = this.refine(lag)
        if (longer.error < best.error * 0.18) { best = longer; break }
      }
    }
    return { hz: this.rate / best.period, db, clarity: 1 - best.error, clipped }
  }
}

export function continuousMidi(hz: number, referenceHz: number) {
  return 69 + 12 * Math.log2(hz / referenceHz)
}

/** Turns periodic frames into stable attacks, changes and releases, never a note per frame. */
export class NoteTracker {
  private active: number | null = null
  private pending: number | null = null
  private pendingAt = 0
  private quietAt: number | null = null
  private valleyAt: number | null = null
  private valleyDb = 0
  private peakDb = -100
  private startedAt = 0

  update(m: Measurement, time: number, opts: AnalyzerOptions): PitchFrame {
    const edges: MicEdge[] = []
    const level = Math.max(0, Math.min(1, (m.db - opts.gateDb) / 36))
    const end = (t: number) => {
      if (this.active != null) edges.push({ type: 'noteoff', pitch: this.active, time: Math.max(t, this.startedAt), level: 0 })
      this.active = null
      this.valleyAt = null
      this.peakDb = -100
    }
    const start = (pitch: number, t: number) => {
      this.active = pitch
      this.startedAt = t
      this.pending = null
      this.peakDb = m.db
      edges.push({ type: 'noteon', pitch, time: t, level })
    }
    const mark = Math.max(0, time - 0.017)
    const voiced = m.hz != null && m.clarity >= (this.active == null ? 0.84 : 0.78) && m.db >= opts.gateDb
    const value = voiced ? continuousMidi(m.hz!, opts.referenceHz) : null

    if (this.active != null) {
      // Track a distinct energy valley for short repeated tonguing on the same pitch.
      this.peakDb = Math.max(m.db, this.peakDb - 1.2)
      if (this.peakDb - m.db > 14 && this.valleyAt == null) {
        this.valleyAt = time
        this.valleyDb = m.db
      }
      if (this.valleyAt != null) this.valleyDb = Math.min(this.valleyDb, m.db)
    }
    if (value == null) {
      this.pending = null
      this.quietAt ??= time
      if (this.active != null && time - this.quietAt >= 0.045) end(this.quietAt - 0.005)
    } else {
      this.quietAt = null
      const candidate = this.active != null && Math.abs(value - this.active) < 0.65 ? this.active : Math.round(value)
      if (candidate === this.active) {
        this.pending = null
        if (this.valleyAt != null && m.db > this.valleyDb + 11 && time - this.startedAt > 0.09) {
          end(this.valleyAt)
          start(candidate, Math.max(mark, edges[0].time))
        }
      } else if (this.pending !== candidate) {
        this.pending = candidate
        this.pendingAt = mark
      } else if (mark - this.pendingAt >= 0.018) {
        end(this.pendingAt)
        start(candidate, this.pendingAt)
      }
    }
    if (this.valleyAt != null && time - this.valleyAt > 0.09) this.valleyAt = null
    const cents = value != null && this.active != null && Math.abs(value - this.active) <= 0.7
      ? Math.round((value - this.active) * 100) : null
    return { ...m, time, pitch: this.active, cents, edges }
  }
}
