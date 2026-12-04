import { Images, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { fetchJobFrames } from '../api'
import type { FrameItem } from '../types'

interface FramesGalleryProps {
  jobId: string
  frameCount: number
}

export function FramesGallery({ jobId, frameCount }: FramesGalleryProps) {
  const [frames, setFrames] = useState<FrameItem[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    setLoading(true)
    fetchJobFrames(jobId)
      .then((res) => {
        if (!active) return
        setFrames(res.frames)
        setTotal(res.total)
      })
      .catch(() => {
        if (!active) return
        setFrames([])
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [jobId, frameCount])

  if (loading) {
    return (
      <div className="rounded-2xl border border-slate-800 bg-slate-900/50 p-10 text-center text-xs text-slate-400">
        正在加载关键帧缩略图...
      </div>
    )
  }

  if (frames.length === 0) {
    return (
      <div className="rounded-2xl border border-slate-800 bg-slate-900/50 p-10 text-center text-xs text-slate-400">
        <Images className="mx-auto mb-2 h-6 w-6 text-slate-500" />
        当前尚无抽帧图像，FFmpeg 阶段完成后将自动显示抽帧样本。
      </div>
    )
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between text-xs text-slate-400">
        <span>
          共提取 {total} 帧，当前均匀采样展示 {frames.length} 帧（点击可放大检查清晰度）
        </span>
      </div>

      <div className="grid grid-cols-3 gap-2.5 sm:grid-cols-4 lg:grid-cols-6">
        {frames.map((frame) => (
          <button
            key={frame.filename}
            type="button"
            onClick={() => setPreviewUrl(frame.url)}
            className="group relative aspect-video overflow-hidden rounded-xl border border-slate-800 bg-black transition hover:border-indigo-500"
          >
            <img
              src={frame.url}
              alt={frame.filename}
              loading="lazy"
              className="h-full w-full object-cover transition group-hover:scale-105"
            />
            <span className="absolute bottom-1 right-1 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
              {frame.filename.replace('.jpg', '')}
            </span>
          </button>
        ))}
      </div>

      {previewUrl && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-6 backdrop-blur-sm"
          onClick={() => setPreviewUrl(null)}
        >
          <button
            type="button"
            onClick={() => setPreviewUrl(null)}
            className="absolute right-6 top-6 rounded-full bg-slate-800 p-2 text-slate-200 hover:bg-slate-700"
          >
            <X className="h-5 w-5" />
          </button>
          <img
            src={previewUrl}
            alt="Frame Preview"
            className="max-h-full max-w-full rounded-xl border border-slate-700 object-contain shadow-2xl"
          />
        </div>
      )}
    </div>
  )
}
