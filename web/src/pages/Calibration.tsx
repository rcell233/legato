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
import { presetById } from '../lib/instruments'
import { useSettings, type Settings } from '../state'
import { InputSwitch, MicPanel } from '../components/InputPanel'
import { useMicrophone } from '../input/useMicrophone'
import { micPerformanceTime } from '../input/clock'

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
  const { input } = useSettings()
  if (input.mode === 'listen') {
    return <div className="page fade-in" style={{ maxWidth: 1080 }}>
      <h1 className="page-title">音频延迟校准</h1>
      <p className="page-sub">仅听谱无需校准。选择 MIDI 或麦克风后，可以按拍测量并验证延迟。</p>
      <InputSwitch />
    </div>
  }
  return <CalibrationSession key={input.mode === 'mic' ? 'mic:' + input.deviceId : 'midi'} />
}

function CalibrationSession() {
  const { s: base, set: update, setMidiConnectedName, input, setInput } = useSettings()
  const usingMic = input.mode === 'mic'
  const writtenShift = usingMic ? presetById(base.instrumentPreset).writtenTranspose : 0
  const s = usingMic ? { ...base, latencyMs: input.micLatencyMs } : base
  const set = (p: Partial<Settings>) => {
    if (usingMic && p.latencyMs != null) setInput({ micLatencyMs: p.latencyMs, calibrated: true })
    else update(p)
  }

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

  const microphone = useMicrophone(ensureAudioCtx, (edge, ctx) => {
    if (edge.type !== 'noteon') return
    const time = micPerformanceTime(edge.time, ctx)
    if (calibRef.current?.getProgress().running) calibRef.current.recordTap(time)
    else if (verifierRef.current?.getState().running) verifierRef.current.recordAttack(time, edge.pitch)
  }, () => {
    calibRef.current?.stop()
    verifierRef.current?.stop()
  })

  useEffect(() => {
    const midi = usingMic ? null : new MidiInputManager(() => ensureAudioCtx())
    const synth = usingMic ? null : new MonitorSynth(() => ensureAudioCtx())
    const calib = new LatencyCalibrator(() => ensureAudioCtx())
    const verifier = new LatencyVerifier(() => ensureAudioCtx(), () => latencyMsRef.current)

    midiRef.current = midi
    synthRef.current = synth
    calibRef.current = calib
    verifierRef.current = verifier

    const unsubStatus = midi?.subscribeStatus((st) => {
      setMidiStatus(st)
      setMidiConnectedName(st.devices[0]?.name ?? null)
    })
    const unsubEv = midi?.onEvent((ev) => {
      if (ev.type === 'breath') {
        setBreathLevel(ev.value)
      } else if (ev.type === 'noteon') {
        setLastNoteName(midiName(ev.pitch))
      }
    })
    const unsubMon = midi && synth ? synth.connectMidiInput(midi) : null
    const unsubCalib = calib.subscribe((p) => setCalibProg(p))
    const unsubVerify = verifier.subscribe((vs) => setVerifyState(vs))

    void midi?.reconnect()

    return () => {
      unsubStatus?.()
      unsubEv?.()
      unsubMon?.()
      unsubCalib()
      unsubVerify()
      calib.dispose()
      verifier.dispose()
      synth?.dispose()
      midi?.dispose()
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

    if (usingMic && !microphone.live) return
    if (usingMic) microphone.mic.reset()
    const beforeMs = s.latencyMs
    setAppliedBanner(null)
    try {
      const res = await calib.start({
        prepDelaySec: 1.25,
        warmupClicks: warmupBeats,
        clicks: recordBeats,
        bpm,
        midi: midiRef.current ?? undefined,
        listenSpaceKey: !usingMic,
      })
      if (res.validSamples >= 3) {
        setPrevLatencyMs(beforeMs)
        set({ latencyMs: res.medianMs })
        setAppliedBanner(`已更新延迟补偿 · ${beforeMs} ms → ${res.medianMs} ms`)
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
      if (usingMic && !microphone.live) return
      await verifier.start({
        bpm,
        midi: midiRef.current ?? undefined,
        listenSpaceKey: !usingMic,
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
          <div className="eyebrow">{usingMic ? '耳机播放 · 麦克风拾音' : '耳机播放 · MIDI 输入'}</div>
          <h1 className="page-title">音频延迟校准</h1>
          <div className="page-sub">
            {usingMic ? '先戴好耳机并开启麦克风。按拍短吹一个音，测量从听见节拍到识别起音的整体偏差。' : '跟随节拍吹奏电吹管或按下琴键，测量设备的响应延迟，再用节拍器验证。'}
          </div>
        </div>

        <div className="cal-hero-stat card">
          <div className="faint" style={{ fontSize: 11.5 }}>{usingMic && !input.calibrated ? '麦克风初始补偿 · 待校准' : '当前生效延迟补偿'}</div>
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

      <section className="card cal-setup-card">
        <div className="input-head">
          <h2 className="section-title" style={{ fontSize: 18 }}>演奏输入</h2>
          <InputSwitch disabled={calibProg?.running || verifyState.running} />
        </div>
        {usingMic && <MicPanel control={microphone} locked={calibProg?.running || verifyState.running} />}
      </section>
      {!usingMic && insecureBlocked && (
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
        {!usingMic && <div className="cal-setup-row">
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
              <RefreshCw size={12} />{connected ? '刷新' : '连接 MIDI'}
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
        </div>}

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
              开始后有 <b>1.2 秒</b>准备时间和 <b>{warmupBeats} 拍</b>预热。正式采样 <b>{recordBeats} 拍</b>，每拍短吹一次，音与音之间留出停顿。{usingMic ? '只检测麦克风起音，至少 3 个有效拍才会应用补偿。' : '也可按空格键或拍击按钮。'}
            </p>
          </div>

          <div className="row" style={{ gap: 10 }}>
            {!usingMic && calibProg?.running && (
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
              disabled={usingMic && !microphone.live}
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
              <span>{usingMic && !microphone.live ? '请先开启麦克风，确认能识别到单音后再开始校准。' : `点击「开始校准」，听完 ${warmupBeats} 拍预热后再跟吹。`}</span>
              <span className="faint num">当前速度 {bpm} BPM（每拍 {Math.round(60000 / bpm)} ms）</span>
            </div>
          )}

          {phase === 'ready' && (
            <div className="row" style={{ justifyContent: 'space-between', width: '100%' }}>
              <span style={{ fontWeight: 600, color: 'var(--accent)' }}>
                请拿好乐器，准备听预热拍。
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
                    <span style={{ color: 'var(--warn)', fontWeight: 500 }}>{usingMic ? '未检测到有效起音，请检查试音电平并按拍短吹。' : calibProg.error}</span>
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
                {usingMic && calibProg.result.validSamples > 0 && calibProg.result.validSamples < 3 &&
                  <span className="muted">有效拍不足 3 个，已保留原补偿，请重新校准。</span>}
                {!usingMic && calibProg.result.validSamples > 0 && calibProg.result.validSamples < 3 && (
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
              {!usingMic && verifyState.running && (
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
                disabled={usingMic && !microphone.live}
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
                <span className="faint" style={{ fontSize: 12.5 }}>{usingMic ? '等待麦克风起音…' : '等待吹奏或按空格键测试…'}</span>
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
                  <span className="faint" style={{ fontSize: 11.5 }}>最近跟拍{writtenShift ? '（记谱音）' : ''}</span>
                  {verifyState.recentHits.map((h) => (
                    <span
                      key={h.id}
                      className="tag num"
                      style={{
                        color: Math.abs(h.compMs) <= strictnessHit ? 'var(--good)' : 'var(--text-2)',
                        background: Math.abs(h.compMs) <= strictnessHit ? 'var(--good-soft)' : 'var(--surface-3)',
                      }}
                    >
                      {h.pitch !== null ? `${midiName(h.pitch + writtenShift)} ` : ''}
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
              max={400}
              step={1}
              value={Math.min(400, s.latencyMs)}
              style={{ '--p': `${(Math.min(400, s.latencyMs) / 400) * 100}%` } as React.CSSProperties}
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
              <button className="btn ghost sm" onClick={() => usingMic ? setInput({ micLatencyMs: 50, calibrated: false }) : set({ latencyMs: 38 })}>
                重置为 {usingMic ? 50 : 38} ms
              </button>
            </div>
            <p className="faint" style={{ fontSize: 11.5, margin: '8px 0 0', lineHeight: 1.5 }}>
              建议使用有线耳机。更换耳机、声卡或输入设备后，请重新校准。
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
              系统根据音频时钟测量节拍与{usingMic ? '麦克风识别的起音' : 'MIDI 起音或拍击'}的间隔，剔除离群采样后取中位数。测量包含个人跟拍习惯，可用验证节拍器复核。
            </p>
          </div>
        </section>
      </div>
    </div>
  )
}
