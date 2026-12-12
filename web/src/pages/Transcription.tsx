import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Cpu, Eye, EyeOff, Layers, Loader2, Sparkles, Volume2, VolumeX, ZoomIn } from 'lucide-react'
import { api } from '../api/client'
import { useJobs } from '../api/jobs'
import type { TranscriptionDTO } from '../api/types'
import {
  isMelodyTrackName,
  isMidiSourceMode,
  SCORE_MELODY_TRACK_KEY,
  type AudioEngine,
  type AudioEngineState,
  type AudioSourceMode,
} from '../audio'
import { prepareScore, type PreparedScore } from '../data/score'

const PALETTE = [
  '#d4b57a', '#7fc4c9', '#b7a6ea', '#e58a7a', '#8fc5a8', '#e3b65c', '#9db4e8', '#d99bc2',
  '#a3b18a', '#c9a27e', '#7aa5a0', '#c7a6e0', '#e0b3a0', '#9fc3d6', '#b5c48f', '#d2a6a6',
]

export interface InspectPanelProps {
  songId: string
  engineRef: React.RefObject<AudioEngine | null>
  engineState: AudioEngineState | null
  source: AudioSourceMode
  onSelectSource: (target: AudioSourceMode) => void
  playing: boolean
  onSeek: (sec: number) => void
  synthGuideVol: number
  onSynthGuideVolChange: (volPct: number) => void
  onTrackMute: (trackName: string, muted: boolean) => void
  onTrackVolume: (trackName: string, volume01: number) => void
  onFullStemsReady?: () => void
}

/**
 * Embedded Tab 2 ("转谱检视") inside the unified Song Workspace.
 * Shares the SAME AudioEngine instance as Tab 1 ("乐谱") so switching tabs never interrupts playback!
 */
export function InspectPanel({
  songId,
  engineRef,
  engineState,
  source,
  onSelectSource,
  playing,
  onSeek,
  synthGuideVol,
  onSynthGuideVolChange,
  onTrackMute,
  onTrackVolume,
  onFullStemsReady,
}: InspectPanelProps) {
  const [data, setData] = useState<TranscriptionDTO | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [triggering, setTriggering] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await api.getTranscription(songId)
      setData(res)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : '无法加载转谱数据')
    } finally {
      setLoading(false)
    }
  }, [songId])

  useEffect(() => {
    load()
  }, [load])

  const jobs = useJobs((ev) => {
    const sid = ev.job?.songId ?? ev.songId ?? ev.song_id
    if (ev.type === 'job_done' && sid === songId) {
      load()
      onFullStemsReady?.()
    }
  })

  if (loading) {
    return (
      <div className="inspect-wrap">
        <div className="practice-loading"><span className="shimmer" />正在加载转谱检视数据…</div>
      </div>
    )
  }
  if (error || !data) {
    return (
      <div className="inspect-wrap">
        <div className="card" style={{ padding: 28, maxWidth: 480, margin: '36px auto', display: 'grid', gap: 12 }}>
          <h3 className="section-title">无法加载转谱数据</h3>
          <p className="muted" style={{ margin: 0 }}>{error || '该歌曲尚未完成转谱。'}</p>
          <button className="btn sm primary" onClick={load} style={{ justifySelf: 'start' }}>重试</button>
        </div>
      </div>
    )
  }

  return (
    <InspectInner
      data={data}
      engineRef={engineRef}
      engineState={engineState}
      source={source}
      onSelectSource={onSelectSource}
      playing={playing}
      liveJob={jobs.bySong[songId]}
      triggering={triggering}
      onSeek={onSeek}
      synthGuideVol={synthGuideVol}
      onSynthGuideVolChange={onSynthGuideVolChange}
      onTrackMute={onTrackMute}
      onTrackVolume={onTrackVolume}
      onTriggerFullStems={async () => {
        setTriggering(true)
        try {
          await api.prioritizeSong(songId, 'full_stems')
        } finally {
          setTriggering(false)
        }
      }}
    />
  )
}

function InspectInner({
  data,
  engineRef,
  engineState,
  source,
  onSelectSource,
  playing,
  liveJob,
  triggering,
  onSeek,
  synthGuideVol,
  onSynthGuideVolChange,
  onTrackMute,
  onTrackVolume,
  onTriggerFullStems,
}: {
  data: TranscriptionDTO
  engineRef: React.RefObject<AudioEngine | null>
  engineState: AudioEngineState | null
  source: AudioSourceMode
  onSelectSource: (target: AudioSourceMode) => void
  playing: boolean
  liveJob?: { status: string; progress: number; label?: string | null }
  triggering: boolean
  onSeek: (sec: number) => void
  synthGuideVol: number
  onSynthGuideVolChange: (volPct: number) => void
  onTrackMute: (trackName: string, muted: boolean) => void
  onTrackVolume: (trackName: string, volume01: number) => void
  onTriggerFullStems: () => Promise<void>
}) {
  const song: PreparedScore = useMemo(
    () =>
      prepareScore(
        {
          bar0: 0,
          bar1: 1,
          bpm: data.bpm,
          key: data.key,
          meter: data.meter,
          duration: data.duration,
          beats: data.beats,
          firstDownbeatIndex: data.firstDownbeatIndex,
          melody: data.melody,
          chords: data.chords,
          sections: data.sections,
          tracks: data.tracks,
        },
        { id: data.song.id, title: data.song.title, artist: data.song.artist, duration: data.duration },
      ),
    [data],
  )

  const canvasRef = useRef<HTMLCanvasElement>(null)
  const playheadRef = useRef(0)
  const lastChordX = useRef(0)
  const [hidden, setHidden] = useState<Record<number, boolean>>({})
  const [showMelody, setShowMelody] = useState(true)
  const [zoom, setZoom] = useState(64)
  const [offset, setOffset] = useState(0)
  const offsetRef = useRef(offset)
  offsetRef.current = offset

  const tracks = song.tracks
  const orderedTracks = useMemo(() => {
    const mel: Array<{ tr: (typeof tracks)[number]; index: number; isMelody: boolean }> = []
    const other: Array<{ tr: (typeof tracks)[number]; index: number; isMelody: boolean }> = []
    tracks.forEach((tr, index) => {
      if (!tr.drum && isMelodyTrackName(tr.name)) {
        mel.push({ tr, index, isMelody: true })
      } else {
        other.push({ tr, index, isMelody: false })
      }
    })
    return [...mel, ...other]
  }, [tracks])

  const hasMidiMelodyTrack = useMemo(
    () => tracks.some((tr) => !tr.drum && isMelodyTrackName(tr.name)),
    [tracks],
  )

  const pitchTracks = useMemo(() => tracks.filter((tr) => !tr.drum), [tracks])
  const pRange = useMemo(() => {
    let lo = 127
    let hi = 0
    for (const tr of pitchTracks) {
      for (const n of tr.notes) {
        lo = Math.min(lo, n[2])
        hi = Math.max(hi, n[2])
      }
    }
    for (const m of song.melody) {
      lo = Math.min(lo, m.p)
      hi = Math.max(hi, m.p)
    }
    if (hi < lo) return [48, 84]
    return [Math.max(21, lo - 3), Math.min(108, hi + 3)]
  }, [pitchTracks, song.melody])

  const drawCanvas = useCallback(
    (curT: number) => {
      const c = canvasRef.current
      if (!c) return
      const dpr = window.devicePixelRatio || 1
      const W = c.clientWidth
      const H = c.clientHeight
      if (!W || !H) return
      if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) {
        c.width = Math.round(W * dpr)
        c.height = Math.round(H * dpr)
      }
      const g = c.getContext('2d')!
      g.setTransform(dpr, 0, 0, dpr, 0, 0)
      const cs = getComputedStyle(document.documentElement)
      const line = cs.getPropertyValue('--line').trim()
      const line2 = cs.getPropertyValue('--line-2').trim()
      const text3 = cs.getPropertyValue('--text-3').trim()
      const ink = cs.getPropertyValue('--text').trim()
      const accent = cs.getPropertyValue('--accent').trim()
      const vocal = cs.getPropertyValue('--vocal').trim()
      const inst = cs.getPropertyValue('--inst').trim()

      const off = offsetRef.current
      g.clearRect(0, 0, W, H)
      const hasDrums = tracks.some((tr) => tr.drum)
      const drumH = hasDrums ? 42 : 0
      const rollH = H - drumH - 8
      const [lo, hi] = pRange
      const span = Math.max(12, hi - lo)
      const x = (s: number) => (s - off) * zoom
      const y = (p: number) => rollH - ((p - lo) / span) * rollH
      const rh = Math.max(3, rollH / span - 0.5)

      for (let p = Math.ceil(lo / 12) * 12; p <= hi; p += 12) {
        g.strokeStyle = line
        g.beginPath()
        g.moveTo(0, y(p) + 0.5)
        g.lineTo(W, y(p) + 0.5)
        g.stroke()
        g.fillStyle = text3
        g.font = '10px Inter Variable, sans-serif'
        g.fillText(`C${p / 12 - 1}`, 4, y(p) - 3)
      }

      song.beats.forEach((b, i) => {
        if (b < off - 1 || b > off + W / zoom + 1) return
        const bar = (i - song.firstDownbeatIndex) % (song.meter?.[0] || 4) === 0
        g.strokeStyle = bar ? line2 : line
        g.beginPath()
        g.moveTo(Math.round(x(b)) + 0.5, 0)
        g.lineTo(Math.round(x(b)) + 0.5, H)
        g.stroke()
      })

      // 1. Draw accompaniment tracks at full original brightness (never dimmed)
      tracks.forEach((tr, ti) => {
        if (hidden[ti] || (!tr.drum && isMelodyTrackName(tr.name))) return
        g.fillStyle = PALETTE[ti % PALETTE.length]
        for (const [s, d, p, v] of tr.notes) {
          if (s + d < off || s > off + W / zoom) continue
          g.globalAlpha = 0.35 + ((v || 90) / 127) * 0.55
          if (tr.drum) {
            const yy = rollH + 8 + ((p % 12) / 12) * Math.max(10, drumH - 6)
            g.fillRect(x(s), yy, 3, 3)
          } else {
            g.fillRect(x(s), y(p) - rh / 2, Math.max(2, d * zoom - 1), rh)
          }
        }
      })

      // 2. Draw MIDI melody track cleanly on top in theme accent color
      tracks.forEach((tr, ti) => {
        if (hidden[ti] || tr.drum || !isMelodyTrackName(tr.name)) return
        const melH = rh + 1.2
        g.fillStyle = accent
        g.globalAlpha = 0.94
        for (const [s, d, p] of tr.notes) {
          if (s + d < off || s > off + W / zoom) continue
          g.fillRect(x(s), y(p) - melH / 2, Math.max(2.5, d * zoom - 1), melH)
        }
      })
      g.globalAlpha = 1

      // 3. Crisp SheetSage melody outline
      if (showMelody) {
        g.lineWidth = 1.5
        for (const n of song.melody) {
          if (n.te < off || n.t > off + W / zoom) continue
          if (!tracks.length) {
            g.fillStyle = n.tr === 0 ? vocal : inst
            g.globalAlpha = 0.78
            g.fillRect(x(n.t), y(n.p) - rh / 2, Math.max(3, (n.te - n.t) * zoom - 1), rh)
            g.globalAlpha = 1
          }
          g.strokeStyle = ink
          g.strokeRect(x(n.t) + 0.5, y(n.p) - rh / 2 - 1.5, Math.max(3, (n.te - n.t) * zoom - 1), rh + 3)
        }
      }

      g.strokeStyle = accent
      g.lineWidth = 1.6
      g.beginPath()
      g.moveTo(x(curT), 0)
      g.lineTo(x(curT), H)
      g.stroke()
    },
    [hidden, pRange, showMelody, song, tracks, zoom],
  )

  // Initial / state-change paint
  useEffect(() => {
    const t = engineRef.current?.getPresentationTime?.() ?? playheadRef.current
    playheadRef.current = t
    drawCanvas(t)
  }, [drawCanvas, engineRef, offset, zoom, hidden, showMelody])

  // Follow shared AudioEngine clock strictly while playing (zero allocation)
  useEffect(() => {
    if (!playing) return
    let raf = 0
    const tick = () => {
      const eng = engineRef.current
      if (eng) {
        const nt = eng.getPresentationTime ? eng.getPresentationTime() : eng.getCurrentSourceTime()
        playheadRef.current = nt
        const c = canvasRef.current
        if (c) {
          const vis = c.clientWidth / zoom
          if (nt > offsetRef.current + vis * 0.8 || nt < offsetRef.current) {
            const nextOff = Math.max(0, nt - vis * 0.2)
            offsetRef.current = nextOff
            setOffset(nextOff)
          }
        }
        drawCanvas(nt)
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [drawCanvas, engineRef, playing, zoom])

  const onWheel = (e: React.WheelEvent) => {
    if (e.ctrlKey) {
      setZoom((z) => Math.max(18, Math.min(240, z * (e.deltaY > 0 ? 0.9 : 1.1))))
    } else {
      setOffset((o) => Math.max(-2, Math.min(song.duration, o + (e.deltaY + e.deltaX) / zoom)))
    }
  }

  const visible = 1200 / zoom
  const chordsInView = song.chords
    .map((c) => ({ ...c, t: song.tickToTime(c.s) }))
    .filter((c) => c.t >= offset - 2 && c.t <= offset + visible + 4)
    .filter((c, i) => {
      if (i === 0) {
        lastChordX.current = c.t
        return true
      }
      if ((c.t - lastChordX.current) * zoom < 64) return false
      lastChordX.current = c.t
      return true
    })

  const totalTrackNotes = tracks.reduce((a, tr) => a + tr.notes.length, 0)
  const ticksPerBar = song.ticksPerBar || 16
  const trackMutes = engineState?.trackMutes ?? {}
  const trackVolumes = engineState?.trackVolumes ?? {}
  const soloTrack = engineState?.soloTrack ?? null
  const isScoreSolo = soloTrack === SCORE_MELODY_TRACK_KEY
  const isScoreOn = isScoreSolo || synthGuideVol > 0
  const scoreVolPct = isScoreSolo ? Math.max(75, synthGuideVol) : synthGuideVol

  const ensureMidiSource = () => {
    if (!isMidiSourceMode(source)) {
      onSelectSource('midi')
    }
  }

  return (
    <div className="inspect-wrap">
      <div className="inspect-grid">
        <aside className="inspect-side">
          {/* Phase 2 Stems & Multi-Track MIDI */}
          <div className="panel">
            <div className="panel-head">
              <span className="eyebrow">音轨与多轨 MIDI</span>
              <span className="faint num" style={{ fontSize: 11.5 }}>
                {tracks.length ? `${totalTrackNotes.toLocaleString()} 音` : '仅主旋律'}
              </span>
            </div>

            {tracks.length > 0 ? (
              <div className="tx-tracks">
                {orderedTracks.map(({ tr, index: i, isMelody }) => {
                  const isMuted = Boolean(trackMutes[tr.name])
                  const isSolo = soloTrack === tr.name
                  const maxPct = 150
                  const rawPct = Math.round((trackVolumes[tr.name] ?? 1) * 100)
                  const sliderPct = isMuted && !isSolo ? 0 : Math.min(maxPct, rawPct)
                  const label = isMelody ? '主旋律' : tr.name.replace(/_/g, ' ')
                  return (
                    <div
                      key={`${tr.name}-${i}`}
                      className={`tx-track-row ${isMelody ? 'is-melody' : ''} ${hidden[i] ? 'off' : ''}`}
                    >
                      <div className="tx-track-top">
                        <button
                          type="button"
                          className="tx-track-main"
                          onClick={() => setHidden((h) => ({ ...h, [i]: !h[i] }))}
                          title={hidden[i] ? `显示 ${label} 卷帘音符` : `隐藏 ${label} 卷帘音符`}
                        >
                          <span className="sw" style={{ background: isMelody ? 'var(--accent)' : PALETTE[i % PALETTE.length] }} />
                          <span className="ellipsis" style={{ flex: 1, textTransform: isMelody ? undefined : 'capitalize', fontWeight: isMelody ? 600 : undefined }}>
                            {label}
                          </span>
                          <span className="faint num" style={{ fontSize: 10.5 }}>{tr.notes.length}</span>
                          {hidden[i] ? <EyeOff size={12} className="faint" /> : <Eye size={12} className="faint" />}
                        </button>
                        <div className="tx-track-actions">
                          <button
                            type="button"
                            className={`tx-act-btn ${isMuted ? 'muted' : ''}`}
                            onClick={() => {
                              ensureMidiSource()
                              onTrackMute(tr.name, !isMuted)
                            }}
                            title={isMuted ? `取消静音 ${label}` : `静音 ${label}`}
                            aria-label={`静音 ${label}`}
                          >
                            {isMuted ? <VolumeX size={12} /> : <Volume2 size={12} />}
                          </button>
                          <button
                            type="button"
                            className={`tx-act-btn solo ${isSolo ? 'on' : ''}`}
                            onClick={() => {
                              ensureMidiSource()
                              engineRef.current?.setTrackSolo(isSolo ? null : tr.name)
                            }}
                            title={isSolo ? '取消独奏' : `独奏 ${label}`}
                            aria-label={`独奏 ${label}`}
                          >
                            S
                          </button>
                        </div>
                      </div>
                      <div className="tx-track-vol-row">
                        <input
                          type="range"
                          className="range tx-track-vol"
                          min={0}
                          max={maxPct}
                          step={5}
                          value={sliderPct}
                          aria-label={`${label} 音量`}
                          title={`调整 ${label} 音量（最高 150%）`}
                          onChange={(e) => {
                            ensureMidiSource()
                            const nextPct = +e.target.value
                            if (nextPct === 0) {
                              onTrackMute(tr.name, true)
                            } else {
                              if (isMuted) onTrackMute(tr.name, false)
                              onTrackVolume(tr.name, nextPct / 100)
                            }
                          }}
                          style={{ ['--p' as never]: `${Math.min(100, (sliderPct / maxPct) * 100)}%` }}
                        />
                        <span className={`tx-vol-val num ${sliderPct > 100 ? 'boost' : ''}`}>
                          {isMuted && !isSolo ? '静音' : `${sliderPct}%`}
                        </span>
                      </div>
                    </div>
                  )
                })}

                <div className={`tx-track-row ${!hasMidiMelodyTrack ? 'is-melody' : ''} ${showMelody ? '' : 'off'}`}>
                  <div className="tx-track-top">
                    <button
                      type="button"
                      className="tx-track-main"
                      onClick={() => setShowMelody(!showMelody)}
                      title="显示/隐藏 SheetSage 旋律轮廓"
                    >
                      <span className="sw outline" />
                      <span className="ellipsis" style={{ flex: 1, fontWeight: !hasMidiMelodyTrack ? 600 : undefined }}>
                        {hasMidiMelodyTrack ? 'SheetSage 轮廓' : '主旋律'}
                      </span>
                      <span className="faint num" style={{ fontSize: 10.5 }}>{song.melody.length}</span>
                      {showMelody ? <Eye size={12} className="faint" /> : <EyeOff size={12} className="faint" />}
                    </button>
                    <div className="tx-track-actions">
                      {!hasMidiMelodyTrack && (
                        <button
                          type="button"
                          className={`tx-act-btn ${!isScoreOn ? 'muted' : ''}`}
                          onClick={() => {
                            ensureMidiSource()
                            if (isScoreSolo) {
                              engineRef.current?.setTrackSolo(null)
                              onSynthGuideVolChange(0)
                            } else {
                              onSynthGuideVolChange(synthGuideVol > 0 ? 0 : 100)
                            }
                          }}
                          title={isScoreOn ? '静音主旋律' : '开启主旋律'}
                          aria-label="开关主旋律"
                        >
                          {isScoreOn ? <Volume2 size={12} /> : <VolumeX size={12} />}
                        </button>
                      )}
                      <button
                        type="button"
                        className={`tx-act-btn solo ${isScoreSolo ? 'on' : ''}`}
                        onClick={() => {
                          ensureMidiSource()
                          engineRef.current?.setTrackSolo(isScoreSolo ? null : SCORE_MELODY_TRACK_KEY)
                        }}
                        title={isScoreSolo ? '取消独奏主旋律' : '独奏核对旋律'}
                        aria-label="独奏核对旋律"
                      >
                        S
                      </button>
                    </div>
                  </div>
                  {!hasMidiMelodyTrack && (
                    <div className="tx-track-vol-row">
                      <input
                        type="range"
                        className="range tx-track-vol"
                        min={0}
                        max={150}
                        step={5}
                        value={Math.min(150, scoreVolPct)}
                        aria-label="主旋律音量"
                        onChange={(e) => {
                          ensureMidiSource()
                          onSynthGuideVolChange(+e.target.value)
                        }}
                        style={{ ['--p' as never]: `${Math.min(100, (Math.min(150, scoreVolPct) / 150) * 100)}%` }}
                      />
                      <span className={`tx-vol-val num ${scoreVolPct > 100 ? 'boost' : ''}`}>
                        {scoreVolPct === 0 ? '关' : `${Math.min(150, scoreVolPct)}%`}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              /* Phase 1: Hide empty 6-stem placeholder, offer clean 1-click Phase 2 trigger */
              <div style={{ display: 'grid', gap: 10 }}>
                <div className={`tx-track-row is-melody ${showMelody ? '' : 'off'}`}>
                  <div className="tx-track-top">
                    <button
                      type="button"
                      className="tx-track-main"
                      onClick={() => setShowMelody(!showMelody)}
                    >
                      <span className="sw outline" />
                      <span className="ellipsis" style={{ flex: 1, fontWeight: 600 }}>主旋律</span>
                      <span className="faint num" style={{ fontSize: 10.5 }}>{song.melody.length}</span>
                      {showMelody ? <Eye size={12} className="faint" /> : <EyeOff size={12} className="faint" />}
                    </button>
                    <div className="tx-track-actions">
                      <button
                        type="button"
                        className={`tx-act-btn ${!isScoreOn ? 'muted' : ''}`}
                        onClick={() => {
                          ensureMidiSource()
                          if (isScoreSolo) {
                            engineRef.current?.setTrackSolo(null)
                            onSynthGuideVolChange(0)
                          } else {
                            onSynthGuideVolChange(synthGuideVol > 0 ? 0 : 100)
                          }
                        }}
                        title={isScoreOn ? '静音主旋律' : '开启主旋律'}
                        aria-label="开关主旋律"
                      >
                        {isScoreOn ? <Volume2 size={12} /> : <VolumeX size={12} />}
                      </button>
                      <button
                        type="button"
                        className={`tx-act-btn solo ${isScoreSolo ? 'on' : ''}`}
                        onClick={() => {
                          ensureMidiSource()
                          engineRef.current?.setTrackSolo(isScoreSolo ? null : SCORE_MELODY_TRACK_KEY)
                        }}
                        title={isScoreSolo ? '取消独奏主旋律' : '独奏主旋律'}
                        aria-label="独奏主旋律"
                      >
                        S
                      </button>
                    </div>
                  </div>
                  <div className="tx-track-vol-row">
                    <input
                      type="range"
                      className="range tx-track-vol"
                      min={0}
                      max={150}
                      step={5}
                      value={Math.min(150, scoreVolPct)}
                      aria-label="主旋律音量"
                      onChange={(e) => {
                        ensureMidiSource()
                        onSynthGuideVolChange(+e.target.value)
                      }}
                      style={{ ['--p' as never]: `${Math.min(100, (Math.min(150, scoreVolPct) / 150) * 100)}%` }}
                    />
                    <span className={`tx-vol-val num ${scoreVolPct > 100 ? 'boost' : ''}`}>
                      {scoreVolPct === 0 ? '关' : `${Math.min(150, scoreVolPct)}%`}
                    </span>
                  </div>
                </div>
                <div className="phase2-callout">
                  <div style={{ fontSize: 12.5, fontWeight: 500 }}>需要消音伴奏与 6 轨 MIDI？</div>
                  <div className="faint" style={{ fontSize: 11.5, lineHeight: 1.5 }}>
                    当前为 Phase 1 快速旋律谱。按需触发 Phase 2（约 25 秒）即可分离人声/伴奏并生成完整多轨伴奏 MIDI。
                  </div>
                  {liveJob && liveJob.status === 'running' ? (
                    <div>
                      <div className="row faint" style={{ fontSize: 11.5, gap: 6 }}>
                        <Loader2 size={12} className="spin" />
                        <span>{liveJob.label || '正在分离伴奏…'}</span>
                        <span className="num">{Math.round(liveJob.progress)}%</span>
                      </div>
                      <div className="bar"><i style={{ width: `${Math.max(5, liveJob.progress)}%` }} /></div>
                    </div>
                  ) : (
                    <button className="btn sm primary" onClick={onTriggerFullStems} disabled={triggering}>
                      <Sparkles size={12} />
                      {triggering ? '已加入优先队列…' : '立即生成消音伴奏与多轨 MIDI'}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Only render 6-stem waveforms when stems ACTUALLY exist (no empty Phase 1 placeholder!) */}
          {data.hasStems && data.stems?.length > 0 && (
            <div className="panel">
              <div className="panel-head"><span className="eyebrow">分离音轨</span><Layers size={14} className="faint" /></div>
              <div className="stems">
                {data.stems.map((st, i) => {
                  const peaks = st.peaks?.length
                    ? st.peaks
                    : Array.from({ length: 48 }, (_, k) => 0.15 + Math.abs(Math.sin(k * (0.3 + i * 0.13))) * 0.7)
                  return (
                    <div key={st.name} className="stem" style={{ opacity: st.available ? 1 : 0.4 }}>
                      <span style={{ width: 54, textTransform: 'capitalize' }}>{st.name}</span>
                      <svg viewBox={`0 0 ${peaks.length * 2} 18`} className="wave">
                        {peaks.map((v, k) => {
                          const h = Math.max(2, Math.min(16, v * 16))
                          return <rect key={k} x={k * 2} y={9 - h / 2} width="1.2" height={h} rx=".6" />
                        })}
                      </svg>
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {/* Analysis metadata */}
          <div className="panel">
            <div className="panel-head"><span className="eyebrow">分析信息</span><Cpu size={14} className="faint" /></div>
            <dl className="kv">
              <dt>调性</dt><dd>{song.key.replace('Major', '大调').replace('minor', '小调')}</dd>
              <dt>速度</dt>
              <dd className="num">
                {song.meter[1] === 8 && song.meter[0] >= 6 && song.meter[0] % 3 === 0
                  ? `♩.=${Math.round(song.bpm / 3)} · ${song.meter[0]}/${song.meter[1]}`
                  : `${song.bpm} BPM`}
              </dd>
              <dt>拍号</dt><dd className="num">{song.meter[0]}/{song.meter[1]} · {song.beats.length} 拍</dd>
              <dt>旋律</dt><dd className="num">{song.melody.filter((m) => m.tr === 0).length} 人声 / {song.melody.filter((m) => m.tr === 1).length} 器乐</dd>
              <dt>和弦</dt><dd className="num">{song.chords.length} 个</dd>
            </dl>
          </div>
        </aside>

        <div className="inspect-main card">
          <div className="tx-toolbar">
            <span className="eyebrow">钢琴卷帘 & 对齐检视</span>
            <span className="faint" style={{ fontSize: 11.5 }}>共享底部播控 · 点击任意位置跳转</span>
            <span className="spacer" />
            <span className="faint row" style={{ gap: 8, fontSize: 12 }}>
              <ZoomIn size={14} />
              <input
                type="range"
                className="range"
                min={18}
                max={240}
                value={zoom}
                onChange={(e) => setZoom(+e.target.value)}
                style={{ width: 110, ['--p' as never]: `${((zoom - 18) / 222) * 100}%` }}
              />
            </span>
          </div>
          <div className="tx-lanes">
            <div className="lane">
              <span className="lane-l">段落</span>
              <div className="lane-c">
                {song.sections.map((s) => {
                  const t0 = song.tickToTime(s.bar0 * ticksPerBar)
                  const t1 = song.tickToTime(s.bar1 * ticksPerBar)
                  return (
                    <span
                      key={s.id}
                      className={`lane-sec k-${s.kind}`}
                      style={{ left: (t0 - offset) * zoom, width: Math.max(12, (t1 - t0) * zoom - 2) }}
                    >
                      {s.label}
                    </span>
                  )
                })}
              </div>
            </div>
            <div className="lane">
              <span className="lane-l">和弦</span>
              <div className="lane-c">
                {chordsInView.map((c, i) => (
                  <span key={i} className="lane-chord" style={{ left: (c.t - offset) * zoom }}>{c.l}</span>
                ))}
              </div>
            </div>
            <div className="lane thin">
              <span className="lane-l">旋律</span>
              <div className="lane-c">
                {song.melody
                  .filter((n) => n.te > offset && n.t < offset + visible + 4)
                  .map((n) => (
                    <i
                      key={n.id}
                      className={n.tr === 0 ? 'vo' : 'in'}
                      style={{ left: (n.t - offset) * zoom, width: Math.max(2, (n.te - n.t) * zoom - 1) }}
                    />
                  ))}
              </div>
            </div>
          </div>
          <canvas
            ref={canvasRef}
            className="tx-canvas"
            onWheel={onWheel}
            onClick={(e) => {
              const r = (e.target as HTMLCanvasElement).getBoundingClientRect()
              const target = Math.max(0, Math.min(song.duration, offset + (e.clientX - r.left) / zoom))
              onSeek(target)
              drawCanvas(target)
            }}
          />
        </div>
      </div>
    </div>
  )
}

export default InspectPanel
