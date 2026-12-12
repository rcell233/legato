/**
 * Self-contained unit test suite for Legato V2 Audio Clock, Honest Source Engine,
 * Standby/Fair-Start/Octave-Tolerant NoteJudge, and EWI Soft-Transpose MidiInputManager.
 *
 * Uses zero Node-only imports so `tsc -b` compiles cleanly in strict browser mode.
 * Run via: `npx rolldown src/audio/v2.test.ts --format esm --file <tmp.mjs> && node <tmp.mjs>`
 */

import type { ScoreModelDTO, TimeMapDTO } from '../api/types'
import { keyAtBar, prepareScore, resolveWrittenKeyChanges } from '../data/score'
import { buildMusicXMLWithMeta } from '../lib/musicxml'
import { AudioEngine } from './AudioEngine'
import { CURATED_GM_OPTIONS, GM_INSTRUMENT_NAMES_ZH, gmProgramLabel } from './gmInstruments'
import { isMelodyTrackName } from './midiParser'
import {
  HeardLatencyTracker,
  MediaClockPLL,
  PLL_MAX_RATE_TRIM,
} from './mediaClockPll'
import {
  canUseSpessaSynth,
  clearSoundFontCacheForTest,
  disposeSpessaForContext,
  ensureSpessaReady,
  getSpessaIfReady,
  getSpessaState,
  preloadSoundFontInBackground,
  SOUNDFONT_FALLBACK_URL,
  SOUNDFONT_URL,
  subscribeSpessaState,
} from './spessaBridge'
import { StretchAudioChannel } from './stretchPlayer'
import { SynthEngine } from './synth'
import { TimeMapHelper } from './timemap'
import { SCORE_MELODY_TRACK_KEY, type MidiTrackData, type SynthNoteEvent } from './types'
import { MidiInputManager } from '../midi/MidiInputManager'
import { LatencyCalibrator } from '../midi/LatencyCalibrator'
import { compareTakes, NoteJudge } from '../midi/NoteJudge'
import {
  computeStaffLivePreview,
  resolveBarFifths,
  resolveStaffTargetAtTick,
} from '../components/ScoreView'
import { effectiveSoftTranspose, INSTRUMENT_PRESETS } from '../lib/instruments'
import type { ExpectedNote, MidiNoteOnEvent } from '../midi/types'

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`)
}

function assertClose(actual: number, expected: number, eps: number, msg: string): void {
  if (!Number.isFinite(actual) || Math.abs(actual - expected) > eps) {
    throw new Error(`ASSERTION FAILED: ${msg} (actual=${actual}, expected=${expected}, eps=${eps})`)
  }
}

function makeNoteOn(pitch: number, sourceTime: number, rawPitch = pitch): MidiNoteOnEvent {
  return {
    type: 'noteon',
    pitch,
    rawPitch,
    velocity: 0.85,
    channel: 1,
    performanceTime: sourceTime * 1000,
    sourceTime,
  }
}

// ============================================================================
// 1. Unified Monotonic Heard-Time Baseline (EMA Latency Smoothing)
// ============================================================================
function testHeardLatencyTracker(): void {
  const tracker = new HeardLatencyTracker()
  // First sample initializes EMA
  const h0 = tracker.computeHeardContextTime(10.0, 9.95, 0.02)
  assertClose(tracker.getSmoothedLatencySec(), 0.05, 1e-6, 'initial EMA should lock to first sample 50ms')
  assertClose(h0, 9.95, 1e-6, 'initial heardCtx should equal ctx - 50ms')

  // Jittery ts.contextTime spikes (+/- 25ms) should be strongly smoothed (alpha = 0.05)
  let prevHeard = h0
  let backwardSteps = 0
  for (let i = 1; i <= 120; i++) {
    const ctxT = 10.0 + i * (1 / 60)
    const jitter = (i % 2 === 0 ? 0.025 : -0.025)
    const tsCtx = ctxT - (0.05 + jitter)
    const heard = tracker.computeHeardContextTime(ctxT, tsCtx, 0.02)
    if (heard < prevHeard) backwardSteps++
    prevHeard = heard
  }
  assert(backwardSteps === 0, `EMA heardCtx should have 0 backward steps under +/-25ms jitter (got ${backwardSteps})`)
  assertClose(tracker.getSmoothedLatencySec(), 0.05, 0.005, 'EMA latency should stay centered near 50ms')

  // Extreme bogus latency clamped to 0.25s
  const trackerClamp = new HeardLatencyTracker()
  trackerClamp.computeHeardContextTime(10.0, 8.0, 0.02)
  assertClose(trackerClamp.getSmoothedLatencySec(), 0.25, 1e-6, 'latency must clamp at 0.25s')
}

// ============================================================================
// 2. Edge-Sampled Rate-Limited PLL + Zero-Backward Monotonic Guard
// ============================================================================
function testPllMonotonicUnderCoarse150msStepping(): void {
  for (const baseRate of [1.0, 0.75, 1.25]) {
    const pll = new MediaClockPLL()
    const duration = 120
    pll.resetSpan(0, 1.0, true) // play starts at heardCtx=1.0, settle until 1.18

    // Simulate 360 frames (6 seconds at 60fps) with 150ms coarse HTMLAudioElement.currentTime steps
    // plus realistic audio clock drift (+1.8%) and +/-18ms staircase phase jitter
    const dtFrame = 1 / 60
    const stepInterval = 0.15 // 150ms coarse <audio>.currentTime updates
    let lastMediaT = 0
    let prevDisplayT = -1
    let backwardCount = 0
    let trimEvents = 0
    let ignoredPlateaus = 0
    let ignoredSettle = 0

    for (let f = 1; f <= 360; f++) {
      const elapsedWall = f * dtFrame
      const heardCtx = 1.0 + elapsedWall
      const trueAudioT = elapsedWall * baseRate * 1.018 // +1.8% real drift

      // Coarse 150ms quantized mediaT
      const quantizedStep = Math.floor(elapsedWall / stepInterval)
      const mediaT = quantizedStep > 0
        ? Math.max(lastMediaT, quantizedStep * stepInterval * baseRate * 1.018)
        : 0
      lastMediaT = mediaT

      // Scheduler runs every ~25ms (~every 1-2 frames)
      if (f % 2 === 0) {
        const action = pll.sampleMediaEdge(mediaT, heardCtx, baseRate, duration)
        if (action === 'trimmed') {
          trimEvents++
          assert(
            Math.abs(pll.rateTrim) <= PLL_MAX_RATE_TRIM + 1e-9,
            `rateTrim must stay within +/-5% (got ${pll.rateTrim})`,
          )
        } else if (action === 'ignored-no-edge') {
          ignoredPlateaus++
        } else if (action === 'ignored-settle') {
          ignoredSettle++
        }
      }

      const displayT = pll.evaluatePresentationTime(heardCtx, baseRate, duration, false, 0, 0)
      if (prevDisplayT >= 0 && displayT < prevDisplayT) {
        backwardCount++
      }
      // Verify no sudden forward teleport > 120ms in a single 16.6ms frame
      if (prevDisplayT >= 0) {
        const jump = displayT - prevDisplayT
        assert(jump < 0.12, `single-frame forward jump must stay smooth at rate=${baseRate} (jump=${jump})`)
      }
      prevDisplayT = displayT
    }

    assert(backwardCount === 0, `PLL monotonic guard must guarantee 0 backward jumps at rate=${baseRate} (got ${backwardCount})`)
    assert(ignoredPlateaus > 50, `edge detector must ignore flat plateaus between 150ms steps (got ${ignoredPlateaus})`)
    assert(ignoredSettle >= 1, `180ms settle window must suppress early edges (got ${ignoredSettle})`)
    assert(trimEvents >= 1, `PLL should smoothly trim against +1.8% drift (got ${trimEvents})`)

    // Verify clock converged closely to true audio time by t=6s
    const finalTrueT = 6.0 * baseRate * 1.018
    assert(
      Math.abs(prevDisplayT - finalTrueT) < 0.08,
      `PLL should converge smoothly to true audio time at rate=${baseRate} (display=${prevDisplayT}, true=${finalTrueT})`,
    )
  }
}

function testPllDeadbandResyncAndLoopWrap(): void {
  const pll = new MediaClockPLL()
  pll.resetSpan(10.0, 5.0, true)

  // Prime first observation (no edge yet)
  assert(pll.sampleMediaEdge(10.0, 5.05, 1.0, 100) === 'ignored-no-edge', 'first sample only records baseline')
  // Inside 180ms settle window (5.10 < 5.18)
  assert(pll.sampleMediaEdge(10.12, 5.10, 1.0, 100) === 'ignored-settle', 'edge inside 180ms settle window ignored')

  // Outside settle window: error = 0.010s (< 15ms deadband)
  const actDead = pll.sampleMediaEdge(10.31, 5.30, 1.0, 100)
  assert(actDead === 'deadband', `10ms error should hit deadband (got ${actDead})`)
  assert(pll.rateTrim === 0, 'rateTrim stays 0 in deadband')

  // Error = +0.04s (between 15ms and 350ms): NEVER snaps position, trims rate smoothly
  const beforeTrimT = pll.evaluateRaw(5.50, 1.0)
  const actTrim = pll.sampleMediaEdge(beforeTrimT + 0.04, 5.50, 1.0, 100)
  assert(actTrim === 'trimmed', `40ms error should trim (got ${actTrim})`)
  const afterTrimT = pll.evaluateRaw(5.50, 1.0)
  assertClose(afterTrimT, beforeTrimT, 1e-9, 'trimming must NOT snap position!')
  assertClose(pll.rateTrim, 0.05, 1e-6, '40ms * 1.4 = 0.056 clamped to +0.05')

  // Large tab-wake forward desync (+2.0s >= 0.35s): clean one-shot resync
  const actResync = pll.sampleMediaEdge(13.0, 5.60, 1.0, 100)
  assert(actResync === 'resynced', `>=350ms error should resync (got ${actResync})`)
  assertClose(pll.evaluatePresentationTime(5.60, 1.0, 100, false, 0, 0), 13.0, 1e-6, 'forward resync updates displayT')

  // Even a huge backward media glitch (-1.0s) must NEVER move presentation time backward in continuous span
  pll.sampleMediaEdge(13.2, 5.85, 1.0, 100) // past settle
  const beforeGlitch = pll.evaluatePresentationTime(6.10, 1.0, 100, false, 0, 0)
  pll.sampleMediaEdge(beforeGlitch - 1.0, 6.10, 1.0, 100)
  const afterGlitch = pll.evaluatePresentationTime(6.10, 1.0, 100, false, 0, 0)
  assert(afterGlitch >= beforeGlitch, 'monotonic guard must block even extreme backward resync')

  // Loop wrap resets monotonic guard cleanly
  pll.resetSpan(10.0, 10.0, false)
  const nearEnd = pll.evaluatePresentationTime(19.95, 1.0, 100, true, 10.0, 20.0)
  assertClose(nearEnd, 19.95, 1e-6, 'before wrap')
  const afterWrap = pll.evaluatePresentationTime(20.05, 1.0, 100, true, 10.0, 20.0)
  assertClose(afterWrap, 10.05, 1e-6, 'loop wrap should cleanly wrap to 10.05 instead of sticking at 19.95')
}

function testDualTrackLeadPhaseLock(): void {
  const pll = new MediaClockPLL()
  pll.resetSpan(0, 0, false)

  // Deadband (< 35ms): MUST return exact baseRate (1.0) with ZERO micro-jitter!
  for (const diff of [-0.034, -0.02, -0.005, 0, 0.008, 0.02, 0.034]) {
    const d = pll.computeLeadPhaseLock(5.0 + diff, 5.0, 1.0, 5.0)
    assert(d.action === 'trim' && d.rate === 1.0, `diff=${diff}s (<35ms deadband) must return exact 1.0 (got ${d.rate})`)
  }

  // Quantized 0.005 steps for 35ms <= |diff| < 220ms: ±0.5%, ±1.0%, ±1.5%, ±2.0%
  const d05 = pll.computeLeadPhaseLock(5.04, 5.00, 1.0, 5.0)
  assert(d05.action === 'trim', '40ms diff should trim')
  assertClose(d05.rate, 1.005, 1e-6, '40ms diff -> +0.5% quantized step')

  const d10 = pll.computeLeadPhaseLock(5.07, 5.00, 1.0, 5.0)
  assertClose(d10.rate, 1.010, 1e-6, '70ms diff -> +1.0% quantized step')

  const d15 = pll.computeLeadPhaseLock(5.10, 5.00, 1.0, 5.0)
  assertClose(d15.rate, 1.015, 1e-6, '100ms diff -> +1.5% quantized step')

  const d20 = pll.computeLeadPhaseLock(5.15, 5.00, 0.8, 5.2)
  assert(d20.action === 'trim', '150ms (<220ms) diff should trim, not seek')
  assertClose(d20.rate, 0.8 * 1.02, 1e-6, '150ms diff clamps at +2.0% quantized trim')

  const dNeg = pll.computeLeadPhaseLock(5.00, 5.04, 1.0, 5.2)
  assertClose(dNeg.rate, 0.995, 1e-6, '-40ms diff -> -0.5% quantized step')

  // >= 220ms -> seeks once, then 3.0s cooldown prevents repeated seeks
  const dSeek = pll.computeLeadPhaseLock(6.25, 6.00, 1.0, 6.0)
  assert(dSeek.action === 'seek' && dSeek.targetTime === 6.25, '>=220ms diff should seek lead')

  const dCool = pll.computeLeadPhaseLock(7.25, 7.00, 1.0, 7.0)
  assert(dCool.action === 'trim', '3.0s cooldown must block repeated seeks (1.0s later)')
  assertClose(dCool.rate, 1.02, 1e-6, 'during cooldown, applies max +2.0% trim')

  const dSeek2 = pll.computeLeadPhaseLock(9.35, 9.10, 1.0, 9.1)
  assert(dSeek2.action === 'seek', 'after 3.0s cooldown, >=220ms diff may seek again')

  // Edge-sampled + 350ms startup settle + 250ms throttle (never runs at 40Hz!)
  const pllEdge = new MediaClockPLL()
  pllEdge.resetSpan(0, 10.0, true) // settle until 10.35
  assert(pllEdge.evaluateLeadPhaseLockEdge(0.10, 0.05, 1.0, 10.10) === null, 'ignored inside 350ms settle window')
  assert(pllEdge.evaluateLeadPhaseLockEdge(0.30, 0.25, 1.0, 10.30) === null, 'ignored at 300ms (<350ms settle)')
  // At 10.40s (past settle): leadT=0.35 !== lastObserved(0.25) -> evaluates!
  const e1 = pllEdge.evaluateLeadPhaseLockEdge(0.36, 0.35, 1.0, 10.40)
  assert(e1 !== null && e1.rate === 1.0, 'past settle & fresh edge evaluates cleanly (10ms -> exact 1.0)')
  // Same leadT plateau -> ignored
  assert(pllEdge.evaluateLeadPhaseLockEdge(0.66, 0.35, 1.0, 10.70) === null, 'repeated identical leadT plateau ignored')
  // Fresh leadT only 100ms later (< 250ms eval interval) -> throttled
  assert(pllEdge.evaluateLeadPhaseLockEdge(0.55, 0.50, 1.0, 10.50) === null, 'throttled within 250ms eval interval')
  // Fresh leadT 260ms after e1 -> evaluates!
  const e2 = pllEdge.evaluateLeadPhaseLockEdge(0.76, 0.70, 1.0, 10.66)
  assert(e2 !== null && e2.action === 'trim', 'evaluates again once >=250ms elapsed & leadT stepped')
}

// ============================================================================
// 3. TimeMapHelper Multi-Meter Support
// ============================================================================
function testTimeMapMultiMeters(): void {
  const cases: Array<{ meter: [number, number]; expectedTicks: number; expectedQuarters: number }> = [
    { meter: [4, 4], expectedTicks: 16, expectedQuarters: 4 },
    { meter: [3, 4], expectedTicks: 12, expectedQuarters: 3 },
    { meter: [2, 4], expectedTicks: 8, expectedQuarters: 2 },
    { meter: [6, 8], expectedTicks: 12, expectedQuarters: 3 },
    { meter: [12, 8], expectedTicks: 24, expectedQuarters: 6 },
    { meter: [3, 8], expectedTicks: 6, expectedQuarters: 1.5 },
    { meter: [5, 4], expectedTicks: 20, expectedQuarters: 5 },
    { meter: [7, 4], expectedTicks: 28, expectedQuarters: 7 },
  ]
  for (const c of cases) {
    const beatDur = 0.5 * (4 / c.meter[1]) // 120 BPM quarter note
    const beats = Array.from({ length: 32 }, (_, i) => i * beatDur)
    const tm = TimeMapHelper.fromBeats(beats, 0, c.meter)
    assert(tm.ticksPerBar === c.expectedTicks, `${c.meter.join('/')} ticksPerBar=${tm.ticksPerBar}`)
    assertClose(tm.barQuarters, c.expectedQuarters, 1e-6, `${c.meter.join('/')} barQuarters`)
    assert(tm.medianBpm === 120, `${c.meter.join('/')} medianBpm should be 120 (got ${tm.medianBpm})`)
    const bar1T = tm.barToTime(1)
    assertClose(bar1T, c.expectedQuarters * 0.5, 1e-4, `${c.meter.join('/')} bar 1 time`)
    assertClose(tm.timeToBar(bar1T), 1.0, 1e-4, `${c.meter.join('/')} timeToBar inverse`)
  }
}

function testPrepareScoreCompound68AndTimemap(): void {
  // Mirror 春日影 (6/8, ~194 eighth-note BPM => ~0.3093s/eighth, 1.8558s/bar, firstDownbeatIndex=2)
  const eighthDur = 60 / 194
  const firstDbT = 0.7624
  const totalBeats = 300
  const beats = Array.from({ length: totalBeats }, (_, i) => firstDbT + (i - 2) * eighthDur)

  const scoreDto: ScoreModelDTO = {
    beats,
    firstDownbeatIndex: 2,
    meter: [6, 8],
    bpm: 194,
    key: 'B',
    bar0: 0,
    bar1: 48,
    melody: [
      { id: 'n1', s: 0, d: 6, p: 71, tr: 0, t: firstDbT, te: firstDbT + 3 * eighthDur },
      { id: 'n2', s: 96, d: 6, p: 73, tr: 0, t: beats[2 + 48], te: beats[2 + 51] },
      { id: 'n3', s: 528, d: 6, p: 75, tr: 0, t: beats[2 + 264], te: beats[2 + 267] },
    ],
    chords: [{ s: -4, l: 'B' }, { s: 96, l: 'E' }],
    tracks: [],
    sections: [],
  }

  // Case A: Fallback beats[] (no timemap) — must use ticksPerBeat = 16 / 8 = 2 (ZERO 2x double-speed drift!)
  const prepFallback = prepareScore(scoreDto, { id: 'haruhikage', title: '春日影', artist: 'MyGO!!!!!' })
  assert(prepFallback.ticksPerBar === 12, `6/8 ticksPerBar should be 12 (got ${prepFallback.ticksPerBar})`)
  assertClose(prepFallback.tickToTime(0), firstDbT, 1e-4, '6/8 Bar 1 (s=0) fallback time')
  assertClose(prepFallback.tickToTime(96), beats[2 + 48], 1e-4, '6/8 Bar 9 (Verse bar0=8, s=96) fallback ~15.6s')
  assertClose(prepFallback.tickToTime(528), beats[2 + 264], 1e-4, '6/8 Bar 45 (Chorus bar0=44, s=528) fallback ~82.4s')
  for (const s of [0, 12, 96, 240, 528]) {
    const t = prepFallback.tickToTime(s)
    const sBack = prepFallback.timeToTick(t)
    assertClose(sBack, s, 1e-3, `6/8 fallback round-trip tick s=${s}`)
    assertClose(prepFallback.tickToTime(sBack), t, 1e-3, `6/8 fallback round-trip <1ms at s=${s}`)
  }

  // Case B: Authoritative timemap.json with slight rubato + mid-song meter/tempo shift
  const anchors: [number, number][] = []
  let tAcc = firstDbT - 2 * eighthDur
  for (let i = 0; i < totalBeats; i++) {
    const tick = (i - 2) * 240 // 240 PPQ ticks per eighth note
    anchors.push([tAcc, tick])
    // Slight tempo change after bar 20 (i >= 122) to simulate mid-song rubato/meter shift
    const step = i >= 122 ? eighthDur * 1.06 : eighthDur
    tAcc += step
  }
  const tmDto: TimeMapDTO = {
    ppq: 480,
    bpm: 194,
    pickupTicks: 480,
    firstDownbeatIndex: 2,
    beats: anchors.map((a) => a[0]),
    anchors,
    bars: [
      { index: 1, tick: 0, t: anchors[2][0], meter: [6, 8] },
      { index: 9, tick: 11520, t: anchors[2 + 48][0], meter: [6, 8] },
      { index: 45, tick: 63360, t: anchors[2 + 264][0], meter: [6, 8] },
    ],
  }
  const prepWithTm = prepareScore(scoreDto, { id: 'haruhikage', title: '春日影', artist: 'MyGO!!!!!' }, tmDto)
  assertClose(prepWithTm.tickToTime(0), anchors[2][0], 1e-4, 'timemap Bar 1 exact')
  assertClose(prepWithTm.tickToTime(96), anchors[2 + 48][0], 1e-4, 'timemap Bar 9 exact')
  assertClose(prepWithTm.tickToTime(528), anchors[2 + 264][0], 1e-4, 'timemap Bar 45 exact (with tempo shift)')
  for (const s of [0, 12, 96, 240, 528]) {
    const t = prepWithTm.tickToTime(s)
    const sBack = prepWithTm.timeToTick(t)
    assertClose(sBack, s, 1e-3, `timemap round-trip tick s=${s}`)
    assertClose(prepWithTm.tickToTime(sBack), t, 1e-3, `timemap round-trip <1ms at s=${s}`)
  }
}

function testMusicXmlCarryPreRangeOpeningChord68(): void {
  const { xml } = buildMusicXMLWithMeta(
    [
      { id: 'n1', s: 0, d: 6, p: 71, tr: 0, t: 0.76, te: 1.69 },
      { id: 'n2', s: 12, d: 6, p: 73, tr: 0, t: 2.62, te: 3.55 },
    ],
    {
      fifths: 5, // B major
      semis: 0,
      bar0: 0,
      bar1: 4,
      meter: [6, 8],
      chords: [
        { s: -4, l: 'B' },
        { s: 24, l: 'E' },
      ],
    },
  )
  const m1Match = xml.match(/<measure[^>]*number="1"[^>]*>([\s\S]*?)<\/measure>/)
  assert(m1Match !== null, 'Measure 1 must exist in MusicXML')
  assert(
    m1Match[1].includes('<harmony>') && m1Match[1].includes('<root-step>B</root-step>'),
    'Pre-range opening chord {s: -4, l: "B"} must be carried onto Bar 1',
  )
  assert(
    m1Match[1].includes('<beats>6</beats><beat-type>8</beat-type>'),
    'Measure 1 must declare 6/8 time signature',
  )
}

// ============================================================================
// 4. AudioEngine Clean Mixer Model, In-Flight Load Wait & Non-Silent MIDI Fallback
// ============================================================================
function createMockAudioContext() {
  const scheduled: Array<{ type: string; isGuide?: boolean; trackKey?: string }> = []
  const makeGain = () => ({
    gain: {
      value: 1,
      cancelScheduledValues() {},
      setTargetAtTime(v: number) { this.value = v },
      setValueAtTime(v: number) { this.value = v },
      linearRampToValueAtTime(v: number) { this.value = v },
      exponentialRampToValueAtTime(v: number) { this.value = v },
    },
    connect() {},
    disconnect() {},
  })
  const ctx = {
    state: 'running',
    currentTime: 1.0,
    sampleRate: 44100,
    outputLatency: 0.02,
    baseLatency: 0.01,
    destination: {},
    async resume() { this.state = 'running' },
    async close() {},
    createGain: makeGain,
    createDynamicsCompressor: () => ({
      threshold: { value: 0 },
      knee: { value: 0 },
      ratio: { value: 1 },
      attack: { value: 0 },
      release: { value: 0 },
      connect() {},
      disconnect() {},
    }),
    createBuffer: (_c: number, len: number) => ({
      duration: len / 44100,
      numberOfChannels: 1,
      getChannelData: () => new Float32Array(len),
    }),
    createBufferSource: () => ({
      buffer: null,
      playbackRate: { setValueAtTime() {} },
      detune: { setValueAtTime() {} },
      loop: false,
      loopStart: 0,
      loopEnd: 0,
      connect() {},
      disconnect() {},
      start() {},
      stop() {},
    }),
    getOutputTimestamp: () => ({ contextTime: Math.max(0.001, ctx.currentTime - 0.02), performanceTime: ctx.currentTime * 1000 }),
  }
  const setTime = (t: number) => {
    ctx.currentTime = t
  }
  return { ctx: ctx as unknown as AudioContext, scheduled, setTime }
}

function testAudioEngineDefaultsAndCleanMixer(): void {
  const engine = new AudioEngine()
  const st0 = engine.getState()
  assert(st0.sourceMode === 'original', 'default sourceMode should be original')
  assert(st0.capabilities.effectiveSource === 'original', 'initial effectiveSource must default to original (not midi)')
  assertClose(st0.backingGain, 0.85, 1e-6, 'default backingGain should be 0.85')
  assert(st0.leadStemGain === 0.0, 'leadStemGain must default to 0.0 (pure backing)')
  assert(st0.synthGuideGain === 0.0, 'synthGuideGain must default to 0.0 (OFF in all modes)')
  assert(st0.guideGain === 0.0, 'guideGain alias must default to 0.0')
  assert(st0.capabilities.hasBackingStems === false, 'hasBackingStems starts false')
  assert(st0.capabilities.hasFullMidi === false, 'hasFullMidi starts false')
  assert(engine.isPlayingFast() === false, 'isPlayingFast false when idle')
  assert(engine.getPresentationTime() === 0, 'getPresentationTime 0 when idle')

  // Verify originalChannel gain follows setBackingGain, leadStemGain is independent of synthGuideGain
  const origGains: number[] = []
  const backGains: number[] = []
  const leadGains: number[] = []
  const midiBusGains: number[] = []
  const guideBusGains: number[] = []

  const ePriv = engine as unknown as {
    originalChannel: { setGain: (g: number) => void; stop?: () => void }
    backingChannel: { setGain: (g: number) => void; stop?: () => void }
    leadChannel: { setGain: (g: number) => void; stop?: () => void; unlockMedia?: () => void }
    synth: { setMidiBusGain: (g: number) => void; setGuideGain: (g: number) => void; allNotesOff: () => void; dispose: () => void }
    capabilities: { originalLoaded: boolean; backingLoaded: boolean; leadLoaded: boolean; midiLoaded: boolean; effectiveSource: string }
  }
  ePriv.originalChannel = { setGain: (g) => origGains.push(g) }
  ePriv.backingChannel = { setGain: (g) => backGains.push(g) }
  ePriv.leadChannel = { setGain: (g) => leadGains.push(g), stop() {}, unlockMedia() {} }
  ePriv.synth = {
    setMidiBusGain: (g) => midiBusGains.push(g),
    setGuideGain: (g) => guideBusGains.push(g),
    allNotesOff() {},
    dispose() {},
  }
  ePriv.capabilities.originalLoaded = true
  ePriv.capabilities.backingLoaded = true
  ePriv.capabilities.leadLoaded = true
  ePriv.capabilities.midiLoaded = true

  // 1) Original mode: setBackingGain genuinely controls originalChannel; synth guide stays 0!
  engine.setBackingGain(0.42)
  assertClose(origGains[origGains.length - 1], 0.42, 1e-6, 'original mode backingGain must drive originalChannel')
  assertClose(guideBusGains[guideBusGains.length - 1], 0, 1e-6, 'original mode synth guide stays 0')

  // 2) Backing mode: backingGain drives backingChannel, leadStemGain drives leadChannel (default 0), synth guide stays 0
  engine.setSourceMode('backing')
  assertClose(backGains[backGains.length - 1], 0.42, 1e-6, 'backing mode drives backingChannel')
  assertClose(leadGains[leadGains.length - 1], 0, 1e-6, 'backing mode leadChannel starts at 0 (pure backing)')
  assertClose(guideBusGains[guideBusGains.length - 1], 0, 1e-6, 'backing mode synth guide stays 0')

  engine.setLeadStemGain(0.65)
  assertClose(leadGains[leadGains.length - 1], 0.65, 1e-6, 'setLeadStemGain drives leadChannel in backing mode')
  assertClose(guideBusGains[guideBusGains.length - 1], 0, 1e-6, 'setLeadStemGain must NEVER enable synth guide')

  // 3) MIDI mode: backingGain drives synth.midiBus, synthGuideGain stays 0 unless explicitly raised
  engine.setSourceMode('midi')
  assertClose(midiBusGains[midiBusGains.length - 1], 0.42, 1e-6, 'midi mode backingGain drives synth.midiBus')
  assertClose(leadGains[leadGains.length - 1], 0, 1e-6, 'midi mode mutes leadChannel')
  assertClose(guideBusGains[guideBusGains.length - 1], 0, 1e-6, 'midi mode synth guide stays 0 (zero ghost melody!)')

  engine.setSynthGuideGain(0.3)
  assertClose(guideBusGains[guideBusGains.length - 1], 0.3, 1e-6, 'explicit setSynthGuideGain enables synth guide')
  engine.setSynthGuideGain(0)
  assertClose(guideBusGains[guideBusGains.length - 1], 0, 1e-6, 'setSynthGuideGain(0) turns synth guide completely off')

  // Clear mocked channels before dispose
  ePriv.originalChannel = null as unknown as { setGain: (g: number) => void }
  ePriv.backingChannel = null as unknown as { setGain: (g: number) => void }
  ePriv.leadChannel = null as unknown as { setGain: (g: number) => void }
  engine.dispose()
}

async function testPlayWaitsForInFlightLoadAndMidiFallbackNotEmpty(): Promise<void> {
  const g = globalThis as unknown as {
    window?: Record<string, unknown>
    setInterval?: typeof setInterval
    clearInterval?: typeof clearInterval
  }
  const origWindow = g.window
  const { ctx } = createMockAudioContext()
  g.window = {
    AudioContext: function MockAudioCtx() { return ctx },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  }

  try {
    const engine = new AudioEngine()
    const ePriv = engine as unknown as {
      fetchAudioAsset: (url: string) => Promise<unknown>
      originalChannel: { setAsset: (a: unknown) => Promise<string>; hasAudio: boolean; duration: number; start: () => void; stop: () => void; setGain: () => void; dispose: () => void }
      filteredTracks: Array<{ name: string; notes: unknown[] }>
      rawTracks: Array<{ name: string; notes: unknown[] }>
      synth: {
        scheduleNote: (p: { isGuide?: boolean; trackKey?: string }) => void
        scheduleDrum: () => void
        scheduleClick: () => void
        setMidiBusGain: () => void
        setGuideGain: () => void
        setMetronomeGain: () => void
        setTrackGain: () => void
        allNotesOff: () => void
        dispose: () => void
      }
      scheduleEventsInSourceRange: (t0: number, t1: number) => void
    }

    // Intercept fetchAndDecodeAudioBuffer (used as fallbackDecode in Node without HTMLAudioElement)
    // to simulate a 40ms in-flight load of original MP3
    let releaseFetch!: () => void
    const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve })
    const dummyBuf = ctx.createBuffer(1, 44100 * 10, 44100)
    const ePrivLazy = engine as unknown as {
      fetchAndDecodeAudioBuffer: (url: string) => Promise<AudioBuffer | null>
    }
    ePrivLazy.fetchAndDecodeAudioBuffer = async () => {
      await fetchGate
      return dummyBuf
    }

    const tm = TimeMapHelper.fromBeats([0, 0.5, 1, 1.5, 2], 0, [4, 4])
    const melody = [
      { t: 0.5, te: 1.0, pitch: 60 },
      { t: 1.0, te: 1.5, pitch: 62 },
    ]

    // Start load() (Phase 1 song: original audio + melody-only fallback MIDI)
    const loadP = engine.load({
      songId: 'test-song',
      duration: 10,
      urls: { original: '/media/test-song/original' },
      timeMap: tm,
      melody,
    })

    // User clicks Play immediately while load() is still in flight!
    const playP = engine.play()
    // Must NOT start playing yet before load completes
    await Promise.resolve()
    assert(engine.isPlayingFast() === false, 'play() must wait for in-flight load() instead of starting prematurely')

    // Now finish fetch
    releaseFetch()
    const caps = await loadP
    await playP

    assert(caps.originalLoaded === true, 'original audio loaded')
    assert(caps.effectiveSource === 'original', 'must play as original (NOT premature midi fallback!)')
    assert(engine.isPlayingFast() === true, 'engine starts playing cleanly right after load() resolves')

    // Switch to MIDI mode (lazily builds Phase 1 melody fallback) and verify filteredTracks is NOT empty!
    engine.pause()
    engine.setSourceMode('midi')
    // Wait a microtask for lazy ensureMidiLoaded to finish
    await new Promise((r) => setTimeout(r, 10))
    const totalFilteredNotes = ePriv.filteredTracks.reduce((acc, tr) => acc + tr.notes.length, 0)
    assert(totalFilteredNotes === 2, `Phase 1 fallback filteredTracks must keep raw melody notes (got ${totalFilteredNotes})`)

    // Verify muting all tracks in MIDI mode with synthGuideGain === 0 produces ZERO scheduled notes (100% silence!)
    engine.setTrackMute('Melody Guide', true)
    const scheduledNotes: Array<{ isGuide?: boolean; trackKey?: string }> = []
    ePriv.synth.scheduleNote = (p) => scheduledNotes.push(p)
    ePriv.scheduleEventsInSourceRange(0, 2.0)
    assert(scheduledNotes.length === 0, `muting all MIDI tracks with synthGuideGain=0 must schedule 0 notes (got ${scheduledNotes.length})`)

    // Verify pause() while play() awaits an in-flight load cancels the pending play cleanly
    engine.setSourceMode('original')
    let releaseFetch2!: () => void
    const fetchGate2 = new Promise<void>((resolve) => { releaseFetch2 = resolve })
    ePrivLazy.fetchAndDecodeAudioBuffer = async () => {
      await fetchGate2
      return dummyBuf
    }
    const loadP2 = engine.load({
      songId: 'test-song-2',
      duration: 10,
      urls: { original: '/media/test-song-2/original' },
      timeMap: tm,
      melody,
    })
    const playP2 = engine.play()
    engine.pause() // user cancels before load finishes
    releaseFetch2()
    await loadP2
    await playP2
    assert(engine.isPlayingFast() === false, 'pause() during in-flight load must cancel pending play()')

    engine.dispose()
  } finally {
    g.window = origWindow
  }
}

async function testLazyHttp206StreamingAndOnDemandWorkletUpgrade(): Promise<void> {
  const g = globalThis as unknown as {
    window?: Record<string, unknown>
    document?: Record<string, unknown>
    HTMLAudioElement?: unknown
    AudioWorkletNode?: unknown
    fetch?: (url: string) => Promise<unknown>
  }
  const origWindow = g.window
  const origDocument = g.document
  const origHTMLAudio = g.HTMLAudioElement
  const origAWN = g.AudioWorkletNode
  const origFetch = g.fetch

  interface MockAudioEl {
    src: string
    crossOrigin: string
    preload: string
    preservesPitch: boolean
    paused: boolean
    currentTime: number
    duration: number
    readyState: number
    playbackRate: number
    abortedCount: number
    srcHistory: string[]
    listeners: Map<string, Set<() => void>>
    addEventListener: (ev: string, cb: () => void) => void
    removeEventListener: (ev: string, cb: () => void) => void
    load: () => void
    play: () => Promise<void>
    pause: () => void
    removeAttribute: (name: string) => void
  }

  const createdAudioEls: MockAudioEl[] = []
  class FakeHTMLAudioElement implements MockAudioEl {
    src = ''
    crossOrigin = ''
    preload = ''
    preservesPitch = false
    paused = true
    currentTime = 0
    duration = 180
    readyState = 0
    playbackRate = 1
    abortedCount = 0
    srcHistory: string[] = []
    listeners = new Map<string, Set<() => void>>()
    addEventListener(ev: string, cb: () => void) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, new Set())
      this.listeners.get(ev)!.add(cb)
    }
    removeEventListener(ev: string, cb: () => void) {
      this.listeners.get(ev)?.delete(cb)
    }
    load() {
      if (this.src) {
        this.srcHistory.push(this.src)
        this.readyState = 2
        // Emit loadedmetadata asynchronously like real HTTP 206 streaming
        queueMicrotask(() => {
          for (const cb of this.listeners.get('loadedmetadata') ?? []) cb()
        })
      } else {
        this.readyState = 0
      }
    }
    async play() {
      this.paused = false
    }
    pause() {
      this.paused = true
    }
    removeAttribute(name: string) {
      if (name === 'src') {
        this.src = ''
        this.abortedCount++
      }
    }
  }

  const { ctx } = createMockAudioContext()
  const mockCtx = ctx as unknown as Record<string, unknown>
  mockCtx.audioWorklet = { addModule: async () => {} } // simulate Secure Context (localhost/HTTPS)
  mockCtx.createMediaElementSource = () => ({ connect() {}, disconnect() {} })

  const fetchedUrls: string[] = []
  g.HTMLAudioElement = FakeHTMLAudioElement
  g.AudioWorkletNode = function MockAWN() {}
  g.document = {
    createElement(tag: string) {
      assert(tag === 'audio', `unexpected tag ${tag}`)
      const el = new FakeHTMLAudioElement()
      createdAudioEls.push(el)
      return el
    },
  }
  g.window = {
    AudioContext: function MockAudioCtx() { return ctx },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  }
  g.fetch = async (url: string) => {
    fetchedUrls.push(url)
    return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
  }

  try {
    const engine = new AudioEngine()
    const tm = TimeMapHelper.fromBeats([0, 0.5, 1, 1.5, 2], 0, [4, 4])

    // 1. Initial load in default 'original' mode (transpose=0):
    //    MUST use direct HTTP 206 <audio src="/media/s1/original"> and make ZERO fetch() calls!
    const caps = await engine.load({
      songId: 's1',
      duration: 180,
      urls: {
        original: '/media/s1/original',
        backing: '/media/s1/backing',
        lead: '/media/s1/lead',
        midi: '/api/songs/s1/midi',
      },
      hasFullMidi: true,
      timeMap: tm,
      melody: [{ t: 0.5, te: 1.0, pitch: 64 }],
    })

    const audioCount = () => createdAudioEls.length
    const fetchCount = () => fetchedUrls.length

    assert(fetchCount() === 0, `initial original load must make 0 fetch() calls (got ${fetchedUrls.join(', ')})`)
    assert(audioCount() === 1, `only original <audio> should be attached initially (got ${audioCount()})`)
    assert(createdAudioEls[0].src === '/media/s1/original', `original must stream direct URL, not blob (got ${createdAudioEls[0].src})`)
    assert(createdAudioEls[0].preload === 'metadata', `streaming <audio> must use preload='metadata' (got ${createdAudioEls[0].preload})`)
    assert(createdAudioEls[0].preservesPitch === true, 'streaming <audio> must enable preservesPitch')
    assert(caps.originalLoaded === true, 'originalLoaded true')
    assert(caps.backingLoaded === false && caps.leadLoaded === false, 'backing & lead must remain unloaded initially')
    assert(caps.hasBackingStems === true, 'hasBackingStems immediately reflects backing URL availability')
    assert(caps.hasFullMidi === true, 'hasFullMidi preserved immediately')
    assert(caps.timeStretchMode === 'media-preserves-pitch', 'transpose=0 stays on instant HTTP 206 streaming even on localhost')
    assert(caps.pitchShiftSupported === true, 'localhost/HTTPS still advertises pitchShiftSupported=true for on-demand upgrade')

    // 1b. Speed change (0.75x / 1.25x) with transpose===0 MUST stay on native HTTP 206 streaming (0 fetch() calls!)
    await engine.play()
    engine.setRate(0.75)
    assert(fetchCount() === 0, `0.75x speed at transpose=0 must make 0 fetch() calls (got ${fetchedUrls.join(', ')})`)
    assert(engine.getState().capabilities.timeStretchMode === 'media-preserves-pitch', '0.75x at transpose=0 stays in media-preserves-pitch')
    assert(engine.getState().capabilities.usingStretchWorklet === false, '0.75x at transpose=0 must NOT upgrade to Worklet')
    assertClose(createdAudioEls[0].playbackRate, 0.75, 1e-6, 'HTMLAudioElement playbackRate updated live to 0.75')
    assert(createdAudioEls[0].preservesPitch === true, 'preservesPitch remains true at 0.75x')
    engine.setRate(1.25)
    assertClose(createdAudioEls[0].playbackRate, 1.25, 1e-6, 'HTMLAudioElement playbackRate updated live to 1.25')
    engine.setRate(1.0)
    engine.pause()

    // 2. Lazy switch to 'backing' with default leadStemGain===0:
    //    MUST attach ONLY backing.mp3 (preload='metadata', 0 fetch(), ZERO requests to lead.mp3!)
    engine.setSourceMode('backing')
    await new Promise((r) => setTimeout(r, 15))
    assert(fetchCount() === 0, `lazy backing switch must make 0 fetch() calls (got ${fetchedUrls.join(', ')})`)
    assert(audioCount() === 2, `backing with leadStemGain=0 must create ONLY backing <audio>, NOT lead (got ${audioCount()})`)
    assert(createdAudioEls[1].src === '/media/s1/backing', 'backing streams /media/s1/backing')
    assert(createdAudioEls[1].preload === 'metadata', `backing <audio> must use preload='metadata' (got ${createdAudioEls[1].preload})`)
    assert(
      engine.getState().capabilities.backingLoaded === true && engine.getState().capabilities.leadLoaded === false,
      'backing loaded while lead remains unloaded at leadStemGain=0',
    )

    // 2b. Play in pure backing mode -> still 0 lead <audio>; raising leadStemGain > 0 lazily loads & joins lead.mp3!
    await engine.play()
    assert(audioCount() === 2, 'playing pure backing (leadStemGain=0) must NOT load lead.mp3')
    engine.setLeadStemGain(0.45)
    await new Promise((r) => setTimeout(r, 15))
    assert(fetchCount() === 0, `lazy lead stem load in backing must stream via <audio> with 0 fetch() calls (got ${fetchedUrls.join(', ')})`)
    assert(audioCount() === 3, `raising leadStemGain > 0 lazily creates lead <audio> (got ${audioCount()})`)
    assert(createdAudioEls[2].src === '/media/s1/lead', 'lead streams /media/s1/lead')
    assert(createdAudioEls[2].preload === 'metadata', `lead <audio> must use preload='metadata' (got ${createdAudioEls[2].preload})`)
    assert(engine.getState().capabilities.leadLoaded === true, 'leadLoaded becomes true after raising leadStemGain')
    const isElPaused = (idx: number) => createdAudioEls[idx].paused
    assert(isElPaused(2) === false, 'lead <audio> joins live playback in backing mode')
    // Lowering leadStemGain back to 0 pauses lead <audio> while backing continues playing
    engine.setLeadStemGain(0)
    assert(isElPaused(2) === true, 'lowering leadStemGain to 0 pauses lead <audio>')
    assert(isElPaused(1) === false, 'backing <audio> continues playing when leadStemGain returns to 0')
    engine.pause()

    // 3. Lazy switch to 'midi': fetches /api/songs/s1/midi AND lazily attempts GeneralUser-GS.sf2 ONLY on first switch to midi!
    engine.setSourceMode('midi')
    await new Promise((r) => setTimeout(r, 20))
    assert(fetchedUrls.includes('/api/songs/s1/midi'), `midi URL fetched lazily on switch (got ${fetchedUrls.join(', ')})`)
    assert(
      fetchedUrls.includes('/media/soundfonts/GeneralUser-GS.sf2'),
      `GeneralUser-GS.sf2 fetched lazily ONLY on midi switch on Secure Context (got ${fetchedUrls.join(', ')})`,
    )
    // Graceful fallback to 'basic' when SF2 returns 404 in mock without throwing!
    assert(engine.getState().midiSynthEngine === 'basic', 'gracefully falls back to basic when SF2 unavailable')
    assert(engine.getState().soundfontLoading === false, 'soundfontLoading clears cleanly on fallback')

    // Test setTrackProgram(name, prog | null) override & restore
    const trackList = engine.getState().tracks
    assert(trackList.length >= 1 && trackList[0].programOverride === null, 'initial programOverride is null')
    engine.setTrackProgram(trackList[0].name, 65)
    assert(engine.getState().tracks[0].programOverride === 65, 'setTrackProgram(65) updates track programOverride')
    engine.setTrackProgram(trackList[0].name, null)
    assert(engine.getState().tracks[0].programOverride === null, 'setTrackProgram(null) restores original program')

    // 4. Switch back to 'original' (instant, already streaming) -> setTranspose(+2) engages ZERO-DOWNLOAD live-input pitch shift!
    engine.setSourceMode('original')
    const decodedUrls: string[] = []
    const ePriv = engine as unknown as {
      fetchAndDecodeAudioBuffer: (url: string) => Promise<AudioBuffer | null>
      originalChannel: {
        setLivePitchShift: (semis: number) => Promise<boolean>
        livePitchShiftSemitones: number
      }
    }
    const dummyBuf = ctx.createBuffer(2, 44100 * 2, 44100)
    ePriv.fetchAndDecodeAudioBuffer = async (url: string) => {
      decodedUrls.push(url)
      return dummyBuf
    }
    const liveShiftCalls: number[] = []
    const origSetLive = ePriv.originalChannel.setLivePitchShift.bind(ePriv.originalChannel)
    ePriv.originalChannel.setLivePitchShift = async (semis: number) => {
      liveShiftCalls.push(semis)
      return origSetLive(semis)
    }

    engine.setTranspose(2)
    await new Promise((r) => setTimeout(r, 15))
    assert(decodedUrls.length === 0, `live streaming transpose must NOT trigger full-file fetch/decode (got ${decodedUrls.join(', ')})`)
    assert(
      liveShiftCalls.length >= 1 && liveShiftCalls[liveShiftCalls.length - 1] === 2,
      `setTranspose(+2) must engage live-input pitch shift on streaming channel (got ${JSON.stringify(liveShiftCalls)})`,
    )
    assert(engine.getState().capabilities.timeStretchMode === 'media-preserves-pitch', 'streaming mode preserved during live pitch shift')

    // 5. Dispose cleanly aborts buffering on all streaming <audio> elements
    engine.dispose()
    for (const el of createdAudioEls) {
      assert(el.paused === true && el.src === '' && el.abortedCount >= 1, 'dispose must pause & strip src to abort buffering')
    }
  } finally {
    g.window = origWindow
    g.document = origDocument
    g.HTMLAudioElement = origHTMLAudio
    g.AudioWorkletNode = origAWN
    g.fetch = origFetch
  }
}

async function testPlainHttpWorkerSpessaBackend(): Promise<void> {
  const g = globalThis as unknown as {
    Worker?: unknown
    AudioWorkletNode?: unknown
    fetch?: (url: string) => Promise<unknown>
  }
  const origWorker = g.Worker
  const origAWN = g.AudioWorkletNode
  const origFetch = g.fetch

  const postedMessages: Array<{ type: string; [k: string]: unknown }> = []
  let terminated = false
  let audioCallback: ((ev: { outputBuffer: { getChannelData: (c: number) => Float32Array } }) => void) | null = null

  class FakeWorker {
    onmessage: ((ev: { data: unknown }) => void) | null = null
    onerror: ((ev: { message?: string }) => void) | null = null
    postMessage(msg: { type: string; frames?: number; [k: string]: unknown }) {
      postedMessages.push(msg)
      if (msg.type === 'init') {
        queueMicrotask(() => this.onmessage?.({ data: { type: 'ready' } }))
      } else if (msg.type === 'render') {
        const frames = msg.frames ?? 1024
        const left = new Float32Array(frames).fill(0.25)
        const right = new Float32Array(frames).fill(-0.25)
        queueMicrotask(() => this.onmessage?.({ data: { type: 'audio', left, right } }))
      }
    }
    terminate() {
      terminated = true
    }
  }

  const { ctx } = createMockAudioContext()
  const mockCtx = ctx as unknown as Record<string, unknown>
  // Plain LAN HTTP: NO audioWorklet!
  delete mockCtx.audioWorklet
  mockCtx.createScriptProcessor = () => ({
    set onaudioprocess(fn: typeof audioCallback) { audioCallback = fn },
    get onaudioprocess() { return audioCallback },
    connect() {},
    disconnect() {},
  })

  g.AudioWorkletNode = undefined
  g.Worker = FakeWorker
  g.fetch = async (url: string) => {
    if (url.includes('GeneralUser-GS.sf2')) {
      return {
        ok: true,
        headers: { get: () => null },
        body: null,
        arrayBuffer: async () => new Uint8Array(4096).buffer,
      }
    }
    return { ok: false, status: 404, headers: { get: () => null }, body: null, arrayBuffer: async () => new ArrayBuffer(0) }
  }

  try {
    assert(canUseSpessaSynth(ctx) === true, 'plain LAN HTTP with Worker + ScriptProcessor must support SpessaSynth')
    const inst = await ensureSpessaReady(ctx)
    assert(inst !== null, 'ensureSpessaReady must succeed via Worker backend on plain HTTP')
    assert(inst.backend === 'worker', `expected worker backend on plain HTTP (got ${inst.backend})`)
    assert(getSpessaIfReady(ctx) === inst, 'getSpessaIfReady returns ready worker instance')

    // Allow initial lookahead renders to arrive
    await new Promise((r) => setTimeout(r, 15))
    assert(postedMessages.some((m) => m.type === 'init'), 'worker received init')
    assert(postedMessages.filter((m) => m.type === 'render').length === 2, 'worker pre-rendered 2 lookahead blocks')

    // Send melodic note + drum note + pitchWheelRange
    inst.synth.programChange(0, 66)
    inst.synth.noteOn(0, 64, 110)
    inst.synth.noteOn(9, 36, 120)
    inst.synth.pitchWheelRange(15, 2)
    assert(postedMessages.some((m) => m.type === 'programChange' && m.ch === 0 && m.prog === 66), 'forwarded programChange')
    assert(postedMessages.some((m) => m.type === 'noteOn' && m.ch === 9 && m.note === 36), 'forwarded ch 9 drum noteOn')

    // ScriptProcessorNode outputs non-zero stereo PCM from queued worker block
    const cb = audioCallback as ((ev: { outputBuffer: { getChannelData: (c: number) => Float32Array } }) => void) | null
    assert(cb !== null, 'ScriptProcessorNode registered onaudioprocess')
    const outL = new Float32Array(1024)
    const outR = new Float32Array(1024)
    cb({ outputBuffer: { getChannelData: (c: number) => (c === 0 ? outL : outR) } })
    assertClose(outL[0], 0.25, 1e-6, 'left channel outputs rendered worker PCM')
    assertClose(outR[0], -0.25, 1e-6, 'right channel outputs rendered worker PCM')

    // Dispose cleanly terminates worker
    disposeSpessaForContext(ctx)
    assert(Boolean(terminated), 'disposeSpessaForContext must terminate worker')
    assert(getSpessaIfReady(ctx) === null, 'instance cleared after dispose')
  } finally {
    g.Worker = origWorker
    g.AudioWorkletNode = origAWN
    g.fetch = origFetch
  }
}

async function testSynthStrict1to1NoteOffOnOverlappingSamePitch(): Promise<void> {
  const g = globalThis as unknown as {
    Worker?: unknown
    AudioWorkletNode?: unknown
    fetch?: (url: string) => Promise<unknown>
  }
  const origWorker = g.Worker
  const origAWN = g.AudioWorkletNode
  const origFetch = g.fetch

  const events: Array<{ type: string; ch?: number; note?: number; cc?: number; val?: number }> = []

  class SpyWorker {
    onmessage: ((ev: { data: unknown }) => void) | null = null
    onerror: ((ev: { message?: string }) => void) | null = null
    postMessage(msg: { type: string; frames?: number; ch?: number; note?: number; cc?: number; val?: number }) {
      if (msg.type === 'init') {
        queueMicrotask(() => this.onmessage?.({ data: { type: 'ready' } }))
      } else if (msg.type === 'render') {
        const frames = msg.frames ?? 1024
        const left = new Float32Array(frames)
        const right = new Float32Array(frames)
        queueMicrotask(() => this.onmessage?.({ data: { type: 'audio', left, right } }))
      } else {
        events.push(msg)
      }
    }
    terminate() {}
  }

  const { ctx } = createMockAudioContext()
  const mockCtx = ctx as unknown as Record<string, unknown>
  delete mockCtx.audioWorklet
  mockCtx.createScriptProcessor = () => ({
    onaudioprocess: null,
    connect() {},
    disconnect() {},
  })

  g.AudioWorkletNode = undefined
  g.Worker = SpyWorker
  g.fetch = async (url: string) => {
    if (url.includes('GeneralUser-GS.sf2')) {
      return {
        ok: true,
        headers: { get: () => null },
        body: null,
        arrayBuffer: async () => new Uint8Array(4096).buffer,
      }
    }
    return { ok: false, status: 404, headers: { get: () => null }, body: null, arrayBuffer: async () => new ArrayBuffer(0) }
  }

  try {
    const inst = await ensureSpessaReady(ctx)
    assert(inst !== null, 'spy worker backend ready')

    const synth = new SynthEngine(ctx)
    synth.setMidiBusGain(0.85)
    synth.configureSpessaTracks([{ name: 'Strings', program: 48, drum: false }])
    events.length = 0 // inspect only note/cleanup events from here

    // Schedule 3 overlapping notes on exact same (ch=0, pitch=64)
    const now = ctx.currentTime
    synth.scheduleNote({ trackKey: 'Strings', program: 48, pitch: 64, velocity: 0.8, startTime: now, duration: 0.20 })
    synth.scheduleNote({ trackKey: 'Strings', program: 48, pitch: 64, velocity: 0.8, startTime: now + 0.035, duration: 0.16 })
    synth.scheduleNote({ trackKey: 'Strings', program: 48, pitch: 64, velocity: 0.8, startTime: now + 0.070, duration: 0.05 })

    // Wait until all 3 notes have triggered and released
    await new Promise((r) => setTimeout(r, 240))

    const noteSeq = events
      .filter((e) => (e.type === 'noteOn' || e.type === 'noteOff') && e.ch === 0 && e.note === 64)
      .map((e) => e.type)

    assert(
      noteSeq.join(',') === 'noteOn,noteOff,noteOn,noteOff,noteOn,noteOff',
      `overlapping same-pitch notes must emit strict alternating 1:1 noteOn/noteOff (got ${noteSeq.join(',')})`,
    )

    // Now test muting a track while a long note is held: must send noteOff + CC 120 = 0 (All Sound Off)
    events.length = 0
    synth.scheduleNote({ trackKey: 'Strings', program: 48, pitch: 67, velocity: 0.85, startTime: ctx.currentTime, duration: 4.0 })
    synth.setTrackGain('Strings', 0)
    assert(events.some((e) => e.type === 'noteOff' && e.ch === 0 && e.note === 67), 'mute releases held note on channel')
    assert(events.some((e) => e.type === 'controllerChange' && e.ch === 0 && e.cc === 120 && e.val === 0), 'mute sends CC120 All Sound Off')

    // Test allNotesOff() sends CC64=0, CC123=0, CC120=0 on ch 0..14 and NEVER touches ch 15 (MonitorSynth)
    synth.setTrackGain('Strings', 1.0)
    events.length = 0
    synth.scheduleNote({ trackKey: 'Strings', program: 48, pitch: 69, velocity: 0.85, startTime: ctx.currentTime, duration: 4.0 })
    synth.allNotesOff()
    assert(events.some((e) => e.type === 'noteOff' && e.ch === 0 && e.note === 69), 'allNotesOff sends exact noteOff')
    assert(events.some((e) => e.type === 'controllerChange' && e.ch === 0 && e.cc === 64 && e.val === 0), 'allNotesOff sends CC64=0')
    assert(events.some((e) => e.type === 'controllerChange' && e.ch === 0 && e.cc === 123 && e.val === 0), 'allNotesOff sends CC123=0')
    assert(events.some((e) => e.type === 'controllerChange' && e.ch === 0 && e.cc === 120 && e.val === 0), 'allNotesOff sends CC120=0')
    assert(!events.some((e) => e.ch === 15), 'allNotesOff must NEVER touch reserved ch 15 MonitorSynth')

    synth.dispose()
    disposeSpessaForContext(ctx)
  } finally {
    g.Worker = origWorker
    g.AudioWorkletNode = origAWN
    g.fetch = origFetch
  }
}

async function testMidiVsMidiBackingAndVocalHarmonyPreservation(): Promise<void> {
  const g = globalThis as unknown as { window?: Record<string, unknown> }
  const origWindow = g.window
  const { ctx } = createMockAudioContext()
  g.window = {
    AudioContext: function MockAudioCtx() { return ctx },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  }

  try {
    const engine = new AudioEngine()
    const tm = TimeMapHelper.fromBeats([0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4], 0, [4, 4])

    // SheetSage score melody: vocal (tr=0) at t=0.5 (pitch 64) & t=1.0 (pitch 67), inst (tr=1) at t=2.0 (pitch 72)
    const melody: SynthNoteEvent[] = [
      { t: 0.5, te: 0.9, pitch: 64, tr: 0 },
      { t: 1.0, te: 1.4, pitch: 67, tr: 0 },
      { t: 2.0, te: 2.4, pitch: 72, tr: 1 },
    ]
    const tracks: MidiTrackData[] = [
      {
        name: 'melody',
        program: 52,
        drum: false,
        notes: [
          [0.5, 0.4, 64, 0.85],
          [1.0, 0.4, 67, 0.85],
        ],
      },
      {
        name: 'vocal_harmony',
        program: 53,
        drum: false,
        notes: [
          // Intentionally includes exact melody pitch/onset AND harmony pitch — must NEVER be suppressed or filtered!
          [0.5, 0.4, 64, 0.75],
          [1.0, 0.4, 71, 0.75],
        ],
      },
      {
        name: 'guitar',
        program: 29,
        drum: false,
        notes: [
          [0.5, 0.4, 64, 0.8], // doubles vocal tr=0
          [1.0, 0.4, 60, 0.8], // accompaniment chord note (non-melody)
          [2.0, 0.4, 72, 0.8], // doubles instrumental tr=1
        ],
      },
      {
        name: 'drums',
        program: 0,
        drum: true,
        notes: [[0.5, 0.1, 36, 0.9]],
      },
    ]

    engine.setSourceMode('midi')
    await engine.load({
      songId: 'mix-2x2-song',
      duration: 10,
      timeMap: tm,
      melody,
      tracks,
      hasFullMidi: true,
    })

    const ePriv = engine as unknown as {
      synth: {
        scheduleNote: (p: { trackKey?: string; isGuide?: boolean; pitch: number; program: number }) => void
        scheduleDrum: (p: { trackKey?: string; pitch: number }) => void
      }
      scheduleEventsInSourceRange: (t0: number, t1: number) => void
    }
    const collectScheduled = () => {
      const notes: Array<{ trackKey?: string; isGuide?: boolean; pitch: number; program: number }> = []
      const drums: Array<{ trackKey?: string; pitch: number }> = []
      ePriv.synth.scheduleNote = (p) => notes.push(p)
      ePriv.synth.scheduleDrum = (p) => drums.push(p)
      ePriv.scheduleEventsInSourceRange(0, 3.0)
      return { notes, drums }
    }

    // 1. 'midi' mode (MIDI 全轨): 100% raw tracks, ZERO suppression, ZERO note filtering
    let st = engine.getState()
    assert(st.sourceMode === 'midi' && st.capabilities.effectiveSource === 'midi', 'effectiveSource is midi')
    assert(st.tracks.every((t) => t.suppressedByMelodyRemoval === false), 'midi mode suppresses 0 tracks')
    const rawSched = collectScheduled()
    assert(rawSched.notes.filter((n) => n.trackKey === 'melody').length === 2, 'midi mode plays all melody notes')
    assert(rawSched.notes.filter((n) => n.trackKey === 'vocal_harmony').length === 2, 'midi mode plays all vocal_harmony notes')
    assert(rawSched.notes.filter((n) => n.trackKey === 'guitar').length === 3, 'midi mode plays all 3 raw guitar notes')
    assert(rawSched.drums.length === 1, 'midi mode plays drums')
    assert(rawSched.notes.filter((n) => n.isGuide).length === 0, 'guide ch 14 stays off when synthGuideGain=0')

    // 2. 'midi_backing' + scoreMelodyFilter='vocal':
    //    suppresses `melody`, keeps `vocal_harmony` 100% untouched, filters ONLY tr=0 (pitch 64) from `guitar`!
    engine.setScoreMelodyFilter('vocal')
    engine.setSourceMode('midi_backing')
    st = engine.getState()
    assert(st.capabilities.effectiveSource === 'midi_backing', 'effectiveSource is midi_backing')
    assert(st.tracks.find((t) => t.name === 'melody')?.suppressedByMelodyRemoval === true, 'melody suppressed in vocal filter')
    assert(st.tracks.find((t) => t.name === 'vocal_harmony')?.suppressedByMelodyRemoval === false, 'vocal_harmony NEVER suppressed')
    const vocalSched = collectScheduled()
    assert(vocalSched.notes.filter((n) => n.trackKey === 'melody').length === 0, 'melody silenced in midi_backing vocal')
    assert(vocalSched.notes.filter((n) => n.trackKey === 'vocal_harmony').length === 2, 'vocal_harmony keeps ALL notes unfiltered')
    const guitarVocalPitches = vocalSched.notes.filter((n) => n.trackKey === 'guitar').map((n) => n.pitch).sort((a, b) => a - b)
    assert(guitarVocalPitches.join(',') === '60,72', `guitar in vocal filter keeps chord(60) & inst(72), got ${guitarVocalPitches.join(',')}`)

    // 3. 'midi_backing' + scoreMelodyFilter='inst' (song has both vocal & inst):
    //    KEEPS `melody` & `vocal_harmony` untouched; filters ONLY tr=1 (pitch 72) from `guitar`!
    engine.setScoreMelodyFilter('inst')
    st = engine.getState()
    assert(st.tracks.find((t) => t.name === 'melody')?.suppressedByMelodyRemoval === false, 'melody NOT suppressed in inst filter when song has vocal')
    assert(st.tracks.find((t) => t.name === 'vocal_harmony')?.suppressedByMelodyRemoval === false, 'vocal_harmony NOT suppressed in inst filter')
    const instSched = collectScheduled()
    assert(instSched.notes.filter((n) => n.trackKey === 'melody').length === 2, 'melody kept intact in inst filter')
    assert(instSched.notes.filter((n) => n.trackKey === 'vocal_harmony').length === 2, 'vocal_harmony kept intact in inst filter')
    const guitarInstPitches = instSched.notes.filter((n) => n.trackKey === 'guitar').map((n) => n.pitch).sort((a, b) => a - b)
    assert(guitarInstPitches.join(',') === '60,64', `guitar in inst filter removes only tr=1(72), got ${guitarInstPitches.join(',')}`)

    // 4. 'midi_backing' + scoreMelodyFilter='all':
    //    suppresses `melody`, STILL keeps `vocal_harmony` untouched, removes BOTH tr=0 & tr=1 from `guitar` (keeps chord 60)!
    engine.setScoreMelodyFilter('all')
    st = engine.getState()
    assert(st.tracks.find((t) => t.name === 'melody')?.suppressedByMelodyRemoval === true, 'melody suppressed in all filter')
    assert(st.tracks.find((t) => t.name === 'vocal_harmony')?.suppressedByMelodyRemoval === false, 'vocal_harmony STILL never suppressed in all filter')
    const allSched = collectScheduled()
    assert(allSched.notes.filter((n) => n.trackKey === 'melody').length === 0, 'melody silenced in all filter')
    assert(allSched.notes.filter((n) => n.trackKey === 'vocal_harmony').length === 2, 'vocal_harmony keeps ALL notes in all filter')
    const guitarAllPitches = allSched.notes.filter((n) => n.trackKey === 'guitar').map((n) => n.pitch)
    assert(guitarAllPitches.join(',') === '60', `guitar in all filter keeps only non-melody chord(60), got ${guitarAllPitches.join(',')}`)

    // 5. Pure instrumental song (`tr=1` only) in 'midi_backing' + 'inst': suppresses `melody` & filters tr=1
    await engine.load({
      songId: 'pure-inst-song',
      duration: 10,
      timeMap: tm,
      melody: [{ t: 2.0, te: 2.4, pitch: 72, tr: 1 }],
      tracks,
      hasFullMidi: true,
    })
    engine.setScoreMelodyFilter('inst')
    st = engine.getState()
    assert(st.tracks.find((t) => t.name === 'melody')?.suppressedByMelodyRemoval === true, 'pure inst song suppresses melody track')

    engine.dispose()
  } finally {
    g.window = origWindow
  }
}

async function testPinnedScoreMelodySoloAndGuideProgram(): Promise<void> {
  const g = globalThis as unknown as { window?: Record<string, unknown> }
  const origWindow = g.window
  const { ctx } = createMockAudioContext()
  g.window = {
    AudioContext: function MockAudioCtx() { return ctx },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  }

  try {
    const engine = new AudioEngine()
    const tm = TimeMapHelper.fromBeats([0, 0.5, 1, 1.5, 2, 2.5, 3], 0, [4, 4])
    const melody: SynthNoteEvent[] = [
      { t: 0.5, te: 0.9, pitch: 64, tr: 0 },
      { t: 1.5, te: 1.9, pitch: 76, tr: 1 },
    ]
    const tracks: MidiTrackData[] = [
      { name: 'melody', program: 52, drum: false, notes: [[0.5, 0.4, 64, 0.85]] },
      { name: 'guitar', program: 29, drum: false, notes: [[0.5, 0.4, 60, 0.8]] },
    ]

    engine.setSourceMode('midi_backing')
    await engine.load({ songId: 'solo-song', duration: 10, timeMap: tm, melody, tracks, hasFullMidi: true })

    const ePriv = engine as unknown as {
      synth: { scheduleNote: (p: { trackKey?: string; isGuide?: boolean; pitch: number; program: number }) => void }
      scheduleEventsInSourceRange: (t0: number, t1: number) => void
    }
    const collect = () => {
      const notes: Array<{ trackKey?: string; isGuide?: boolean; pitch: number; program: number }> = []
      ePriv.synth.scheduleNote = (p) => notes.push(p)
      ePriv.scheduleEventsInSourceRange(0, 2.5)
      return notes
    }

    // Default: synthGuideGain=0, guideProgram=66, soloTrack=null -> 0 guide notes
    assert(engine.getState().synthGuideGain === 0, 'synthGuideGain defaults to 0')
    assert(engine.getState().guideProgram === 66, 'guideProgram defaults to 66 (Tenor Sax)')
    assert(collect().filter((n) => n.isGuide).length === 0, '0 guide notes by default')

    // Solo pinned `谱面主旋律` + setGuideProgram(73 Flute) + filter 'vocal'
    engine.setScoreMelodyFilter('vocal')
    engine.setGuideProgram(73)
    engine.setTrackSolo(SCORE_MELODY_TRACK_KEY)
    assert(engine.getState().soloTrack === SCORE_MELODY_TRACK_KEY, 'soloTrack set to SCORE_MELODY_TRACK_KEY')
    assert(engine.getState().guideProgram === 73, 'guideProgram updated to 73')

    const soloVocalNotes = collect()
    assert(soloVocalNotes.every((n) => n.isGuide === true), 'soloing score melody silences ALL MIDI tracks')
    assert(soloVocalNotes.length === 1 && soloVocalNotes[0].pitch === 64 && soloVocalNotes[0].program === 73, 'vocal filter schedules only tr=0 with program 73')

    // Switch filter to 'inst' -> ch 14 immediately switches to tr=1 note (pitch 76)
    engine.setScoreMelodyFilter('inst')
    const soloInstNotes = collect()
    assert(soloInstNotes.length === 1 && soloInstNotes[0].pitch === 76 && soloInstNotes[0].program === 73, 'inst filter schedules only tr=1 with program 73')

    // Switch filter to 'all' -> ch 14 schedules both notes
    engine.setScoreMelodyFilter('all')
    assert(collect().length === 2, 'all filter schedules both vocal & inst guide notes')

    // Toggle Solo off -> restores synthGuideGain=0 (0 guide notes) & guitar resumes
    engine.setTrackSolo(SCORE_MELODY_TRACK_KEY)
    assert(engine.getState().soloTrack === null, 'toggling same solo key clears soloTrack')
    assert(engine.getState().synthGuideGain === 0, 'un-soloing score melody preserves synthGuideGain=0')
    const afterUnSolo = collect()
    assert(afterUnSolo.filter((n) => n.isGuide).length === 0, '0 guide notes after un-solo')
    assert(afterUnSolo.some((n) => n.trackKey === 'guitar'), 'guitar resumes after un-solo')

    // Soloing a suppressed track ('melody') in midi_backing auditions its raw notes and silences guitar + guide
    engine.setSynthGuideGain(0.8)
    engine.setTrackSolo('melody')
    const soloMelodyTrack = collect()
    assert(soloMelodyTrack.length === 1 && soloMelodyTrack[0].trackKey === 'melody', 'soloing suppressed melody track plays only melody')

    // Leaving MIDI mode clears soloTrack cleanly
    engine.setSourceMode('original')
    assert(engine.getState().soloTrack === null, 'switching to original clears soloTrack')

    engine.dispose()
  } finally {
    g.window = origWindow
  }
}

async function testSynthStrict1TrackPerChannelOver13MelodicTracks(): Promise<void> {
  const g = globalThis as unknown as {
    Worker?: unknown
    AudioWorkletNode?: unknown
    fetch?: (url: string) => Promise<unknown>
  }
  const origWorker = g.Worker
  const origAWN = g.AudioWorkletNode
  const origFetch = g.fetch

  const events: Array<{ type: string; ch?: number; prog?: number; cc?: number; val?: number }> = []

  class SpyWorker {
    onmessage: ((ev: { data: unknown }) => void) | null = null
    onerror: ((ev: { message?: string }) => void) | null = null
    postMessage(msg: { type: string; frames?: number; ch?: number; prog?: number; cc?: number; val?: number }) {
      if (msg.type === 'init') {
        queueMicrotask(() => this.onmessage?.({ data: { type: 'ready' } }))
      } else if (msg.type === 'render') {
        const frames = msg.frames ?? 1024
        queueMicrotask(() => this.onmessage?.({ data: { type: 'audio', left: new Float32Array(frames), right: new Float32Array(frames) } }))
      } else {
        events.push(msg)
      }
    }
    terminate() {}
  }

  const { ctx } = createMockAudioContext()
  const mockCtx = ctx as unknown as Record<string, unknown>
  delete mockCtx.audioWorklet
  mockCtx.createScriptProcessor = () => ({ onaudioprocess: null, connect() {}, disconnect() {} })

  g.AudioWorkletNode = undefined
  g.Worker = SpyWorker
  g.fetch = async (url: string) => {
    if (url.includes('GeneralUser-GS.sf2')) {
      return { ok: true, headers: { get: () => null }, body: null, arrayBuffer: async () => new Uint8Array(4096).buffer }
    }
    return { ok: false, status: 404, headers: { get: () => null }, body: null, arrayBuffer: async () => new ArrayBuffer(0) }
  }

  try {
    const inst = await ensureSpessaReady(ctx)
    assert(inst !== null, 'spessa ready')
    const getAllocatedCount = () => inst.allocatedChannelCount
    assert(getAllocatedCount() === 16, 'spessa starts with 16 allocated channels')

    const synth = new SynthEngine(ctx)
    const trackList = [
      { name: 'Drums', program: 0, drum: true },
      ...Array.from({ length: 15 }, (_, i) => ({ name: `Mel${i + 1}`, program: i * 5, drum: false })),
    ]
    events.length = 0
    synth.configureSpessaTracks(trackList)

    assert(synth.getTrackChannel('Drums') === 9, 'Drums mapped to ch 9')
    const melodicChannels = Array.from({ length: 15 }, (_, i) => synth.getTrackChannel(`Mel${i + 1}`)!)
    const expected = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 16, 17]
    assert(
      melodicChannels.join(',') === expected.join(','),
      `strict 1-track-per-channel mismatch: expected [${expected.join(',')}], got [${melodicChannels.join(',')}]`,
    )
    assert(new Set(melodicChannels).size === 15, 'all 15 melodic tracks have strictly distinct channels')
    assert(!melodicChannels.includes(9) && !melodicChannels.includes(14) && !melodicChannels.includes(15), 'reserved channels 9/14/15 never assigned to melodic tracks')
    assert(events.filter((e) => e.type === 'addNewChannel').length === 2, 'addNewChannel called exactly twice for ch 16 & ch 17')
    assert(getAllocatedCount() === 18, `allocatedChannelCount updated to 18 (got ${getAllocatedCount()})`)

    // Changing Mel15's program sends programChange ONLY on ch 17
    events.length = 0
    synth.setTrackProgram('Mel15', 73)
    const progEvs = events.filter((e) => e.type === 'programChange')
    assert(progEvs.length === 1 && progEvs[0].ch === 17 && progEvs[0].prog === 73, 'Mel15 program change targets exclusive ch 17')

    // allNotesOff() must cover ch 0..14 AND dynamic ch 16..17, while NEVER touching ch 15 (MonitorSynth)!
    events.length = 0
    synth.allNotesOff()
    const cc120Channels = events.filter((e) => e.type === 'controllerChange' && e.cc === 120 && e.val === 0).map((e) => e.ch)
    assert(cc120Channels.includes(0) && cc120Channels.includes(14) && cc120Channels.includes(16) && cc120Channels.includes(17), 'allNotesOff cleans up ch 0..14 and dynamic ch 16..17')
    assert(!events.some((e) => e.ch === 15), 'allNotesOff must NEVER touch reserved ch 15 MonitorSynth')

    synth.dispose()
    disposeSpessaForContext(ctx)
  } finally {
    g.Worker = origWorker
    g.AudioWorkletNode = origAWN
    g.fetch = origFetch
  }
}

function testGmInstrumentNamesChinese(): void {
  assert(Object.keys(GM_INSTRUMENT_NAMES_ZH).length === 128, 'all 128 GM programs mapped')
  for (let p = 0; p < 128; p++) {
    const label = gmProgramLabel(p)
    assert(typeof label === 'string' && label.length > 0, `GM program ${p} must have non-empty Chinese label`)
  }
  assert(gmProgramLabel(0) === '大钢琴', 'GM 0 is 大钢琴')
  assert(gmProgramLabel(29) === '过载吉他', 'GM 29 is 过载吉他')
  assert(gmProgramLabel(65) === '中音萨克斯', 'GM 65 is 中音萨克斯')
  assert(gmProgramLabel(66) === '次中音萨克斯', 'GM 66 is 次中音萨克斯')
  assert(gmProgramLabel(73) === '长笛', 'GM 73 is 长笛')
  assert(CURATED_GM_OPTIONS.length >= 15, 'CURATED_GM_OPTIONS provides curated dropdown choices')
  assert(CURATED_GM_OPTIONS.every((o) => o.program >= 0 && o.program <= 127 && o.label.length > 0), 'curated options valid')
}

async function testBeat1AnticipationPickupGraceAndLoopWrap(): Promise<void> {
  const g = globalThis as unknown as { window?: Record<string, unknown> }
  const origWindow = g.window
  const mockAudio = createMockAudioContext()
  const { ctx } = mockAudio
  g.window = {
    AudioContext: function MockAudioCtx() { return ctx },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  }

  try {
    const engine = new AudioEngine()
    // Build a beat grid with a synthetic beat at 0.71s (inside 60ms grace window, must NOT emit extra click!)
    // followed by Haruhikage Bar 1 downbeat at 0.7624s and regular 0.5s beats through 17s.
    const beats: number[] = [0.71]
    for (let t = 0.7624; t <= 17.5; t += 0.5) beats.push(t)
    const tm = TimeMapHelper.fromBeats(beats, 1, [4, 4])

    const melody: SynthNoteEvent[] = [
      { t: 0.7399, te: 1.10, pitch: 75, tr: 1 }, // Haruhikage m0001 (-22.5ms before Bar 1 0.7624s)
      { t: 15.6046, te: 15.95, pitch: 63, tr: 0 }, // Haruhikage Verse Bar 9 (-9.1ms before 15.6137s)
    ]
    const tracks: MidiTrackData[] = [
      {
        name: 'distorted_guitar',
        program: 30,
        drum: false,
        notes: [
          [0.7100, 0.04, 70, 0.7],   // ends at 0.7500s <= 0.7624 + 0.01 -> already finished, MUST NOT fire!
          [0.7271, 0.35, 75, 0.9],   // Haruhikage Bar 1 D#5 (-35.3ms anticipation) -> MUST fire!
          [15.6046, 0.30, 63, 0.85], // Verse Bar 9 (-9.1ms anticipation) -> MUST fire on A-B loop wrap!
        ],
      },
      {
        name: 'drums',
        program: 0,
        drum: true,
        notes: [
          [0.7400, 0.1, 36, 0.95], // -22.4ms kick anticipation -> MUST fire!
        ],
      },
    ]

    engine.setSourceMode('midi')
    engine.setScoreMelodyFilter('all')
    engine.setSynthGuideGain(0.8)
    engine.setMetronome(true)
    await engine.load({
      songId: 'haruhikage-anticipation',
      duration: 20,
      timeMap: tm,
      melody,
      tracks,
      hasFullMidi: true,
    })

    const ePriv = engine as unknown as {
      synth: {
        scheduleNote: (p: { trackKey?: string; isGuide?: boolean; pitch: number; startTime: number; duration: number }) => void
        scheduleDrum: (p: { trackKey?: string; pitch: number; startTime: number }) => void
        scheduleClick: (when: number, isAccent: boolean, gain: number) => void
        allNotesOff: () => void
      }
      schedulerTick: () => void
    }

    const scheduledNotes: Array<{ trackKey?: string; isGuide?: boolean; pitch: number; startTime: number; duration: number }> = []
    const scheduledDrums: Array<{ trackKey?: string; pitch: number; startTime: number }> = []
    const scheduledClicks: Array<{ when: number; isAccent: boolean }> = []
    ePriv.synth.scheduleNote = (p) => scheduledNotes.push(p)
    ePriv.synth.scheduleDrum = (p) => scheduledDrums.push(p)
    ePriv.synth.scheduleClick = (when, isAccent) => scheduledClicks.push({ when, isAccent })

    // 1. Seek to exact Bar 1 downbeat (0.7624s) and start playback
    mockAudio.setTime(1.0)
    engine.seek(0.7624)
    await engine.play()

    // Guitar D#5 at 0.7271s (-35.3ms) MUST fire immediately with trimmed remaining duration (~0.3147s)!
    const gtrBeat1 = scheduledNotes.find((n) => n.trackKey === 'distorted_guitar' && n.pitch === 75)
    assert(gtrBeat1 !== undefined, 'anticipated Bar 1 guitar note (-35ms) must NOT be swallowed')
    assert(gtrBeat1.startTime >= 1.0, `anticipated note startTime must be clamped >= ctx.currentTime (got ${gtrBeat1.startTime})`)
    assertClose(gtrBeat1.duration, 0.7271 + 0.35 - 0.7624, 0.01, 'anticipated note duration trimmed to remaining length')

    // Already-ended note (0.71..0.75) MUST NOT fire!
    assert(!scheduledNotes.some((n) => n.pitch === 70), 'note already ended before anchorSourceTime must NOT fire')

    // Guide note at 0.7399s (-22.5ms) MUST fire!
    const guideBeat1 = scheduledNotes.find((n) => n.isGuide && n.pitch === 75)
    assert(guideBeat1 !== undefined, 'anticipated Bar 1 guide note (-22.5ms) must NOT be swallowed')
    assertClose(guideBeat1.duration, 1.10 - 0.7624, 0.01, 'anticipated guide note duration trimmed to remaining length')

    // Anticipated drum hit at 0.7400s (-22.4ms) MUST fire!
    assert(scheduledDrums.some((d) => d.pitch === 36), 'anticipated Bar 1 drum hit (-22.4ms) must fire')

    // Metronome must NOT fire extra click for 0.71s pre-downbeat beat (only 1 click at Bar 1 0.7624s)
    assert(scheduledClicks.length === 1, `grace window must emit exactly 1 beat-1 click, not pre-downbeat click (got ${scheduledClicks.length})`)

    // 2. Test A-B loop wrap at Verse [15.6137, 16.0] with anticipated note at 15.6046s (-9.1ms)
    engine.pause()
    scheduledNotes.length = 0
    scheduledDrums.length = 0
    scheduledClicks.length = 0
    engine.setMetronome(false)
    engine.setLoop({ startTime: 15.6137, endTime: 16.0 }, true)
    mockAudio.setTime(5.0)
    engine.seek(15.6137)
    await engine.play()
    assert(scheduledNotes.some((n) => n.trackKey === 'distorted_guitar' && n.pitch === 63), 'Verse initial seek catches -9ms note')

    // Clear and advance ctx clock past loop end (span = 0.3863s -> advance +0.42s)
    scheduledNotes.length = 0
    mockAudio.setTime(5.45)
    ePriv.schedulerTick()
    assert(scheduledNotes.some((n) => n.trackKey === 'distorted_guitar' && n.pitch === 63), 'A-B loop wrap catches -9ms anticipated beat-1 note')
    assert(scheduledNotes.some((n) => n.isGuide && n.pitch === 63), 'A-B loop wrap catches -9ms anticipated guide note')

    // 3. Test Steady-Tempo MIDI mode at Bar 1 (0.7624s)
    engine.pause()
    engine.setLoop(null, false)
    engine.setSteadyTempo(true)
    scheduledNotes.length = 0
    scheduledDrums.length = 0
    mockAudio.setTime(10.0)
    engine.seek(0.7624)
    await engine.play()
    assert(scheduledNotes.some((n) => n.trackKey === 'distorted_guitar' && n.pitch === 75), 'steady MIDI mode catches -35ms Bar 1 guitar note')
    assert(scheduledNotes.some((n) => n.isGuide && n.pitch === 75), 'steady MIDI mode catches -22.5ms Bar 1 guide note')
    assert(!scheduledNotes.some((n) => n.pitch === 70), 'steady MIDI mode ignores already-ended note')

    engine.dispose()
  } finally {
    g.window = origWindow
  }
}

async function testMidiBackingLazyLeadOverlay(): Promise<void> {
  const g = globalThis as unknown as {
    window?: Record<string, unknown>
    document?: Record<string, unknown>
    HTMLAudioElement?: unknown
    fetch?: (url: string) => Promise<unknown>
  }
  const origWindow = g.window
  const origDocument = g.document
  const origHTMLAudio = g.HTMLAudioElement
  const origFetch = g.fetch

  interface MockAudioEl {
    src: string
    crossOrigin: string
    preload: string
    preservesPitch: boolean
    paused: boolean
    currentTime: number
    duration: number
    readyState: number
    playbackRate: number
    listeners: Map<string, Set<() => void>>
    addEventListener: (ev: string, cb: () => void) => void
    removeEventListener: (ev: string, cb: () => void) => void
    load: () => void
    play: () => Promise<void>
    pause: () => void
    removeAttribute: (name: string) => void
  }

  const createdEls: MockAudioEl[] = []
  class FakeHTMLAudioElement implements MockAudioEl {
    src = ''
    crossOrigin = ''
    preload = ''
    preservesPitch = false
    paused = true
    currentTime = 0
    duration = 120
    readyState = 0
    playbackRate = 1
    listeners = new Map<string, Set<() => void>>()
    addEventListener(ev: string, cb: () => void) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, new Set())
      this.listeners.get(ev)!.add(cb)
    }
    removeEventListener(ev: string, cb: () => void) {
      this.listeners.get(ev)?.delete(cb)
    }
    load() {
      if (this.src) {
        this.readyState = 2
        queueMicrotask(() => {
          for (const cb of this.listeners.get('loadedmetadata') ?? []) cb()
        })
      }
    }
    async play() { this.paused = false }
    pause() { this.paused = true }
    removeAttribute(name: string) { if (name === 'src') this.src = '' }
  }

  const { ctx } = createMockAudioContext()
  const mockCtx = ctx as unknown as Record<string, unknown>
  mockCtx.createMediaElementSource = () => ({ connect() {}, disconnect() {} })

  const fetchedUrls: string[] = []
  g.HTMLAudioElement = FakeHTMLAudioElement
  g.document = {
    createElement(tag: string) {
      assert(tag === 'audio', `unexpected tag ${tag}`)
      const el = new FakeHTMLAudioElement()
      createdEls.push(el)
      return el
    },
  }
  g.window = {
    AudioContext: function MockAudioCtx() { return ctx },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  }
  g.fetch = async (url: string) => {
    fetchedUrls.push(url)
    return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
  }

  try {
    const engine = new AudioEngine()
    const tm = TimeMapHelper.fromBeats([0, 0.5, 1, 1.5, 2], 0, [4, 4])
    const tracks: MidiTrackData[] = [
      { name: 'melody', program: 52, drum: false, notes: [[0.5, 0.4, 64, 0.85]] },
      { name: 'guitar', program: 29, drum: false, notes: [[0.5, 0.4, 60, 0.8]] },
    ]

    // 1. Load in 'midi_backing' with default leadStemGain = 0 -> ZERO requests to urls.lead!
    engine.setSourceMode('midi_backing')
    await engine.load({
      songId: 's-lead',
      duration: 120,
      urls: { original: '/media/s-lead/original', backing: '/media/s-lead/backing', lead: '/media/s-lead/lead' },
      timeMap: tm,
      melody: [{ t: 0.5, te: 0.9, pitch: 64, tr: 0 }],
      tracks,
      hasFullMidi: true,
    })

    const elCount = () => createdEls.length
    assert(elCount() === 0, `midi_backing with leadStemGain=0 must create 0 <audio> elements (got ${elCount()})`)
    assert(!fetchedUrls.some((u) => u.includes('/lead')), 'midi_backing with leadStemGain=0 must make 0 fetch() calls to lead')
    assert(engine.getState().capabilities.leadLoaded === false, 'leadLoaded stays false when leadStemGain=0')

    // Track leadChannel.setGain calls
    const ePriv = engine as unknown as {
      leadChannel: { setGain: (g: number) => void; isPlaying: boolean }
    }
    const leadGains: number[] = []
    const origSetGain = ePriv.leadChannel.setGain.bind(ePriv.leadChannel)
    ePriv.leadChannel.setGain = (gVal: number) => {
      leadGains.push(gVal)
      origSetGain(gVal)
    }

    // Start playing MIDI backing first
    await engine.play()
    assert(engine.isPlayingFast() === true, 'playing in midi_backing')
    assert(elCount() === 0, 'playing with leadStemGain=0 still does not touch urls.lead')

    const isLeadPlaying = () => ePriv.leadChannel.isPlaying
    const isAudioPaused = () => createdEls[0].paused

    // 2. Raise leadStemGain to 0.7 -> lazily loads urls.lead, sets gain to 0.7, joins playback live!
    engine.setLeadStemGain(0.7)
    await new Promise((r) => setTimeout(r, 20))
    assert(elCount() === 1 && createdEls[0].src === '/media/s-lead/lead', 'raising leadStemGain lazily attaches /media/s-lead/lead')
    assert(engine.getState().capabilities.leadLoaded === true, 'leadLoaded becomes true after lazy load')
    assertClose(leadGains[leadGains.length - 1], 0.7, 1e-6, 'leadChannel gain set to 0.7 in midi_backing')
    assert(isLeadPlaying() === true && isAudioPaused() === false, 'leadChannel joins live playback in midi_backing')

    // 3. Solo a MIDI track -> mutes & stops leadChannel; un-solo -> restores!
    engine.setTrackSolo('guitar')
    assertClose(leadGains[leadGains.length - 1], 0, 1e-6, 'soloing a MIDI track mutes leadChannel')
    assert(isLeadPlaying() === false && isAudioPaused() === true, 'soloing a MIDI track pauses leadChannel')

    engine.setTrackSolo(null)
    assertClose(leadGains[leadGains.length - 1], 0.7, 1e-6, 'clearing solo restores leadChannel gain to 0.7')
    assert(isLeadPlaying() === true && isAudioPaused() === false, 'clearing solo resumes leadChannel')

    // 4. Enable steadyTempo -> mutes & stops leadChannel; disable steadyTempo -> restores!
    engine.setSteadyTempo(true)
    assertClose(leadGains[leadGains.length - 1], 0, 1e-6, 'steadyTempo=true mutes leadChannel')
    assert(isLeadPlaying() === false && isAudioPaused() === true, 'steadyTempo=true pauses leadChannel')

    engine.setSteadyTempo(false)
    assertClose(leadGains[leadGains.length - 1], 0.7, 1e-6, 'steadyTempo=false restores leadChannel gain')
    assert(isLeadPlaying() === true, 'steadyTempo=false resumes leadChannel')

    // 5. Switch to 'midi' (full tracks) -> ALWAYS silences & stops leadChannel; back to 'midi_backing' -> restores!
    engine.setSourceMode('midi')
    assertClose(leadGains[leadGains.length - 1], 0, 1e-6, 'midi full mode always mutes leadChannel')
    assert(isLeadPlaying() === false && isAudioPaused() === true, 'midi full mode stops leadChannel')

    engine.setSourceMode('midi_backing')
    assertClose(leadGains[leadGains.length - 1], 0.7, 1e-6, 'returning to midi_backing restores leadChannel gain')
    assert(isLeadPlaying() === true && isAudioPaused() === false, 'returning to midi_backing resumes leadChannel')

    engine.dispose()
  } finally {
    g.window = origWindow
    g.document = origDocument
    g.HTMLAudioElement = origHTMLAudio
    g.fetch = origFetch
  }
}

async function testSpessaPipelineLatencyCompensation(): Promise<void> {
  const g = globalThis as unknown as {
    Worker?: unknown
    AudioWorkletNode?: unknown
    fetch?: (url: string) => Promise<unknown>
  }
  const origWorker = g.Worker
  const origAWN = g.AudioWorkletNode
  const origFetch = g.fetch

  const timedEvents: Array<{ type: string; ch?: number; note?: number; atMs: number }> = []
  const t0 = performance.now()

  class SpyWorker {
    onmessage: ((ev: { data: unknown }) => void) | null = null
    onerror: ((ev: { message?: string }) => void) | null = null
    postMessage(msg: { type: string; frames?: number; ch?: number; note?: number }) {
      if (msg.type === 'init') {
        queueMicrotask(() => this.onmessage?.({ data: { type: 'ready' } }))
      } else if (msg.type === 'render') {
        const frames = msg.frames ?? 1024
        queueMicrotask(() => this.onmessage?.({ data: { type: 'audio', left: new Float32Array(frames), right: new Float32Array(frames) } }))
      } else if (msg.type === 'noteOn' || msg.type === 'noteOff') {
        timedEvents.push({ type: msg.type, ch: msg.ch, note: msg.note, atMs: performance.now() - t0 })
      }
    }
    terminate() {}
  }

  const { ctx } = createMockAudioContext()
  const mockCtx = ctx as unknown as Record<string, unknown>
  delete mockCtx.audioWorklet
  mockCtx.createScriptProcessor = () => ({ onaudioprocess: null, connect() {}, disconnect() {} })

  g.AudioWorkletNode = undefined
  g.Worker = SpyWorker
  g.fetch = async (url: string) => {
    if (url.includes('GeneralUser-GS.sf2')) {
      return { ok: true, headers: { get: () => null }, body: null, arrayBuffer: async () => new Uint8Array(4096).buffer }
    }
    return { ok: false, status: 404, headers: { get: () => null }, body: null, arrayBuffer: async () => new ArrayBuffer(0) }
  }

  try {
    const inst = await ensureSpessaReady(ctx)
    assert(inst !== null && inst.backend === 'worker', 'worker backend initialized')
    // At 44.1kHz with queue depth 2: (3.5 * 1024) / 44100 ≈ 0.08127s
    const expectedLat = (3.5 * 1024) / 44100
    assertClose(inst.pipelineLatencySec, expectedLat, 1e-4, 'worker pipelineLatencySec matches (2+1.5)*1024/sampleRate')

    const synth = new SynthEngine(ctx)
    synth.setMidiBusGain(0.85)
    synth.configureSpessaTracks([{ name: 'Piano', program: 0, drum: false }])

    // 1. Note scheduled 130ms in the future: with ~81ms compensation, noteOn MUST dispatch ~49ms from now (BEFORE 100ms!)
    timedEvents.length = 0
    const schedWallStart = performance.now() - t0
    synth.scheduleNote({
      trackKey: 'Piano',
      program: 0,
      pitch: 64,
      velocity: 0.8,
      startTime: ctx.currentTime + 0.13,
      duration: 0.12,
    })

    // Immediately after scheduling (t=0): should NOT have fired yet (~49ms wait remaining)
    assert(!timedEvents.some((e) => e.type === 'noteOn' && e.note === 64), 'future note should not fire at 0ms')

    // At +95ms: MUST ALREADY have dispatched noteOn (pre-compensated by ~81ms before the 130ms acoustic target!)
    await new Promise((r) => setTimeout(r, 95))
    const noteOnEv = timedEvents.find((e) => e.type === 'noteOn' && e.note === 64)
    assert(noteOnEv !== undefined, 'noteOn must be pre-dispatched early by pipelineLatencySec before acoustic startTime')
    const dispatchOffsetMs = noteOnEv.atMs - schedWallStart
    assert(
      dispatchOffsetMs >= 25 && dispatchOffsetMs < 95,
      `expected pre-compensated dispatch around ~49ms (got ${dispatchOffsetMs.toFixed(1)}ms)`,
    )

    // 2. Beat-1 note scheduled only 30ms ahead (< pipelineLatencySec): clamps delayOnMs >= 0 and fires immediately!
    timedEvents.length = 0
    synth.scheduleNote({
      trackKey: 'Piano',
      program: 0,
      pitch: 67,
      velocity: 0.85,
      startTime: ctx.currentTime + 0.03,
      duration: 0.12,
    })
    assert(timedEvents.some((e) => e.type === 'noteOn' && e.note === 67), 'Beat-1 note within pipelineLatencySec fires immediately (0ms delay)')

    synth.dispose()
    disposeSpessaForContext(ctx)
  } finally {
    g.Worker = origWorker
    g.AudioWorkletNode = origAWN
    g.fetch = origFetch
  }
}

async function testMidiBackingSingleTimelineLeadMaster(): Promise<void> {
  const g = globalThis as unknown as {
    window?: Record<string, unknown>
    document?: Record<string, unknown>
    HTMLAudioElement?: unknown
    fetch?: (url: string) => Promise<unknown>
  }
  const origWindow = g.window
  const origDocument = g.document
  const origHTMLAudio = g.HTMLAudioElement
  const origFetch = g.fetch

  let leadRateWrites = 0
  let leadSeekWrites = 0
  let mockLeadCurrentTime = 0

  class SpyAudioEl {
    src = ''
    crossOrigin = ''
    preload = ''
    preservesPitch = false
    paused = true
    duration = 120
    readyState = 0
    private _rate = 1.0
    listeners = new Map<string, Set<() => void>>()
    get playbackRate(): number { return this._rate }
    set playbackRate(v: number) {
      leadRateWrites++
      this._rate = v
    }
    get currentTime(): number { return mockLeadCurrentTime }
    set currentTime(v: number) {
      leadSeekWrites++
      mockLeadCurrentTime = v
    }
    addEventListener(ev: string, cb: () => void) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, new Set())
      this.listeners.get(ev)!.add(cb)
    }
    removeEventListener(ev: string, cb: () => void) {
      this.listeners.get(ev)?.delete(cb)
    }
    load() {
      if (this.src) {
        this.readyState = 2
        queueMicrotask(() => {
          for (const cb of this.listeners.get('loadedmetadata') ?? []) cb()
        })
      }
    }
    async play() { this.paused = false }
    pause() { this.paused = true }
    removeAttribute(name: string) { if (name === 'src') this.src = '' }
  }

  const createdEls: SpyAudioEl[] = []
  const mockAudio = createMockAudioContext()
  const { ctx } = mockAudio
  const mockCtx = ctx as unknown as Record<string, unknown>
  mockCtx.createMediaElementSource = () => ({ connect() {}, disconnect() {} })

  g.HTMLAudioElement = SpyAudioEl
  g.document = {
    createElement() {
      const el = new SpyAudioEl()
      createdEls.push(el)
      return el
    },
  }
  g.window = {
    AudioContext: function MockAudioCtx() { return ctx },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  }
  g.fetch = async () => ({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) })

  try {
    const engine = new AudioEngine()
    const tm = TimeMapHelper.fromBeats([0, 0.5, 1, 1.5, 2, 2.5, 3], 0, [4, 4])
    const tracks: MidiTrackData[] = [
      { name: 'guitar', program: 29, drum: false, notes: [[0.5, 0.4, 60, 0.8]] },
    ]

    engine.setSourceMode('midi_backing')
    engine.setLeadStemGain(0.75)
    await engine.load({
      songId: 'single-timeline',
      duration: 120,
      urls: { lead: '/media/single-timeline/lead' },
      timeMap: tm,
      melody: [{ t: 0.5, te: 0.9, pitch: 64, tr: 0 }],
      tracks,
      hasFullMidi: true,
    })

    mockAudio.setTime(1.0)
    mockLeadCurrentTime = 0
    await engine.play()
    // Reset counters after initial startup seek
    leadRateWrites = 0
    leadSeekWrites = 0

    const ePriv = engine as unknown as {
      schedulerTick: () => void
      getPrimaryActiveChannel: () => unknown
      leadChannel: unknown
      synth: { scheduleNote: () => void; scheduleDrum: () => void }
      pll: { rateTrim: number }
    }
    ePriv.synth.scheduleNote = () => {}
    ePriv.synth.scheduleDrum = () => {}
    assert(
      ePriv.getPrimaryActiveChannel() === ePriv.leadChannel,
      'in midi_backing + lead, leadChannel MUST be the single primary active master timeline',
    )

    // Advance past 180ms settle window & simulate realistic lead.mp3 edge stepping slightly ahead (+80ms)
    mockAudio.setTime(1.10)
    mockLeadCurrentTime = 0.10
    ePriv.schedulerTick()

    mockAudio.setTime(1.30)
    mockLeadCurrentTime = 0.38 // +80ms ahead of AudioContext elapsed 0.30s
    ePriv.schedulerTick()

    assert(ePriv.pll.rateTrim > 0, `MIDI/cursor master PLL must track lead.mp3 (expected rateTrim > 0, got ${ePriv.pll.rateTrim})`)
    assert(leadRateWrites === 0, `lead.mp3 playbackRate must NEVER be warped away from 1.0 (got ${leadRateWrites} writes)`)
    assert(leadSeekWrites === 0, `lead.mp3 must NEVER be sought mid-playback (got ${leadSeekWrites} seeks)`)

    // Even under a large +500ms jump (e.g. tab wake), MIDI/cursor resyncs to lead.mp3 WITHOUT seeking/warping lead.mp3!
    mockAudio.setTime(1.60)
    mockLeadCurrentTime = 1.20
    ePriv.schedulerTick()

    assert(leadRateWrites === 0, `lead.mp3 playbackRate must stay 100% untouched even on large drift (got ${leadRateWrites})`)
    assert(leadSeekWrites === 0, `lead.mp3 must stay 100% untouched even on large drift (got ${leadSeekWrites})`)
    assertClose(engine.getPresentationTime(), 1.20, 0.05, 'MIDI/cursor timeline resyncs cleanly to lead.mp3')

    engine.dispose()
  } finally {
    g.window = origWindow
    g.document = origDocument
    g.HTMLAudioElement = origHTMLAudio
    g.fetch = origFetch
  }
}

async function testSoundFontSf3FallbackIdbCacheAndBackgroundPreload(): Promise<void> {
  const g = globalThis as unknown as {
    Worker?: unknown
    AudioWorkletNode?: unknown
    fetch?: (url: string) => Promise<unknown>
    indexedDB?: unknown
  }
  const origWorker = g.Worker
  const origAWN = g.AudioWorkletNode
  const origFetch = g.fetch
  const origIDB = g.indexedDB

  class FastReadyWorker {
    onmessage: ((ev: { data: unknown }) => void) | null = null
    onerror: ((ev: { message?: string }) => void) | null = null
    postMessage(msg: { type: string; frames?: number }) {
      if (msg.type === 'init') {
        queueMicrotask(() => this.onmessage?.({ data: { type: 'ready' } }))
      } else if (msg.type === 'render') {
        const frames = msg.frames ?? 1024
        queueMicrotask(() => this.onmessage?.({ data: { type: 'audio', left: new Float32Array(frames), right: new Float32Array(frames) } }))
      }
    }
    terminate() {}
  }

  // Lightweight in-memory IndexedDB mock to verify plain-HTTP persistent caching cleanly in Node
  const idbStore = new Map<string, ArrayBuffer>()
  const mockIDB = {
    open() {
      const req: Record<string, unknown> = {}
      const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore() {},
        close() {},
        transaction() {
          const tx: Record<string, unknown> = {}
          return {
            objectStore() {
              return {
                get(key: string) {
                  const getReq: Record<string, unknown> = { result: idbStore.get(key) }
                  queueMicrotask(() => {
                    ;(getReq.onsuccess as (() => void) | undefined)?.()
                    ;(tx.oncomplete as (() => void) | undefined)?.()
                  })
                  return getReq
                },
                put(val: ArrayBuffer, key: string) {
                  idbStore.set(key, val)
                  queueMicrotask(() => {
                    ;(tx.oncomplete as (() => void) | undefined)?.()
                  })
                },
              }
            },
            set oncomplete(cb: () => void) { tx.oncomplete = cb },
            set onerror(cb: () => void) { tx.onerror = cb },
            set onabort(cb: () => void) { tx.onabort = cb },
          }
        },
      }
      req.result = db
      queueMicrotask(() => {
        ;(req.onsuccess as (() => void) | undefined)?.()
      })
      return req
    },
  }

  try {
    assert(SOUNDFONT_URL === '/media/soundfonts/GeneralUser-GS.sf3', 'SOUNDFONT_URL must default to .sf3')
    assert(SOUNDFONT_FALLBACK_URL === '/media/soundfonts/GeneralUser-GS.sf2', 'SOUNDFONT_FALLBACK_URL must be .sf2')

    const { ctx } = createMockAudioContext()
    const mockCtx = ctx as unknown as Record<string, unknown>
    delete mockCtx.audioWorklet
    mockCtx.createScriptProcessor = () => ({ onaudioprocess: null, connect() {}, disconnect() {} })

    g.AudioWorkletNode = undefined
    g.Worker = FastReadyWorker
    g.indexedDB = mockIDB

    // 0. cacheOnly preload on cold cache (empty IDB & RAM) MUST make 0 network fetches!
    clearSoundFontCacheForTest()
    idbStore.clear()
    const coldFetched: string[] = []
    g.fetch = async (url: string) => {
      coldFetched.push(url)
      return { ok: false, status: 404, headers: { get: () => null }, body: null, arrayBuffer: async () => new ArrayBuffer(0) }
    }
    const coldCacheHit = await preloadSoundFontInBackground({ cacheOnly: true })
    assert(coldCacheHit === false, 'cacheOnly preload returns false when IDB is empty')
    assert(coldFetched.length === 0, `cacheOnly preload must make 0 network fetches on miss (got ${coldFetched.length})`)

    // 1. Background preload + mid-flight deduplication with ensureSpessaReady()
    clearSoundFontCacheForTest()
    idbStore.clear()
    const fetchedUrls: string[] = []
    let releaseSf3!: () => void
    const sf3Gate = new Promise<void>((r) => { releaseSf3 = r })

    g.fetch = async (url: string) => {
      fetchedUrls.push(url)
      if (url === SOUNDFONT_URL) {
        await sf3Gate
        return {
          ok: true,
          headers: { get: () => null },
          body: null,
          arrayBuffer: async () => new Uint8Array(4096).buffer,
        }
      }
      return { ok: false, status: 404, headers: { get: () => null }, body: null, arrayBuffer: async () => new ArrayBuffer(0) }
    }

    const stateEvents: string[] = []
    const unsubState = subscribeSpessaState((st) => stateEvents.push(st))
    const preloadP = preloadSoundFontInBackground()
    // Allow microtasks to advance past IDB miss into network fetch
    await new Promise((r) => setTimeout(r, 10))
    assert(stateEvents.length === 0 && getSpessaState(ctx).state !== 'loading', 'background preload must NOT flip spessaState to loading')
    unsubState()

    // User clicks MIDI mid-preload -> attaches to in-flight fetch (ZERO duplicate requests!)
    const readyP = ensureSpessaReady(ctx)
    releaseSf3()
    const [preOk, inst] = await Promise.all([preloadP, readyP])
    assert(preOk === true && inst !== null, 'deduped preload + ensureSpessaReady both succeed')
    assert(
      fetchedUrls.filter((u) => u === SOUNDFONT_URL).length === 1,
      `expected exactly 1 .sf3 fetch (got ${fetchedUrls.length}: ${fetchedUrls.join(', ')})`,
    )
    // Wait a tick for async IDB put to settle
    await new Promise((r) => setTimeout(r, 10))
    assert(idbStore.has(SOUNDFONT_URL), 'loaded .sf3 must be persisted into IndexedDB')
    disposeSpessaForContext(ctx)

    // 2. Simulated page reload (RAM cleared, IDB populated) -> cacheOnly & regular preload BOTH hit IDB with 0 network fetches!
    clearSoundFontCacheForTest()
    fetchedUrls.length = 0
    const cacheOnlyReloadOk = await preloadSoundFontInBackground({ cacheOnly: true })
    assert(cacheOnlyReloadOk === true, 'cacheOnly preload hits IndexedDB cache')
    assert(fetchedUrls.length === 0, `cacheOnly IndexedDB hit must make 0 network fetches (got ${fetchedUrls.length})`)
    clearSoundFontCacheForTest()
    const reloadOk = await preloadSoundFontInBackground()
    assert(reloadOk === true, 'reload hits IndexedDB cache')
    assert(fetchedUrls.length === 0, `IndexedDB hit must make 0 network fetches (got ${fetchedUrls.length})`)

    // 3. Automatic .sf3 (404) -> .sf2 fallback when IDB is empty
    clearSoundFontCacheForTest()
    idbStore.clear()
    fetchedUrls.length = 0
    g.fetch = async (url: string) => {
      fetchedUrls.push(url)
      if (url === SOUNDFONT_FALLBACK_URL) {
        return {
          ok: true,
          headers: { get: () => null },
          body: null,
          arrayBuffer: async () => new Uint8Array(4096).buffer,
        }
      }
      return { ok: false, status: 404, headers: { get: () => null }, body: null, arrayBuffer: async () => new ArrayBuffer(0) }
    }
    const fbOk = await preloadSoundFontInBackground()
    assert(fbOk === true, '.sf3 404 must seamlessly fall back to .sf2')
    assert(
      fetchedUrls[0] === SOUNDFONT_URL && fetchedUrls[1] === SOUNDFONT_FALLBACK_URL,
      `expected .sf3 then .sf2 fallback (got ${fetchedUrls.join(' -> ')})`,
    )
  } finally {
    clearSoundFontCacheForTest()
    g.Worker = origWorker
    g.AudioWorkletNode = origAWN
    g.fetch = origFetch
    g.indexedDB = origIDB
  }
}

function testMidSongKeySegmentsAndWrittenKeyChanges(): void {
  const barTick = 16 * 120 // 1920 PPQ per 4/4 bar
  const scoreDto: ScoreModelDTO = {
    bar0: 0,
    bar1: 158,
    bpm: 120,
    key: 'C',
    meter: [4, 4],
    beats: [0, 0.5, 1.0, 1.5],
    firstDownbeatIndex: 0,
    melody: [{ id: 'm1', s: 0, d: 4, p: 60, tr: 0, t: 0, te: 0.5 }],
    chords: [],
    sections: [],
    keySegments: [
      { tick: -480, key: 'C:major' },
      { tick: 41 * barTick, key: 'A:major' },
      { tick: 55 * barTick, key: 'F#:major' }, // 2-bar flicker (<4 bars) -> MUST be filtered out!
      { tick: 57 * barTick, key: 'C:major' },
      { tick: 126 * barTick, key: 'Bb:major' },
    ],
  }
  const prepared = prepareScore(scoreDto, { id: 'ghost', title: 'Ghost of a smile', artist: 'EGOIST' })
  assert(
    prepared.keySegments.map((s) => `${s.bar}:${s.key}`).join(',') === '0:C:major,41:A:major,57:C:major,126:Bb:major',
    `expected <4-bar flicker filtered out (got ${prepared.keySegments.map((s) => `${s.bar}:${s.key}`).join(',')})`,
  )

  const concertChanges = resolveWrittenKeyChanges(prepared.keySegments, prepared.key, 0, prepared.bar0, prepared.bar1)
  assert(
    concertChanges.map((c) => `${c.bar}:${c.name}(${c.fifths})`).join(',') === '0:C(0),41:A(3),57:C(0),126:Bb(-2)',
    `unexpected concert key changes: ${JSON.stringify(concertChanges)}`,
  )
  assert(keyAtBar(concertChanges, 0)?.name === 'C', 'bar 0 is C')
  assert(keyAtBar(concertChanges, 40)?.name === 'C', 'bar 40 is C')
  assert(keyAtBar(concertChanges, 41)?.name === 'A', 'bar 41 modulates to A')
  assert(keyAtBar(concertChanges, 57)?.name === 'C', 'bar 57 returns to C')
  assert(keyAtBar(concertChanges, 126)?.name === 'Bb', 'bar 126 modulates to Bb')

  // Alto Eb (+9 semitones) on Last Song (E -> F): E(+9)=Db(-5), F(+9)=D(+2)
  const lastSongSegs = [
    { bar: 0, tick: -480, s: -4, key: 'E:major' },
    { bar: 79, tick: 150720, s: 1256, key: 'F:major' },
  ]
  const altoChanges = resolveWrittenKeyChanges(lastSongSegs, 'E', 9, 0, 94)
  assert(
    altoChanges.map((c) => `${c.bar}:${c.name}(${c.fifths})`).join(',') === '0:Db(-5),79:D(2)',
    `Alto Eb (+9) on E->F must give Db(-5)->D(+2), got ${JSON.stringify(altoChanges)}`,
  )

  // Coalesce consecutive relative major/minor with identical fifths (D:major +2 <-> B:minor +2)
  const relMinorSegs = [
    { bar: 0, tick: 0, s: 0, key: 'D:major' },
    { bar: 16, tick: 16 * barTick, s: 16 * 16, key: 'B:minor' },
    { bar: 32, tick: 32 * barTick, s: 32 * 16, key: 'E:major' },
  ]
  const coalesced = resolveWrittenKeyChanges(relMinorSegs, 'D', 0, 0, 48)
  assert(
    coalesced.length === 2 && coalesced[0].fifths === 2 && coalesced[1].bar === 32 && coalesced[1].fifths === 4,
    `D:major -> B:minor must coalesce (same fifths=+2), got ${JSON.stringify(coalesced)}`,
  )

  // Empty keySegments synthesizes opening fallback segment
  const emptyPrepared = prepareScore(
    { ...scoreDto, key: 'G Major', keySegments: undefined },
    { id: 'single', title: 'Single Key', artist: 'Test' },
  )
  assert(
    emptyPrepared.keySegments.length === 1 && emptyPrepared.keySegments[0].bar === 0 && emptyPrepared.keySegments[0].key === 'G Major',
    'empty keySegments must synthesize fallback opening segment',
  )
}

function testMusicXmlMidSongKeyChangeDoubleBarlineAndAccidentals(): void {
  // 8-bar 4/4 score: bars 0..3 in E major (+4), bars 4..7 in F major (-1)
  // Bars 4..5 play full F major scale: F4(65), G4(67), A4(69), Bb4(70), C5(72), D5(74), E5(76), F5(77)
  const fMajorScale = [65, 67, 69, 70, 72, 74, 76, 77]
  const melody = [
    { id: 'e1', s: 0, d: 4, p: 64, tr: 0 as const, t: 0, te: 0.5 }, // E4 in bar 0
    { id: 'e2', s: 4, d: 4, p: 68, tr: 0 as const, t: 0.5, te: 1.0 }, // G#4 in bar 0 (diatonic in E major)
    ...fMajorScale.map((p, idx) => ({
      id: `f${idx}`,
      s: 4 * 16 + idx * 4,
      d: 4,
      p,
      tr: 0 as const,
      t: 8 + idx * 0.5,
      te: 8.5 + idx * 0.5,
    })),
  ]
  const chords = [
    { s: 0, l: 'E' },
    { s: 4 * 16, l: 'F' },
    { s: 5 * 16, l: 'Bb' },
  ]

  const withMod = buildMusicXMLWithMeta(melody, {
    semis: 0,
    fifths: 4,
    keyChanges: [
      { bar: 0, fifths: 4 },
      { bar: 4, fifths: -1 },
    ],
    bar0: 0,
    bar1: 8,
    meter: [4, 4],
    chords,
  })
  const withoutMod = buildMusicXMLWithMeta(melody, {
    semis: 0,
    fifths: 4,
    bar0: 0,
    bar1: 8,
    meter: [4, 4],
    chords,
  })

  // Measure m3 (right before bar 4 modulation) MUST end with Elaine Gould light-light double barline
  const m3Match = withMod.xml.match(/<measure[^>]*id="m3"[^>]*>([\s\S]*?)<\/measure>/)
  assert(
    Boolean(m3Match && m3Match[1].endsWith('<barline location="right"><bar-style>light-light</bar-style></barline>')),
    'measure before key change (m3) must end with light-light double barline',
  )
  // Measure m4 MUST start with <attributes><key><fifths>-1</fifths></key></attributes>
  const m4Match = withMod.xml.match(/<measure[^>]*id="m4"[^>]*>([\s\S]*?)<\/measure>/)
  assert(
    Boolean(m4Match && m4Match[1].startsWith('<attributes><key><fifths>-1</fifths></key></attributes>')),
    'modulation measure (m4) must emit mid-song <attributes><key><fifths>-1</fifths></key></attributes>',
  )

  // Count accidentals in modulated section (m4 + m5): 0 with key change vs >=5 without!
  const countModAccids = (xml: string): number => {
    const m4 = xml.match(/<measure[^>]*id="m4"[^>]*>([\s\S]*?)<\/measure>/)?.[1] ?? ''
    const m5 = xml.match(/<measure[^>]*id="m5"[^>]*>([\s\S]*?)<\/measure>/)?.[1] ?? ''
    return ((m4 + m5).match(/<accidental>/g) ?? []).length
  }
  const accWith = countModAccids(withMod.xml)
  const accWithout = countModAccids(withoutMod.xml)
  assert(accWith === 0, `F major scale after E->F key change must emit 0 accidentals (got ${accWith})`)
  assert(accWithout >= 5, `same scale without key change emits >=5 accidentals (got ${accWithout})`)

  // Backward compatibility: without keyChanges, zero double barlines and exactly 1 <key>
  assert(!withoutMod.xml.includes('light-light'), 'omitting keyChanges must not emit double barline')
  assert((withoutMod.xml.match(/<key>/g) ?? []).length === 1, 'omitting keyChanges emits only opening <key>')
}

async function testSignalsmithWorkletOptionsAndRapidUpgradeResume(): Promise<void> {
  const g = globalThis as unknown as {
    window?: Record<string, unknown>
    document?: Record<string, unknown>
    HTMLAudioElement?: unknown
    AudioWorkletNode?: unknown
    fetch?: (url: string) => Promise<unknown>
  }
  const origWindow = g.window
  const origDocument = g.document
  const origHTMLAudio = g.HTMLAudioElement
  const origAWN = g.AudioWorkletNode
  const origFetch = g.fetch

  // 1. Verify StretchAudioChannel creates SignalsmithStretch with numberOfInputs: 1 (NEVER 0!) and attaches onprocessorerror
  const recordedWorkletOpts: Array<Record<string, unknown>> = []
  let capturedNode: { onprocessorerror?: unknown } | null = null

  class FakeAudioWorkletNode {
    port: {
      onmessage: ((ev: { data: unknown }) => void) | null
      postMessage: (data: unknown[]) => void
    }
    onprocessorerror: unknown = null
    constructor(_ctx: unknown, _name: string, opts?: Record<string, unknown>) {
      recordedWorkletOpts.push(opts ?? {})
      capturedNode = this
      this.port = {
        onmessage: null,
        postMessage: (data: unknown[]) => {
          const id = data[0]
          const method = data[1]
          queueMicrotask(() => {
            this.port.onmessage?.({ data: [id, method === 'latency' ? 0.08 : undefined] })
          })
        },
      }
      queueMicrotask(() => {
        this.port.onmessage?.({
          data: [
            'ready',
            { configure: 1, latency: 0, addBuffers: 1, dropBuffers: 1, schedule: 2, stop: 1, start: 5 },
          ],
        })
      })
    }
    connect() {}
    disconnect() {}
  }

  const { ctx } = createMockAudioContext()
  const mockCtx = ctx as unknown as Record<string, unknown>
  mockCtx.audioWorklet = { addModule: async () => {} }
  mockCtx.createMediaElementSource = () => ({ connect() {}, disconnect() {} })

  g.AudioWorkletNode = FakeAudioWorkletNode
  try {
    const ch = new StretchAudioChannel(ctx, ctx.destination, 1.0)
    const dummyBuf = ctx.createBuffer(2, 44100, 44100)
    const mode = await ch.setAsset({ buffer: dummyBuf, duration: 1.0 })
    assert(mode === 'worklet', `expected worklet mode (got ${mode})`)
    assert(recordedWorkletOpts.length === 1, 'created exactly 1 AudioWorkletNode')
    assert(
      recordedWorkletOpts[0].numberOfInputs === 1,
      `SignalsmithStretch MUST use numberOfInputs: 1 (got ${String(recordedWorkletOpts[0].numberOfInputs)})`,
    )
    assert(
      typeof (capturedNode as { onprocessorerror?: unknown } | null)?.onprocessorerror === 'function',
      'StretchAudioChannel must attach onprocessorerror handler so crashes are never silent',
    )
    ch.dispose()

    // 2. Verify rapid setTranspose(+1 -> +2) and setRate(0.8 -> 0.7) while playing preserve playing=true with latest params!
    class SimpleAudioEl {
      src = ''
      crossOrigin = ''
      preload = ''
      preservesPitch = false
      paused = true
      currentTime = 0
      duration = 120
      readyState = 0
      playbackRate = 1
      listeners = new Map<string, Set<() => void>>()
      addEventListener(ev: string, cb: () => void) {
        if (!this.listeners.has(ev)) this.listeners.set(ev, new Set())
        this.listeners.get(ev)!.add(cb)
      }
      removeEventListener(ev: string, cb: () => void) { this.listeners.get(ev)?.delete(cb) }
      load() {
        if (this.src) {
          this.readyState = 2
          queueMicrotask(() => { for (const cb of this.listeners.get('loadedmetadata') ?? []) cb() })
        }
      }
      async play() { this.paused = false }
      pause() { this.paused = true }
      removeAttribute(name: string) { if (name === 'src') this.src = '' }
    }

    g.HTMLAudioElement = SimpleAudioEl
    g.document = { createElement: () => new SimpleAudioEl() }
    g.window = {
      AudioContext: function MockAudioCtx() { return ctx },
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    }

    const tm = TimeMapHelper.fromBeats([0, 0.5, 1, 1.5, 2], 0, [4, 4])

    // Case A: Rapid setTranspose(+1) -> setTranspose(+2) -> setTranspose(0) while playing
    // MUST stream live via MediaElementAudioSourceNode -> SignalsmithStretch(live input) with ZERO full-file fetch!
    {
      const engine = new AudioEngine()
      await engine.load({
        songId: 'rapid-tr',
        duration: 120,
        urls: { original: '/media/rapid-tr/original' },
        timeMap: tm,
      })
      const ePriv = engine as unknown as {
        fetchAndDecodeAudioBuffer: (url: string, c: AudioContext) => Promise<AudioBuffer | null>
        originalChannel: {
          livePitchShiftSemitones: number
          isUsingWorklet: boolean
          latencySeconds: number
          getMediaCurrentTime: () => number | null
          mediaEl: { currentTime: number; playbackRate: number } | null
        }
      }
      let decodeCalls = 0
      ePriv.fetchAndDecodeAudioBuffer = async () => {
        decodeCalls++
        return dummyBuf
      }

      await engine.play()
      assert(engine.isPlayingFast() === true, 'playing before transpose')

      // Rapid clicks +1 then +2 while playing: never pauses, 0 full-file decodes, applies latest +2!
      engine.setTranspose(1)
      engine.setTranspose(2)
      await new Promise((r) => setTimeout(r, 30))

      assert(decodeCalls === 0, `live streaming transpose must make 0 full-file decode calls (got ${decodeCalls})`)
      assert(engine.isPlayingFast() === true, 'rapid +1 -> +2 keeps streaming playback uninterrupted!')
      assert(engine.getState().transpose === 2, 'transpose reflects latest +2')
      assert(ePriv.originalChannel.isUsingWorklet === true, 'live-input Worklet engaged for transpose=+2')
      assert(ePriv.originalChannel.livePitchShiftSemitones === 2, 'live Worklet pitch shift reflects latest +2')
      assert(engine.getState().capabilities.usingStretchWorklet === true, 'capabilities.usingStretchWorklet is true while live shifting')
      assert(engine.getState().capabilities.timeStretchMode === 'media-preserves-pitch', 'timeStretchMode stays media-preserves-pitch (HTTP 206 streaming)')

      // Verify getMediaCurrentTime subtracts Worklet latency (0.08s in mock) so cursor stays phase-locked!
      if (ePriv.originalChannel.mediaEl) {
        ePriv.originalChannel.mediaEl.currentTime = 10.0
        ePriv.originalChannel.mediaEl.playbackRate = 1.0
        const compensated = ePriv.originalChannel.getMediaCurrentTime()
        assertClose(compensated ?? 0, 9.92, 0.005, 'getMediaCurrentTime subtracts 80ms live Worklet latency')
      }

      // Returning to transpose=0 cleanly bypasses Worklet (0 latency, 0 CPU)
      engine.setTranspose(0)
      await new Promise((r) => setTimeout(r, 15))
      assert(!ePriv.originalChannel.isUsingWorklet, 'transpose=0 cleanly bypasses live Worklet')
      assert(!engine.getState().capabilities.usingStretchWorklet, 'capabilities.usingStretchWorklet returns false at transpose=0')
      engine.dispose()
    }

    // Case B: Rapid setRate(0.8) -> setRate(0.7) with transpose===0 while playing on Secure Context
    // MUST stay on instant native HTTP 206 streaming HTMLAudioElement (0 Worklet decode calls!)
    {
      const rateAudioEls: SimpleAudioEl[] = []
      g.document = {
        createElement: () => {
          const el = new SimpleAudioEl()
          rateAudioEls.push(el)
          return el
        },
      }
      const engine = new AudioEngine()
      await engine.load({
        songId: 'rapid-rate',
        duration: 120,
        urls: { original: '/media/rapid-rate/original' },
        timeMap: tm,
      })
      const ePriv = engine as unknown as {
        fetchAndDecodeAudioBuffer: (url: string, c: AudioContext) => Promise<AudioBuffer | null>
      }
      let decodeCalls = 0
      ePriv.fetchAndDecodeAudioBuffer = async () => {
        decodeCalls++
        return dummyBuf
      }

      await engine.play()
      assert(engine.isPlayingFast() === true, 'playing before rate change')

      // Rapid speed clicks 80% -> 70% at transpose=0: instant native preservesPitch streaming, ZERO full-file decode!
      engine.setRate(0.8)
      engine.setRate(0.7)
      await new Promise((r) => setTimeout(r, 20))

      assert(decodeCalls === 0, `rate change at transpose=0 must trigger 0 full-file decode calls (got ${decodeCalls})`)
      assert(engine.isPlayingFast() === true, 'rapid 0.8 -> 0.7 stays continuously playing with zero pause')
      assertClose(engine.getState().rate, 0.7, 1e-6, 'rate reflects latest 0.7')
      assert(engine.getState().capabilities.usingStretchWorklet === false, 'transpose=0 speed change stays on native HTTP 206 streaming (not Worklet)')
      assert(engine.getState().capabilities.timeStretchMode === 'media-preserves-pitch', 'timeStretchMode stays media-preserves-pitch')
      assert(rateAudioEls.length === 1 && rateAudioEls[0].preservesPitch === true, 'native HTMLAudioElement keeps preservesPitch=true')
      assertClose(rateAudioEls[0].playbackRate, 0.7, 1e-6, 'native HTMLAudioElement playbackRate updated live to 0.7')

      // Verify streaming buffering state: waiting -> buffering=true (holds clock), canplay/playing -> buffering=false!
      assert(engine.getState().buffering === false, 'buffering starts false')
      for (const cb of rateAudioEls[0].listeners.get('waiting') ?? []) cb()
      assert(engine.getState().buffering === true, 'waiting event sets buffering=true')
      for (const cb of rateAudioEls[0].listeners.get('canplay') ?? []) cb()
      assert(engine.getState().buffering === false, 'canplay event clears buffering=false immediately')

      engine.dispose()
    }
  } finally {
    g.window = origWindow
    g.document = origDocument
    g.HTMLAudioElement = origHTMLAudio
    g.AudioWorkletNode = origAWN
    g.fetch = origFetch
  }
}

// ============================================================================
// 5. NoteJudge: Standby Mode, Fair Start, Octave Tolerance, Viable Take & Best Take
// ============================================================================
function makeSampleNotes(count: number, stepSec = 1.0, tr: 0 | 1 = 0): ExpectedNote[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `n${i}`,
    t: 1.0 + i * stepSec,
    te: 1.0 + i * stepSec + 0.6,
    pitch: 60 + (i % 8),
    s: i * 8, // 2 notes per 4/4 bar (ticksPerBar = 16)
    d: 6,
    tr,
  }))
}

function testStandbyJudgeZeroMisses(): void {
  const judge = new NoteJudge(makeSampleNotes(20, 1.0))
  assert(judge.isStandby() === true && judge.isEnabled() === false, 'NoteJudge must default to Standby mode')

  for (let t = 0; t <= 25; t += 0.1) {
    const res = judge.advance(t)
    assert(res.newlyJudged.length === 0, 'Standby advance must emit 0 misses')
    assert(res.waitingNote === null, 'Standby advance must never freeze in wait mode')
  }

  const stats = judge.getStats()
  assert(stats.standby === true && stats.enabled === false, 'stats reflect Standby')
  assert(stats.miss === 0 && stats.totalJudged === 0, 'Standby has 0 misses & 0 totalJudged')
  assert(stats.userPlayedNotes === 0 && stats.isViableTake === false, 'Standby is never a viable take')
}

function testFairScoringStartNoIntroMisses(): void {
  const notes = makeSampleNotes(20, 1.0) // notes at t = 1, 2, ..., 20
  const judge = new NoteJudge(notes)

  // Listen through intro bars (t = 0 .. 9.8s) in Standby
  for (let t = 0; t <= 9.8; t += 0.2) {
    judge.advance(t)
  }
  assert(judge.getStats().miss === 0, 'intro listening has 0 misses')

  // First real Note-On arrives at t = 10.0 (matching n9, pitch = 60 + 1 = 61)
  const hitRes = judge.onNoteOn(makeNoteOn(notes[9].pitch, 10.01))
  assert(judge.isEnabled() === true, 'first real Note-On auto-activates judge')
  assert(hitRes !== null && hitRes.verdict === 'hit' && hitRes.noteId === 'n9', 'first note matched as hit')

  // Advancing past 10.2s must NOT retroactively mark intro notes n0..n8 as miss!
  const adv1 = judge.advance(10.3)
  assert(adv1.newlyJudged.length === 0 && judge.getStats().miss === 0, 'Fair Start must produce 0 intro misses!')

  // Skipping n10 (t=11.0) AFTER user started playing DOES count as miss
  const adv2 = judge.advance(11.3)
  assert(adv2.newlyJudged.length === 1 && adv2.newlyJudged[0].verdict === 'miss', 'post-start skipped note is miss')
  assert(judge.getStats().miss === 1, 'exactly 1 miss after starting')
  assert(judge.getStats().userPlayedNotes === 1, 'miss must NOT increment userPlayedNotes')
}

function testOctaveTolerantInstrumentalAndVocal(): void {
  const notes: ExpectedNote[] = [
    { id: 'inst1', t: 1.0, te: 1.5, pitch: 64, s: 0, d: 4, tr: 1 },  // instrumental
    { id: 'inst2', t: 2.0, te: 2.5, pitch: 64, s: 8, d: 4, tr: 1 },  // instrumental (-12st)
    { id: 'inst3', t: 3.0, te: 3.5, pitch: 64, s: 16, d: 4, tr: 1 }, // instrumental (+24st -> wrong)
    { id: 'voc1', t: 4.0, te: 4.5, pitch: 64, s: 24, d: 4, tr: 0 },  // vocal (+12st -> wrong unless allowOctaveError)
  ]
  const judge = new NoteJudge(notes, { enabled: true })

  // Instrumental +12st -> soft hit preserving combo!
  const r1 = judge.onNoteOn(makeNoteOn(76, 1.01))
  assert(r1?.verdict === 'hit' && r1.octaveShifted === true, 'tr===1 +12st should be soft hit')
  assert(judge.getStats().combo === 1, 'octave-tolerant hit preserves combo')

  // Instrumental -12st slightly late (70ms) -> 'late' preserving combo!
  const r2 = judge.onNoteOn(makeNoteOn(52, 2.07))
  assert(r2?.verdict === 'late' && r2.octaveShifted === true, 'tr===1 -12st late should be late soft hit')
  assert(judge.getStats().combo === 2, 'combo preserved at 2')
  assert(judge.getStats().octaveTolerantHits === 2, 'octaveTolerantHits tracks rescued notes')

  // Instrumental +24st (2 octaves off) -> wrong
  const r3 = judge.onNoteOn(makeNoteOn(88, 3.0))
  assert(r3?.verdict === 'wrong', 'tr===1 +24st should still be wrong when allowOctaveError=false')

  // Vocal +12st with allowOctaveError=false -> wrong
  const r4 = judge.onNoteOn(makeNoteOn(76, 4.0))
  assert(r4?.verdict === 'wrong', 'vocal +12st is wrong when allowOctaveError=false')

  // Vocal +12st with allowOctaveError=true -> hit!
  const judgeGlobal = new NoteJudge([notes[3]], { enabled: true, allowOctaveError: true })
  const r5 = judgeGlobal.onNoteOn(makeNoteOn(76, 4.01))
  assert(r5?.verdict === 'hit' && r5.octaveShifted === true, 'allowOctaveError=true accepts vocal +12st')
}

function testMinimumViableTakeAndBestTake(): void {
  const notes = makeSampleNotes(12, 1.2) // 12 notes spanning 13.2s across 6 bars (s = 0..88)
  const judge = new NoteJudge(notes, { ticksPerBar: 16 })

  // Pass 1: too short (only 6 notes, ~6s) -> NOT viable
  for (let i = 0; i < 6; i++) {
    judge.onNoteOn(makeNoteOn(notes[i].pitch, notes[i].t))
    judge.advance(notes[i].t + 0.5)
  }
  const sShort = judge.getStats()
  assert(sShort.userPlayedNotes === 6, '6 user notes played')
  assert(sShort.isViableTake === false, '6 notes / <10s must NOT be viable')
  assert(judge.snapshotBestTake() === null, 'non-viable take must NOT be stored as bestTake')

  // Pass 2 (loop pass A): 10 notes over 11.5s, 8 hits + 2 wrongs (~80% accuracy) -> VIABLE!
  judge.resetLoopMarks(false)
  for (let i = 0; i < 10; i++) {
    const pitch = i < 8 ? notes[i].pitch : notes[i].pitch + 1
    judge.onNoteOn(makeNoteOn(pitch, notes[i].t))
    judge.advance(notes[i].t + 0.6)
  }
  // Simulate pause + seek: must NOT inflate activePlaySec
  judge.notifyPaused()
  const activeBeforePause = judge.getStats().activePlaySec
  judge.seekTo(notes[9].t + 30.0)
  judge.advance(notes[9].t + 30.0)
  assertClose(judge.getStats().activePlaySec, activeBeforePause, 1e-6, 'pause/seek jump must not inflate activePlaySec')

  const sPassA = judge.getStats()
  assert(sPassA.userPlayedNotes === 10, 'pass A played 10 notes')
  assert(sPassA.activePlaySec >= 10, `pass A activePlaySec >= 10 (got ${sPassA.activePlaySec})`)
  assert(sPassA.coveredBars >= 5, `pass A coveredBars >= 4 (got ${sPassA.coveredBars})`)
  assert(sPassA.coverageRatio >= 0.8, `pass A coverageRatio >= 0.4 (got ${sPassA.coverageRatio})`)
  assert(sPassA.isViableTake === true, 'pass A must be viable')

  // Loop wrap auto-snapshots Pass A into bestTake!
  judge.resetLoopMarks(false)
  const bestAfterA = judge.getBestTake()
  assert(bestAfterA !== null && Math.abs(bestAfterA.stats.accuracy - 0.8) < 0.01, 'Pass A saved as bestTake')

  // Pass 3 (loop pass B): 10 notes over 11.5s, 10/10 hits (100% accuracy) -> beats Pass A!
  for (let i = 0; i < 10; i++) {
    judge.onNoteOn(makeNoteOn(notes[i].pitch, notes[i].t))
    judge.advance(notes[i].t + 0.6)
  }
  const bestAfterB = judge.snapshotBestTake()
  assert(bestAfterB !== null && Math.abs(bestAfterB.stats.accuracy - 1.0) < 0.01, 'Pass B (100%) beats Pass A (80%)')

  // Pass 4 (loop pass C): 10 notes, 50% accuracy -> bestTake stays Pass B (100%)!
  judge.resetLoopMarks(false)
  for (let i = 0; i < 10; i++) {
    const pitch = i < 5 ? notes[i].pitch : notes[i].pitch + 1
    judge.onNoteOn(makeNoteOn(pitch, notes[i].t))
    judge.advance(notes[i].t + 0.6)
  }
  const passCPayload = judge.getSessionPayload()
  const bestAfterC = judge.snapshotBestTake()
  assert(bestAfterC !== null && Math.abs(bestAfterC.stats.accuracy - 1.0) < 0.01, 'bestTake preserves 100% Pass B')
  assert(compareTakes(bestAfterC, passCPayload) > 0, 'compareTakes ranks 100% pass above 50% pass')
}

// ============================================================================
// 6. MidiInputManager: EWI Soft Transpose & LAN HTTP isSecureContext Distinction
// ============================================================================
async function testMidiSoftTransposeAndSecureContext(): Promise<void> {
  const g = globalThis as unknown as { window?: { isSecureContext?: boolean } }
  const origWindow = g.window
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

  const setMockNavigator = (val: unknown) => {
    Object.defineProperty(globalThis, 'navigator', {
      value: val,
      configurable: true,
      writable: true,
    })
  }

  try {
    // Case A: EWI Soft Transpose (Alto Eb -9, Tenor Bb -14)
    g.window = { isSecureContext: true }
    const midi = new MidiInputManager(
      () => ({}) as AudioContext,
      () => ({
        playing: true,
        waiting: false,
        sourceTime: 2.0,
        contextTime: 2.0,
        rate: 1.0,
        outputLatencySec: 0,
        startCtxTime: 0,
        startSourceTime: 0,
      }),
    )

    const received: MidiNoteOnEvent[] = []
    midi.onEvent((ev) => {
      if (ev.type === 'noteon') received.push(ev)
    })

    // Alto Eb chart on Concert C EWI: finger written C5 (72) -> concert Eb4 (63)
    midi.setSoftTranspose(-9)
    assert(midi.getSoftTranspose() === -9, 'softTransposeSemis should be -9')
    midi.injectNoteOn(72, 0.9)
    assert(received.length === 1, 'noteon emitted')
    assert(received[0].rawPitch === 72, 'rawPitch preserved as 72')
    assert(received[0].pitch === 63, 'Alto Eb soft transpose maps 72 -> 63 (concert Eb4)')

    // Tenor Bb chart on Concert C EWI: finger written C5 (72) -> concert Bb3 (58)
    midi.setConfig({ softTransposeSemis: -14 })
    midi.injectNoteOn(72, 0.9)
    assert(received[1].rawPitch === 72 && received[1].pitch === 58, 'Tenor Bb soft transpose maps 72 -> 58')
    midi.dispose()

    // Case B: LAN HTTP (`window.isSecureContext === false`)
    g.window = { isSecureContext: false }
    setMockNavigator({})
    const lanMidi = new MidiInputManager(() => ({}) as AudioContext)
    const lanStatus = await lanMidi.requestAccess()
    assert(lanStatus.isSecureContext === false, 'LAN HTTP sets isSecureContext=false')
    assert(lanStatus.insecureContextBlocked === true, 'LAN HTTP sets insecureContextBlocked=true')
    assert(
      lanStatus.error === '局域网 HTTP 受限：浏览器仅在 localhost 或 HTTPS 下开放 Web MIDI',
      `unexpected LAN HTTP error: ${lanStatus.error}`,
    )
    lanMidi.dispose()

    // Case C: Secure Context (`window.isSecureContext === true`) but unsupported browser
    g.window = { isSecureContext: true }
    setMockNavigator({})
    const unsupMidi = new MidiInputManager(() => ({}) as AudioContext)
    const unsupStatus = await unsupMidi.requestAccess()
    assert(unsupStatus.isSecureContext === true, 'Secure context sets isSecureContext=true')
    assert(unsupStatus.insecureContextBlocked === false, 'Not blocked by insecure context')
    assert(
      Boolean(unsupStatus.error && unsupStatus.error.includes('不支持 Web MIDI')),
      `unexpected unsupported browser error: ${unsupStatus.error}`,
    )
    unsupMidi.dispose()
  } finally {
    g.window = origWindow
    if (origNavDesc) {
      Object.defineProperty(globalThis, 'navigator', origNavDesc)
    }
  }
}

async function testLatencyCalibratorWarmupAndOutlierFiltering(): Promise<void> {
  // 1. Hardware EWI handles transposition itself: effectiveSoftTranspose always returns 0
  for (const p of INSTRUMENT_PRESETS) {
    assert(effectiveSoftTranspose(p, true) === 0, `effectiveSoftTranspose(${p.id}, true) must be 0`)
    assert(effectiveSoftTranspose(p, false) === 0, `effectiveSoftTranspose(${p.id}, false) must be 0`)
  }

  // 2. Guided LatencyCalibrator with warm-up count-in & MAD outlier filtering
  const g = globalThis as unknown as Record<string, unknown>
  const origWindow = g.window
  const scheduledTimers: Array<{ id: number; delay: number; fn: () => void; cancelled: boolean }> = []
  let nextTimerId = 1
  const origClearTimeout = globalThis.clearTimeout

  g.window = {
    setTimeout: (fn: () => void, delay = 0) => {
      const id = nextTimerId++
      scheduledTimers.push({ id, delay, fn, cancelled: false })
      return id
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  ;(globalThis as unknown as Record<string, unknown>).clearTimeout = (id: number) => {
    const found = scheduledTimers.find((t) => t.id === id)
    if (found) found.cancelled = true
  }

  try {
    const mockCtx = {
      state: 'running',
      currentTime: 10.0,
      outputLatency: 0.024,
      baseLatency: 0.01,
      destination: {},
      createOscillator: () => ({
        type: 'sine',
        frequency: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
        connect: () => {},
        start: () => {},
        stop: () => {},
      }),
      createGain: () => ({
        gain: { setValueAtTime: () => {}, linearRampToValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
        connect: () => {},
      }),
    } as unknown as AudioContext

    const calib = new LatencyCalibrator(() => mockCtx)
    const perfBefore = performance.now()
    const promise = calib.start({
      prepDelaySec: 1.2,
      warmupClicks: 4,
      clicks: 6,
      bpm: 120, // 500ms interval
      listenSpaceKey: false,
    })

    // Immediately after start: phase is 'ready'
    assert(calib.getProgress().phase === 'ready', 'initial phase must be ready')
    assert(calib.getProgress().totalWarmupClicks === 4, 'totalWarmupClicks must be 4')
    assert(calib.getProgress().totalClicks === 6, 'totalClicks must be 6')

    // Base anchor was captured around perfBefore:
    // warmup clicks at +1200, +1700, +2200, +2700 ms; record clicks at +3200, +3700, +4200, +4700, +5200, +5700 ms
    // Tapping during warm-up beat 4 (+2745 ms) must acknowledge warmupTapped without stealing recorded beat 1!
    calib.recordTap(perfBefore + 2745)
    assert(calib.getProgress().warmupTapped === true, 'warm-up tap acknowledged')
    assert(calib.getProgress().capturedTaps === 0, 'warm-up tap must NOT be recorded into samples')

    // Tap recorded beats 1..6 with steady ~42ms latency and one big outlier (+210ms on beat 4)
    const offsets = [40, 44, 42, 210, 41, 43]
    for (let i = 0; i < offsets.length; i++) {
      calib.recordTap(perfBefore + 3200 + i * 500 + offsets[i])
    }
    assert(calib.getProgress().capturedTaps === 6, 'all 6 recorded beats captured')

    // Flush timers in chronological order to trigger phase transitions and finish()
    scheduledTimers.sort((a, b) => a.delay - b.delay)
    for (const t of scheduledTimers) {
      if (!t.cancelled) t.fn()
    }

    const res = await promise
    assert(calib.getProgress().phase === 'done', 'final phase must be done')
    assert(res.discardedOutliers === 1, `expected 1 outlier discarded, got ${res.discardedOutliers}`)
    assert(res.outlierBeatIndices.length === 1 && res.outlierBeatIndices[0] === 3, 'beat index 3 flagged as outlier')
    assert(Math.abs(res.medianMs - 42) <= 3, `expected median ~42ms, got ${res.medianMs}`)
    calib.dispose()
  } finally {
    g.window = origWindow
    ;(globalThis as unknown as Record<string, unknown>).clearTimeout = origClearTimeout
  }
}

function testStaffLivePreviewGeometryTranspositionAndTargetAlign(): void {
  // 5-line treble staff: lineTop (F5, step 38) = 100px, lineBottom (E4, step 30) = 132px => staffStepPx = 4px
  const lineTop = 100
  const lineBottom = 132

  // 1. Exact treble clef line & space Y coordinates (Concert C, C Major fifths=0)
  const e4 = computeStaffLivePreview({
    concertPitch: 64, // E4 -> step 30 (1st line = lineBottom)
    semis: 0,
    barFifths: 0,
    lineTop,
    lineBottom,
    targetNote: null,
  })
  assertClose(e4.y, 132, 1e-6, 'E4 must land on 1st line (lineBottom = 132)')
  assert(e4.ledgerYs.length === 0, 'E4 requires 0 ledger lines')
  assert(e4.matchKind === 'free' && e4.noteLabel === 'E4', 'free play E4 label')

  const b4 = computeStaffLivePreview({
    concertPitch: 71, // B4 -> step 34 (3rd middle line = 116)
    semis: 0,
    barFifths: 0,
    lineTop,
    lineBottom,
    targetNote: null,
  })
  assertClose(b4.y, 116, 1e-6, 'B4 must land on 3rd middle line (116)')

  const f5 = computeStaffLivePreview({
    concertPitch: 77, // F5 -> step 38 (5th top line = lineTop = 100)
    semis: 0,
    barFifths: 0,
    lineTop,
    lineBottom,
    targetNote: null,
  })
  assertClose(f5.y, 100, 1e-6, 'F5 must land on 5th top line (lineTop = 100)')

  // 2. Lower & upper ledger lines (C4 = 1 lower, A3 = 2 lower; G5 = 0 upper, A5 = 1 upper, C6 = 2 upper)
  const c4 = computeStaffLivePreview({
    concertPitch: 60, // C4 -> step 28 -> y = 132 + 2*4 = 140
    semis: 0,
    barFifths: 0,
    lineTop,
    lineBottom,
    targetNote: null,
  })
  assertClose(c4.y, 140, 1e-6, 'C4 Y = 140')
  assert(c4.ledgerYs.length === 1 && Math.abs(c4.ledgerYs[0] - 140) < 1e-6, 'C4 has 1 lower ledger line at 140')

  const g3 = computeStaffLivePreview({
    concertPitch: 55, // G3 -> step 25 -> ledger lines at C4 (28 -> 140) and A3 (26 -> 148)
    semis: 0,
    barFifths: 0,
    lineTop,
    lineBottom,
    targetNote: null,
  })
  assert(g3.ledgerYs.length === 2, `G3 should have 2 lower ledger lines (got ${g3.ledgerYs.length})`)
  assertClose(g3.ledgerYs[0], 140, 1e-6, '1st lower ledger at C4')
  assertClose(g3.ledgerYs[1], 148, 1e-6, '2nd lower ledger at A3')

  const g5 = computeStaffLivePreview({
    concertPitch: 79, // G5 -> step 39 (space above F5 -> 0 ledger lines)
    semis: 0,
    barFifths: 0,
    lineTop,
    lineBottom,
    targetNote: null,
  })
  assert(g5.ledgerYs.length === 0, 'G5 sits above top line with 0 ledger lines')

  const c6 = computeStaffLivePreview({
    concertPitch: 84, // C6 -> step 42 -> ledger lines at A5 (40 -> 92) and C6 (42 -> 84)
    semis: 0,
    barFifths: 0,
    lineTop,
    lineBottom,
    targetNote: null,
  })
  assert(c6.ledgerYs.length === 2, `C6 should have 2 upper ledger lines (got ${c6.ledgerYs.length})`)
  assertClose(c6.ledgerYs[0], 92, 1e-6, '1st upper ledger at A5')
  assertClose(c6.ledgerYs[1], 84, 1e-6, '2nd upper ledger at C6')

  // 3. Alto Sax Eb (+9) + Global Song Transpose (+2) + key-signature accidental spelling
  // Original melody note p=60 (C4), songTranspose=+2 (sounds concert D4=62), Alto Eb writtenTranspose=+9 => semis = 11 (written B4=71)
  const targetNote = { id: 'n1', s: 0, d: 4, p: 60, tr: 1 as const, t: 0, te: 0.5 }
  const altoHit = computeStaffLivePreview({
    concertPitch: 62, // User blows concert D4 (matching transposed song!)
    semis: 11,        // 9 + 0 + 2
    songTranspose: 2,
    barFifths: 1,     // Written G Major (1 sharp: F#)
    lineTop,
    lineBottom,
    targetNote,
  })
  assert(altoHit.writtenMidi === 71, `expected writtenMidi=71 (B4), got ${altoHit.writtenMidi}`)
  assert(altoHit.diffSemis === 0 && altoHit.matchKind === 'match' && altoHit.deltaLabel === '✓', 'exact match on transposed Alto Eb')
  assertClose(altoHit.y, altoHit.targetY!, 1e-6, 'preview Y must match targetY exactly on hit')

  // Natural override in G Major (barFifths = 1, F# in key signature): blowing written F5 (MIDI 77, concert 68)
  const naturalInGMaj = computeStaffLivePreview({
    concertPitch: 68, // + 9 = 77 (F♮5)
    semis: 11,
    songTranspose: 2,
    barFifths: 1,
    lineTop,
    lineBottom,
    targetNote,
  })
  assert(naturalInGMaj.accidental === '♮', `F natural in G major must show ♮ (got "${naturalInGMaj.accidental}")`)
  assert(naturalInGMaj.noteLabel === 'F♮5', `expected F♮5, got ${naturalInGMaj.noteLabel}`)
  assert(naturalInGMaj.matchKind === 'high' && naturalInGMaj.deltaLabel === '↑ +6', `expected ↑ +6, got ${naturalInGMaj.deltaLabel}`)

  // Flat spelling in Bb Major (barFifths = -2) & low pitch delta
  const flatLow = computeStaffLivePreview({
    concertPitch: 59, // 1 semitone below target 60
    semis: 0,
    songTranspose: 0,
    barFifths: -2,
    lineTop,
    lineBottom,
    targetNote: { id: 'n2', s: 4, d: 4, p: 60, tr: 0, t: 0.5, te: 1.0 },
  })
  assert(flatLow.matchKind === 'low' && flatLow.deltaLabel === '↓ -1', `expected ↓ -1, got ${flatLow.deltaLabel}`)

  // Octave-tolerant match (-12 semitones on instrumental tr===1)
  const octMatch = computeStaffLivePreview({
    concertPitch: 50, // 12 semitones below concert 62
    semis: 11,
    songTranspose: 2,
    barFifths: 1,
    lineTop,
    lineBottom,
    targetNote,
    allowOctaveError: false,
  })
  assert(octMatch.matchKind === 'octave' && octMatch.deltaLabel === '−8va', `expected −8va octave match, got ${octMatch.matchKind}/${octMatch.deltaLabel}`)

  // 4. Playhead X tracking (always follows cursorX with zero premature jumping!)
  const melody = [
    { id: 'm1', s: 4, d: 4, p: 64, tr: 0 as const, t: 0.5, te: 1.0 },
    { id: 'm2', s: 12, d: 8, p: 67, tr: 0 as const, t: 1.5, te: 2.5 }, // ties across barline 16 into bar 1
    { id: 'm3', s: 64, d: 4, p: 69, tr: 0 as const, t: 8.0, te: 8.5 }, // after 3-bar rest
  ]
  const elemPos = new Map<string, { x: number; sys: number; bar: number }>([
    ['m1', { x: 140, sys: 0, bar: 0 }],
    ['m2', { x: 260, sys: 0, bar: 0 }],
    ['m2-t1-0', { x: 95, sys: 1, bar: 1 }],
    ['m3', { x: 420, sys: 1, bar: 4 }],
  ])

  // During rest at tick 0 (4 sixteenths before m1) -> follows cursorX=80 with null target (no early teleport!)
  const at0 = resolveStaffTargetAtTick(melody, 0, 16, elemPos, 80, 0, null)
  assert(at0.targetNote === null && at0.x === 80, 'rest before m1 must follow cursorX without teleporting early')

  // Tiny early-attack anticipation (0.5 sixteenths before m1 at tick 3.5) -> targets m1 while staying on cursorX
  const at35 = resolveStaffTargetAtTick(melody, 3.5, 16, elemPos, 132, 0, null)
  assert(at35.targetNote?.id === 'm1' && at35.x === 132, 'early-attack anticipation targets m1 on cursorX')

  // Inside cross-bar tied continuation at tick 17 (bar 1, sys 1) -> targets m2 while staying on cursorX
  const at17 = resolveStaffTargetAtTick(melody, 17, 16, elemPos, 110, 1, null)
  assert(at17.targetNote?.id === 'm2' && at17.x === 110 && at17.sys === 1, 'cross-bar tie targets m2 on cursorX')

  // Mid multi-bar rest at tick 36 -> follows live cursor X (215) with null targetNote
  const at36 = resolveStaffTargetAtTick(melody, 36, 16, elemPos, 215, 1, null)
  assert(at36.targetNote === null && at36.x === 215, 'long rest must align to playhead cursor X')

  // Mid-song key changes lookup
  const kcs = [
    { bar: 0, fifths: 1 },
    { bar: 16, fifths: -3 },
  ]
  assert(resolveBarFifths(-1, 0, kcs) === 1, 'pickup bar inherits opening fifths')
  assert(resolveBarFifths(8, 0, kcs) === 1, 'bar 8 uses fifths=1')
  assert(resolveBarFifths(16, 0, kcs) === -3, 'bar 16 switches to fifths=-3')
}

async function testMidiBackingSeekPastLoopEndNoDuangBurst(): Promise<void> {
  const g = globalThis as unknown as {
    window?: Record<string, unknown>
  }
  const origWindow = g.window
  const mockAudio = createMockAudioContext()
  g.window = {
    AudioContext: function MockAudioCtx() { return mockAudio.ctx },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  }

  try {
    const engine = new AudioEngine()
    const beats = Array.from({ length: 160 }, (_, i) => i * 0.5) // 120 BPM, 80s
    const tm = TimeMapHelper.fromBeats(beats, 0, [4, 4])

    // Inject dense MIDI notes (10 notes/sec per track => 400 notes inside [10s, 30s] loop!)
    const pianoNotes: [number, number, number, number][] = []
    const bassNotes: [number, number, number, number][] = []
    for (let i = 0; i < 700; i++) {
      const onset = Number((i * 0.1).toFixed(4))
      pianoNotes.push([onset, 0.08, 60 + (i % 12), 0.8])
      bassNotes.push([onset, 0.08, 40 + (i % 8), 0.75])
    }
    const tracks: MidiTrackData[] = [
      { name: 'piano', program: 0, drum: false, notes: pianoNotes },
      { name: 'bass', program: 33, drum: false, notes: bassNotes },
    ]

    engine.setSourceMode('midi_backing')
    await engine.load({
      songId: 'loop-seek-no-duang',
      duration: 80,
      timeMap: tm,
      melody: [{ t: 0.5, te: 1.0, pitch: 76, tr: 0 }],
      tracks,
      hasFullMidi: true,
    })

    const ePriv = engine as unknown as {
      synth: {
        scheduleNote: (p: { trackKey?: string; isGuide?: boolean; pitch: number; startTime: number; duration: number }) => void
        scheduleDrum: () => void
        scheduleClick: () => void
        allNotesOff: () => void
      }
      schedulerTick: () => void
      scheduledUntilSourceT: number
    }

    const scheduledNotes: Array<{ trackKey?: string; pitch: number; startTime: number; duration: number }> = []
    ePriv.synth.scheduleNote = (p) => scheduledNotes.push(p)

    // 1. Enable [10s, 30s] loop and start playback at 10s
    engine.setLoop({ startTime: 10, endTime: 30 }, true)
    mockAudio.setTime(2.0)
    engine.seek(10.0)
    await engine.play()
    assert(engine.isPlayingFast() === true, 'engine should be playing in midi_backing mode')

    // 2. While playing with [10s, 30s] loop active, seek past loopB to 60s
    scheduledNotes.length = 0
    mockAudio.setTime(5.0)
    engine.seek(60.0)
    // engine.seek(60) calls startPlaybackAt -> startScheduler -> immediate schedulerTick()
    const afterSeekNotes = scheduledNotes.length
    const afterSeekCursor = ePriv.scheduledUntilSourceT

    // Must ONLY schedule normal ~200ms lookahead window (4-6 notes across 2 tracks), NEVER dumping 20s (~400 notes)!
    assert(
      afterSeekNotes > 0 && afterSeekNotes <= 8,
      `seek(60) outside [10,30] loop must only schedule ~200ms lookahead notes, not a full-loop "duang" burst (got ${afterSeekNotes})`,
    )
    assert(
      afterSeekCursor >= 10.15 && afterSeekCursor <= 10.30,
      `scheduledUntilSourceT after seek(60) wrap must stay within [10.15, 10.30] (got ${afterSeekCursor})`,
    )
    for (const n of scheduledNotes) {
      assert(
        n.startTime >= 4.95 && n.startTime <= 5.35,
        `scheduled note startTime must be near ctx.currentTime=5.0s lookahead (got ${n.startTime})`,
      )
    }

    // 3. Advance clock by +100ms and run another scheduler frame -> cursor & notes advance cleanly
    scheduledNotes.length = 0
    mockAudio.setTime(5.1)
    ePriv.schedulerTick()
    const nextFrameNotes = scheduledNotes.length
    const nextFrameCursor = ePriv.scheduledUntilSourceT
    assert(
      nextFrameNotes > 0 && nextFrameNotes <= 6,
      `subsequent +100ms frame must schedule only ~100ms slice (got ${nextFrameNotes})`,
    )
    assertClose(
      nextFrameCursor - afterSeekCursor,
      0.1,
      0.03,
      'scheduledUntilSourceT must advance smoothly by ~0.10s on next frame',
    )

    engine.dispose()
  } finally {
    g.window = origWindow
  }
}

async function testMelodyTrackPureVolumeBoostWithoutDucking() {
  assert(isMelodyTrackName('melody') === true, 'melody matches isMelodyTrackName')
  assert(isMelodyTrackName('Melody') === true, 'Melody matches isMelodyTrackName')
  assert(isMelodyTrackName('Melody Guide') === true, 'Melody Guide matches isMelodyTrackName')
  assert(isMelodyTrackName('vocal_harmony') === false, 'vocal_harmony must NOT match isMelodyTrackName')
  assert(isMelodyTrackName('piano') === false, 'piano must NOT match isMelodyTrackName')

  const g = globalThis as unknown as Record<string, unknown>
  const origWindow = g.window
  const mockAudio = createMockAudioContext()
  g.window = {
    AudioContext: function MockAudioCtx() { return mockAudio.ctx },
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  }

  try {
    const engine = new AudioEngine()
    engine.setSourceMode('midi')
    const tm = TimeMapHelper.fromBeats([0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5], 0, [4, 4])
    const tracks: MidiTrackData[] = [
      { name: 'melody', program: 52, drum: false, notes: [[0, 0.5, 72, 95]] },
      { name: 'piano', program: 0, drum: false, notes: [[0, 0.5, 60, 90]] },
      { name: 'drums', program: 0, drum: true, notes: [[0, 0.1, 36, 100]] },
    ]
    await engine.load({
      songId: 's_boost',
      duration: 4,
      timeMap: tm,
      tracks,
      hasFullMidi: true,
      melody: [{ t: 0, te: 0.5, pitch: 72, tr: 0 }],
    })

    const ePriv = engine as unknown as {
      getEffectiveTrackGain: (name: string) => number
      getEffectiveGuideGain: () => number
    }

    // 1. Default 100% -> 1.0 on melody & accompaniment
    assertClose(ePriv.getEffectiveTrackGain('melody'), 1.0, 1e-6, 'default melody gain 1.0')
    assertClose(ePriv.getEffectiveTrackGain('piano'), 1.0, 1e-6, 'default piano gain 1.0')

    // 2. Raise melody & piano track volume up to 150% (clamped at 1.5, zero ducking!)
    engine.setTrackVolume('melody', 1.8)
    assertClose(engine.getState().trackVolumes['melody'], 1.5, 1e-6, 'trackVolumes clamps at 1.5 (150%)')
    assertClose(ePriv.getEffectiveTrackGain('melody'), 1.5, 1e-6, 'effective melody gain 1.5')
    assertClose(ePriv.getEffectiveTrackGain('piano'), 1.0, 1e-6, 'piano stays untouched at 1.0 when melody raised')

    engine.setTrackVolume('piano', 1.4)
    assertClose(engine.getState().trackVolumes['piano'], 1.4, 1e-6, 'any track supports up to 1.5 (150%)')
    assertClose(ePriv.getEffectiveTrackGain('piano'), 1.4, 1e-6, 'effective piano gain 1.4')

    // 3. Raising synthGuideGain clamps cleanly at 1.5 without touching accompaniment
    engine.setSynthGuideGain(1.6)
    assertClose(engine.getState().synthGuideGain, 1.5, 1e-6, 'synthGuideGain clamps at 1.5')
    assertClose(ePriv.getEffectiveGuideGain(), 1.5, 1e-6, 'effective guide gain 1.5')
    assertClose(ePriv.getEffectiveTrackGain('piano'), 1.4, 1e-6, 'piano stays untouched at 1.4 when guide raised')

    engine.dispose()
  } finally {
    g.window = origWindow
  }
}

function testNoteJudgeRewindClearsAndOverwritesMarks(): void {
  const notes: ExpectedNote[] = [
    { id: 'n1', t: 0.5, te: 1.0, pitch: 60, s: 4, d: 4, tr: 0 },
    { id: 'n2', t: 1.5, te: 2.0, pitch: 62, s: 12, d: 4, tr: 0 },
    { id: 'n3', t: 2.5, te: 3.0, pitch: 64, s: 20, d: 4, tr: 0 },
  ]
  const judge = new NoteJudge(notes, { enabled: false, strictness: 'standard', mode: 'follow', rate: 1.0 })

  // Hit n1, miss n2 & n3
  const r1 = judge.onNoteOn({
    type: 'noteon',
    pitch: 60,
    rawPitch: 60,
    velocity: 0.8,
    channel: 1,
    sourceTime: 0.5,
    performanceTime: 0,
  })
  assert(r1?.verdict === 'hit', 'n1 hit')
  const adv = judge.advance(3.2)
  assert(adv.newlyJudged.length === 2 && adv.newlyJudged.every((r) => r.verdict === 'miss'), 'n2 & n3 missed')
  assert(judge.getStats().hit === 1 && judge.getStats().miss === 2, '1 hit, 2 miss before rewind')

  // Rewind to t=1.5 (n2) -> must clear n2 & n3 while keeping n1 intact!
  const cleared = judge.seekTo(1.5)
  assert(cleared.length === 2 && cleared.includes('n2') && cleared.includes('n3'), `expected n2,n3 cleared (got ${cleared.join(',')})`)
  assert(judge.getStats().hit === 1 && judge.getStats().miss === 0, 'after rewind: n1 hit preserved, n2/n3 misses cleared')

  // Re-play n2 & n3 -> must be judged fresh as hits (overwriting old misses, NOT counted as extra!)
  const r2 = judge.onNoteOn({
    type: 'noteon',
    pitch: 62,
    rawPitch: 62,
    velocity: 0.8,
    channel: 1,
    sourceTime: 1.5,
    performanceTime: 1000,
  })
  const r3 = judge.onNoteOn({
    type: 'noteon',
    pitch: 64,
    rawPitch: 64,
    velocity: 0.8,
    channel: 1,
    sourceTime: 2.5,
    performanceTime: 2000,
  })
  assert(r2?.verdict === 'hit' && r3?.verdict === 'hit', 're-played n2 & n3 cleanly overwrite as hits')
  assert(judge.getStats().hit === 3 && judge.getStats().miss === 0 && judge.getStats().extra === 0, 'final stats 3 hits, 0 miss, 0 extra')
}

export async function runAudioMidiV2Tests(): Promise<void> {
  const tests: Array<[string, () => void | Promise<void>]> = [
    ['HeardLatencyTracker EMA smoothing', testHeardLatencyTracker],
    ['MediaClockPLL monotonic guard under 150ms coarse stepping (1.0x/0.75x/1.25x)', testPllMonotonicUnderCoarse150msStepping],
    ['MediaClockPLL deadband, rate-limited trim, tab-wake resync & loop wrap', testPllDeadbandResyncAndLoopWrap],
    ['Dual-track backing+lead ±2% rate lock & 2s seek cooldown', testDualTrackLeadPhaseLock],
    ['TimeMapHelper multi-meter (4/4, 3/4, 2/4, 6/8, 12/8, 3/8, 5/4, 7/4)', testTimeMapMultiMeters],
    ['prepareScore 6/8 fallback & timemap.json delegation (zero 2x drift)', testPrepareScoreCompound68AndTimemap],
    ['MusicXML carries pre-range opening chord {s:-4, l:"B"} onto Bar 1 in 6/8', testMusicXmlCarryPreRangeOpeningChord68],
    ['AudioEngine defaults & clean mixer model (original gain, leadStemGain, synthGuideGain=0)', testAudioEngineDefaultsAndCleanMixer],
    ['AudioEngine play() awaits in-flight load() & non-silent MIDI fallback / 100% mute silence', testPlayWaitsForInFlightLoadAndMidiFallbackNotEmpty],
    ['AudioEngine Native HTTP 206 streaming, lazy mode switching, on-demand worklet upgrade & abort on dispose', testLazyHttp206StreamingAndOnDemandWorkletUpgrade],
    ['SpessaSynth plain LAN HTTP Web Worker + ScriptProcessorNode backend', testPlainHttpWorkerSpessaBackend],
    ['SynthEngine strict 1:1 noteOn/noteOff on overlapping same-pitch notes & CC120 cleanup', testSynthStrict1to1NoteOffOnOverlappingSamePitch],
    ['2x2 Audio Source (midi vs midi_backing) across vocal/inst/all + vocal_harmony preservation', testMidiVsMidiBackingAndVocalHarmonyPreservation],
    ['Pinned score melody (ch 14) Solo, filter sync & setGuideProgram', testPinnedScoreMelodySoloAndGuideProgram],
    ['SynthEngine strict 1-track-per-channel (>13 melodic tracks via addNewChannel)', testSynthStrict1TrackPerChannelOver13MelodicTracks],
    ['GM 128 Chinese instrument names & gmProgramLabel', testGmInstrumentNamesChinese],
    ['Beat-1 anticipation pickup grace window (-35ms/-22ms/-9ms) & A-B loop wrap', testBeat1AnticipationPickupGraceAndLoopWrap],
    ['MIDI Backing lazy real lead stem overlay (0 fetch at 0%, live join, Solo/steadyTempo/midi guards)', testMidiBackingLazyLeadOverlay],
    ['SpessaSynth pipelineLatencySec pre-compensation (Worker ~81ms early noteOn/noteOff & Beat-1 clamp)', testSpessaPipelineLatencyCompensation],
    ['Single-timeline midi_backing + lead master clock (0 playbackRate warps, 0 mid-stream seeks)', testMidiBackingSingleTimelineLeadMaster],
    ['SoundFont .sf3 default, .sf2 fallback, IndexedDB persistent cache & background preload dedup', testSoundFontSf3FallbackIdbCacheAndBackgroundPreload],
    ['Mid-song keySegments parsing, flicker filter, relative-minor coalesce & Alto Eb transposition', testMidSongKeySegmentsAndWrittenKeyChanges],
    ['MusicXML mid-song key signature change, light-light double barline & accidental reduction', testMusicXmlMidSongKeyChangeDoubleBarlineAndAccidentals],
    ['SignalsmithStretch numberOfInputs=1, onprocessorerror & rapid transpose/rate upgrade auto-resume', testSignalsmithWorkletOptionsAndRapidUpgradeResume],
    ['NoteJudge Standby mode (0 misses)', testStandbyJudgeZeroMisses],
    ['NoteJudge Fair Scoring Start (0 intro misses)', testFairScoringStartNoIntroMisses],
    ['NoteJudge AI Octave-Tolerant Instrumental & Vocal judging', testOctaveTolerantInstrumentalAndVocal],
    ['NoteJudge Minimum Viable Take & Best Take selection', testMinimumViableTakeAndBestTake],
    ['MidiInputManager EWI soft transpose & LAN HTTP isSecureContext', testMidiSoftTransposeAndSecureContext],
    ['LatencyCalibrator warm-up count-in, outlier filtering & 0 software MIDI transpose', testLatencyCalibratorWarmupAndOutlierFiltering],
    ['Staff live preview Y/ledger/accidental geometry, transposition & target X alignment', testStaffLivePreviewGeometryTranspositionAndTargetAlign],
    ['MIDI Backing seek past loopB wraps cleanly without full-loop "duang" burst', testMidiBackingSeekPastLoopEndNoDuangBurst],
    ['All tracks 0-150% pure volume range (zero accompaniment ducking)', testMelodyTrackPureVolumeBoostWithoutDucking],
    ['NoteJudge rewind clears old marks from seek point onward & re-judges cleanly', testNoteJudgeRewindClearsAndOverwritesMarks],
  ]

  for (const [name, fn] of tests) {
    await fn()
    console.log(`PASS: ${name}`)
  }
  console.log(`\nALL ${tests.length}/${tests.length} AUDIO/MIDI V2 TESTS PASSED`)
}

// Auto-run when executed directly via Node (browser-safe without @types/node)
const maybeNodeProcess = (globalThis as { process?: { argv?: string[]; exit?: (code: number) => void } }).process
if (maybeNodeProcess && Array.isArray(maybeNodeProcess.argv)) {
  runAudioMidiV2Tests().catch((err) => {
    console.error(err)
    maybeNodeProcess.exit?.(1)
  })
}
