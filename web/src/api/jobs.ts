/** WebSocket live job progress subscriber with auto-reconnect and REST fallback. */
import { useEffect, useRef, useState } from 'react'
import { api } from './client'
import type { GpuMode, JobDTO, WsJobEvent } from './types'

export interface JobsState {
  connected: boolean
  workerAlive: boolean
  gpuMode?: GpuMode
  gpuOnline?: boolean
  gpuDetail?: string | null
  jobs: JobDTO[]
  running: JobDTO[]
  queuedCount: number
  /** Per-song live status/progress overlay from WS events */
  bySong: Record<string, { stage: string; status: string; progress: number; label?: string; step?: string; error?: string }>
  lastEvent: WsJobEvent | null
}

const INITIAL: JobsState = {
  connected: false,
  workerAlive: false,
  jobs: [],
  running: [],
  queuedCount: 0,
  bySong: {},
  lastEvent: null,
}

type Listener = (ev: WsJobEvent) => void

class JobsBus {
  private ws: WebSocket | null = null
  private timer: number | null = null
  private reconnectDelay = 1200
  private listeners = new Set<() => void>()
  private eventListeners = new Set<Listener>()
  private started = false
  state: JobsState = INITIAL

  start() {
    if (this.started) return
    this.started = true
    this.pollOnce()
    this.connect()
  }

  private emit() {
    this.listeners.forEach((fn) => fn())
  }

  private emitEvent(ev: WsJobEvent) {
    this.eventListeners.forEach((fn) => fn(ev))
  }

  subscribe(fn: () => void) {
    this.start()
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  onEvent(fn: Listener) {
    this.start()
    this.eventListeners.add(fn)
    return () => {
      this.eventListeners.delete(fn)
    }
  }

  async pollOnce() {
    try {
      const res = await api.listJobs()
      this.applySnapshot(
        res.jobs ?? [],
        res.running ?? [],
        res.queuedCount ?? 0,
        Boolean(res.workerAlive),
        res.gpuMode,
        res.gpuOnline,
        res.gpuDetail,
      )
    } catch {
      // backend might be starting up
    }
  }

  private applySnapshot(
    jobs: JobDTO[],
    running: JobDTO[],
    queuedCount: number,
    workerAlive: boolean,
    gpuMode?: GpuMode,
    gpuOnline?: boolean,
    gpuDetail?: string | null,
  ) {
    const bySong: JobsState['bySong'] = {}
    for (const j of jobs) {
      if (j.status === 'running' || j.status === 'queued' || (j.status === 'failed' && j.latest)) {
        const cur = bySong[j.songId]
        if (!cur || j.status === 'running') {
          bySong[j.songId] = {
            stage: j.stage,
            status: j.status,
            progress: j.progress ?? 0,
            label: j.label ?? undefined,
            step: j.step ?? undefined,
            error: j.error ?? undefined,
          }
        }
      }
    }
    this.state = {
      ...this.state,
      workerAlive,
      gpuMode: gpuMode ?? this.state.gpuMode,
      gpuOnline: gpuOnline ?? workerAlive,
      gpuDetail: gpuDetail !== undefined ? gpuDetail : this.state.gpuDetail,
      jobs,
      running: running.length ? running : jobs.filter((j) => j.status === 'running'),
      queuedCount: queuedCount ?? jobs.filter((j) => j.status === 'queued').length,
      bySong,
    }
    this.emit()
  }

  private handleMessage(ev: WsJobEvent) {
    if (ev.type === 'snapshot') {
      this.applySnapshot(
        ev.jobs ?? [],
        ev.running ?? [],
        ev.queuedCount ?? 0,
        Boolean(ev.workerAlive),
        ev.gpuMode,
        ev.gpuOnline,
        ev.gpuDetail,
      )
      this.state = { ...this.state, lastEvent: ev }
      this.emit()
      this.emitEvent(ev)
      return
    }
    const songId = ev.job?.songId ?? ev.songId ?? ev.song_id
    if (ev.type === 'job_update' && songId) {
      const progress = ev.job?.progress ?? ev.progress ?? 0
      const label = ev.job?.label ?? ev.label ?? undefined
      const step = ev.job?.step ?? ev.step ?? undefined
      const stage = ev.job?.stage ?? ev.stage ?? 'score_fast'
      const status = ev.job?.status ?? ev.status ?? 'running'
      if (status === 'queued' || status === 'cancelling' || !this.state.running.some((j) => j.id === ev.jobId)) {
        void this.pollOnce()
      }
      const bySong = {
        ...this.state.bySong,
        [songId]: { stage, status, progress, label, step },
      }
      const nextJobs = ev.job
        ? [...this.state.jobs.filter((j) => j.id !== ev.job!.id), ev.job]
        : this.state.jobs.map((j) => (j.songId === songId && j.status === 'running' ? { ...j, progress, label, step } : j))
      this.state = {
        ...this.state,
        jobs: nextJobs,
        running: nextJobs.filter((j) => j.status === 'running'),
        queuedCount: this.state.queuedCount,
        bySong,
        lastEvent: ev,
      }
      this.emit()
      this.emitEvent(ev)
      return
    }
    if ((ev.type === 'job_done' || ev.type === 'job_error' || ev.type === 'job_cancelled') && songId) {
      const bySong = { ...this.state.bySong }
      if (ev.type !== 'job_error') {
        delete bySong[songId]
      } else {
        bySong[songId] = {
          stage: ev.job?.stage ?? ev.stage ?? 'score_fast',
          status: 'failed',
          progress: 0,
          error: ev.job?.error ?? ev.error ?? '转谱失败',
        }
      }
      this.state = { ...this.state, bySong, lastEvent: ev }
      this.emit()
      this.emitEvent(ev)
      // refresh full queue snapshot cleanly
      this.pollOnce()
      return
    }
    if (ev.type === 'scan_complete') {
      this.state = { ...this.state, lastEvent: ev }
      this.emit()
      this.emitEvent(ev)
      this.pollOnce()
    }
  }

  private connect() {
    if (typeof window === 'undefined') return
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const url = `${proto}//${window.location.host}/ws/jobs`
    try {
      const ws = new WebSocket(url)
      this.ws = ws
      ws.onopen = () => {
        this.reconnectDelay = 1200
        this.state = { ...this.state, connected: true }
        this.emit()
      }
      ws.onmessage = (m) => {
        try {
          const data = JSON.parse(m.data) as WsJobEvent
          this.handleMessage(data)
        } catch {
          // ignore malformed messages
        }
      }
      ws.onclose = () => {
        this.ws = null
        this.state = { ...this.state, connected: false }
        this.emit()
        this.scheduleReconnect()
      }
      ws.onerror = () => {
        ws.close()
      }
    } catch {
      this.scheduleReconnect()
    }
  }

  private scheduleReconnect() {
    if (this.timer != null) return
    const delay = this.reconnectDelay
    this.reconnectDelay = Math.min(10000, Math.round(this.reconnectDelay * 1.6))
    this.timer = window.setTimeout(() => {
      this.timer = null
      this.connect()
    }, delay)
  }
}

export const jobsBus = new JobsBus()

export function useJobs(onEvent?: Listener): JobsState {
  const [state, setState] = useState<JobsState>(() => jobsBus.state)
  const cbRef = useRef(onEvent)
  cbRef.current = onEvent

  useEffect(() => {
    const unsub = jobsBus.subscribe(() => setState(jobsBus.state))
    setState(jobsBus.state)
    const unsubEv = jobsBus.onEvent((ev) => cbRef.current?.(ev))
    return () => {
      unsub()
      unsubEv()
    }
  }, [])

  return state
}
