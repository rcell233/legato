import {
  gainToMidiCC7,
  getSpessaIfReady,
  SPESSA_DRUM_CHANNEL,
  SPESSA_GUIDE_CHANNEL,
  SPESSA_MELODIC_CHANNELS,
  SPESSA_MONITOR_CHANNEL,
  type SpessaBridgeInstance,
} from './spessaBridge'

const SPESSA_NORMAL_CC11 = 108

/** Map linear track/guide gain `[0..1.5]` to MIDI CC11 expression `[108..127]` so >100% genuinely boosts only that track. */
function gainToSpessaCC11(gain01: number): number {
  if (gain01 <= 1.0) return SPESSA_NORMAL_CC11
  const t = Math.min(1, (gain01 - 1.0) / 0.5)
  return Math.round(SPESSA_NORMAL_CC11 + t * (127 - SPESSA_NORMAL_CC11))
}

export function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12)
}

type VoiceFamily = 'piano' | 'epiano' | 'organ' | 'guitar' | 'bass' | 'strings' | 'brass' | 'reed' | 'flute' | 'lead' | 'pad'

function gmProgramToFamily(program: number): VoiceFamily {
  const p = ((program % 128) + 128) % 128
  if (p <= 3) return 'piano'
  if (p <= 7) return 'epiano'
  if (p <= 15) return 'epiano' // chromatic percussion
  if (p <= 23) return 'organ'
  if (p <= 31) return 'guitar'
  if (p <= 39) return 'bass'
  if (p <= 55) return 'strings'
  if (p <= 63) return 'brass'
  if (p <= 71) return 'reed'
  if (p <= 79) return 'flute'
  if (p <= 87) return 'lead'
  if (p <= 95) return 'pad'
  return 'epiano'
}

interface ScheduledVoice {
  stopAt: number
  stopNow: (when: number) => void
}

export class SynthEngine {
  private readonly ctx: AudioContext
  private readonly masterGain: GainNode
  private readonly midiBus: GainNode
  private readonly guideBus: GainNode
  private readonly metroBus: GainNode
  private readonly compressor: DynamicsCompressorNode
  private readonly noiseBuffer: AudioBuffer
  private readonly activeVoices = new Set<ScheduledVoice>()
  private readonly trackGains = new Map<string, GainNode>()

  // SpessaSynth channel routing, gain & timer tracking (ch 0..8, 10..13, 16+ melodic; ch 9 drums; ch 14 guide; ch 15 MonitorSynth)
  private spessaMidiBusGain = 0.85
  private spessaGuideGain = 0.0
  private guideProgram = 66
  private readonly trackGainMap = new Map<string, number>()
  private readonly trackChannelMap = new Map<string, number>()
  private readonly trackProgramMap = new Map<string, number>()
  private readonly channelProgramApplied = new Map<number, number>()
  private readonly spessaTimers = new Set<ReturnType<typeof setTimeout>>()
  private readonly spessaActiveNotes = new Map<
    string,
    { ch: number; offTimer: ReturnType<typeof setTimeout>; fireOff: () => void }
  >()
  private nextFallbackMelodicIdx = 0

  constructor(ctx: AudioContext) {
    this.ctx = ctx

    // Gentle master limiter/compressor prevents clipping when many MIDI tracks play together
    this.compressor = ctx.createDynamicsCompressor()
    this.compressor.threshold.value = -10
    this.compressor.knee.value = 18
    this.compressor.ratio.value = 4
    this.compressor.attack.value = 0.004
    this.compressor.release.value = 0.14

    this.masterGain = ctx.createGain()
    this.masterGain.gain.value = 0.9

    this.midiBus = ctx.createGain()
    this.midiBus.gain.value = 0.8

    this.guideBus = ctx.createGain()
    this.guideBus.gain.value = 0.0

    this.metroBus = ctx.createGain()
    this.metroBus.gain.value = 0.65

    this.midiBus.connect(this.compressor)
    this.guideBus.connect(this.compressor)
    this.compressor.connect(this.masterGain)
    this.metroBus.connect(this.masterGain)
    this.masterGain.connect(ctx.destination)

    // Pre-generate 1s white noise buffer for drum kit (snare, hi-hat, cymbals)
    const sampleRate = ctx.sampleRate
    this.noiseBuffer = ctx.createBuffer(1, sampleRate, sampleRate)
    const data = this.noiseBuffer.getChannelData(0)
    for (let i = 0; i < sampleRate; i++) {
      data[i] = Math.random() * 2 - 1
    }
  }

  getMidiBus(): GainNode {
    return this.midiBus
  }

  setMidiBusGain(gain01: number): void {
    const g = Math.max(0, Math.min(1.5, gain01))
    this.spessaMidiBusGain = g
    this.midiBus.gain.setTargetAtTime(g, this.ctx.currentTime, 0.015)
    this.syncAllSpessaTrackVolumes()
  }

  setGuideGain(gain01: number): void {
    const g = Math.max(0, Math.min(1.5, gain01))
    this.spessaGuideGain = g
    this.guideBus.gain.setTargetAtTime(g, this.ctx.currentTime, 0.015)
    const spessa = getSpessaIfReady(this.ctx)
    if (spessa) {
      const cc7 = g > 0.005 ? gainToMidiCC7(g) : 0
      spessa.synth.controllerChange(SPESSA_GUIDE_CHANNEL, 11, gainToSpessaCC11(g))
      spessa.synth.controllerChange(SPESSA_GUIDE_CHANNEL, 7, cc7)
      if (cc7 === 0) {
        this.releaseActiveNotesOnChannel(SPESSA_GUIDE_CHANNEL)
        spessa.synth.controllerChange(SPESSA_GUIDE_CHANNEL, 64, 0)
        spessa.synth.controllerChange(SPESSA_GUIDE_CHANNEL, 123, 0)
        spessa.synth.controllerChange(SPESSA_GUIDE_CHANNEL, 120, 0)
      }
    }
  }

  setMetronomeGain(gain01: number): void {
    const g = Math.max(0, Math.min(1.5, gain01))
    this.metroBus.gain.setTargetAtTime(g, this.ctx.currentTime, 0.01)
  }

  private getTrackBus(trackKey: string): GainNode {
    let node = this.trackGains.get(trackKey)
    if (!node) {
      node = this.ctx.createGain()
      node.gain.value = 1
      node.connect(this.midiBus)
      this.trackGains.set(trackKey, node)
    }
    return node
  }

  setTrackGain(trackKey: string, gain01: number): void {
    const g = Math.max(0, Math.min(1.5, gain01))
    this.trackGainMap.set(trackKey, g)
    const node = this.getTrackBus(trackKey)
    node.gain.setTargetAtTime(g, this.ctx.currentTime, 0.012)
    const spessa = getSpessaIfReady(this.ctx)
    const ch = this.trackChannelMap.get(trackKey)
    if (spessa && ch !== undefined) {
      this.ensureChannelAllocated(spessa, ch)
      const cc7 = gainToMidiCC7(this.spessaMidiBusGain * g)
      spessa.synth.controllerChange(ch, 11, gainToSpessaCC11(g))
      spessa.synth.controllerChange(ch, 7, cc7)
      if (cc7 === 0) {
        this.releaseActiveNotesOnChannel(ch)
        spessa.synth.controllerChange(ch, 64, 0)
        spessa.synth.controllerChange(ch, 123, 0)
        spessa.synth.controllerChange(ch, 120, 0)
      }
    }
  }

  /** Ensure SpessaSynth has allocated enough MIDI channels to address `ch` (calls `addNewChannel()` for ch >= 16). */
  private ensureChannelAllocated(spessa: SpessaBridgeInstance, ch: number): void {
    while (spessa.allocatedChannelCount <= ch) {
      spessa.synth.addNewChannel()
      spessa.allocatedChannelCount++
    }
  }

  /**
   * Assign strict 1-track-per-channel GM MIDI channels for all song tracks:
   * - Drums -> ch 9
   * - Melodic tracks 1..13 -> ch 0..8, 10..13
   * - Melodic tracks 14+ -> exclusive channels 16, 17, 18... via `addNewChannel()` (ZERO channel sharing!)
   * - ch 14 reserved for pinned `谱面主旋律` (SheetSage)
   * - ch 15 reserved for `MonitorSynth`
   */
  configureSpessaTracks(tracks: Array<{ name: string; program: number; drum: boolean }>): void {
    this.trackChannelMap.clear()
    this.trackProgramMap.clear()
    this.channelProgramApplied.clear()
    this.nextFallbackMelodicIdx = 0

    let nextMelIdx = 0
    for (const tr of tracks) {
      const prog = Math.max(0, Math.min(127, Math.round(tr.program)))
      this.trackProgramMap.set(tr.name, prog)
      if (tr.drum) {
        this.trackChannelMap.set(tr.name, SPESSA_DRUM_CHANNEL)
        continue
      }
      const ch =
        nextMelIdx < SPESSA_MELODIC_CHANNELS.length
          ? SPESSA_MELODIC_CHANNELS[nextMelIdx]
          : 16 + (nextMelIdx - SPESSA_MELODIC_CHANNELS.length)
      nextMelIdx++
      this.trackChannelMap.set(tr.name, ch)
    }

    this.syncSpessaChannels()
  }

  /** Inspect assigned MIDI channel for a track (useful for diagnostics & tests). */
  getTrackChannel(trackKey: string): number | undefined {
    return this.trackChannelMap.get(trackKey)
  }

  /** Update the pinned `谱面主旋律` (`ch 14`) GM program (0..127) live. */
  setGuideProgram(program: number): void {
    const prog = Math.max(0, Math.min(127, Math.round(program)))
    this.guideProgram = prog
    const spessa = getSpessaIfReady(this.ctx)
    if (spessa) {
      spessa.synth.programChange(SPESSA_GUIDE_CHANNEL, prog)
      this.channelProgramApplied.set(SPESSA_GUIDE_CHANNEL, prog)
    }
  }

  /** Update a track's GM program (0..127) live in both SpessaSynth and fallback state. */
  setTrackProgram(trackKey: string, program: number): void {
    const prog = Math.max(0, Math.min(127, Math.round(program)))
    this.trackProgramMap.set(trackKey, prog)
    const ch = this.trackChannelMap.get(trackKey)
    if (ch !== undefined && ch !== SPESSA_DRUM_CHANNEL) {
      const spessa = getSpessaIfReady(this.ctx)
      if (spessa) {
        this.ensureChannelAllocated(spessa, ch)
        spessa.synth.programChange(ch, prog)
        this.channelProgramApplied.set(ch, prog)
      }
    }
  }

  /** Push current track programs & CC7 volumes into SpessaSynth (called on SF2 ready or song load). */
  syncSpessaChannels(): void {
    const spessa = getSpessaIfReady(this.ctx)
    if (!spessa) return

    for (const [trackKey, ch] of this.trackChannelMap.entries()) {
      this.ensureChannelAllocated(spessa, ch)
      const g = this.trackGainMap.get(trackKey) ?? 1
      spessa.synth.controllerChange(ch, 64, 0)
      spessa.synth.controllerChange(ch, 11, gainToSpessaCC11(g))
      spessa.synth.controllerChange(ch, 7, gainToMidiCC7(this.spessaMidiBusGain * g))
      if (ch !== SPESSA_DRUM_CHANNEL) {
        const prog = this.trackProgramMap.get(trackKey) ?? 0
        spessa.synth.programChange(ch, prog)
        this.channelProgramApplied.set(ch, prog)
      }
    }

    // Guide channel 14 (`谱面主旋律`): strictly controlled by spessaGuideGain (default 0)
    spessa.synth.programChange(SPESSA_GUIDE_CHANNEL, this.guideProgram)
    this.channelProgramApplied.set(SPESSA_GUIDE_CHANNEL, this.guideProgram)
    spessa.synth.controllerChange(SPESSA_GUIDE_CHANNEL, 64, 0)
    spessa.synth.controllerChange(SPESSA_GUIDE_CHANNEL, 11, gainToSpessaCC11(this.spessaGuideGain))
    spessa.synth.controllerChange(
      SPESSA_GUIDE_CHANNEL,
      7,
      this.spessaGuideGain > 0.005 ? gainToMidiCC7(this.spessaGuideGain) : 0,
    )
  }

  private releaseActiveNotesOnChannel(ch: number): void {
    for (const [key, entry] of this.spessaActiveNotes.entries()) {
      if (entry.ch === ch) {
        clearTimeout(entry.offTimer)
        this.spessaTimers.delete(entry.offTimer)
        this.spessaActiveNotes.delete(key)
        entry.fireOff()
      }
    }
  }

  private syncAllSpessaTrackVolumes(): void {
    const spessa = getSpessaIfReady(this.ctx)
    if (!spessa) return
    for (const [trackKey, ch] of this.trackChannelMap.entries()) {
      this.ensureChannelAllocated(spessa, ch)
      const g = this.trackGainMap.get(trackKey) ?? 1
      const cc7 = gainToMidiCC7(this.spessaMidiBusGain * g)
      spessa.synth.controllerChange(ch, 7, cc7)
      if (cc7 === 0) {
        this.releaseActiveNotesOnChannel(ch)
        spessa.synth.controllerChange(ch, 64, 0)
        spessa.synth.controllerChange(ch, 123, 0)
        spessa.synth.controllerChange(ch, 120, 0)
      }
    }
  }

  private resolveChannelForTrack(trackKey: string, program: number): number {
    let ch = this.trackChannelMap.get(trackKey)
    if (ch !== undefined) return ch
    const idx = this.nextFallbackMelodicIdx++
    ch = idx < SPESSA_MELODIC_CHANNELS.length
      ? SPESSA_MELODIC_CHANNELS[idx]
      : 16 + (idx - SPESSA_MELODIC_CHANNELS.length)
    this.trackChannelMap.set(trackKey, ch)
    if (!this.trackProgramMap.has(trackKey)) {
      this.trackProgramMap.set(trackKey, Math.max(0, Math.min(127, Math.round(program))))
    }
    const spessa = getSpessaIfReady(this.ctx)
    if (spessa) {
      this.ensureChannelAllocated(spessa, ch)
      const g = this.trackGainMap.get(trackKey) ?? 1
      spessa.synth.controllerChange(ch, 64, 0)
      spessa.synth.controllerChange(ch, 11, gainToSpessaCC11(g))
      spessa.synth.controllerChange(ch, 7, gainToMidiCC7(this.spessaMidiBusGain * g))
    }
    return ch
  }

  private scheduleSpessaEvent(
    ch: number,
    program: number | null,
    pitch: number,
    velocity01: number,
    startTime: number,
    durationSec: number,
  ): void {
    const spessa = getSpessaIfReady(this.ctx)
    if (!spessa) return

    const midiPitch = Math.max(0, Math.min(127, Math.round(pitch)))
    const midiVel = Math.max(1, Math.min(127, Math.round(velocity01 * 127)))
    const safeDurSec = Math.max(0.025, Math.min(12, durationSec))
    // Pre-compensate SpessaSynth's software pipeline latency (~75-81ms on Worker, ~10ms on Worklet)
    // so acoustic MIDI output aligns dead-on with HTMLAudioElement, metronome clicks, and visual cursor!
    const latSec = spessa.pipelineLatencySec ?? 0
    const targetOnTime = startTime - latSec
    const targetOffTime = startTime + safeDurSec - latSec
    const delayOnMs = Math.max(0, Math.round((targetOnTime - this.ctx.currentTime) * 1000))
    const isDrum = ch === SPESSA_DRUM_CHANNEL
    const key = `${ch}:${midiPitch}`

    const fireOn = () => {
      const live = getSpessaIfReady(this.ctx)
      if (!live) return

      if (isDrum) {
        // Drums: allow rapid re-triggers (snare/hi-hat rolls), always pair 1:1 with noteOff
        live.synth.noteOn(ch, midiPitch, midiVel)
        const drumOffMs = Math.max(220, Math.round((targetOffTime - this.ctx.currentTime) * 1000))
        const offTimer = setTimeout(() => {
          this.spessaTimers.delete(offTimer)
          getSpessaIfReady(this.ctx)?.synth.noteOff(ch, midiPitch)
        }, drumOffMs)
        this.spessaTimers.add(offTimer)
        return
      }

      // Melodic / guide channels: strict 1:1 noteOn/noteOff invariant!
      // If a previous note on (ch, midiPitch) is still held (overlapping MIDI notes or timer jitter),
      // cancel its timer and send its noteOff BEFORE the new noteOn so spessasynth_core's
      // noteOnID/noteOffID counters can NEVER desync!
      const prev = this.spessaActiveNotes.get(key)
      if (prev) {
        clearTimeout(prev.offTimer)
        this.spessaTimers.delete(prev.offTimer)
        this.spessaActiveNotes.delete(key)
        prev.fireOff()
      }

      if (program !== null) {
        this.ensureChannelAllocated(live, ch)
        const safeProg = Math.max(0, Math.min(127, Math.round(program)))
        if (this.channelProgramApplied.get(ch) !== safeProg) {
          live.synth.programChange(ch, safeProg)
          this.channelProgramApplied.set(ch, safeProg)
        }
      }

      live.synth.noteOn(ch, midiPitch, midiVel)

      let offFired = false
      const fireOff = () => {
        if (offFired) return
        offFired = true
        const current = this.spessaActiveNotes.get(key)
        if (current && current.fireOff === fireOff) {
          this.spessaActiveNotes.delete(key)
        }
        getSpessaIfReady(this.ctx)?.synth.noteOff(ch, midiPitch)
      }

      // Schedule noteOff against latency-compensated targetOffTime (never accumulating fireOn jitter)
      const delayOffMs = Math.max(20, Math.round((targetOffTime - this.ctx.currentTime) * 1000))
      const offTimer = setTimeout(() => {
        this.spessaTimers.delete(offTimer)
        fireOff()
      }, delayOffMs)
      this.spessaTimers.add(offTimer)
      this.spessaActiveNotes.set(key, { ch, offTimer, fireOff })
    }

    if (delayOnMs <= 2) {
      fireOn()
    } else {
      const onTimer = setTimeout(() => {
        this.spessaTimers.delete(onTimer)
        fireOn()
      }, delayOnMs)
      this.spessaTimers.add(onTimer)
    }
  }

  /** Schedule a pitched GM note on a named track bus (or guide bus) */
  scheduleNote(params: {
    trackKey?: string
    isGuide?: boolean
    program: number
    pitch: number
    velocity: number // 0..1
    startTime: number // ctx.currentTime seconds
    duration: number  // seconds
  }): void {
    const { ctx } = this
    const when = Math.max(ctx.currentTime, params.startTime)
    const dur = Math.max(0.025, Math.min(12, params.duration))
    const vel = Math.max(0.03, Math.min(1, params.velocity))

    // Route through GeneralUser-GS SpessaSynth when ready on Secure Context
    const spessa = getSpessaIfReady(ctx)
    if (spessa) {
      if (params.isGuide) {
        if (this.spessaGuideGain <= 0.005) return
        const guideVel =
          this.spessaGuideGain > 1.02
            ? Math.min(1, vel * (1 + (this.spessaGuideGain - 1) * 0.45))
            : vel
        this.scheduleSpessaEvent(SPESSA_GUIDE_CHANNEL, params.program, params.pitch, guideVel, when, dur)
        return
      }
      const key = params.trackKey ?? 'default'
      const trackGain = this.trackGainMap.get(key) ?? 1
      if (trackGain <= 0.001 || this.spessaMidiBusGain <= 0.001) return
      const ch = this.resolveChannelForTrack(key, params.program)
      const prog = this.trackProgramMap.get(key) ?? params.program
      const boostedVel =
        trackGain > 1.02
          ? Math.min(1, vel * (1 + (trackGain - 1) * 0.45))
          : vel
      this.scheduleSpessaEvent(ch, prog, params.pitch, boostedVel, when, dur)
      return
    }

    const freq = midiToFreq(params.pitch)
    const family: VoiceFamily = params.isGuide ? 'reed' : gmProgramToFamily(params.program)
    const dest = params.isGuide ? this.guideBus : this.getTrackBus(params.trackKey ?? 'default')

    // Prune expired voice refs occasionally
    if (this.activeVoices.size > 120) {
      const now = ctx.currentTime
      for (const v of this.activeVoices) {
        if (v.stopAt < now) this.activeVoices.delete(v)
      }
    }

    const env = ctx.createGain()
    const filter = ctx.createBiquadFilter()
    filter.type = 'lowpass'

    const osc1 = ctx.createOscillator()
    let osc2: OscillatorNode | null = null
    let osc2Gain: GainNode | null = null

    let attack = 0.01
    let decay = 0.18
    let sustain = 0.55
    let release = 0.12
    let peakGain = vel * 0.22

    switch (family) {
      case 'piano':
        osc1.type = 'triangle'
        osc2 = ctx.createOscillator()
        osc2.type = 'sawtooth'
        osc2.frequency.setValueAtTime(freq, when)
        osc2Gain = ctx.createGain()
        osc2Gain.gain.setValueAtTime(0.28, when)
        filter.frequency.setValueAtTime(Math.min(9000, freq * (3.5 + vel * 4)), when)
        filter.frequency.exponentialRampToValueAtTime(Math.max(300, freq * 1.6), when + Math.min(dur + 0.2, 0.6))
        filter.Q.value = 0.8
        attack = 0.005
        decay = 0.35
        sustain = 0.22
        release = 0.18
        peakGain = vel * 0.24
        break
      case 'epiano':
        osc1.type = 'sine'
        osc2 = ctx.createOscillator()
        osc2.type = 'triangle'
        osc2.frequency.setValueAtTime(freq * 2, when)
        osc2Gain = ctx.createGain()
        osc2Gain.gain.setValueAtTime(0.25 * vel, when)
        osc2Gain.gain.exponentialRampToValueAtTime(0.01, when + 0.28)
        filter.frequency.setValueAtTime(Math.min(7000, freq * 5), when)
        attack = 0.006
        decay = 0.4
        sustain = 0.25
        release = 0.22
        peakGain = vel * 0.22
        break
      case 'bass':
        osc1.type = 'triangle'
        osc2 = ctx.createOscillator()
        osc2.type = 'sawtooth'
        osc2.frequency.setValueAtTime(freq, when)
        osc2Gain = ctx.createGain()
        osc2Gain.gain.setValueAtTime(0.35, when)
        filter.frequency.setValueAtTime(Math.min(2600, freq * (4 + vel * 2.5)), when)
        filter.frequency.exponentialRampToValueAtTime(Math.max(180, freq * 1.5), when + 0.22)
        filter.Q.value = 1.4
        attack = 0.006
        decay = 0.2
        sustain = 0.55
        release = 0.09
        peakGain = vel * 0.32
        break
      case 'guitar':
        osc1.type = 'sawtooth'
        filter.frequency.setValueAtTime(Math.min(6000, freq * (4.5 + vel * 3)), when)
        filter.frequency.exponentialRampToValueAtTime(Math.max(350, freq * 1.4), when + Math.min(0.45, dur + 0.1))
        filter.Q.value = 1.1
        attack = 0.004
        decay = 0.28
        sustain = 0.18
        release = 0.12
        peakGain = vel * 0.18
        break
      case 'organ':
        osc1.type = 'triangle'
        osc2 = ctx.createOscillator()
        osc2.type = 'sine'
        osc2.frequency.setValueAtTime(freq * 2, when)
        osc2Gain = ctx.createGain()
        osc2Gain.gain.setValueAtTime(0.35, when)
        filter.frequency.setValueAtTime(Math.min(6500, freq * 5), when)
        attack = 0.008
        decay = 0.05
        sustain = 0.85
        release = 0.06
        peakGain = vel * 0.18
        break
      case 'strings':
      case 'pad':
        osc1.type = 'sawtooth'
        osc2 = ctx.createOscillator()
        osc2.type = 'sawtooth'
        osc2.frequency.setValueAtTime(freq, when)
        osc2.detune.setValueAtTime(7, when)
        osc2Gain = ctx.createGain()
        osc2Gain.gain.setValueAtTime(0.7, when)
        filter.frequency.setValueAtTime(Math.min(4500, freq * 3.2), when)
        filter.Q.value = 0.6
        attack = family === 'pad' ? 0.08 : 0.045
        decay = 0.15
        sustain = 0.72
        release = 0.24
        peakGain = vel * 0.13
        break
      case 'brass':
        osc1.type = 'sawtooth'
        filter.frequency.setValueAtTime(Math.max(400, freq * 1.5), when)
        filter.frequency.linearRampToValueAtTime(Math.min(7000, freq * (3.5 + vel * 3)), when + 0.045)
        filter.Q.value = 1.6
        attack = 0.022
        decay = 0.1
        sustain = 0.72
        release = 0.1
        peakGain = vel * 0.19
        break
      case 'reed': // Sax / Guide melody voice — clear, warm, expressive
        osc1.type = 'sawtooth'
        osc2 = ctx.createOscillator()
        osc2.type = 'triangle'
        osc2.frequency.setValueAtTime(freq, when)
        osc2Gain = ctx.createGain()
        osc2Gain.gain.setValueAtTime(0.5, when)
        filter.frequency.setValueAtTime(Math.max(500, freq * 1.8), when)
        filter.frequency.linearRampToValueAtTime(Math.min(5800, freq * (3.0 + vel * 2.4)), when + 0.03)
        filter.Q.value = 1.8
        attack = 0.018
        decay = 0.08
        sustain = 0.78
        release = 0.09
        peakGain = vel * (params.isGuide ? 0.26 : 0.2)
        break
      case 'flute':
        osc1.type = 'sine'
        osc2 = ctx.createOscillator()
        osc2.type = 'triangle'
        osc2.frequency.setValueAtTime(freq * 2, when)
        osc2Gain = ctx.createGain()
        osc2Gain.gain.setValueAtTime(0.14, when)
        filter.frequency.setValueAtTime(Math.min(7000, freq * 4), when)
        attack = 0.03
        decay = 0.08
        sustain = 0.8
        release = 0.1
        peakGain = vel * 0.22
        break
      case 'lead':
      default:
        osc1.type = 'sawtooth'
        osc2 = ctx.createOscillator()
        osc2.type = 'square'
        osc2.frequency.setValueAtTime(freq, when)
        osc2.detune.setValueAtTime(-5, when)
        osc2Gain = ctx.createGain()
        osc2Gain.gain.setValueAtTime(0.28, when)
        filter.frequency.setValueAtTime(Math.min(7500, freq * 4.5), when)
        filter.Q.value = 1.5
        attack = 0.012
        decay = 0.1
        sustain = 0.75
        release = 0.1
        peakGain = vel * 0.17
        break
    }

    osc1.frequency.setValueAtTime(freq, when)
    osc1.connect(filter)
    if (osc2 && osc2Gain) {
      osc2.connect(osc2Gain)
      osc2Gain.connect(filter)
    }
    filter.connect(env)
    env.connect(dest)

    const noteOffTime = when + dur
    const stopTime = noteOffTime + release + 0.02

    env.gain.setValueAtTime(0.0001, when)
    env.gain.linearRampToValueAtTime(peakGain, when + attack)
    const decayEnd = Math.min(noteOffTime, when + attack + decay)
    env.gain.exponentialRampToValueAtTime(Math.max(0.0001, peakGain * sustain), decayEnd)
    env.gain.setValueAtTime(Math.max(0.0001, peakGain * sustain), noteOffTime)
    env.gain.exponentialRampToValueAtTime(0.0001, noteOffTime + release)

    osc1.start(when)
    osc1.stop(stopTime)
    if (osc2) {
      osc2.start(when)
      osc2.stop(stopTime)
    }

    const voice: ScheduledVoice = {
      stopAt: stopTime,
      stopNow: (t: number) => {
        try {
          env.gain.cancelScheduledValues(t)
          env.gain.setValueAtTime(Math.max(0.0001, env.gain.value), t)
          env.gain.exponentialRampToValueAtTime(0.0001, t + 0.025)
          osc1.stop(t + 0.03)
          osc2?.stop(t + 0.03)
        } catch {
          // already stopped
        }
      },
    }
    this.activeVoices.add(voice)
    osc1.onended = () => {
      this.activeVoices.delete(voice)
      try {
        osc1.disconnect()
        osc2?.disconnect()
        osc2Gain?.disconnect()
        filter.disconnect()
        env.disconnect()
      } catch {
        // ignore
      }
    }
  }

  /** Schedule a GM percussion hit (channel 10 / drum track) */
  scheduleDrum(params: {
    trackKey?: string
    pitch: number
    velocity: number // 0..1
    startTime: number
  }): void {
    const { ctx } = this
    const when = Math.max(ctx.currentTime, params.startTime)
    const vel = Math.max(0.05, Math.min(1, params.velocity))

    // Route drums through GeneralUser-GS channel 9 when SpessaSynth is ready
    const spessa = getSpessaIfReady(ctx)
    if (spessa) {
      const key = params.trackKey ?? 'drums'
      const trackGain = this.trackGainMap.get(key) ?? 1
      if (trackGain <= 0.001 || this.spessaMidiBusGain <= 0.001) return
      this.trackChannelMap.set(key, SPESSA_DRUM_CHANNEL)
      spessa.synth.controllerChange(SPESSA_DRUM_CHANNEL, 7, gainToMidiCC7(this.spessaMidiBusGain * trackGain))
      this.scheduleSpessaEvent(SPESSA_DRUM_CHANNEL, null, params.pitch, vel, when, 0.22)
      return
    }

    const dest = this.getTrackBus(params.trackKey ?? 'drums')
    const p = params.pitch

    // Kick drum (35, 36)
    if (p === 35 || p === 36) {
      const osc = ctx.createOscillator()
      const env = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(140, when)
      osc.frequency.exponentialRampToValueAtTime(44, when + 0.08)
      env.gain.setValueAtTime(vel * 0.55, when)
      env.gain.exponentialRampToValueAtTime(0.0001, when + 0.24)
      osc.connect(env)
      env.connect(dest)
      osc.start(when)
      osc.stop(when + 0.25)
      return
    }

    // Snare / Clap / Rim (37, 38, 39, 40)
    if (p === 37 || p === 38 || p === 39 || p === 40) {
      const noise = ctx.createBufferSource()
      noise.buffer = this.noiseBuffer
      const bp = ctx.createBiquadFilter()
      bp.type = 'bandpass'
      bp.frequency.value = p === 39 ? 1400 : 1900
      bp.Q.value = 0.9
      const nEnv = ctx.createGain()
      nEnv.gain.setValueAtTime(vel * 0.32, when)
      nEnv.gain.exponentialRampToValueAtTime(0.0001, when + (p === 37 ? 0.06 : 0.16))
      noise.connect(bp)
      bp.connect(nEnv)
      nEnv.connect(dest)
      noise.start(when)
      noise.stop(when + 0.18)

      if (p === 38 || p === 40) {
        const tone = ctx.createOscillator()
        const tEnv = ctx.createGain()
        tone.type = 'triangle'
        tone.frequency.setValueAtTime(200, when)
        tone.frequency.exponentialRampToValueAtTime(115, when + 0.06)
        tEnv.gain.setValueAtTime(vel * 0.24, when)
        tEnv.gain.exponentialRampToValueAtTime(0.0001, when + 0.11)
        tone.connect(tEnv)
        tEnv.connect(dest)
        tone.start(when)
        tone.stop(when + 0.12)
      }
      return
    }

    // Hi-hats (42 closed, 44 pedal, 46 open)
    if (p === 42 || p === 44 || p === 46) {
      const noise = ctx.createBufferSource()
      noise.buffer = this.noiseBuffer
      const hp = ctx.createBiquadFilter()
      hp.type = 'highpass'
      hp.frequency.value = 7200
      const env = ctx.createGain()
      const dur = p === 46 ? 0.28 : 0.055
      env.gain.setValueAtTime(vel * 0.18, when)
      env.gain.exponentialRampToValueAtTime(0.0001, when + dur)
      noise.connect(hp)
      hp.connect(env)
      env.connect(dest)
      noise.start(when)
      noise.stop(when + dur + 0.01)
      return
    }

    // Crash / Ride cymbals (49, 51, 52, 53, 55, 57, 59)
    if (p >= 49 && p <= 59) {
      const noise = ctx.createBufferSource()
      noise.buffer = this.noiseBuffer
      const hp = ctx.createBiquadFilter()
      hp.type = 'highpass'
      hp.frequency.value = p === 51 || p === 59 ? 5400 : 4200
      const env = ctx.createGain()
      const dur = p === 51 || p === 59 ? 0.35 : 0.55
      env.gain.setValueAtTime(vel * 0.16, when)
      env.gain.exponentialRampToValueAtTime(0.0001, when + dur)
      noise.connect(hp)
      hp.connect(env)
      env.connect(dest)
      noise.start(when)
      noise.stop(when + dur + 0.02)
      return
    }

    // Toms & other percussion (41, 43, 45, 47, 48, 50, etc.)
    const tomBase = p <= 43 ? 95 : p <= 47 ? 135 : 185
    const osc = ctx.createOscillator()
    const env = ctx.createGain()
    osc.type = 'sine'
    osc.frequency.setValueAtTime(tomBase * 1.4, when)
    osc.frequency.exponentialRampToValueAtTime(tomBase, when + 0.12)
    env.gain.setValueAtTime(vel * 0.28, when)
    env.gain.exponentialRampToValueAtTime(0.0001, when + 0.2)
    osc.connect(env)
    env.connect(dest)
    osc.start(when)
    osc.stop(when + 0.22)
  }

  /** Schedule a crisp woodblock/metronome click at exact AudioContext time */
  scheduleClick(when: number, accented: boolean, volumeScale = 1): void {
    const { ctx } = this
    const t = Math.max(ctx.currentTime, when)
    const osc = ctx.createOscillator()
    const env = ctx.createGain()
    osc.type = 'triangle'
    const freq = accented ? 1560 : 1040
    osc.frequency.setValueAtTime(freq, t)
    osc.frequency.exponentialRampToValueAtTime(freq * 0.65, t + 0.022)
    const amp = (accented ? 0.42 : 0.26) * Math.max(0, Math.min(2, volumeScale))
    env.gain.setValueAtTime(0.0001, t)
    env.gain.linearRampToValueAtTime(amp, t + 0.002)
    env.gain.exponentialRampToValueAtTime(0.0001, t + 0.045)
    osc.connect(env)
    env.connect(this.metroBus)
    osc.start(t)
    osc.stop(t + 0.05)
  }

  /** Silence all currently scheduled/sounding melodic notes immediately (on pause, seek, loop wrap) */
  allNotesOff(): void {
    // 1. Cancel all pending SpessaSynth note-on/note-off timers & stop active voices on ch 0..14 (never ch 15 MonitorSynth!)
    for (const timer of this.spessaTimers) {
      clearTimeout(timer)
    }
    this.spessaTimers.clear()

    const activeEntries = Array.from(this.spessaActiveNotes.values())
    this.spessaActiveNotes.clear()

    const spessa = getSpessaIfReady(this.ctx)
    if (spessa) {
      for (const entry of activeEntries) {
        if (entry.ch !== SPESSA_MONITOR_CHANNEL) {
          entry.fireOff()
        }
      }
      const totalCh = Math.max(SPESSA_GUIDE_CHANNEL + 1, spessa.allocatedChannelCount)
      for (let ch = 0; ch < totalCh; ch++) {
        if (ch === SPESSA_MONITOR_CHANNEL) continue
        spessa.synth.controllerChange(ch, 64, 0)  // Sustain pedal off
        spessa.synth.controllerChange(ch, 123, 0) // All Notes Off
        spessa.synth.controllerChange(ch, 120, 0) // All Sound Off (kills sustained tails & resets noteOnID/noteOffID)
      }
    }

    // 2. Silence fallback Web Audio oscillator voices
    const now = this.ctx.currentTime
    for (const v of this.activeVoices) {
      v.stopNow(now)
    }
    this.activeVoices.clear()
  }

  dispose(): void {
    this.allNotesOff()
    for (const g of this.trackGains.values()) {
      try { g.disconnect() } catch { /* ignore */ }
    }
    this.trackGains.clear()
    try {
      this.midiBus.disconnect()
      this.guideBus.disconnect()
      this.metroBus.disconnect()
      this.compressor.disconnect()
      this.masterGain.disconnect()
    } catch {
      // ignore
    }
  }
}
