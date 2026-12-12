declare module 'signalsmith-stretch' {
  export interface StretchScheduleOptions {
    output?: number
    outputTime?: number
    active?: boolean
    input?: number
    rate?: number
    semitones?: number
    tonalityHz?: number
    formantSemitones?: number
    formantCompensation?: boolean
    formantBaseHz?: number
    loopStart?: number
    loopEnd?: number
  }

  export interface StretchConfigureOptions {
    blockMs?: number | null
    intervalMs?: number
    splitComputation?: boolean
    preset?: 'default' | 'cheaper'
  }

  export interface StretchNode extends AudioWorkletNode {
    inputTime: number
    start(when?: number, offset?: number, duration?: number, rate?: number, semitones?: number): Promise<void>
    stop(when?: number): Promise<void>
    schedule(options: StretchScheduleOptions): Promise<void>
    addBuffers(buffers: Float32Array[], transfer?: Transferable[]): Promise<number>
    dropBuffers(toSeconds?: number): Promise<{ start: number; end: number } | void>
    latency(): Promise<number>
    configure(options: StretchConfigureOptions): Promise<void>
    setUpdateInterval(seconds: number, callback?: (inputTime: number) => void): Promise<void>
  }

  export interface SignalsmithStretchFactory {
    (audioContext: BaseAudioContext, options?: AudioWorkletNodeOptions): Promise<StretchNode>
    moduleUrl?: string
  }

  const SignalsmithStretch: SignalsmithStretchFactory
  export default SignalsmithStretch
}
