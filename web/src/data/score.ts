/** Real backend score preparation & TimeMap interpolation (replaces mock demo.ts). */
import type { ChordDTO, LyricLineDTO, MelNoteDTO, ScoreModelDTO, SectionDTO, TimeMapDTO, TrackDTO } from '../api/types'
import { TimeMapHelper } from '../audio/timemap'
import { parseKey, transposeKey } from '../lib/theory'
import { bisect, clamp } from '../lib/util'

export type MelNote = MelNoteDTO
export type Chord = ChordDTO
export type Track = TrackDTO
export type Section = SectionDTO
export type LyricLine = LyricLineDTO

export interface KeySegment {
  bar: number
  tick: number
  s: number
  key: string
}

export interface WrittenKeyChange {
  bar: number
  name: string
  fifths: number
}

export interface PreparedScore {
  id: string
  title: string
  artist: string
  duration: number
  beats: number[]
  firstDownbeatIndex: number
  meter: [number, number]
  ticksPerBar: number
  key: string
  keySegments: KeySegment[]
  melody: MelNote[]
  chords: Chord[]
  tracks: Track[]
  lyrics: LyricLine[]
  bar0: number
  bar1: number
  bpm: number
  sections: Section[]
  tickToTime: (s: number) => number
  timeToTick: (t: number) => number
}

/**
 * Resolve concert-pitch `keySegments` into written key-signature changes for a target
 * transposition (`writtenSemis`) over `[bar0, bar1)`.
 * Clamps the active opening key to `bar0` and coalesces consecutive segments with
 * identical `fifths` (e.g. relative major/minor `D:major <-> B:minor`) so zero
 * redundant key-signature redraws are emitted.
 */
export function resolveWrittenKeyChanges(
  keySegments: KeySegment[] | null | undefined,
  fallbackKey: string,
  writtenSemis: number,
  bar0: number,
  bar1: number,
): WrittenKeyChange[] {
  const segs =
    keySegments && keySegments.length > 0
      ? keySegments
      : [{ bar: bar0, tick: 0, s: 0, key: fallbackKey || 'C Major' }]

  let openingSeg: KeySegment = segs[0]
  const inRange: KeySegment[] = []
  for (const seg of segs) {
    if (seg.bar <= bar0) {
      openingSeg = seg
    } else if (seg.bar < bar1) {
      inRange.push(seg)
    }
  }

  const rawList: Array<{ bar: number; key: string }> = [
    { bar: bar0, key: openingSeg.key },
    ...inRange.map((seg) => ({ bar: seg.bar, key: seg.key })),
  ]

  const out: WrittenKeyChange[] = []
  for (const item of rawList) {
    const k = transposeKey(parseKey(item.key), writtenSemis)
    if (out.length > 0 && out[out.length - 1].fifths === k.fifths) {
      continue
    }
    out.push({ bar: item.bar, name: k.name, fifths: k.fifths })
  }

  if (out.length === 0) {
    const k = transposeKey(parseKey(fallbackKey || 'C Major'), writtenSemis)
    out.push({ bar: bar0, name: k.name, fifths: k.fifths })
  }
  return out
}

/** Look up the active written key change at a given 0-based `bar` index. */
export function keyAtBar(
  changes: readonly WrittenKeyChange[] | null | undefined,
  bar: number,
): WrittenKeyChange | null {
  if (!changes || changes.length === 0) return null
  let cur = changes[0]
  for (let i = 1; i < changes.length; i++) {
    if (changes[i].bar <= bar) {
      cur = changes[i]
    } else {
      break
    }
  }
  return cur
}

export function prepareScore(
  score: ScoreModelDTO,
  meta: { id: string; title: string; artist: string; duration?: number },
  timemap?: TimeMapDTO | null,
): PreparedScore {
  const rawBeats = score.beats && score.beats.length >= 2 ? score.beats : [0, 0.5, 1.0, 1.5]
  const n = rawBeats.length
  const db = clamp(score.firstDownbeatIndex ?? 0, 0, Math.max(0, n - 1))
  const first = Math.max(0.05, rawBeats[1] - rawBeats[0])
  const last = Math.max(0.05, rawBeats[n - 1] - rawBeats[n - 2])
  const meterNum = score.meter?.[0] || 4
  const meterDen = score.meter?.[1] || 4
  const ticksPerBeat = 16 / meterDen
  const ticksPerBar = Math.max(4, Math.round(meterNum * ticksPerBeat))

  const beatToTime = (b: number) => {
    if (b <= 0) return rawBeats[0] + b * first
    if (b >= n - 1) return rawBeats[n - 1] + (b - (n - 1)) * last
    const i = Math.floor(b)
    return rawBeats[i] + (b - i) * (rawBeats[i + 1] - rawBeats[i])
  }

  const timeToBeat = (t: number) => {
    if (t <= rawBeats[0]) return (t - rawBeats[0]) / first
    if (t >= rawBeats[n - 1]) return n - 1 + (t - rawBeats[n - 1]) / last
    const i = bisect(rawBeats, t)
    if (i < 0) return 0
    if (i >= n - 1) return n - 1
    const span = rawBeats[i + 1] - rawBeats[i]
    return span > 0 ? i + (t - rawBeats[i]) / span : i
  }

  const tmHelper =
    timemap?.anchors && timemap.anchors.length >= 2
      ? TimeMapHelper.fromTimeMapJson(timemap)
      : null

  const tickToTime = tmHelper
    ? (s: number) => tmHelper.sixteenth2t(s)
    : (s: number) => beatToTime(db + s / ticksPerBeat)
  const timeToTick = tmHelper
    ? (t: number) => tmHelper.t2sixteenth(t)
    : (t: number) => (timeToBeat(t) - db) * ticksPerBeat

  const melody: MelNote[] = (score.melody ?? []).map((m, idx) => {
    const s = m.s ?? Math.round((m.tick ?? 0) / 120)
    const d = Math.max(1, m.d ?? Math.round((m.dur ?? 120) / 120))
    const p = m.p ?? m.pitch ?? 60
    const tr = (m.tr ?? m.track ?? 1) as 0 | 1
    const t = m.t ?? tickToTime(s)
    const te = m.te ?? m.tEnd ?? tickToTime(s + d)
    return {
      ...m,
      id: m.id || `m${String(idx + 1).padStart(4, '0')}`,
      s,
      d,
      p,
      tr,
      t,
      te,
      tick: m.tick ?? s * 120,
      dur: m.dur ?? d * 120,
      pitch: p,
      track: tr,
      tEnd: te,
    }
  })

  const chords: Chord[] = (score.chords ?? []).map((c) => ({
    ...c,
    s: c.s ?? Math.round((c.tick ?? 0) / 120),
    l: c.l ?? c.label ?? '',
  })).filter((c) => Boolean(c.l))

  let bar0 = score.bar0 ?? 0
  let bar1 = score.bar1 ?? 1
  if (melody.length) {
    if (score.bar0 == null) bar0 = Math.min(0, Math.floor(melody[0].s / ticksPerBar))
    const lastNote = melody[melody.length - 1]
    if (score.bar1 == null) bar1 = Math.floor((lastNote.s + lastNote.d - 1) / ticksPerBar) + 1
  }
  bar1 = Math.max(bar0 + 1, bar1)

  const intervals = rawBeats.slice(1).map((b, i) => b - rawBeats[i]).filter((x) => x > 0.05).sort((a, b) => a - b)
  const medianBeat = intervals.length ? intervals[Math.floor(intervals.length / 2)] : 0.5
  const bpm = score.bpm && score.bpm > 0 ? Math.round(score.bpm) : Math.round(60 / medianBeat)

  const sections: Section[] =
    score.sections && score.sections.length > 0
      ? score.sections
      : [
          {
            id: `${meta.id}-s0`,
            label: 'Full',
            kind: 'verse',
            bar0,
            bar1,
            source: melody.some((m) => m.tr === 0) ? (melody.some((m) => m.tr === 1) ? 'mixed' : 'vocal') : 'inst',
            difficulty: 5,
            nps: 2,
            maxLeap: 7,
            bpm,
            radar: [0.5, 0.5, 0.5, 0.5, 0.5, 0.5],
          },
        ]

  const duration = meta.duration || score.duration || rawBeats[n - 1] || tickToTime(bar1 * ticksPerBar)

  // Parse, sort, deduplicate (last wins), and filter <4-bar passing key flickers
  const parsedKeySegs: KeySegment[] = []
  for (const seg of score.keySegments ?? []) {
    if (!seg || !seg.key) continue
    const tick = Number.isFinite(seg.tick) ? seg.tick : 0
    const s = Math.round(tick / 120)
    const bar = Math.round(s / ticksPerBar)
    // Generated scores already supply the relative major. Do not shift minor signatures twice.
    parsedKeySegs.push({ bar, tick, s, key: seg.major || seg.key })
  }
  parsedKeySegs.sort((a, b) => a.bar - b.bar)
  const dedupedKeySegs: KeySegment[] = []
  for (const seg of parsedKeySegs) {
    if (dedupedKeySegs.length > 0 && dedupedKeySegs[dedupedKeySegs.length - 1].bar === seg.bar) {
      dedupedKeySegs[dedupedKeySegs.length - 1] = seg
    } else {
      dedupedKeySegs.push(seg)
    }
  }
  const keySegments: KeySegment[] = []
  for (let i = 0; i < dedupedKeySegs.length; i++) {
    const seg = dedupedKeySegs[i]
    if (i === 0) {
      keySegments.push(seg)
      continue
    }
    const nextBar = i + 1 < dedupedKeySegs.length ? dedupedKeySegs[i + 1].bar : bar1
    if (nextBar - seg.bar < 4) continue
    keySegments.push(seg)
  }
  if (keySegments.length === 0) {
    keySegments.push({
      bar: bar0,
      tick: bar0 * ticksPerBar * 120,
      s: bar0 * ticksPerBar,
      key: score.key || 'C Major',
    })
  }

  return {
    id: meta.id,
    title: meta.title,
    artist: meta.artist,
    duration,
    beats: rawBeats,
    firstDownbeatIndex: db,
    meter: score.meter ?? [4, 4],
    ticksPerBar,
    key: score.key || 'C Major',
    keySegments,
    melody,
    chords,
    tracks: score.tracks ?? [],
    lyrics: score.lyrics ?? [],
    bar0,
    bar1,
    bpm,
    sections,
    tickToTime,
    timeToTick,
  }
}
