import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { ArrowRight, Flame, Library as LibraryIcon, Play, RotateCcw, Sparkles, Target, TrendingUp } from 'lucide-react'
import { api } from '../api/client'
import type { TodayResponse } from '../api/types'
import { Cover, DiffMeter, MiniRoll, Ring } from '../components/ui'

function greeting(): string {
  const h = new Date().getHours()
  if (h < 6) return '夜深了，来一段轻松的练习？'
  if (h < 12) return '早上好，今天吹点什么？'
  if (h < 18) return '下午好，今天吹点什么？'
  return '晚上好，今天吹点什么？'
}

function defaultDateLabel(): string {
  const d = new Date()
  const w = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][d.getDay()]
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 · ${w}`
}

export default function Today() {
  const nav = useNavigate()
  const [data, setData] = useState<TodayResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    api
      .getToday()
      .then((res) => {
        if (!alive) return
        setData(res)
        setError(null)
      })
      .catch((e) => {
        if (!alive) return
        setError(e instanceof Error ? e.message : '无法加载今日数据')
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [])

  if (loading) {
    return (
      <div className="page fade-in">
        <div className="practice-loading" style={{ minHeight: 360 }}>
          <span className="shimmer" />正在载入今日练习…
        </div>
      </div>
    )
  }

  const goal = data?.todayGoal ?? { minutes: 0, targetMinutes: 30, streakDays: 0, weekMinutes: [0, 0, 0, 0, 0, 0, 0] }
  const week = goal.weekMinutes?.length === 7 ? goal.weekMinutes : [0, 0, 0, 0, 0, 0, 0]
  const maxWeek = Math.max(30, ...week)
  const days = ['一', '二', '三', '四', '五', '六', '日']
  const todayIdx = (new Date().getDay() + 6) % 7
  const cont = data?.continuePractice ?? null
  const reviews = data?.reviews ?? []
  const recs = data?.recommendations ?? []
  const insight = data?.insight ?? null

  return (
    <div className="page fade-in">
      <div className="page-head">
        <div>
          <div className="eyebrow">{data?.dateLabel || defaultDateLabel()}</div>
          <h1 className="page-title">{greeting()}</h1>
        </div>
      </div>

      {error && (
        <div className="card" style={{ padding: 16, marginBottom: 18, borderColor: 'var(--bad)' }}>
          加载失败：{error}
        </div>
      )}

      <div className="today-grid">
        {cont ? (
          <div
            className="hero card"
            onClick={() =>
              nav(
                `/practice/${encodeURIComponent(cont.song.id)}?bar0=${Math.max(0, cont.bar0 - 1)}&bar1=${Math.max(1, cont.bar1 - 1)}&tempo=${cont.targetTempo || cont.currentTempo}`,
              )
            }
          >
            <div className="hero-art">
              <Cover
                seed={cont.song.file || cont.song.id}
                hue={cont.song.hue}
                size="100%"
                title={cont.song.title}
                coverUrl={cont.song.coverUrl}
                radius={0}
              />
            </div>
            <div className="hero-body">
              <div className="eyebrow">继续练习</div>
              <div className="display hero-title">{cont.song.title}</div>
              <div className="muted">
                {cont.song.artist} · {cont.sectionLabel} · 第 {Math.max(1, cont.bar0)}–{Math.max(1, cont.bar1)} 小节
              </div>
              <div className="hero-stats">
                <div><span className="faint">最佳</span><b className="display num">{Math.round(cont.bestAcc)}%</b></div>
                <div><span className="faint">当前速度</span><b className="display num">{cont.currentTempo}%</b></div>
                <div><span className="faint">练习次数</span><b className="display num">{cont.sessions}</b></div>
              </div>
              <div className="row" style={{ flexWrap: 'wrap' }}>
                <button className="btn primary">
                  <Play size={15} fill="currentColor" />
                  继续 · {cont.targetTempo > cont.currentTempo ? `速度阶梯 ${cont.currentTempo}% → ${cont.targetTempo}%` : `${cont.targetTempo}% 速度`}
                </button>
                {cont.hint && <span className="faint" style={{ fontSize: 12.5 }}>{cont.hint}</span>}
                <Link
                  to={`/repertoire/${encodeURIComponent(cont.song.id)}`}
                  className="btn ghost sm"
                  onClick={(e) => e.stopPropagation()}
                >
                  查看进度
                </Link>
              </div>
            </div>
          </div>
        ) : (
          <div className="hero card" style={{ gridTemplateColumns: '1fr', cursor: 'default' }}>
            <div className="hero-body" style={{ padding: '36px 36px' }}>
              <div className="eyebrow">开始你的第一首曲目</div>
              <div className="display hero-title" style={{ fontSize: 34 }}>准备好了吗？拿起乐器开始吧</div>
              <div className="muted" style={{ maxWidth: 520 }}>
                还没有练习记录。从曲库中挑选一首已转谱的曲目，或通过片段库按难度和 BPM 挑选一个乐句开始练习，系统会自动记录你的进度和速度成长。
              </div>
              <div className="row" style={{ marginTop: 12 }}>
                {recs[0] ? (
                  <Link to={`/practice/${encodeURIComponent(recs[0].song.id)}`} className="btn primary">
                    <Play size={15} fill="currentColor" />试吹《{recs[0].song.title}》
                  </Link>
                ) : null}
                <Link to="/library" className="btn">
                  <LibraryIcon size={15} />浏览曲库
                </Link>
                <Link to="/segments" className="btn ghost">
                  按难度选片段<ArrowRight size={14} />
                </Link>
              </div>
            </div>
          </div>
        )}

        <div className="goal card">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <span className="eyebrow">今日目标</span>
            <span className="row" style={{ gap: 6, color: goal.streakDays > 0 ? 'var(--accent)' : 'var(--text-3)', fontSize: 12.5 }}>
              <Flame size={14} />
              {goal.streakDays > 0 ? `连续 ${goal.streakDays} 天` : '今天开始打卡'}
            </span>
          </div>
          <div className="goal-ring">
            <Ring value={goal.targetMinutes > 0 ? Math.min(1, goal.minutes / goal.targetMinutes) : 0} size={150} stroke={8}>
              <div style={{ textAlign: 'center' }}>
                <div className="display num" style={{ fontSize: 40, lineHeight: 1 }}>{Math.round(goal.minutes)}</div>
                <div className="faint" style={{ fontSize: 12 }}>/ {goal.targetMinutes} 分钟</div>
              </div>
            </Ring>
          </div>
          <div className="week">
            {week.map((m, i) => (
              <div key={i} className={`wk ${i === todayIdx ? 'today' : ''}`}>
                <div className="wk-bar"><i style={{ height: `${Math.min(100, (m / maxWeek) * 100)}%` }} /></div>
                <span>{days[i]}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="section-head">
        <h2 className="section-title">
          <RotateCcw size={17} style={{ verticalAlign: -2, marginRight: 8, color: 'var(--text-3)' }} />
          今日待复习乐句
        </h2>
        <span className="faint" style={{ fontSize: 12.5 }}>间隔重复 · 按遗忘曲线安排</span>
      </div>
      {reviews.length > 0 ? (
        <div className="review-grid">
          {reviews.map((r, i) => {
            const q = r.bar0 != null && r.bar1 != null ? `?bar0=${r.bar0}&bar1=${r.bar1}` : ''
            return (
              <Link to={`/practice/${encodeURIComponent(r.song.id)}${q}`} key={`${r.song.id}-${i}`} className="review card">
                <div className="row" style={{ gap: 10 }}>
                  <Cover seed={r.song.file || r.song.id} hue={r.song.hue} size={36} title={r.song.title} coverUrl={r.song.coverUrl} radius={8} />
                  <div style={{ minWidth: 0 }}>
                    <div className="ellipsis" style={{ fontWeight: 500 }}>{r.song.title}</div>
                    <div className="faint" style={{ fontSize: 12 }}>{r.label} · 第 {r.bars} 小节</div>
                  </div>
                </div>
                {r.previewNotes && r.previewNotes.length > 0 && (
                  <div className="review-roll"><MiniRoll notes={r.previewNotes} width={260} height={46} lane /></div>
                )}
                <div className="row" style={{ justifyContent: 'space-between', fontSize: 12 }}>
                  <span style={{ color: r.due.includes('逾期') ? 'var(--bad)' : 'var(--text-2)' }}>{r.due}</span>
                  <span className="faint num">上次 {Math.round(r.score)}%</span>
                </div>
              </Link>
            )
          })}
        </div>
      ) : (
        <div className="card" style={{ padding: '20px 24px', color: 'var(--text-2)', fontSize: 13 }}>
          暂无到期复习乐句。完成练习后，系统会自动为你安排间隔复习计划。
        </div>
      )}

      <div className="section-head">
        <h2 className="section-title">
          <Sparkles size={17} style={{ verticalAlign: -2, marginRight: 8, color: 'var(--text-3)' }} />
          适合你的新挑战
        </h2>
        <Link to="/segments" className="btn ghost sm">片段库<ArrowRight size={14} /></Link>
      </div>
      {recs.length > 0 ? (
        <div className="rec-grid">
          {recs.map((item, i) => {
            const s = item.song
            const q = item.bar0 != null && item.bar1 != null ? `?bar0=${item.bar0}&bar1=${item.bar1}` : ''
            return (
              <Link to={`/practice/${encodeURIComponent(s.id)}${q}`} key={`${s.id}-${i}`} className="rec card">
                <Cover seed={s.file || s.id} hue={s.hue} size={64} title={s.title} coverUrl={s.coverUrl} radius={12} />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="ellipsis" style={{ fontWeight: 500 }}>{s.title}</div>
                  <div className="faint ellipsis" style={{ fontSize: 12.5 }}>{s.artist} · {Math.round(s.bpm)} BPM</div>
                  <div className="row" style={{ gap: 8, marginTop: 8 }}>
                    <DiffMeter value={Math.max(1, Math.min(10, item.difficulty || s.difficulty || 5))} width={56} />
                    {item.predictedAccuracy != null && (
                      <span className="faint" style={{ fontSize: 11.5 }}>预计准确率 {Math.round(item.predictedAccuracy)}%</span>
                    )}
                  </div>
                </div>
                {item.sectionLabel && (
                  <span className="tag"><Target size={11} />{item.sectionLabel}</span>
                )}
              </Link>
            )
          })}
        </div>
      ) : (
        <div className="card" style={{ padding: '20px 24px', color: 'var(--text-2)', fontSize: 13 }}>
          完成曲库转谱后，这里会根据你的水平推荐最适合的乐句和曲目。
        </div>
      )}

      {insight && (
        <div className="insight card">
          <TrendingUp size={18} style={{ color: 'var(--good)' }} />
          <div>
            <div style={{ fontWeight: 500 }}>{insight.title}</div>
            <div className="faint" style={{ fontSize: 12.5 }}>{insight.detail}</div>
          </div>
          <span className="spacer" />
          {insight.sessionId ? (
            <Link to={`/report/${encodeURIComponent(String(insight.sessionId))}`} className="btn sm">查看报告</Link>
          ) : insight.songId ? (
            <Link to={`/repertoire/${encodeURIComponent(insight.songId)}`} className="btn sm">查看进度</Link>
          ) : null}
        </div>
      )}
    </div>
  )
}
