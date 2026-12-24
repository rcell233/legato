import { useCallback, useEffect, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import {
  Clock,
  Flame,
  History,
  Library as LibraryIcon,
  Music4,
  Play,
  Repeat,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import { api } from '../api/client'
import type { SessionReportDTO, SessionsListResponse, SessionSummaryDTO } from '../api/types'
import { dateLabel } from '../data/progress'
import { Cover } from '../components/ui'
import { fmtTime } from '../lib/util'
import { inputLabel } from '../input/preferences'
import { presetById } from '../lib/instruments'
import { midiName, parseKey, transposeKey } from '../lib/theory'
import { useSettings } from '../state'

export default function Report() {
  const nav = useNavigate()
  const { refreshSummary } = useSettings()
  const [searchParams, setSearchParams] = useSearchParams()
  const selectedSessionId = searchParams.get('session')

  const [listData, setListData] = useState<SessionsListResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const [detail, setDetail] = useState<SessionReportDTO | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [deletingId, setDeletingId] = useState<string | number | null>(null)

  const loadList = useCallback(async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const res = await api.listSessions({ limit: 100 })
      setListData(res)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载练习记录失败')
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    loadList()
  }, [loadList])

  useEffect(() => {
    if (!selectedSessionId) {
      setDetail(null)
      return
    }
    let alive = true
    setDetailLoading(true)
    api
      .getSession(selectedSessionId)
      .then((res) => {
        if (!alive) return
        setDetail(res)
      })
      .catch(() => {
        if (!alive) return
        setDetail(null)
      })
      .finally(() => {
        if (alive) setDetailLoading(false)
      })
    return () => {
      alive = false
    }
  }, [selectedSessionId])

  const openDebrief = (id: string | number) => {
    setSearchParams({ session: String(id) })
  }

  const closeDebrief = () => {
    setSearchParams({})
  }

  const handleDelete = async (e: React.MouseEvent, ses: SessionSummaryDTO) => {
    e.stopPropagation()
    setDeletingId(ses.id)
    try {
      await api.deleteSession(ses.id)
      if (selectedSessionId === String(ses.id)) closeDebrief()
      await loadList(true)
      refreshSummary()
    } finally {
      setDeletingId(null)
    }
  }

  const sessions = listData?.sessions ?? []
  const stats = listData?.stats ?? {
    totalMinutes: Math.round(sessions.reduce((acc, s) => acc + (s.durationSec || 0), 0) / 60),
    totalSessions: sessions.length,
    practicedSongs: new Set(sessions.map((s) => s.songId)).size,
    streakDays: 0,
  }
  const cal = listData?.calendar ?? []
  const maxMin = Math.max(1, ...cal.map((d) => d.minutes))

  return (
    <div className="page fade-in">
      <div className="page-bar">
        <h1 className="page-bar-title">练习记录</h1>
        <div className="subnav-tabs" role="tablist" aria-label="练曲视图">
          <Link to="/repertoire" className="subnav-tab" role="tab" aria-selected="false">
            我的练曲
          </Link>
          <Link to="/repertoire/history" className="subnav-tab active" role="tab" aria-selected="true">
            练习记录
          </Link>
        </div>
      </div>

      {error && (
        <div className="card" style={{ padding: 16, marginBottom: 18, borderColor: 'var(--bad)' }}>
          {error}
        </div>
      )}

      <div className="rep-top">
        <div className="rep-stats card">
          <StatCard
            icon={Clock}
            label="累计练习"
            value={stats.totalMinutes >= 60 ? `${(stats.totalMinutes / 60).toFixed(1)}` : `${Math.round(stats.totalMinutes)}`}
            unit={stats.totalMinutes >= 60 ? '小时' : '分钟'}
          />
          <StatCard icon={History} label="有效练习" value={`${stats.totalSessions ?? sessions.length}`} unit="次" />
          <StatCard icon={Music4} label="练过曲目" value={`${stats.practicedSongs}`} unit="首" />
          <StatCard icon={Flame} label="连续天数" value={`${stats.streakDays}`} unit="天" accent={stats.streakDays > 0} />
        </div>
        {cal.length > 0 && (
          <div className="cal card">
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
              <span className="eyebrow">练习日历</span>
              <span className="faint" style={{ fontSize: 11.5 }}>颜色越深时长越长</span>
            </div>
            <div className="cal-grid">
              {cal.map((d) => (
                <i
                  key={d.daysAgo}
                  title={`${d.date || dateLabel(d.daysAgo)} · ${Math.round(d.minutes)} 分钟`}
                  style={{
                    background: d.minutes
                      ? `color-mix(in srgb, var(--accent) ${18 + (d.minutes / maxMin) * 72}%, var(--surface-2))`
                      : undefined,
                  }}
                />
              ))}
            </div>
          </div>
        )}
      </div>

      {loading ? (
        <div className="card" style={{ padding: 48 }}>
          <div className="practice-loading"><span className="shimmer" />正在加载练习记录…</div>
        </div>
      ) : sessions.length === 0 ? (
        <div className="card" style={{ padding: 52, textAlign: 'center', display: 'grid', gap: 12, justifyItems: 'center' }}>
          <div className="display" style={{ fontSize: 24 }}>还没有练习记录</div>
          <div className="muted" style={{ fontSize: 13.5, maxWidth: 440, lineHeight: 1.65 }}>
            用麦克风或 MIDI 跟谱练习，演奏至少 8 个音、持续 10 秒，并覆盖 4 个小节或 40% 的目标音符后可保存成绩。手动打卡只记时长。
          </div>
          <Link to="/library" className="btn primary" style={{ marginTop: 8 }}>
            <LibraryIcon size={15} />去曲库选歌
          </Link>
        </div>
      ) : (
        <div className="history-list card">
          <div className="hist-row hist-head">
            <span>曲目与范围</span>
            <span>速度</span>
            <span>表现</span>
            <span>节奏倾向</span>
            <span>时长 / 时间</span>
            <span />
          </div>
          {sessions.map((ses) => {
            const isAcoustic = Boolean(ses.isAcoustic || ses.accuracy == null)
            const accPct = ses.accuracy != null ? Math.round(ses.accuracy > 1 ? ses.accuracy : ses.accuracy * 100) : null
            const active = selectedSessionId === String(ses.id)
            return (
              <div
                key={ses.id}
                className={`hist-row ${active ? 'active' : ''}`}
                onClick={() => openDebrief(ses.id)}
              >
                <span className="cell-song">
                  <Cover
                    seed={ses.song?.file || ses.songId}
                    hue={ses.song?.hue ?? 35}
                    size={38}
                    title={ses.song?.title || ses.songId}
                    coverUrl={ses.song?.coverUrl}
                    radius={8}
                  />
                  <span style={{ minWidth: 0 }}>
                    <span className="title ellipsis">{ses.song?.title || ses.songId}</span>
                    <span className="sub ellipsis">
                      {!isAcoustic && ses.inputKind && inputLabel(ses.inputKind, ses.acousticInstrument) + ' · '}
                      {ses.sectionLabel ? `${ses.sectionLabel} · ` : ''}
                      第 {(ses.barStart ?? 0) + 1}–{Math.max((ses.barStart ?? 0) + 1, ses.barEnd ?? 1)} 小节
                    </span>
                  </span>
                </span>
                <span className="num">{ses.tempoPct}%</span>
                <span>
                  {isAcoustic ? (
                    <span className="tag accent">手动打卡</span>
                  ) : (
                    <span
                      className="num"
                      style={{
                        fontWeight: 600,
                        fontSize: 15,
                        color: (accPct ?? 0) >= 85 ? 'var(--good)' : (accPct ?? 0) >= 70 ? 'var(--accent)' : 'var(--bad)',
                      }}
                    >
                      {accPct}%
                    </span>
                  )}
                </span>
                <span className="faint num" style={{ fontSize: 12 }}>
                  {isAcoustic
                    ? '只记时长'
                    : ses.meanDevMs == null
                      ? '—'
                      : Math.abs(ses.meanDevMs) < 15
                        ? `居中 (${Math.round(ses.meanDevMs)}ms)`
                        : ses.meanDevMs > 0
                          ? `略拖拍 +${Math.round(ses.meanDevMs)}ms`
                          : `略抢拍 ${Math.round(ses.meanDevMs)}ms`}
                </span>
                <span className="faint num" style={{ fontSize: 12 }}>
                  {fmtTime(ses.durationSec || 0)} · {dateLabel(ses.daysAgo ?? 0)}
                </span>
                <span className="row" style={{ gap: 4, justifyContent: 'flex-end' }}>
                  <button
                    className="btn icon ghost sm"
                    title="删除此条记录"
                    disabled={deletingId === ses.id}
                    onClick={(e) => handleDelete(e, ses)}
                  >
                    <Trash2 size={13} />
                  </button>
                </span>
              </div>
            )
          })}
        </div>
      )}

      {/* Session Debrief Slide-over Drawer (4 Actionable Items) */}
      {selectedSessionId && (
        <div className="drawer-backdrop" onClick={closeDebrief}>
          <aside className="debrief-drawer card" onClick={(e) => e.stopPropagation()} aria-label="单次练习复盘">
            <div className="drawer-head">
              <div>
                <div className="eyebrow">单次练习复盘</div>
                <h2 className="display" style={{ fontSize: 22, margin: '4px 0 0', fontWeight: 400 }}>
                  {detail?.song?.title || '加载中…'}
                </h2>
              </div>
              <button className="btn icon ghost sm" onClick={closeDebrief} aria-label="关闭复盘">
                <X size={16} />
              </button>
            </div>

            {detailLoading || !detail ? (
              <div className="practice-loading" style={{ minHeight: 260 }}>
                <span className="shimmer" />正在读取复盘详情…
              </div>
            ) : (
              <SessionDebriefBody
                detail={detail}
                onDrill={(bar0, bar1, tempo) => {
                  const qs = `?mode=drill&bar0=${bar0}&bar1=${bar1}&loop=1&tempo=${tempo}`
                  nav(`/songs/${encodeURIComponent(detail.song.id)}${qs}`, { state: { from: '/repertoire/history' } })
                }}
                onOpenSong={() => {
                  nav(`/songs/${encodeURIComponent(detail.song.id)}`, { state: { from: '/repertoire/history' } })
                }}
              />
            )}
          </aside>
        </div>
      )}
    </div>
  )
}

export function SessionDebriefBody({
  detail,
  onDrill,
  onOpenSong,
}: {
  detail: SessionReportDTO
  onDrill: (bar0: number, bar1: number, tempo: number) => void
  onOpenSong?: () => void
}) {
  const { session: ses, song } = detail
  const isAcoustic = Boolean(ses.isAcoustic || ses.accuracy == null)
  const accVal = ses.accuracy != null ? (ses.accuracy > 1 ? ses.accuracy : ses.accuracy * 100) : null
  const barErrors = detail.barErrors ?? []
  const confusions = detail.pitchConfusions ?? []
  // Recorded pitches already include playback transposition and the reading octave.
  const shift = ses.inputKind === 'mic' ? presetById(ses.instrument).writtenTranspose : 0
  const written = shift !== 0 && confusions.every(cf => cf.expectedMidi != null && cf.playedMidi != null)
  const fifths = transposeKey(parseKey(detail.song.key), shift + ses.keyOffset).fifths

  // Compute 1-line rush/drag timing insight
  const timingInsight = (() => {
    if (isAcoustic) return '手动打卡已计入练习时长与日历。'
    const dev = Math.round(ses.meanDevMs || 0)
    const worstBeat = [...(detail.beatPositionStats ?? [])]
      .filter((x) => (x.count ?? 1) > 0)
      .sort((a, b) => Math.abs(b.meanDevMs) - Math.abs(a.meanDevMs))[0]
    const dir = Math.abs(dev) < 15 ? '整体节奏稳健居中' : dev > 0 ? `整体略拖拍 (+${dev} ms)` : `整体略抢拍 (${dev} ms)`
    if (worstBeat && Math.abs(worstBeat.meanDevMs) >= 18) {
      return `${dir}；其中「${worstBeat.label}」最易${worstBeat.meanDevMs > 0 ? '偏晚' : '偏早'} (${Math.round(worstBeat.meanDevMs)} ms)。`
    }
    return `${dir}，稳定度 σ ≈ ${Math.round(ses.stdDevMs || 0)} ms。`
  })()

  // Compute 1 direct next-step CTA
  const primaryAction = (() => {
    const firstNext = detail.nextSteps?.[0]
    if (firstNext && firstNext.bar0 != null && firstNext.bar1 != null) {
      return {
        title: firstNext.title,
        detail: firstNext.detail,
        bar0: firstNext.bar0,
        bar1: firstNext.bar1,
        tempo: firstNext.tempo || Math.max(60, Math.min(100, (ses.tempoPct || 80))),
      }
    }
    const worstBar = [...barErrors].sort((a, b) => b.errorRate - a.errorRate)[0]
    if (worstBar && worstBar.errorRate >= 0.2) {
      const b0 = Math.max(0, worstBar.bar - 1)
      const b1 = worstBar.bar + 3
      const nextTempo = Math.max(60, Math.min(100, Math.round((ses.tempoPct || 100) * 0.85 / 5) * 5))
      return {
        title: `死磕第 ${b0 + 1}–${b1} 小节 (${nextTempo}%)`,
        detail: `第 ${worstBar.bar + 1} 小节错误率 ${Math.round(worstBar.errorRate * 100)}%，放慢循环一遍即可拿下`,
        bar0: b0,
        bar1: b1,
        tempo: nextTempo,
      }
    }
    return {
      title: `原速再吹一遍第 ${(ses.barStart ?? 0) + 1}–${Math.max((ses.barStart ?? 0) + 1, ses.barEnd ?? 4)} 小节`,
      detail: '状态不错，巩固肌肉记忆',
      bar0: ses.barStart ?? 0,
      bar1: Math.max((ses.barStart ?? 0) + 1, ses.barEnd ?? 4),
      tempo: Math.min(100, ses.tempoPct || 100),
    }
  })()

  return (
    <div className="debrief-body">
      {/* Compact Header Summary */}
      <div className="debrief-summary">
        <div>
          <div className="faint" style={{ fontSize: 12 }}>
            {ses.daysAgo != null ? dateLabel(ses.daysAgo) : '本次'} · 速度 {ses.tempoPct}% · {fmtTime(ses.durationSec || 0)}
            {!isAcoustic && ses.inputKind && ' · ' + inputLabel(ses.inputKind, ses.acousticInstrument)}
            {ses.inputKind === 'mic' && !!ses.readingOctave && (ses.readingOctave > 0 ? ' · 高八度' : ' · 低八度')}
          </div>
          {isAcoustic ? (
            <div className="display" style={{ fontSize: 28, marginTop: 4 }}>手动打卡</div>
          ) : (
            <div className="row" style={{ gap: 14, marginTop: 4, alignItems: 'baseline' }}>
              <span className="display num" style={{ fontSize: 38, lineHeight: 1 }}>
                {Math.round(accVal ?? 0)}<small style={{ fontSize: 18 }}>%</small>
              </span>
              <span className="faint num" style={{ fontSize: 12 }}>
                准 {ses.hit} · 早/晚 {ses.early + ses.late} · 错 {ses.wrong} · 漏 {ses.miss}
              </span>
            </div>
          )}
        </div>
        {onOpenSong && (
          <button className="btn sm ghost" onClick={onOpenSong}>打开全曲</button>
        )}
      </div>

      {/* 1. Clickable Bar-Error Heatmap */}
      {!isAcoustic && barErrors.length > 0 && (
        <section className="debrief-sec">
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
            <span className="eyebrow">1 · 逐小节错误热力图</span>
            <span className="faint" style={{ fontSize: 11 }}>点红块直达局部循环</span>
          </div>
          <div className="heat-mini">
            {barErrors.map((cell) => {
              const e = cell.errorRate
              const b0 = Math.max(0, cell.bar)
              return (
                <button
                  key={cell.bar}
                  className="heat-mini-cell"
                  title={`第 ${cell.bar + 1} 小节 · 错误率 ${Math.round(e * 100)}%（点击循环练习）`}
                  onClick={() => onDrill(b0, b0 + 4, Math.min(100, ses.tempoPct || 80))}
                  style={{
                    background:
                      e < 0.12
                        ? 'var(--good-soft)'
                        : e < 0.3
                          ? 'color-mix(in srgb, var(--warn) 34%, transparent)'
                          : `color-mix(in srgb, var(--bad) ${Math.round(34 + e * 56)}%, transparent)`,
                  }}
                >
                  <span className="num">{cell.bar + 1}</span>
                </button>
              )
            })}
          </div>
        </section>
      )}

      {/* 2. Pitch / Octave Confusions */}
      {!isAcoustic && (
        <section className="debrief-sec">
          <div className="eyebrow" style={{ marginBottom: 8 }}>
            2 · 音高 / 八度混淆{ses.inputKind === 'mic' && (written ? '（记谱音）' : '（实音）')}
          </div>
          {confusions.length > 0 ? (
            <div className="confusion">
              {confusions.slice(0, 5).map((cf, i) => (
                <div key={`${cf.expected}-${cf.played}-${i}`} className="cf-row compact">
                  <span className="cf-notes">
                    <b>{written ? midiName(cf.expectedMidi! + shift, fifths) : cf.expected}</b>
                    <span className="faint">→</span>
                    <b style={{ color: 'var(--bad)' }}>{written ? midiName(cf.playedMidi! + shift, fifths) : cf.played}</b>
                  </span>
                  <span className="faint" style={{ fontSize: 12 }}>
                    {written && <span style={{ display: 'block' }}>实音 {cf.expected} → {cf.played}</span>}
                    {cf.reason || '留意指法与八度'}
                  </span>
                  <span className="num cf-n">×{cf.count}</span>
                </div>
              ))}
            </div>
          ) : (
            <div className="faint" style={{ fontSize: 12.5 }}>本次没有记录到错音或八度混淆。</div>
          )}
        </section>
      )}

      {/* 3. 1-Line Rush/Drag Timing Insight */}
      <section className="debrief-sec">
        <div className="eyebrow" style={{ marginBottom: 8 }}>3 · 节奏倾向提示</div>
        <div className="hint" style={{ marginTop: 0 }}>
          <Sparkles size={13} style={{ flexShrink: 0 }} />
          <span>{timingInsight}</span>
        </div>
      </section>

      {/* 4. 1 Direct Next-Step CTA */}
      <section className="debrief-sec">
        <div className="eyebrow" style={{ marginBottom: 8 }}>4 · 下一步直接练</div>
        <button
          className="debrief-cta"
          onClick={() => onDrill(primaryAction.bar0, primaryAction.bar1, primaryAction.tempo)}
        >
          <Repeat size={16} style={{ color: 'var(--accent)', flexShrink: 0 }} />
          <div style={{ textAlign: 'left', flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 500, fontSize: 13.5 }}>{primaryAction.title}</div>
            <div className="faint" style={{ fontSize: 12, marginTop: 2 }}>{primaryAction.detail}</div>
          </div>
          <span className="btn sm primary" style={{ pointerEvents: 'none' }}>
            <Play size={11} fill="currentColor" />开练
          </span>
        </button>
      </section>

      {song && (
        <div className="faint" style={{ fontSize: 11.5, marginTop: 4 }}>
          {song.title} · {song.artist}
        </div>
      )}
    </div>
  )
}

function StatCard({
  icon: Icon,
  label,
  value,
  unit,
  accent,
}: {
  icon: React.ComponentType<{ size?: number }>
  label: string
  value: string
  unit: string
  accent?: boolean
}) {
  return (
    <div className="rs">
      <span className="rs-icon" style={accent ? { color: 'var(--accent)' } : undefined}><Icon size={15} /></span>
      <div>
        <div className="faint" style={{ fontSize: 12 }}>{label}</div>
        <div>
          <b className="display num" style={{ fontSize: 28, fontWeight: 400 }}>{value}</b>
          <span className="faint" style={{ marginLeft: 4, fontSize: 12 }}>{unit}</span>
        </div>
      </div>
    </div>
  )
}
