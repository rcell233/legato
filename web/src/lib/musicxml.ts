/**
 * Publication-grade MusicXML generator (Elaine Gould *Behind Bars* rules).
 *
 * Features:
 * - Full time-signature support (4/4, 3/4, 2/4, 6/8, 12/8, 3/8, 5/4, 7/4, etc.) — zero hardcoded 16!
 * - Gould-compliant rest & note duration splitting (respects 4/4 mid-bar, bans illegal off-beat dotted rests)
 * - Explicit beat-grouped <beam> tags (level 1 + level 2 + forward/backward hooks) for Verovio 6.4.1
 * - Anacrusis (`implicit="yes"`) pickup measures without 14-sixteenth leading rests
 * - Native transposed MusicXML <harmony> chords with <offset> support
 * - Safe <print new-page="yes"/> page-break hints ONLY on system-break boundaries with `carry == null`
 *   (avoiding Verovio 6.4.1's cross-page incoming-tie omission bug)
 * - Stable unique XML IDs on every note (`n.id`), tied continuation (`${n.id}-t${k}-${i}`), and rest (`r${restId}`)
 */
import type { Chord, MelNote } from '../data/demo'
import { parseChordForHarmony, spell, transposeChord } from './theory'

const TYPES: Record<number, [string, boolean]> = {
  16: ['whole', false],
  12: ['half', true],
  8: ['half', false],
  6: ['quarter', true],
  4: ['quarter', false],
  3: ['eighth', true],
  2: ['eighth', false],
  1: ['16th', false],
}

const SHARP_ORDER = ['F', 'C', 'G', 'D', 'A', 'E', 'B'] as const
const FLAT_ORDER = ['B', 'E', 'A', 'D', 'G', 'C', 'F'] as const

const ACCID_NAME: Record<number, string> = {
  [-2]: 'flat-flat',
  [-1]: 'flat',
  0: 'natural',
  1: 'sharp',
  2: 'double-sharp',
}

/** Map each diatonic letter (C..B) to its key-signature default alteration (-1, 0, +1). */
export function keyDefaultAlter(fifths: number): Record<string, number> {
  const map: Record<string, number> = { C: 0, D: 0, E: 0, F: 0, G: 0, A: 0, B: 0 }
  if (fifths > 0) {
    const n = Math.min(7, fifths)
    for (let i = 0; i < n; i++) map[SHARP_ORDER[i]] = 1
  } else if (fifths < 0) {
    const n = Math.min(7, -fifths)
    for (let i = 0; i < n; i++) map[FLAT_ORDER[i]] = -1
  }
  return map
}

export function ticksPerBarForMeter(meter?: [number, number]): number {
  const num = meter?.[0] || 4
  const den = meter?.[1] || 4
  return Math.max(1, Math.round(num * (16 / den)))
}

function isCompoundMeter(num: number, den: number): boolean {
  return den === 8 && (num === 3 || (num >= 6 && num % 3 === 0))
}

/** Primary split boundary (mid-bar or asymmetrical group boundary) in sixteenths, or 0 if none. */
function midBarBoundary(num: number, den: number, barLen: number): number {
  if (num === 4 && den === 4) return 8
  if (num === 12 && den === 8) return 12
  if (num === 6 && den === 8) return 6
  if (num === 5 && den === 4) return 12 // 3 + 2
  if (num === 7 && den === 4) return 16 // 4 + 3
  if (num === 4 && den === 2) return Math.floor(barLen / 2)
  return 0
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * Elaine Gould *Behind Bars* duration splitting.
 * Splits `[pos, pos + len)` within a measure of length `barLen` (in 16th-note divisions)
 * into clean, readable single-head note/rest values.
 */
export function splitDuration(
  pos: number,
  len: number,
  rest: boolean,
  meter: [number, number] = [4, 4],
  followedByNote = false,
): number[] {
  const [num, den] = meter
  const barLen = ticksPerBarForMeter(meter)
  const compound = isCompoundMeter(num, den)
  const mid = midBarBoundary(num, den, barLen)
  const beatUnit = compound ? 6 : Math.max(2, Math.round(16 / den))

  // Whole-bar rest in any meter -> single mRest of full barLen
  if (rest && pos === 0 && len === barLen) {
    return [barLen]
  }

  const out: number[] = []
  let p = pos
  let rem = len

  while (rem > 0) {
    let pick = 1
    for (const d of [16, 12, 8, 6, 4, 3, 2, 1]) {
      if (d > rem || p + d > barLen) continue
      if (rest) {
        if (!isValidRest(p, d, rem, barLen, num, den, compound, mid, beatUnit, followedByNote)) continue
      } else {
        if (!isValidNote(p, d, barLen, num, den, compound, mid, beatUnit)) continue
      }
      pick = d
      break
    }
    out.push(pick)
    p += pick
    rem -= pick
  }
  return out
}

function isValidRest(
  p: number,
  d: number,
  rem: number,
  barLen: number,
  num: number,
  den: number,
  compound: boolean,
  mid: number,
  beatUnit: number,
  followedByNote: boolean,
): boolean {
  // Never cross mid-bar boundary for partial rests
  if (mid > 0 && p < mid && p + d > mid) return false

  if (compound) {
    // 6/8, 9/8, 12/8, 3/8
    if (d === 16) return false
    if (d === 12) return num === 12 && (p === 0 || p === 12)
    if (d === 8) return false
    if (d === 6) return p % 6 === 0
    if (d === 4) return p % 6 === 0 // first two eighths of compound beat only
    if (d === 3) return false // prefer 2+1 in compound
    if (d === 2) return p % 2 === 0
    return true
  }

  // Simple meters (4/4, 3/4, 2/4, 5/4, 7/4, etc.)
  if (d === 16) return p === 0 && barLen === 16
  if (d === 12) return false // no dotted-half rests in simple meters
  if (d === 8) {
    // 4/4: half-bar rest ONLY at pos=0 or pos=8; 5/4 or 7/4: at 0 or mid; 3/4: prefer 4+4 quarter rests
    if (num === 3 && den === 4) return false
    if (num === 4 && den === 4) return p === 0 || p === 8
    return p === 0 || (mid > 0 && p === mid)
  }
  // Ban illegal dotted quarter rest in ALL simple meters
  if (d === 6) return false
  if (d === 4) return p % beatUnit === 0
  // Dotted 8th rest ONLY on beat start when immediately followed by a single 16th note (len === 3)
  if (d === 3) {
    return p % beatUnit === 0 && rem === 3 && followedByNote && p + 3 < barLen
  }
  if (d === 2) return p % 2 === 0
  return true
}

function isValidNote(
  p: number,
  d: number,
  barLen: number,
  num: number,
  den: number,
  compound: boolean,
  mid: number,
  beatUnit: number,
): boolean {
  if (compound) {
    // 6/8, 9/8, 12/8, 3/8: respect 6-sixteenth compound beats
    if (d === 16) return false
    if (d === 12) return p === 0 || (num === 12 && p === 12)
    if (d === 8) return false // never span across compound beat as a bare half note
    if (d === 6) return p % 6 === 0
    if (d === 4) return p % 6 === 0 || p % 6 === 2 // stays inside single 6-step compound beat
    if (d === 3) return p % 6 === 0 || p % 6 === 3 // dotted eighth inside half of compound beat
    if (d === 2) return p % 2 === 0 || (p % 6 === 1) || (p % 6 === 3)
    return true
  }

  // Simple meters
  if (d === 16) return p === 0 && barLen >= 16
  if (d === 12) {
    // Dotted half: beat 1 in 3/4, 4/4, 5/4, 7/4; or beat 2 in 4/4 (quarter + dotted-half)
    if (num === 4 && den === 4) return p === 0 || p === 4
    return p === 0 || (mid > 0 && p === mid && p + 12 <= barLen)
  }
  if (d === 8) {
    // 4/4: pos 0, 8, and standard syncopated half note on beat 2 (pos=4, d=8 -> 4+8+4)
    if (num === 4 && den === 4) return p === 0 || p === 4 || p === 8
    if (num === 3 && den === 4) return p === 0 || p === 4
    if (num === 2 && den === 4) return p === 0
    if (mid > 0 && p < mid && p + d > mid) return false
    return p % beatUnit === 0
  }
  if (d === 6) {
    // Dotted quarter: never cross 4/4 mid-bar!
    if (mid > 0 && p < mid && p + d > mid) return false
    if (num === 4 && den === 4) return p === 0 || p === 8
    if (num === 3 && den === 4) return p === 0 || p === 4
    if (num === 2 && den === 4) return p === 0
    return p % beatUnit === 0
  }
  if (d === 4) {
    // Quarter note: never cross mid-bar!
    if (mid > 0 && p < mid && p + d > mid) return false
    // Beat start OR readable half-bar 2+4+2 syncopation (p%4===2 inside half-bar)
    if (p % beatUnit === 0) return true
    if (p % 2 === 0) {
      // Allow off-beat quarter only when it does not cross mid-bar or barline
      if (num === 4 && den === 4) return p === 2 || p === 10
      if (num === 3 && den === 4) return p === 2 || p === 6
      if (num === 2 && den === 4) return p === 2
      return true
    }
    return false
  }
  if (d === 3) {
    // Dotted eighth: beat start (3+1) or Scotch snap (1+3) staying strictly inside one beat
    const beatEnd = Math.floor(p / beatUnit) * beatUnit + beatUnit
    if (p + 3 > beatEnd) return false
    return p % beatUnit === 0 || p % beatUnit === 1
  }
  if (d === 2) {
    // Eighth note: on eighth grid, OR 16th-8th-16th syncopation strictly inside a single beat
    if (p % 2 === 0) return true
    const beatEnd = Math.floor(p / beatUnit) * beatUnit + beatUnit
    return p + 2 < beatEnd
  }
  return true
}

interface MeasureEvent {
  isRest: boolean
  isFullBarRest: boolean
  id: string
  pos: number
  dur: number
  step?: string
  alter?: number
  octave?: number
  tieStart: boolean
  tieStop: boolean
  beam1?: 'begin' | 'continue' | 'end'
  beam2?: 'begin' | 'continue' | 'end' | 'forward hook' | 'backward hook'
}

/**
 * Assign explicit MusicXML `<beam number="1">` and `<beam number="2">` tags per measure.
 * Verovio 6.4.1 does NOT auto-beam, so explicit tags are essential for publication-grade notation.
 */
function assignBeams(events: MeasureEvent[], meter: [number, number], barLen: number): void {
  const [num, den] = meter
  const compound = isCompoundMeter(num, den)
  const isFourFour = num === 4 && den === 4
  const beatSize = compound ? 6 : Math.max(2, Math.round(16 / den))

  // Determine grouping spans [start, end) for primary beam level
  const spans: [number, number][] = []
  if (isFourFour) {
    // 4/4: pure 8th runs beamed per half-bar (0..8, 8..16);
    // if a half-bar contains any 16th or dotted-8th, subdivide into beats (0..4, 4..8)!
    for (const [h0, h1] of [[0, 8], [8, 16]] as [number, number][]) {
      const hasSubEighth = events.some(
        (e) => !e.isRest && e.pos >= h0 && e.pos < h1 && (e.dur === 1 || e.dur === 3),
      )
      if (hasSubEighth) {
        spans.push([h0, h0 + 4], [h0 + 4, h1])
      } else {
        spans.push([h0, h1])
      }
    }
  } else {
    for (let s = 0; s < barLen; s += beatSize) {
      spans.push([s, Math.min(barLen, s + beatSize)])
    }
  }

  for (const [s0, s1] of spans) {
    // Extract contiguous runs of beamable notes (!isRest && dur <= 3) inside [s0, s1)
    let run: MeasureEvent[] = []
    const flush = () => {
      if (run.length >= 2) {
        for (let i = 0; i < run.length; i++) {
          run[i].beam1 = i === 0 ? 'begin' : i === run.length - 1 ? 'end' : 'continue'
        }
        // Level-2 beams for 16th notes (dur === 1), breaking strictly on beat boundaries
        for (let i = 0; i < run.length; i++) {
          const ev = run[i]
          if (ev.dur !== 1) continue
          const myBeat = Math.floor(ev.pos / beatSize)
          const prev16 = i > 0 && run[i - 1].dur === 1 && Math.floor(run[i - 1].pos / beatSize) === myBeat
          const next16 = i < run.length - 1 && run[i + 1].dur === 1 && Math.floor(run[i + 1].pos / beatSize) === myBeat
          if (prev16 && next16) {
            ev.beam2 = 'continue'
          } else if (!prev16 && next16) {
            ev.beam2 = 'begin'
          } else if (prev16 && !next16) {
            ev.beam2 = 'end'
          } else {
            // Lone 16th inside a beamed run: forward hook or backward hook
            if (i === 0) ev.beam2 = 'forward hook'
            else if (i === run.length - 1) ev.beam2 = 'backward hook'
            else ev.beam2 = ev.pos % 2 === 0 ? 'forward hook' : 'backward hook'
          }
        }
      }
      run = []
    }

    for (const ev of events) {
      if (ev.pos < s0) continue
      if (ev.pos >= s1) break
      if (!ev.isRest && ev.dur <= 3 && ev.pos + ev.dur <= s1) {
        run.push(ev)
      } else {
        flush()
      }
    }
    flush()
  }
}

function buildHarmonyXml(label: string, semis: number, preferFlat: boolean, offsetSixteenths = 0): string {
  const transposed = transposeChord(label, semis, preferFlat)
  const parsed = parseChordForHarmony(transposed)
  if (!parsed) return ''
  const rootAlter = parsed.rootAlter ? `<root-alter>${parsed.rootAlter}</root-alter>` : ''
  const bassXml = parsed.bassStep
    ? `<bass><bass-step>${parsed.bassStep}</bass-step>${parsed.bassAlter ? `<bass-alter>${parsed.bassAlter}</bass-alter>` : ''}</bass>`
    : ''
  const offsetXml = offsetSixteenths > 0 ? `<offset>${offsetSixteenths}</offset>` : ''
  return (
    `<harmony>` +
    `<root><root-step>${parsed.rootStep}</root-step>${rootAlter}</root>` +
    `<kind text="${escapeXml(parsed.kindText)}">${parsed.kind}</kind>` +
    bassXml +
    offsetXml +
    `</harmony>`
  )
}

export interface XmlOpts {
  semis: number
  fifths: number
  /** Optional mid-song written key signature changes (0-based bar -> fifths). Falls back to static `fifths` when omitted. */
  keyChanges?: Array<{ bar: number; fifths: number }>
  bar0: number
  bar1: number
  meter?: [number, number]
  chords?: Pick<Chord, 's' | 'l'>[]
  partName?: string
  systemBreaks?: Set<number>
  /** Explicit page break bar indices (honored ONLY when carry === null) */
  pageBreaks?: Set<number>
  /** Auto-insert safe `<print new-page="yes"/>` every N systems when carry === null (e.g. 4 for 3–5 systems/page) */
  systemsPerPage?: number
}

export interface BuiltMusicXML {
  xml: string
  /** Exact 16th-note score tick of the very first MusicXML beat (accounts for anacrusis pickup!) */
  firstMeasureStartTick: number
  hasPickup: boolean
  ticksPerBar: number
  /** Bars where `<print new-page="yes"/>` was actually emitted */
  pageBreakBars: number[]
}

export function buildMusicXMLWithMeta(melody: MelNote[], o: XmlOpts): BuiltMusicXML {
  const meter: [number, number] = o.meter ?? [4, 4]
  const [meterNum, meterDen] = meter
  const barLen = ticksPerBarForMeter(meter)
  const sortedKeyChanges =
    o.keyChanges && o.keyChanges.length > 0
      ? o.keyChanges.slice().sort((a, b) => a.bar - b.bar)
      : null
  const barFifths = (bar: number): number => {
    if (!sortedKeyChanges) return o.fifths
    let f = sortedKeyChanges[0].fifths
    for (let i = 0; i < sortedKeyChanges.length; i++) {
      if (sortedKeyChanges[i].bar <= bar) f = sortedKeyChanges[i].fifths
      else break
    }
    return f
  }

  const rangeStart = o.bar0 * barLen
  const rangeEnd = o.bar1 * barLen

  // Sort defensively by onset tick
  const notes = melody
    .filter((n) => n.s < rangeEnd && n.s + n.d > rangeStart)
    .slice()
    .sort((a, b) => a.s - b.s)

  // Prepare chords sorted by onset tick, deduplicated per tick.
  // Carry the latest pre-rangeStart chord onto rangeStart when no chord already sits there
  // (e.g. pickup/anacrusis harmony `{ s: -4, l: 'B' }` when `bar0 === 0` so Bar 1 displays 'B').
  const chordByTick = new Map<number, string>()
  if (o.chords && o.chords.length > 0) {
    let preRangeChord: { s: number; l: string } | null = null
    const inRangeChords: Array<{ s: number; l: string }> = []
    for (const c of o.chords) {
      if (!c.l) continue
      if (c.s < rangeStart) {
        if (!preRangeChord || c.s >= preRangeChord.s) {
          preRangeChord = { s: c.s, l: c.l }
        }
      } else if (c.s < rangeEnd) {
        inRangeChords.push({ s: c.s, l: c.l })
      }
    }
    inRangeChords.sort((a, b) => a.s - b.s)
    for (const c of inRangeChords) {
      chordByTick.set(c.s, c.l)
    }
    if (preRangeChord && !chordByTick.has(rangeStart)) {
      chordByTick.set(rangeStart, preRangeChord.l)
    }
  }
  const chordTicks = Array.from(chordByTick.keys()).sort((a, b) => a - b)

  // Detect anacrusis (pickup measure when bar0 < 0 and first note enters partway through bar0)
  let hasPickup = false
  let pickupStartRel = 0
  if (o.bar0 < 0 && notes.length > 0) {
    const firstBarEnd = (o.bar0 + 1) * barLen
    const firstNote = notes[0]
    if (firstNote.s >= rangeStart && firstNote.s < firstBarEnd) {
      const rel = firstNote.s - rangeStart
      if (rel > 0 && rel < barLen) {
        hasPickup = true
        pickupStartRel = rel
      }
    }
  }
  const firstMeasureStartTick = rangeStart + (hasPickup ? pickupStartRel : 0)

  const measures: string[] = []
  const pageBreakBars: number[] = []
  let ni = 0
  let restId = 0
  let carry: { note: MelNote; remain: number; k: number } | null = null
  let systemsOnPage = 1
  const targetSpp = o.systemsPerPage && o.systemsPerPage > 0 ? o.systemsPerPage : 0

  let prevFifths = barFifths(o.bar0)

  for (let bar = o.bar0; bar < o.bar1; bar++) {
    const curFifths = barFifths(bar)
    const preferFlat = curFifths < 0
    const defaultAlter = keyDefaultAlter(curFifths)
    const keyChangedHere = bar > o.bar0 && curFifths !== prevFifths
    const keyChangesNextBar = bar + 1 < o.bar1 && barFifths(bar + 1) !== curFifths

    const isPickupBar = hasPickup && bar === o.bar0
    const start = bar * barLen
    const end = start + barLen
    let pos = isPickupBar ? pickupStartRel : 0
    const events: MeasureEvent[] = []

    const pushNote = (n: MelNote, len: number, tieStart: boolean, tieStop: boolean, k: number) => {
      const sp = spell(n.p + o.semis, curFifths)
      const list = splitDuration(pos, len, false, meter, false)
      for (let i = 0; i < list.length; i++) {
        const d = list[i]
        const id = k === 0 && i === 0 ? n.id : `${n.id}-t${k}-${i}`
        const ts = tieStop || i > 0
        const tst = tieStart || i < list.length - 1
        events.push({
          isRest: false,
          isFullBarRest: false,
          id,
          pos,
          dur: d,
          step: sp.step,
          alter: sp.alter,
          octave: sp.octave,
          tieStart: tst,
          tieStop: ts,
        })
        pos += d
      }
    }

    const pushRest = (len: number, followedByNote: boolean) => {
      if (len <= 0) return
      const isWholeBar = !isPickupBar && pos === 0 && len === barLen
      if (isWholeBar) {
        events.push({
          isRest: true,
          isFullBarRest: true,
          id: `r${restId++}`,
          pos: 0,
          dur: barLen,
          tieStart: false,
          tieStop: false,
        })
        pos += barLen
        return
      }
      const list = splitDuration(pos, len, true, meter, followedByNote)
      for (const d of list) {
        events.push({
          isRest: true,
          isFullBarRest: false,
          id: `r${restId++}`,
          pos,
          dur: d,
          tieStart: false,
          tieStop: false,
        })
        pos += d
      }
    }

    // Decide break element BEFORE consuming `carry` — critical!
    // Verovio 6.4.1 drops incoming tie curves when `<print new-page="yes"/>` falls on a carried tie.
    let brk = ''
    const isSysBreak = bar !== o.bar0 && Boolean(o.systemBreaks?.has(bar))
    if (isSysBreak) {
      const wantExplicitPage = Boolean(o.pageBreaks?.has(bar))
      const wantAutoPage = targetSpp > 0 && systemsOnPage >= targetSpp
      if ((wantExplicitPage || wantAutoPage) && carry === null) {
        brk = '<print new-page="yes"/>'
        pageBreakBars.push(bar)
        systemsOnPage = 1
      } else {
        brk = '<print new-system="yes"/>'
        systemsOnPage++
      }
    } else if (bar !== o.bar0 && o.pageBreaks?.has(bar) && carry === null) {
      brk = '<print new-page="yes"/>'
      pageBreakBars.push(bar)
      systemsOnPage = 1
    }

    // Handle tie carried across barline from previous measure
    if (carry) {
      const len = Math.min(carry.remain, barLen - pos)
      pushNote(carry.note, len, carry.remain > len, true, carry.k)
      carry = carry.remain > len ? { note: carry.note, remain: carry.remain - len, k: carry.k + 1 } : null
    }

    // Emit notes starting inside this measure
    while (ni < notes.length && notes[ni].s < end) {
      const n = notes[ni++]
      let rel = n.s - start
      let noteDur = n.d
      // Clip note that started before bar0 range
      if (rel < pos) {
        const overlapEnd = rel + noteDur
        if (overlapEnd <= pos) continue
        noteDur = overlapEnd - pos
        rel = pos
      }
      if (rel > pos) {
        pushRest(rel - pos, true)
      }
      const avail = barLen - pos
      if (avail <= 0) break
      if (noteDur > avail) {
        pushNote(n, avail, true, false, 0)
        carry = { note: n, remain: noteDur - avail, k: 1 }
      } else {
        pushNote(n, noteDur, false, false, 0)
      }
    }

    // Fill remainder of measure with rests if needed
    if (pos < barLen && !carry) {
      pushRest(barLen - pos, false)
    }

    // Compute explicit beat-grouped beams for this measure
    assignBeams(events, meter, barLen)

    // Collect chords falling inside this measure's active span [measureStartTick, end)
    const measureStartTick = start + (isPickupBar ? pickupStartRel : 0)
    const barChords: { rel: number; label: string }[] = []
    for (const ct of chordTicks) {
      if (ct < measureStartTick) continue
      if (ct >= end) break
      barChords.push({ rel: ct - start, label: chordByTick.get(ct)! })
    }
    let ci = 0

    // Serialize events + interleaved native <harmony> elements with textbook per-measure accidental tracking
    const barAlter = new Map<string, number>()
    const parts: string[] = []
    for (let ei = 0; ei < events.length; ei++) {
      const ev = events[ei]
      const evEnd = ev.pos + ev.dur
      // Emit any chords that fall before or inside this event
      while (ci < barChords.length && barChords[ci].rel < evEnd) {
        const offset = Math.max(0, barChords[ci].rel - ev.pos)
        const hXml = buildHarmonyXml(barChords[ci].label, o.semis, preferFlat, offset)
        if (hXml) parts.push(hXml)
        ci++
      }

      if (ev.isRest) {
        if (ev.isFullBarRest) {
          parts.push(`<note id="${ev.id}"><rest measure="yes"/><duration>${ev.dur}</duration></note>`)
        } else {
          const [type, dot] = TYPES[ev.dur] ?? ['16th', false]
          parts.push(
            `<note id="${ev.id}"><rest/><duration>${ev.dur}</duration><type>${type}</type>${dot ? '<dot/>' : ''}</note>`,
          )
        }
      } else {
        const [type, dot] = TYPES[ev.dur] ?? ['16th', false]
        const step = ev.step ?? 'C'
        const octave = ev.octave ?? 4
        const alter = ev.alter ?? 0
        const keyDef = defaultAlter[step] ?? 0
        const k = `${step}${octave}`
        const prev = barAlter.get(k) ?? keyDef
        let accidXml = ''
        if (ev.tieStop) {
          // Courtesy reminder only on beat 1 of a new system/page when chromatic
          if (ev.pos === 0 && brk !== '' && alter !== keyDef) {
            const acc = ACCID_NAME[alter]
            if (acc) accidXml = `<accidental>${acc}</accidental>`
          }
          // Record active alteration so a later fresh note returning to key signature emits a cancelling accidental
          barAlter.set(k, alter)
        } else if (alter !== prev) {
          const acc = ACCID_NAME[alter]
          if (acc) accidXml = `<accidental>${acc}</accidental>`
          barAlter.set(k, alter)
        }
        const beamXml =
          (ev.beam1 ? `<beam number="1">${ev.beam1}</beam>` : '') +
          (ev.beam2 ? `<beam number="2">${ev.beam2}</beam>` : '')
        const tieXml =
          (ev.tieStop ? '<tie type="stop"/>' : '') + (ev.tieStart ? '<tie type="start"/>' : '')
        const notationsXml =
          ev.tieStop || ev.tieStart
            ? `<notations>${ev.tieStop ? '<tied type="stop"/>' : ''}${ev.tieStart ? '<tied type="start"/>' : ''}</notations>`
            : ''
        parts.push(
          `<note id="${ev.id}"><pitch><step>${step}</step>${alter ? `<alter>${alter}</alter>` : ''}<octave>${octave}</octave></pitch>` +
            `<duration>${ev.dur}</duration>${tieXml}<type>${type}</type>${dot ? '<dot/>' : ''}${accidXml}${beamXml}${notationsXml}</note>`,
        )
      }
    }

    const attrs =
      bar === o.bar0
        ? `<attributes><divisions>4</divisions><key><fifths>${curFifths}</fifths></key><time><beats>${meterNum}</beats><beat-type>${meterDen}</beat-type></time><clef><sign>G</sign><line>2</line></clef></attributes>`
        : keyChangedHere
          ? `<attributes><key><fifths>${curFifths}</fifths></key></attributes>`
          : ''

    const rightBarline = keyChangesNextBar
      ? '<barline location="right"><bar-style>light-light</bar-style></barline>'
      : ''

    // Measure number: pickup is 0 (implicit="yes"), then 1, 2, 3...
    const measureNum = isPickupBar ? 0 : hasPickup ? bar - o.bar0 : bar - o.bar0 + 1
    const implicitAttr = isPickupBar ? ' implicit="yes"' : ''
    measures.push(`<measure number="${measureNum}"${implicitAttr} id="m${bar}">${brk}${attrs}${parts.join('')}${rightBarline}</measure>`)
    prevFifths = curFifths
  }

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<score-partwise version="3.1"><part-list><score-part id="P1"><part-name>${escapeXml(o.partName ?? '')}</part-name></score-part></part-list><part id="P1">${measures.join('')}</part></score-partwise>`

  return {
    xml,
    firstMeasureStartTick,
    hasPickup,
    ticksPerBar: barLen,
    pageBreakBars,
  }
}

export function buildMusicXML(melody: MelNote[], o: XmlOpts): string {
  return buildMusicXMLWithMeta(melody, o).xml
}
