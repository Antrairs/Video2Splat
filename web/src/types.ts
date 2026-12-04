export type StageName = 'ffmpeg' | 'colmap' | 'brush'
export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
export type StageStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
export type MatcherType = 'auto' | 'exhaustive' | 'sequential'
export type MapperType = 'global' | 'incremental'

export interface ToolStatus {
  available: boolean
  path: string | null
  version: string | null
}

export interface GpuStatus {
  available: boolean
  name: string | null
  vram_mb: number | null
  driver: string | null
}

export interface HealthResponse {
  ready: boolean
  platform: string
  jobs_dir: string
  ffmpeg: ToolStatus
  ffprobe: ToolStatus
  colmap: ToolStatus
  brush: ToolStatus
  gpu: GpuStatus
  active_jobs: number
  queued_jobs: number
}

export interface PipelineParams {
  target_frames: number
  max_image_size: number
  matcher: MatcherType
  mapper: MapperType
  max_num_features: number
  sharp_filter: boolean
  ssim_weight: number
  refine_every: number
  total_steps: number
  max_splats: number
  sh_degree: number
}

export interface VideoInfo {
  duration_sec: number | null
  width: number | null
  height: number | null
  fps: number | null
  size_bytes: number
}

export interface StageInfo {
  name: StageName
  label: string
  status: StageStatus
  progress: number
  message: string
  started_at: string | null
  finished_at: string | null
  duration_sec: number | null
}

export interface JobResult {
  frame_count: number
  candidate_frames: number | null
  effective_max_image_size: number | null
  registered_images: number | null
  points3d_count: number | null
  ply_available: boolean
  ply_filename: string | null
  ply_size_bytes: number | null
  ply_iter: number | null
  ply_version: number
}

export interface LogEntry {
  ts: string
  stage: string
  stream: 'stdout' | 'stderr' | 'system'
  line: string
}

export interface JobDetail {
  id: string
  filename: string
  status: JobStatus
  created_at: string
  updated_at: string
  params: PipelineParams
  video_info: VideoInfo
  stages: StageInfo[]
  overall_progress: number
  error: string | null
  result: JobResult
}

export interface FrameItem {
  filename: string
  url: string
}

export interface FramesResponse {
  total: number
  frames: FrameItem[]
}

export type PresetKey = 'turbo' | 'fast' | 'balanced' | 'high'

export interface QualityPreset {
  key: PresetKey
  name: string
  subtitle: string
  eta: string
  params: PipelineParams
}

export function computeAutoImageSize(
  width: number | null,
  height: number | null,
  totalSteps: number,
): number {
  const cap = totalSteps <= 3500 ? 960 : totalSteps <= 8000 ? 1280 : 1600
  if (width && height && width > 0 && height > 0) {
    const srcLong = Math.max(width, height)
    let chosen = Math.min(srcLong, cap)
    if (srcLong >= 480) {
      chosen = Math.max(480, chosen)
    }
    chosen -= chosen % 2
    return Math.max(chosen, 2)
  }
  return cap
}

export function computeAutoTargetFrames(
  durationSec: number | null,
  totalSteps: number,
): number {
  if (!durationSec || durationSec <= 0) {
    if (totalSteps <= 3500) return 45
    if (totalSteps <= 5000) return 55
    if (totalSteps <= 8000) return 70
    return 100
  }

  let fps = 4.5
  let lo = 50
  let hi = 180
  if (totalSteps <= 3500) {
    fps = 3.0
    lo = 30
    hi = 80
  } else if (totalSteps <= 5000) {
    fps = 3.5
    lo = 40
    hi = 120
  } else if (totalSteps > 8000) {
    fps = 5.5
    lo = 70
    hi = 300
  }
  return Math.max(lo, Math.min(hi, Math.round(durationSec * fps)))
}

export const QUALITY_PRESETS: QualityPreset[] = [
  {
    key: 'turbo',
    name: '极速演示',
    subtitle: '自动帧数 · 自动≤960px · 3,000 步 · SH=0 · 无SSIM',
    eta: '约 15–30 秒',
    params: {
      target_frames: 0,
      max_image_size: 0,
      matcher: 'auto',
      mapper: 'global',
      max_num_features: 8192,
      sharp_filter: true,
      ssim_weight: 0,
      refine_every: 300,
      total_steps: 3000,
      max_splats: 400_000,
      sh_degree: 0,
    },
  },
  {
    key: 'fast',
    name: '快速预览',
    subtitle: '自动帧数 · 自动≤1280px · 4,000 步 · SH=1',
    eta: '约 30–60 秒',
    params: {
      target_frames: 0,
      max_image_size: 0,
      matcher: 'auto',
      mapper: 'global',
      max_num_features: 8192,
      sharp_filter: true,
      ssim_weight: 0.1,
      refine_every: 250,
      total_steps: 4000,
      max_splats: 600_000,
      sh_degree: 1,
    },
  },
  {
    key: 'balanced',
    name: '标准均衡',
    subtitle: '自动帧数 · 自动≤1280px · 7,000 步 · SH=3',
    eta: '约 1–3 分钟',
    params: {
      target_frames: 0,
      max_image_size: 0,
      matcher: 'auto',
      mapper: 'global',
      max_num_features: 8192,
      sharp_filter: true,
      ssim_weight: 0.2,
      refine_every: 200,
      total_steps: 7000,
      max_splats: 1_000_000,
      sh_degree: 3,
    },
  },
  {
    key: 'high',
    name: '高质量',
    subtitle: '自动帧数 · 自动≤1600px · 15,000 步 · SH=3',
    eta: '约 4–8 分钟',
    params: {
      target_frames: 0,
      max_image_size: 0,
      matcher: 'auto',
      mapper: 'global',
      max_num_features: 8192,
      sharp_filter: true,
      ssim_weight: 0.2,
      refine_every: 200,
      total_steps: 15000,
      max_splats: 2_000_000,
      sh_degree: 3,
    },
  },
]
