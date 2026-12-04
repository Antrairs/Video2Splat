import {
  ChevronDown,
  ChevronUp,
  Film,
  Rocket,
  Sliders,
  Sparkles,
  UploadCloud,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { formatBytes } from '../api'
import {
  computeAutoImageSize,
  computeAutoTargetFrames,
  QUALITY_PRESETS,
  type MapperType,
  type MatcherType,
  type PipelineParams,
  type PresetKey,
} from '../types'

const PRESET_FRAME_COUNTS = [0, 40, 60, 100, 150, 250] as const
const PRESET_IMAGE_SIZES = [0, 800, 960, 1280, 1600, 1920] as const

interface UploadPanelProps {
  onSubmit: (file: File, params: PipelineParams) => Promise<void>
  uploading: boolean
  uploadProgress: number
  error: string | null
}

interface LocalVideoMeta {
  url: string
  duration: number | null
  width: number | null
  height: number | null
}

export function UploadPanel({
  onSubmit,
  uploading,
  uploadProgress,
  error,
}: UploadPanelProps) {
  const [file, setFile] = useState<File | null>(null)
  const [videoMeta, setVideoMeta] = useState<LocalVideoMeta | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [presetKey, setPresetKey] = useState<PresetKey>('balanced')
  const [params, setParams] = useState<PipelineParams>(
    () => QUALITY_PRESETS.find((p) => p.key === 'balanced')!.params,
  )
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [customFramesMode, setCustomFramesMode] = useState(false)
  const [customSizeMode, setCustomSizeMode] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!file) {
      setVideoMeta(null)
      return
    }
    const objUrl = URL.createObjectURL(file)
    setVideoMeta({ url: objUrl, duration: null, width: null, height: null })
    return () => {
      URL.revokeObjectURL(objUrl)
    }
  }, [file])

  const handleFilePick = (picked: File | undefined) => {
    if (!picked) return
    setFile(picked)
  }

  const applyPreset = (key: PresetKey) => {
    setPresetKey(key)
    setCustomFramesMode(false)
    setCustomSizeMode(false)
    const found = QUALITY_PRESETS.find((p) => p.key === key)
    if (found) setParams({ ...found.params })
  }

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!file || uploading) return
    await onSubmit(file, params)
  }

  return (
    <div className="mx-auto max-w-4xl p-6">
      <div className="mb-6">
        <h1 className="text-xl font-semibold tracking-tight text-slate-100">
          从手机视频自动化重建 3D Gaussian Splatting
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          上传环绕拍摄的 MP4 / MOV 视频，系统将自动串联 FFmpeg 抽帧、COLMAP CUDA 稀疏重建与 Brush 3DGS 训练。
        </p>
      </div>

      <form onSubmit={handleFormSubmit} className="space-y-6">
        {/* Dropzone */}
        <div
          onDragOver={(e) => {
            e.preventDefault()
            setDragOver(true)
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault()
            setDragOver(false)
            handleFilePick(e.dataTransfer.files?.[0])
          }}
          onClick={() => !uploading && fileInputRef.current?.click()}
          className={`group cursor-pointer rounded-2xl border-2 border-dashed p-6 transition ${
            dragOver
              ? 'border-indigo-400 bg-indigo-500/10'
              : file
                ? 'border-slate-700 bg-slate-900/70 hover:border-slate-600'
                : 'border-slate-700/80 bg-slate-900/40 hover:border-indigo-500/60 hover:bg-slate-900/70'
          }`}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept=".mp4,.mov,.mkv,.avi,.webm,video/*"
            className="hidden"
            onChange={(e) => handleFilePick(e.target.files?.[0])}
          />

          {!file ? (
            <div className="flex flex-col items-center justify-center py-6 text-center">
              <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-indigo-500/15 text-indigo-400 transition group-hover:scale-105">
                <UploadCloud className="h-6 w-6" />
              </div>
              <div className="text-sm font-medium text-slate-200">
                拖拽视频到此处，或点击选择本地文件
              </div>
              <div className="mt-1 text-xs text-slate-400">
                支持 .mp4 / .mov / .mkv / .webm · 建议围绕物体平稳移动拍摄 10–30 秒
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
              <div className="relative h-28 w-44 shrink-0 overflow-hidden rounded-xl border border-slate-800 bg-black">
                {videoMeta && (
                  <video
                    src={videoMeta.url}
                    muted
                    playsInline
                    preload="metadata"
                    className="h-full w-full object-cover"
                    onLoadedMetadata={(e) => {
                      const el = e.currentTarget
                      setVideoMeta((prev) =>
                        prev
                          ? {
                              ...prev,
                              duration: Number.isFinite(el.duration)
                                ? el.duration
                                : null,
                              width: el.videoWidth || null,
                              height: el.videoHeight || null,
                            }
                          : null,
                      )
                    }}
                  />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-sm font-medium text-slate-100">
                  <Film className="h-4 w-4 shrink-0 text-indigo-400" />
                  <span className="truncate">{file.name}</span>
                </div>
                <div className="mt-2 flex flex-wrap gap-2 text-xs text-slate-400">
                  <span className="rounded-md bg-slate-800 px-2 py-0.5">
                    大小: {formatBytes(file.size)}
                  </span>
                  {videoMeta?.width && videoMeta?.height && (
                    <span className="rounded-md bg-slate-800 px-2 py-0.5">
                      分辨率: {videoMeta.width}×{videoMeta.height}
                    </span>
                  )}
                  {videoMeta?.duration !== null && videoMeta?.duration !== undefined && (
                    <span className="rounded-md bg-slate-800 px-2 py-0.5">
                      时长: {videoMeta.duration.toFixed(1)}s
                    </span>
                  )}
                </div>
                <div className="mt-2 text-xs text-indigo-400">
                  点击区域可重新选择其他视频
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Quality Presets */}
        <div>
          <div className="mb-2.5 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
            <Sparkles className="h-3.5 w-3.5 text-indigo-400" />
            <span>重建预设</span>
          </div>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {QUALITY_PRESETS.map((preset) => {
              const active = presetKey === preset.key
              return (
                <button
                  key={preset.key}
                  type="button"
                  onClick={() => applyPreset(preset.key)}
                  className={`rounded-xl border p-3.5 text-left transition ${
                    active
                      ? 'border-indigo-500 bg-indigo-500/15 shadow-sm shadow-indigo-500/20'
                      : 'border-slate-800 bg-slate-900/60 hover:border-slate-700 hover:bg-slate-900'
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-semibold text-slate-100">
                      {preset.name}
                    </span>
                    <span className="text-[11px] text-slate-400">{preset.eta}</span>
                  </div>
                  <div className="mt-1 text-xs text-slate-400">
                    {preset.subtitle}
                  </div>
                </button>
              )
            })}
          </div>
        </div>

        {/* Advanced Options */}
        <div className="rounded-xl border border-slate-800/90 bg-slate-900/50">
          <button
            type="button"
            onClick={() => setAdvancedOpen((v) => !v)}
            className="flex w-full items-center justify-between px-4 py-3 text-xs font-medium text-slate-300 hover:text-slate-100"
          >
            <span className="flex items-center gap-2">
              <Sliders className="h-3.5 w-3.5 text-slate-400" />
              高级重建参数（抽帧 / COLMAP / Brush）
            </span>
            {advancedOpen ? (
              <ChevronUp className="h-4 w-4 text-slate-400" />
            ) : (
              <ChevronDown className="h-4 w-4 text-slate-400" />
            )}
          </button>

          {advancedOpen && (
            <div className="grid gap-4 border-t border-slate-800/80 p-4 sm:grid-cols-3">
              <label className="space-y-1 text-xs">
                <span className="text-slate-400">目标抽帧数量</span>
                <select
                  value={
                    customFramesMode ||
                    !(PRESET_FRAME_COUNTS as readonly number[]).includes(params.target_frames)
                      ? 'custom'
                      : String(params.target_frames)
                  }
                  onChange={(e) => {
                    const val = e.target.value
                    if (val === 'custom') {
                      setCustomFramesMode(true)
                      setParams((p) => ({
                        ...p,
                        target_frames: p.target_frames > 0 ? p.target_frames : 80,
                      }))
                    } else {
                      setCustomFramesMode(false)
                      setParams((p) => ({
                        ...p,
                        target_frames: Number(val),
                      }))
                    }
                  }}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100 focus:border-indigo-500 focus:outline-none"
                >
                  <option value="0">自动选择 (按视频时长，推荐)</option>
                  <option value="40">40 帧 (短视频)</option>
                  <option value="60">60 帧 (常规)</option>
                  <option value="100">100 帧 (精细)</option>
                  <option value="150">150 帧 (中长视频)</option>
                  <option value="250">250 帧 (大场景)</option>
                  <option value="custom">自定义帧数 (15–500)...</option>
                </select>
                {(customFramesMode ||
                  !(PRESET_FRAME_COUNTS as readonly number[]).includes(params.target_frames)) && (
                  <input
                    type="number"
                    min={15}
                    max={500}
                    step={5}
                    value={params.target_frames || 80}
                    onChange={(e) =>
                      setParams((p) => ({
                        ...p,
                        target_frames: Math.max(15, Math.min(500, Number(e.target.value) || 80)),
                      }))
                    }
                    className="mt-1.5 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100 focus:border-indigo-500 focus:outline-none"
                  />
                )}
                {params.target_frames === 0 && (
                  <p className="text-[11px] text-cyan-400/90">
                    {videoMeta?.duration
                      ? `当前视频 (${videoMeta.duration.toFixed(1)}s) 将自动抽取约 ${computeAutoTargetFrames(videoMeta.duration, params.total_steps)} 帧`
                      : '上传视频后按时长与训练步数自动计算最佳帧数'}
                  </p>
                )}
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-slate-400">最大图像边长 (px)</span>
                <select
                  value={
                    customSizeMode ||
                    !(PRESET_IMAGE_SIZES as readonly number[]).includes(params.max_image_size)
                      ? 'custom'
                      : String(params.max_image_size)
                  }
                  onChange={(e) => {
                    const val = e.target.value
                    if (val === 'custom') {
                      setCustomSizeMode(true)
                      setParams((p) => ({
                        ...p,
                        max_image_size: p.max_image_size > 0 ? p.max_image_size : 1280,
                      }))
                    } else {
                      setCustomSizeMode(false)
                      setParams((p) => ({
                        ...p,
                        max_image_size: Number(val),
                      }))
                    }
                  }}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100 focus:border-indigo-500 focus:outline-none"
                >
                  <option value="0">自动选择 (推荐)</option>
                  <option value="800">800 px (极速)</option>
                  <option value="960">960 px (快速)</option>
                  <option value="1280">1280 px (标准)</option>
                  <option value="1600">1600 px (高清)</option>
                  <option value="1920">1920 px (1080p 原画)</option>
                  <option value="custom">自定义数值...</option>
                </select>
                {(customSizeMode ||
                  !(PRESET_IMAGE_SIZES as readonly number[]).includes(params.max_image_size)) && (
                  <input
                    type="number"
                    min={480}
                    max={2160}
                    step={64}
                    value={params.max_image_size || 1280}
                    onChange={(e) =>
                      setParams((p) => ({
                        ...p,
                        max_image_size: Math.max(480, Math.min(2160, Number(e.target.value) || 1280)),
                      }))
                    }
                    className="mt-1.5 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100 focus:border-indigo-500 focus:outline-none"
                  />
                )}
                {params.max_image_size === 0 && (
                  <p className="text-[11px] text-cyan-400/90">
                    {videoMeta?.width && videoMeta?.height
                      ? `当前视频将自动采用 ${computeAutoImageSize(videoMeta.width, videoMeta.height, params.total_steps)}px`
                      : `上传视频后按源分辨率与步数自动匹配 (≤${computeAutoImageSize(null, null, params.total_steps)}px)`}
                  </p>
                )}
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-slate-400">COLMAP 特征匹配器</span>
                <select
                  value={params.matcher}
                  onChange={(e) =>
                    setParams((p) => ({
                      ...p,
                      matcher: e.target.value as MatcherType,
                    }))
                  }
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100 focus:border-indigo-500 focus:outline-none"
                >
                  <option value="auto">自动选择 (序列引导匹配，视频最快，推荐)</option>
                  <option value="exhaustive">exhaustive (全量匹配，注册率最高)</option>
                  <option value="sequential">sequential (序列匹配，适合超百帧长视频)</option>
                </select>
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-slate-400">COLMAP 稀疏求解器</span>
                <select
                  value={params.mapper}
                  onChange={(e) =>
                    setParams((p) => ({
                      ...p,
                      mapper: e.target.value as MapperType,
                    }))
                  }
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100 focus:border-indigo-500 focus:outline-none"
                >
                  <option value="global">global_mapper (极速全局 SfM，推荐)</option>
                  <option value="incremental">mapper (经典增量式 SfM)</option>
                </select>
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-slate-400">SIFT 特征点数上限 (1024–16384)</span>
                <input
                  type="number"
                  min={1024}
                  max={16384}
                  step={512}
                  value={params.max_num_features}
                  onChange={(e) =>
                    setParams((p) => ({
                      ...p,
                      max_num_features: Number(e.target.value) || 12288,
                    }))
                  }
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-slate-400">Brush 训练步数 (1000–30000)</span>
                <input
                  type="number"
                  min={1000}
                  max={30000}
                  step={500}
                  value={params.total_steps}
                  onChange={(e) =>
                    setParams((p) => ({
                      ...p,
                      total_steps: Number(e.target.value) || 7000,
                    }))
                  }
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-slate-400">最大高斯基元数 (Max Splats)</span>
                <input
                  type="number"
                  min={100000}
                  max={5000000}
                  step={100000}
                  value={params.max_splats}
                  onChange={(e) =>
                    setParams((p) => ({
                      ...p,
                      max_splats: Number(e.target.value) || 1000000,
                    }))
                  }
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-slate-400">球谐阶数 (SH Degree)</span>
                <select
                  value={params.sh_degree}
                  onChange={(e) =>
                    setParams((p) => ({
                      ...p,
                      sh_degree: Number(e.target.value),
                    }))
                  }
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100 focus:border-indigo-500 focus:outline-none"
                >
                  <option value={0}>0 (仅基础漫反射)</option>
                  <option value={1}>1</option>
                  <option value={2}>2</option>
                  <option value={3}>3 (完整视角高光)</option>
                </select>
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-slate-400">SSIM Loss 权重</span>
                <select
                  value={params.ssim_weight}
                  onChange={(e) =>
                    setParams((p) => ({
                      ...p,
                      ssim_weight: Number(e.target.value),
                    }))
                  }
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100 focus:border-indigo-500 focus:outline-none"
                >
                  <option value={0}>0 (关闭 SSIM，训练最快)</option>
                  <option value={0.1}>0.1 (轻量结构约束)</option>
                  <option value={0.2}>0.2 (标准默认)</option>
                </select>
              </label>

              <label className="space-y-1 text-xs">
                <span className="text-slate-400">密化同步间隔 (Refine Every，稀疏点自动加密)</span>
                <input
                  type="number"
                  min={50}
                  max={1000}
                  step={50}
                  value={params.refine_every}
                  onChange={(e) =>
                    setParams((p) => ({
                      ...p,
                      refine_every: Number(e.target.value) || 150,
                    }))
                  }
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </label>

              <label className="flex cursor-pointer items-center gap-2.5 rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2 text-xs sm:col-span-3">
                <input
                  type="checkbox"
                  checked={params.sharp_filter}
                  onChange={(e) =>
                    setParams((p) => ({
                      ...p,
                      sharp_filter: e.target.checked,
                    }))
                  }
                  className="h-4 w-4 accent-indigo-500"
                />
                <div>
                  <span className="font-medium text-slate-200">
                    关键帧清晰度优选（24 线程分桶筛选）
                  </span>
                  <span className="ml-2 text-[11px] text-slate-400">
                    2× 过采样并在时间分桶内自动剔除相对模糊帧，提升 COLMAP 注册率
                  </span>
                </div>
              </label>
            </div>
          )}
        </div>

        {error && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
            {error}
          </div>
        )}

        {uploading && (
          <div className="space-y-1.5">
            <div className="flex justify-between text-xs text-slate-300">
              <span>正在上传视频到后端...</span>
              <span>{uploadProgress}%</span>
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-slate-800">
              <div
                className="h-full bg-indigo-500 transition-all duration-150"
                style={{ width: `${uploadProgress}%` }}
              />
            </div>
          </div>
        )}

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={!file || uploading}
            className="inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-indigo-600 to-cyan-600 px-6 py-2.5 text-sm font-semibold text-white shadow-lg shadow-indigo-500/20 transition hover:from-indigo-500 hover:to-cyan-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Rocket className="h-4 w-4" />
            <span>{uploading ? '上传中...' : '开始自动化 3DGS 重建'}</span>
          </button>
        </div>
      </form>
    </div>
  )
}
