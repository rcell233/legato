import type { InstrumentPresetId } from '../lib/instruments'
import type { AnalyzerOptions } from './pitch'

export type InputMode = 'midi' | 'mic' | 'listen'
export type RecordedInput = 'midi' | 'mic' | 'keyboard' | 'manual'

export const acousticInstruments = [
  { id: 'alto', name: '中音萨克斯', preset: 'alto_eb', low: 58, high: 89 },
  { id: 'tenor', name: '次中音萨克斯', preset: 'tenor_bb', low: 58, high: 89 },
  { id: 'soprano', name: '高音萨克斯', preset: 'soprano_bb', low: 58, high: 89 },
  { id: 'flute', name: '长笛', preset: 'concert', low: 60, high: 96 },
  { id: 'harmonica', name: '口琴（单音）', preset: 'concert', low: 60, high: 96 },
  { id: 'clarinet', name: 'B♭ 单簧管', preset: 'soprano_bb', low: 52, high: 91 },
  { id: 'trumpet', name: 'B♭ 小号', preset: 'soprano_bb', low: 54, high: 84 },
  { id: 'oboe', name: '双簧管', preset: 'concert', low: 58, high: 91 },
  { id: 'concert', name: '其他乐器（实音）', preset: 'concert', low: 55, high: 91 },
] as const satisfies ReadonlyArray<{ id: string; name: string; preset: InstrumentPresetId; low: number; high: number }>
export type AcousticInstrument = typeof acousticInstruments[number]['id']
export const acousticById = (id?: string | null) => acousticInstruments.find(p => p.id === id)

export interface InputPreferences extends AnalyzerOptions {
  mode: InputMode
  instrument: AcousticInstrument
  deviceId: string
  micLatencyMs: number
  calibrated: boolean
  allowOctaveError: boolean
  octaves: Record<string, -12 | 0 | 12>
}

export const inputKey = 'legato.localInput.v1'
export const initialInput: InputPreferences = {
  mode: 'midi', instrument: 'concert', deviceId: '', referenceHz: 440, gateDb: -50,
  micLatencyMs: 50, calibrated: false, allowOctaveError: false, octaves: {},
}
function bound(n: number, lo: number, hi: number, fallback: number) {
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : fallback
}
export function readInput(): InputPreferences {
  try {
    const raw = JSON.parse(localStorage.getItem(inputKey) || '{}')
    return {
      mode: raw.mode === 'mic' || raw.mode === 'listen' ? raw.mode : 'midi',
      instrument: acousticById(raw.instrument)?.id ?? 'concert',
      deviceId: typeof raw.deviceId === 'string' ? raw.deviceId : '',
      referenceHz: bound(raw.referenceHz, 430, 450, 440),
      gateDb: bound(raw.gateDb, -70, -25, -50),
      micLatencyMs: bound(raw.micLatencyMs, 0, 400, 50),
      calibrated: raw.calibrated === true,
      allowOctaveError: raw.allowOctaveError === true,
      octaves: raw.octaves && typeof raw.octaves === 'object' ? raw.octaves : {},
    }
  } catch { return initialInput }
}

export function notationText(id: InstrumentPresetId): string {
  return { concert: '实音 C', alto_eb: 'E♭ · +9', tenor_bb: 'B♭ · +14', soprano_bb: 'B♭ · +2' }[id]
}

export function inputLabel(kind?: RecordedInput | null, instrument?: string | null): string {
  if (kind === 'mic') {
    const profile = acousticById(instrument)
    return profile && profile.id !== 'concert' ? `麦克风 · ${profile.name}` : '麦克风'
  }
  return kind === 'midi' ? 'MIDI 输入' : kind === 'keyboard' ? '键盘测试' : kind === 'manual' ? '手动打卡' : ''
}
