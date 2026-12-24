import { micSourceTime } from './clock'
import { NoteJudge } from '../midi/NoteJudge'
import type { ClockSnapshot } from '../audio/types'

let checks = 0
function near(actual: number, expected: number, message: string) {
  if (Math.abs(actual - expected) > 1e-6 || !Number.isFinite(actual)) {
    throw new Error(`${message}: got ${actual}, expected ${expected}`)
  }
  checks++
}

for (const rate of [0.5, 0.8, 1, 1.25, 1.5]) {
  const snapshot: ClockSnapshot = {
    playing: true, waiting: false, contextTime: 8, sourceTime: 4, rate,
    startCtxTime: 0, startSourceTime: 0, outputLatencySec: 0.04,
  }
  near(micSourceTime(7.95, snapshot, 90), 4 - 0.1 * rate, 'round trip already includes output')
  near(micSourceTime(7.95, { ...snapshot, waiting: true }, 90), 4, 'frozen target')
  near(micSourceTime(7.95, { ...snapshot, playing: false }, 90), 4, 'paused playhead')
  near(micSourceTime(7.95, { ...snapshot, sourceTime: 0.01 }, 90), 0, 'song start')

  // Confirmed onsets reach the judge while note expiry deliberately trails by 115 ms.
  const judge = new NoteJudge([], { rate, enabled: true })
  for (let i = 0; i < 32; i++) {
    const time = i / 2
    judge.onNoteOn({
      type: 'noteon', pitch: 69, rawPitch: 69, velocity: 0.8, channel: 1,
      performanceTime: time * 1000, sourceTime: time * rate,
    })
    judge.advance((time - 0.115) * rate)
    judge.advance((time + 0.25) * rate)
  }
  judge.advance(16 * rate)
  near(judge.getStats().activePlaySec, 16, 'delayed expiry must never double-count a note attack')
  judge.seekTo(4 * rate)
  judge.advance(4 * rate)
  judge.advance(4.5 * rate)
  near(judge.getStats().activePlaySec, 16.5, 'seek starts a new interval')
}
console.log(`Input timing checks: ${checks}`)
