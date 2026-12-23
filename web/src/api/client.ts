/** Typed REST API client for the Score Library ("Legato") FastAPI backend. */
import type {
  CreateSessionPayload,
  CreateSessionResponse,
  DeviceProfileDTO,
  HealthResponse,
  JobsResponse,
  RepertoireResponse,
  RepertoireStatus,
  ScanLibraryOptions,
  ScanLibraryResponse,
  ScoreModelDTO,
  SegmentsListParams,
  SegmentsResponse,
  SessionReportDTO,
  SessionsListResponse,
  SongDetailDTO,
  SongProgressDTO,
  SongsListParams,
  SongsListResponse,
  TimeMapDTO,
  TodayResponse,
  TranscriptionDTO,
} from './types'

export class ApiError extends Error {
  status: number
  detail: unknown
  constructor(status: number, message: string, detail?: unknown) {
    super(message)
    this.status = status
    this.detail = detail
  }
}

async function req<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...(init?.body && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  })
  if (!res.ok) {
    if (res.status === 401 && res.headers.get('X-Legato-Auth') === 'required') {
      const next = location.pathname + location.search + location.hash
      location.replace('/api/auth/login?next=' + encodeURIComponent(next))
    }
    let detail: unknown
    let msg = `${res.status} ${res.statusText}`
    try {
      detail = await res.json()
      if (detail && typeof detail === 'object' && 'detail' in detail) {
        msg = String((detail as { detail: unknown }).detail)
      }
    } catch {
      // ignore json parse failure
    }
    throw new ApiError(res.status, msg, detail)
  }
  if (res.status === 204) return undefined as T
  return (await res.json()) as T
}

function qs(params: Record<string, string | number | boolean | undefined | null | string[]>): string {
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue
    if (Array.isArray(v)) {
      if (v.length) sp.set(k, v.join(','))
    } else {
      sp.set(k, String(v))
    }
  }
  const s = sp.toString()
  return s ? `?${s}` : ''
}

export const api = {
  health: () => req<HealthResponse>('/api/health'),

  listSongs: (params?: SongsListParams, init?: RequestInit) =>
    req<SongsListResponse>(
      `/api/songs${qs((params ?? {}) as Record<string, string | number | boolean | undefined | null | string[]>)}`,
      init,
    ),

  scanLibrary: (opts?: ScanLibraryOptions) =>
    req<ScanLibraryResponse>('/api/songs/scan', {
      method: 'POST',
      body: JSON.stringify(
        opts ?? {
          enqueue: true,
          includeFull: true,
          recursive: true,
          fullRescan: true,
          requeueFailed: true,
        },
      ),
    }),

  uploadSong: (file: File) => {
    const fd = new FormData()
    fd.append('file', file)
    return req<{ id: string; title?: string; artist?: string; jobId?: number; song?: SongDetailDTO }>('/api/songs/upload', {
      method: 'POST',
      body: fd,
    })
  },

  getSong: (id: string) => req<SongDetailDTO>(`/api/songs/${encodeURIComponent(id)}`),

  getScore: (id: string, opts?: { transpose?: number; instrument?: string }) =>
    req<ScoreModelDTO>(
      `/api/songs/${encodeURIComponent(id)}/score${qs({
        format: 'json',
        transpose: opts?.transpose,
        instrument: opts?.instrument,
      })}`,
    ),

  getTimeMap: (id: string) => req<TimeMapDTO>(`/api/songs/${encodeURIComponent(id)}/timemap`),

  midiUrl: (id: string, opts?: { removeMelody?: boolean; steady?: boolean; transpose?: number }) =>
    `/api/songs/${encodeURIComponent(id)}/midi${qs({
      removeMelody: opts?.removeMelody ? 1 : 0,
      steady: opts?.steady ? 1 : undefined,
      transpose: opts?.transpose ? opts.transpose : undefined,
    })}`,

  getTranscription: (id: string) => req<TranscriptionDTO>(`/api/songs/${encodeURIComponent(id)}/transcription`),

  prioritizeSong: (id: string, stage?: 'full_pipeline' | 'score_fast' | 'full_stems') =>
    req<{ ok?: boolean; job?: unknown }>(`/api/songs/${encodeURIComponent(id)}/prioritize`, {
      method: 'POST',
      body: JSON.stringify(stage ? { stage } : {}),
    }),

  setSongRepertoire: (id: string, body: { inRepertoire: boolean; status?: RepertoireStatus }) =>
    req<{
      song?: SongDetailDTO
      inRepertoire: boolean
      repertoireStatus: RepertoireStatus
      repertoireAddedAt?: number | null
      queuedFullStemsJobId?: number | null
    }>(`/api/songs/${encodeURIComponent(id)}/repertoire`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  listSegments: (params?: SegmentsListParams, init?: RequestInit) =>
    req<SegmentsResponse>(
      `/api/segments${qs((params ?? {}) as Record<string, string | number | boolean | undefined | null | string[]>)}`,
      init,
    ),

  createSession: (payload: CreateSessionPayload) =>
    req<CreateSessionResponse>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  listSessions: (params?: { songId?: string; limit?: number }) =>
    req<SessionsListResponse>(`/api/sessions${qs(params ?? {})}`),

  getSession: (id: string | number) => req<SessionReportDTO>(`/api/sessions/${encodeURIComponent(String(id))}`),

  deleteSession: (id: string | number) =>
    req<{ deleted?: string; songId?: string; progress?: SongProgressDTO | null }>(`/api/sessions/${encodeURIComponent(String(id))}`, {
      method: 'DELETE',
    }),

  getRepertoire: () => req<RepertoireResponse>('/api/repertoire'),

  getSongRepertoire: (songId: string) => req<SongProgressDTO>(`/api/repertoire/${encodeURIComponent(songId)}`),

  getToday: () => req<TodayResponse>('/api/today'),

  listJobs: (params: { status?: string; offset?: number; limit?: number } = {}) =>
    req<JobsResponse>(`/api/jobs${qs(params)}`),
  manageJob: (id: number, action: 'cancel' | 'prioritize' | 'retry') =>
    req<{ jobId: number; status: string }>(`/api/jobs/${id}/${action}`, { method: 'POST' }),

  getSettings: () => req<Record<string, unknown>>('/api/settings'),

  putSettings: (patch: Record<string, unknown>) =>
    req<Record<string, unknown>>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  listDevices: () => req<{ devices: DeviceProfileDTO[] } | DeviceProfileDTO[]>('/api/devices'),

  createDevice: (profile: Omit<DeviceProfileDTO, 'id'>) =>
    req<DeviceProfileDTO>('/api/devices', {
      method: 'POST',
      body: JSON.stringify(profile),
    }),

  updateDevice: (id: string | number, profile: Partial<DeviceProfileDTO>) =>
    req<DeviceProfileDTO>(`/api/devices/${encodeURIComponent(String(id))}`, {
      method: 'PUT',
      body: JSON.stringify(profile),
    }),

  deleteDevice: (id: string | number) =>
    req<void>(`/api/devices/${encodeURIComponent(String(id))}`, {
      method: 'DELETE',
    }),
}
