import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Clock, ExternalLink, Star, X } from 'lucide-react'
import { api } from '../api/client'
import type { RepertoireStatus, SessionReportDTO, SessionSummaryDTO, SongDetailDTO, SongProgressDTO } from '../api/types'
import { dateLabel } from '../data/progress'
import { ProgressMatrix } from './progress'
import { SessionDebriefBody } from '../pages/Report'
import { fmtTime } from '../lib/util'

const STATUS_LABEL: Record<RepertoireStatus, string> = {
  queued: '想练',
  learning: '练习中',
  mastered: '已拿下',
}

export interface ProgressDrawerProps {
  open: boolean
  song: SongDetailDTO
  progress: SongProgressDTO | null
  initialSessionId?: string | number | null
  onClose: () => void
  onDrillInPlace: (bar0: number, bar1: number, tempoPct: number) => void
  onToggleRepertoire: (inRep: boolean, status?: RepertoireStatus) => Promise<void>
}

export default function ProgressDrawer({
  open,
  song,
  progress,
  initialSessionId,
  onClose,
  onDrillInPlace,
  onToggleRepertoire,
}: ProgressDrawerProps) {
  const [sessions, setSessions] = useState<SessionSummaryDTO[]>([])
  const [selectedId, setSelectedId] = useState<string | number | null>(initialSessionId ?? null)
  const [report, setReport] = useState<SessionReportDTO | null>(null)
  const [loadingReport, setLoadingReport] = useState(false)
  const [busyStatus, setBusyStatus] = useState(false)

  useEffect(() => {
    if (!open) return
    let alive = true
    api
      .listSessions({ songId: song.id, limit: 20 })
      .then((res) => {
        if (!alive) return
        const list = res.sessions ?? []
        setSessions(list)
        if (!selectedId) {
          const target = initialSessionId ?? progress?.latestSessionId ?? list[0]?.id ?? null
          if (target != null) setSelectedId(target)
        }
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [open, song.id, initialSessionId, progress?.latestSessionId, selectedId])

  useEffect(() => {
    if (initialSessionId != null) {
      setSelectedId(initialSessionId)
    }
  }, [initialSessionId])

  useEffect(() => {
    if (!open || selectedId == null) {
      setReport(null)
      return
    }
    let alive = true
    setLoadingReport(true)
    api
      .getSession(selectedId)
      .then((res) => {
        if (!alive) return
        setReport(res)
      })
      .catch(() => {
        if (!alive) return
        setReport(null)
      })
      .finally(() => {
        if (alive) setLoadingReport(false)
      })
    return () => {
      alive = false
    }
  }, [open, selectedId])

  if (!open) return null

  const inRep = Boolean(song.inRepertoire)
  const repStatus: RepertoireStatus = song.repertoireStatus || 'queued'
  const matrixSections = progress?.keys?.[0]?.sections ?? []

  const changeStatus = async (next: RepertoireStatus) => {
    setBusyStatus(true)
    try {
      await onToggleRepertoire(true, next)
    } finally {
      setBusyStatus(false)
    }
  }

  return (
    <div className="drawer-backdrop workspace-drawer-backdrop" onClick={onClose}>
      <aside
        className="progress-drawer card"
        onClick={(e) => e.stopPropagation()}
        aria-label="本曲进度与复盘"
      >
        <div className="drawer-head">
          <div style={{ minWidth: 0 }}>
            <div className="eyebrow">本曲进度 & 复盘</div>
            <h2 className="display ellipsis" style={{ fontSize: 20, margin: '3px 0 0', fontWeight: 400 }}>
              {song.title}
            </h2>
          </div>
          <button className="btn icon ghost sm" onClick={onClose} aria-label="关闭抽屉">
            <X size={16} />
          </button>
        </div>

        <div className="drawer-scroll">
          {/* Repertoire status quick control */}
          <div className="drawer-card">
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
              <span className="eyebrow">练曲清单状态</span>
              {inRep ? (
                <button
                  className="btn ghost sm"
                  style={{ height: 24, fontSize: 11.5 }}
                  disabled={busyStatus}
                  onClick={() => onToggleRepertoire(false)}
                >
                  <Star size={12} fill="currentColor" style={{ color: 'var(--accent)' }} />移出练曲
                </button>
              ) : (
                <button
                  className="btn sm primary"
                  style={{ height: 26, fontSize: 11.5 }}
                  disabled={busyStatus}
                  onClick={() => onToggleRepertoire(true, 'learning')}
                >
                  <Star size={12} />加入我的练曲
                </button>
              )}
            </div>
            {inRep && (
              <div className="rep-status-seg full">
                {(['queued', 'learning', 'mastered'] as RepertoireStatus[]).map((st) => (
                  <button
                    key={st}
                    className={`rep-st-btn ${repStatus === st ? `on st-${st}` : ''}`}
                    disabled={busyStatus}
                    onClick={() => repStatus !== st && changeStatus(st)}
                  >
                    {STATUS_LABEL[st]}
                  </button>
                ))}
              </div>
            )}
            {progress && progress.sessions > 0 && (
              <div className="row faint num" style={{ fontSize: 12, marginTop: 10, gap: 12 }}>
                <span><Clock size={12} style={{ verticalAlign: -2 }} /> 累计 {Math.round(progress.totalMinutes)} 分钟</span>
                <span>· {progress.sessions} 次有效练习</span>
                {progress.lastDaysAgo != null && <span>· {dateLabel(progress.lastDaysAgo)}</span>}
              </div>
            )}
          </div>

          {/* Latest / Selected Session Debrief */}
          {loadingReport ? (
            <div className="drawer-card" style={{ padding: 28 }}>
              <div className="practice-loading"><span className="shimmer" />加载复盘…</div>
            </div>
          ) : report ? (
            <div className="drawer-card">
              <SessionDebriefBody
                detail={report}
                onDrill={(b0, b1, tempo) => {
                  onDrillInPlace(b0, b1, tempo)
                  onClose()
                }}
              />
            </div>
          ) : (
            <div className="drawer-card faint" style={{ fontSize: 12.5, lineHeight: 1.6 }}>
              从右上角「演奏输入」开启麦克风或连接 MIDI。完成有效练习后可以查看逐小节反馈。手动打卡只记录时长。
            </div>
          )}

          {/* Section x Tempo Matrix (in-place drill!) */}
          {matrixSections.length > 0 && (
            <div className="drawer-card">
              <div className="row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
                <span className="eyebrow">段落 × 速度进度</span>
                <span className="faint" style={{ fontSize: 11 }}>点击圆点原地循环</span>
              </div>
              <ProgressMatrix
                sections={matrixSections}
                onPick={(sec, tempo) => {
                  onDrillInPlace(sec.bar0, sec.bar0 + sec.bars, tempo)
                  onClose()
                }}
              />
            </div>
          )}

          {/* Recent sessions for this song */}
          {sessions.length > 0 && (
            <div className="drawer-card">
              <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
                <span className="eyebrow">本曲最近记录</span>
                <Link to="/repertoire/history" className="faint row" style={{ fontSize: 11.5, gap: 4 }}>
                  全部记录 <ExternalLink size={11} />
                </Link>
              </div>
              <div className="drawer-hist">
                {sessions.slice(0, 8).map((ses) => {
                  const isAcoustic = Boolean(ses.isAcoustic || ses.accuracy == null)
                  const accPct = ses.accuracy != null ? Math.round(ses.accuracy > 1 ? ses.accuracy : ses.accuracy * 100) : null
                  return (
                    <button
                      key={ses.id}
                      className={`drawer-hist-row ${String(selectedId) === String(ses.id) ? 'on' : ''}`}
                      onClick={() => setSelectedId(ses.id)}
                    >
                      <span className="ellipsis" style={{ textAlign: 'left' }}>
                        {ses.inputKind === 'mic' ? '麦克风 · ' : ses.inputKind === 'midi' ? 'MIDI · ' : ''}
                        {ses.sectionLabel || `第 ${(ses.barStart ?? 0) + 1}–${ses.barEnd ?? 1} 小节`}
                      </span>
                      <span className="faint num" style={{ fontSize: 11.5 }}>{ses.tempoPct}%</span>
                      <span className="num" style={{ fontWeight: 600, color: isAcoustic ? 'var(--accent)' : (accPct ?? 0) >= 85 ? 'var(--good)' : 'var(--text)' }}>
                        {isAcoustic ? '打卡' : `${accPct}%`}
                      </span>
                      <span className="faint num" style={{ fontSize: 11 }}>{fmtTime(ses.durationSec || 0)}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      </aside>
    </div>
  )
}
