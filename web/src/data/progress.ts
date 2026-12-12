/** Practice progress constants, stage definitions, and pure formatting helpers (see docs/11). */
import type { NextStepDTO, SecProgressDTO, SongProgressDTO, Stage } from '../api/types'

export type { Stage, SecProgressDTO as SecProgress, SongProgressDTO as SongProgress, NextStepDTO as NextStep }

export const TEMPO_LEVELS = [60, 70, 80, 90, 100, 110]
export const CLEAR = 85

export const STAGES: { id: Stage; name: string; desc: string }[] = [
  { id: 'intro', name: '初识', desc: '听过、试吹过' },
  { id: 'sectional', name: '分段练习', desc: '有段落达标' },
  { id: 'through', name: '整曲贯通', desc: '所有段落达标' },
  { id: 'tempo', name: '原速', desc: '所有段落 100% 速度达标' },
  { id: 'full', name: '完整演奏', desc: '原速一遍吹完整曲' },
  { id: 'mastered', name: '掌握', desc: '无引导、脱谱' },
]

export const stageIndex = (s: Stage) => {
  const idx = STAGES.findIndex((x) => x.id === s)
  return idx >= 0 ? idx : 0
}

export function dateLabel(daysAgo: number) {
  if (daysAgo === 0) return '今天'
  if (daysAgo === 1) return '昨天'
  const d = new Date()
  d.setDate(d.getDate() - daysAgo)
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`
}

export function computeNextSteps(p: SongProgressDTO): NextStepDTO[] {
  if (p.nextSteps && p.nextSteps.length > 0) return p.nextSteps
  const out: NextStepDTO[] = []
  const secs = p.keys?.[0]?.sections ?? []
  const maxOf = (s: SecProgressDTO) => {
    let m = -1
    s.cells.forEach((c, i) => {
      if (c && c.acc >= CLEAR) m = i
    })
    return m
  }
  const ranked = secs.map((s) => ({ s, m: maxOf(s) })).sort((a, b) => a.m - b.m)
  for (const { s, m } of ranked.slice(0, 2)) {
    if (m >= TEMPO_LEVELS.indexOf(100)) continue
    const next = TEMPO_LEVELS[Math.min(TEMPO_LEVELS.length - 1, m + 1)]
    const near = s.cells[m + 1]
    out.push({
      title: `${s.label} · 目标 ${next}% 速度`,
      detail: near
        ? `该速度最佳 ${Math.round(near.acc)}%，还差 ${Math.max(1, Math.round(CLEAR - near.acc))} 分达标`
        : m < 0
          ? '尚未达标，从 60% 开始分段练'
          : `已在 ${TEMPO_LEVELS[m]}% 达标，升一档`,
      tempo: next,
      section: s.label,
      bar0: s.bar0,
      bar1: s.bar0 + s.bars,
    })
  }
  if (p.stage === 'tempo') out.unshift({ title: '原速整曲贯通一遍', detail: '所有段落都已原速达标，挑战一遍吹完整首', tempo: 100 })
  if (p.reviewDue) out.unshift({ title: '复习整曲', detail: `上次练习在 ${p.lastDaysAgo} 天前，保持手感`, tempo: 100 })
  if (p.stage === 'mastered' && !out.length) {
    out.push({ title: '挑战 110% 速度或换调', detail: '已掌握原调原速，可尝试 −2 半音或更快速度', tempo: 110 })
  }
  return out.slice(0, 3)
}
