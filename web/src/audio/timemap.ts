import type { TimeMapBar, TimeMapData } from './types'

export interface BeatEvent {
  index: number
  time: number
  isDownbeat: boolean
  beatInBar: number // 0-based within bar
  barNumber: number
}

function bisectLeft(arr: number[], x: number): number {
  let lo = 0
  let hi = arr.length - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (arr[mid] <= x) lo = mid
    else hi = mid
  }
  return lo
}

/**
 * Bidirectional piecewise-linear mapping between audio source time (seconds)
 * and musical score coordinates (quarter notes `q`, 16th-note ticks `s`, or PPQ ticks).
 * Supports both canonical `timemap.json` (docs/03) and simple `beats[]` arrays.
 */
export class TimeMapHelper {
  readonly ppq: number
  readonly meter: [number, number]
  /** Quarter notes per bar: num * (4 / den) */
  readonly barQuarters: number
  /** 16th-note grid ticks per bar: num * (16 / den) */
  readonly ticksPerBar: number
  readonly times: number[]
  readonly ticks: number[] // in PPQ units, where bar 1 beat 1 = 0
  readonly beats: number[]
  readonly bars: TimeMapBar[]
  readonly firstDownbeatIndex: number
  readonly medianBpm: number

  private readonly downbeatSet: Set<number>
  private readonly firstSlope: number // ticks per second before first anchor
  private readonly lastSlope: number  // ticks per second after last anchor

  constructor(params: {
    ppq: number
    times: number[]
    ticks: number[]
    beats: number[]
    bars: TimeMapBar[]
    firstDownbeatIndex: number
    meter: [number, number]
  }) {
    this.ppq = params.ppq > 0 ? params.ppq : 480
    const safeNum = params.meter[0] > 0 ? params.meter[0] : 4
    const safeDen = params.meter[1] > 0 ? params.meter[1] : 4
    this.meter = [safeNum, safeDen]
    this.barQuarters = safeNum * (4 / safeDen)
    this.ticksPerBar = safeNum * (16 / safeDen)
    this.bars = params.bars
    this.firstDownbeatIndex = params.firstDownbeatIndex

    // Ensure at least 2 valid strictly-increasing anchor points
    if (params.times.length >= 2 && params.times.length === params.ticks.length) {
      const cleanT: number[] = [params.times[0]]
      const cleanQ: number[] = [params.ticks[0]]
      for (let i = 1; i < params.times.length; i++) {
        if (params.times[i] > cleanT[cleanT.length - 1] + 1e-6 && params.ticks[i] > cleanQ[cleanQ.length - 1]) {
          cleanT.push(params.times[i])
          cleanQ.push(params.ticks[i])
        }
      }
      if (cleanT.length >= 2) {
        this.times = cleanT
        this.ticks = cleanQ
      } else {
        this.times = [0, 0.5]
        this.ticks = [0, this.ppq]
      }
    } else {
      this.times = [0, 0.5]
      this.ticks = [0, this.ppq]
    }

    this.beats = params.beats.length >= 2 ? params.beats.slice() : this.times.slice()

    const n = this.times.length
    this.firstSlope = (this.ticks[1] - this.ticks[0]) / Math.max(1e-4, this.times[1] - this.times[0])
    this.lastSlope = (this.ticks[n - 1] - this.ticks[n - 2]) / Math.max(1e-4, this.times[n - 1] - this.times[n - 2])

    // Compute median quarter-note BPM from anchor intervals (exact for all meters & anchor densities)
    const bpms: number[] = []
    for (let i = 1; i < this.times.length; i++) {
      const dt = this.times[i] - this.times[i - 1]
      const dq = (this.ticks[i] - this.ticks[i - 1]) / this.ppq
      if (dt > 0.04 && dt < 12 && dq > 0) {
        const bpm = (60 * dq) / dt
        if (bpm >= 20 && bpm <= 300) bpms.push(bpm)
      }
    }
    bpms.sort((a, b) => a - b)
    this.medianBpm = bpms.length
      ? Math.max(20, Math.min(300, Math.round(bpms[Math.floor(bpms.length / 2)])))
      : 120

    // Mark downbeats
    this.downbeatSet = new Set<number>()
    if (this.bars.length > 0) {
      // Match each bar.t to nearest beat index
      for (const bar of this.bars) {
        const idx = this.nearestBeatIndex(bar.t)
        if (idx >= 0) this.downbeatSet.add(idx)
      }
    } else {
      const bpb = Math.max(1, this.meter[0] || 4)
      for (let i = 0; i < this.beats.length; i++) {
        if (((i - this.firstDownbeatIndex) % bpb + bpb) % bpb === 0) {
          this.downbeatSet.add(i)
        }
      }
    }
  }

  static fromBeats(beats: number[], firstDownbeatIndex = 0, meter: [number, number] = [4, 4]): TimeMapHelper {
    const ppq = 480
    const beatQuarters = 4 / (meter[1] || 4)
    const beatTicks = Math.round(ppq * beatQuarters)
    const bpb = Math.max(1, meter[0] || 4)

    const safeBeats = beats.length >= 2 ? beats : [0, 0.5, 1.0, 1.5]
    const db = Math.max(0, Math.min(safeBeats.length - 1, firstDownbeatIndex))
    const times = safeBeats.slice()
    const ticks = safeBeats.map((_, i) => (i - db) * beatTicks)

    const bars: TimeMapBar[] = []
    for (let i = db; i < safeBeats.length; i += bpb) {
      bars.push({
        index: Math.floor((i - db) / bpb) + 1,
        tick: (i - db) * beatTicks,
        t: safeBeats[i],
        meter,
      })
    }

    return new TimeMapHelper({
      ppq,
      times,
      ticks,
      beats: safeBeats,
      bars,
      firstDownbeatIndex: db,
      meter,
    })
  }

  static fromTimeMapJson(data: TimeMapData): TimeMapHelper {
    const ppq = data.ppq || 480
    const anchors = (data.anchors || []).slice().sort((a, b) => a[0] - b[0])
    const times = anchors.map((a) => a[0])
    const ticks = anchors.map((a) => a[1])
    const bars = data.bars ?? []
    const meter: [number, number] = bars[0]?.meter ?? [4, 4]

    let firstDownbeatIndex = 0
    if (bars.length > 0 && times.length > 0) {
      const bar0t = bars[0].t
      let bestDist = Infinity
      for (let i = 0; i < times.length; i++) {
        const d = Math.abs(times[i] - bar0t)
        if (d < bestDist) {
          bestDist = d
          firstDownbeatIndex = i
        }
      }
    } else if (ticks.length > 0) {
      const idx0 = ticks.findIndex((tk) => tk >= 0)
      firstDownbeatIndex = idx0 >= 0 ? idx0 : 0
    }

    return new TimeMapHelper({
      ppq,
      times,
      ticks,
      beats: times,
      bars,
      firstDownbeatIndex,
      meter,
    })
  }

  private nearestBeatIndex(t: number): number {
    if (this.beats.length === 0) return -1
    if (t <= this.beats[0]) return 0
    if (t >= this.beats[this.beats.length - 1]) return this.beats.length - 1
    const i = bisectLeft(this.beats, t)
    return Math.abs(this.beats[i + 1] - t) < Math.abs(t - this.beats[i]) ? i + 1 : i
  }

  /** Source seconds -> PPQ ticks (bar 1 beat 1 = 0) */
  t2ppq(t: number): number {
    const n = this.times.length
    if (t <= this.times[0]) {
      return this.ticks[0] + (t - this.times[0]) * this.firstSlope
    }
    if (t >= this.times[n - 1]) {
      return this.ticks[n - 1] + (t - this.times[n - 1]) * this.lastSlope
    }
    const i = bisectLeft(this.times, t)
    const dt = this.times[i + 1] - this.times[i]
    if (dt <= 0) return this.ticks[i]
    const frac = (t - this.times[i]) / dt
    return this.ticks[i] + frac * (this.ticks[i + 1] - this.ticks[i])
  }

  /** PPQ ticks -> source seconds */
  ppq2t(tick: number): number {
    const n = this.ticks.length
    if (tick <= this.ticks[0]) {
      return this.times[0] + (tick - this.ticks[0]) / this.firstSlope
    }
    if (tick >= this.ticks[n - 1]) {
      return this.times[n - 1] + (tick - this.ticks[n - 1]) / this.lastSlope
    }
    const i = bisectLeft(this.ticks, tick)
    const dq = this.ticks[i + 1] - this.ticks[i]
    if (dq <= 0) return this.times[i]
    const frac = (tick - this.ticks[i]) / dq
    return this.times[i] + frac * (this.times[i + 1] - this.times[i])
  }

  /** Source seconds -> quarter notes (q) */
  t2q(t: number): number {
    return this.t2ppq(t) / this.ppq
  }

  /** Quarter notes (q) -> source seconds */
  q2t(q: number): number {
    return this.ppq2t(q * this.ppq)
  }

  /** Source seconds -> 16th-note grid tick `s` (matching demo.ts / ScoreView) */
  t2sixteenth(t: number): number {
    return this.t2q(t) * 4
  }

  /** 16th-note grid tick `s` -> source seconds */
  sixteenth2t(s: number): number {
    return this.q2t(s / 4)
  }

  /** 0-based bar index (bar 0 = first downbeat bar, negative = pickup) -> source seconds */
  barToTime(bar: number): number {
    return this.q2t(bar * this.barQuarters)
  }

  /** Source seconds -> 0-based bar number (floating) */
  timeToBar(t: number): number {
    return this.t2q(t) / this.barQuarters
  }

  /** 0-based bar index -> 16th-note grid tick `s` */
  barToSixteenth(bar: number): number {
    return bar * this.ticksPerBar
  }

  /** 16th-note grid tick `s` -> 0-based bar number (floating) */
  sixteenthToBar(s: number): number {
    return s / this.ticksPerBar
  }

  /** Local BPM at source time `t` */
  bpmAt(t: number): number {
    const n = this.times.length
    if (n < 2) return this.medianBpm
    let i: number
    if (t <= this.times[0]) i = 0
    else if (t >= this.times[n - 1]) i = n - 2
    else i = bisectLeft(this.times, t)
    const dt = this.times[i + 1] - this.times[i]
    const dq = (this.ticks[i + 1] - this.ticks[i]) / this.ppq
    if (dt <= 1e-4 || dq <= 0) return this.medianBpm
    return Math.max(20, Math.min(300, (60 * dq) / dt))
  }

  /** Local beat duration in source seconds at `t` */
  beatDurationAt(t: number): number {
    const beatQuarters = 4 / (this.meter[1] || 4)
    return (60 / this.bpmAt(t)) * beatQuarters
  }

  /** All beats inside [tStart, tEnd) for metronome lookahead scheduling */
  getBeatsInRange(tStart: number, tEnd: number): BeatEvent[] {
    if (tEnd <= tStart || this.beats.length === 0) return []
    const out: BeatEvent[] = []
    const bpb = Math.max(1, this.meter[0] || 4)

    // Find starting index via binary search
    let i = 0
    if (tStart > this.beats[0]) {
      i = bisectLeft(this.beats, tStart)
      if (this.beats[i] < tStart) i++
    }
    for (; i < this.beats.length; i++) {
      const bt = this.beats[i]
      if (bt >= tEnd) break
      if (bt < tStart) continue
      const rel = i - this.firstDownbeatIndex
      const beatInBar = ((rel % bpb) + bpb) % bpb
      const isDownbeat = this.downbeatSet.has(i) || beatInBar === 0
      const barNumber = Math.floor(rel / bpb) + 1
      out.push({ index: i, time: bt, isDownbeat, beatInBar, barNumber })
    }
    return out
  }
}
