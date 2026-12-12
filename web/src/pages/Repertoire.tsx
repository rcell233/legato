import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import {
  BarChart3,
  BellRing,
  ChevronDown,
  ChevronRight,
  Clock,
  Library as LibraryIcon,
  Play,
  Plus,
  Star,
} from 'lucide-react'
import { api } from '../api/client'
import type { RepertoireResponse, RepertoireStatus, SongProgressDTO } from '../api/types'
import { dateLabel } from '../data/progress'
import { writtenKey } from '../data/library'
import { Cover } from '../components/ui'
import { useSettings } from '../state'

const STATUS_META: Record<RepertoireStatus, { label: string; hint: string }> = {
  learning: { label: '练习中', hint: '正在攻克的曲目' },
  queued: { label: '想练', hint: '已加入清单，准备上手' },
  mastered: { label: '已拿下', hint: '已熟练掌握的保留曲目' },
}

const STATUS_ORDER: RepertoireStatus[] = ['learning', 'queued', 'mastered']
const REP_STATE_KEY = 'legato:repertoire:view-state'
const REP_SCROLL_KEY = 'legato:repertoire:scroll'

function readRepInitialState(sp: URLSearchParams): { filter: 'all' | RepertoireStatus; showUnlisted: boolean } {
  const urlSt = sp.get('status')
  if (urlSt === 'learning' || urlSt === 'queued' || urlSt === 'mastered') {
    return { filter: urlSt, showUnlisted: sp.get('unlisted') === '1' }
  }
  try {
    const raw = sessionStorage.getItem(REP_STATE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as { filter?: string; showUnlisted?: boolean }
      const f =
        parsed.filter === 'learning' || parsed.filter === 'queued' || parsed.filter === 'mastered'
          ? parsed.filter
          : 'all'
      return { filter: f, showUnlisted: Boolean(parsed.showUnlisted) }
    }
  } catch {
    // ignore storage errors
  }
  return { filter: 'all', showUnlisted: false }
}

export default function Repertoire() {
  const nav = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const { s, refreshSummary } = useSettings()
  const [data, setData] = useState<RepertoireResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const initState = useRef(readRepInitialState(searchParams))
  const [filter, setFilter] = useState<'all' | RepertoireStatus>(initState.current.filter)
  const [showUnlisted, setShowUnlisted] = useState(initState.current.showUnlisted)
  const [busyId, setBusyId] = useState<string | null>(null)
  const restoredScrollRef = useRef(false)

  useEffect(() => {
    try {
      sessionStorage.setItem(REP_STATE_KEY, JSON.stringify({ filter, showUnlisted }))
    } catch {
      // ignore storage errors
    }
    const next = new URLSearchParams()
    if (filter !== 'all') next.set('status', filter)
    if (showUnlisted) next.set('unlisted', '1')
    const curStr = searchParams.toString()
    const nextStr = next.toString()
    if (curStr !== nextStr) {
      setSearchParams(next, { replace: true })
    }
  }, [filter, showUnlisted, searchParams, setSearchParams])

  useEffect(() => {
    if (loading || restoredScrollRef.current) return
    restoredScrollRef.current = true
    try {
      const raw = sessionStorage.getItem(REP_SCROLL_KEY)
      if (!raw) return
      const savedTop = Number(raw)
      if (!Number.isFinite(savedTop) || savedTop <= 0) return
      sessionStorage.removeItem(REP_SCROLL_KEY)
      requestAnimationFrame(() => {
        const mainEl = document.querySelector('main.main')
        if (mainEl) mainEl.scrollTop = savedTop
      })
    } catch {
      // ignore storage errors
    }
  }, [loading])

  const getReturnUrl = useCallback(() => {
    try {
      sessionStorage.setItem(REP_STATE_KEY, JSON.stringify({ filter, showUnlisted }))
      const mainEl = document.querySelector('main.main')
      if (mainEl && mainEl.scrollTop > 0) {
        sessionStorage.setItem(REP_SCROLL_KEY, String(Math.round(mainEl.scrollTop)))
      } else {
        sessionStorage.removeItem(REP_SCROLL_KEY)
      }
    } catch {
      // ignore storage errors
    }
    const qs = new URLSearchParams()
    if (filter !== 'all') qs.set('status', filter)
    if (showUnlisted) qs.set('unlisted', '1')
    const str = qs.toString()
    return str ? `/repertoire?${str}` : '/repertoire'
  }, [filter, showUnlisted])

  const currentFromUrl = (() => {
    const qs = new URLSearchParams()
    if (filter !== 'all') qs.set('status', filter)
    if (showUnlisted) qs.set('unlisted', '1')
    const str = qs.toString()
    return str ? `/repertoire?${str}` : '/repertoire'
  })()

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const res = await api.getRepertoire()
      setData(res)
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : '加载我的练曲失败')
    } finally {
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const updateStatus = async (songId: string, status: RepertoireStatus) => {
    setBusyId(songId)
    try {
      await api.setSongRepertoire(songId, { inRepertoire: true, status })
      await load(true)
      refreshSummary()
    } finally {
      setBusyId(null)
    }
  }

  const removeFromRepertoire = async (songId: string) => {
    setBusyId(songId)
    try {
      await api.setSongRepertoire(songId, { inRepertoire: false })
      await load(true)
      refreshSummary()
    } finally {
      setBusyId(null)
    }
  }

  const addUnlistedToRepertoire = async (songId: string) => {
    setBusyId(songId)
    try {
      await api.setSongRepertoire(songId, { inRepertoire: true, status: 'learning' })
      await load(true)
      refreshSummary()
    } finally {
      setBusyId(null)
    }
  }

  const repList: SongProgressDTO[] =
    data?.repertoire ??
    (data?.items ?? []).filter((p) => p.inRepertoire || p.song?.inRepertoire)

  const unlisted: SongProgressDTO[] =
    data?.recentUnlisted ??
    (data?.items ?? []).filter((p) => !(p.inRepertoire || p.song?.inRepertoire) && p.sessions > 0)

  const staleSongs =
    data?.staleSongs ??
    repList.filter((p) => p.stale || (p.lastDaysAgo != null && p.lastDaysAgo > 14))

  const statusOf = (p: SongProgressDTO): RepertoireStatus =>
    p.repertoireStatus || p.song?.repertoireStatus || (p.sessions > 0 ? 'learning' : 'queued')

  const counts = {
    all: repList.length,
    learning: repList.filter((p) => statusOf(p) === 'learning').length,
    queued: repList.filter((p) => statusOf(p) === 'queued').length,
    mastered: repList.filter((p) => statusOf(p) === 'mastered').length,
  }

  const filtered = filter === 'all' ? repList : repList.filter((p) => statusOf(p) === filter)

  return (
    <div className="page fade-in">
      <div className="page-bar">
        <h1 className="page-bar-title">我的练曲</h1>
        <div className="subnav-tabs" role="tablist" aria-label="练曲视图">
          <Link to="/repertoire" className="subnav-tab active" role="tab" aria-selected="true">
            我的练曲
          </Link>
          <Link to="/repertoire/history" className="subnav-tab" role="tab" aria-selected="false">
            练习记录
          </Link>
        </div>
      </div>

      {repList.length > 0 && (
        <div className="toolbar">
          <div className="seg">
            <button className={filter === 'all' ? 'on' : ''} onClick={() => setFilter('all')}>
              全部 <span className="faint num">{counts.all}</span>
            </button>
            {STATUS_ORDER.map((st) => (
              <button key={st} className={filter === st ? 'on' : ''} onClick={() => setFilter(st)}>
                {STATUS_META[st].label} <span className="faint num">{counts[st]}</span>
              </button>
            ))}
          </div>
          <span className="spacer" />
          <span className="result-line num" style={{ margin: 0 }}>
            共 <strong>{repList.length}</strong> 首 · 点 ☆ 收藏的曲目会出现在这里
          </span>
        </div>
      )}

      {error && (
        <div className="card" style={{ padding: 16, marginBottom: 18, borderColor: 'var(--bad)' }}>
          {error}
        </div>
      )}

      {staleSongs.length > 0 && (
        <div className="review-strip card" style={{ marginBottom: 20 }}>
          <BellRing size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} />
          <span>有 <b className="num">{staleSongs.length}</b> 首曲目超过 14 天未温习</span>
          <span className="faint">—— 随手吹一遍保持手感</span>
          <span className="spacer" />
          {staleSongs.slice(0, 3).map((p) => (
            <Link
              key={p.song.id}
              to={`/songs/${encodeURIComponent(p.song.id)}`}
              state={{ from: currentFromUrl }}
              onClick={() => { getReturnUrl() }}
              className="chip"
            >
              <Cover seed={p.song.file || p.song.id} hue={p.song.hue} size={18} radius={5} title={p.song.title} coverUrl={p.song.coverUrl} />
              {p.song.title}
            </Link>
          ))}
        </div>
      )}

      {loading ? (
        <div className="card" style={{ padding: 48 }}>
          <div className="practice-loading"><span className="shimmer" />正在加载我的练曲…</div>
        </div>
      ) : repList.length === 0 ? (
        <div className="card" style={{ padding: 52, textAlign: 'center', display: 'grid', gap: 12, justifyItems: 'center' }}>
          <div className="display" style={{ fontSize: 24 }}>练曲清单还是空的</div>
          <div className="muted" style={{ fontSize: 13.5, maxWidth: 440, lineHeight: 1.65 }}>
            在曲库或乐谱页点击 <Star size={13} style={{ verticalAlign: -2 }} /> 加入练曲，系统会自动为你安排后台消音伴奏并持续跟踪进度。
          </div>
          <Link to="/library" className="btn primary" style={{ marginTop: 8 }}>
            <LibraryIcon size={15} />去曲库挑歌
          </Link>
        </div>
      ) : filter === 'all' ? (
        STATUS_ORDER.map((st) => {
          const group = repList.filter((p) => statusOf(p) === st)
          if (!group.length) return null
          return (
            <div key={st} style={{ marginBottom: 26 }}>
              <div className="section-head" style={{ marginTop: 22 }}>
                <h2 className="section-title">
                  {STATUS_META[st].label}{' '}
                  <span className="faint num" style={{ fontSize: 15 }}>{group.length}</span>
                </h2>
                <span className="faint" style={{ fontSize: 12.5 }}>{STATUS_META[st].hint}</span>
              </div>
              <div className="rep-list card">
                {group.map((p) => (
                  <RepSongRow
                    key={p.song.id}
                    p={p}
                    status={st}
                    presetId={s.instrumentPreset}
                    busy={busyId === p.song.id}
                    onOpen={() => nav(`/songs/${encodeURIComponent(p.song.id)}`, { state: { from: getReturnUrl() } })}
                    onOpenProgress={() => nav(`/songs/${encodeURIComponent(p.song.id)}?panel=progress`, { state: { from: getReturnUrl() } })}
                    onStatusChange={(next) => updateStatus(p.song.id, next)}
                    onRemove={() => removeFromRepertoire(p.song.id)}
                  />
                ))}
              </div>
            </div>
          )
        })
      ) : (
        <div className="rep-list card">
          {filtered.length === 0 ? (
            <div style={{ padding: 36, textAlign: 'center' }} className="muted">
              当前分类下暂无曲目。
            </div>
          ) : (
            filtered.map((p) => (
              <RepSongRow
                key={p.song.id}
                p={p}
                status={statusOf(p)}
                presetId={s.instrumentPreset}
                busy={busyId === p.song.id}
                onOpen={() => nav(`/songs/${encodeURIComponent(p.song.id)}`, { state: { from: getReturnUrl() } })}
                onOpenProgress={() => nav(`/songs/${encodeURIComponent(p.song.id)}?panel=progress`, { state: { from: getReturnUrl() } })}
                onStatusChange={(next) => updateStatus(p.song.id, next)}
                onRemove={() => removeFromRepertoire(p.song.id)}
              />
            ))
          )}
        </div>
      )}

      {/* Optional compact collapsible strip for recently tried unlisted songs */}
      {unlisted.length > 0 && (
        <div className="unlisted-wrap card" style={{ marginTop: 28 }}>
          <button className="unlisted-head" onClick={() => setShowUnlisted((v) => !v)}>
            {showUnlisted ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
            <span>最近试吹（未加入练曲）</span>
            <span className="faint num" style={{ fontSize: 12 }}>{unlisted.length} 首</span>
            <span className="spacer" />
            <span className="faint" style={{ fontSize: 12 }}>随手试吹不会自动弄脏练曲清单</span>
          </button>
          {showUnlisted && (
            <div className="unlisted-list">
              {unlisted.map((p) => (
                <div
                  key={p.song.id}
                  className="unlisted-row"
                  onClick={() => nav(`/songs/${encodeURIComponent(p.song.id)}`, { state: { from: getReturnUrl() } })}
                >
                  <Cover seed={p.song.file || p.song.id} hue={p.song.hue} size={34} title={p.song.title} coverUrl={p.song.coverUrl} radius={8} />
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="ellipsis" style={{ fontWeight: 500, fontSize: 13.5 }}>{p.song.title}</div>
                    <div className="faint ellipsis" style={{ fontSize: 12 }}>
                      {p.song.artist} · 试吹 {p.sessions} 次
                      {p.lastDaysAgo != null ? ` · ${dateLabel(p.lastDaysAgo)}` : ''}
                    </div>
                  </div>
                  <button
                    className="btn sm ghost"
                    disabled={busyId === p.song.id}
                    onClick={(e) => {
                      e.stopPropagation()
                      addUnlistedToRepertoire(p.song.id)
                    }}
                  >
                    <Plus size={13} />加入练曲
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function RepSongRow({
  p,
  status,
  presetId,
  busy,
  onOpen,
  onOpenProgress,
  onStatusChange,
  onRemove,
}: {
  p: SongProgressDTO
  status: RepertoireStatus
  presetId: string
  busy: boolean
  onOpen: () => void
  onOpenProgress: () => void
  onStatusChange: (s: RepertoireStatus) => void
  onRemove: () => void
}) {
  const isStale = Boolean(p.stale || (p.lastDaysAgo != null && p.lastDaysAgo > 14))
  return (
    <div className="rep-row-v2" onClick={onOpen}>
      <span className="cell-song">
        <Cover seed={p.song.file || p.song.id} hue={p.song.hue} size={46} title={p.song.title} coverUrl={p.song.coverUrl} radius={10} />
        <span style={{ minWidth: 0 }}>
          <span className="title ellipsis">
            {p.song.title}
            {isStale && (
              <span className="stale-badge" title={`上次练习在 ${p.lastDaysAgo} 天前`}>
                <Clock size={10} />久未温习 ({p.lastDaysAgo}天)
              </span>
            )}
          </span>
          <span className="sub ellipsis">
            {p.song.artist} · {writtenKey(p.song, presetId)} · <span className="num">{Math.round(p.song.bpm || 0)} BPM</span>
          </span>
        </span>
      </span>

      <div className="rep-status-seg" onClick={(e) => e.stopPropagation()}>
        {(['queued', 'learning', 'mastered'] as RepertoireStatus[]).map((st) => (
          <button
            key={st}
            className={`rep-st-btn ${status === st ? `on st-${st}` : ''}`}
            disabled={busy}
            onClick={() => status !== st && onStatusChange(st)}
          >
            {STATUS_META[st].label}
          </button>
        ))}
      </div>

      <div className="rep-progress-cell" onClick={(e) => { e.stopPropagation(); onOpenProgress() }} title="打开本曲进度抽屉">
        {p.sessions > 0 ? (
          <>
            <span className="num" style={{ fontSize: 13 }}>
              {p.best ? `最佳 ${Math.round(p.best.acc)}% @ ${p.best.tempo}%` : `${p.sessions} 次练习`}
            </span>
            <span className="faint num" style={{ fontSize: 11.5 }}>
              {p.lastDaysAgo != null ? dateLabel(p.lastDaysAgo) : '—'} · {Math.round(p.totalMinutes)} 分钟
              {p.bottleneck ? ` · 短板 ${p.bottleneck}` : ''}
            </span>
          </>
        ) : (
          <span className="faint" style={{ fontSize: 12 }}>尚未练习 · 点击直达乐谱</span>
        )}
      </div>

      <div className="row" style={{ gap: 6, justifyContent: 'flex-end' }} onClick={(e) => e.stopPropagation()}>
        {p.sessions > 0 && (
          <button className="btn ghost sm" onClick={onOpenProgress} title="查看本曲进度">
            <BarChart3 size={13} />进度
          </button>
        )}
        <button className="btn sm primary" onClick={onOpen} title="打开乐谱">
          <Play size={12} fill="currentColor" />乐谱
        </button>
        <button
          className="star-btn on"
          title="移出我的练曲"
          disabled={busy}
          onClick={onRemove}
        >
          <Star size={14} fill="currentColor" />
        </button>
      </div>
    </div>
  )
}
