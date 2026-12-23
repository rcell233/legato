/** Song DTO types and key helpers for V2 5-preset instrument identity. */
import type { SongDTO, SongStatus } from '../api/types'
import { presetById } from '../lib/instruments'
import { keyFromPc, parseKey, prettyKey } from '../lib/theory'

export type Song = SongDTO
export type Status = SongStatus

export function presetShortLabel(presetId?: string | null): string {
  return presetById(presetId).short
}

export function presetWrittenTranspose(presetId?: string | null): number {
  return presetById(presetId).writtenTranspose
}

// Use the same enharmonic spelling as the score renderer. A key like G has
// a sharp in its signature even though there is no sharp in its name.
const signatures = Array.from({ length: 12 }, (_, pc) => keyFromPc(pc))
const byFifths = [...signatures].sort((a, b) => a.fifths - b.fifths)
export const signatureOptions = [
  { value: 'all', label: '全部' },
  { value: 'sharp', label: '升号调', hint: '♯' },
  { value: 'flat', label: '降号调', hint: '♭' },
  ...[...byFifths.filter(k => k.fifths >= 0), ...byFifths.filter(k => k.fifths < 0).reverse()].map(k => ({
    value: k.name,
    label: prettyKey(k.name),
    hint: k.fifths === 0 ? '无升降号' : `${Math.abs(k.fifths)} 个${k.fifths > 0 ? '升' : '降'}号`,
  })),
]

export function normalizeSignature(value: unknown): string {
  return typeof value === 'string' && signatureOptions.some(o => o.value === value) ? value : 'all'
}

export function concertKeyPcs(filter: string, presetId: string): number[] | undefined {
  if (filter === 'all') return undefined
  const transpose = presetWrittenTranspose(presetId)
  return signatures.filter(({ tonicPc }) => {
    const key = keyFromPc(tonicPc + transpose)
    if (filter === 'sharp') return key.fifths > 0
    if (filter === 'flat') return key.fifths < 0
    return key.name === filter
  }).map(key => key.tonicPc)
}

export function writtenKey(song: Pick<SongDTO, 'key'>, presetId?: string | null, keyOffset = 0): string {
  const transpose = presetById(presetId).writtenTranspose
  try {
    const parsed = parseKey(song.key || 'C Major')
    return prettyKey(keyFromPc(parsed.tonicPc + transpose + keyOffset).name)
  } catch {
    return prettyKey(song.key || 'C')
  }
}
