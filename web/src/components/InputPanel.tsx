import { useEffect, useState, useSyncExternalStore } from 'react'
import { Cable, Headphones, Mic, MicOff } from 'lucide-react'
import { useSettings } from '../state'
import { midiName } from '../lib/theory'
import { presetById } from '../lib/instruments'
import { micUnavailable, type Microphone } from '../input/Microphone'
import type { MicrophoneControl } from '../input/useMicrophone'
import { acousticById, acousticInstruments, notationText } from '../input/preferences'
import { Select } from './Select'
import '../styles/input.css'

export function InputSwitch({ disabled = false }: { disabled?: boolean }) {
  const { input, setInput } = useSettings()
  return (
    <div role="group" aria-label="演奏输入" className="seg input-switch">
      {([['midi', 'MIDI', Cable], ['mic', '麦克风', Mic], ['listen', '仅听谱', Headphones]] as const).map(([mode, title, Icon]) =>
        <button key={mode} type="button" aria-pressed={input.mode === mode} className={input.mode === mode ? 'on' : ''}
          disabled={disabled} onClick={() => setInput({ mode })}>
          <Icon size={14} />{title}
        </button>
      )}
    </div>
  )
}

const monitorPatches = [
  'Alto Sax · Breath', 'Tenor Sax · Breath', 'Soprano Sax', 'Flute', 'Warm Lead', 'Synth Lead', 'Lyricon',
].map(value => ({ value, label: value }))

export function MonitorPatchSelect() {
  const { s, set } = useSettings()
  return (
    <Select
      variant="field"
      ariaLabel="内置监听音色"
      value={s.monitorPatch}
      onChange={monitorPatch => set({ monitorPatch })}
      options={monitorPatches}
      menuMinWidth={192}
    />
  )
}

const instrumentOptions = acousticInstruments.map(p => ({
  value: p.id,
  label: p.name,
  hint: p.id === 'clarinet' || p.id === 'trumpet' ? '+2 半音' : notationText(p.preset),
}))

export function AcousticSelect({ disabled = false }: { disabled?: boolean }) {
  const { input, setInput } = useSettings()
  return (
    <div className="mic-field">
      <span>原声乐器</span>
      <Select
        variant="field"
        ariaLabel="原声乐器"
        value={input.instrument}
        disabled={disabled}
        options={instrumentOptions}
        menuMinWidth={226}
        onChange={id => {
          const profile = acousticById(id)
          if (profile) setInput({ instrument: profile.id })
        }}
      />
    </div>
  )
}

function signed(cents: number) { return `${cents > 0 ? '+' : ''}${cents}` }

export function MicBadge({ mic, shift, fifths }: { mic: Microphone; shift: number; fifths: number }) {
  const frame = useSyncExternalStore(mic.subscribeFrame, mic.getFrame)
  return (
    <span className="mic-badge num">
      <Mic size={13} />
      {frame?.clipped ? '过载' : frame?.pitch != null && frame.cents != null
        ? `${midiName(frame.pitch + shift, fifths)} ${signed(frame.cents)}¢` : '拾音中'}
    </span>
  )
}

function MicMeter({ mic, live, fifths }: { mic: Microphone; live: boolean; fifths: number }) {
  const { input, s } = useSettings()
  const frame = useSyncExternalStore(mic.subscribeFrame, mic.getFrame)
  const shift = presetById(s.instrumentPreset).writtenTranspose
  const pitch = frame?.pitch
  const cents = frame?.cents ?? null
  const note = pitch != null && cents != null && frame?.hz
  const centered = cents != null && Math.abs(cents) <= 10
  const db = Math.round(frame?.db ?? -100)
  const status = !live ? '开启后试吹一个长音' : frame?.clipped ? '输入过强，请远离麦克风'
    : db < input.gateDb ? '等待吹奏' : !note ? '请保持单音' : centered ? '音准居中' : cents! > 0 ? '偏高' : '偏低'
  const tone = frame?.clipped ? 'var(--bad)' : note && centered ? 'var(--good)' : 'var(--accent)'
  return (
    <div className="mic-meter" aria-label="麦克风试音">
      <div className="mic-notes">
        <div><span>记谱音</span><strong>{note ? midiName(pitch! + shift, fifths) : '—'}</strong></div>
        <div className="mic-center">
          <strong style={{ color: tone }}>{note ? signed(cents!) + ' ¢' : '—'}</strong>
          <span>{status}</span>
        </div>
        <div><span>实音</span><strong>{note ? midiName(pitch!, shift ? -1 : fifths) : '—'}</strong></div>
      </div>
      <div className="mic-tuning" aria-hidden>
        {note && <i style={{ left: Math.min(100, Math.max(0, 50 + cents!)) + '%', backgroundColor: tone }} />}
      </div>
      <div className="mic-scale num"><span>−50</span><span>{note ? frame!.hz!.toFixed(1) + ' Hz' : '音分'}</span><span>+50</span></div>
      <div className="mic-level num">
        <span>电平</span>
        <div className="mic-bar" role="meter" aria-label="输入电平" aria-valuenow={Math.min(0, Math.max(-80, db))} aria-valuemin={-80} aria-valuemax={0}>
          <i style={{ width: Math.max(0, Math.min(100, (db + 80) * 1.25)) + '%', background: frame?.clipped ? 'var(--bad)' : 'var(--inst)' }} />
          <b title="拾音门限" style={{ left: (input.gateDb + 80) * 1.25 + '%' }} />
        </div>
        <span>{db <= -95 ? '—' : db} dB</span>
      </div>
    </div>
  )
}

export function MicPanel({ control, compact = false, locked = false, fifths = -1 }: {
  control: MicrophoneControl; compact?: boolean; locked?: boolean; fifths?: number
}) {
  const { input, setInput } = useSettings()
  const { mic, status, live, toggle } = control
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  const unavailable = micUnavailable()
  const pending = status.phase === 'requesting'
  useEffect(() => {
    if (unavailable || !navigator.mediaDevices?.enumerateDevices) return
    let active = true
    const refresh = () => {
      navigator.mediaDevices.enumerateDevices().then(list => {
        if (active) setDevices(list.filter(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default'))
      }).catch(() => {})
    }
    refresh()
    navigator.mediaDevices.addEventListener?.('devicechange', refresh)
    return () => {
      active = false
      navigator.mediaDevices.removeEventListener?.('devicechange', refresh)
    }
  }, [unavailable, live])
  const micOptions = devices.map((d, i) => ({ value: d.deviceId, label: d.label || `麦克风 ${i + 1}` }))
  if (input.deviceId && !devices.some(d => d.deviceId === input.deviceId)) {
    micOptions.unshift({ value: input.deviceId, label: '上次选择的麦克风' })
  }
  micOptions.unshift({ value: '', label: '系统默认' })
  const detailed = (
    <div className="mic-tweaks">
      <label className="mic-field"><span>拾音门限</span>
        <input type="range" className="range" min={-70} max={-25} disabled={locked || pending} value={input.gateDb}
          style={{ ['--p' as never]: `${(input.gateDb + 70) / 45 * 100}%` }}
          onChange={e => setInput({ gateDb: Number(e.target.value) })} />
        <output className="num">{input.gateDb} dB</output>
      </label>
      <div className="mic-help">弱音漏检时向左调，环境音误触时向右调。</div>
      <label className="mic-field"><span>参考 A4</span>
        <input type="range" className="range" min={430} max={450} disabled={locked || pending} value={input.referenceHz}
          style={{ ['--p' as never]: `${(input.referenceHz - 430) * 5}%` }}
          onChange={e => setInput({ referenceHz: Number(e.target.value) })} />
        <output className="num">{input.referenceHz} Hz</output>
      </label>
      <button className="btn sm ghost" disabled={locked || pending} onClick={() => setInput({ gateDb: -50, referenceHz: 440 })}>恢复默认门限和参考音</button>
    </div>
  )
  return (
    <div className={`mic-panel${compact ? ' compact' : ''}`}>
      <div className="mic-setup">
        <AcousticSelect disabled={locked || pending} />
        <div className="mic-field">
          <span>麦克风</span>
          <Select
            variant="field"
            ariaLabel="麦克风"
            disabled={locked || pending || !!unavailable}
            value={input.deviceId}
            options={micOptions}
            menuMinWidth={226}
            onChange={deviceId => setInput({ deviceId, calibrated: false, micLatencyMs: 50 })}
          />
        </div>
        <div className="mic-help">请戴耳机，单音吹奏。原始声音只在本机处理，不录音、不回放。练习时仅提交评测结果。</div>
        <div className="mic-controls">
          <button className={`btn sm ${!live && !pending ? 'primary' : ''}`} onClick={toggle} disabled={!!unavailable}
            aria-pressed={live}>
            {live || pending ? <MicOff size={14} /> : <Mic size={14} />}
            {live ? '关闭麦克风' : pending ? '取消开启' : status.phase === 'error' ? '重新开启麦克风' : '开启麦克风'}
          </button>
          {live && <span className="mic-on ellipsis" title={status.name}>拾音中 · {status.name}</span>}
        </div>
        {(unavailable || status.message) && <div className="mic-alert" role="status">{unavailable || status.message}</div>}
        {status.processing && <div className="mic-alert">设备仍在使用语音处理，弱音和长音可能受影响。</div>}
      </div>
      <div className="mic-readout">
        <MicMeter mic={mic} live={live} fifths={fifths} />
        {compact ? <details><summary>门限与参考音</summary>{detailed}</details> : detailed}
      </div>
    </div>
  )
}
