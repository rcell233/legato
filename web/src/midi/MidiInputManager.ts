import type { ClockSnapshot } from '../audio/types'
import type {
  BreathCCMode,
  MidiAccessStatus,
  MidiDeviceInfo,
  MidiInputConfig,
  MidiInputEvent,
  MidiNoteOffEvent,
  MidiNoteOnEvent,
} from './types'

// Computer keyboard piano layout (relative semitones from C of baseOctave)
const KEYBOARD_NOTE_OFFSETS: Record<string, number> = {
  KeyA: 0,  // C
  KeyW: 1,  // C#
  KeyS: 2,  // D
  KeyE: 3,  // D#
  KeyD: 4,  // E
  KeyF: 5,  // F
  KeyT: 6,  // F#
  KeyG: 7,  // G
  KeyY: 8,  // G#
  KeyH: 9,  // A
  KeyU: 10, // A#
  KeyJ: 11, // B
  KeyK: 12, // C+1
  KeyO: 13, // C#+1
  KeyL: 14, // D+1
  KeyP: 15, // D#+1
  Semicolon: 16, // E+1
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

const LAN_HTTP_MIDI_MSG = '局域网 HTTP 受限：浏览器仅在 localhost 或 HTTPS 下开放 Web MIDI'
const UNSUPPORTED_MIDI_MSG = '当前浏览器不支持 Web MIDI API（建议使用 Chrome / Edge 或开启键盘测试输入）'

// Don't prompt visitors for MIDI just for opening the library or selecting a mic.
export async function canReconnectMidi() {
  try {
    const permission = await navigator.permissions.query({ name: 'midi' as PermissionName })
    return permission.state === 'granted'
  } catch { return false }
}

function checkIsSecureContext(): boolean {
  if (typeof window === 'undefined') return true
  if (typeof window.isSecureContext === 'boolean') return window.isSecureContext
  return true
}

const DEFAULT_CONFIG: MidiInputConfig = {
  deviceId: 'all',
  channel: 'all',
  inputTranspose: 0,
  softTransposeSemis: 0,
  breathCC: 'CC2',
  breathThreshold: 0.03,
  monophonicLegato: true,
  latencyMs: 38,
  pitchBendRange: 2,
}

interface ActiveNoteState {
  rawPitch: number
  pitch: number
  channel: number
  startPerfTime: number
  startSourceTime: number
  fromKeyboard: boolean
}

/**
 * Web MIDI API Input Manager tailored for EWI / wind controllers & MIDI keyboards.
 *
 * Features:
 * - Graceful `navigator.requestMIDIAccess({ sysex: false })` with unsupported/denied status
 * - Hot-plug device enumeration (`onstatechange`) & device/channel selection
 * - Configurable input transpose, breath CC (CC2 / CC7 / CC11 / Aftertouch / Velocity), Pitch Bend
 * - Monophonic EWI legato semantics (new note-on closes prior note; delayed old note-off ignored)
 * - Accurate timestamp conversion via `ctx.getOutputTimestamp()` minus calibrated `latencyMs`
 * - Built-in computer keyboard test input helper (ASDFGHJK / WETYU + Z/X octave shift)
 */
export class MidiInputManager {
  private readonly getContext: () => AudioContext
  private getClock?: () => ClockSnapshot

  private access: MIDIAccess | null = null
  private config: MidiInputConfig = { ...DEFAULT_CONFIG }
  private status: MidiAccessStatus = (() => {
    const isSecure = checkIsSecureContext()
    const hasApi = typeof navigator !== 'undefined' && typeof navigator.requestMIDIAccess === 'function'
    const supported = isSecure && hasApi
    return {
      supported,
      isSecureContext: isSecure,
      insecureContextBlocked: !isSecure,
      state: supported ? 'idle' : 'unsupported',
      error: !isSecure ? LAN_HTTP_MIDI_MSG : hasApi ? null : UNSUPPORTED_MIDI_MSG,
      devices: [],
      activeDeviceId: 'all',
      keyboardInputEnabled: false,
      keyboardBaseOctave: 4,
      lastNotePitch: null,
      lastRawPitch: null,
      breathValue: 0,
    }
  })()

  // Active note tracking
  private activeMonoNote: ActiveNoteState | null = null
  private readonly activePolyNotes = new Map<number, ActiveNoteState>()
  private readonly heldKeys = new Map<string, number>() // KeyboardEvent.code -> rawPitch

  // Transpose detection one-shot resolver
  private pendingTransposeDetect: {
    expectedMidi: number
    resolve: (res: { rawPitch: number; suggestedTranspose: number }) => void
  } | null = null

  private readonly eventListeners = new Set<(ev: MidiInputEvent) => void>()
  private readonly statusListeners = new Set<(st: MidiAccessStatus) => void>()
  private keyboardBound = false
  private disposed = false

  constructor(getContext: () => AudioContext, getClock?: () => ClockSnapshot) {
    this.getContext = getContext
    this.getClock = getClock
  }

  setClockProvider(getClock: () => ClockSnapshot): void {
    this.getClock = getClock
  }

  async reconnect(): Promise<void> {
    if (!checkIsSecureContext() || typeof navigator.requestMIDIAccess !== 'function' || await canReconnectMidi()) {
      if (!this.disposed) await this.requestAccess()
    }
  }

  async requestAccess(): Promise<MidiAccessStatus> {
    const isSecure = checkIsSecureContext()
    if (!isSecure) {
      this.status = {
        ...this.status,
        supported: false,
        isSecureContext: false,
        insecureContextBlocked: true,
        state: 'unsupported',
        error: LAN_HTTP_MIDI_MSG,
      }
      this.emitStatus()
      return this.getStatus()
    }

    if (typeof navigator === 'undefined' || typeof navigator.requestMIDIAccess !== 'function') {
      this.status = {
        ...this.status,
        supported: false,
        isSecureContext: true,
        insecureContextBlocked: false,
        state: 'unsupported',
        error: UNSUPPORTED_MIDI_MSG,
      }
      this.emitStatus()
      return this.getStatus()
    }

    if (this.access) {
      this.refreshDevices()
      return this.getStatus()
    }

    this.status = {
      ...this.status,
      isSecureContext: true,
      insecureContextBlocked: false,
      state: 'requesting',
      error: null,
    }
    this.emitStatus()

    try {
      const access = await navigator.requestMIDIAccess({ sysex: false })
      if (this.disposed) return this.getStatus()
      this.access = access
      this.access.onstatechange = () => {
        if (!this.disposed) this.refreshDevices()
      }
      this.status = {
        ...this.status,
        supported: true,
        isSecureContext: true,
        insecureContextBlocked: false,
        state: 'granted',
        error: null,
      }
      this.refreshDevices()
      return this.getStatus()
    } catch (err) {
      const stillSecure = checkIsSecureContext()
      if (!stillSecure) {
        this.status = {
          ...this.status,
          supported: false,
          isSecureContext: false,
          insecureContextBlocked: true,
          state: 'unsupported',
          error: LAN_HTTP_MIDI_MSG,
        }
        this.emitStatus()
        return this.getStatus()
      }
      const isDenied = err instanceof DOMException && (err.name === 'SecurityError' || err.name === 'NotAllowedError')
      this.status = {
        ...this.status,
        isSecureContext: true,
        insecureContextBlocked: false,
        state: isDenied ? 'denied' : 'error',
        error: isDenied
          ? 'Web MIDI 权限被拒绝，请在浏览器地址栏允许 MIDI 设备访问'
          : `MIDI 初始化失败: ${err instanceof Error ? err.message : String(err)}`,
      }
      this.emitStatus()
      return this.getStatus()
    }
  }

  private refreshDevices(): void {
    if (!this.access) return
    const devices: MidiDeviceInfo[] = []
    this.access.inputs.forEach((input) => {
      const info: MidiDeviceInfo = {
        id: input.id,
        name: input.name || 'MIDI Device',
        manufacturer: input.manufacturer || '',
        state: input.state === 'connected' ? 'connected' : 'disconnected',
      }
      if (info.state === 'connected') {
        devices.push(info)
        input.onmidimessage = (ev) => this.handleMidiMessage(input, ev)
      } else {
        input.onmidimessage = null
      }
    })

    this.status = {
      ...this.status,
      devices,
      activeDeviceId: this.config.deviceId,
    }
    this.emitStatus()
  }

  private matchesSelectedDevice(input: MIDIInput): boolean {
    const sel = this.config.deviceId
    if (!sel || sel === 'all') return true
    if (input.id === sel) return true
    // Allow matching saved preset/device name cleanly
    const name = (input.name || '').toLowerCase()
    const target = sel.toLowerCase()
    if (name === target || name.includes(target) || target.includes(name)) return true
    // If the selected preset/device isn't among connected IDs at all, allow all connected inputs so plug-and-play works
    const exactExists = this.status.devices.some((d) => d.id === sel || d.name.toLowerCase() === target)
    return !exactExists
  }

  /**
   * Map a DOMHighResTimeStamp (performance.now ms) into audio source time (seconds),
   * synchronized via AudioContext.getOutputTimestamp() and compensated for calibrated user latency.
   */
  performanceTimeToSourceTime(perfTimeMs: number): number {
    const latencySec = this.config.latencyMs / 1000
    const snap = this.getClock?.()
    if (!snap) return 0
    if (!snap.playing || snap.waiting) {
      return Math.max(0, snap.sourceTime - latencySec * snap.rate)
    }

    try {
      const ctx = this.getContext()
      if (typeof ctx.getOutputTimestamp === 'function') {
        const ts = ctx.getOutputTimestamp()
        if (ts && typeof ts.contextTime === 'number' && typeof ts.performanceTime === 'number' && ts.contextTime > 0 && ts.performanceTime > 0) {
          const ctxTime = ts.contextTime + (perfTimeMs - ts.performanceTime) / 1000
          const compensatedCtx = ctxTime - latencySec
          return Math.max(0, snap.startSourceTime + (compensatedCtx - snap.startCtxTime) * snap.rate)
        }
      }
    } catch {
      // fall through
    }

    const deltaNowSec = (perfTimeMs - performance.now()) / 1000
    return Math.max(0, snap.sourceTime + (deltaNowSec - latencySec) * snap.rate)
  }

  private handleMidiMessage(input: MIDIInput, event: MIDIMessageEvent): void {
    if (!this.matchesSelectedDevice(input)) return
    const data = event.data
    if (!data || data.length < 2) return

    const statusByte = data[0]
    if (statusByte >= 0xf0) return // ignore system realtime / sysex

    const msgType = statusByte & 0xf0
    const channel = (statusByte & 0x0f) + 1 // 1..16
    if (this.config.channel !== 'all' && this.config.channel !== channel) return

    const perfTime = typeof event.timeStamp === 'number' && event.timeStamp > 0 ? event.timeStamp : performance.now()

    // Note On (velocity > 0) / Note Off (0x80 or 0x90 with vel === 0)
    if (msgType === 0x90 && data.length >= 3) {
      const rawPitch = data[1] & 0x7f
      const rawVel = data[2] & 0x7f
      if (rawVel > 0) {
        const vel01 = rawVel / 127
        if (this.config.breathCC === 'Velocity') {
          if (vel01 < this.config.breathThreshold) return
          this.emitBreath(vel01, rawVel, perfTime)
        }
        this.triggerNoteOn(rawPitch, vel01, channel, perfTime, false)
      } else {
        this.triggerNoteOff(rawPitch, channel, perfTime, false)
      }
      return
    }

    if (msgType === 0x80 && data.length >= 2) {
      const rawPitch = data[1] & 0x7f
      this.triggerNoteOff(rawPitch, channel, perfTime, false)
      return
    }

    // Control Change (CC2 / CC7 / CC11)
    if (msgType === 0xb0 && data.length >= 3) {
      const cc = data[1] & 0x7f
      const val = data[2] & 0x7f
      const mode: BreathCCMode = this.config.breathCC
      const matchesCC =
        (mode === 'CC2' && cc === 2) ||
        (mode === 'CC7' && cc === 7) ||
        (mode === 'CC11' && cc === 11)
      if (matchesCC) {
        this.emitBreath(val / 127, val, perfTime)
      }
      return
    }

    // Channel Pressure (Aftertouch)
    if (msgType === 0xd0 && this.config.breathCC === 'Aftertouch') {
      const val = data[1] & 0x7f
      this.emitBreath(val / 127, val, perfTime)
      return
    }

    // Polyphonic Key Pressure (Aftertouch)
    if (msgType === 0xa0 && data.length >= 3 && this.config.breathCC === 'Aftertouch') {
      const val = data[2] & 0x7f
      this.emitBreath(val / 127, val, perfTime)
      return
    }

    // Pitch Bend (14-bit)
    if (msgType === 0xe0 && data.length >= 3) {
      const lsb = data[1] & 0x7f
      const msb = data[2] & 0x7f
      const val14 = (msb << 7) | lsb
      const norm = clamp((val14 - 8192) / 8192, -1, 1)
      this.emitEvent({
        type: 'pitchbend',
        value: norm,
        semitones: norm * this.config.pitchBendRange,
        performanceTime: perfTime,
      })
    }
  }

  private triggerNoteOn(
    rawPitch: number,
    velocity: number,
    channel: number,
    perfTime: number,
    fromKeyboard: boolean,
  ): void {
    // Handle one-shot transpose detection ("吹一个音检测")
    if (this.pendingTransposeDetect) {
      const pending = this.pendingTransposeDetect
      this.pendingTransposeDetect = null
      pending.resolve({
        rawPitch,
        suggestedTranspose: pending.expectedMidi - rawPitch,
      })
    }

    const pitch = clamp(rawPitch + this.config.inputTranspose + this.config.softTransposeSemis, 0, 127)
    const sourceTime = this.performanceTimeToSourceTime(perfTime)

    // Monophonic EWI legato: new note-on automatically closes active note first
    if (this.config.monophonicLegato) {
      if (this.activeMonoNote) {
        const prev = this.activeMonoNote
        const durSec = Math.max(0.01, (perfTime - prev.startPerfTime) / 1000)
        const offEv: MidiNoteOffEvent = {
          type: 'noteoff',
          pitch: prev.pitch,
          rawPitch: prev.rawPitch,
          channel: prev.channel,
          performanceTime: perfTime,
          sourceTime,
          durationSec: durSec,
          fromKeyboard: prev.fromKeyboard,
        }
        this.activeMonoNote = null
        this.emitEvent(offEv)
      }
      this.activeMonoNote = {
        rawPitch,
        pitch,
        channel,
        startPerfTime: perfTime,
        startSourceTime: sourceTime,
        fromKeyboard,
      }
    } else {
      this.activePolyNotes.set(rawPitch, {
        rawPitch,
        pitch,
        channel,
        startPerfTime: perfTime,
        startSourceTime: sourceTime,
        fromKeyboard,
      })
    }

    this.status = { ...this.status, lastNotePitch: pitch, lastRawPitch: rawPitch }
    this.emitStatus()

    const onEv: MidiNoteOnEvent = {
      type: 'noteon',
      pitch,
      rawPitch,
      velocity,
      channel,
      performanceTime: perfTime,
      sourceTime,
      fromKeyboard,
    }
    this.emitEvent(onEv)
  }

  private triggerNoteOff(rawPitch: number, channel: number, perfTime: number, fromKeyboard: boolean): void {
    const sourceTime = this.performanceTimeToSourceTime(perfTime)

    if (this.config.monophonicLegato) {
      // EWI legato protection: delayed note-off from an already-superseded note must NOT cut off the new note
      if (!this.activeMonoNote || this.activeMonoNote.rawPitch !== rawPitch) {
        return
      }
      const active = this.activeMonoNote
      this.activeMonoNote = null
      const durSec = Math.max(0.01, (perfTime - active.startPerfTime) / 1000)
      this.emitEvent({
        type: 'noteoff',
        pitch: active.pitch,
        rawPitch: active.rawPitch,
        channel,
        performanceTime: perfTime,
        sourceTime,
        durationSec: durSec,
        fromKeyboard,
      })
      return
    }

    const active = this.activePolyNotes.get(rawPitch)
    if (!active) return
    this.activePolyNotes.delete(rawPitch)
    const durSec = Math.max(0.01, (perfTime - active.startPerfTime) / 1000)
    this.emitEvent({
      type: 'noteoff',
      pitch: active.pitch,
      rawPitch: active.rawPitch,
      channel,
      performanceTime: perfTime,
      sourceTime,
      durationSec: durSec,
      fromKeyboard,
    })
  }

  private emitBreath(value01: number, raw: number, perfTime: number): void {
    const v = clamp(value01, 0, 1)
    this.status.breathValue = v
    this.emitEvent({
      type: 'breath',
      value: v,
      raw,
      performanceTime: perfTime,
    })
  }

  // ---------- Computer Keyboard Test Input Helper ----------

  setKeyboardInput(enabled: boolean, baseOctave?: number): void {
    if (baseOctave != null) {
      this.status.keyboardBaseOctave = clamp(Math.round(baseOctave), 2, 6)
    }
    if (this.status.keyboardInputEnabled !== enabled) {
      this.status.keyboardInputEnabled = enabled
      if (enabled) {
        this.bindKeyboard()
      } else {
        this.releaseAllKeyboardNotes()
        this.unbindKeyboard()
      }
    }
    this.emitStatus()
  }

  private readonly handleKeyDown = (e: KeyboardEvent): void => {
    if (!this.status.keyboardInputEnabled || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return
    const target = e.target as HTMLElement | null
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
      return
    }

    if (e.code === 'KeyZ') {
      this.status = { ...this.status, keyboardBaseOctave: clamp(this.status.keyboardBaseOctave - 1, 2, 6) }
      this.emitStatus()
      return
    }
    if (e.code === 'KeyX') {
      this.status = { ...this.status, keyboardBaseOctave: clamp(this.status.keyboardBaseOctave + 1, 2, 6) }
      this.emitStatus()
      return
    }

    const semitone = KEYBOARD_NOTE_OFFSETS[e.code]
    if (semitone === undefined) return
    if (this.heldKeys.has(e.code)) return

    e.preventDefault()
    const rawPitch = clamp((this.status.keyboardBaseOctave + 1) * 12 + semitone, 24, 108)
    this.heldKeys.set(e.code, rawPitch)
    const now = performance.now()
    this.emitBreath(0.82, 104, now)
    this.triggerNoteOn(rawPitch, 0.85, 1, now, true)
  }

  private readonly handleKeyUp = (e: KeyboardEvent): void => {
    const rawPitch = this.heldKeys.get(e.code)
    if (rawPitch === undefined) return
    this.heldKeys.delete(e.code)
    const now = performance.now()
    this.triggerNoteOff(rawPitch, 1, now, true)
    if (this.heldKeys.size === 0) {
      this.emitBreath(0, 0, now)
    }
  }

  private readonly handleWindowBlur = (): void => {
    this.releaseAllKeyboardNotes()
  }

  private releaseAllKeyboardNotes(): void {
    if (this.heldKeys.size === 0) return
    const now = performance.now()
    for (const rawPitch of this.heldKeys.values()) {
      this.triggerNoteOff(rawPitch, 1, now, true)
    }
    this.heldKeys.clear()
    this.emitBreath(0, 0, now)
  }

  private bindKeyboard(): void {
    if (this.keyboardBound || typeof window === 'undefined') return
    this.keyboardBound = true
    window.addEventListener('keydown', this.handleKeyDown)
    window.addEventListener('keyup', this.handleKeyUp)
    window.addEventListener('blur', this.handleWindowBlur)
  }

  private unbindKeyboard(): void {
    if (!this.keyboardBound || typeof window === 'undefined') return
    this.keyboardBound = false
    window.removeEventListener('keydown', this.handleKeyDown)
    window.removeEventListener('keyup', this.handleKeyUp)
    window.removeEventListener('blur', this.handleWindowBlur)
  }

  // ---------- Config & Utilities ----------

  setConfig(partial: Partial<MidiInputConfig>): void {
    this.config = { ...this.config, ...partial }
    this.status = { ...this.status, activeDeviceId: this.config.deviceId }
    this.emitStatus()
  }

  /**
   * Software transpose (semitones) applied to incoming MIDI pitches so EWI hardware
   * can stay in Concert C while reading Alto Eb (-9) or Tenor Bb (-14) written charts.
   */
  setSoftTranspose(semis: number): void {
    const s = clamp(Math.round(semis), -24, 24)
    if (s === this.config.softTransposeSemis) return
    this.config = { ...this.config, softTransposeSemis: s }
    this.emitStatus()
  }

  getSoftTranspose(): number {
    return this.config.softTransposeSemis
  }

  getConfig(): MidiInputConfig {
    return { ...this.config }
  }

  getStatus(): MidiAccessStatus {
    return {
      ...this.status,
      devices: this.status.devices.slice(),
    }
  }

  /**
   * Wait for the next played note to compute inputTranspose (e.g. user blows written C4 = MIDI 60).
   */
  detectTransposeFromNextNote(expectedWrittenMidi = 60): Promise<{ rawPitch: number; suggestedTranspose: number }> {
    return new Promise((resolve) => {
      this.pendingTransposeDetect = { expectedMidi: expectedWrittenMidi, resolve }
    })
  }

  cancelTransposeDetection(): void {
    this.pendingTransposeDetect = null
  }

  /** Programmatically inject a note-on/note-off (useful for tests or on-screen virtual keys) */
  injectNoteOn(rawPitch: number, velocity = 0.85): void {
    const now = performance.now()
    this.emitBreath(velocity, Math.round(velocity * 127), now)
    this.triggerNoteOn(rawPitch, velocity, 1, now, true)
  }

  injectNoteOff(rawPitch: number): void {
    const now = performance.now()
    this.triggerNoteOff(rawPitch, 1, now, true)
    this.emitBreath(0, 0, now)
  }

  onEvent(cb: (ev: MidiInputEvent) => void): () => void {
    this.eventListeners.add(cb)
    return () => {
      this.eventListeners.delete(cb)
    }
  }

  subscribeStatus(cb: (st: MidiAccessStatus) => void): () => void {
    this.statusListeners.add(cb)
    return () => {
      this.statusListeners.delete(cb)
    }
  }

  private emitEvent(ev: MidiInputEvent): void {
    for (const cb of this.eventListeners) cb(ev)
  }

  private emitStatus(): void {
    const snap = this.getStatus()
    for (const cb of this.statusListeners) cb(snap)
  }

  dispose(): void {
    this.disposed = true
    this.releaseAllKeyboardNotes()
    this.unbindKeyboard()
    if (this.access) {
      this.access.onstatechange = null
      this.access.inputs.forEach((inp) => {
        inp.onmidimessage = null
      })
      this.access = null
    }
    this.eventListeners.clear()
    this.statusListeners.clear()
  }
}
