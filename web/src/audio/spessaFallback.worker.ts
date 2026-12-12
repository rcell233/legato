/**
 * Plain-HTTP Web Worker backend for SpessaSynth + GeneralUser-GS.sf2.
 *
 * Runs `spessasynth_core`'s pure-JS `SpessaSynthProcessor` off the main thread
 * without requiring `AudioWorklet` or HTTPS, rendering stereo PCM in exact 128-sample
 * quanta for `ScriptProcessorNode` playback on LAN HTTP origins.
 */

import {
  BasicSoundBank,
  SoundBankLoader,
  SpessaSynthProcessor,
  type MIDIController,
} from 'spessasynth_core'

const QUANTUM_FRAMES = 128

export type SpessaWorkerInMessage =
  | { type: 'init'; sampleRate: number; sf2Buf: ArrayBuffer }
  | { type: 'noteOn'; ch: number; note: number; vel: number }
  | { type: 'noteOff'; ch: number; note: number }
  | { type: 'programChange'; ch: number; prog: number }
  | { type: 'controllerChange'; ch: number; cc: number; val: number }
  | { type: 'pitchWheel'; ch: number; val: number }
  | { type: 'addNewChannel' }
  | { type: 'stopAll'; force: boolean }
  | { type: 'render'; frames: number }
  | { type: 'dispose' }

export type SpessaWorkerOutMessage =
  | { type: 'ready' }
  | { type: 'error'; message: string }
  | { type: 'audio'; left: Float32Array; right: Float32Array }

let proc: SpessaSynthProcessor | null = null

const workerSelf = self as unknown as {
  onmessage: ((ev: MessageEvent<SpessaWorkerInMessage>) => void) | null
  postMessage: (msg: SpessaWorkerOutMessage, transfer?: Transferable[]) => void
}

workerSelf.onmessage = async (ev: MessageEvent<SpessaWorkerInMessage>) => {
  const msg = ev.data
  if (!msg) return

  switch (msg.type) {
    case 'init': {
      try {
        if (proc) {
          try { proc.destroy() } catch { /* ignore */ }
          proc = null
        }
        await BasicSoundBank.ready
        const bank = SoundBankLoader.fromArrayBuffer(msg.sf2Buf)
        const nextProc = new SpessaSynthProcessor(msg.sampleRate)
        await nextProc.ready
        nextProc.soundBankManager.addSoundBank(bank, 'main')
        proc = nextProc
        workerSelf.postMessage({ type: 'ready' })
      } catch (err) {
        workerSelf.postMessage({
          type: 'error',
          message: err instanceof Error ? err.message : String(err),
        })
      }
      break
    }
    case 'noteOn': {
      proc?.noteOn(msg.ch, msg.note, msg.vel)
      break
    }
    case 'noteOff': {
      proc?.noteOff(msg.ch, msg.note)
      break
    }
    case 'programChange': {
      proc?.programChange(msg.ch, msg.prog)
      break
    }
    case 'controllerChange': {
      proc?.controllerChange(msg.ch, msg.cc as MIDIController, msg.val)
      break
    }
    case 'pitchWheel': {
      proc?.pitchWheel(msg.ch, msg.val)
      break
    }
    case 'addNewChannel': {
      proc?.createMIDIChannel()
      break
    }
    case 'stopAll': {
      proc?.stopAll(msg.force)
      break
    }
    case 'render': {
      const frames = Math.max(QUANTUM_FRAMES, msg.frames | 0)
      const left = new Float32Array(frames)
      const right = new Float32Array(frames)
      if (proc) {
        for (let offset = 0; offset < frames; offset += QUANTUM_FRAMES) {
          const count = Math.min(QUANTUM_FRAMES, frames - offset)
          proc.process(left, right, offset, count)
        }
      }
      workerSelf.postMessage({ type: 'audio', left, right }, [left.buffer, right.buffer])
      break
    }
    case 'dispose': {
      if (proc) {
        try { proc.destroy() } catch { /* ignore */ }
        proc = null
      }
      break
    }
  }
}
