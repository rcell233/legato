import { CLEAR, STAGES, TEMPO_LEVELS, stageIndex, type SecProgress, type Stage, dateLabel } from '../data/progress'

export function StageDots({ stage, compact }: { stage: Stage; compact?: boolean }) {
  const si = stageIndex(stage)
  return (
    <span className={`stage-dots ${compact ? 'compact' : ''}`} title={STAGES[si].name}>
      {STAGES.map((s, i) => <i key={s.id} className={i < si ? 'done' : i === si ? 'cur' : ''} />)}
    </span>
  )
}

export function StageName({ stage }: { stage: Stage }) {
  const s = STAGES[stageIndex(stage)]
  return <span className={`stage-name st-${stage}`}>{s.name}</span>
}

/** horizontal tempo gauge 50%..110% with the 100% mark */
export function TempoGauge({ value, fastest, width = 140 }: { value: number | null; fastest?: number | null; width?: number }) {
  const p = (v: number) => ((v - 50) / 60) * 100
  return (
    <span className="tempo-gauge" style={{ width }}>
      <span className="tg-track">
        {fastest != null && <i className="tg-fast" style={{ width: `${p(fastest)}%` }} />}
        {value != null && <i className="tg-fill" style={{ width: `${p(value)}%` }} />}
        <b className="tg-100" style={{ left: `${p(100)}%` }} />
      </span>
    </span>
  )
}

export function ProgressMatrix({ sections, onPick }: { sections: SecProgress[]; onPick?: (s: SecProgress, tempo: number) => void }) {
  return (
    <div className="matrix">
      <div className="mx-row mx-head">
        <span />
        {TEMPO_LEVELS.map((t) => <span key={t} className={`mx-col num ${t === 100 ? 'orig' : ''}`}>{t}%</span>)}
      </div>
      {sections.map((s, si) => (
        <div key={si} className="mx-row">
          <span className="mx-label">
            <span>{s.label}</span>
            <span className="faint num">{s.bar0}–{s.bar0 + s.bars - 1}</span>
          </span>
          {s.cells.map((c, i) => {
            const t = TEMPO_LEVELS[i]
            const cls = !c ? 'none' : c.acc >= CLEAR ? 'clear' : c.acc >= 70 ? 'near' : 'tried'
            return (
              <button key={i} className={`mx-cell ${t === 100 ? 'orig' : ''}`} onClick={() => onPick?.(s, t)}
                title={c ? `${s.label} · ${t}% · 最佳 ${c.acc}% · ${dateLabel(c.date)}` : `${s.label} · ${t}% · 未尝试`}>
                <i className={`mx-dot ${cls}`} style={cls === 'near' ? { ['--fill' as never]: `${((c!.acc - 70) / 15) * 100}%` } : undefined} />
              </button>
            )
          })}
        </div>
      ))}
      <div className="mx-legend">
        <span><i className="mx-dot clear" />达标 ≥{CLEAR}%</span>
        <span><i className="mx-dot near" style={{ ['--fill' as never]: '55%' }} />接近</span>
        <span><i className="mx-dot tried" />尝试过</span>
        <span><i className="mx-dot none" />未尝试</span>
      </div>
    </div>
  )
}
