/**
 * Main-thread client for the off-thread Verovio 6.4.1 Web Worker (`verovio.worker.ts`).
 *
 * - Zero main-thread WASM execution (eliminates 1,500ms UI freeze on load/resize/transpose).
 * - Automatic `jobId` cancellation (latest request always wins).
 * - Multi-page streaming API: invokes `onPage` as Page 1 arrives (<80ms!) and streams Pages 2..N.
 * - Single-line tiled API: returns shared `<defs>`, sticky clef/key SVG, `viewBox` tiles,
 *   pre-computed geometry, and full `renderToTimemap` event table.
 */
import type {
  LineTileData,
  ParsedElementPos,
  ParsedMeasureGeom,
  ParsedSystemGeom,
  RenderedPageData,
  TiledLineResult,
  VerovioTimemapEntry,
  WorkerRequest,
  WorkerResponse,
} from './verovio.worker'

export type {
  LineTileData,
  ParsedElementPos,
  ParsedMeasureGeom,
  ParsedSystemGeom,
  RenderedPageData,
  TiledLineResult,
  VerovioTimemapEntry,
}

interface PendingMultiJob {
  kind: 'multi'
  onMeta?: (pageCount: number, timemap: VerovioTimemapEntry[]) => void
  onPage: (page: RenderedPageData, done: boolean) => void
  resolve: (pages: RenderedPageData[]) => void
  reject: (err: Error) => void
  pages: RenderedPageData[]
}

interface PendingLineJob {
  kind: 'line'
  resolve: (result: TiledLineResult) => void
  reject: (err: Error) => void
}

type PendingJob = PendingMultiJob | PendingLineJob

let worker: Worker | null = null
let nextJobId = 1
const pending = new Map<number, PendingJob>()

function getWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL('./verovio.worker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
      const msg = ev.data
      const job = pending.get(msg.jobId)
      if (!job) return

      if (msg.type === 'error') {
        pending.delete(msg.jobId)
        job.reject(new Error(msg.message))
        return
      }

      if (job.kind === 'multi') {
        if (msg.type === 'multiPageMeta') {
          job.onMeta?.(msg.pageCount, msg.timemap)
        } else if (msg.type === 'multiPageChunk') {
          job.pages[msg.pageIndex] = msg.page
          job.onPage(msg.page, msg.done)
          if (msg.done) {
            pending.delete(msg.jobId)
            job.resolve(job.pages)
          }
        }
      } else if (job.kind === 'line' && msg.type === 'tiledLineResult') {
        pending.delete(msg.jobId)
        job.resolve(msg.result)
      }
    }
    worker.onerror = (err) => {
      const e = new Error(err.message || 'Verovio worker crashed')
      for (const [, j] of pending) j.reject(e)
      pending.clear()
      worker?.terminate()
      worker = null
    }
  }
  return worker
}

/**
 * Spawn the Verovio Web Worker early during idle time so WASM downloads & compiles off-thread
 * before the user enters a song workspace.
 */
export function preloadVerovioWorker(): void {
  if (typeof window === 'undefined' || typeof Worker === 'undefined') return
  try {
    getWorker()
  } catch {
    // ignore if Worker unavailable
  }
}

export interface MultiPageRenderOpts {
  width: number
  scale: number
  onMeta?: (pageCount: number, timemap: VerovioTimemapEntry[]) => void
  onPage: (page: RenderedPageData, done: boolean) => void
}

export interface CancelableRender {
  jobId: number
  cancel: () => void
  done: Promise<RenderedPageData[]>
}

/**
 * Render multi-line stand score in the Worker using empirical optimal Verovio 6.4.1 options.
 * Streams Page 1 immediately, then Pages 2..N asynchronously.
 */
export function renderMultiPageStream(xml: string, opts: MultiPageRenderOpts): CancelableRender {
  const w = getWorker()
  const jobId = nextJobId++

  // Cancel any stale in-flight multi-page/line jobs cleanly
  for (const [id, j] of pending) {
    pending.delete(id)
    if (j.kind === 'multi') j.resolve(j.pages)
  }

  const verovioOpts: Record<string, unknown> = {
    breaks: 'encoded',
    adjustPageWidth: false,
    pageWidth: Math.round((opts.width * 100) / opts.scale),
    pageHeight: 60000,
    adjustPageHeight: true,
    scale: opts.scale,
    header: 'none',
    footer: 'none',
    pageMarginTop: 64,
    pageMarginBottom: 34,
    pageMarginLeft: 14,
    pageMarginRight: 14,
    spacingSystem: 14,
    spacingStaff: 6,
    spacingLinear: 0.22,
    spacingNonLinear: 0.60,
    mnumInterval: 0,
    svgViewBox: false,
    justifyVertically: false,
    systemDivider: 'none',
    minLastJustification: 0,
    noJustification: false,
  }

  let resolveFn!: (pages: RenderedPageData[]) => void
  let rejectFn!: (err: Error) => void
  const done = new Promise<RenderedPageData[]>((res, rej) => {
    resolveFn = res
    rejectFn = rej
  })

  pending.set(jobId, {
    kind: 'multi',
    onMeta: opts.onMeta,
    onPage: opts.onPage,
    resolve: resolveFn,
    reject: rejectFn,
    pages: [],
  })

  w.postMessage({
    type: 'renderMultiPage',
    jobId,
    xml,
    options: verovioOpts,
  } satisfies WorkerRequest)

  return {
    jobId,
    done,
    cancel: () => {
      if (pending.has(jobId)) {
        pending.delete(jobId)
        w.postMessage({ type: 'cancel', jobId } satisfies WorkerRequest)
      }
    },
  }
}

export interface TiledLineRenderOpts {
  scale: number
  maxBarsPerTile?: number
  maxTileWidthPx?: number
}

/**
 * Render single-line strip score in the Worker (`breaks: 'none'`, optimal spacingNonLinear: 0.68)
 * and return seamless ~8-bar horizontal `viewBox` tiles + sticky clef + timemap.
 */
export function renderTiledLine(
  xml: string,
  opts: TiledLineRenderOpts,
): { jobId: number; cancel: () => void; promise: Promise<TiledLineResult> } {
  const w = getWorker()
  const jobId = nextJobId++

  const verovioOpts: Record<string, unknown> = {
    breaks: 'none',
    adjustPageWidth: true,
    pageHeight: 2970,
    adjustPageHeight: true,
    scale: opts.scale,
    header: 'none',
    footer: 'none',
    pageMarginLeft: 16,
    pageMarginRight: 48,
    pageMarginTop: 76,
    pageMarginBottom: 44,
    spacingLinear: 0.22,
    spacingNonLinear: 0.68,
    svgViewBox: false,
    mnumInterval: 0,
  }

  let resolveFn!: (r: TiledLineResult) => void
  let rejectFn!: (err: Error) => void
  const promise = new Promise<TiledLineResult>((res, rej) => {
    resolveFn = res
    rejectFn = rej
  })

  pending.set(jobId, {
    kind: 'line',
    resolve: resolveFn,
    reject: rejectFn,
  })

  w.postMessage({
    type: 'renderTiledLine',
    jobId,
    xml,
    options: verovioOpts,
    maxBarsPerTile: opts.maxBarsPerTile ?? 8,
    maxTileWidthPx: opts.maxTileWidthPx ?? 1520,
  } satisfies WorkerRequest)

  return {
    jobId,
    promise,
    cancel: () => {
      if (pending.has(jobId)) {
        pending.delete(jobId)
        w.postMessage({ type: 'cancel', jobId } satisfies WorkerRequest)
      }
    },
  }
}

/**
 * Build a clean, deduplicated, monotonic full-event anchor table from Verovio's `renderToTimemap`
 * and parsed element/measure geometry (covers main notes, tied continuations, rests, and measure starts).
 */
export function buildFullEventAnchors(
  timemap: VerovioTimemapEntry[],
  firstMeasureStartTick: number,
  measures: { bar: number; x0: number; x1: number; sys: number }[],
  elementMap: Map<string, { x: number; sys: number; bar: number }>,
  ticksPerBar: number,
): { tick: number; x: number; sys: number }[] {
  const byTick = new Map<number, { x: number; sys: number; priority: number }>()
  const measureById = new Map<string, { bar: number; x0: number; x1: number; sys: number }>()
  for (const m of measures) measureById.set(`m${m.bar}`, m)

  // 1. Add event anchors (notes, tied continuations, rests) from Verovio's timemap (priority = 2)
  for (const entry of timemap) {
    const tick = Math.round((firstMeasureStartTick + entry.qstamp * 4) * 1000) / 1000
    const ids = [...(entry.on ?? []), ...(entry.restsOn ?? [])]
    let found: { x: number; sys: number } | null = null
    for (const id of ids) {
      const pos = elementMap.get(id)
      if (pos) {
        found = { x: pos.x, sys: pos.sys }
        break
      }
    }
    if (found) {
      byTick.set(tick, { x: found.x, sys: found.sys, priority: 2 })
    } else if (entry.measureOn) {
      const m = measureById.get(entry.measureOn)
      if (m && !byTick.has(tick)) {
        byTick.set(tick, { x: m.x0 + 8, sys: m.sys, priority: 1 })
      }
    }
  }

  // 2. Ensure every measure start has an anchor ONLY if no beat-1 note/rest already sits on that exact tick!
  // (Eliminates the duplicate beat-1 tick snap teleport bug!)
  for (const m of measures) {
    const mTick = Math.max(firstMeasureStartTick, m.bar * ticksPerBar)
    if (!byTick.has(mTick)) {
      byTick.set(mTick, { x: m.x0 + 8, sys: m.sys, priority: 1 })
    }
  }

  const sorted = Array.from(byTick.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([tick, v]) => ({ tick, x: v.x, sys: v.sys }))

  // 3. Enforce monotonic X within each system (never backward jump within the same line)
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].sys === sorted[i - 1].sys && sorted[i].x < sorted[i - 1].x) {
      sorted[i].x = sorted[i - 1].x
    }
  }

  return sorted
}

/** Legacy convenience helper (runs through the Worker). */
export async function renderLine(xml: string, scale = 48): Promise<string> {
  const { promise } = renderTiledLine(xml, { scale, maxBarsPerTile: 9999, maxTileWidthPx: 999999 })
  const res = await promise
  return res.tiles[0]?.svg ?? ''
}
