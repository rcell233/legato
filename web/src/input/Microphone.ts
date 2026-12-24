import captureURL from './capture.worklet.js?url&no-inline'
import type { AnalyzerOptions, MicEdge, PitchFrame } from './pitch'
import type { InputPreferences } from './preferences'

export type MicStatus = {
  phase: 'off' | 'requesting' | 'live' | 'error'
  message: string
  name?: string
  processing?: boolean
}

export function micUnavailable(): string {
  if (!window.isSecureContext) return '需要 HTTPS 或 localhost 才能开启麦克风。也可以选择仅听谱。'
  if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext || !window.AudioWorkletNode || !window.Worker) {
    return '此浏览器无法实时拾音。请使用支持麦克风和 AudioWorklet 的新版浏览器，或选择仅听谱。'
  }
  return ''
}

function explain(error: unknown) {
  switch ((error as { name?: string })?.name) {
    case 'NotAllowedError':
    case 'SecurityError': return '麦克风访问被拒绝。请在浏览器的网站权限和系统隐私设置中允许，再重试。'
    case 'NotFoundError':
    case 'OverconstrainedError': return '找不到所选麦克风。请检查连接或改选系统默认。'
    case 'NotSupportedError': return '当前浏览器或设备不支持此拾音方式。请更换浏览器或选择仅听谱。'
    case 'AbortError':
    case 'NotReadableError': return '麦克风可能被占用或已断开。请关闭其他拾音程序后重试。'
    default: return '拾音启动失败。请检查麦克风和浏览器权限，再重试。'
  }
}

const modules = new WeakMap<AudioContext, Promise<void>>()

/** One explicit capture per page. Only pitch/level measurements reach the UI. */
export class Microphone {
  private ctx: AudioContext | null = null
  private stream: MediaStream | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private node: AudioWorkletNode | null = null
  private worker: Worker | null = null
  private attempt = 0
  private generation = 0
  private status: MicStatus = { phase: 'off', message: '' }
  private frame: PitchFrame | null = null
  private statusListeners = new Set<() => void>()
  private frameListeners = new Set<() => void>()
  private idleTimer: number | undefined
  private cancelLoad?: () => void
  onEdge?: (edge: MicEdge, ctx: AudioContext) => void
  onStop?: () => void

  getStatus = () => this.status
  getFrame = () => this.frame
  subscribe = (callback: () => void) => {
    this.statusListeners.add(callback)
    return () => { this.statusListeners.delete(callback) }
  }
  subscribeFrame = (callback: () => void) => {
    this.frameListeners.add(callback)
    return () => { this.frameListeners.delete(callback) }
  }
  private publish(status: MicStatus) {
    this.status = status
    this.statusListeners.forEach(cb => cb())
  }
  private meter(frame: PitchFrame | null) {
    this.frame = frame
    this.frameListeners.forEach(cb => cb())
  }

  async start(getContext: () => AudioContext, prefs: InputPreferences) {
    if (prefs.mode !== 'mic' || this.status.phase === 'requesting' || this.status.phase === 'live') return
    const reason = micUnavailable()
    if (reason) return this.publish({ phase: 'error', message: reason })
    const attempt = ++this.attempt
    const valid = () => attempt === this.attempt
    const fail = (message: string) => { if (valid()) this.stop(message) }
    this.publish({ phase: 'requesting', message: '正在加载音高识别模块…' })
    try {
      const ctx = getContext()
      this.ctx = ctx
      if (ctx.state !== 'running') await ctx.resume()
      if (!valid()) return
      if (!ctx.audioWorklet) return fail('当前页面不能运行拾音模块，请用 HTTPS 或 localhost 打开。')
      // A cold worker download can take much longer than our real-time latency
      // budget. Start both modules first so no microphone frames queue up.
      const worker = new Worker(new URL('./pitch.worker.ts', import.meta.url), { type: 'module' })
      this.worker = worker
      const ready = new Promise<void>(resolve => {
        this.cancelLoad = resolve
        worker.onmessage = ({ data }) => { if (data.ready) resolve() }
      })
      worker.onerror = () => fail('音高识别模块加载失败。请检查网络后重试。')
      this.idleTimer = window.setTimeout(() => fail('音高识别模块加载超时。请检查网络后重试。'), 20000)
      if (!modules.has(ctx)) {
        modules.set(ctx, ctx.audioWorklet.addModule(captureURL).catch(err => {
          modules.delete(ctx)
          throw err
        }))
      }
      try {
        await Promise.all([ready, modules.get(ctx)])
      } catch {
        return fail('拾音模块加载失败。请检查网络和浏览器支持后重试。')
      }
      if (!valid()) return
      this.cancelLoad = undefined
      window.clearTimeout(this.idleTimer)
      worker.onerror = () => fail('音高分析已中断，请重新开启麦克风。')
      this.publish({ phase: 'requesting', message: '请在浏览器中允许使用麦克风' })
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: { ideal: 1 }, echoCancellation: false,
          autoGainControl: false, noiseSuppression: false,
          ...(prefs.deviceId ? { deviceId: { exact: prefs.deviceId } } : {}),
        }, video: false,
      })
      if (!valid()) {
        stream.getTracks().forEach(t => t.stop())
        return
      }
      this.stream = stream
      const track = stream.getAudioTracks()[0]
      if (!track || track.readyState === 'ended') return fail('未找到可用的麦克风。请检查连接后重试。')
      track.onended = () => fail('麦克风连接已断开，请检查设备后重新开启。')
      track.onmute = () => fail('麦克风被系统静音，请恢复输入后重新开启。')
      this.source = ctx.createMediaStreamSource(stream)
      this.node = new AudioWorkletNode(ctx, 'legato-capture', {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit',
      })
      this.node.onprocessorerror = () => fail('音频采集已中断，请重新开启麦克风。')
      const channel = new MessageChannel()
      worker.onmessage = ({ data }: MessageEvent<{ frame: PitchFrame; generation: number }>) => {
        if (!valid() || data.generation !== this.generation) return
        this.watchdog(fail)
        if (ctx.currentTime - data.frame.time > 0.35) {
          fail('拾音处理延迟过高，已停止本次拾音。请关闭占用较高的页面后重试。')
          return
        }
        this.meter(data.frame)
        for (const edge of data.frame.edges) this.onEdge?.(edge, ctx)
      }
      const { gateDb, referenceHz } = prefs
      worker.postMessage({ port: channel.port1, sampleRate: ctx.sampleRate, options: { gateDb, referenceHz },
        time: ctx.currentTime, generation: ++this.generation }, [channel.port1])
      this.node.port.postMessage({ port: channel.port2 }, [channel.port2])
      this.source.connect(this.node)
      // Render a silent output to keep pull-based graphs running. The worklet never
      // copies any microphone samples into it, even while testing the input.
      this.node.connect(ctx.destination)
      const applied = track.getSettings()
      this.publish({ phase: 'live', message: '', name: track.label || '系统默认麦克风',
        processing: Boolean(applied.echoCancellation || applied.autoGainControl || applied.noiseSuppression) })
      this.watchdog(fail)
    } catch (error) {
      fail(explain(error))
    }
  }

  private watchdog(fail: (message: string) => void) {
    window.clearTimeout(this.idleTimer)
    this.idleTimer = window.setTimeout(() => fail('未收到麦克风数据，请检查输入设备后重试。'), 4000)
  }

  configure({ gateDb, referenceHz }: AnalyzerOptions) {
    if (this.status.phase === 'live') this.worker?.postMessage({ options: { gateDb, referenceHz } })
  }

  reset() {
    if (this.status.phase !== 'live' || !this.worker || !this.ctx) return
    this.worker.postMessage({ generation: ++this.generation, time: this.ctx.currentTime })
    this.meter(null)
  }

  stop(message = '', notify = true) {
    ++this.attempt
    window.clearTimeout(this.idleTimer)
    const live = this.status.phase === 'live'
    this.cancelLoad?.()
    this.cancelLoad = undefined
    this.stream?.getTracks().forEach(t => {
      t.onended = t.onmute = null
      t.stop()
    })
    this.stream = null
    this.source?.disconnect()
    this.source = null
    this.node?.port.postMessage({ type: 'stop' })
    this.node?.port.close()
    this.node?.disconnect()
    this.node = null
    this.worker?.terminate()
    this.worker = null
    this.ctx = null
    this.meter(null)
    this.publish({ phase: message ? 'error' : 'off', message })
    if (live && notify) this.onStop?.()
  }
}
