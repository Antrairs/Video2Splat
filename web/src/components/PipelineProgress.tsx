import {
  CheckCircle2,
  Circle,
  Download,
  Loader2,
  Square,
  XCircle,
} from 'lucide-react'
import { formatBytes, getPlyUrl } from '../api'
import type { JobDetail, StageStatus } from '../types'

interface PipelineProgressProps {
  job: JobDetail
  onCancel: () => void
}

function stageIcon(status: StageStatus) {
  switch (status) {
    case 'completed':
      return <CheckCircle2 className="h-4.5 w-4.5 text-emerald-400" />
    case 'running':
      return <Loader2 className="h-4.5 w-4.5 animate-spin text-indigo-400" />
    case 'failed':
      return <XCircle className="h-4.5 w-4.5 text-rose-400" />
    case 'cancelled':
      return <XCircle className="h-4.5 w-4.5 text-slate-500" />
    default:
      return <Circle className="h-4.5 w-4.5 text-slate-600" />
  }
}

export function PipelineProgress({ job, onCancel }: PipelineProgressProps) {
  const isActive = job.status === 'queued' || job.status === 'running'

  return (
    <div className="space-y-4">
      {/* Top summary bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-800/90 bg-slate-900/60 p-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2.5">
            <h2 className="truncate text-base font-semibold text-slate-100">
              {job.filename}
            </h2>
            <span className="rounded-md bg-slate-800 px-2 py-0.5 text-[11px] font-mono text-slate-400">
              #{job.id}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-slate-400">
            <span>总进度 {job.overall_progress.toFixed(1)}%</span>
            {job.result.frame_count > 0 && (
              <span>
                抽帧: {job.result.frame_count} 张
                {job.result.candidate_frames
                  ? ` (从 ${job.result.candidate_frames} 候选帧优选)`
                  : ''}
              </span>
            )}
            {job.result.effective_max_image_size !== null && (
              <span>有效分辨率上限: {job.result.effective_max_image_size}px</span>
            )}
            {job.result.registered_images !== null && (
              <span>
                已注册视角: {job.result.registered_images}/{job.result.frame_count}
              </span>
            )}
            {job.result.points3d_count !== null && (
              <span>
                稀疏 3D 点: {job.result.points3d_count.toLocaleString()}
              </span>
            )}
            {job.result.ply_available && (
              <span className="text-emerald-400">
                输出 PLY: {formatBytes(job.result.ply_size_bytes)}
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2">
          {isActive && (
            <button
              type="button"
              onClick={onCancel}
              className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2 text-xs font-medium text-rose-200 transition hover:bg-rose-500/20"
            >
              <Square className="h-3.5 w-3.5" />
              <span>取消任务</span>
            </button>
          )}
          {job.result.ply_available && (
            <a
              href={getPlyUrl(job.id, true, job.result.ply_version)}
              download
              className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white shadow-sm shadow-emerald-500/20 transition hover:bg-emerald-500"
            >
              <Download className="h-3.5 w-3.5" />
              <span>
                {job.status === 'running' && job.result.ply_iter
                  ? `导出当前检查点 (${job.result.ply_iter}步)`
                  : '导出 .PLY'}
              </span>
            </a>
          )}
        </div>
      </div>

      {/* 3-stage pipeline stepper */}
      <div className="grid gap-3 md:grid-cols-3">
        {job.stages.map((stage, idx) => (
          <div
            key={stage.name}
            className={`rounded-2xl border p-4 transition ${
              stage.status === 'running'
                ? 'border-indigo-500/60 bg-indigo-500/10'
                : stage.status === 'completed'
                  ? 'border-emerald-500/30 bg-slate-900/70'
                  : stage.status === 'failed'
                    ? 'border-rose-500/40 bg-rose-500/10'
                    : 'border-slate-800/80 bg-slate-900/40'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                {stageIcon(stage.status)}
                <span className="text-xs font-semibold text-slate-200">
                  {idx + 1}. {stage.label}
                </span>
              </div>
              <span className="text-xs font-mono text-slate-400">
                {stage.progress.toFixed(0)}%
              </span>
            </div>

            <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-slate-800">
              <div
                className={`h-full transition-all duration-300 ${
                  stage.status === 'failed'
                    ? 'bg-rose-500'
                    : stage.status === 'completed'
                      ? 'bg-emerald-500'
                      : 'bg-indigo-500'
                }`}
                style={{ width: `${stage.progress}%` }}
              />
            </div>

            <div className="mt-2.5 flex items-center justify-between gap-2 text-[11px] text-slate-400">
              <span className="truncate">
                {stage.message || (stage.status === 'pending' ? '等待前序阶段...' : '')}
              </span>
              {stage.duration_sec !== null && (
                <span className="shrink-0 font-mono text-slate-500">
                  {stage.duration_sec}s
                </span>
              )}
            </div>
          </div>
        ))}
      </div>

      {job.error && (
        <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
          {job.error}
        </div>
      )}
    </div>
  )
}
