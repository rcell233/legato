import type { ClockSnapshot } from '../audio/types'

/** Convert a captured sample time to the song position. The calibrated round-trip
 * includes the output leg; the playhead already follows what was heard. */
export function micSourceTime(time: number, clock: ClockSnapshot, latencyMs: number) {
  if (!clock.playing || clock.waiting) return clock.sourceTime
  const delta = time - clock.contextTime + clock.outputLatencySec - latencyMs / 1000
  return Math.max(0, clock.sourceTime + delta * clock.rate)
}

export function micPerformanceTime(time: number, ctx: AudioContext) {
  return performance.now() + (time - ctx.currentTime) * 1000
}
