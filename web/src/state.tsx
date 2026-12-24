import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { api } from './api/client'
import { acousticById, initialInput, inputKey, readInput, type InputPreferences } from './input/preferences'
import { canReconnectMidi } from './midi/MidiInputManager'
import type { ContinuePracticeDTO, SongCounts } from './api/types'
import {
  DEFAULT_INSTRUMENT_PRESET,
  presetById,
  type InstrumentPresetId,
} from './lib/instruments'

export type { InstrumentPresetId }

export interface Settings {
  theme: 'dark' | 'light'
  instrumentPreset: InstrumentPresetId
  ewiSoftTranspose: boolean
  allowOctaveError: boolean
  defaultScoreView: 'page' | 'line'
  perSongOctave: Record<string, -12 | 0 | 12>
  // Legacy / compatibility fields
  instrumentMode: 'auto' | 'manual'
  instrument: string
  allowTranspose: boolean
  strictness: 'relaxed' | 'standard' | 'strict'
  breathCC: string
  inputTranspose: number
  latencyMs: number
  monitorSynth: boolean
  monitorPatch: string
  device: string
  libraryPath: string
  wslPath: string
  dataDir?: string
  autoTranscribe?: boolean
  stemFormat?: 'flac' | 'opus'
  dailyGoalMinutes?: number
}

const DEFAULTS: Settings = {
  theme: 'dark',
  instrumentPreset: DEFAULT_INSTRUMENT_PRESET,
  ewiSoftTranspose: false,
  allowOctaveError: true,
  defaultScoreView: 'page',
  perSongOctave: {},
  instrumentMode: 'manual',
  instrument: 'concert',
  allowTranspose: true,
  strictness: 'standard',
  breathCC: 'CC2',
  inputTranspose: 0,
  latencyMs: 38,
  monitorSynth: true,
  monitorPatch: 'Tenor Sax · Breath',
  device: '',
  libraryPath: '',
  wslPath: './music',
  dataDir: './data',
  autoTranscribe: true,
  stemFormat: 'flac',
  dailyGoalMinutes: 30,
}

export interface NavSummary {
  authEnabled?: boolean
  counts: SongCounts
  repertoireCount: number
  practicedCount: number
  staleCount: number
  continueItem: ContinuePracticeDTO | null
  firstReadySongId: string | null
  latestSessionId: string | number | null
  workerAlive: boolean
  gpuMode?: 'remote' | 'local' | 'disabled'
  gpuOnline?: boolean
  gpuDetail?: string | null
  midiConnectedName: string | null
}

const DEFAULT_SUMMARY: NavSummary = {
  counts: { total: 0, ready: 0, scoreReady: 0, fullReady: 0, processing: 0, queued: 0, failed: 0 },
  repertoireCount: 0,
  practicedCount: 0,
  staleCount: 0,
  continueItem: null,
  firstReadySongId: null,
  latestSessionId: null,
  workerAlive: false,
  midiConnectedName: null,
}

interface SettingsCtx {
  s: Settings
  input: InputPreferences
  setInput: (patch: Partial<InputPreferences>) => void
  micLive: boolean
  setMicLive: (live: boolean) => void
  set: (p: Partial<Settings>) => void
  setSongOctave: (songId: string, octave: -12 | 0 | 12) => void
  summary: NavSummary
  refreshSummary: () => Promise<void>
  setMidiConnectedName: (name: string | null) => void
}

const Ctx = createContext<SettingsCtx>({
  s: DEFAULTS,
  input: initialInput,
  setInput: () => {},
  micLive: false,
  setMicLive: () => {},
  set: () => {},
  setSongOctave: () => {},
  summary: DEFAULT_SUMMARY,
  refreshSummary: async () => {},
  setMidiConnectedName: () => {},
})

function normalizeSettings(raw: Partial<Settings>): Settings {
  const merged: Settings = { ...DEFAULTS, ...raw }
  merged.instrumentPreset = presetById(merged.instrumentPreset).id
  // Hardware EWI handles its own transposition; never apply software MIDI pitch shifts
  merged.ewiSoftTranspose = false
  merged.inputTranspose = 0
  if (!merged.perSongOctave || typeof merged.perSongOctave !== 'object') {
    merged.perSongOctave = {}
  }
  if (merged.defaultScoreView !== 'page' && merged.defaultScoreView !== 'line') {
    merged.defaultScoreView = 'page'
  }
  return merged
}

export function SettingsProvider({ children }: { children: ReactNode }) {
  // Browser-specific capture preferences never enter the shared settings API.
  const [input, updateInput] = useState(readInput)
  const [micLive, setMicLive] = useState(false)
  const setInput = useCallback((patch: Partial<InputPreferences>) => {
    updateInput(prev => ({ ...prev, ...patch }))
  }, [])
  useEffect(() => {
    try { localStorage.setItem(inputKey, JSON.stringify(input)) } catch { /* private browsing */ }
  }, [input])
  const [s, setS] = useState<Settings>(() => {
    try {
      return normalizeSettings(JSON.parse(localStorage.getItem('legato.settings') || '{}'))
    } catch {
      return DEFAULTS
    }
  })
  const [summary, setSummary] = useState<NavSummary>(DEFAULT_SUMMARY)
  const saveTimer = useRef<number | null>(null)

  useEffect(() => {
    localStorage.setItem('legato.settings', JSON.stringify(s))
    document.documentElement.dataset.theme = s.theme
  }, [s])

  // Load persisted settings from backend on startup
  useEffect(() => {
    let alive = true
    api
      .getSettings()
      .then((remote) => {
        if (!alive || !remote || typeof remote !== 'object') return
        setS((prev) => normalizeSettings({ ...prev, ...(remote as Partial<Settings>) }))
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  const set = useCallback((p: Partial<Settings>) => {
    setS((prev) => {
      const next = normalizeSettings({ ...prev, ...p })
      if (saveTimer.current != null) window.clearTimeout(saveTimer.current)
      saveTimer.current = window.setTimeout(() => {
        api.putSettings(next as unknown as Record<string, unknown>).catch(() => {})
      }, 250)
      return next
    })
  }, [])

  const setSongOctave = useCallback((songId: string, octave: -12 | 0 | 12) => {
    setS((prev) => {
      const nextMap = { ...(prev.perSongOctave || {}), [songId]: octave }
      const next = { ...prev, perSongOctave: nextMap }
      if (saveTimer.current != null) window.clearTimeout(saveTimer.current)
      saveTimer.current = window.setTimeout(() => {
        api.putSettings({ perSongOctave: nextMap }).catch(() => {})
      }, 250)
      return next
    })
  }, [])

  const refreshSummary = useCallback(async () => {
    try {
      const [songsRes, healthRes, repRes] = await Promise.all([
        api.listSongs({ page: 1, pageSize: 1, status: 'ready' }).catch(() => null),
        api.health().catch(() => null),
        api.getRepertoire().catch(() => null),
      ])
      const songs = songsRes?.songs ?? []
      const readySong = songs.find((x) => x.status === 'ready' || x.hasScore) ?? songs[0]
      const latestSessionId =
        repRes?.continueItem?.latestSessionId ??
        repRes?.items?.[0]?.latestSessionId ??
        null
      setSummary((prev) => {
        const counts: SongCounts =
          songsRes?.counts ??
          (healthRes
            ? {
                ...prev.counts,
                total: healthRes.songsTotal,
                scoreReady: healthRes.scoreReady,
                fullReady: healthRes.fullReady,
                ready: healthRes.fullReady,
              }
            : prev.counts)
        return {
          ...prev,
          counts,
          repertoireCount:
            repRes?.stats?.repertoireCount ??
            (repRes?.repertoire ? repRes.repertoire.length : prev.repertoireCount),
          practicedCount: repRes?.stats?.practicedSongs ?? prev.practicedCount,
          staleCount: repRes?.staleSongs?.length ?? 0,
          continueItem: repRes?.continueItem ?? null,
          firstReadySongId: songsRes ? (readySong?.id ?? null) : prev.firstReadySongId,
          latestSessionId: latestSessionId ?? prev.latestSessionId,
          workerAlive: Boolean(healthRes?.workerAlive),
          authEnabled: healthRes?.authEnabled ?? prev.authEnabled,
          gpuMode: healthRes?.gpuMode ?? prev.gpuMode,
          gpuOnline: healthRes?.gpuOnline ?? (healthRes ? Boolean(healthRes.workerAlive) : prev.gpuOnline),
          gpuDetail: healthRes?.gpuDetail ?? null,
        }
      })
      if (healthRes) {
        setS((prev) => ({
          ...prev,
          wslPath: healthRes.musicDir || prev.wslPath,
          dataDir: healthRes.dataDir || prev.dataDir,
        }))
      }
    } catch {
      // ignore offline startup error
    }
  }, [])

  useEffect(() => {
    refreshSummary()
  }, [refreshSummary])

  // Lightweight Web MIDI presence check for Sidebar indicator
  useEffect(() => {
    if (input.mode !== 'midi') return
    if (typeof navigator === 'undefined' || !('requestMIDIAccess' in navigator)) return
    if (typeof window !== 'undefined' && !window.isSecureContext) return
    let access: MIDIAccess | null = null
    const update = () => {
      if (!access) return
      const inputs = Array.from(access.inputs.values()).filter((i) => i.state === 'connected')
      setSummary((prev) => ({ ...prev, midiConnectedName: inputs[0]?.name ?? null }))
    }
    let cancelled = false
    canReconnectMidi()
      .then(ok => ok && !cancelled ? navigator.requestMIDIAccess({ sysex: false }) : null)
      .then((a) => {
        if (!a || cancelled) return
        access = a
        update()
        a.addEventListener('statechange', update)
      })
      .catch(() => {})
    return () => {
      cancelled = true
      access?.removeEventListener('statechange', update)
    }
  }, [input.mode])

  const setMidiConnectedName = useCallback((name: string | null) => {
    setSummary((prev) => ({ ...prev, midiConnectedName: name }))
  }, [])

  const acoustic = input.mode === 'mic' ? acousticById(input.instrument) : undefined
  const effective = acoustic ? { ...s, instrumentPreset: acoustic.preset, instrument: acoustic.preset } : s
  return (
    <Ctx.Provider value={{ s: effective, set, setSongOctave, summary, refreshSummary, setMidiConnectedName, input, setInput, micLive, setMicLive }}>
      {children}
    </Ctx.Provider>
  )
}

export const useSettings = () => useContext(Ctx)
