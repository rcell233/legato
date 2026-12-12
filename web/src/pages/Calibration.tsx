import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  Activity,
  CheckCircle2,
  Gauge,
  HelpCircle,
  Play,
  RefreshCw,
  RotateCcw,
  Sliders,
  Square,
  TriangleAlert,
  Volume2,
  Wind,
} from 'lucide-react'
import {
  LatencyCalibrator,
  LatencyVerifier,
  MidiInputManager,
  MonitorSynth,
  type BreathCCMode,
  type CalibrationProgress,
  type MidiAccessStatus,
  type VerifyMetronomeState,
} from '../midi'
import { midiName } from '../lib/theory'
import { useSettings } from '../state'

const PATCHES = [
  'Alto Sax · Breath',
  'Tenor Sax · Breath',
  'Soprano Sax',
  'Flute',
  'Warm Lead',
  'Synth Lead',
  'Lyricon',
]

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

export default function Calibration() {
  const { s, set, setMidiConnectedName } = useSettings()

  const [midiStatus, setMidiStatus] = useState<MidiAccessStatus | null>(null)
  const [breathLevel, setBreathLevel] = useState(0)
  const [lastNoteName, setLastNoteName] = useState<string | null>(null)
  const [audioHwInfo, setAudioHwInfo] = useState<{ outMs: number; sampleRate: number } | null>(null)

  // Calibration run parameters
  const [bpm, setBpm] = useState<number>(96)
  const [warmupBeats, setWarmupBeats] = useState<number>(4)
  const [recordBeats, setRecordBeats] = useState<number>(8)
  const [calibProg, setCalibProg] = useState<CalibrationProgress | null>(null)
  const [prevLatencyMs, setPrevLatencyMs] = useState<number | null>(null)
  const [appliedBanner, setAppliedBanner] = useState<string | null>(null)

  // Live verification metronome state
  const [verifyState, setVerifyState] = useState<VerifyMetronomeState>({
    running: false,
    bpm: 96,
    beatInBar: 0,
    lastRawMs: null,
    lastCompMs: null,
    recentHits: [],
  })

  const ctxRef = useRef<AudioContext | null>(null)
  const midiRef = useRef<MidiInputManager | null>(null)
  const synthRef = useRef<MonitorSynth | null>(null)
  const calibRef = useRef<LatencyCalibrator | null>(null)
  const verifierRef = useRef<LatencyVerifier | null>(null)
  const latencyMsRef = useRef<number>(s.latencyMs)
  latencyMsRef.current = s.latencyMs

  const refreshAudioHwInfo = (ctx: AudioContext) => {
    const outSec =
      (typeof ctx.outputLatency === 'number' && ctx.outputLatency > 0 ? ctx.outputLatency : 0) ||
      (typeof ctx.baseLatency === 'number' && ctx.baseLatency > 0 ? ctx.baseLatency : 0)
    setAudioHwInfo({
      outMs: Math.round(outSec * 1000),
      sampleRate: Math.round(ctx.sampleRate || 48000),
    })
  }

  const ensureAudioCtx = () => {
    if (!ctxRef.current) {
      ctxRef.current = new AudioContext({ latencyHint: 'interactive' })
    }
    if (ctxRef.current.state === 'suspended') {
      ctxRef.current.resume().then(() => {
        if (ctxRef.current) refreshAudioHwInfo(ctxRef.current)
      }).catch(() => {})
    } else {
      refreshAudioHwInfo(ctxRef.current)
    }
    return ctxRef.current
  }

  useEffect(() => {
    const midi = new MidiInputManager(() => ensureAudioCtx())
    const synth = new MonitorSynth(() => ensureAudioCtx())
    const calib = new LatencyCalibrator(() => ensureAudioCtx())
    const verifier = new LatencyVerifier(() => ensureAudioCtx(), () => latencyMsRef.current)

    midiRef.current = midi
    synthRef.current = synth
    calibRef.current = calib
    verifierRef.current = verifier

    const unsubStatus = midi.subscribeStatus((st) => {
      setMidiStatus(st)
      setMidiConnectedName(st.devices[0]?.name ?? null)
    })
    const unsubEv = midi.onEvent((ev) => {
      if (ev.type === 'breath') {
        setBreathLevel(ev.value)
      } else if (ev.type === 'noteon') {
        setLastNoteName(midiName(ev.pitch))
      }
    })
    const unsubMon = synth.connectMidiInput(midi)
    const unsubCalib = calib.subscribe((p) => setCalibProg(p))
    const unsubVerify = verifier.subscribe((vs) => setVerifyState(vs))

    midi.requestAccess().catch(() => {})

    return () => {
      unsubStatus()
      unsubEv()
      unsubMon()
      unsubCalib()
      unsubVerify()
      calib.dispose()
      verifier.dispose()
      synth.dispose()
      midi.dispose()
      ctxRef.current?.close().catch(() => {})
      ctxRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const devs = midiRef.current?.getStatus().devices ?? []
    const matched = s.device ? devs.find((d) => d.id === s.device || d.name === s.device) : null
    midiRef.current?.setConfig({
      deviceId: matched ? matched.id : s.device || 'all',
      breathCC: (s.breathCC as BreathCCMode) || 'CC2',
      inputTranspose: 0,
      softTransposeSemis: 0,
      latencyMs: s.latencyMs,
      monophonicLegato: true,
    })
  }, [s.device, s.breathCC, s.latencyMs])

  useEffect(() => {
    synthRef.current?.setEnabled(s.monitorSynth)
    synthRef.current?.setPatch(s.monitorPatch)
    synthRef.current?.setVolume(0.72)
  }, [s.monitorSynth, s.monitorPatch])

  useEffect(() => {
    verifierRef.current?.setBpm(bpm)
  }, [bpm])

  const devices = midiStatus?.devices ?? []
  const connected = devices.length > 0
  const isSecure = midiStatus?.isSecureContext ?? (typeof window !== 'undefined' ? window.isSecureContext : true)
  const insecureBlocked = Boolean(midiStatus?.insecureContextBlocked || !isSecure)

  const handleStartOrStopCalib = async (btn?: HTMLButtonElement | null) => {
    btn?.blur()
    const calib = calibRef.current
    if (!calib) return
    ensureAudioCtx()

    // Stop verification metronome if running
    if (verifyState.running) {
      verifierRef.current?.stop()
    }

    if (calibProg?.running) {
      calib.stop()
      return
    }

    const beforeMs = s.latencyMs
    setAppliedBanner(null)
    try {
      const res = await calib.start({
        prepDelaySec: 1.25,
        warmupClicks: warmupBeats,
        clicks: recordBeats,
        bpm,
        midi: midiRef.current ?? undefined,
        listenSpaceKey: true,
      })
      if (res.validSamples >= 3) {
        setPrevLatencyMs(beforeMs)
        set({ latencyMs: res.medianMs })
        setAppliedBanner(`已自动更新延迟补偿：${beforeMs} ms → ${res.medianMs} ms`)
      }
    } catch {
      // handled via progress state
    }
  }

  const handleToggleVerify = async (btn?: HTMLButtonElement | null) => {
    btn?.blur()
    const verifier = verifierRef.current
    if (!verifier) return
    ensureAudioCtx()

    if (calibProg?.running) {
      calibRef.current?.stop()
    }

    if (verifyState.running) {
      verifier.stop()
    } else {
      await verifier.start({
        bpm,
        midi: midiRef.current ?? undefined,
        listenSpaceKey: true,
      })
    }
  }

  const handleScreenTap = (btn?: HTMLButtonElement | null) => {
    btn?.blur()
    const now = performance.now()
    if (calibProg?.running) {
      calibRef.current?.recordTap(now)
    } else if (verifyState.running) {
      verifierRef.current?.recordAttack(now, null)
    }
  }

  const strictnessWindow = s.strictness === 'strict' ? 50 : s.strictness === 'relaxed' ? 150 : 100
  const strictnessHit = s.strictness === 'strict' ? 28 : s.strictness === 'relaxed' ? 85 : 55

  const verifyResidualAvg = useMemo(() => {
    if (verifyState.recentHits.length < 3) return null
    const sum = verifyState.recentHits.reduce((acc, h) => acc + h.compMs, 0)
    return Math.round(sum / verifyState.recentHits.length)
  }, [verifyState.recentHits])

  const phase = calibProg?.phase ?? 'idle'
  const outlierSet = useMemo(
    () => new Set(calibProg?.result?.outlierBeatIndices ?? []),
    [calibProg?.result?.outlierBeatIndices],
  )
  const displayTotalBeats = calibProg ? calibProg.totalClicks : recordBeats
  const displayWarmupBeats = calibProg ? calibProg.totalWarmupClicks : warmupBeats

  const stabilityBadge = useMemo(() => {
    const res = calibProg?.result
    if (!res || res.validSamples < 2) return null
    if (res.spreadMs <= 15) return { label: '极稳', tone: 'good', desc: '拍点非常均匀，校准结果可信度极高' }
    if (res.spreadMs <= 30) return { label: '稳定', tone: 'accent', desc: '正常吹奏吐音波动范围' }
    return { label: '波动偏大', tone: 'warn', desc: '建议用干脆的“Tu”吐音起音再测一次' }
  }, [calibProg?.result])

  return (
    <div className="page fade-in" style={{ maxWidth: 1080 }}>
      <div className="page-head">
        <div>
          <div className="eyebrow">声卡缓冲 · 耳机传输 · 电吹管响应</div>
          <h1 className="page-title">音频延迟校准</h1>
          <div className="page-sub">
            带有充足就位时间与 1~2 小节预热节拍；测出「听到节拍 → 吹响电吹管 → 信号回到软件」的真实往返延迟，并支持开节拍器实时验证。
          </div>
        </div>

        <div className="cal-hero-stat card">
          <div className="faint" style={{ fontSize: 11.5 }}>当前生效延迟补偿</div>
          <div className="row" style={{ alignItems: 'baseline', gap: 4 }}>
            <span className="display num" style={{ fontSize: 34, lineHeight: 1, color: 'var(--accent)' }}>
              {s.latencyMs}
            </span>
            <span className="muted" style={{ fontSize: 13 }}>ms</span>
          </div>
          {audioHwInfo && (
            <div className="faint num" style={{ fontSize: 11 }}>
              声卡底层缓冲 ~{audioHwInfo.outMs}ms · {(audioHwInfo.sampleRate / 1000).toFixed(1)}kHz
            </div>
          )}
        </div>
      </div>

      {insecureBlocked && (
        <div className="lan-warn-banner" style={{ marginBottom: 16 }}>
          <TriangleAlert size={16} style={{ color: 'var(--warn)', flexShrink: 0, marginTop: 2 }} />
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>
              局域网 HTTP 环境下浏览器已禁用 Web MIDI，无法直接读取电吹管
            </div>
            <div className="faint" style={{ fontSize: 12, marginTop: 2 }}>
              你现在仍可用空格键校准耳机输出延迟；如需接入电吹管，请前往{' '}
              <Link to="/settings#lan-https" style={{ color: 'var(--accent)', textDecoration: 'underline' }}>
                设置 → 局域网 HTTPS 指引
              </Link>
              。
            </div>
          </div>
        </div>
      )}

      {/* 1. Pre-flight Input & Tempo Setup Bar */}
      <section className="card cal-setup-card">
        <div className="cal-setup-row">
          <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
            <span
              className="dot"
              style={{
                color: connected ? 'var(--good)' : insecureBlocked ? 'var(--warn)' : 'var(--text-3)',
                animation: connected ? 'pulse 2s infinite' : undefined,
              }}
            />
            <span style={{ fontWeight: 600, fontSize: 13 }}>
              {connected ? `电吹管 / MIDI 已连接：${devices.map((d) => d.name).join(', ')}` : '未连接 MIDI 设备（支持键盘空格键 / 屏幕拍击）'}
            </span>
            <button className="btn ghost sm" onClick={() => midiRef.current?.requestAccess()}>
              <RefreshCw size={12} />刷新
            </button>
          </div>

          <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
            <div className="row" style={{ gap: 7 }} title="吹气或按键测试响应">
              <Wind size={13} className="faint" />
              <div style={{ width: 88 }} className="breath">
                <div className="breath-bar" style={{ marginBottom: 0 }}>
                  <i style={{ width: `${Math.round(breathLevel * 100)}%` }} />
                </div>
              </div>
              <span className="num faint" style={{ fontSize: 11.5, minWidth: 32 }}>{Math.round(breathLevel * 100)}%</span>
            </div>

            {lastNoteName && (
              <span className="tag accent num">最近收到音符：{lastNoteName}</span>
            )}

            <div className="row" style={{ gap: 6 }}>
              <span className="faint" style={{ fontSize: 12 }}>内置监听发声</span>
              <button
                className={`switch ${s.monitorSynth ? 'on' : ''}`}
                onClick={() => set({ monitorSynth: !s.monitorSynth })}
                title="电吹管自身无喇叭（如 EWI USB）时开启；若用自带音源耳机直连可关闭"
              >
                <i />
              </button>
              {s.monitorSynth && (
                <select
                  className="select"
                  style={{ minWidth: 148, height: 28, fontSize: 12 }}
                  value={s.monitorPatch}
                  onChange={(e) => set({ monitorPatch: e.target.value })}
                >
                  {PATCHES.map((p) => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
              )}
            </div>
          </div>
        </div>

        <div className="cal-params-bar">
          <div className="cal-param-item">
            <span className="faint">预热拍（先听找拍感）</span>
            <div className="seg">
              {([
                [4, '4 拍（1 小节）'],
                [8, '8 拍（2 小节）'],
              ] as const).map(([n, label]) => (
                <button
                  key={n}
                  disabled={Boolean(calibProg?.running)}
                  className={warmupBeats === n ? 'on' : ''}
                  onClick={() => setWarmupBeats(n)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="cal-param-item">
            <span className="faint">正式采样拍数</span>
            <div className="seg">
              {([
                [8, '8 拍'],
                [12, '12 拍'],
              ] as const).map(([n, label]) => (
                <button
                  key={n}
                  disabled={Boolean(calibProg?.running)}
                  className={recordBeats === n ? 'on' : ''}
                  onClick={() => setRecordBeats(n)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="cal-param-item">
            <span className="faint">节拍速度</span>
            <div className="seg">
              {([
                [84, '84 BPM 慢'],
                [96, '96 BPM 适中'],
                [110, '110 BPM 快'],
              ] as const).map(([v, label]) => (
                <button
                  key={v}
                  disabled={Boolean(calibProg?.running)}
                  className={bpm === v ? 'on' : ''}
                  onClick={() => setBpm(v)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* 2. Main Guided Calibration Stage */}
      <section className="card cal-stage-card">
        <div className="cal-stage-head">
          <div>
            <div className="row" style={{ gap: 8 }}>
              <span className="set-icon"><Gauge size={16} /></span>
              <h2 className="section-title" style={{ fontSize: 20, margin: 0 }}>第一步 · 跟随预热节拍吹奏校准</h2>
            </div>
            <p className="faint" style={{ margin: '6px 0 0', fontSize: 12.5 }}>
              点击开始后先给你 <b>1.2 秒时间拿稳电吹管</b>，随后响起柔和的 <b>{warmupBeats} 拍预热木鱼声</b>（可只听或提前跟吹热身），紧接着进入清脆的 <b>{recordBeats} 拍正式采样</b>，每拍用干脆的「Tu」吐音吹任意一个音（或按键盘空格键）。
            </p>
          </div>

          <div className="row" style={{ gap: 10 }}>
            {calibProg?.running && (
              <button
                type="button"
                className="btn"
                onMouseDown={(e) => {
                  e.preventDefault()
                  handleScreenTap(e.currentTarget)
                }}
              >
                拍击此处 / 按空格键
              </button>
            )}
            <button
              type="button"
              className={`btn ${calibProg?.running ? '' : 'primary'}`}
              style={{ height: 38, padding: '0 18px', fontSize: 13.5 }}
              onClick={(e) => handleStartOrStopCalib(e.currentTarget)}
            >
              {calibProg?.running ? (
                <>
                  <Square size={13} fill="currentColor" />
                  停止校准
                </>
              ) : (
                <>
                  <Play size={14} fill="currentColor" />
                  {phase === 'done' ? '重新校准' : `开始校准（${warmupBeats} 拍预热 + ${recordBeats} 拍采样）`}
                </>
              )}
            </button>
          </div>
        </div>

        {/* Live Phase Banner */}
        <div className={`cal-phase-banner phase-${phase}`}>
          {phase === 'idle' && (
            <div className="row" style={{ justifyContent: 'space-between', width: '100%', flexWrap: 'wrap', gap: 8 }}>
              <span>准备就绪：点击右上角「开始校准」，无需慌张抢第一拍，会有整整 {warmupBeats} 拍预热给你找节奏。</span>
              <span className="faint num">当前速度 {bpm} BPM（每拍 {Math.round(60000 / bpm)} ms）</span>
            </div>
          )}

          {phase === 'ready' && (
            <div className="row" style={{ justifyContent: 'space-between', width: '100%' }}>
              <span style={{ fontWeight: 600, color: 'var(--accent)' }}>
                请双手拿好电吹管、含稳吹嘴就位… 即将响起预热拍！
              </span>
              <span className="tag accent">就位准备中</span>
            </div>
          )}

          {phase === 'warmup' && (
            <div className="row" style={{ justifyContent: 'space-between', width: '100%', flexWrap: 'wrap', gap: 8 }}>
              <span style={{ fontWeight: 600, color: 'var(--warn)' }}>
                预热拍 {calibProg?.warmupClick} / {displayWarmupBeats} — 感受当前速度，第 {displayWarmupBeats} 拍后紧接正式采样第 1 拍！
              </span>
              {calibProg?.warmupTapped ? (
                <span className="tag" style={{ color: 'var(--good)', background: 'var(--good-soft)' }}>
                  ✓ 已收到你的热身吹奏，保持这个节奏！
                </span>
              ) : (
                <span className="faint" style={{ fontSize: 12 }}>预热阶段不计入采样，可放心跟吹找感觉</span>
              )}
            </div>
          )}

          {phase === 'recording' && (
            <div className="row" style={{ justifyContent: 'space-between', width: '100%', flexWrap: 'wrap', gap: 8 }}>
              <span style={{ fontWeight: 600, color: 'var(--good)' }}>
                正式采样中：第 {calibProg?.currentClick} / {displayTotalBeats} 拍 — 请卡准节拍干脆吐音！
              </span>
              <span className="num" style={{ fontSize: 12.5 }}>
                已捕捉 <b>{calibProg?.capturedTaps ?? 0}</b> / {displayTotalBeats} 拍
                {calibProg?.lastTapDeltaMs != null && (
                  <span className="muted"> · 上一拍 {calibProg.lastTapDeltaMs >= 0 ? '+' : ''}{calibProg.lastTapDeltaMs} ms</span>
                )}
              </span>
            </div>
          )}

          {phase === 'done' && calibProg?.result && (
            <div className="row" style={{ justifyContent: 'space-between', width: '100%', flexWrap: 'wrap', gap: 10 }}>
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                {calibProg.error ? (
                  <>
                    <TriangleAlert size={15} style={{ color: 'var(--warn)' }} />
                    <span style={{ color: 'var(--warn)', fontWeight: 500 }}>{calibProg.error}</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 size={16} style={{ color: 'var(--good)' }} />
                    <span style={{ fontWeight: 600 }}>
                      校准完成：中位延迟 <b className="num" style={{ color: 'var(--accent)' }}>{calibProg.result.medianMs} ms</b>
                    </span>
                    <span className="muted num" style={{ fontSize: 12.5 }}>
                      （有效 {calibProg.result.validSamples}/{displayTotalBeats} 拍 · 离散 ±{calibProg.result.spreadMs} ms
                      {calibProg.result.discardedOutliers > 0 ? ` · 已自动剔除 ${calibProg.result.discardedOutliers} 个离群拍` : ''}）
                    </span>
                  </>
                )}
                {stabilityBadge && (
                  <span
                    className={`tag ${stabilityBadge.tone === 'good' ? '' : stabilityBadge.tone === 'accent' ? 'accent' : ''}`}
                    style={
                      stabilityBadge.tone === 'good'
                        ? { color: 'var(--good)', background: 'var(--good-soft)' }
                        : stabilityBadge.tone === 'warn'
                          ? { color: 'var(--warn)', background: 'color-mix(in srgb, var(--warn) 15%, transparent)' }
                          : undefined
                    }
                    title={stabilityBadge.desc}
                  >
                    稳定性：{stabilityBadge.label}
                  </span>
                )}
              </div>

              <div className="row" style={{ gap: 8 }}>
                {calibProg.result.validSamples > 0 && calibProg.result.validSamples < 3 && (
                  <button
                    className="btn sm primary"
                    onClick={() => {
                      setPrevLatencyMs(s.latencyMs)
                      set({ latencyMs: calibProg.result!.medianMs })
                      setAppliedBanner(`已手动应用延迟补偿：${calibProg.result!.medianMs} ms`)
                    }}
                  >
                    应用 {calibProg.result.medianMs} ms
                  </button>
                )}
                {appliedBanner && <span className="faint" style={{ fontSize: 12 }}>{appliedBanner}</span>}
                {prevLatencyMs !== null && prevLatencyMs !== s.latencyMs && (
                  <button
                    className="btn ghost sm"
                    onClick={() => {
                      set({ latencyMs: prevLatencyMs })
                      setAppliedBanner(`已恢复上次延迟值：${prevLatencyMs} ms`)
                      setPrevLatencyMs(null)
                    }}
                  >
                    <RotateCcw size={12} />撤回 ({prevLatencyMs} ms)
                  </button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Warm-up Beat Row */}
        <div className="cal-warmup-strip">
          <span className="cal-strip-label">
            预热节拍
            <span className="faint num">1..{displayWarmupBeats}</span>
          </span>
          <div className="cal-warmup-dots">
            {Array.from({ length: displayWarmupBeats }, (_, i) => {
              const beatNum = i + 1
              const isNow = phase === 'warmup' && calibProg?.warmupClick === beatNum
              const isPassed =
                (phase === 'warmup' && (calibProg?.warmupClick ?? 0) > beatNum) ||
                phase === 'recording' ||
                phase === 'done'
              return (
                <div
                  key={i}
                  className={`cal-warm-pill ${isNow ? 'now' : ''} ${isPassed ? 'passed' : ''}`}
                >
                  <span className="num">预热 {beatNum}</span>
                  {beatNum === displayWarmupBeats && <span className="cal-go-hint">准备起吹 →</span>}
                </div>
              )
            })}
          </div>
        </div>

        {/* Recorded Beat Cards (4-column musical bar layout) */}
        <div className="cal-beats-wrap">
          <div className="cal-strip-label">
            正式采样
            <span className="faint num">1..{displayTotalBeats}</span>
          </div>
          <div className="cal-beat-grid">
            {Array.from({ length: displayTotalBeats }, (_, i) => {
              const beatNum = i + 1
              const val = calibProg?.beatSamples?.[i] ?? null
              const isCurrent = phase === 'recording' && calibProg?.currentClick === beatNum
              const isPast =
                (phase === 'recording' && (calibProg?.currentClick ?? 0) > beatNum) ||
                phase === 'done'
              const isOutlier = phase === 'done' && outlierSet.has(i)
              const isDownbeat = i % 4 === 0

              return (
                <div
                  key={i}
                  className={[
                    'cal-beat-card',
                    isDownbeat ? 'downbeat' : '',
                    isCurrent ? 'active' : '',
                    val !== null && !isOutlier ? 'captured' : '',
                    isOutlier ? 'outlier' : '',
                    isPast && val === null ? 'missed' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  <div className="row" style={{ justifyContent: 'space-between', width: '100%' }}>
                    <span className="cal-beat-idx num">
                      第 {beatNum} 拍 {isDownbeat ? '· 强拍' : ''}
                    </span>
                    {isOutlier && <span className="cal-outlier-tag">离群剔除</span>}
                  </div>
                  <div className="cal-beat-val num">
                    {val !== null ? (
                      <>
                        {val >= 0 ? '+' : ''}
                        {val}
                        <span className="unit">ms</span>
                      </>
                    ) : isCurrent ? (
                      <span style={{ color: 'var(--accent)', fontSize: 13 }}>吹！</span>
                    ) : isPast ? (
                      <span className="faint" style={{ fontSize: 12 }}>未捕捉</span>
                    ) : (
                      <span className="faint" style={{ fontSize: 13 }}>—</span>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      </section>

      {/* 3. Live Verification Metronome & Fine-Tune */}
      <div className="cal-bottom-grid">
        <section className="card cal-verify-card">
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
            <div>
              <div className="row" style={{ gap: 8 }}>
                <span className="set-icon"><Activity size={16} /></span>
                <h2 className="section-title" style={{ fontSize: 19, margin: 0 }}>第二步 · 开节拍器实测验证</h2>
              </div>
              <p className="faint" style={{ margin: '5px 0 0', fontSize: 12.5 }}>
                不确定刚才测出的 <b>{s.latencyMs} ms</b> 准不准？开启验证节拍器随意跟吹几拍，看看扣除补偿后的指针是否稳稳落在 <b>0 ms</b> 中心。
              </p>
            </div>

            <div className="row" style={{ gap: 8 }}>
              {verifyState.running && (
                <button
                  type="button"
                  className="btn sm"
                  onMouseDown={(e) => {
                    e.preventDefault()
                    handleScreenTap(e.currentTarget)
                  }}
                >
                  拍击 / Space
                </button>
              )}
              <button
                type="button"
                className={`btn sm ${verifyState.running ? '' : 'primary'}`}
                onClick={(e) => handleToggleVerify(e.currentTarget)}
              >
                {verifyState.running ? (
                  <>
                    <Square size={12} fill="currentColor" />停止验证
                  </>
                ) : (
                  <>
                    <Volume2 size={13} />开启验证节拍器
                  </>
                )}
              </button>
            </div>
          </div>

          {/* 4-beat live visual counter */}
          <div className="cal-verify-beats">
            {[1, 2, 3, 4].map((b) => (
              <div
                key={b}
                className={`cal-vbeat ${verifyState.running && verifyState.beatInBar === b ? 'on' : ''} ${b === 1 ? 'down' : ''}`}
              >
                <span className="num">{b}</span>
              </div>
            ))}
            <span className="faint num" style={{ fontSize: 12, marginLeft: 6 }}>
              {verifyState.running ? `${verifyState.bpm} BPM 连续播放中 · 请随时跟拍吹奏` : '点击右侧按钮开启连续节拍'}
            </span>
          </div>

          {/* Zero-centered timing gauge (-150ms .. 0ms .. +150ms) */}
          <div className="cal-meter-box">
            <div className="cal-meter-labels num">
              <span>偏早 −{strictnessWindow}ms</span>
              <span style={{ color: 'var(--good)', fontWeight: 600 }}>0 ms 完美卡点</span>
              <span>偏晚 +{strictnessWindow}ms</span>
            </div>
            <div className="cal-meter-track">
              {/* Green HIT zone */}
              <div
                className="cal-meter-hit-zone"
                style={{
                  left: `${50 - (strictnessHit / 160) * 50}%`,
                  width: `${(strictnessHit / 160) * 100}%`,
                }}
              />
              <div className="cal-meter-center" />
              {verifyState.lastCompMs !== null && (
                <div
                  className="cal-meter-needle"
                  style={{
                    left: `${clamp(50 + (verifyState.lastCompMs / 160) * 50, 3, 97)}%`,
                    background:
                      Math.abs(verifyState.lastCompMs) <= strictnessHit
                        ? 'var(--good)'
                        : Math.abs(verifyState.lastCompMs) <= strictnessWindow
                          ? 'var(--warn)'
                          : 'var(--bad)',
                  }}
                />
              )}
            </div>

            <div className="row" style={{ justifyContent: 'space-between', marginTop: 10, flexWrap: 'wrap', gap: 8 }}>
              {verifyState.lastCompMs !== null ? (
                <div className="row" style={{ gap: 8 }}>
                  <span style={{ fontSize: 13 }}>
                    补偿后判定偏差：
                    <b
                      className="num"
                      style={{
                        fontSize: 16,
                        color:
                          Math.abs(verifyState.lastCompMs) <= strictnessHit
                            ? 'var(--good)'
                            : Math.abs(verifyState.lastCompMs) <= strictnessWindow
                              ? 'var(--warn)'
                              : 'var(--bad)',
                      }}
                    >
                      {verifyState.lastCompMs >= 0 ? '+' : ''}
                      {verifyState.lastCompMs} ms
                    </b>
                  </span>
                  <span className="tag" style={{ fontSize: 11 }}>
                    {Math.abs(verifyState.lastCompMs) <= strictnessHit
                      ? '精准 HIT'
                      : verifyState.lastCompMs < 0
                        ? '略微偏早'
                        : '略微偏晚'}
                  </span>
                </div>
              ) : (
                <span className="faint" style={{ fontSize: 12.5 }}>等待吹奏或按空格键测试…</span>
              )}

              {verifyState.lastRawMs !== null && (
                <span className="faint num" style={{ fontSize: 12 }}>
                  原始延迟 {verifyState.lastRawMs >= 0 ? '+' : ''}{verifyState.lastRawMs} ms − 补偿 {s.latencyMs} ms
                </span>
              )}
            </div>

            {verifyState.recentHits.length > 0 && (
              <div className="row" style={{ justifyContent: 'space-between', marginTop: 10, flexWrap: 'wrap', gap: 8 }}>
                <div className="row" style={{ gap: 5, flexWrap: 'wrap' }}>
                  <span className="faint" style={{ fontSize: 11.5 }}>最近跟拍：</span>
                  {verifyState.recentHits.map((h) => (
                    <span
                      key={h.id}
                      className="tag num"
                      style={{
                        color: Math.abs(h.compMs) <= strictnessHit ? 'var(--good)' : 'var(--text-2)',
                        background: Math.abs(h.compMs) <= strictnessHit ? 'var(--good-soft)' : 'var(--surface-3)',
                      }}
                    >
                      {h.pitch !== null ? `${midiName(h.pitch)} ` : ''}
                      {h.compMs >= 0 ? '+' : ''}{h.compMs}ms
                    </span>
                  ))}
                </div>

                {verifyResidualAvg !== null && Math.abs(verifyResidualAvg) >= 6 && (
                  <button
                    className="btn sm"
                    onClick={() => set({ latencyMs: clamp(s.latencyMs + verifyResidualAvg, 0, 400) })}
                    title="将最近几拍的平均残余偏差直接吸收进延迟补偿"
                  >
                    一键消除残余偏差 ({verifyResidualAvg >= 0 ? '+' : ''}{verifyResidualAvg} ms)
                  </button>
                )}
              </div>
            )}
          </div>
        </section>

        {/* Manual Fine-Tuning & Strictness */}
        <section className="card cal-tune-card">
          <div className="row" style={{ gap: 8, marginBottom: 10 }}>
            <span className="set-icon"><Sliders size={16} /></span>
            <h2 className="section-title" style={{ fontSize: 19, margin: 0 }}>手动微调与判定容差</h2>
          </div>

          <div className="cal-tune-block">
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
              <span style={{ fontSize: 13, fontWeight: 500 }}>延迟补偿值</span>
              <span className="display num" style={{ fontSize: 22, color: 'var(--accent)' }}>{s.latencyMs} ms</span>
            </div>
            <input
              type="range"
              className="range"
              min={0}
              max={300}
              step={1}
              value={Math.min(300, s.latencyMs)}
              style={{ '--p': `${(Math.min(300, s.latencyMs) / 300) * 100}%` } as React.CSSProperties}
              onChange={(e) => set({ latencyMs: Number(e.target.value) })}
            />
            <div className="row" style={{ justifyContent: 'space-between', marginTop: 10, flexWrap: 'wrap', gap: 6 }}>
              <div className="row" style={{ gap: 5 }}>
                <button className="btn sm" onClick={() => set({ latencyMs: clamp(s.latencyMs - 10, 0, 400) })}>−10</button>
                <button className="btn sm" onClick={() => set({ latencyMs: clamp(s.latencyMs - 5, 0, 400) })}>−5</button>
                <button className="btn sm" onClick={() => set({ latencyMs: clamp(s.latencyMs - 1, 0, 400) })}>−1</button>
                <button className="btn sm" onClick={() => set({ latencyMs: clamp(s.latencyMs + 1, 0, 400) })}>+1</button>
                <button className="btn sm" onClick={() => set({ latencyMs: clamp(s.latencyMs + 5, 0, 400) })}>+5</button>
                <button className="btn sm" onClick={() => set({ latencyMs: clamp(s.latencyMs + 10, 0, 400) })}>+10</button>
              </div>
              <button className="btn ghost sm" onClick={() => set({ latencyMs: 38 })}>
                重置 38ms
              </button>
            </div>
            <p className="faint" style={{ fontSize: 11.5, margin: '8px 0 0', lineHeight: 1.5 }}>
              提示：有线耳机 + USB 电吹管常见范围在 <b>25 ~ 65 ms</b>；若使用蓝牙耳机或无线音频接收器，延迟通常在 <b>120 ~ 260 ms</b>（强烈建议吹管练习使用有线耳机）。
            </p>
          </div>

          <div className="divider" />

          <div className="cal-tune-block">
            <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 6 }}>节奏判定严格度</div>
            <div className="seg" style={{ width: '100%', justifyContent: 'space-between' }}>
              {([
                ['relaxed', '宽松 ±150ms'],
                ['standard', '标准 ±100ms'],
                ['strict', '严格 ±50ms'],
              ] as const).map(([k, l]) => (
                <button
                  key={k}
                  style={{ flex: 1, justifyContent: 'center' }}
                  className={s.strictness === k ? 'on' : ''}
                  onClick={() => set({ strictness: k })}
                >
                  {l}
                </button>
              ))}
            </div>
          </div>

          <div className="divider" />

          <div className="cal-explain">
            <div className="row" style={{ gap: 6, fontSize: 12.5, fontWeight: 600, color: 'var(--text-2)' }}>
              <HelpCircle size={13} />这个数值是怎么算出来的？
            </div>
            <p className="faint" style={{ fontSize: 11.5, margin: '5px 0 0', lineHeight: 1.55 }}>
              系统按高精度音频硬件时钟记录每一拍「音频渲染发声」与「收到你电吹管 MIDI 起音」的时间差，自动用中位数绝对偏差（MAD）剔除偶发手误的一两拍，取剩余拍的<b>中位数</b>。练习判分时会自动把你的起音时间戳往回平移该毫秒数，从而抵消声卡与耳机延迟。
            </p>
          </div>
        </section>
      </div>
    </div>
  )
}
