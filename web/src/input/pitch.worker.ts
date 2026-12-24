import { NoteTracker, PitchDetector, type AnalyzerOptions } from './pitch'

let port: MessagePort
let detector: PitchDetector
let tracker: NoteTracker
let options: AnalyzerOptions
let sampleRate: number
let generation = 0
let cutoff = 0
let lastMeter = -1
let clipUntil = -1

function analyze({ data }: MessageEvent<{ time: number; samples: Float32Array }>) {
  if (data.time < cutoff) return
  const measurement = detector.measure(data.samples, options.gateDb)
  const frame = tracker.update(measurement, data.time, options)
  if (frame.clipped) clipUntil = data.time + 0.45
  if (frame.edges.length || frame.time - lastMeter > 0.06) {
    frame.clipped = data.time < clipUntil
    self.postMessage({ frame, generation })
    lastMeter = frame.time
  }
}

self.onmessage = ({ data }) => {
  if (data.port) {
    port = data.port
    port.onmessage = analyze
    sampleRate = data.sampleRate
  }
  if (data.options) options = data.options
  if (data.generation != null) {
    cutoff = data.time
    generation = data.generation
    detector = new PitchDetector(sampleRate)
    tracker = new NoteTracker()
    lastMeter = clipUntil = -1
  }
}

// Signal readiness only once all detector code and the port handler are installed.
self.postMessage({ ready: true })
