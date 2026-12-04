import type {
  FramesResponse,
  HealthResponse,
  JobDetail,
  LogEntry,
  PipelineParams,
} from './types'

async function parseError(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { detail?: string }
    if (data.detail) return data.detail
  } catch {
    // ignore JSON parse failure
  }
  return `请求失败 (HTTP ${res.status})`
}

export async function fetchHealth(refresh = false): Promise<HealthResponse> {
  const url = refresh ? '/api/health?refresh=true' : '/api/health'
  const res = await fetch(url)
  if (!res.ok) throw new Error(await parseError(res))
  return (await res.json()) as HealthResponse
}

export async function fetchJobs(): Promise<JobDetail[]> {
  const res = await fetch('/api/jobs')
  if (!res.ok) throw new Error(await parseError(res))
  return (await res.json()) as JobDetail[]
}

export async function fetchJob(jobId: string): Promise<JobDetail> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`)
  if (!res.ok) throw new Error(await parseError(res))
  return (await res.json()) as JobDetail
}

export function uploadVideoJob(
  file: File,
  params: PipelineParams,
  onUploadProgress?: (pct: number) => void,
): Promise<JobDetail> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/jobs')

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && onUploadProgress) {
        onUploadProgress(Math.round((event.loaded / event.total) * 100))
      }
    }

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as JobDetail)
        } catch {
          reject(new Error('无法解析服务端返回的 JSON'))
        }
      } else {
        try {
          const err = JSON.parse(xhr.responseText) as { detail?: string }
          reject(new Error(err.detail || `上传失败 (HTTP ${xhr.status})`))
        } catch {
          reject(new Error(`上传失败 (HTTP ${xhr.status})`))
        }
      }
    }

    xhr.onerror = () => reject(new Error('网络连接失败，请确认后端 API 已启动'))
    xhr.onabort = () => reject(new Error('上传已取消'))

    const formData = new FormData()
    formData.append('file', file)
    formData.append('target_frames', String(params.target_frames))
    formData.append('max_image_size', String(params.max_image_size))
    formData.append('matcher', params.matcher)
    formData.append('mapper', params.mapper)
    formData.append('max_num_features', String(params.max_num_features))
    formData.append('sharp_filter', String(params.sharp_filter))
    formData.append('ssim_weight', String(params.ssim_weight))
    formData.append('refine_every', String(params.refine_every))
    formData.append('total_steps', String(params.total_steps))
    formData.append('max_splats', String(params.max_splats))
    formData.append('sh_degree', String(params.sh_degree))

    xhr.send(formData)
  })
}

export async function cancelJob(jobId: string): Promise<JobDetail> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
  })
  if (!res.ok) throw new Error(await parseError(res))
  return (await res.json()) as JobDetail
}

export async function deleteJob(jobId: string): Promise<void> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
  })
  if (!res.ok) throw new Error(await parseError(res))
}

export async function fetchJobFrames(jobId: string): Promise<FramesResponse> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/frames`)
  if (!res.ok) throw new Error(await parseError(res))
  return (await res.json()) as FramesResponse
}

export function getPlyUrl(
  jobId: string,
  download = false,
  version?: number,
): string {
  const base = `/api/jobs/${encodeURIComponent(jobId)}/ply`
  const qs = new URLSearchParams()
  if (download) qs.set('download', '1')
  if (version !== undefined && version > 0) qs.set('v', String(version))
  const str = qs.toString()
  return str ? `${base}?${str}` : base
}

export interface JobEventHandlers {
  onSnapshot: (job: JobDetail, logs: LogEntry[]) => void
  onStatus: (job: JobDetail) => void
  onLog: (entry: LogEntry) => void
  onError?: () => void
}

export function subscribeJobEvents(
  jobId: string,
  handlers: JobEventHandlers,
): () => void {
  const es = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/events`)

  es.addEventListener('snapshot', (ev) => {
    try {
      const payload = JSON.parse((ev as MessageEvent<string>).data) as {
        job: JobDetail
        logs: LogEntry[]
      }
      handlers.onSnapshot(payload.job, payload.logs)
    } catch {
      // ignore malformed payload
    }
  })

  es.addEventListener('status', (ev) => {
    try {
      const job = JSON.parse((ev as MessageEvent<string>).data) as JobDetail
      handlers.onStatus(job)
    } catch {
      // ignore
    }
  })

  es.addEventListener('log', (ev) => {
    try {
      const entry = JSON.parse((ev as MessageEvent<string>).data) as LogEntry
      handlers.onLog(entry)
    } catch {
      // ignore
    }
  })

  es.onerror = () => {
    handlers.onError?.()
  }

  return () => {
    es.close()
  }
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let idx = 0
  let val = bytes
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx += 1
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`
}
