import { useEffect, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import {
  ArrowRight,
  FolderOpen,
  Gauge,
  HardDrive,
  Keyboard,
  Palette,
  RefreshCw,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
  TriangleAlert,
  Volume2,
  Wind,
} from 'lucide-react'
import { api } from '../api/client'
import type { DeviceProfileDTO } from '../api/types'
import {
  MidiInputManager,
  MonitorSynth,
  type BreathCCMode,
  type MidiAccessStatus,
} from '../midi'
import { useSettings } from '../state'
import { InputSwitch, MicPanel, MonitorPatchSelect } from '../components/InputPanel'
import { Select } from '../components/Select'
import { useMicrophone } from '../input/useMicrophone'
import {
  INSTRUMENT_PRESETS,
  presetById,
} from '../lib/instruments'

const DEVICE_PRESETS: { name: string; breathCC: BreathCCMode; monitorSynth: boolean }[] = [
  { name: 'EWI USB', breathCC: 'CC2', monitorSynth: true },
  { name: 'EWI 5000', breathCC: 'CC2', monitorSynth: false },
  { name: 'EWI Solo', breathCC: 'CC2', monitorSynth: false },
  { name: 'Roland Aerophone AE-20', breathCC: 'CC2', monitorSynth: false },
  { name: 'Roland Aerophone AE-30', breathCC: 'CC2', monitorSynth: false },
  { name: 'MIDI 键盘 (通用)', breathCC: 'Velocity', monitorSynth: true },
]

export default function Settings() {
  const { s, set, setMidiConnectedName, summary, input, setInput } = useSettings()
  const usingMic = input.mode === 'mic'
  const usingMidi = input.mode === 'midi'
  const allowOctaveError = usingMic ? input.allowOctaveError : s.allowOctaveError
  const latency = usingMic ? input.micLatencyMs : s.latencyMs
  const adjustLatency = (ms: number) => usingMic ? setInput({ micLatencyMs: ms, calibrated: true }) : set({ latencyMs: ms })
  const loc = useLocation()
  const [midiStatus, setMidiStatus] = useState<MidiAccessStatus | null>(null)
  const [breathLevel, setBreathLevel] = useState(0)
  const [profiles, setProfiles] = useState<DeviceProfileDTO[]>([])
  const [profileName, setProfileName] = useState('')
  const [savingProfile, setSavingProfile] = useState(false)

  const ctxRef = useRef<AudioContext | null>(null)
  const midiRef = useRef<MidiInputManager | null>(null)
  const synthRef = useRef<MonitorSynth | null>(null)

  const activePreset = presetById(s.instrumentPreset)

  useEffect(() => {
    if (loc.hash === '#lan-https') {
      document.getElementById('lan-https')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [loc.hash])

  const ensureAudioCtx = () => {
    if (!ctxRef.current) ctxRef.current = new AudioContext()
    if (ctxRef.current.state === 'suspended') ctxRef.current.resume().catch(() => {})
    return ctxRef.current
  }

  const microphone = useMicrophone(ensureAudioCtx)
  useEffect(() => () => { ctxRef.current?.close().catch(() => {}) }, [])

  useEffect(() => {
    if (!usingMidi) return
    const midi = new MidiInputManager(() => ensureAudioCtx())
    const synth = new MonitorSynth(() => ensureAudioCtx())
    midiRef.current = midi
    synthRef.current = synth

    const unsubStatus = midi.subscribeStatus((st) => {
      setMidiStatus(st)
      setMidiConnectedName(st.devices[0]?.name ?? null)
    })
    const unsubEv = midi.onEvent((ev) => {
      if (ev.type === 'breath') setBreathLevel(ev.value)
    })
    const unsubMon = synth.connectMidiInput(midi)

    void midi.reconnect()

    return () => {
      unsubStatus()
      unsubEv()
      unsubMon()
      synth.dispose()
      midi.dispose()
      synthRef.current = null
      midiRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [usingMidi])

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
  }, [usingMidi, s.device, s.breathCC, s.latencyMs])

  useEffect(() => {
    synthRef.current?.setEnabled(s.monitorSynth)
    synthRef.current?.setPatch(s.monitorPatch)
    synthRef.current?.setVolume(0.7)
  }, [usingMidi, s.monitorSynth, s.monitorPatch])

  useEffect(() => {
    if (!usingMidi) return
    api
      .listDevices()
      .then((res) => {
        const list = Array.isArray(res) ? res : res.devices ?? []
        setProfiles(list)
      })
      .catch(() => {})
  }, [usingMidi])

  const applyDevicePreset = (name: string) => {
    const p = DEVICE_PRESETS.find((x) => x.name === name)
    if (!p) return
    set({
      breathCC: p.breathCC,
      monitorSynth: p.monitorSynth,
    })
  }

  const testMonitor = () => {
    ensureAudioCtx()
    synthRef.current?.setEnabled(true)
    synthRef.current?.setPatch(s.monitorPatch)
    synthRef.current?.testNote(69, 450)
  }

  const saveDeviceProfile = async () => {
    const name = profileName.trim() || s.device || '自定义电吹管'
    setSavingProfile(true)
    try {
      const created = await api.createDevice({
        name,
        midiDeviceName: s.device || '',
        breathCC: s.breathCC,
        inputTranspose: 0,
        latencyMs: s.latencyMs,
        monitorSynth: s.monitorSynth,
        monitorPatch: s.monitorPatch,
      })
      setProfiles((prev) => [...prev, created])
      setProfileName('')
    } catch {
      // ignore
    } finally {
      setSavingProfile(false)
    }
  }

  const deleteDeviceProfile = async (id: string | number) => {
    try {
      await api.deleteDevice(id)
      setProfiles((prev) => prev.filter((p) => p.id !== id))
    } catch {
      // ignore
    }
  }

  const devices = midiStatus?.devices ?? []
  const selectedDevice = devices.find(d => d.id === s.device || d.name === s.device)
  const connected = devices.length > 0
  const isSecure = midiStatus?.isSecureContext ?? (typeof window !== 'undefined' ? window.isSecureContext : true)
  const insecureBlocked = Boolean(midiStatus?.insecureContextBlocked || !isSecure)

  return (
    <div className="page fade-in" style={{ maxWidth: 1060 }}>
      <div className="page-head">
        <div>
          <div className="eyebrow">记谱、硬件与偏好</div>
          <h1 className="page-title">设置</h1>
          <div className="page-sub">选择演奏输入和记谱方式。原曲、伴奏和 MIDI 播放可在练习页单独切换。</div>
        </div>
        {summary.authEnabled && (
          <form method="post" action="/api/auth/logout">
            <button className="btn" type="submit"><ShieldCheck size={16} />退出登录</button>
          </form>
        )}
      </div>

      <section className="set-sec card">
        <div className="input-head">
          <h2 className="section-title" style={{ fontSize: 20 }}>演奏输入</h2>
          <InputSwitch />
        </div>
        <p className="muted" style={{ margin: '9px 0 0', fontSize: 13 }}>
          {usingMic ? '原声乐器请戴耳机练单音。设备和校准只保存在本浏览器，进入练习页后需重新开启拾音。'
            : usingMidi ? '电吹管和 MIDI 键盘可直接接入。使用萨克斯、口琴或长笛等原声乐器时请选择麦克风。'
              : '不接收演奏信号，照常听谱、循环和变速。可在练习页手动打卡，只记时长。'}
        </p>
        {usingMic && <MicPanel control={microphone} />}
      </section>
      <Section
        icon={Wind}
        title={usingMic ? '乐谱显示' : '记谱调性'}
        desc={usingMic ? '记谱随所选乐器切换。曲库和谱面使用同一调号，麦克风按实际发声识别。'
          : usingMidi ? '全库使用同一记谱调。请在乐器上设置移调，让设备发送实音。' : '全库使用同一记谱调，可在曲谱中单独调整读谱八度。'}
      >
        {!usingMic && <div className="inst-preset-grid">
          {INSTRUMENT_PRESETS.map((p) => {
            const active = activePreset.id === p.id
            return (
              <button
                key={p.id}
                className={`inst-preset-card ${active ? 'on' : ''}`}
                onClick={() =>
                  set({
                    instrumentPreset: p.id,
                    instrument: p.id,
                    instrumentMode: 'manual',
                  })
                }
              >
                <div className="row" style={{ justifyContent: 'space-between', width: '100%' }}>
                  <span className="display" style={{ fontSize: 19 }}>{p.badge}</span>
                  {p.id === 'concert' && <span className="tag accent" style={{ fontSize: 10 }}>推荐</span>}
                </div>
                <div style={{ fontWeight: 600, fontSize: 13 }}>{p.name}</div>
                <div className="faint" style={{ fontSize: 11.5, lineHeight: 1.45 }}>{p.description}</div>
              </button>
            )
          })}
        </div>}

        {input.mode !== 'listen' && <Row
          label="八度宽容判分"
          hint="允许相差八度的同名音，减轻转谱中八度偏差对判分的影响"
        >
          <Switch on={allowOctaveError} onChange={(v) => (usingMic ? setInput : set)({ allowOctaveError: v })} />
          <span className="faint" style={{ fontSize: 12 }}>{allowOctaveError ? '已开启' : '按目标八度练习'}</span>
        </Row>}

        <Row label="默认乐谱视图" hint="多行谱架适合完整看谱与自然翻页；单行带适合卡点跟奏">
          <div className="seg">
            <button
              className={s.defaultScoreView === 'page' ? 'on' : ''}
              onClick={() => {
                set({ defaultScoreView: 'page' })
                localStorage.setItem('legato.scoreView', 'page')
              }}
            >
              多行谱架（默认）
            </button>
            <button
              className={s.defaultScoreView === 'line' ? 'on' : ''}
              onClick={() => {
                set({ defaultScoreView: 'line' })
                localStorage.setItem('legato.scoreView', 'line')
              }}
            >
              单行横向带
            </button>
          </div>
        </Row>
      </Section>

      {usingMidi && <Section
        icon={Keyboard}
        title="MIDI 输入与监听"
        desc="支持 USB 或蓝牙 MIDI 输入。设备没有自带音源时可开启合成器监听。"
      >
        {insecureBlocked && (
          <div className="lan-warn-banner">
            <TriangleAlert size={16} style={{ color: 'var(--warn)', flexShrink: 0 }} />
            <div style={{ flex: 1 }}>
              <div style={{ fontWeight: 600, fontSize: 13 }}>
                {midiStatus?.error || '局域网 HTTP 受限：浏览器仅在 localhost 或 HTTPS 下开放 Web MIDI'}
              </div>
              <div className="faint" style={{ fontSize: 12, marginTop: 2 }}>
                你仍可正常听谱与使用键盘测试输入；若需连接电吹管或对原曲实时变调，请查看下方「局域网 HTTPS 启用指引」。
              </div>
            </div>
          </div>
        )}

        <Row label="已连接 MIDI 输入">
          <Select
            variant="field"
            ariaLabel="已连接 MIDI 输入"
            value={selectedDevice?.id ?? ''}
            options={[
              { value: '', label: `全部 MIDI 设备 (${devices.length})` },
              ...devices.map(d => ({ value: d.id, label: d.name })),
            ]}
            onChange={id => {
              const selected = devices.find(d => d.id === id)
              // Preserve name-based profiles, disambiguating identical device names by ID.
              const duplicate = selected && devices.some(d => d.id !== id && d.name === selected.name)
              set({ device: duplicate ? id : selected?.name ?? '' })
            }}
          />
          <button className="btn sm ghost" onClick={() => midiRef.current?.requestAccess()}>
            <RefreshCw size={13} />{midiStatus?.state === 'granted' ? '刷新设备' : '连接 MIDI'}
          </button>
          <span className="row" style={{ gap: 6, fontSize: 12, color: connected ? 'var(--good)' : insecureBlocked ? 'var(--warn)' : 'var(--text-3)' }}>
            <span className="dot" />
            {insecureBlocked
              ? '局域网 HTTP 受限（需 HTTPS / localhost）'
              : midiStatus?.state === 'unsupported'
                ? '当前浏览器不支持 Web MIDI（请使用 Chrome / Edge）'
                : midiStatus?.state === 'denied'
                  ? 'MIDI 权限被拒绝'
                  : connected
                    ? `已连接 ${devices.length} 台设备`
                    : '未连接 MIDI 设备，可在练习页使用键盘测试'}
          </span>
        </Row>

        <Row label="设备型号快填">
          <div className="chips-wrap">
            {DEVICE_PRESETS.map((p) => (
              <button key={p.name} className="chip" onClick={() => applyDevicePreset(p.name)}>{p.name}</button>
            ))}
          </div>
        </Row>

        <Row label="呼吸 / 力度通道" hint="吹一口气确认右侧呼吸条是否实时响应">
          <div className="seg">
            {['CC2', 'CC7', 'CC11', 'Aftertouch', 'Velocity'].map((c) => (
              <button key={c} className={s.breathCC === c ? 'on' : ''} onClick={() => set({ breathCC: c })}>{c}</button>
            ))}
          </div>
          <div style={{ width: 120 }} className="breath" title={`当前呼吸值 ${Math.round(breathLevel * 100)}%`}>
            <div className="breath-bar" style={{ marginBottom: 0 }}>
              <i style={{ width: `${Math.round(breathLevel * 100)}%` }} />
            </div>
          </div>
          <span className="num faint" style={{ fontSize: 11.5 }}>{Math.round(breathLevel * 100)}%</span>
        </Row>

        <Row label="内置监听音色" hint="纯控制器（如 EWI USB）自身不发声时开启">
          <Switch on={s.monitorSynth} onChange={(v) => set({ monitorSynth: v })} />
          {s.monitorSynth && (
            <>
              <MonitorPatchSelect />
              <button className="btn sm" onClick={testMonitor}>
                <Volume2 size={13} />试听
              </button>
            </>
          )}
        </Row>

        <Row label="保存设备配置" hint="保存常用电吹管/键盘参数随时一键切换">
          <input
            className="select"
            style={{ minWidth: 170 }}
            placeholder="配置名称，如 EWI USB"
            value={profileName}
            onChange={(e) => setProfileName(e.target.value)}
          />
          <button className="btn sm" onClick={saveDeviceProfile} disabled={savingProfile}>
            <Save size={13} />保存
          </button>
        </Row>

        {profiles.length > 0 && (
          <Row label="已保存的配置">
            <div className="chips-wrap">
              {profiles.map((p) => (
                <span key={p.id} className="chip" style={{ gap: 8 }}>
                  <span
                    onClick={() =>
                      set({
                        device: p.midiDeviceName || '',
                        breathCC: p.breathCC,
                        latencyMs: p.latencyMs,
                        monitorSynth: p.monitorSynth,
                        monitorPatch: p.monitorPatch,
                      })
                    }
                  >
                    {p.name} ({p.breathCC} · {p.latencyMs}ms)
                  </span>
                  <Trash2
                    size={12}
                    style={{ opacity: 0.65 }}
                    onClick={(e) => {
                      e.stopPropagation()
                      deleteDeviceProfile(p.id)
                    }}
                  />
                </span>
              ))}
            </div>
          </Row>
        )}
      </Section>}

      {input.mode !== 'listen' && <Section
        icon={Gauge}
        title="延迟校准与判定"
        desc={usingMic ? '戴耳机按拍短吹，再用节拍器验证。更换麦克风或耳机后建议重新校准。' : '跟随预热节拍吹奏，再用节拍器验证 MIDI 输入与耳机的延迟。'}
      >
        <Row label={usingMic ? '麦克风延迟补偿' : 'MIDI 延迟补偿'} hint={usingMic && !input.calibrated ? '当前为初始值，建议先校准' : '可按拍校准或手动微调'}>
          <span className="display num" style={{ fontSize: 24 }}>
            {latency}<span className="faint" style={{ fontSize: 12.5, marginLeft: 4 }}>ms</span>
          </span>
          <Link to="/calibration" className="btn sm primary">
            <Gauge size={13} />前往音频延迟校准页<ArrowRight size={13} />
          </Link>
        </Row>
        <Row label="手动快速微调">
          <div className="stepper">
            <button onClick={() => adjustLatency(Math.max(0, latency - 5))}>−</button>
            <span className="num">{latency}</span>
            <button onClick={() => adjustLatency(Math.min(400, latency + 5))}>+</button>
          </div>
        </Row>
        <Row label="节奏判定严格度">
          <div className="seg">
            {([['relaxed', '宽松 ±150ms'], ['standard', '标准 ±100ms'], ['strict', '严格 ±50ms']] as const).map(([k, l]) => (
              <button key={k} className={s.strictness === k ? 'on' : ''} onClick={() => set({ strictness: k })}>{l}</button>
            ))}
          </div>
        </Row>
      </Section>}
      <section id="lan-https" className="set-sec card">
        <div className="set-head">
          <span className="set-icon"><ShieldCheck size={16} /></span>
          <div>
            <h2 className="section-title" style={{ fontSize: 20 }}>局域网 HTTPS 安全上下文指引</h2>
            <p className="faint" style={{ margin: '4px 0 0', fontSize: 12.5, maxWidth: 680 }}>
              请使用 <b>HTTPS</b> 或本机 <code>localhost</code>。麦克风、Web MIDI 和原曲变调需要相应的浏览器支持。
            </p>
          </div>
        </div>
        <div className="lan-https-grid">
          <div className="lan-card">
            <div className="row" style={{ gap: 6, fontWeight: 600, fontSize: 13 }}>
              <Sparkles size={13} style={{ color: 'var(--accent)' }} />公网访问或本机使用
            </div>
            <p className="faint" style={{ fontSize: 12, margin: '6px 0 0', lineHeight: 1.6 }}>
              在手机、平板或另一台电脑上请打开已配置的 HTTPS 入口。服务所在电脑可用 localhost 访问。
            </p>
          </div>
          <div className="lan-card">
            <div className="row" style={{ gap: 6, fontWeight: 600, fontSize: 13 }}>
              <ShieldCheck size={13} style={{ color: 'var(--good)' }} />局域网 HTTPS
            </div>
            <p className="faint" style={{ fontSize: 12, margin: '6px 0 0', lineHeight: 1.6 }}>
              配置受信任的 HTTPS 站点，并在访问设备上确认浏览器没有证书警告。开启拾音时只向信任的站点授予权限。
            </p>
          </div>
        </div>
      </section>

      {/* 5. Library Paths & Appearance */}
      <Section icon={HardDrive} title="曲库路径与转谱" desc="原音频文件只读引用，不复制；转谱与分轨产物保存在本地数据目录。">
        <Row label="服务端音乐目录">
          <code className="path">{s.wslPath || './music'}</code>
          <span className="faint row" style={{ gap: 4, fontSize: 12 }}><FolderOpen size={13} />只读引用</span>
        </Row>
        {s.libraryPath && (
          <Row label="客户端路径映射"><code className="path">{s.libraryPath}</code></Row>
        )}
        <Row label="产物数据目录"><code className="path">{s.dataDir || './data'}</code></Row>
        <Row label="新歌自动转谱">
          <Switch on={s.autoTranscribe ?? true} onChange={(v) => set({ autoTranscribe: v })} />
          <span className="faint" style={{ fontSize: 12 }}>扫描新歌后空闲排队</span>
        </Row>
        <Row label="分轨存储格式">
          <div className="seg">
            <button className={(s.stemFormat ?? 'flac') === 'flac' ? 'on' : ''} onClick={() => set({ stemFormat: 'flac' })}>FLAC</button>
            <button className={s.stemFormat === 'opus' ? 'on' : ''} onClick={() => set({ stemFormat: 'opus' })}>Opus 192k</button>
          </div>
        </Row>
      </Section>

      <Section icon={Palette} title="外观主题">
        <Row label="界面配色" hint="深色护眼墨韵 / 浅色暖纸印刷质感">
          <div className="seg">
            <button className={s.theme === 'dark' ? 'on' : ''} onClick={() => set({ theme: 'dark' })}>深夜墨色</button>
            <button className={s.theme === 'light' ? 'on' : ''} onClick={() => set({ theme: 'light' })}>暖纸浅色</button>
          </div>
        </Row>
      </Section>
    </div>
  )
}

function Section({
  icon: Icon,
  title,
  desc,
  children,
}: {
  icon: React.ComponentType<{ size?: number }>
  title: string
  desc?: string
  children: React.ReactNode
}) {
  return (
    <section className="set-sec card">
      <div className="set-head">
        <span className="set-icon"><Icon size={16} /></span>
        <div>
          <h2 className="section-title" style={{ fontSize: 20 }}>{title}</h2>
          {desc && <p className="faint" style={{ margin: '4px 0 0', fontSize: 12.5, maxWidth: 640 }}>{desc}</p>}
        </div>
      </div>
      <div className="set-body">{children}</div>
    </section>
  )
}

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="set-row">
      <div>
        <div style={{ fontSize: 13, fontWeight: 500 }}>{label}</div>
        {hint && <div className="faint" style={{ fontSize: 11.5, marginTop: 2, lineHeight: 1.45 }}>{hint}</div>}
      </div>
      <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>{children}</div>
    </div>
  )
}

function Switch({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return <button className={`switch ${on ? 'on' : ''}`} onClick={() => onChange(!on)}><i /></button>
}
