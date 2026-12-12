import { useCallback, useState } from 'react'
import { NavLink, useLocation, useNavigate } from 'react-router-dom'
import { BookMarked, ChevronRight, Gauge, Library, Loader2, Moon, Play, Settings2, Sun, Wind } from 'lucide-react'
import { useSettings } from '../state'
import { useJobs } from '../api/jobs'
import { Cover } from './ui'
import QueueDrawer from './QueueDrawer'

export default function Sidebar() {
  const { s, set, summary } = useSettings()
  const { pathname, search } = useLocation()
  const nav = useNavigate()
  const jobs = useJobs()
  const queued = jobs.queuedCount + jobs.running.length
  const [queueOpen, setQueueOpen] = useState(false)
  const closeQueue = useCallback(() => setQueueOpen(false), [])
  const cont = summary.continueItem?.song ? summary.continueItem : null

  const openContinue = () => {
    if (!cont) return
    const hasRange = cont.bar0 != null && cont.bar1 != null && cont.bar1 > cont.bar0
    const qs = hasRange
      ? `?mode=drill&bar0=${cont.bar0}&bar1=${cont.bar1}&loop=1&tempo=${cont.currentTempo || 80}`
      : ''
    nav(`/songs/${encodeURIComponent(cont.song.id)}${qs}`, { state: { from: `${pathname}${search}` } })
  }

  const isRouteActive = (prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`)

  return (
    <aside className="sidebar">
      <div className="brand">
        <div className="brand-mark"><Wind size={16} strokeWidth={2.2} /></div>
        <div>
          <div className="brand-name">Legato</div>
          <div className="brand-cn">连音 · 陪练</div>
        </div>
      </div>

      <nav className="nav-group" aria-label="主导航">
        <NavLink
          to="/library"
          className={`nav-item ${isRouteActive('/library') ? 'active' : ''}`}
          title="曲库"
        >
          <Library size={17} strokeWidth={1.7} />
          <span>曲库</span>
          {summary.counts.total > 0 && <span className="badge num">{summary.counts.total}</span>}
        </NavLink>

        <NavLink
          to="/repertoire"
          className={`nav-item ${isRouteActive('/repertoire') ? 'active' : ''}`}
          title="练曲"
        >
          <BookMarked size={17} strokeWidth={1.7} />
          <span>练曲</span>
          {summary.repertoireCount > 0 && <span className="badge num">{summary.repertoireCount}</span>}
        </NavLink>
      </nav>

      {cont && (
        <button type="button" className="side-continue" onClick={openContinue} title="继续上次练习">
          <span className="side-continue-label">
            <Play size={10} fill="currentColor" />继续上次练习
          </span>
          <span className="side-continue-body">
            <Cover seed={cont.song.file || cont.song.id} hue={cont.song.hue} size={32} radius={7} title={cont.song.title} coverUrl={cont.song.coverUrl} />
            <span className="side-continue-text">
              <span className="ellipsis side-continue-title">{cont.song.title}</span>
              <span className="ellipsis faint num side-continue-meta">
                {cont.sectionLabel ? `${cont.sectionLabel} · ` : ''}
                {cont.currentTempo ? `${cont.currentTempo}% 速度` : '上次练习'}
                {cont.bestAcc != null ? ` · ${Math.round(cont.bestAcc)}%` : ''}
              </span>
            </span>
          </span>
        </button>
      )}

      <div className="sidebar-bottom">
        <div className="nav-label">系统</div>
        <NavLink
          to="/calibration"
          className={`nav-item ${isRouteActive('/calibration') ? 'active' : ''}`}
          title="音频延迟校准"
        >
          <Gauge size={17} strokeWidth={1.7} />
          <span>延迟校准</span>
          <span className="badge num">{s.latencyMs}ms</span>
        </NavLink>
        <NavLink
          to="/settings"
          className={`nav-item ${isRouteActive('/settings') ? 'active' : ''}`}
          title="设置"
        >
          <Settings2 size={17} strokeWidth={1.7} />
          <span>设置</span>
        </NavLink>

        <div className="sidebar-foot">
          <div className="row" style={{ gap: 8 }}>
            <span
              className="dot"
              style={{
                color: summary.midiConnectedName ? 'var(--good)' : 'var(--text-3)',
                animation: summary.midiConnectedName ? 'pulse 2s infinite' : undefined,
              }}
            />
            <span className="ellipsis" style={{ fontSize: 12 }}>
              {summary.midiConnectedName ? summary.midiConnectedName : '未连接 MIDI'}
            </span>
          </div>
          {queued > 0 && (
            <button type="button" className="side-queue" onClick={() => setQueueOpen(true)} title="查看后台转谱队列">
              <Loader2 size={12} className={jobs.running.length > 0 ? 'spin' : ''} />
              <span className="num">后台转谱 {queued}</span>
              <span className="faint">
                · {(jobs.gpuOnline ?? (jobs.workerAlive || summary.workerAlive)) ? '运行中' : '已排队'}
              </span>
              <ChevronRight size={12} className="side-queue-chev" />
            </button>
          )}
          <button
            className="btn ghost sm theme-toggle-btn"
            onClick={() => set({ theme: s.theme === 'dark' ? 'light' : 'dark' })}
          >
            {s.theme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
            <span>{s.theme === 'dark' ? '暖纸浅色' : '深夜墨色'}</span>
          </button>
        </div>
      </div>
      <QueueDrawer open={queueOpen} jobs={jobs} onClose={closeQueue} />
    </aside>
  )
}
