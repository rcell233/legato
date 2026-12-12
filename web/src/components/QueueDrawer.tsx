import { useEffect } from 'react'
import { CloudOff, Loader2, X } from 'lucide-react'
import type { JobsState } from '../api/jobs'

/** 后台转谱队列：从侧栏状态卡打开的右侧抽屉，取代曲库页里常驻的大卡片。 */
export default function QueueDrawer({ open, jobs, onClose }: { open: boolean; jobs: JobsState; onClose: () => void }) {
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null
  const running = jobs.running
  const queued = jobs.jobs.filter((j) => j.status === 'queued')
  const gpuOnline = jobs.gpuOnline ?? jobs.workerAlive
  const gpuMode = jobs.gpuMode
  const statusText = gpuOnline
    ? gpuMode === 'remote'
      ? '远端 GPU 已连接'
      : '转谱服务运行中'
    : gpuMode === 'disabled'
      ? '纯 CPU 模式'
      : '远端 GPU 未连接'

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="progress-drawer card" onClick={(e) => e.stopPropagation()} aria-label="后台转谱队列">
        <div className="drawer-head">
          <div>
            <div className="eyebrow">后台转谱</div>
            <div className="num" style={{ fontSize: 13, marginTop: 2 }}>
              进行中 {running.length} · 排队 {jobs.queuedCount}
              <span className="faint"> · {statusText}</span>
            </div>
          </div>
          <button className="btn icon ghost sm" onClick={onClose} aria-label="关闭">
            <X size={15} />
          </button>
        </div>
        <div className="drawer-scroll">
          {!gpuOnline && (
            <div
              className="card"
              style={{
                padding: '10px 12px',
                marginBottom: 12,
                display: 'flex',
                alignItems: 'flex-start',
                gap: 8,
                fontSize: 12,
                lineHeight: 1.55,
              }}
              role="status"
            >
              <CloudOff size={14} style={{ flexShrink: 0, marginTop: 2, color: 'var(--text-3)' }} />
              <div>
                <div>
                  {gpuMode === 'disabled'
                    ? '当前为纯 CPU 模式（未启用远端 GPU），待转谱任务已排队（其余全部功能可正常使用）。'
                    : '远端 GPU 未连接，待转谱任务已排队（其余全部功能可正常使用）。'}
                </div>
                {jobs.gpuDetail && (
                  <div className="faint" style={{ marginTop: 3, fontSize: 11.5 }}>
                    {jobs.gpuDetail}
                  </div>
                )}
              </div>
            </div>
          )}

          {running.length === 0 && queued.length === 0 && <div className="faint" style={{ fontSize: 12.5 }}>当前没有转谱任务。</div>}

          {running.length > 0 && (
            <section className="qd-sec">
              <div className="qd-title">进行中</div>
              {running.map((j) => (
                <div key={j.id} className="qd-running">
                  <div className="qd-row">
                    <Loader2 size={13} className="spin" style={{ color: 'var(--accent)', flexShrink: 0 }} />
                    <span className="ellipsis qd-name">{j.songTitle || j.songId}</span>
                    <span className="num faint">{Math.round(j.progress || 0)}%</span>
                  </div>
                  <div className="faint ellipsis" style={{ fontSize: 11.5 }}>{j.label || '转谱 + 伴奏分离'}</div>
                  <div className="bar">
                    <i style={{ width: `${Math.max(4, Math.min(100, j.progress || 0))}%` }} />
                  </div>
                </div>
              ))}
            </section>
          )}

          {queued.length > 0 && (
            <section className="qd-sec">
              <div className="qd-title">
                排队中 <span className="faint num">（显示前 {queued.length} 首，共 {jobs.queuedCount} 首）</span>
              </div>
              <ol className="qd-list">
                {queued.map((j, i) => (
                  <li key={j.id} className="qd-row">
                    <span className="num faint qd-idx">{i + 1}</span>
                    <span className="ellipsis qd-name">{j.songTitle || j.songId}</span>
                  </li>
                ))}
              </ol>
            </section>
          )}
        </div>
      </aside>
    </div>
  )
}
