import { inputLabel } from '../input/preferences'
import { useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { ArrowLeft, ArrowRight, Eye, EyeOff, Headphones, Play, Sparkles, Volume2 } from 'lucide-react'
import { api } from '../api/client'
import type { SongProgressDTO } from '../api/types'
import { STAGES, TEMPO_LEVELS, computeNextSteps, dateLabel, stageIndex } from '../data/progress'
import { writtenKey } from '../data/library'
import { Cover, Ring } from '../components/ui'
import { ProgressMatrix } from '../components/progress'
import { instById } from '../lib/instruments'

export default function RepertoireDetail() {
  const { id } = useParams()
  const nav = useNavigate()
  const [p, setP] = useState<SongProgressDTO | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [keyIdx, setKeyIdx] = useState(0)

  useEffect(() => {
    if (!id) return
    let alive = true
    setLoading(true)
    api
      .getSongRepertoire(id)
      .then((res) => {
        if (!alive) return
        if (res && res.practiced !== false && res.song) {
          setP(res)
          setError(null)
        } else {
          setP(null)
          setError(null)
        }
      })
      .catch((e) => {
        if (!alive) return
        setError(e instanceof Error ? e.message : '加载曲目进度失败')
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [id])

  if (loading) {
    return (
      <div className="page fade-in">
        <div className="practice-loading" style={{ minHeight: 360 }}>
          <span className="shimmer" />正在加载曲目进度…
        </div>
      </div>
    )
  }

  if (error || !p) {
    return (
      <div className="page fade-in">
        <div className="card" style={{ padding: 36, display: 'grid', gap: 14, justifyItems: 'start' }}>
          <h1 className="page-title" style={{ fontSize: 28 }}>暂未找到曲目进度</h1>
          <p className="muted" style={{ margin: 0 }}>{error || '这首歌还没有练习记录。'}</p>
          <div className="row">
            <button className="btn" onClick={() => nav(-1)}>返回</button>
            {id && <Link to={`/practice/${encodeURIComponent(id)}`} className="btn primary"><Play size={14} fill="currentColor" />开始练习</Link>}
          </div>
        </div>
      </div>
    )
  }

  const song = p.song
  const inst = instById(song.instrument || 'alto')
  const written = (off: number) => writtenKey(song, inst.id, off)
  const keyLabel = (off: number) => `${written(off)} 大调${off === 0 ? ' · 原调' : ` · ${off > 0 ? '+' : ''}${off}`}`
  const si = stageIndex(p.stage)
  const steps = computeNextSteps(p)
  const b = p.best
  const keys = p.keys?.length ? p.keys : []
  const activeKey = keys[Math.min(keyIdx, Math.max(0, keys.length - 1))]

  // Tempo growth chart
  const history = p.history ?? []
  const W = 560
  const H = 190
  const padL = 34
  const padB = 22
  const maxDays = history.length ? Math.max(2, ...history.map((h) => h.daysAgo)) + 2 : 7
  const firstTempo = history[0]?.tempo ?? 60
  const lastDays = p.lastDaysAgo ?? 0
  const elapsedDays = Math.max(1, maxDays - lastDays)
  const slope = p.currentTempo && history.length >= 2 ? (p.currentTempo - firstTempo) / elapsedDays : 0
  const projDays = p.currentTempo && p.currentTempo < 100 && slope > 0.2 ? Math.round((100 - p.currentTempo) / slope) : 0
  const span = Math.max(1, maxDays + Math.min(projDays, 40))
  const X = (daysAgo: number) => padL + ((maxDays - daysAgo) / span) * (W - padL - 10)
  const Y = (t: number) => H - padB - ((Math.max(50, Math.min(110, t)) - 50) / 60) * (H - padB - 10)
  const stepPath = history
    .map((h, i) => (i === 0 ? `M${X(h.daysAgo)},${Y(h.tempo)}` : `H${X(h.daysAgo)}V${Y(h.tempo)}`))
    .join('')
  const projDate = projDays > 0 && projDays <= 90 ? dateLabel(-projDays) : null

  return (
    <div className="page fade-in">
      <div className="page-head">
        <div className="row" style={{ gap: 18 }}>
          <button className="btn icon ghost" onClick={() => nav(-1)}><ArrowLeft size={18} /></button>
          <Cover seed={song.file || song.id} hue={song.hue} size={72} title={song.title} coverUrl={song.coverUrl} radius={16} />
          <div>
            <div className="eyebrow">曲目进度 · {inst.name}</div>
            <h1 className="page-title" style={{ fontSize: 36 }}>{song.title}</h1>
            <div className="muted" style={{ fontSize: 13, marginTop: 4 }}>
              {song.artist} · 原曲 {Math.round(song.bpm)} BPM · 练习 {p.sessions} 次 · 共 {Math.round((p.totalMinutes / 60) * 10) / 10} 小时
            </div>
          </div>
        </div>
        <div className="row">
          {p.latestSessionId && (
            <Link to={`/report/${encodeURIComponent(String(p.latestSessionId))}`} className="btn">最近一次报告</Link>
          )}
          <Link to={`/practice/${encodeURIComponent(song.id)}`} className="btn primary">
            <Play size={14} fill="currentColor" />{p.sessions > 0 ? '继续练习' : '开始练习'}
          </Link>
        </div>
      </div>

      {/* ---------- Best record + rings ---------- */}
      <div className="pd-hero">
        <div className="best card">
          <div className="eyebrow">{b ? (b.full ? '最佳整曲记录' : '目前最好的一次') : '尚未产生记录'}</div>
          {b ? (
            <>
              <p className="best-sentence display">
                {dateLabel(b.daysAgo)}，以 <em>{b.tempo}%</em> 速度
                <span className="faint">（{Math.round((song.bpm * b.tempo) / 100)} BPM）</span>
                在 <em>{written(b.keyOffset)} 大调</em>
                {b.full ? <>完整吹下<em>整首</em></> : <>吹下 <em>{b.range}</em></>}
                ，准确率 <em>{Math.round(b.acc)}%</em>。
              </p>
              <div className="best-cond">
                <span className="tag">{b.memory ? <EyeOff size={11} /> : <Eye size={11} />}{b.memory ? '脱谱' : '看谱'}</span>
                <span className="tag"><Volume2 size={11} />引导旋律 {b.guide}%</span>
                <span className="tag"><Headphones size={11} />{b.source === 'midi' ? 'MIDI 模式' : b.source === 'original' ? '原曲模式' : '伴奏模式'}</span>
                <span className="tag">{b.strictness === 'strict' ? '严格判定' : b.strictness === 'relaxed' ? '宽松判定' : '标准判定'}</span>
              </div>
            </>
          ) : (
            <p className="muted" style={{ margin: 0 }}>
              还没有这首歌的练习记录。点击右上角「开始练习」，吹完任意一段后这里会自动总结你的最佳成绩。
            </p>
          )}
        </div>
        <div className="pd-rings card">
          <div className="pd-ring">
            <Ring value={p.completion} size={112} stroke={7} color={p.completion >= 1 ? 'var(--good)' : 'var(--accent)'}>
              <div style={{ textAlign: 'center' }}>
                <div className="display num" style={{ fontSize: 30, lineHeight: 1 }}>
                  {Math.round(p.completion * 100)}<small style={{ fontSize: 14 }}>%</small>
                </div>
              </div>
            </Ring>
            <div><b>原速完成度</b><div className="faint">已在 100% 速度达标的小节占比</div></div>
          </div>
          <div className="pd-ring">
            <Ring value={p.currentTempo ? (p.currentTempo - 50) / 50 : 0} size={112} stroke={7} color="var(--inst)">
              <div style={{ textAlign: 'center' }}>
                <div className="display num" style={{ fontSize: 30, lineHeight: 1 }}>
                  {p.currentTempo ?? '—'}<small style={{ fontSize: 14 }}>{p.currentTempo ? '%' : ''}</small>
                </div>
              </div>
            </Ring>
            <div>
              <b>当前速度</b>
              <div className="faint">
                {p.bottleneck ? (
                  <>整首能吹下的速度，短板是 <span style={{ color: 'var(--text)' }}>{p.bottleneck}</span></>
                ) : p.sessions > 0 ? (
                  '所有段落均已原速达标'
                ) : (
                  '完成分段达标后显示'
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* ---------- Stage journey ---------- */}
      <div className="journey card">
        {STAGES.map((s, i) => (
          <div key={s.id} className={`jn ${i < si ? 'done' : i === si ? 'cur' : ''}`}>
            <span className="jn-dot" />
            <span className="jn-name">{s.name}</span>
            <span className="jn-desc faint">{i <= si && p.stageDates?.[i] != null ? dateLabel(p.stageDates[i]!) : s.desc}</span>
          </div>
        ))}
      </div>

      {/* ---------- Matrix + next steps ---------- */}
      <div className="pd-grid">
        <div className="card pd-matrix">
          <div className="chart-head">
            <div>
              <span className="eyebrow">段落 × 速度</span>
              <div className="faint" style={{ fontSize: 12, marginTop: 4 }}>每格为该段在该速度下的最佳一遍 · 点击直接去练</div>
            </div>
            {keys.length > 1 && (
              <div className="seg">
                {keys.map((k, i) => (
                  <button key={k.offset} className={keyIdx === i ? 'on' : ''} onClick={() => setKeyIdx(i)}>
                    {keyLabel(k.offset)}
                  </button>
                ))}
              </div>
            )}
            {keys.length === 1 && <span className="tag">{keyLabel(keys[0].offset)}</span>}
          </div>
          {activeKey && activeKey.sections.length > 0 ? (
            <ProgressMatrix
              sections={activeKey.sections}
              onPick={(sec, tempo) =>
                nav(
                  `/practice/${encodeURIComponent(song.id)}?bar0=${Math.max(0, sec.bar0 - 1)}&bar1=${Math.max(1, sec.bar0 - 1 + sec.bars)}&tempo=${tempo}`,
                )
              }
            />
          ) : (
            <div className="faint" style={{ padding: '24px 0', fontSize: 13 }}>暂无段落矩阵数据。</div>
          )}
        </div>

        <div className="pd-side">
          <div className="card next-card">
            <div className="eyebrow" style={{ marginBottom: 12 }}>
              <Sparkles size={12} style={{ verticalAlign: -1, marginRight: 4 }} />下一步
            </div>
            {steps.length > 0 ? (
              steps.map((s, i) => {
                const q =
                  s.bar0 != null && s.bar1 != null
                    ? `?bar0=${Math.max(0, s.bar0 - 1)}&bar1=${Math.max(1, s.bar1 - 1)}&tempo=${s.tempo}`
                    : `?tempo=${s.tempo}`
                return (
                  <Link key={i} to={`/practice/${encodeURIComponent(song.id)}${q}`} className={`ns ${i === 0 ? 'primary' : ''}`}>
                    <div>
                      <div className="ns-title">{s.title}</div>
                      <div className="faint" style={{ fontSize: 12 }}>{s.detail}</div>
                    </div>
                    <ArrowRight size={15} />
                  </Link>
                )
              })
            ) : (
              <Link to={`/practice/${encodeURIComponent(song.id)}`} className="ns primary">
                <div>
                  <div className="ns-title">开始练习《{song.title}》</div>
                  <div className="faint" style={{ fontSize: 12 }}>从 70%–85% 速度分段练起</div>
                </div>
                <ArrowRight size={15} />
              </Link>
            )}
          </div>

          <div className="card chart-card">
            <div className="chart-head">
              <span className="eyebrow">速度成长</span>
              {projDate && <span className="faint" style={{ fontSize: 12 }}>按近期进度，预计 <b style={{ color: 'var(--text)' }}>{projDate}</b> 达到原速</span>}
            </div>
            {history.length > 0 ? (
              <svg viewBox={`0 0 ${W} ${H}`} className="chart">
                {[60, 80, 100].map((t) => (
                  <g key={t}>
                    <line
                      x1={padL}
                      x2={W - 10}
                      y1={Y(t)}
                      y2={Y(t)}
                      stroke={t === 100 ? 'var(--line-2)' : 'var(--line)'}
                      strokeDasharray={t === 100 ? '4 4' : undefined}
                    />
                    <text x={0} y={Y(t) + 3} fontSize="10" fill="var(--text-3)">{t}%</text>
                  </g>
                ))}
                <path
                  d={`${stepPath}H${X(lastDays)}V${H - padB}H${X(history[0].daysAgo)}Z`}
                  fill="color-mix(in srgb, var(--inst) 12%, transparent)"
                />
                <path d={`${stepPath}H${X(lastDays)}`} fill="none" stroke="var(--inst)" strokeWidth="2" />
                {history.map((h, i) => (
                  <circle key={i} cx={X(h.daysAgo)} cy={Y(h.tempo)} r="2.6" fill="var(--inst)" />
                ))}
                {projDays > 0 && p.currentTempo && (
                  <>
                    <line
                      x1={X(lastDays)}
                      y1={Y(p.currentTempo)}
                      x2={X(-Math.min(projDays, 40))}
                      y2={Y(100)}
                      stroke="var(--accent)"
                      strokeDasharray="3 4"
                      strokeWidth="1.5"
                    />
                    <circle cx={X(-Math.min(projDays, 40))} cy={Y(100)} r="4" fill="none" stroke="var(--accent)" strokeWidth="1.5" />
                  </>
                )}
                <text x={padL} y={H - 4} fontSize="10" fill="var(--text-3)">{dateLabel(maxDays)}</text>
                <text x={Math.min(W - 36, X(lastDays) - 14)} y={H - 4} fontSize="10" fill="var(--text-3)">今天</text>
              </svg>
            ) : (
              <div className="faint" style={{ padding: '24px 0', fontSize: 12.5 }}>完成多次练习后将显示速度成长曲线。</div>
            )}
          </div>
        </div>
      </div>

      {/* ---------- Timeline ---------- */}
      <div className="section-head">
        <h2 className="section-title">练习时间线</h2>
        <span className="faint" style={{ fontSize: 12.5 }}>每次练习的范围、速度、调与结果</span>
      </div>
      <div className="timeline card">
        {p.logs && p.logs.length > 0 ? (
          p.logs.map((l, i) => (
            <div key={i} className="tl-row">
              <span className="tl-date"><b>{dateLabel(l.daysAgo)}</b><span className="faint num">{l.time}</span></span>
              <span className="tl-dot"><i className={l.record ? 'rec' : ''} /></span>
              <span className="tl-main">
                <span className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                  <span>{l.range}</span>
                  {l.inputKind && <span className="tag">{inputLabel(l.inputKind, l.acousticInstrument)}</span>}
                  <span className="faint">·</span>
                  <span className="num">{l.tempo}%</span>
                  <span className="faint">·</span>
                  <span>{written(l.keyOffset)}{l.keyOffset ? ` (${l.keyOffset > 0 ? '+' : ''}${l.keyOffset})` : ''}</span>
                  {l.memory && <span className="tag">脱谱</span>}
                  {l.record && <span className="tag accent"><Sparkles size={10} />{l.record}</span>}
                </span>
                <span className="faint" style={{ fontSize: 11.5 }}>{l.minutes} 分钟 · 引导 {l.guide}%</span>
              </span>
              <span className="tl-acc num" style={{ color: l.acc == null ? 'var(--text-2)' : l.acc >= 85 ? 'var(--good)' : l.acc >= 70 ? 'var(--accent)' : 'var(--bad)' }}>
                {l.acc == null ? '—' : Math.round(l.acc) + '%'}
              </span>
              {l.sessionId ? (
                <Link to={`/report/${encodeURIComponent(String(l.sessionId))}`} className="btn icon sm ghost" title="查看练习报告">
                  <Play size={12} fill="currentColor" />
                </Link>
              ) : (
                <span />
              )}
            </div>
          ))
        ) : (
          <div className="faint" style={{ padding: '24px 6px', fontSize: 13 }}>尚无练习历史记录。</div>
        )}
      </div>
    </div>
  )
}

export const TEMPOS = TEMPO_LEVELS
