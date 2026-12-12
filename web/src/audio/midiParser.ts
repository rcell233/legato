import { Midi } from '@tonejs/midi'
import type { MidiTrackData, SynthNoteEvent } from './types'

/**
 * Parse a standard MIDI file (.mid) binary buffer into MidiTrackData[]
 * Uses [onsetSec, durationSec, pitch, velocity(1..127)] tuple format matching demo.ts & backend.
 */
export function parseMidiArrayBuffer(buffer: ArrayBuffer): { tracks: MidiTrackData[]; duration: number } {
  const midi = new Midi(buffer)
  const tracks: MidiTrackData[] = []

  for (let i = 0; i < midi.tracks.length; i++) {
    const tr = midi.tracks[i]
    if (!tr.notes.length) continue
    const isDrum = tr.channel === 9 || tr.instrument.percussion
    const notes: [number, number, number, number][] = tr.notes.map((n) => [
      n.time,
      Math.max(0.02, n.duration),
      n.midi,
      Math.max(1, Math.min(127, Math.round(n.velocity * 127))),
    ])
    notes.sort((a, b) => a[0] - b[0])
    const baseName = tr.name?.trim() || tr.instrument.name?.trim() || (isDrum ? 'Drums' : `Track ${i + 1}`)
    tracks.push({
      name: baseName,
      program: isDrum ? 0 : (tr.instrument.number ?? 0),
      drum: isDrum,
      notes,
    })
  }

  return { tracks, duration: midi.duration || 0 }
}

/**
 * Ensure tracks have notes sorted by onset and normalized velocity/duration.
 */
export function normalizeTracks(tracks: MidiTrackData[]): MidiTrackData[] {
  return tracks.map((tr) => {
    const sorted = tr.notes
      .map(([start, dur, pitch, vel]): [number, number, number, number] => [
        Math.max(0, start),
        Math.max(0.02, dur),
        Math.max(0, Math.min(127, Math.round(pitch))),
        vel <= 1 ? Math.max(0.05, vel) : Math.max(0.05, Math.min(1, vel / 127)),
      ])
      .sort((a, b) => a[0] - b[0])
    return {
      name: tr.name,
      program: tr.program ?? 0,
      drum: Boolean(tr.drum),
      notes: sorted,
    }
  })
}

/** Returns true for the dedicated vocal/lead `melody` track in `tsumugi.mid` (NEVER matches `vocal_harmony`). */
export function isVocalMelodyTrackName(name: string): boolean {
  return /^melody$/i.test(name.trim())
}

/** Returns true for any dedicated lead melody track in MIDI (`melody` or Phase 1 fallback `Melody Guide`). */
export function isMelodyTrackName(name: string): boolean {
  return isVocalMelodyTrackName(name) || /^melody(\s+guide)?$/i.test(name.trim())
}

/** Returns true for `vocal_harmony` tracks, which are ALWAYS preserved unless manually muted. */
export function isVocalHarmonyTrackName(name: string): boolean {
  return /^vocal[_ -]?harmony$/i.test(name.trim()) || /harmony/i.test(name.trim())
}

/**
 * Remove notes from accompaniment MIDI tracks that match expected melody notes
 * (exact pitch within onset tolerance). Never touches drum tracks or tracks skipped via `skipTrack`.
 */
export function filterMelodyFromTracks(
  tracks: MidiTrackData[],
  melody: SynthNoteEvent[] | undefined,
  onsetToleranceSec = 0.085,
  skipTrack?: (track: MidiTrackData) => boolean,
): MidiTrackData[] {
  if (!melody || melody.length === 0) return tracks
  const sortedMel = melody.slice().sort((a, b) => a.t - b.t)

  return tracks.map((tr) => {
    if (tr.drum || skipTrack?.(tr)) return tr
    const filtered: [number, number, number, number][] = []
    let melIdx = 0
    for (const note of tr.notes) {
      const [tOn, , pitch] = note
      while (melIdx < sortedMel.length && sortedMel[melIdx].t < tOn - onsetToleranceSec) {
        melIdx++
      }
      let matched = false
      for (let j = melIdx; j < sortedMel.length; j++) {
        const m = sortedMel[j]
        if (m.t > tOn + onsetToleranceSec) break
        if (m.pitch === pitch) {
          matched = true
          break
        }
      }
      if (!matched) filtered.push(note)
    }
    return { ...tr, notes: filtered }
  })
}
