import type {
  ExpectedNote,
  JudgeAdvanceResult,
  JudgeConfig,
  JudgeNoteResult,
  JudgeSessionPayload,
  JudgeStats,
  JudgeStrictness,
  JudgeUserNote,
  MidiNoteOffEvent,
  MidiNoteOnEvent,
} from './types'

interface StrictnessWindows {
  /** |deltaMs| <= hitMs -> 'hit' */
  hitMs: number
  /** |deltaMs| <= windowMs -> 'early' / 'late'; outside window -> unmatched */
  windowMs: number
}

const STRICTNESS_WINDOWS: Record<JudgeStrictness, StrictnessWindows> = {
  relaxed: { hitMs: 85, windowMs: 150 },
  standard: { hitMs: 55, windowMs: 100 },
  strict: { hitMs: 28, windowMs: 50 },
}

const DEFAULT_CONFIG: JudgeConfig = {
  enabled: false,
  strictness: 'standard',
  mode: 'follow',
  songTranspose: 0,
  rate: 1.0,
  allowOctaveError: false,
  octaveTolerantInstrumental: true,
  ticksPerBar: 16,
  loopRange: null,
}

/**
 * Compare two takes to select the Best Take across loop passes.
 * Returns > 0 if `a` is better than `b`, < 0 if `b` is better, 0 if tied.
 */
export function compareTakes(a: JudgeSessionPayload, b: JudgeSessionPayload): number {
  if (a.stats.isViableTake !== b.stats.isViableTake) {
    return a.stats.isViableTake ? 1 : -1
  }
  const accDiff = a.stats.accuracy - b.stats.accuracy
  if (Math.abs(accDiff) > 1e-6) return accDiff > 0 ? 1 : -1

  const covDiff = a.stats.coverageRatio - b.stats.coverageRatio
  if (Math.abs(covDiff) > 1e-6) return covDiff > 0 ? 1 : -1

  const notesDiff = a.stats.userPlayedNotes - b.stats.userPlayedNotes
  if (notesDiff !== 0) return notesDiff > 0 ? 1 : -1

  const devDiff = Math.abs(b.stats.meanDeviationMs) - Math.abs(a.stats.meanDeviationMs)
  if (Math.abs(devDiff) > 1e-6) return devDiff > 0 ? 1 : -1

  return 0
}

function cloneTakePayload(payload: JudgeSessionPayload): JudgeSessionPayload {
  return {
    ...payload,
    stats: {
      ...payload.stats,
      recentDevsMs: payload.stats.recentDevsMs.slice(),
    },
    notes: payload.notes.map((n) => ({ ...n })),
    extras: payload.extras.map((e) => ({ ...e })),
  }
}

/**
 * Real-Time Monophonic Note Judge (`docs/04 §6`).
 *
 * Implements greedy-window matching for monophonic melody practice:
 * - Strictness tolerances (`relaxed` ±150ms, `standard` ±100ms, `strict` ±50ms) scaled by tempo
 * - Verdicts: `hit`, `early`, `late`, `wrong` (records played pitch), `miss`, `extra`
 * - Sustain ratio calculation on `noteoff`
 * - Practice modes: `follow`, `wait` (pauses at unplayed onset until right pitch played), `rhythm`
 * - Grace notes never incur `miss`
 */
export class NoteJudge {
  private notes: ExpectedNote[] = []
  private readonly noteById = new Map<string, ExpectedNote>()
  private config: JudgeConfig = { ...DEFAULT_CONFIG }

  private readonly judgedMap = new Map<string, JudgeNoteResult>()
  private readonly resultsList: JudgeNoteResult[] = []
  private readonly userNotes: JudgeUserNote[] = []
  private readonly extras: Array<{ pitch: number; time: number; durationSec: number }> = []

  private activeUserNote: JudgeUserNote | null = null
  private activeMatchedNote: ExpectedNote | null = null
  private activeExtraIdx: number | null = null
  private waitingNote: ExpectedNote | null = null
  private nextExpireIndex = 0
  private userNoteSeq = 0

  // Fair Scoring Start & active play time tracking
  private hasFirstUserNote = false
  private userPlayedNotes = 0
  private activePlaySec = 0
  private lastAdvanceTimeSec: number | null = null
  private octaveTolerantHits = 0
  private bestTake: JudgeSessionPayload | null = null

  // Running stats
  private hit = 0
  private early = 0
  private late = 0
  private wrong = 0
  private miss = 0
  private extra = 0
  private combo = 0
  private bestCombo = 0
  private readonly allDevsMs: number[] = []
  private readonly recentDevsMs: number[] = []
  private readonly sustainRatios: number[] = []

  private readonly judgedListeners = new Set<(res: JudgeNoteResult) => void>()
  private readonly waitResolvedListeners = new Set<(note: ExpectedNote) => void>()

  constructor(notes: ExpectedNote[] = [], config?: Partial<JudgeConfig>) {
    if (config) this.config = { ...this.config, ...config }
    this.setNotes(notes)
  }

  setNotes(notes: ExpectedNote[]): void {
    this.notes = notes.slice().sort((a, b) => a.t - b.t)
    this.noteById.clear()
    for (const n of this.notes) this.noteById.set(n.id, n)
    this.reset(true, true)
  }

  setConfig(partial: Partial<JudgeConfig>): void {
    const modeChanged = partial.mode !== undefined && partial.mode !== this.config.mode
    const disabledNow = partial.enabled === false && this.config.enabled !== false
    this.config = { ...this.config, ...partial }
    if (modeChanged && this.config.mode !== 'wait') {
      this.waitingNote = null
    }
    if (disabledNow) {
      this.waitingNote = null
      this.lastAdvanceTimeSec = null
    }
  }

  setEnabled(enabled: boolean): void {
    this.setConfig({ enabled })
  }

  isEnabled(): boolean {
    return Boolean(this.config.enabled)
  }

  isStandby(): boolean {
    return !this.config.enabled
  }

  /** Notify judge that playback paused so pause gaps never accumulate into activePlaySec. */
  notifyPaused(): void {
    this.lastAdvanceTimeSec = null
  }

  getConfig(): JudgeConfig {
    return { ...this.config }
  }

  /**
   * Reset judgement state (e.g. on loop restart or user reset).
   * Pass `clearBestTake = false` to preserve bestTake across A-B loop passes.
   */
  reset(clearUserNotes = true, clearBestTake = true): void {
    this.judgedMap.clear()
    this.resultsList.length = 0
    this.extras.length = 0
    if (clearUserNotes) this.userNotes.length = 0
    this.activeUserNote = null
    this.activeMatchedNote = null
    this.activeExtraIdx = null
    this.waitingNote = null
    this.nextExpireIndex = 0
    this.hasFirstUserNote = false
    this.userPlayedNotes = 0
    this.activePlaySec = 0
    this.lastAdvanceTimeSec = null
    this.octaveTolerantHits = 0
    if (clearBestTake) this.bestTake = null
    this.hit = 0
    this.early = 0
    this.late = 0
    this.wrong = 0
    this.miss = 0
    this.extra = 0
    this.combo = 0
    this.bestCombo = 0
    this.allDevsMs.length = 0
    this.recentDevsMs.length = 0
    this.sustainRatios.length = 0
  }

  /**
   * Prepare judge for the next iteration of an A-B loop.
   * Automatically snapshots the outgoing pass into `bestTake` before resetting per-pass marks.
   */
  resetLoopMarks(preserveStats = false): void {
    if (!preserveStats) {
      this.snapshotBestTake()
      this.reset(true, false)
      return
    }
    this.judgedMap.clear()
    this.activeUserNote = null
    this.activeMatchedNote = null
    this.activeExtraIdx = null
    this.waitingNote = null
    this.nextExpireIndex = 0
    this.lastAdvanceTimeSec = null
  }

  /**
   * Evaluate the current take against the stored Best Take, updating it if the current
   * take is viable and strictly better. Returns the best viable take so far (or null).
   */
  snapshotBestTake(): JudgeSessionPayload | null {
    const current = this.getSessionPayload()
    if (current.stats.isViableTake) {
      if (!this.bestTake || compareTakes(current, this.bestTake) > 0) {
        this.bestTake = cloneTakePayload(current)
      }
    }
    return this.bestTake ? cloneTakePayload(this.bestTake) : null
  }

  getBestTake(): JudgeSessionPayload | null {
    return this.bestTake ? cloneTakePayload(this.bestTake) : null
  }

  clearBestTake(): void {
    this.bestTake = null
  }

  /**
   * Reposition the judge cursor when the user seeks or rewinds:
   * - Clears any previous judgements / userNotes / extras at or after `sourceTimeSec`
   *   so rewinding and re-playing a passage cleanly re-judges and overwrites old marks!
   * - Snapshots Best Take before clearing so a good prior pass is preserved.
   * - Returns the list of cleared `noteId`s so the score view can immediately remove their marks.
   */
  seekTo(sourceTimeSec: number): string[] {
    if (this.activeUserNote && this.activeUserNote.active) {
      this.activeUserNote.active = false
    }
    this.activeUserNote = null
    this.activeMatchedNote = null
    this.activeExtraIdx = null
    this.waitingNote = null
    this.lastAdvanceTimeSec = null

    const { windowMs } = this.getWindows()
    const rate = Math.max(0.25, this.config.rate)
    const windowSourceSec = (windowMs / 1000) * rate
    const cutoff = sourceTimeSec - windowSourceSec
    const clearFromT = sourceTimeSec - 0.03

    // Snapshot best take before clearing rewound judgements so prior good takes aren't lost
    const clearedIds: string[] = []
    let hasToClear = false
    for (const res of this.judgedMap.values()) {
      if (res.expectedTime >= clearFromT) {
        hasToClear = true
        break
      }
    }
    if (hasToClear) {
      this.snapshotBestTake()
      for (const [id, res] of this.judgedMap.entries()) {
        if (res.expectedTime >= clearFromT) {
          this.judgedMap.delete(id)
          clearedIds.push(id)
        }
      }
      // Keep only earlier results before the rewind point and recompute running stats cleanly
      const keptResults = this.resultsList.filter((r) => r.expectedTime < clearFromT)
      this.resultsList.length = 0
      this.hit = 0
      this.early = 0
      this.late = 0
      this.wrong = 0
      this.miss = 0
      this.combo = 0
      this.octaveTolerantHits = 0
      this.allDevsMs.length = 0
      this.recentDevsMs.length = 0
      this.sustainRatios.length = 0
      for (const r of keptResults) {
        this.resultsList.push(r)
        if (r.octaveShifted) this.octaveTolerantHits++
        switch (r.verdict) {
          case 'hit':
            this.hit++
            this.combo++
            this.bestCombo = Math.max(this.bestCombo, this.combo)
            break
          case 'early':
            this.early++
            this.combo++
            this.bestCombo = Math.max(this.bestCombo, this.combo)
            break
          case 'late':
            this.late++
            this.combo++
            this.bestCombo = Math.max(this.bestCombo, this.combo)
            break
          case 'wrong':
            this.wrong++
            this.combo = 0
            break
          case 'miss':
            this.miss++
            this.combo = 0
            break
        }
        if (r.deltaMs !== null && r.verdict !== 'wrong') {
          this.allDevsMs.push(r.deltaMs)
          this.recentDevsMs.push(r.deltaMs)
          if (this.recentDevsMs.length > 24) this.recentDevsMs.shift()
        }
        if (r.sustainRatio !== null) {
          this.sustainRatios.push(Math.min(1, r.sustainRatio))
        }
      }
    }

    // Clear rewound user notes & extras from RollStrip so old bars don't linger
    let writeIdx = 0
    for (let i = 0; i < this.userNotes.length; i++) {
      if (this.userNotes[i].t < clearFromT) {
        this.userNotes[writeIdx++] = this.userNotes[i]
      }
    }
    this.userNotes.length = writeIdx

    let extraWrite = 0
    for (let i = 0; i < this.extras.length; i++) {
      if (this.extras[i].time < clearFromT) {
        this.extras[extraWrite++] = this.extras[i]
      }
    }
    this.extras.length = extraWrite
    this.extra = this.extras.length

    // If rewound before any prior played notes, re-arm Fair Scoring Start so listening won't spam misses
    if (this.resultsList.length === 0 && this.userNotes.length === 0) {
      this.hasFirstUserNote = false
    }

    // Binary search for first note with n.t >= cutoff
    let lo = 0
    let hi = this.notes.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (this.notes[mid].t < cutoff) lo = mid + 1
      else hi = mid
    }
    this.nextExpireIndex = lo
    return clearedIds
  }

  private getWindows(): StrictnessWindows {
    return STRICTNESS_WINDOWS[this.config.strictness] ?? STRICTNESS_WINDOWS.standard
  }

  private isInActiveLoop(note: ExpectedNote): boolean {
    const lr = this.config.loopRange
    if (!lr) return true
    return note.t >= lr.startTime - 0.04 && note.t < lr.endTime - 0.01
  }

  private matchPitch(playedPitch: number, expectedNote: ExpectedNote): { matched: boolean; octaveShifted: boolean } {
    if (this.config.mode === 'rhythm') return { matched: true, octaveShifted: false }
    const targetPitch = expectedNote.pitch + this.config.songTranspose
    if (playedPitch === targetPitch) return { matched: true, octaveShifted: false }
    const samePitchClass = ((playedPitch - targetPitch) % 12 + 12) % 12 === 0
    if (!samePitchClass) return { matched: false, octaveShifted: false }

    const diff = Math.abs(playedPitch - targetPitch)
    if (this.config.allowOctaveError && diff > 0) {
      return { matched: true, octaveShifted: true }
    }
    if (this.config.octaveTolerantInstrumental !== false && expectedNote.tr === 1 && diff === 12) {
      return { matched: true, octaveShifted: true }
    }
    return { matched: false, octaveShifted: false }
  }

  /**
   * Advance the clock (called every animation frame with current source time).
   * - In Standby (`!enabled`): does NOTHING (zero `miss` graying, zero waiting).
   * - Before first real user Note-On in `follow`/`rhythm`: does NOT expire intro notes as `miss` (Fair Scoring Start).
   * - Updates live held user note duration for RollStrip & accumulates activePlaySec.
   * - In `wait` mode: detects unplayed note onset and returns `waitingNote`.
   * - In `follow`/`rhythm` mode: expires overdue notes as `miss`.
   */
  advance(currentSourceTimeSec: number): JudgeAdvanceResult {
    // Standby mode: completely silent & non-intrusive (zero miss graying!)
    if (!this.config.enabled) {
      this.lastAdvanceTimeSec = null
      return { newlyJudged: [], waitingNote: null }
    }

    // Stretch currently held note live on RollStrip
    if (this.activeUserNote && this.activeUserNote.active) {
      this.activeUserNote.te = Math.max(this.activeUserNote.t + 0.02, currentSourceTimeSec)
    }

    const newlyJudged: JudgeNoteResult[] = []

    // Accumulate active non-paused play time once the user has started playing
    if (this.hasFirstUserNote && !this.waitingNote) {
      // A timestamped input may lead the delayed expiry clock. Never count that
      // interval twice. Pauses, loops and explicit seeks reset the baseline.
      if (this.lastAdvanceTimeSec === null || currentSourceTimeSec > this.lastAdvanceTimeSec) {
        if (this.lastAdvanceTimeSec !== null) {
          const dtWall = (currentSourceTimeSec - this.lastAdvanceTimeSec) / Math.max(0.25, this.config.rate)
          if (dtWall <= 2) this.activePlaySec += dtWall
        }
        this.lastAdvanceTimeSec = currentSourceTimeSec
      }
    }

    // Wait mode: stop at the first unjudged non-grace note whose onset has arrived
    if (this.config.mode === 'wait') {
      if (this.waitingNote && !this.judgedMap.has(this.waitingNote.id)) {
        return { newlyJudged, waitingNote: this.waitingNote }
      }
      this.waitingNote = null

      for (let i = this.nextExpireIndex; i < this.notes.length; i++) {
        const n = this.notes[i]
        if (n.t > currentSourceTimeSec + 0.015) break
        if (!this.isInActiveLoop(n)) continue
        if (this.judgedMap.has(n.id)) continue
        if (n.grace) continue
        this.waitingNote = n
        return { newlyJudged, waitingNote: n }
      }
      return { newlyJudged, waitingNote: null }
    }

    // Fair Scoring Start: never expire listened intro bars as `miss` before the first real Note-On
    if (!this.hasFirstUserNote) {
      return { newlyJudged, waitingNote: null }
    }

    // Follow / Rhythm mode: expire notes whose late window has passed
    const { windowMs } = this.getWindows()
    const rate = Math.max(0.25, this.config.rate)
    const lateTolSourceSec = (windowMs / 1000) * rate

    while (this.nextExpireIndex < this.notes.length) {
      const n = this.notes[this.nextExpireIndex]
      if (n.t + lateTolSourceSec >= currentSourceTimeSec) break
      this.nextExpireIndex++

      if (!this.isInActiveLoop(n)) continue
      if (this.judgedMap.has(n.id)) continue
      if (n.grace) continue // Grace notes never count as MISS

      const res: JudgeNoteResult = {
        noteId: n.id,
        expectedPitch: n.pitch + this.config.songTranspose,
        playedPitch: null,
        verdict: 'miss',
        deltaMs: null,
        sustainRatio: null,
        expectedTime: n.t,
        playedTime: null,
      }
      this.recordResult(res)
      newlyJudged.push(res)
    }

    return { newlyJudged, waitingNote: null }
  }

  /**
   * Process an incoming MIDI (or keyboard) note-on event.
   * Automatically activates Standby mode and applies Fair Scoring Start on the first note.
   */
  onNoteOn(ev: MidiNoteOnEvent): JudgeNoteResult | null {
    const rate = Math.max(0.25, this.config.rate)
    const { hitMs, windowMs } = this.getWindows()
    const windowSourceSec = (windowMs / 1000) * rate

    // Seamless activation from Standby on real user input
    if (!this.config.enabled) {
      this.config.enabled = true
    }

    // Fair Scoring Start: on the very first real user Note-On, fast-forward nextExpireIndex
    // past notes that ended before this note's phrase/match window so listened intros are never missed
    if (!this.hasFirstUserNote) {
      this.hasFirstUserNote = true
      const cutoff = ev.sourceTime - windowSourceSec
      while (this.nextExpireIndex < this.notes.length && this.notes[this.nextExpireIndex].t < cutoff) {
        this.nextExpireIndex++
      }
      this.lastAdvanceTimeSec = ev.sourceTime
    } else if (this.lastAdvanceTimeSec !== null && ev.sourceTime > this.lastAdvanceTimeSec) {
      const dtWall = (ev.sourceTime - this.lastAdvanceTimeSec) / rate
      if (dtWall > 0 && dtWall <= 2.0) {
        this.activePlaySec += dtWall
      }
      this.lastAdvanceTimeSec = ev.sourceTime
    } else if (this.lastAdvanceTimeSec === null) {
      this.lastAdvanceTimeSec = ev.sourceTime
    }

    this.userPlayedNotes++

    // Close any prior still-active user note cleanly (monophonic safeguard)
    if (this.activeUserNote && this.activeUserNote.active) {
      this.activeUserNote.active = false
      this.activeUserNote.te = Math.max(this.activeUserNote.t + 0.02, ev.sourceTime)
      this.activeUserNote = null
      this.activeMatchedNote = null
      this.activeExtraIdx = null
    }

    // 1. Wait mode resolution
    if (this.config.mode === 'wait' && this.waitingNote) {
      const target = this.waitingNote
      const pitchCheck = this.matchPitch(ev.pitch, target)
      if (pitchCheck.matched) {
        const res: JudgeNoteResult = {
          noteId: target.id,
          expectedPitch: target.pitch + this.config.songTranspose,
          playedPitch: ev.pitch,
          verdict: 'hit',
          deltaMs: 0,
          sustainRatio: null,
          expectedTime: target.t,
          playedTime: target.t,
          ...(pitchCheck.octaveShifted ? { octaveShifted: true } : {}),
        }
        if (pitchCheck.octaveShifted) this.octaveTolerantHits++
        this.waitingNote = null
        this.recordResult(res)
        this.pushUserNote({
          t: target.t,
          te: Math.max(target.t + 0.05, target.te * 0.35 + target.t * 0.65),
          p: ev.pitch,
          j: 'hit',
          matchedNoteId: target.id,
          deltaMs: 0,
        }, target)
        for (const cb of this.waitResolvedListeners) cb(target)
        return res
      } else {
        // Wrong pitch while waiting: show red ghost note on roll, stay frozen until correct pitch!
        this.pushUserNote({
          t: target.t,
          te: target.t + 0.14,
          p: ev.pitch,
          j: 'wrong',
          matchedNoteId: null,
          deltaMs: 0,
        }, null)
        return null
      }
    }

    // 2. Greedy-window search across unjudged expected notes
    // Match priority: exact pitch (2) > octave-tolerant pitch (1) > wrong pitch (0), then closest onset
    let candidate: ExpectedNote | null = null
    let candidateMatchRank = -1
    let candidateOctaveShifted = false
    let candidateAbsDelta = Infinity

    for (let i = 0; i < this.notes.length; i++) {
      const n = this.notes[i]
      if (n.t < ev.sourceTime - windowSourceSec) continue
      if (n.t > ev.sourceTime + windowSourceSec) break
      if (!this.isInActiveLoop(n)) continue
      if (this.judgedMap.has(n.id)) continue

      const absDelta = Math.abs(ev.sourceTime - n.t)
      const pCheck = this.matchPitch(ev.pitch, n)
      const rank = pCheck.matched ? (pCheck.octaveShifted ? 1 : 2) : 0

      if (
        !candidate ||
        rank > candidateMatchRank ||
        (rank === candidateMatchRank && absDelta < candidateAbsDelta)
      ) {
        candidate = n
        candidateMatchRank = rank
        candidateOctaveShifted = pCheck.octaveShifted
        candidateAbsDelta = absDelta
      }
    }

    if (!candidate) {
      // Extra note outside any expected window
      this.extra++
      this.extras.push({ pitch: ev.pitch, time: ev.sourceTime, durationSec: 0.08 })
      this.activeExtraIdx = this.extras.length - 1
      this.pushUserNote({
        t: ev.sourceTime,
        te: ev.sourceTime + 0.08,
        p: ev.pitch,
        j: 'wrong',
        isExtra: true,
        matchedNoteId: null,
        deltaMs: null,
      }, null)
      return null
    }

    // Wall-clock timing deviation in milliseconds
    const deltaMs = ((ev.sourceTime - candidate.t) / rate) * 1000
    const candidatePitchMatch = candidateMatchRank > 0
    let verdict: JudgeNoteResult['verdict']
    if (!candidatePitchMatch) {
      verdict = 'wrong'
    } else if (Math.abs(deltaMs) <= hitMs) {
      verdict = 'hit'
    } else if (deltaMs < 0) {
      verdict = 'early'
    } else {
      verdict = 'late'
    }

    const res: JudgeNoteResult = {
      noteId: candidate.id,
      expectedPitch: candidate.pitch + this.config.songTranspose,
      playedPitch: ev.pitch,
      verdict,
      deltaMs: Math.round(deltaMs),
      sustainRatio: null,
      expectedTime: candidate.t,
      playedTime: ev.sourceTime,
      ...(candidateOctaveShifted ? { octaveShifted: true } : {}),
    }
    if (candidateOctaveShifted) this.octaveTolerantHits++

    this.recordResult(res)
    this.pushUserNote({
      t: ev.sourceTime,
      te: ev.sourceTime + 0.05,
      p: ev.pitch,
      j: verdict,
      matchedNoteId: candidate.id,
      deltaMs: Math.round(deltaMs),
    }, verdict === 'wrong' ? null : candidate)

    return res
  }

  /**
   * Process an incoming MIDI (or keyboard) note-off event to compute sustain ratio.
   */
  onNoteOff(ev: MidiNoteOffEvent): void {
    if (!this.activeUserNote) return
    if (this.activeUserNote.p !== ev.pitch) return

    const endT = Math.max(this.activeUserNote.t + 0.025, ev.sourceTime)
    this.activeUserNote.te = endT
    this.activeUserNote.active = false

    const playedSourceDur = Math.max(0.02, endT - this.activeUserNote.t)

    if (this.activeExtraIdx !== null && this.extras[this.activeExtraIdx]) {
      this.extras[this.activeExtraIdx].durationSec = playedSourceDur
      this.activeExtraIdx = null
    }

    if (this.activeMatchedNote) {
      const expectedDur = Math.max(0.05, this.activeMatchedNote.te - this.activeMatchedNote.t)
      const ratio = Math.min(1.2, playedSourceDur / expectedDur)
      const res = this.judgedMap.get(this.activeMatchedNote.id)
      if (res) {
        res.sustainRatio = Math.round(ratio * 100) / 100
      }
      this.sustainRatios.push(Math.min(1, ratio))
      this.activeMatchedNote = null
    }

    this.activeUserNote = null
  }

  private pushUserNote(
    u: Omit<JudgeUserNote, 'id' | 'active'>,
    matchedNote: ExpectedNote | null,
  ): void {
    const entry: JudgeUserNote = {
      ...u,
      id: `u${++this.userNoteSeq}`,
      active: true,
    }
    this.userNotes.push(entry)
    if (this.userNotes.length > 300) {
      this.userNotes.shift()
    }
    this.activeUserNote = entry
    this.activeMatchedNote = matchedNote
  }

  private recordResult(res: JudgeNoteResult): void {
    this.judgedMap.set(res.noteId, res)
    this.resultsList.push(res)

    switch (res.verdict) {
      case 'hit':
        this.hit++
        this.combo++
        this.bestCombo = Math.max(this.bestCombo, this.combo)
        break
      case 'early':
        this.early++
        this.combo++
        this.bestCombo = Math.max(this.bestCombo, this.combo)
        break
      case 'late':
        this.late++
        this.combo++
        this.bestCombo = Math.max(this.bestCombo, this.combo)
        break
      case 'wrong':
        this.wrong++
        this.combo = 0
        break
      case 'miss':
        this.miss++
        this.combo = 0
        break
    }

    if (res.deltaMs !== null && res.verdict !== 'wrong') {
      this.allDevsMs.push(res.deltaMs)
      this.recentDevsMs.push(res.deltaMs)
      if (this.recentDevsMs.length > 24) this.recentDevsMs.shift()
    }

    for (const cb of this.judgedListeners) cb(res)
  }

  /** Direct mutable array reference suitable for RollStrip canvas rendering */
  getUserNotes(): JudgeUserNote[] {
    return this.userNotes
  }

  getResults(): JudgeNoteResult[] {
    return this.resultsList.slice()
  }

  getWaitingNote(): ExpectedNote | null {
    return this.waitingNote
  }

  getStats(): JudgeStats {
    const totalJudged = this.hit + this.early + this.late + this.wrong + this.miss
    const accuracy = totalJudged > 0
      ? (this.hit + 0.65 * (this.early + this.late)) / totalJudged
      : 0

    let meanDeviationMs = 0
    let stdDeviationMs = 0
    if (this.allDevsMs.length > 0) {
      meanDeviationMs = this.allDevsMs.reduce((a, b) => a + b, 0) / this.allDevsMs.length
      const variance = this.allDevsMs.reduce((a, b) => a + (b - meanDeviationMs) ** 2, 0) / this.allDevsMs.length
      stdDeviationMs = Math.sqrt(variance)
    }

    const meanSustain = this.sustainRatios.length > 0
      ? this.sustainRatios.reduce((a, b) => a + b, 0) / this.sustainRatios.length
      : 0

    // Compute coverageRatio & coveredBars over active range / loop (counting real user attempts, NOT misses)
    const ticksPerBar = Math.max(1, this.config.ticksPerBar ?? 16)
    let activeExpectedCount = 0
    for (let i = 0; i < this.notes.length; i++) {
      const n = this.notes[i]
      if (!n.grace && this.isInActiveLoop(n)) activeExpectedCount++
    }
    let playedMatchedCount = 0
    const coveredBarSet = new Set<number>()
    for (let i = 0; i < this.resultsList.length; i++) {
      const r = this.resultsList[i]
      if (r.verdict === 'miss') continue
      const note = this.noteById.get(r.noteId)
      if (note && !this.isInActiveLoop(note)) continue
      playedMatchedCount++
      if (note && note.s !== undefined) {
        coveredBarSet.add(Math.floor(note.s / ticksPerBar))
      } else {
        coveredBarSet.add(Math.floor(r.expectedTime / 2.0))
      }
    }

    const coverageRatio = activeExpectedCount > 0
      ? Math.min(1, playedMatchedCount / activeExpectedCount)
      : 0
    const coveredBars = coveredBarSet.size
    const activePlaySec = Math.round(this.activePlaySec * 100) / 100
    const isViableTake =
      this.userPlayedNotes >= 8 &&
      this.activePlaySec >= 10 &&
      (coverageRatio >= 0.4 || coveredBars >= 4)

    const enabled = Boolean(this.config.enabled)

    return {
      enabled,
      standby: !enabled,
      hit: this.hit,
      early: this.early,
      late: this.late,
      wrong: this.wrong,
      miss: this.miss,
      extra: this.extra,
      combo: this.combo,
      bestCombo: this.bestCombo,
      totalJudged,
      userPlayedNotes: this.userPlayedNotes,
      activePlaySec,
      coverageRatio,
      coveredBars,
      isViableTake,
      octaveTolerantHits: this.octaveTolerantHits,
      accuracy,
      meanDeviationMs,
      stdDeviationMs,
      meanSustain,
      recentDevsMs: this.recentDevsMs.slice(),
    }
  }

  getSessionPayload(): JudgeSessionPayload {
    return {
      stats: this.getStats(),
      notes: this.getResults(),
      extras: this.extras.slice(),
      strictness: this.config.strictness,
      mode: this.config.mode,
      transpose: this.config.songTranspose,
      rate: this.config.rate,
    }
  }

  onJudged(cb: (res: JudgeNoteResult) => void): () => void {
    this.judgedListeners.add(cb)
    return () => {
      this.judgedListeners.delete(cb)
    }
  }

  onWaitResolved(cb: (note: ExpectedNote) => void): () => void {
    this.waitResolvedListeners.add(cb)
    return () => {
      this.waitResolvedListeners.delete(cb)
    }
  }
}
