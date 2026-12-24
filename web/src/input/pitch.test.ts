// Deterministic numeric DSP fixtures. No playback, audio files or device access.
import { continuousMidi, NoteTracker, PitchDetector, type Measurement, type PitchFrame } from './pitch'

let checks = 0
function check(ok: boolean, msg: string) {
  if (!ok) throw Error(msg)
  checks++
}
const opts = { gateDb: -52, referenceHz: 440 }
let seed = 23
function noise() {
  seed = (seed * 48271) % 2147483647
  return seed / 1073741824 - 1
}
function block(rate: number, hz: number, frame: number, shape = [0.35], hiss = 0, phase = 0) {
  const x = new Float32Array(Math.round(rate / 100))
  for (let i = 0; i < x.length; i++) {
    const t = (i + frame * x.length) / rate
    x[i] = noise() * hiss
    for (let h = 0; h < shape.length; h++) x[i] += shape[h] * Math.sin(2 * Math.PI * hz * (h + 1) * t + phase * h * h)
  }
  return x
}
let worst = 0
for (const rate of [32000, 44100, 48000, 96000]) {
  for (const hz of [58.27, 103.83, 130.81, 196, 261.63, 349.23, 440, 698.46, 987.77, 1568, 2093]) {
    const detector = new PitchDetector(rate)
    const shape = hz < 1000 ? [0.24, 0.34, 0.14, 0.04] : [0.35, 0.07]
    for (let j = 0; j < 14; j++) {
      const m = detector.measure(block(rate, hz, j, shape, 0.012), opts.gateDb)
      if (j < 5) continue
      const err = Math.abs(1200 * Math.log2((m.hz ?? 0) / hz))
      worst = Math.max(worst, err)
      check(err < 13, `rate ${rate}, expected ${hz}, got ${m.hz}, error ${err} cents`)
    }
  }
}
for (const shape of [[0.085, 0.4, 0.025], [0, 0.25, 0.2], [0.45, 0.14, 0.09]]) {
  const detector = new PitchDetector(48000)
  for (let j = 0; j < 20; j++) {
    const m = detector.measure(block(48000, 220, j, shape), opts.gateDb)
    if (j > 4) check(m.hz != null && Math.abs(m.hz - 220) < 1, 'harmonic ambiguity ' + m.hz)
  }
}
// Independent stationary probes, including fractional periods where a coarse
// only detector used to favor an integer multiple of the true pitch period.
const profiles = [
  [0.4], [0.3, 0.08], [0.13, 0.4, 0.11], [0.07, 0.42, 0.05],
  [0.25, 0.08, 0.27, 0.02, 0.24], [0.13, 0.16, 0.28, 0.11, 0.24, 0.15, 0.2, 0.07],
]
for (const profile of profiles) {
  for (const rate of [32000, 44100, 48000, 96000]) {
    for (let pitch = 34; pitch <= 96; pitch++) {
      const hz = 440 * 2 ** ((pitch - 69 + 0.37 * Math.sin(pitch)) / 12)
      const detector = new PitchDetector(rate)
      let error = 0
      for (let j = 0; j < 9; j++) {
        const m = detector.measure(block(rate, hz, j, profile, 0.015, 4), opts.gateDb)
        if (j >= 5) error = Math.max(error, Math.abs(1200 * Math.log2((m.hz ?? 0) / hz)))
      }
      worst = Math.max(worst, error)
      check(error < 13, `rate ${rate}, pitch ${pitch}, profile ${profile}, error ${error} cents`)
    }
  }
}
const dc = new PitchDetector(48000)
for (let j = 0; j < 120; j++) {
  const m = dc.measure(j < 20 ? new Float32Array(480).fill(0.22) : block(48000, 0, j, [], j < 70 ? 0 : 0.14), opts.gateDb)
  check(m.hz == null, 'DC, silence and unpitched noise must be rejected')
}
for (let j = 0; j < 15; j++) check(dc.measure(block(48000, 440, j, [0.001]), -50).hz == null, 'noise gate')
check(Math.abs(continuousMidi(442, 442) - 69) < 0.001, 'reference')
const measure = (hz: number | null, db = -22): Measurement => ({ hz, db, clarity: hz ? 0.99 : 0, clipped: false })
const quiet = measure(null, -95)
const stable = measure(440)
function track(input: Measurement[]) {
  const tracker = new NoteTracker()
  const frames = input.map((m, i) => tracker.update(m, (i + 1) / 100, opts))
  return frames.flatMap(f => f.edges)
}
const run = (m: Measurement, n: number) => Array<Measurement>(n).fill(m)
const wobble = Array.from({ length: 120 }, (_, i) => measure(440 * 2 ** (Math.sin(i * 0.31) * 0.48 / 12)))
check(track([stable, stable, ...run(quiet, 10)]).length === 0, 'brief transient')
check(track([...wobble, ...run(quiet, 10)]).length === 2, 'vibrato split a held note')
check(track([...run(stable, 30), measure(null), measure(null), ...run(stable, 15)]).length === 1, 'short confidence drop')
const tongue = track([...run(stable, 20), measure(null, -57), measure(null, -65), ...run(stable, 20), ...run(quiet, 8)])
check(tongue.map(e => e.type).join(',') === 'noteon,noteoff,noteon,noteoff', 'same-pitch reattack')
check(tongue.every((e, i) => !i || e.time >= tongue[i - 1].time), 'edge order')
const change = track([...run(stable, 30), ...run(measure(466.16), 20), ...run(quiet, 10)])
check(change.map(e => e.pitch).join(',') === '69,69,70,70', 'legato')
check(change[2].time === change[1].time, 'legato timing')
const rejected = track([...run({ ...stable, clarity: 0.6 }, 50), ...run(quiet, 10)])
check(rejected.length === 0, 'confidence gate')
for (const hz of [110, 225, 440, 1046.5]) {
  const detector = new PitchDetector(44100)
  const tracker = new NoteTracker()
  const frames: PitchFrame[] = []
  for (let j = 0; j < 70; j++) {
    const signal = j >= 9 && j < 54 && (j < 31 || j >= 36)
    const raw = block(44100, hz, j, signal ? [0.14, 0.26, 0.13] : [], 0.001)
    frames.push(tracker.update(detector.measure(raw, opts.gateDb), (j + 1) / 100, opts))
  }
  const edges = frames.flatMap(f => f.edges)
  check(edges.length === 4, `repeated attack timing ${hz} ${JSON.stringify(edges)}`)
  check(Math.abs(edges[0].time - 0.09) < 0.03 && Math.abs(edges[3].time - 0.54) < 0.025, 'edge timestamps')
}
console.log(`Input DSP checks: ${checks}, max steady error ${worst.toFixed(2)} cents`)
