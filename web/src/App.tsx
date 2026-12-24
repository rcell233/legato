import { lazy, Suspense, useLayoutEffect, useRef } from 'react'
import { Navigate, Route, Routes, useLocation, useParams } from 'react-router-dom'
import Sidebar from './components/Sidebar'
import Library from './pages/Library'

const Segments = lazy(() => import('./pages/Segments'))
const Practice = lazy(() => import('./pages/Practice'))
const Report = lazy(() => import('./pages/Report'))
const Settings = lazy(() => import('./pages/Settings'))
const Calibration = lazy(() => import('./pages/Calibration'))
const Repertoire = lazy(() => import('./pages/Repertoire'))
const Tasks = lazy(() => import('./pages/Tasks'))

function RouteFallback() {
  return (
    <div className="practice-loading">
      <span className="shimmer" />
      正在载入页面…
    </div>
  )
}

function PracticeRedirect() {
  const { id } = useParams()
  const { search } = useLocation()
  return <Navigate to={`/songs/${encodeURIComponent(id || '')}${search}`} replace />
}

function TranscriptionRedirect() {
  const { id } = useParams()
  return <Navigate to={id ? `/songs/${encodeURIComponent(id)}/inspect` : '/library'} replace />
}

function RepertoireDetailRedirect() {
  const { id } = useParams()
  return <Navigate to={id ? `/songs/${encodeURIComponent(id)}?panel=progress` : '/repertoire'} replace />
}

function ReportDetailRedirect() {
  const { id } = useParams()
  return <Navigate to={id ? `/repertoire/history?session=${encodeURIComponent(id)}` : '/repertoire/history'} replace />
}

export default function App() {
  const loc = useLocation()
  const isWorkspace = loc.pathname.startsWith('/songs/')
  const devicePage = loc.pathname === '/settings' || loc.pathname === '/calibration'
  const main = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (devicePage && !loc.hash) main.current?.scrollTo(0, 0)
  }, [loc.pathname, loc.hash, devicePage])

  return (
    <div className={`app ${isWorkspace ? 'workspace-shell' : devicePage ? 'device-shell' : ''}`}>
      {!isWorkspace && <Sidebar />}
      <main ref={main} className={`main ${isWorkspace ? 'workspace-main' : ''}`}>
        <Suspense fallback={<RouteFallback />}>
          <Routes>
            <Route path="/" element={<Navigate to="/library" replace />} />
            <Route path="/library" element={<Library />} />
            <Route path="/tasks" element={<Tasks />} />
            <Route path="/library/segments" element={<Segments />} />
            <Route path="/repertoire" element={<Repertoire />} />
            <Route path="/repertoire/history" element={<Report />} />
            <Route path="/songs/:id/*" element={<Practice />} />
            <Route path="/calibration" element={<Calibration />} />
            <Route path="/settings" element={<Settings />} />

            {/* Clean backward-compat redirects */}
            <Route path="/today" element={<Navigate to="/library" replace />} />
            <Route path="/segments" element={<Navigate to="/library/segments" replace />} />
            <Route path="/practice/:id" element={<PracticeRedirect />} />
            <Route path="/transcription" element={<Navigate to="/library" replace />} />
            <Route path="/transcription/:id" element={<TranscriptionRedirect />} />
            <Route path="/repertoire/:id" element={<RepertoireDetailRedirect />} />
            <Route path="/report" element={<Navigate to="/repertoire/history" replace />} />
            <Route path="/report/:id" element={<ReportDetailRedirect />} />
            <Route path="*" element={<Navigate to="/library" replace />} />
          </Routes>
        </Suspense>
      </main>
    </div>
  )
}
