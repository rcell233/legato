// The render thread only packets the mic. No sample is ever written to an output.
// The private MessagePort goes directly to the analysis worker.
class LegatoCapture extends AudioWorkletProcessor {
  constructor() {
    super()
    this.live = true
    this.size = Math.round(sampleRate / 100)
    this.samples = new Float32Array(this.size)
    this.used = 0
    this.port.onmessage = ({ data }) => {
      if (data.type === 'stop') {
        this.live = false
        this.sink?.close()
        this.port.close()
      } else {
        this.sink = data.port
      }
    }
  }

  process(inputs) {
    if (!this.live) return false
    const channel = inputs[0]?.[0]
    if (!channel || !this.sink) return true
    for (let i = 0; i < channel.length; i++) {
      this.samples[this.used++] = channel[i]
      if (this.used === this.size) {
        const samples = this.samples
        this.sink.postMessage({ samples, time: (currentFrame + i + 1) / sampleRate }, [samples.buffer])
        this.samples = new Float32Array(this.size)
        this.used = 0
      }
    }
    return true
  }
}
registerProcessor('legato-capture', LegatoCapture)
