import {
  CheckCircle2,
  Clock,
  Loader2,
  Trash2,
  XCircle,
} from 'lucide-react'
import type { JobDetail, JobStatus } from '../types'

interface JobSidebarProps {
  jobs: JobDetail[]
  selectedJobId: string | null
  onSelectJob: (jobId: string) => void
  onDeleteJob: (jobId: string) => void
}

function statusBadge(status: JobStatus) {
  switch (status) {
    case 'completed':
      return {
        label: '已完成',
        cls: 'text-emerald-400',
        icon: <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />,
      }
    case 'running':
      return {
        label: '重建中',
        cls: 'text-indigo-400',
        icon: <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-400" />,
      }
    case 'queued':
      return {
        label: '排队中',
        cls: 'text-amber-400',
        icon: <Clock className="h-3.5 w-3.5 text-amber-400" />,
      }
    case 'cancelled':
      return {
        label: '已取消',
        cls: 'text-slate-400',
        icon: <XCircle className="h-3.5 w-3.5 text-slate-400" />,
      }
    case 'failed':
      return {
        label: '失败',
        cls: 'text-rose-400',
        icon: <XCircle className="h-3.5 w-3.5 text-rose-400" />,
      }
  }
}

export function JobSidebar({
  jobs,
  selectedJobId,
  onSelectJob,
  onDeleteJob,
}: JobSidebarProps) {
  return (
    <aside className="flex w-68 shrink-0 flex-col border-r border-slate-800/80 bg-slate-950/60">
      <div className="flex items-center justify-between border-b border-slate-800/80 px-4 py-3">
        <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
          重建任务历史 ({jobs.length})
        </span>
      </div>

      <div className="flex-1 space-y-1.5 overflow-y-auto p-2.5">
        {jobs.length === 0 ? (
          <div className="px-3 py-8 text-center text-xs text-slate-500">
            暂无任务，点击“新建重建”上传 MP4 视频开始。
          </div>
        ) : (
          jobs.map((job) => {
            const active = job.id === selectedJobId
            const badge = statusBadge(job.status)
            return (
              <div
                key={job.id}
                onClick={() => onSelectJob(job.id)}
                className={`group cursor-pointer rounded-xl border p-2.5 transition ${
                  active
                    ? 'border-indigo-500/60 bg-indigo-500/10'
                    : 'border-slate-800/70 bg-slate-900/40 hover:border-slate-700 hover:bg-slate-900/80'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {badge.icon}
                    <span className="truncate text-xs font-medium text-slate-100">
                      {job.filename}
                    </span>
                  </div>
                  <button
                    type="button"
                    title="删除任务"
                    onClick={(e) => {
                      e.stopPropagation()
                      onDeleteJob(job.id)
                    }}
                    className="rounded p-1 text-slate-500 opacity-0 transition hover:bg-slate-800 hover:text-rose-400 group-hover:opacity-100"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>

                <div className="mt-2 flex items-center justify-between text-[11px]">
                  <span className={badge.cls}>{badge.label}</span>
                  <span className="text-slate-500">
                    {job.overall_progress.toFixed(0)}%
                  </span>
                </div>

                <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-slate-800">
                  <div
                    className={`h-full transition-all duration-300 ${
                      job.status === 'failed'
                        ? 'bg-rose-500'
                        : job.status === 'completed'
                          ? 'bg-emerald-500'
                          : 'bg-indigo-500'
                    }`}
                    style={{ width: `${job.overall_progress}%` }}
                  />
                </div>
              </div>
            )
          })
        )}
      </div>
    </aside>
  )
}
