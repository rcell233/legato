import {
  canUseSpessaSynth,
  ensureSpessaReady,
  gainToMidiCC7,
  getSpessaIfReady,
  SPESSA_MONITOR_CHANNEL,
} from '../audio/spessaBridge'
import { midiToFreq } from '../audio/synth'
import type { MidiInputManager } from './MidiInputManager'
import type { MonitorPatchName, MonitorSynthConfig } from './types'

const PATCH_TO_GM_PROGRAM: Record<string, number> = {
  'Tenor Sax · Breath': 66,
  'Alto Sax · Breath': 65,
  'Alto Sax': 65,
  'Soprano Sax': 64,
  Flute: 73,
  'Warm Lead': 80,
  'Synth Lead': 81,
  Lyricon: 81,
}

interface PatchPreset {
  osc1Type: OscillatorType
  osc2Type: OscillatorType
  osc2Ratio: number       // frequency multiplier (e.g. 1, 2, 0.5)
  osc2DetuneCents: number
  osc2Mix: number
  baseCutoffHz: number
  breathCutoffHz: number
  filterQ: number
  attackSec: number
  releaseSec: number
  glideSec: number
  vibratoDepthCents: number
  vibratoRateHz: number
  breathNoiseMix: number
}

const PATCH_PRESETS: Record<string, PatchPreset> = {
  'Tenor Sax · Breath': {
    osc1Type: 'sawtooth',
    osc2Type: 'triangle',
    osc2Ratio: 0.5,
    osc2DetuneCents: 3,
    osc2Mix: 0.34,
    baseCutoffHz: 320,
    breathCutoffHz: 2600,
    filterQ: 2.3,
    attackSec: 0.018,
    releaseSec: 0.065,
    glideSec: 0.014,
    vibratoDepthCents: 7,
    vibratoRateHz: 5.1,
    breathNoiseMix: 0.05,
  },
  'Alto Sax · Breath': {
    osc1Type: 'sawtooth',
    osc2Type: 'triangle',
    osc2Ratio: 1,
    osc2DetuneCents: 4,
    osc2Mix: 0.42,
    baseCutoffHz: 440,
    breathCutoffHz: 3400,
    filterQ: 2.6,
    attackSec: 0.015,
    releaseSec: 0.06,
    glideSec: 0.012,
    vibratoDepthCents: 8,
    vibratoRateHz: 5.4,
    breathNoiseMix: 0.045,
  },
  'Alto Sax': {
    osc1Type: 'sawtooth',
    osc2Type: 'triangle',
    osc2Ratio: 1,
    osc2DetuneCents: 4,
    osc2Mix: 0.42,
    baseCutoffHz: 440,
    breathCutoffHz: 3400,
    filterQ: 2.6,
    attackSec: 0.015,
    releaseSec: 0.06,
    glideSec: 0.012,
    vibratoDepthCents: 8,
    vibratoRateHz: 5.4,
    breathNoiseMix: 0.045,
  },
  'Soprano Sax': {
    osc1Type: 'sawtooth',
    osc2Type: 'triangle',
    osc2Ratio: 1,
    osc2DetuneCents: -3,
    osc2Mix: 0.35,
    baseCutoffHz: 600,
    breathCutoffHz: 4200,
    filterQ: 2.9,
    attackSec: 0.013,
    releaseSec: 0.055,
    glideSec: 0.01,
    vibratoDepthCents: 9,
    vibratoRateHz: 5.6,
    breathNoiseMix: 0.04,
  },
  Flute: {
    osc1Type: 'sine',
    osc2Type: 'triangle',
    osc2Ratio: 2,
    osc2DetuneCents: 0,
    osc2Mix: 0.16,
    baseCutoffHz: 900,
    breathCutoffHz: 4600,
    filterQ: 0.9,
    attackSec: 0.028,
    releaseSec: 0.075,
    glideSec: 0.016,
    vibratoDepthCents: 10,
    vibratoRateHz: 5.2,
    breathNoiseMix: 0.11,
  },
  'Warm Lead': {
    osc1Type: 'sawtooth',
    osc2Type: 'sawtooth',
    osc2Ratio: 1,
    osc2DetuneCents: 9,
    osc2Mix: 0.65,
    baseCutoffHz: 520,
    breathCutoffHz: 3800,
    filterQ: 1.8,
    attackSec: 0.012,
    releaseSec: 0.08,
    glideSec: 0.018,
    vibratoDepthCents: 6,
    vibratoRateHz: 5.0,
    breathNoiseMix: 0.0,
  },
  'Synth Lead': {
    osc1Type: 'sawtooth',
    osc2Type: 'square',
    osc2Ratio: 1,
    osc2DetuneCents: 7,
    osc2Mix: 0.35,
    baseCutoffHz: 550,
    breathCutoffHz: 4800,
    filterQ: 2.4,
    attackSec: 0.01,
    releaseSec: 0.07,
    glideSec: 0.015,
    vibratoDepthCents: 6,
    vibratoRateHz: 5.3,
    breathNoiseMix: 0.0,
  },
  Lyricon: {
    osc1Type: 'sawtooth',
    osc2Type: 'square',
    osc2Ratio: 1,
    osc2DetuneCents: 2,
    osc2Mix: 0.45,
    baseCutoffHz: 380,
    breathCutoffHz: 5200,
    filterQ: 3.1,
    attackSec: 0.01,
    releaseSec: 0.055,
    glideSec: 0.01,
    vibratoDepthCents: 8,
    vibratoRateHz: 5.5,
    breathNoiseMix: 0.02,
  },
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

/**
 * Ultra-low-latency monophonic Web Audio wind / sax monitor synthesizer
 * for silent MIDI wind controllers (Akai EWI USB, MIDI keyboards, etc.).
 *
 * Uses continuously running oscillators gated through a breath-modulated
 * resonant low-pass filter and smooth amplitude envelope so note-on latency
 * is < 2ms with zero clicks and authentic legato pitch transitions.
 */
export class MonitorSynth {
  private readonly getContext: () => AudioContext
  private config: MonitorSynthConfig = {
    enabled: true,
    patch: 'Tenor Sax · Breath',
    volume: 0.7,
    pitchBendRange: 2,
  }

  private initialized = false
  private osc1: OscillatorNode | null = null
  private osc2: OscillatorNode | null = null
  private osc2Gain: GainNode | null = null
  private noiseSource: AudioBufferSourceNode | null = null
  private noiseFilter: BiquadFilterNode | null = null
  private noiseGain: GainNode | null = null
  private lfo: OscillatorNode | null = null
  private lfoGain: GainNode | null = null
  private filter: BiquadFilterNode | null = null
  private voiceGain: GainNode | null = null
  private masterGain: GainNode | null = null

  private activePitch: number | null = null
  private spessaActivePitch: number | null = null
  private spessaLastProgram: number | null = null
  private spessaBendRangeApplied: number | null = null
  private spessaTriggered = false
  private noteVelocity = 0.8
  private breathValue = 0.75
  private hasBreathInput = false
  private pitchBendSemis = 0

  constructor(getContext: () => AudioContext, initial?: Partial<MonitorSynthConfig>) {
    this.getContext = getContext
    if (initial) {
      this.config = { ...this.config, ...initial }
    }
  }

  private getPreset(): PatchPreset {
    return PATCH_PRESETS[this.config.patch] ?? PATCH_PRESETS['Tenor Sax · Breath']
  }

  private ensureGraph(): AudioContext {
    const ctx = this.getContext()
    if (ctx.state === 'suspended') {
      void ctx.resume()
    }
    if (this.initialized) return ctx

    const preset = this.getPreset()

    const osc1 = ctx.createOscillator()
    const osc2 = ctx.createOscillator()
    const osc2Gain = ctx.createGain()
    const filter = ctx.createBiquadFilter()
    const voiceGain = ctx.createGain()
    const masterGain = ctx.createGain()

    // Subtle breath noise generator (adds realism for flute / sax)
    const noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate)
    const ch = noiseBuf.getChannelData(0)
    for (let i = 0; i < ch.length; i++) ch[i] = Math.random() * 2 - 1
    const noiseSource = ctx.createBufferSource()
    noiseSource.buffer = noiseBuf
    noiseSource.loop = true
    const noiseFilter = ctx.createBiquadFilter()
    noiseFilter.type = 'bandpass'
    noiseFilter.frequency.value = 2400
    noiseFilter.Q.value = 1.6
    const noiseGain = ctx.createGain()
    noiseGain.gain.value = preset.breathNoiseMix

    // Vibrato LFO
    const lfo = ctx.createOscillator()
    const lfoGain = ctx.createGain()
    lfo.type = 'sine'
    lfo.frequency.value = preset.vibratoRateHz
    lfoGain.gain.value = preset.vibratoDepthCents

    osc1.type = preset.osc1Type
    osc2.type = preset.osc2Type
    osc1.frequency.value = 261.63
    osc2.frequency.value = 261.63 * preset.osc2Ratio
    osc2.detune.value = preset.osc2DetuneCents
    osc2Gain.gain.value = preset.osc2Mix

    filter.type = 'lowpass'
    filter.frequency.value = preset.baseCutoffHz
    filter.Q.value = preset.filterQ

    voiceGain.gain.value = 0.0001
    masterGain.gain.value = this.config.enabled ? this.config.volume * 0.42 : 0

    lfo.connect(lfoGain)
    lfoGain.connect(osc1.detune)
    lfoGain.connect(osc2.detune)

    osc1.connect(filter)
    osc2.connect(osc2Gain)
    osc2Gain.connect(filter)
    noiseSource.connect(noiseFilter)
    noiseFilter.connect(noiseGain)
    noiseGain.connect(filter)

    filter.connect(voiceGain)
    voiceGain.connect(masterGain)
    masterGain.connect(ctx.destination)

    osc1.start()
    osc2.start()
    noiseSource.start()
    lfo.start()

    this.osc1 = osc1
    this.osc2 = osc2
    this.osc2Gain = osc2Gain
    this.noiseSource = noiseSource
    this.noiseFilter = noiseFilter
    this.noiseGain = noiseGain
    this.lfo = lfo
    this.lfoGain = lfoGain
    this.filter = filter
    this.voiceGain = voiceGain
    this.masterGain = masterGain
    this.initialized = true
    return ctx
  }

  private applyPatchToGraph(): void {
    if (!this.initialized || !this.osc1 || !this.osc2 || !this.osc2Gain || !this.filter || !this.lfo || !this.lfoGain || !this.noiseGain) return
    const ctx = this.getContext()
    const now = ctx.currentTime
    const p = this.getPreset()

    this.osc1.type = p.osc1Type
    this.osc2.type = p.osc2Type
    this.osc2.detune.setTargetAtTime(p.osc2DetuneCents, now, 0.01)
    this.osc2Gain.gain.setTargetAtTime(p.osc2Mix, now, 0.01)
    this.filter.Q.setTargetAtTime(p.filterQ, now, 0.015)
    this.lfo.frequency.setTargetAtTime(p.vibratoRateHz, now, 0.02)
    this.lfoGain.gain.setTargetAtTime(p.vibratoDepthCents, now, 0.02)
    this.noiseGain.gain.setTargetAtTime(p.breathNoiseMix, now, 0.015)

    if (this.activePitch !== null) {
      this.updatePitchTarget(0.01)
      this.updateExpression(0.015)
    }
  }

  private updatePitchTarget(glideSec: number): void {
    if (this.activePitch === null || !this.osc1 || !this.osc2) return
    const ctx = this.getContext()
    const now = ctx.currentTime
    const p = this.getPreset()
    const freq = midiToFreq(this.activePitch + this.pitchBendSemis)
    if (glideSec <= 0.002) {
      this.osc1.frequency.setValueAtTime(freq, now)
      this.osc2.frequency.setValueAtTime(freq * p.osc2Ratio, now)
    } else {
      this.osc1.frequency.setTargetAtTime(freq, now, glideSec)
      this.osc2.frequency.setTargetAtTime(freq * p.osc2Ratio, now, glideSec)
    }
  }

  private updateExpression(timeConstantSec: number): void {
    if (!this.initialized || !this.voiceGain || !this.filter) return
    const ctx = this.getContext()
    const now = ctx.currentTime
    const p = this.getPreset()

    if (this.activePitch === null || !this.config.enabled) {
      this.voiceGain.gain.setTargetAtTime(0.0001, now, p.releaseSec * 0.4)
      return
    }

    const expr = this.hasBreathInput ? Math.max(0.08, this.breathValue) : this.noteVelocity
    const curved = Math.pow(clamp(expr, 0, 1), 1.25)
    const targetGain = Math.max(0.0001, curved)
    const noteFreq = midiToFreq(this.activePitch)
    const cutoff = clamp(p.baseCutoffHz + curved * p.breathCutoffHz + noteFreq * 0.6, 180, 11000)

    this.voiceGain.gain.setTargetAtTime(targetGain, now, Math.max(0.006, timeConstantSec))
    this.filter.frequency.setTargetAtTime(cutoff, now, Math.max(0.008, timeConstantSec))
  }

  private getGmProgramForPatch(): number {
    return PATCH_TO_GM_PROGRAM[this.config.patch] ?? 66
  }

  private syncSpessaMonitorChannel(): boolean {
    const ctx = this.getContext()
    const spessa = getSpessaIfReady(ctx)
    if (!spessa) return false

    const prog = this.getGmProgramForPatch()
    if (this.spessaLastProgram !== prog) {
      spessa.synth.programChange(SPESSA_MONITOR_CHANNEL, prog)
      this.spessaLastProgram = prog
    }
    const bendRange = Math.max(1, Math.min(12, this.config.pitchBendRange))
    if (this.spessaBendRangeApplied !== bendRange) {
      spessa.synth.pitchWheelRange(SPESSA_MONITOR_CHANNEL, bendRange)
      this.spessaBendRangeApplied = bendRange
    }
    spessa.synth.controllerChange(
      SPESSA_MONITOR_CHANNEL,
      7,
      this.config.enabled ? gainToMidiCC7(this.config.volume) : 0,
    )
    return true
  }

  private silenceFallbackVoice(): void {
    if (this.initialized && this.voiceGain) {
      this.voiceGain.gain.setTargetAtTime(0.0001, this.getContext().currentTime, 0.01)
    }
  }

  noteOn(pitch: number, velocity = 0.8): void {
    if (!this.config.enabled) return
    const ctx = this.getContext()
    if (ctx.state === 'suspended') {
      void ctx.resume()
    }

    const clampedPitch = clamp(Math.round(pitch), 21, 108)
    const clampedVel = clamp(velocity, 0.05, 1)
    this.activePitch = clampedPitch
    this.noteVelocity = clampedVel

    // Route through GeneralUser-GS on reserved channel 15 when SpessaSynth is ready
    const spessa = getSpessaIfReady(ctx)
    if (spessa) {
      this.silenceFallbackVoice()
      this.syncSpessaMonitorChannel()
      const exprVal = this.hasBreathInput ? Math.max(0.08, this.breathValue) : clampedVel
      const cc11 = Math.max(1, Math.min(127, Math.round(clamp(exprVal, 0, 1) * 127)))
      spessa.synth.controllerChange(SPESSA_MONITOR_CHANNEL, 11, cc11)
      const prevSpessaPitch = this.spessaActivePitch
      const midiVel = Math.max(1, Math.min(127, Math.round(clampedVel * 127)))
      spessa.synth.noteOn(SPESSA_MONITOR_CHANNEL, clampedPitch, midiVel)
      if (prevSpessaPitch !== null && prevSpessaPitch !== clampedPitch) {
        spessa.synth.noteOff(SPESSA_MONITOR_CHANNEL, prevSpessaPitch)
      }
      this.spessaActivePitch = clampedPitch
      return
    }

    // Lazily warm up GeneralUser-GS in background (Worklet on Secure Context, Worker on LAN HTTP)
    if (!this.spessaTriggered && canUseSpessaSynth(ctx)) {
      this.spessaTriggered = true
      void ensureSpessaReady(ctx)
    }

    this.ensureGraph()
    const p = this.getPreset()
    const isLegato = this.initialized && this.voiceGain !== null && this.voiceGain.gain.value > 0.01
    this.updatePitchTarget(isLegato ? p.glideSec : 0.001)
    this.updateExpression(isLegato ? 0.01 : p.attackSec)
  }

  noteOff(pitch?: number): void {
    const ctx = this.getContext()
    const spessa = getSpessaIfReady(ctx)
    if (spessa && this.spessaActivePitch !== null) {
      if (pitch === undefined || Math.round(pitch) === this.spessaActivePitch) {
        spessa.synth.noteOff(SPESSA_MONITOR_CHANNEL, this.spessaActivePitch)
        this.spessaActivePitch = null
      }
    }
    if (this.activePitch === null) return
    if (pitch !== undefined && Math.round(pitch) !== this.activePitch) return
    this.activePitch = null
    if (!this.initialized || !this.voiceGain) return
    const p = this.getPreset()
    this.voiceGain.gain.setTargetAtTime(0.0001, ctx.currentTime, p.releaseSec * 0.38)
  }

  setBreath(value01: number): void {
    this.hasBreathInput = true
    this.breathValue = clamp(value01, 0, 1)
    const spessa = getSpessaIfReady(this.getContext())
    if (spessa && this.config.enabled) {
      const cc11 = Math.max(8, Math.min(127, Math.round(this.breathValue * 127)))
      spessa.synth.controllerChange(SPESSA_MONITOR_CHANNEL, 11, cc11)
      return
    }
    if (this.activePitch !== null && this.config.enabled) {
      this.updateExpression(0.012)
    }
  }

  setPitchBend(semitones: number): void {
    this.pitchBendSemis = clamp(semitones, -12, 12)
    const spessa = getSpessaIfReady(this.getContext())
    if (spessa) {
      const range = Math.max(1, this.config.pitchBendRange)
      const norm = clamp(this.pitchBendSemis / range, -1, 1)
      const val14 = Math.max(0, Math.min(16383, Math.round(8192 + norm * 8191)))
      spessa.synth.pitchWheel(SPESSA_MONITOR_CHANNEL, val14)
      return
    }
    if (this.activePitch !== null) {
      this.updatePitchTarget(0.006)
    }
  }

  allNotesOff(): void {
    this.activePitch = null
    const spessa = getSpessaIfReady(this.getContext())
    if (spessa) {
      if (this.spessaActivePitch !== null) {
        spessa.synth.noteOff(SPESSA_MONITOR_CHANNEL, this.spessaActivePitch)
        this.spessaActivePitch = null
      }
      spessa.synth.controllerChange(SPESSA_MONITOR_CHANNEL, 123, 0)
    } else {
      this.spessaActivePitch = null
    }
    if (this.initialized && this.voiceGain) {
      this.voiceGain.gain.setTargetAtTime(0.0001, this.getContext().currentTime, 0.015)
    }
  }

  setEnabled(enabled: boolean): void {
    this.config.enabled = enabled
    const spessa = getSpessaIfReady(this.getContext())
    if (spessa) {
      spessa.synth.controllerChange(
        SPESSA_MONITOR_CHANNEL,
        7,
        enabled ? gainToMidiCC7(this.config.volume) : 0,
      )
    }
    if (this.initialized && this.masterGain) {
      const target = enabled ? this.config.volume * 0.42 : 0
      this.masterGain.gain.setTargetAtTime(target, this.getContext().currentTime, 0.015)
    }
    if (!enabled) this.allNotesOff()
  }

  setPatch(patch: MonitorPatchName | string): void {
    this.config.patch = patch
    this.syncSpessaMonitorChannel()
    this.applyPatchToGraph()
  }

  setVolume(volume01: number): void {
    this.config.volume = clamp(volume01, 0, 1.2)
    this.syncSpessaMonitorChannel()
    if (this.initialized && this.masterGain && this.config.enabled) {
      this.masterGain.gain.setTargetAtTime(this.config.volume * 0.42, this.getContext().currentTime, 0.015)
    }
  }

  setPitchBendRange(semitones: number): void {
    this.config.pitchBendRange = clamp(semitones, 1, 12)
    this.syncSpessaMonitorChannel()
  }

  getConfig(): MonitorSynthConfig {
    return { ...this.config }
  }

  /** Play a short preview note (e.g. from Settings page) */
  testNote(pitch = 62, durationMs = 450): void {
    const wasEnabled = this.config.enabled
    if (!wasEnabled) this.setEnabled(true)
    this.hasBreathInput = false
    this.noteOn(pitch, 0.85)
    window.setTimeout(() => {
      this.noteOff(pitch)
      if (!wasEnabled) {
        window.setTimeout(() => this.setEnabled(false), 120)
      }
    }, Math.max(80, durationMs))
  }

  /** Automatically subscribe to a MidiInputManager's note/breath/pitchbend stream */
  connectMidiInput(midi: MidiInputManager): () => void {
    return midi.onEvent((ev) => {
      if (ev.type === 'noteon') this.noteOn(ev.pitch, ev.velocity)
      else if (ev.type === 'noteoff') this.noteOff(ev.pitch)
      else if (ev.type === 'breath') this.setBreath(ev.value)
      else if (ev.type === 'pitchbend') this.setPitchBend(ev.semitones)
    })
  }

  dispose(): void {
    this.allNotesOff()
    if (this.initialized) {
      try {
        this.osc1?.stop()
        this.osc2?.stop()
        this.noiseSource?.stop()
        this.lfo?.stop()
        this.osc1?.disconnect()
        this.osc2?.disconnect()
        this.osc2Gain?.disconnect()
        this.noiseSource?.disconnect()
        this.noiseFilter?.disconnect()
        this.noiseGain?.disconnect()
        this.lfo?.disconnect()
        this.lfoGain?.disconnect()
        this.filter?.disconnect()
        this.voiceGain?.disconnect()
        this.masterGain?.disconnect()
      } catch {
        // ignore
      }
      this.initialized = false
    }
  }
}
