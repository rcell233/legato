import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useSettings } from '../state'
import { Microphone } from './Microphone'

// The page owns the session, not the popover. Closing the popover keeps the
// instrument usable; leaving the page always releases it, even during a prompt.
export function useMicrophone(
  context: () => AudioContext,
  onEdge?: Microphone['onEdge'],
  onStop?: () => void,
  scope = '',
) {
  const { input, setMicLive } = useSettings()
  const [mic] = useState(() => new Microphone())
  const status = useSyncExternalStore(mic.subscribe, mic.getStatus)
  const current = useRef({ context, input, onEdge, onStop })
  useLayoutEffect(() => {
    current.current = { context, input, onEdge, onStop }
  })

  useLayoutEffect(() => {
    mic.onEdge = (edge, ctx) => current.current.onEdge?.(edge, ctx)
    mic.onStop = () => current.current.onStop?.()
    const stop = () => {
      const state = mic.getStatus().phase
      if (state === 'live' || state === 'requesting') mic.stop('页面已转到后台，拾音已停止。请重新开启。')
    }
    const visibility = () => { if (document.hidden) stop() }
    window.addEventListener('pagehide', stop)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      window.removeEventListener('pagehide', stop)
      document.removeEventListener('visibilitychange', visibility)
      mic.stop('', false)
      mic.onStop = mic.onEdge = undefined
      setMicLive(false)
    }
  }, [mic, setMicLive])

  useLayoutEffect(() => {
    mic.stop()
  }, [mic, input.mode, input.deviceId, scope])

  useEffect(() => {
    mic.configure({ gateDb: input.gateDb, referenceHz: input.referenceHz })
  }, [mic, input.gateDb, input.referenceHz, status.phase])

  const live = status.phase === 'live'
  useEffect(() => { setMicLive(live) }, [setMicLive, live])

  const toggle = useCallback(() => {
    const phase = mic.getStatus().phase
    if (phase === 'live' || phase === 'requesting') mic.stop()
    else void mic.start(current.current.context, current.current.input)
  }, [mic])

  return { mic, status, live, toggle }
}

export type MicrophoneControl = ReturnType<typeof useMicrophone>
