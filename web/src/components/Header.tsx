import {
  Activity,
  Box,
  CheckCircle2,
  Cpu,
  FileUp,
  Plus,
  RefreshCw,
  XCircle,
} from 'lucide-react'
import { useRef, useState } from 'react'
import type { HealthResponse } from '../types'

interface HeaderProps {
  health: HealthResponse | null
  healthLoading: boolean
  onRefreshHealth: () => void
  onNewJob: () => void
  onSelectLocalPly: (file: File) => void
}

export function Header({
  health,
  healthLoading,
  onRefreshHealth,
  onNewJob,
  onSelectLocalPly,
}: HeaderProps) {
  const [popoverOpen, setPopoverOpen] = useState(false)
  const plyInputRef = useRef<HTMLInputElement | null>(null)

  const ready = health?.ready ?? false

  return (
    <header className="relative z-30 flex h-14 shrink-0 items-center justify-between border-b border-slate-800/80 bg-slate-950/90 px-4 backdrop-blur">
      <div className="flex items-center gap-3">
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-indigo-500 to-cyan-400 text-slate-950 shadow-sm shadow-indigo-500/30">
          <Box className="h-4.5 w-4.5" />
        </div>
        <div>
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold tracking-tight text-slate-100">
              Video2Splat
            </span>
            <span className="hidden rounded-full border border-slate-700/80 bg-slate-900 px-2 py-0.5 text-[11px] font-medium text-slate-400 sm:inline-block">
              MP4 → FFmpeg → COLMAP → Brush 3DGS
            </span>
          </div>
        </div>
      </div>

      <div className="flex items-center gap-2">
        {/* Local PLY quick preview */}
        <input
          ref={plyInputRef}
          type="file"
          accept=".ply,.spz,.splat,.ksplat"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0]
            if (file) {
              onSelectLocalPly(file)
              e.target.value = ''
            }
          }}
        />
        <button
          type="button"
          onClick={() => plyInputRef.current?.click()}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-900/90 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:border-slate-600 hover:bg-slate-800"
        >
          <FileUp className="h-3.5 w-3.5 text-cyan-400" />
          <span className="hidden sm:inline">本地预览 .PLY</span>
        </button>

        {/* New Job CTA */}
        <button
          type="button"
          onClick={onNewJob}
          className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-sm shadow-indigo-500/25 transition hover:bg-indigo-500"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>新建重建</span>
        </button>

        {/* Health Status Popover */}
        <div className="relative">
          <button
            type="button"
            onClick={() => setPopoverOpen((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
              health === null
                ? 'border-slate-700 bg-slate-900 text-slate-400'
                : ready
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20'
                  : 'border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20'
            }`}
          >
            <Activity className="h-3.5 w-3.5" />
            <span className="hidden md:inline">
              {health === null ? '检测中...' : ready ? '环境就绪' : '缺少依赖'}
            </span>
          </button>

          {popoverOpen && (
            <>
              <div
                className="fixed inset-0 z-40"
                onClick={() => setPopoverOpen(false)}
              />
              <div className="absolute right-0 top-11 z-50 w-80 rounded-xl border border-slate-700/90 bg-slate-900 p-4 shadow-2xl">
                <div className="mb-3 flex items-center justify-between">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-200">
                    <Cpu className="h-4 w-4 text-indigo-400" />
                    <span>本地运行环境自检</span>
                  </div>
                  <button
                    type="button"
                    onClick={onRefreshHealth}
                    disabled={healthLoading}
                    className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] text-slate-400 hover:bg-slate-800 hover:text-slate-200 disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`h-3 w-3 ${healthLoading ? 'animate-spin' : ''}`}
                    />
                    <span>刷新</span>
                  </button>
                </div>

                {health ? (
                  <div className="space-y-2 text-xs">
                    {[
                      { label: 'FFmpeg', item: health.ffmpeg },
                      { label: 'FFprobe', item: health.ffprobe },
                      { label: 'COLMAP (CUDA)', item: health.colmap },
                      { label: 'Brush 3DGS', item: health.brush },
                    ].map(({ label, item }) => (
                      <div
                        key={label}
                        className="flex items-start justify-between gap-2 rounded-lg bg-slate-950/70 px-2.5 py-2"
                      >
                        <div className="min-w-0">
                          <div className="font-medium text-slate-200">{label}</div>
                          <div className="truncate text-[11px] text-slate-400">
                            {item.version || item.path || '未检测到可执行文件'}
                          </div>
                        </div>
                        {item.available ? (
                          <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                        ) : (
                          <XCircle className="h-4 w-4 shrink-0 text-rose-400" />
                        )}
                      </div>
                    ))}

                    <div className="rounded-lg border border-slate-800 bg-slate-950/70 px-2.5 py-2">
                      <div className="flex items-center justify-between">
                        <span className="font-medium text-slate-200">GPU</span>
                        <span
                          className={
                            health.gpu.available
                              ? 'text-emerald-400'
                              : 'text-amber-400'
                          }
                        >
                          {health.gpu.available ? 'CUDA / Vulkan 可用' : '未检测到 NVIDIA GPU'}
                        </span>
                      </div>
                      {health.gpu.name && (
                        <div className="mt-1 text-[11px] text-slate-400">
                          {health.gpu.name}
                          {health.gpu.vram_mb
                            ? ` · ${(health.gpu.vram_mb / 1024).toFixed(1)} GB VRAM`
                            : ''}
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="py-4 text-center text-xs text-slate-400">
                    无法连接后端健康检查接口
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </header>
  )
}
