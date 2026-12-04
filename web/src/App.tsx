import { Box, Images, Terminal } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import {
  cancelJob,
  deleteJob,
  fetchHealth,
  fetchJobs,
  getPlyUrl,
  subscribeJobEvents,
  uploadVideoJob,
} from './api'
import { FramesGallery } from './components/FramesGallery'
import { Header } from './components/Header'
import { JobSidebar } from './components/JobSidebar'
import { LogViewer } from './components/LogViewer'
import { PipelineProgress } from './components/PipelineProgress'
import { SplatViewer } from './components/SplatViewer'
import { UploadPanel } from './components/UploadPanel'
import type {
  HealthResponse,
  JobDetail,
  LogEntry,
  PipelineParams,
} from './types'

type ActiveView = 'upload' | 'job' | 'local-ply'
type JobTab = 'viewer' | 'logs' | 'frames'

export function App() {
  const [health, setHealth] = useState<HealthResponse | null>(null)
  const [healthLoading, setHealthLoading] = useState(false)
  const [jobs, setJobs] = useState<JobDetail[]>([])
  const [activeView, setActiveView] = useState<ActiveView>('upload')
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null)
  const [activeJob, setActiveJob] = useState<JobDetail | null>(null)
  const [logs, setLogs] = useState<LogEntry[]>([])
  const [jobTab, setJobTab] = useState<JobTab>('logs')

  const [uploading, setUploading] = useState(false)
  const [uploadProgress, setUploadProgress] = useState(0)
  const [uploadError, setUploadError] = useState<string | null>(null)

  const [localPly, setLocalPly] = useState<{ url: string; name: string } | null>(null)
  const prevStatusRef = useRef<string | null>(null)
  const prevPlyVersionRef = useRef<number>(0)

  const loadHealth = async (refresh = false) => {
    setHealthLoading(true)
    try {
      const data = await fetchHealth(refresh)
      setHealth(data)
    } catch {
      setHealth(null)
    } finally {
      setHealthLoading(false)
    }
  }

  const loadJobs = async () => {
    try {
      const list = await fetchJobs()
      setJobs(list)
    } catch {
      // keep existing state if backend briefly unavailable
    }
  }

  useEffect(() => {
    void loadHealth(false)
    void loadJobs()
    const timer = window.setInterval(() => {
      void loadJobs()
    }, 8000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    return () => {
      if (localPly) URL.revokeObjectURL(localPly.url)
    }
  }, [localPly])

  // Subscribe to SSE events for the currently selected job
  useEffect(() => {
    if (activeView !== 'job' || !selectedJobId) return

    prevStatusRef.current = null
    prevPlyVersionRef.current = 0
    setLogs([])

    const unsubscribe = subscribeJobEvents(selectedJobId, {
      onSnapshot: (job, initialLogs) => {
        setActiveJob(job)
        setLogs(initialLogs)
        prevStatusRef.current = job.status
        prevPlyVersionRef.current = job.result.ply_version ?? 0
        setJobTab(job.result.ply_available ? 'viewer' : 'logs')
        setJobs((prev) => {
          const exists = prev.some((j) => j.id === job.id)
          return exists
            ? prev.map((j) => (j.id === job.id ? job : j))
            : [job, ...prev]
        })
      },
      onStatus: (job) => {
        const prevStatus = prevStatusRef.current
        const prevVer = prevPlyVersionRef.current
        const nextVer = job.result.ply_version ?? 0
        prevStatusRef.current = job.status
        prevPlyVersionRef.current = nextVer
        setActiveJob(job)
        setJobs((prev) => prev.map((j) => (j.id === job.id ? job : j)))
        if (
          job.result.ply_available &&
          ((prevVer === 0 && nextVer > 0) ||
            (prevStatus !== 'completed' && job.status === 'completed'))
        ) {
          setJobTab('viewer')
        }
      },
      onLog: (entry) => {
        setLogs((prev) => {
          const next = [...prev, entry]
          return next.length > 2000 ? next.slice(next.length - 2000) : next
        })
      },
    })

    return () => {
      unsubscribe()
    }
  }, [activeView, selectedJobId])

  const handleUploadSubmit = async (file: File, params: PipelineParams) => {
    setUploading(true)
    setUploadProgress(0)
    setUploadError(null)
    try {
      const created = await uploadVideoJob(file, params, setUploadProgress)
      setJobs((prev) => [created, ...prev])
      setSelectedJobId(created.id)
      setActiveJob(created)
      setActiveView('job')
      setJobTab('logs')
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : '创建任务失败')
    } finally {
      setUploading(false)
    }
  }

  const handleSelectJob = (jobId: string) => {
    setSelectedJobId(jobId)
    const found = jobs.find((j) => j.id === jobId) ?? null
    setActiveJob(found)
    setActiveView('job')
  }

  const handleCancelJob = async () => {
    if (!activeJob) return
    try {
      const updated = await cancelJob(activeJob.id)
      setActiveJob(updated)
      setJobs((prev) => prev.map((j) => (j.id === updated.id ? updated : j)))
    } catch {
      // ignore
    }
  }

  const handleDeleteJob = async (jobId: string) => {
    try {
      await deleteJob(jobId)
      setJobs((prev) => prev.filter((j) => j.id !== jobId))
      if (selectedJobId === jobId) {
        setSelectedJobId(null)
        setActiveJob(null)
        setActiveView('upload')
      }
    } catch {
      // ignore
    }
  }

  const handleSelectLocalPly = (file: File) => {
    if (localPly) URL.revokeObjectURL(localPly.url)
    const url = URL.createObjectURL(file)
    setLocalPly({ url, name: file.name })
    setSelectedJobId(null)
    setActiveView('local-ply')
  }

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-slate-950 text-slate-100">
      <Header
        health={health}
        healthLoading={healthLoading}
        onRefreshHealth={() => void loadHealth(true)}
        onNewJob={() => {
          setSelectedJobId(null)
          setActiveView('upload')
        }}
        onSelectLocalPly={handleSelectLocalPly}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <JobSidebar
          jobs={jobs}
          selectedJobId={activeView === 'job' ? selectedJobId : null}
          onSelectJob={handleSelectJob}
          onDeleteJob={(id) => void handleDeleteJob(id)}
        />

        <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {activeView === 'upload' && (
            <div className="h-full overflow-y-auto">
              <UploadPanel
                onSubmit={handleUploadSubmit}
                uploading={uploading}
                uploadProgress={uploadProgress}
                error={uploadError}
              />
            </div>
          )}

          {activeView === 'local-ply' && localPly && (
            <div className="mx-auto flex h-full w-full max-w-6xl flex-col gap-4 overflow-hidden p-5">
              <div className="flex shrink-0 items-center justify-between">
                <div>
                  <h2 className="text-base font-semibold text-slate-100">
                    本地点云实时预览
                  </h2>
                  <p className="text-xs text-slate-400">{localPly.name}</p>
                </div>
              </div>
              <div className="min-h-0 flex-1">
                <SplatViewer
                  plyUrl={localPly.url}
                  sceneKey={localPly.url}
                  title={localPly.name}
                />
              </div>
            </div>
          )}

          {activeView === 'job' && activeJob && (
            <div className="mx-auto flex h-full w-full max-w-6xl flex-col gap-4 overflow-hidden p-5">
              <div className="shrink-0 space-y-4">
                <PipelineProgress
                  job={activeJob}
                  onCancel={() => void handleCancelJob()}
                />

                {/* Sub-tabs */}
                <div className="flex items-center gap-2 border-b border-slate-800/80 pb-2">
                <button
                  type="button"
                  disabled={!activeJob.result.ply_available}
                  onClick={() => setJobTab('viewer')}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition ${
                    jobTab === 'viewer'
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-300 hover:bg-slate-900 disabled:cursor-not-allowed disabled:opacity-40'
                  }`}
                >
                  <Box className="h-3.5 w-3.5" />
                  <span>
                    {activeJob.status === 'running' &&
                    activeJob.result.ply_available &&
                    activeJob.result.ply_iter
                      ? `3DGS 实时预览 (${activeJob.result.ply_iter}步)`
                      : '3DGS 实时预览'}
                  </span>
                  {activeJob.status === 'running' &&
                    activeJob.result.ply_available && (
                      <span className="h-2 w-2 animate-pulse rounded-full bg-cyan-400" />
                    )}
                </button>

                <button
                  type="button"
                  onClick={() => setJobTab('logs')}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition ${
                    jobTab === 'logs'
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-300 hover:bg-slate-900'
                  }`}
                >
                  <Terminal className="h-3.5 w-3.5" />
                  <span>运行日志</span>
                </button>

                <button
                  type="button"
                  onClick={() => setJobTab('frames')}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium transition ${
                    jobTab === 'frames'
                      ? 'bg-indigo-600 text-white'
                      : 'text-slate-300 hover:bg-slate-900'
                  }`}
                >
                  <Images className="h-3.5 w-3.5" />
                  <span>抽帧预览 ({activeJob.result.frame_count})</span>
                </button>
              </div>
              </div>

              <div className="min-h-0 flex-1">
                {jobTab === 'viewer' && activeJob.result.ply_available && (
                  <SplatViewer
                    plyUrl={getPlyUrl(
                      activeJob.id,
                      false,
                      activeJob.result.ply_version,
                    )}
                    sceneKey={activeJob.id}
                    captureView={activeJob.result.capture_view ?? undefined}
                    downloadUrl={getPlyUrl(
                      activeJob.id,
                      true,
                      activeJob.result.ply_version,
                    )}
                    title={`${activeJob.filename} · ${activeJob.result.ply_filename ?? 'splat.ply'}`}
                    liveBadge={
                      activeJob.status === 'running' && activeJob.result.ply_iter
                        ? `边训边看 · 第 ${activeJob.result.ply_iter} / ${activeJob.params.total_steps} 步`
                        : undefined
                    }
                  />
                )}

                {jobTab === 'logs' && (
                  <LogViewer logs={logs} jobId={activeJob.id} />
                )}

                {jobTab === 'frames' && (
                  <div className="h-full overflow-y-auto pr-1">
                    <FramesGallery
                      jobId={activeJob.id}
                      frameCount={activeJob.result.frame_count}
                    />
                  </div>
                )}
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  )
}

export default App
