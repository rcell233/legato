/**
 * Notation key / instrument presets & 5%–95% percentile reading-octave suggestion.
 *
 * V2 Product Model:
 * - User picks 1 of 4 clean notation key presets (`concert`, `alto_eb`, `tenor_bb`, `soprano_bb`).
 * - Switching songs NEVER silently changes the user's notation key.
 * - Transposition of played notes is handled by the EWI / instrument hardware itself (0 software MIDI pitch offset).
 * - Per-song reading octave (-12 / 0 / +12) is suggested from the 5%–95% pitch
 *   percentile (ignoring isolated MIR spikes) without shifting audio pitch.
 */

export type InstrumentPresetId =
  | 'concert'
  | 'alto_eb'
  | 'tenor_bb'
  | 'soprano_bb'

export interface InstrumentPreset {
  id: InstrumentPresetId
  name: string
  short: string
  badge: string
  description: string
  /** written = concert + writtenTranspose */
  writtenTranspose: number
  /** Alias for writtenTranspose (backward compatibility) */
  transpose: number
  /** MIDI pitch offset (concert = rawMidi + defaultSoftTranspose) when EWI hardware stays in C */
  defaultSoftTranspose: number
  /** Comfortable written MIDI range */
  low: number
  high: number
  range: [number, number]
}

export const DEFAULT_INSTRUMENT_PRESET: InstrumentPresetId = 'concert'

export const INSTRUMENT_PRESETS: InstrumentPreset[] = [
  {
    id: 'concert',
    name: '实音 C 调',
    short: 'C 调',
    badge: 'C 调',
    description: '原调直读（电吹管 / 钢琴 / 长笛等）',
    writtenTranspose: 0,
    transpose: 0,
    defaultSoftTranspose: 0,
    low: 55,
    high: 91,
    range: [55, 91],
  },
  {
    id: 'alto_eb',
    name: '中音萨克斯 E♭',
    short: '中音 E♭',
    badge: 'E♭ · 中音',
    description: 'E♭ 移调记谱（记谱 +9 半音）',
    writtenTranspose: 9,
    transpose: 9,
    defaultSoftTranspose: -9,
    low: 58,
    high: 89,
    range: [58, 89],
  },
  {
    id: 'tenor_bb',
    name: '次中音萨克斯 B♭',
    short: '次中音 B♭',
    badge: 'B♭ · 次中音',
    description: 'B♭ 移调记谱（记谱 +14 半音）',
    writtenTranspose: 14,
    transpose: 14,
    defaultSoftTranspose: -14,
    low: 58,
    high: 89,
    range: [58, 89],
  },
  {
    id: 'soprano_bb',
    name: '高音萨克斯 B♭',
    short: 'B♭ (+2)',
    badge: 'B♭ · 高音',
    description: '高音萨克斯、B♭ 单簧管和小号，记谱 +2 半音',
    writtenTranspose: 2,
    transpose: 2,
    defaultSoftTranspose: -2,
    low: 58,
    high: 89,
    range: [58, 89],
  },
]

const LEGACY_TO_PRESET: Record<string, InstrumentPresetId> = {
  concert: 'concert',
  ewi_c: 'concert',
  alto_eb: 'alto_eb',
  ewi_alto_eb: 'alto_eb',
  sax_alto_eb: 'alto_eb',
  alto: 'alto_eb',
  bari: 'alto_eb',
  tenor_bb: 'tenor_bb',
  ewi_tenor_bb: 'tenor_bb',
  sax_tenor_bb: 'tenor_bb',
  tenor: 'tenor_bb',
  soprano_bb: 'soprano_bb',
  soprano: 'soprano_bb',
}

export function presetById(id: string | null | undefined): InstrumentPreset {
  const mapped = id ? LEGACY_TO_PRESET[id] : undefined
  return (
    INSTRUMENT_PRESETS.find((p) => p.id === (mapped ?? DEFAULT_INSTRUMENT_PRESET)) ??
    INSTRUMENT_PRESETS[0]
  )
}

export function effectiveSoftTranspose(
  _preset?: InstrumentPreset,
  _ewiSoftTranspose?: boolean,
): number {
  return 0
}

export interface OctaveSuggestion {
  octave: -12 | 0 | 12
  /** 5th percentile written pitch (after octave shift) */
  p5: number
  /** 95th percentile written pitch (after octave shift) */
  p95: number
  /** Fraction of 5%–95% core notes outside comfortable range */
  outOfRange: number
  /** Fraction of 5%–95% core notes requiring ledger lines (<C4 or >A5) */
  ledgerRatio: number
}

function percentileCore(pitches: number[]): { core: number[]; p5: number; p95: number } {
  if (!pitches.length) return { core: [], p5: 60, p95: 76 }
  const sorted = [...pitches].sort((a, b) => a - b)
  const n = sorted.length
  const i5 = Math.floor((n - 1) * 0.05)
  const i95 = Math.ceil((n - 1) * 0.95)
  return {
    core: sorted.slice(i5, i95 + 1),
    p5: sorted[i5],
    p95: sorted[i95],
  }
}

/**
 * Recommend the best reading octave (`-12 | 0 | +12`) for a FIXED instrument
 * using the 5%–95% percentile pitch band (filtering out isolated 0.54% MIR spikes).
 */
export function suggestReadingOctave(
  pitches: number[],
  preset: Pick<InstrumentPreset, 'transpose' | 'low' | 'high'>,
  keyOffset = 0,
): OctaveSuggestion {
  if (!pitches.length) {
    return { octave: 0, p5: 60, p95: 76, outOfRange: 0, ledgerRatio: 0 }
  }
  const { core, p5, p95 } = percentileCore(pitches)
  const n = Math.max(1, core.length)
  const candidates: (-12 | 0 | 12)[] = [0, -12, 12]

  let best: OctaveSuggestion & { score: number } | null = null
  for (const octave of candidates) {
    const shift = preset.transpose + keyOffset + octave
    let out = 0
    let palm = 0
    let low = 0
    let ledger = 0
    let sum = 0
    for (const p of core) {
      const w = p + shift
      sum += w
      if (w < preset.low || w > preset.high) out++
      if (w >= 86) palm++
      if (w <= 61) low++
      if (w > 81 || w < 60) ledger++
    }
    const outOfRange = out / n
    const ledgerRatio = ledger / n
    // Prefer center of treble staff (~B4/C5 = 71..72), minimize out-of-range & excessive ledger lines
    const score =
      outOfRange * 12 +
      (palm / n) * 2.0 +
      (low / n) * 1.2 +
      ledgerRatio * 1.8 +
      Math.abs(sum / n - 71.5) / 12 +
      (octave !== 0 ? 0.35 : 0)

    const cand = {
      octave,
      p5: p5 + shift,
      p95: p95 + shift,
      outOfRange,
      ledgerRatio,
      score,
    }
    if (!best || cand.score < best.score) best = cand
  }

  return {
    octave: best!.octave,
    p5: best!.p5,
    p95: best!.p95,
    outOfRange: best!.outOfRange,
    ledgerRatio: best!.ledgerRatio,
  }
}

/* ==================== Legacy Compatibility Exports ==================== */

export interface Instrument {
  id: string
  name: string
  short: string
  /** written = concert + transpose */
  transpose: number
  /** comfortable written range (MIDI) */
  low: number
  high: number
}

// Preserved so existing pages/components continue compiling seamlessly during migration.
export const INSTRUMENTS: Instrument[] = [
  { id: 'concert', name: '实际音高 (C)', short: 'Concert', transpose: 0, low: 55, high: 91 },
  { id: 'soprano', name: '高音萨克斯 B♭', short: 'Soprano', transpose: 2, low: 58, high: 89 },
  { id: 'alto', name: '中音萨克斯 E♭', short: 'Alto', transpose: 9, low: 58, high: 89 },
  { id: 'tenor', name: '次中音萨克斯 B♭', short: 'Tenor', transpose: 14, low: 58, high: 89 },
  { id: 'bari', name: '上低音萨克斯 E♭', short: 'Bari', transpose: 21, low: 58, high: 89 },
]

export const SAX_IDS = ['soprano', 'alto', 'tenor', 'bari']

export interface Fit {
  inst: Instrument
  octave: number
  outOfRange: number
  palm: number
  lowStack: number
  score: number
}

export function fitInstrument(pitches: number[], inst: Instrument): Fit {
  const { core } = percentileCore(pitches)
  const arr = core.length ? core : pitches
  let best: Fit | null = null
  for (const octave of [0, -12, 12]) {
    let out = 0, palm = 0, low = 0, ledger = 0, sum = 0
    for (const p of arr) {
      const w = p + inst.transpose + octave
      sum += w
      if (w < inst.low || w > inst.high) out++
      if (w >= 86) palm++
      if (w <= 61) low++
      if (w > 81 || w < 60) ledger++
    }
    const n = Math.max(1, arr.length)
    const score =
      (out / n) * 10 +
      (palm / n) * 2 +
      (low / n) * 1.2 +
      (ledger / n) * 1.5 +
      Math.abs(sum / n - 71) / 12 +
      (octave !== 0 ? 0.35 : 0)
    const f = { inst, octave, outOfRange: out / n, palm: palm / n, lowStack: low / n, score }
    if (!best || f.score < best.score) best = f
  }
  return best!
}

export function autoInstrument(pitches: number[]): Fit {
  const fits = SAX_IDS.map((id) => fitInstrument(pitches, INSTRUMENTS.find((i) => i.id === id)!))
  fits.sort((a, b) => a.score - b.score)
  return fits[0]
}

export function instById(id: string): Instrument {
  const preset = INSTRUMENT_PRESETS.find((p) => p.id === id)
  if (preset) return preset
  return INSTRUMENTS.find((i) => i.id === id) ?? INSTRUMENT_PRESETS[0]
}
