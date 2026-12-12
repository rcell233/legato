/** Music theory helpers for pitch spelling, keys, transposition, and MusicXML <harmony>. */

const FIFTHS_MAJOR: Record<string, number> = {
  C: 0, G: 1, D: 2, A: 3, E: 4, B: 5, 'F#': 6, 'C#': 7, F: -1, Bb: -2, Eb: -3, Ab: -4, Db: -5, Gb: -6, Cb: -7,
}
const PC_TO_MAJOR_KEY = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B']
const NAME_TO_PC: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }

export interface Key { tonicPc: number; name: string; fifths: number }

export function parseKey(s: string): Key {
  // Handles "C Major", "B Major", "A minor", "F♯ minor", "Eb:maj", "Bb", ""
  const clean = (s || 'C Major').trim().replace(/♭/g, 'b').replace(/♯/g, '#')
  if (!clean) return keyFromPc(0)
  const parts = clean.split(/[\s:]+/)
  let root = parts[0] || 'C'
  const modeStr = (parts[1] || '').toLowerCase()
  let isMinor = modeStr.startsWith('min')
  if (!modeStr && root.length >= 2 && root.endsWith('m') && !root.toLowerCase().endsWith('dim')) {
    isMinor = true
    root = root.slice(0, -1)
  }
  const base = NAME_TO_PC[root[0]?.toUpperCase()] ?? 0
  let pc = base + (root.includes('#') ? 1 : root.includes('b') ? -1 : 0)
  pc = ((pc % 12) + 12) % 12
  if (isMinor) pc = (pc + 3) % 12 // relative major for key signature
  return keyFromPc(pc)
}

export function keyFromPc(pc: number): Key {
  const norm = ((pc % 12) + 12) % 12
  const name = PC_TO_MAJOR_KEY[norm]
  return { tonicPc: norm, name, fifths: FIFTHS_MAJOR[name] }
}

export const transposeKey = (k: Key, semis: number) => keyFromPc(k.tonicPc + semis)

export const prettyKey = (name: string) => name.replace(/b/g, '♭').replace(/#/g, '♯')

const SHARP_SPELL: [string, number][] = [
  ['C', 0], ['C', 1], ['D', 0], ['D', 1], ['E', 0], ['F', 0],
  ['F', 1], ['G', 0], ['G', 1], ['A', 0], ['A', 1], ['B', 0],
]
const FLAT_SPELL: [string, number][] = [
  ['C', 0], ['D', -1], ['D', 0], ['E', -1], ['E', 0], ['F', 0],
  ['G', -1], ['G', 0], ['A', -1], ['A', 0], ['B', -1], ['B', 0],
]

export function spell(midi: number, fifths: number): { step: string; alter: number; octave: number } {
  const pc = ((midi % 12) + 12) % 12
  const [step, alter] = (fifths >= 0 ? SHARP_SPELL : FLAT_SPELL)[pc]
  const octave = Math.floor(midi / 12) - 1
  return { step, alter, octave }
}

export function midiName(midi: number, fifths = 0) {
  const s = spell(midi, fifths)
  return `${s.step}${s.alter > 0 ? '♯' : s.alter < 0 ? '♭' : ''}${s.octave}`
}

/** Transpose a chord label like "F♯m7/A" or "Bbmaj7/D" by `semis`. */
export function transposeChord(label: string, semis: number, preferFlat: boolean): string {
  const clean = label.trim()
  if (!clean || !semis) return clean
  const sharp = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B']
  const flat = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B']
  const tr = (root: string) => {
    const step = root[0].toUpperCase()
    let pc = NAME_TO_PC[step]
    if (pc === undefined) return root
    if (root.includes('♯') || root.includes('#')) pc++
    if (root.includes('♭') || root.includes('b')) pc--
    pc = (((pc + semis) % 12) + 12) % 12
    return (preferFlat ? flat : sharp)[pc]
  }
  return clean
    .replace(/^([A-Ga-g][♯♭#b]?)/, (m) => tr(m))
    .replace(/\/([A-Ga-g][♯♭#b]?)$/, (_, m) => '/' + tr(m))
}

export interface ParsedHarmony {
  rootStep: string
  rootAlter: number
  kind: string
  kindText: string
  bassStep?: string
  bassAlter?: number
}

const CHORD_KIND_MAP: Record<string, [string, string]> = {
  '': ['major', ''],
  maj: ['major', ''],
  M: ['major', ''],
  m: ['minor', 'm'],
  min: ['minor', 'm'],
  '-': ['minor', 'm'],
  '7': ['dominant', '7'],
  maj7: ['major-seventh', 'maj7'],
  M7: ['major-seventh', 'maj7'],
  'Δ7': ['major-seventh', 'maj7'],
  'Δ': ['major-seventh', 'maj7'],
  m7: ['minor-seventh', 'm7'],
  min7: ['minor-seventh', 'm7'],
  '-7': ['minor-seventh', 'm7'],
  dim: ['diminished', 'dim'],
  '°': ['diminished', 'dim'],
  dim7: ['diminished-seventh', 'dim7'],
  '°7': ['diminished-seventh', 'dim7'],
  'm7b5': ['half-diminished', 'm7♭5'],
  'm7-5': ['half-diminished', 'm7♭5'],
  'min7b5': ['half-diminished', 'm7♭5'],
  'ø': ['half-diminished', 'm7♭5'],
  'ø7': ['half-diminished', 'm7♭5'],
  hdim7: ['half-diminished', 'm7♭5'],
  aug: ['augmented', 'aug'],
  '+': ['augmented', 'aug'],
  sus4: ['suspended-fourth', 'sus4'],
  sus: ['suspended-fourth', 'sus4'],
  sus2: ['suspended-second', 'sus2'],
  '6': ['major-sixth', '6'],
  maj6: ['major-sixth', '6'],
  m6: ['minor-sixth', 'm6'],
  min6: ['minor-sixth', 'm6'],
  '9': ['dominant-ninth', '9'],
  maj9: ['major-ninth', 'maj9'],
  m9: ['minor-ninth', 'm9'],
  min9: ['minor-ninth', 'm9'],
  '11': ['dominant-11th', '11'],
  m11: ['minor-11th', 'm11'],
  '13': ['dominant-13th', '13'],
  add9: ['major', 'add9'],
  '5': ['power', '5'],
  '7sus4': ['dominant', '7sus4'],
  mMaj7: ['major-minor', 'm(maj7)'],
}

/** Parse a chord label (e.g. "F♯m7/A", "D♭maj7", "Bm7♭5") for MusicXML `<harmony>`. */
export function parseChordForHarmony(label: string): ParsedHarmony | null {
  const raw = label.trim()
  if (!raw || raw === 'N' || raw === 'X' || raw === 'none') return null
  const m = raw.match(/^([A-Ga-g])([♯♭#b]?)(.*?)(?:\/([A-Ga-g])([♯♭#b]?))?$/)
  if (!m) return null
  const rootStep = m[1].toUpperCase()
  const rootAcc = m[2] || ''
  const rootAlter = rootAcc === '#' || rootAcc === '♯' ? 1 : rootAcc === 'b' || rootAcc === '♭' ? -1 : 0
  const qualRaw = (m[3] || '').trim()
  const qualLookup = qualRaw.replace(/♭/g, 'b').replace(/♯/g, '#')
  const mapped = CHORD_KIND_MAP[qualLookup] ?? CHORD_KIND_MAP[qualRaw]
  const kind = mapped ? mapped[0] : 'other'
  const kindText = mapped ? mapped[1] : qualRaw.replace(/b/g, '♭').replace(/#/g, '♯')

  const out: ParsedHarmony = { rootStep, rootAlter, kind, kindText }
  if (m[4]) {
    out.bassStep = m[4].toUpperCase()
    const bassAcc = m[5] || ''
    out.bassAlter = bassAcc === '#' || bassAcc === '♯' ? 1 : bassAcc === 'b' || bassAcc === '♭' ? -1 : 0
  }
  return out
}
