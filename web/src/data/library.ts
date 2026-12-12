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

export function writtenKey(song: Pick<SongDTO, 'key'>, presetId?: string | null, keyOffset = 0): string {
  const transpose = presetById(presetId).writtenTranspose
  try {
    const parsed = parseKey(song.key || 'C Major')
    return prettyKey(keyFromPc(parsed.tonicPc + transpose + keyOffset).name)
  } catch {
    return prettyKey(song.key || 'C')
  }
}
