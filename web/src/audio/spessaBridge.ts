import type { MIDIController } from 'spessasynth_core'
import { WorkletSynthesizer } from 'spessasynth_lib'
import type { SpessaWorkerInMessage, SpessaWorkerOutMessage } from './spessaFallback.worker'
import { canUseAudioWorklet } from './stretchPlayer'

export const SOUNDFONT_URL = '/media/soundfonts/GeneralUser-GS.sf3'
export const SOUNDFONT_FALLBACK_URL = '/media/soundfonts/GeneralUser-GS.sf2'
export const SPESSA_WORKLET_URL = '/audio/spessasynth_processor.min.js'

const SOUNDFONT_IDB_NAME = 'legato-soundfont-cache'
const SOUNDFONT_IDB_VERSION = 1
const SOUNDFONT_IDB_STORE = 'soundfonts'

/** Reserved GM percussion channel */
export const SPESSA_DRUM_CHANNEL = 9
/** Reserved channel for optional synthetic melody cue (`synthGuideGain`) */
export const SPESSA_GUIDE_CHANNEL = 14
/** Reserved channel for live MIDI input monitor (`MonitorSynth`) */
export const SPESSA_MONITOR_CHANNEL = 15
/** 13 melodic channels available for accompaniment MIDI tracks */
export const SPESSA_MELODIC_CHANNELS: readonly number[] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13]

export type SpessaLoadState = 'idle' | 'loading' | 'ready' | 'fallback'
export type SpessaBackendMode = 'worklet' | 'worker'

/**
 * Minimal shared synthesizer interface satisfied by both:
 * - `WorkletSynthesizer` (Secure Context: localhost / HTTPS)
 * - `WorkerSpessaAdapter` (Plain LAN HTTP: ES module Web Worker + ScriptProcessorNode)
 */
export interface SpessaSynthLike {
  noteOn(channel: number, midiNote: number, velocity: number): void
  noteOff(channel: number, midiNote: number): void
  programChange(channel: number, programNumber: number): void
  controllerChange(channel: number, controller: MIDIController, value: number): void
  pitchWheel(channel: number, value: number): void
  pitchWheelRange(channel: number, range: number): void
  addNewChannel(): void
  stopAll(force?: boolean): void
  disconnect?(destinationNode?: AudioNode): void
}

export interface SpessaBridgeInstance {
  readonly ctx: AudioContext
  readonly synth: SpessaSynthLike
  readonly masterGain: GainNode
  readonly backend: SpessaBackendMode
  /** Extra software rendering pipeline latency (seconds) to pre-compensate when scheduling MIDI notes */
  readonly pipelineLatencySec: number
  /** Number of MIDI channels currently allocated in this synth instance (starts at 16; grows via addNewChannel) */
  allocatedChannelCount: number
}

interface ContextSpessaEntry {
  state: SpessaLoadState
  progress: number
  instance: SpessaBridgeInstance | null
  promise: Promise<SpessaBridgeInstance | null> | null
}

const WORKER_BLOCK_FRAMES = 1024
const WORKER_TARGET_QUEUE_DEPTH = 2
const WORKLET_PIPELINE_LATENCY_SEC = 0.010

/**
 * Plain-HTTP adapter driving `spessaFallback.worker.ts` (`SpessaSynthProcessor`)
 * through a stereo `ScriptProcessorNode` with a 3-block (~64ms) lookahead FIFO queue.
 */
class WorkerSpessaAdapter implements SpessaSynthLike {
  private readonly worker: Worker
  private readonly scriptNode: ScriptProcessorNode
  private readonly queue: Array<{ left: Float32Array; right: Float32Array }> = []
  private inflightRenders = 0
  private disposed = false

  constructor(ctx: AudioContext, worker: Worker, destination: AudioNode) {
    this.worker = worker
    this.scriptNode = ctx.createScriptProcessor(WORKER_BLOCK_FRAMES, 0, 2)

    this.worker.onmessage = (ev: MessageEvent<SpessaWorkerOutMessage>) => {
      const msg = ev.data
      if (!msg || this.disposed) return
      if (msg.type === 'audio') {
        this.inflightRenders = Math.max(0, this.inflightRenders - 1)
        if (this.queue.length < WORKER_TARGET_QUEUE_DEPTH + 2) {
          this.queue.push({ left: msg.left, right: msg.right })
        }
        this.topUpQueue()
      }
    }

    this.scriptNode.onaudioprocess = (audioEv: AudioProcessingEvent) => {
      const outL = audioEv.outputBuffer.getChannelData(0)
      const outR = audioEv.outputBuffer.getChannelData(1)
      if (this.disposed) {
        outL.fill(0)
        outR.fill(0)
        return
      }
      const block = this.queue.shift()
      if (block && block.left.length === outL.length && block.right.length === outR.length) {
        outL.set(block.left)
        outR.set(block.right)
      } else {
        outL.fill(0)
        outR.fill(0)
      }
      this.topUpQueue()
    }

    this.scriptNode.connect(destination)
    this.topUpQueue()
  }

  private post(msg: SpessaWorkerInMessage): void {
    if (this.disposed) return
    this.worker.postMessage(msg)
  }

  private topUpQueue(): void {
    if (this.disposed) return
    while (this.queue.length + this.inflightRenders < WORKER_TARGET_QUEUE_DEPTH) {
      this.inflightRenders++
      this.post({ type: 'render', frames: WORKER_BLOCK_FRAMES })
    }
  }

  noteOn(channel: number, midiNote: number, velocity: number): void {
    this.post({ type: 'noteOn', ch: channel, note: midiNote, vel: velocity })
  }

  noteOff(channel: number, midiNote: number): void {
    this.post({ type: 'noteOff', ch: channel, note: midiNote })
  }

  programChange(channel: number, programNumber: number): void {
    this.post({ type: 'programChange', ch: channel, prog: programNumber })
  }

  controllerChange(channel: number, controller: MIDIController, value: number): void {
    this.post({ type: 'controllerChange', ch: channel, cc: controller, val: value })
  }

  pitchWheel(channel: number, value: number): void {
    this.post({ type: 'pitchWheel', ch: channel, val: value })
  }

  pitchWheelRange(channel: number, range: number): void {
    const semis = Math.max(0, Math.min(24, Math.floor(range)))
    const frac = Math.max(0, Math.min(127, Math.round((range - semis) * 128)))
    // Standard MIDI RPN 0 (Pitch Bend Sensitivity)
    this.controllerChange(channel, 101 as MIDIController, 0)
    this.controllerChange(channel, 100 as MIDIController, 0)
    this.controllerChange(channel, 6 as MIDIController, semis)
    this.controllerChange(channel, 38 as MIDIController, frac)
    this.controllerChange(channel, 101 as MIDIController, 127)
    this.controllerChange(channel, 100 as MIDIController, 127)
    this.controllerChange(channel, 6 as MIDIController, 0)
  }

  addNewChannel(): void {
    this.post({ type: 'addNewChannel' })
  }

  stopAll(force = false): void {
    this.post({ type: 'stopAll', force })
    if (force) {
      this.queue.length = 0
      this.topUpQueue()
    }
  }

  disconnect(): void {
    if (this.disposed) return
    this.disposed = true
    this.queue.length = 0
    this.scriptNode.onaudioprocess = null
    try {
      this.scriptNode.disconnect()
    } catch {
      // ignore
    }
    try {
      this.worker.postMessage({ type: 'dispose' } satisfies SpessaWorkerInMessage)
    } catch {
      // ignore
    }
    try {
      this.worker.terminate()
    } catch {
      // ignore
    }
  }
}

// Module-level cached SoundFont ArrayBuffer so repeated AudioContexts never re-download the SoundFont.
// Always pass `.slice(0)` when transferring to a Worklet or Worker so this cache is never detached!
let cachedSoundFontBuffer: ArrayBuffer | null = null
let inflightSoundFontFetch: Promise<ArrayBuffer | null> | null = null
let inflightFetchProgress = 0
const fetchProgressListeners = new Set<(pct: number) => void>()

function emitFetchProgress(pct: number): void {
  inflightFetchProgress = pct
  for (const cb of fetchProgressListeners) {
    try {
      cb(pct)
    } catch {
      // ignore listener errors
    }
  }
}

function openSoundFontDB(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(SOUNDFONT_IDB_NAME, SOUNDFONT_IDB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(SOUNDFONT_IDB_STORE)) {
          db.createObjectStore(SOUNDFONT_IDB_STORE)
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
      req.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

async function idbGetSoundFont(key: string): Promise<ArrayBuffer | null> {
  const db = await openSoundFontDB()
  if (!db) return null
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(SOUNDFONT_IDB_STORE, 'readonly')
      const store = tx.objectStore(SOUNDFONT_IDB_STORE)
      const req = store.get(key)
      req.onsuccess = () => {
        const val = req.result
        if (val instanceof ArrayBuffer && val.byteLength > 1024) {
          resolve(val)
        } else if (ArrayBuffer.isView(val) && val.byteLength > 1024) {
          const copy = new Uint8Array(val.byteLength)
          copy.set(new Uint8Array(val.buffer, val.byteOffset, val.byteLength))
          resolve(copy.buffer)
        } else {
          resolve(null)
        }
      }
      req.onerror = () => resolve(null)
      tx.oncomplete = () => { try { db.close() } catch { /* ignore */ } }
      tx.onerror = () => { try { db.close() } catch { /* ignore */ } }
      tx.onabort = () => { try { db.close() } catch { /* ignore */ } }
    } catch {
      try { db.close() } catch { /* ignore */ }
      resolve(null)
    }
  })
}

async function idbPutSoundFont(key: string, buf: ArrayBuffer): Promise<void> {
  const db = await openSoundFontDB()
  if (!db) return
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(SOUNDFONT_IDB_STORE, 'readwrite')
      const store = tx.objectStore(SOUNDFONT_IDB_STORE)
      store.put(buf, key)
      tx.oncomplete = () => {
        try { db.close() } catch { /* ignore */ }
        resolve()
      }
      tx.onerror = () => {
        try { db.close() } catch { /* ignore */ }
        resolve()
      }
      tx.onabort = () => {
        try { db.close() } catch { /* ignore */ }
        resolve()
      }
    } catch {
      try { db.close() } catch { /* ignore */ }
      resolve()
    }
  })
}

/** Reset in-memory SoundFont cache (for unit tests). */
export function clearSoundFontCacheForTest(): void {
  cachedSoundFontBuffer = null
  inflightSoundFontFetch = null
  inflightFetchProgress = 0
  fetchProgressListeners.clear()
}

const registeredWorkletContexts = new WeakSet<AudioContext>()
const contextEntries = new WeakMap<AudioContext, ContextSpessaEntry>()
const stateListeners = new Set<(state: SpessaLoadState, progress: number) => void>()

let latestState: SpessaLoadState = 'idle'
let latestProgress = 0

function notifyState(state: SpessaLoadState, progress: number): void {
  latestState = state
  latestProgress = progress
  for (const cb of stateListeners) {
    try {
      cb(state, progress)
    } catch {
      // ignore subscriber errors
    }
  }
}

/**
 * Returns true if SpessaSynth can run on this AudioContext — either via
 * `WorkletSynthesizer` (Secure Context) or via the pure-JS Web Worker + `ScriptProcessorNode`
 * backend (plain LAN HTTP!).
 */
export function canUseSpessaSynth(ctx: AudioContext | null | undefined): boolean {
  if (!ctx) return false
  if (canUseAudioWorklet(ctx)) return true
  return typeof Worker !== 'undefined' && typeof ctx.createScriptProcessor === 'function'
}

export function subscribeSpessaState(cb: (state: SpessaLoadState, progress: number) => void): () => void {
  stateListeners.add(cb)
  return () => {
    stateListeners.delete(cb)
  }
}

export function getSpessaState(ctx?: AudioContext | null): { state: SpessaLoadState; progress: number } {
  if (ctx) {
    const entry = contextEntries.get(ctx)
    if (entry) return { state: entry.state, progress: entry.progress }
  }
  return { state: latestState, progress: latestProgress }
}

/**
 * Synchronous check: returns the active `SpessaBridgeInstance` for `ctx` if already initialized,
 * or `null` if idle, loading, or in fallback mode. Never triggers network I/O.
 */
export function getSpessaIfReady(ctx: AudioContext | null | undefined): SpessaBridgeInstance | null {
  if (!ctx) return null
  const entry = contextEntries.get(ctx)
  return entry?.state === 'ready' ? entry.instance : null
}

async function readResponseWithProgress(resp: Response): Promise<ArrayBuffer | null> {
  const totalBytes = Number(resp.headers.get('content-length') || '0')
  if (resp.body && typeof resp.body.getReader === 'function' && totalBytes > 0) {
    const reader = resp.body.getReader()
    const chunks: Uint8Array[] = []
    let received = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        chunks.push(value)
        received += value.byteLength
        const pct = Math.min(90, Math.round((received / totalBytes) * 90))
        emitFetchProgress(pct)
      }
    }
    const merged = new Uint8Array(received)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    return merged.byteLength >= 1024 ? merged.buffer : null
  }

  const arr = await resp.arrayBuffer()
  return arr.byteLength >= 1024 ? arr : null
}

async function fetchSoundFontWithProgress(onProgress?: (pct: number) => void): Promise<ArrayBuffer | null> {
  if (cachedSoundFontBuffer && cachedSoundFontBuffer.byteLength > 1024) {
    onProgress?.(90)
    return cachedSoundFontBuffer
  }
  if (inflightSoundFontFetch) {
    if (onProgress) {
      fetchProgressListeners.add(onProgress)
      if (inflightFetchProgress > 0) onProgress(inflightFetchProgress)
    }
    try {
      const res = await inflightSoundFontFetch
      if (res) onProgress?.(90)
      return res
    } finally {
      if (onProgress) fetchProgressListeners.delete(onProgress)
    }
  }

  if (onProgress) fetchProgressListeners.add(onProgress)
  inflightFetchProgress = 0

  inflightSoundFontFetch = (async () => {
    try {
      // 1. Check IndexedDB persistent cache (works on plain LAN HTTP, localhost & HTTPS — 0 network requests!)
      const idbHit =
        (await idbGetSoundFont(SOUNDFONT_URL)) ??
        (await idbGetSoundFont(SOUNDFONT_FALLBACK_URL))
      if (idbHit && idbHit.byteLength >= 1024) {
        cachedSoundFontBuffer = idbHit
        emitFetchProgress(90)
        return cachedSoundFontBuffer
      }

      // 2. Network fetch primary .sf3, seamlessly falling back to .sf2 if .sf3 is unavailable
      let loadedUrl = SOUNDFONT_URL
      let resp = await fetch(SOUNDFONT_URL)
      if (!resp.ok) {
        loadedUrl = SOUNDFONT_FALLBACK_URL
        resp = await fetch(SOUNDFONT_FALLBACK_URL)
      }
      if (!resp.ok) return null

      const buf = await readResponseWithProgress(resp)
      if (!buf) return null

      cachedSoundFontBuffer = buf
      emitFetchProgress(90)
      // Persist asynchronously in IndexedDB (never blocks audio startup; ignores quota/private-mode errors)
      void idbPutSoundFont(loadedUrl, buf)
      return cachedSoundFontBuffer
    } catch {
      return null
    } finally {
      inflightSoundFontFetch = null
      inflightFetchProgress = 0
    }
  })()

  try {
    return await inflightSoundFontFetch
  } finally {
    if (onProgress) fetchProgressListeners.delete(onProgress)
  }
}

/**
 * Quietly warm the SoundFont (.sf3) into RAM + IndexedDB in the background.
 *
 * Pass `{ cacheOnly: true }` when in real-audio (`original` / `backing`) mode so we ONLY hydrate
 * RAM from an existing IndexedDB hit and make **zero** network requests (never competing with
 * streaming MP3 bandwidth on song open).
 *
 * Does NOT create an `AudioContext` and does NOT emit `spessaState = 'loading'` (zero UI progress
 * flicker). Deduplicates seamlessly with `ensureSpessaReady()` if the user switches to MIDI mid-preload.
 */
export function preloadSoundFontInBackground(options?: { cacheOnly?: boolean }): Promise<boolean> {
  if (cachedSoundFontBuffer && cachedSoundFontBuffer.byteLength > 1024) {
    return Promise.resolve(true)
  }
  if (options?.cacheOnly) {
    return (async () => {
      try {
        const idbHit =
          (await idbGetSoundFont(SOUNDFONT_URL)) ??
          (await idbGetSoundFont(SOUNDFONT_FALLBACK_URL))
        if (idbHit && idbHit.byteLength >= 1024) {
          cachedSoundFontBuffer = idbHit
          return true
        }
        return false
      } catch {
        return false
      }
    })()
  }
  return fetchSoundFontWithProgress()
    .then((buf) => Boolean(buf && buf.byteLength > 1024))
    .catch(() => false)
}

function initWorkerBackend(
  ctx: AudioContext,
  sf2Buf: ArrayBuffer,
  masterGain: GainNode,
): Promise<WorkerSpessaAdapter> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./spessaFallback.worker.ts', import.meta.url), {
      type: 'module',
    })
    let settled = false
    const fail = (err: unknown) => {
      if (settled) return
      settled = true
      try { worker.terminate() } catch { /* ignore */ }
      reject(err instanceof Error ? err : new Error(String(err)))
    }
    const timer = setTimeout(() => fail(new Error('SpessaSynth worker init timed out')), 25000)

    worker.onerror = (ev) => {
      clearTimeout(timer)
      fail(ev.message || 'SpessaSynth worker error')
    }
    worker.onmessage = (ev: MessageEvent<SpessaWorkerOutMessage>) => {
      const msg = ev.data
      if (!msg || settled) return
      if (msg.type === 'ready') {
        settled = true
        clearTimeout(timer)
        worker.onerror = null
        resolve(new WorkerSpessaAdapter(ctx, worker, masterGain))
      } else if (msg.type === 'error') {
        clearTimeout(timer)
        fail(new Error(msg.message))
      }
    }

    const copy = sf2Buf.slice(0)
    worker.postMessage(
      { type: 'init', sampleRate: ctx.sampleRate, sf2Buf: copy } satisfies SpessaWorkerInMessage,
      [copy],
    )
  })
}

function initReservedChannels(synth: SpessaSynthLike): void {
  // Guide channel 14 starts strictly silent (controlled only by synthGuideGain)
  synth.programChange(SPESSA_GUIDE_CHANNEL, 66)
  synth.controllerChange(SPESSA_GUIDE_CHANNEL, 7 as MIDIController, 0)
  synth.controllerChange(SPESSA_GUIDE_CHANNEL, 11 as MIDIController, 127)
  // Monitor channel 15 defaults to Tenor Sax ready for live MIDI input
  synth.programChange(SPESSA_MONITOR_CHANNEL, 66)
  synth.controllerChange(SPESSA_MONITOR_CHANNEL, 7 as MIDIController, 100)
  synth.controllerChange(SPESSA_MONITOR_CHANNEL, 11 as MIDIController, 127)
}

/**
 * Lazily initialize the shared SpessaSynth + `GeneralUser-GS.sf2` engine for `ctx`:
 * - Secure Context (`localhost` / HTTPS): `WorkletSynthesizer` (`AudioWorklet`)
 * - Plain LAN HTTP (`!canUseAudioWorklet(ctx)`): pure-JS `SpessaSynthProcessor` in a Web Worker + `ScriptProcessorNode`
 *
 * Strictly on-demand: never called on initial song open in `original` mode.
 * Falls back gracefully (`null`, `state = 'fallback'`) only if neither AudioWorklet nor
 * Web Worker + ScriptProcessorNode is available or if SoundFont loading fails.
 */
export function ensureSpessaReady(
  ctx: AudioContext,
  onProgress?: (pct: number) => void,
): Promise<SpessaBridgeInstance | null> {
  if (!canUseSpessaSynth(ctx)) {
    const entry: ContextSpessaEntry = { state: 'fallback', progress: 0, instance: null, promise: null }
    contextEntries.set(ctx, entry)
    notifyState('fallback', 0)
    return Promise.resolve(null)
  }

  let entry = contextEntries.get(ctx)
  if (entry?.state === 'ready' && entry.instance) {
    onProgress?.(100)
    return Promise.resolve(entry.instance)
  }
  if (entry?.state === 'loading' && entry.promise) {
    if (onProgress) {
      onProgress(entry.progress)
      const unsub = subscribeSpessaState((st, pct) => {
        onProgress(pct)
        if (st === 'ready' || st === 'fallback') unsub()
      })
    }
    return entry.promise
  }
  if (entry?.state === 'fallback') {
    return Promise.resolve(null)
  }

  entry = { state: 'loading', progress: 0, instance: null, promise: null }
  contextEntries.set(ctx, entry)
  notifyState('loading', 0)
  onProgress?.(0)

  const reportProgress = (pct: number) => {
    const clamped = Math.max(0, Math.min(100, Math.round(pct)))
    if (entry && entry.state === 'loading' && clamped !== entry.progress) {
      entry.progress = clamped
      notifyState('loading', clamped)
      onProgress?.(clamped)
    }
  }

  const initPromise = (async (): Promise<SpessaBridgeInstance | null> => {
    try {
      const useWorklet = canUseAudioWorklet(ctx)
      const [sf2Buf] = await Promise.all([
        fetchSoundFontWithProgress(reportProgress),
        useWorklet && !registeredWorkletContexts.has(ctx)
          ? ctx.audioWorklet.addModule(SPESSA_WORKLET_URL).then(() => {
              registeredWorkletContexts.add(ctx)
            })
          : Promise.resolve(),
      ])

      if (!sf2Buf) {
        throw new Error('GeneralUser-GS.sf2 unavailable')
      }

      reportProgress(93)
      const masterGain = ctx.createGain()
      // Reserve ~2.6 dB channel CC11 headroom (normal tracks run at CC11=108, boosted melody opens to CC11=127)
      masterGain.gain.value = 1.32
      masterGain.connect(ctx.destination)

      let synth: SpessaSynthLike
      let backend: SpessaBackendMode

      if (useWorklet) {
        const workletSynth = new WorkletSynthesizer(ctx)
        workletSynth.connect(masterGain)
        // Always pass a copy so cachedSoundFontBuffer is never detached on transfer
        await workletSynth.soundBankManager.addSoundBank(sf2Buf.slice(0), 'main')
        reportProgress(97)
        await workletSynth.isReady
        synth = workletSynth
        backend = 'worklet'
      } else {
        // Plain LAN HTTP path: pure-JS SpessaSynthProcessor in ES module Web Worker!
        synth = await initWorkerBackend(ctx, sf2Buf, masterGain)
        reportProgress(97)
        backend = 'worker'
      }

      initReservedChannels(synth)

      const pipelineLatencySec =
        backend === 'worker'
          ? ((WORKER_TARGET_QUEUE_DEPTH + 1.5) * WORKER_BLOCK_FRAMES) / (ctx.sampleRate || 48000)
          : WORKLET_PIPELINE_LATENCY_SEC

      const instance: SpessaBridgeInstance = {
        ctx,
        synth,
        masterGain,
        backend,
        pipelineLatencySec,
        allocatedChannelCount: 16,
      }
      entry!.state = 'ready'
      entry!.progress = 100
      entry!.instance = instance
      entry!.promise = null
      notifyState('ready', 100)
      onProgress?.(100)
      return instance
    } catch (err) {
      console.warn('[SpessaBridge] Falling back to built-in Web Audio synth:', err)
      entry!.state = 'fallback'
      entry!.progress = 0
      entry!.instance = null
      entry!.promise = null
      notifyState('fallback', 0)
      return null
    }
  })()

  entry.promise = initPromise
  return initPromise
}

/**
 * Release the SpessaSynth instance bound to `ctx` when `AudioEngine.dispose()` runs.
 * Keeps `cachedSoundFontBuffer` warm in memory so re-opening doesn't re-fetch 32 MB.
 */
export function disposeSpessaForContext(ctx: AudioContext | null | undefined): void {
  if (!ctx) return
  const entry = contextEntries.get(ctx)
  if (entry?.instance) {
    try {
      entry.instance.synth.stopAll(true)
      entry.instance.synth.disconnect?.(entry.instance.masterGain)
      entry.instance.masterGain.disconnect()
    } catch {
      // ignore cleanup errors
    }
  }
  contextEntries.delete(ctx)
}

/** Convert linear gain [0..1.2] to MIDI CC7 volume [0..127]. */
export function gainToMidiCC7(gain: number): number {
  return Math.max(0, Math.min(127, Math.round(Math.min(1.0, Math.max(0, gain)) * 127)))
}
