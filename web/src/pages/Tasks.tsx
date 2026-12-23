import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  ArrowUpToLine, CheckCircle2, ChevronLeft, ChevronRight, CircleSlash, Clock3,
  ListChecks, Loader2, Play, RefreshCw, RotateCcw, TriangleAlert, X,
} from 'lucide-react'
import { api } from '../api/client'
import { jobsBus, useJobs } from '../api/jobs'
import type { JobDTO, JobsResponse } from '../api/types'
import { Cover } from '../components/ui'
import { fmtTime } from '../lib/util'
import '../styles/tasks.css'

const filters = { all: '全部', active: '队列中', failed: '失败', cancelled: '已取消', done: '已完成' }
const icons = { running: Loader2, queued: Clock3, done: CheckCircle2, failed: TriangleAlert, cancelled: CircleSlash }
const labels = { running: '转谱中', queued: '排队中', done: '已完成', failed: '转谱失败', cancelled: '已取消' }
type Action = 'cancel' | 'retry' | 'prioritize'
const pageSize = 20
const titleOf = (job: JobDTO) => job.title || job.songTitle || job.songId

function timeLabel(seconds?: number | null) {
  if (!seconds) return '—'
  return new Date(seconds * 1000).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  })
}

export default function Tasks() {
  const [filter, setFilter] = useState<keyof typeof filters>('all')
  const [page, setPage] = useState(1)
  const [data, setData] = useState<JobsResponse>()
  const [busy, setBusy] = useState<number>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [target, setTarget] = useState<{ job: JobDTO; action: 'cancel' | 'retry' }>()
  const dialog = useRef<HTMLDialogElement>(null)
  const sequence = useRef(0)
  const offset = (page - 1) * pageSize
  const load = useCallback(async () => {
    const id = ++sequence.current
    try {
      const result = await api.listJobs({ status: filter, limit: pageSize, offset })
      if (id !== sequence.current) return
      setError('')
      if (!result.jobs.length && offset > 0) {
        setPage(Math.max(1, Math.ceil((result.total ?? 0) / pageSize)))
        return
      }
      setData(result)
    } catch (e) {
      if (id === sequence.current) setError(e instanceof Error ? e.message : '任务列表加载失败')
    }
  }, [filter, offset])

  const live = useJobs(() => { void load() })
  useEffect(() => {
    void load()
    const timer = window.setInterval(() => {
      if (!document.hidden) void load()
    }, live.connected ? 10000 : 3000)
    return () => { window.clearInterval(timer); sequence.current++ }
  }, [load, live.connected])
  useEffect(() => {
    if (target) dialog.current?.showModal()
  }, [target])
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 4200)
    return () => window.clearTimeout(timer)
  }, [notice])

  async function act(job: JobDTO, action: Action) {
    dialog.current?.close()
    setBusy(job.id)
    try {
      const result = await api.manageJob(job.id, action)
      setNotice(result.status === 'cancelling' ? '已请求取消，等待远端确认' :
        action === 'cancel' ? '任务已取消' : action === 'retry' ? '已重新加入转谱队列' : '已移到队首')
      if (action !== 'cancel') {
        setPage(1)
        setFilter('active')
      }
    } catch (e) {
      setNotice(e instanceof Error ? e.message : '操作失败，请重试')
    } finally {
      setBusy(undefined)
      void jobsBus.pollOnce()
      void load()
    }
  }

  const counts = data?.counts ?? {}
  const pages = Math.max(1, Math.ceil((data?.total ?? 0) / pageSize))
  const running = counts.running ?? 0
  const queued = counts.queued ?? 0
  const gpu = data?.gpuMode === 'disabled' ? '未启用' :
    !running && !queued ? '空闲' : data?.gpuOnline ? '已连接' : '等待连接'

  return (
    <div className="page fade-in tasks">
      <div className="page-head">
        <div>
          <h1 className="page-title">任务中心</h1>
          <div className="task-summary num">
            <span className={running ? 'task-live' : ''}>进行中 {running}</span>
            <span>排队 {queued}</span><span>GPU {gpu}</span>
          </div>
        </div>
        <button className="btn sm" onClick={() => { void load(); void jobsBus.pollOnce() }}>
          <RefreshCw size={14} />刷新
        </button>
      </div>
      <div className="task-filters" role="group" aria-label="筛选任务">
        {(Object.keys(filters) as (keyof typeof filters)[]).map(key => (
          <button key={key} aria-pressed={filter === key} onClick={() => { setFilter(key); setPage(1) }}>
            {filters[key]} <span className="num">{counts[key] ?? 0}</span>
          </button>
        ))}
      </div>
      {error && <div className="task-error" role="alert">{error}</div>}
      {notice && <div className="task-notice" role="status">{notice}</div>}
      <section className="card task-table" aria-label="转谱任务">
        <div className="task-grid task-heading">
          <span>曲目 / 时长</span><span>任务状态</span><span>提交时间</span><span>操作</span>
        </div>
        {!data || data.jobs.length === 0 ? (
          <div className="task-empty">
            <ListChecks size={34} strokeWidth={1.4} />
            <strong>{!data ? (error ? '暂时无法读取任务' : '正在加载…') : filter === 'active' ? '队列已清空' : '暂无相关任务'}</strong>
            <Link to="/library" className="btn sm">返回曲库</Link>
          </div>
        ) : data.jobs.map((job, index) => {
          const Icon = icons[job.status]
          const active = job.status === 'running'
          const waiting = job.status === 'queued'
          const cancelling = job.step === 'cancelling'
          const saving = active && job.step === 'postprocess'
          const position = offset + index + 1 - running
          const progress = Math.max(0, Math.min(100, Math.round(job.progress)))
          return (
            <article className={`task-grid task-row task-${job.status}`} key={job.id}>
              <div className="task-track">
                <Cover seed={job.songId} hue={job.hue ?? 32} size={44} radius={9} title={titleOf(job)}
                  coverUrl={job.hasCover ? `/media/${encodeURIComponent(job.songId)}/cover` : null} />
                <div>
                  <strong className="ellipsis" title={titleOf(job)}>{titleOf(job)}</strong>
                  <div className="task-meta"><span className="ellipsis">{job.artist || '未知艺人'}</span>
                    <span className="num">{job.duration ? fmtTime(job.duration) : '—'}</span>
                  </div>
                </div>
              </div>
              <div className="task-state">
                <div className="task-label">
                  <Icon size={14} className={active ? 'spin' : ''} />
                  {cancelling ? '取消中' : saving ? '写入中' : labels[job.status]}
                  {waiting && <span className="num">第 {position} 首</span>}
                  {active && !cancelling && <span className="num">{progress}%</span>}
                </div>
                {active && !cancelling && <progress max="100" value={progress} aria-label="转谱进度" />}
                {(active || (waiting && job.step === 'waiting_gpu')) && <small>{job.label}</small>}
                {job.status === 'failed' && job.error && <details><summary>查看原因</summary>{job.error}</details>}
              </div>
              <time className="task-time num" title={job.finishedAt ? '结束于 ' + timeLabel(job.finishedAt) : undefined}>
                {timeLabel(job.createdAt)}
              </time>
              <div className="task-actions">
                {waiting && position > 1 && (
                  <button className="btn sm ghost" disabled={!!busy} onClick={() => void act(job, 'prioritize')}>
                    <ArrowUpToLine size={14} />置顶
                  </button>
                )}
                {(waiting || active) && !cancelling && (
                  <button className="btn sm task-stop" disabled={!!busy || saving} title={saving ? '写入乐谱时无法取消' : '取消转谱'}
                    onClick={() => setTarget({ job, action: 'cancel' })}><X size={14} />取消</button>
                )}
                {(job.status === 'failed' || job.status === 'cancelled') && job.latest && (
                  <button className="btn sm" disabled={!!busy} onClick={() => setTarget({ job, action: 'retry' })}>
                    <RotateCcw size={13} />重新转谱
                  </button>
                )}
                {job.status === 'done' && job.playable && (
                  <Link className="btn sm ghost" to={`/songs/${encodeURIComponent(job.songId)}`} state={{ from: '/tasks' }}>
                    <Play size={13} />练习
                  </Link>
                )}
                {!job.latest && (job.status === 'cancelled' || job.status === 'failed') && <small>已有新任务</small>}
              </div>
            </article>
          )
        })}
      </section>
      {pages > 1 && <nav className="task-pager num" aria-label="任务分页">
        <button className="btn sm" disabled={page === 1} onClick={() => setPage(page - 1)}><ChevronLeft size={15} />上一页</button>
        {page} / {pages}
        <button className="btn sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>下一页<ChevronRight size={15} /></button>
      </nav>}
      <dialog className="task-confirm" ref={dialog} onClose={() => setTarget(undefined)} aria-labelledby="task-question">
        {target && <>
          <h2 id="task-question">{target.action === 'cancel' ? '取消这次转谱？' : '重新提交转谱？'}</h2>
          <strong>{titleOf(target.job)} · {fmtTime(target.job.duration || 0)}</strong>
          <p>{target.action === 'cancel' ? '保留原音频和已有乐谱。取消后可以在任务中心重新提交。' :
            '将新建一条转谱任务，运行后会消耗 GPU 额度。'}</p>
          <div className="task-actions">
            <button className="btn" onClick={() => dialog.current?.close()}>{target.action === 'cancel' ? '保留任务' : '返回'}</button>
            <button className="btn primary" onClick={() => void act(target.job, target.action)}>
              {target.action === 'cancel' ? '确认取消' : '确认提交'}
            </button>
          </div>
        </>}
      </dialog>
    </div>
  )
}
