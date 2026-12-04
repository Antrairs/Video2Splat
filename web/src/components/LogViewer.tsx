import {
  ArrowDown,
  Check,
  Copy,
  Download,
  Search,
  Terminal,
  WrapText,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { LogEntry } from '../types'

interface LogViewerProps {
  logs: LogEntry[]
  jobId?: string
}

type FilterStage = 'all' | 'ffmpeg' | 'colmap' | 'brush' | 'system'
type LogViewMode = 'compact' | 'raw'

function isNoisyBoilerplate(entry: LogEntry): boolean {
  if (entry.stream === 'system') return false
  const line = entry.line
  if (entry.stage === 'ffmpeg') {
    if (
      /^(Metadata:|minor_version|major_brand|compatible_brands|copyright|handler_name|vendor_id|creation_time|encoder\s*:|Duration:|Stream #|Side data:|displaymatrix:|rotation of|Input #|Output #|Stream mapping:|Press \[q\]|frame=\s*\d+.*dup=)/.test(
        line,
      )
    ) {
      return true
    }
  }
  if (entry.stage === 'colmap') {
    if (
      /\]\s+(Name|Dimensions|Camera|Focal Length|Features):\s+/.test(line) ||
      /\]\s+Elapsed time:\s+0\.00/.test(line)
    ) {
      return true
    }
  }
  if (entry.stage === 'brush') {
    if (
      line.includes('cubecl_runtime::tune') ||
      line.includes('Created wgpu compute server on device Device {') ||
      line.includes('Loaded COLMAP image at path') ||
      line.includes('Load autotune cache') ||
      line.includes('Loaded 0 autotune')
    ) {
      return true
    }
  }
  return false
}

function stageTagColor(stage: string): string {
  switch (stage) {
    case 'ffmpeg':
      return 'border-sky-500/30 bg-sky-500/15 text-sky-300'
    case 'colmap':
      return 'border-amber-500/30 bg-amber-500/15 text-amber-300'
    case 'brush':
      return 'border-purple-500/30 bg-purple-500/15 text-purple-300'
    default:
      return 'border-slate-600/40 bg-slate-700/40 text-slate-300'
  }
}

function lineSeverityStyle(entry: LogEntry): string {
  const lower = entry.line.toLowerCase()
  if (
    lower.includes('error') ||
    lower.includes('failed') ||
    entry.line.includes('失败')
  ) {
    return 'bg-rose-500/10 text-rose-300'
  }
  if (lower.includes('warn') || entry.line.includes('警告')) {
    return 'text-amber-300'
  }
  if (
    entry.line.includes('已完成') ||
    entry.line.includes('Done training') ||
    entry.line.includes('已导出') ||
    entry.line.includes('优选完成')
  ) {
    return 'text-emerald-300'
  }
  if (entry.stream === 'system') {
    return 'text-cyan-200'
  }
  return 'text-slate-300'
}

function formatShortTime(ts: string): string {
  const tIdx = ts.indexOf('T')
  if (tIdx === -1) return ts
  return ts.slice(tIdx + 1, tIdx + 9)
}

export function LogViewer({ logs, jobId }: LogViewerProps) {
  const [filter, setFilter] = useState<FilterStage>('all')
  const [viewMode, setViewMode] = useState<LogViewMode>('compact')
  const [search, setSearch] = useState('')
  const [wrapLines, setWrapLines] = useState(true)
  const [autoScroll, setAutoScroll] = useState(true)
  const [copied, setCopied] = useState(false)

  const scrollBoxRef = useRef<HTMLDivElement | null>(null)

  const stageCounts = useMemo(() => {
    const counts: Record<FilterStage, number> = {
      all: logs.length,
      ffmpeg: 0,
      colmap: 0,
      brush: 0,
      system: 0,
    }
    for (const entry of logs) {
      if (entry.stage === 'ffmpeg') counts.ffmpeg += 1
      else if (entry.stage === 'colmap') counts.colmap += 1
      else if (entry.stage === 'brush') counts.brush += 1
      else counts.system += 1
    }
    return counts
  }, [logs])

  const { visibleLogs, hiddenCount } = useMemo(() => {
    const query = search.trim().toLowerCase()
    let collapsed = 0
    const result: LogEntry[] = []

    for (const entry of logs) {
      if (filter !== 'all' && entry.stage !== filter) continue
      if (viewMode === 'compact' && isNoisyBoilerplate(entry)) {
        collapsed += 1
        continue
      }
      if (query && !entry.line.toLowerCase().includes(query)) continue
      result.push(entry)
    }
    return { visibleLogs: result, hiddenCount: collapsed }
  }, [logs, filter, viewMode, search])

  useEffect(() => {
    if (autoScroll && scrollBoxRef.current) {
      scrollBoxRef.current.scrollTop = scrollBoxRef.current.scrollHeight
    }
  }, [visibleLogs.length, autoScroll])

  const handleScroll = () => {
    const el = scrollBoxRef.current
    if (!el) return
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    if (distFromBottom > 48 && autoScroll) {
      setAutoScroll(false)
    } else if (distFromBottom <= 16 && !autoScroll) {
      setAutoScroll(true)
    }
  }

  const scrollToBottom = () => {
    setAutoScroll(true)
    if (scrollBoxRef.current) {
      scrollBoxRef.current.scrollTop = scrollBoxRef.current.scrollHeight
    }
  }

  const buildPlainText = () =>
    visibleLogs
      .map(
        (l) =>
          `${formatShortTime(l.ts)} [${l.stage.toUpperCase()}] ${l.line}`,
      )
      .join('\n')

  const handleCopy = async () => {
    await navigator.clipboard.writeText(buildPlainText())
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  const handleDownloadLog = () => {
    const content = logs
      .map((l) => `${l.ts} [${l.stage.toUpperCase()}] ${l.line}`)
      .join('\n')
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `video2splat_${jobId ?? 'pipeline'}.log`
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-hidden rounded-2xl border border-slate-800/90 bg-slate-950">
      {/* Top Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 bg-slate-900/75 px-3.5 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="mr-1 flex items-center gap-1.5 text-xs font-semibold text-slate-200">
            <Terminal className="h-4 w-4 text-slate-400" />
            <span>控制台日志</span>
          </div>

          {(['all', 'ffmpeg', 'colmap', 'brush', 'system'] as FilterStage[]).map(
            (key) => (
              <button
                key={key}
                type="button"
                onClick={() => setFilter(key)}
                className={`rounded-md px-2 py-1 text-[11px] font-medium transition ${
                  filter === key
                    ? 'bg-indigo-600 text-white'
                    : 'bg-slate-800/80 text-slate-400 hover:text-slate-200'
                }`}
              >
                {key === 'all' ? '全部' : key.toUpperCase()} ({stageCounts[key]})
              </button>
            ),
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* Compact vs Raw switch */}
          <div className="flex rounded-lg border border-slate-700/80 bg-slate-950 p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setViewMode('compact')}
              className={`rounded-md px-2 py-0.5 transition ${
                viewMode === 'compact'
                  ? 'bg-indigo-600/80 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              精简关键
            </button>
            <button
              type="button"
              onClick={() => setViewMode('raw')}
              className={`rounded-md px-2 py-0.5 transition ${
                viewMode === 'raw'
                  ? 'bg-indigo-600/80 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              全部原始
            </button>
          </div>

          {/* Search box */}
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-slate-500" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索日志..."
              className="w-32 rounded-md border border-slate-700/80 bg-slate-950 py-1 pl-6 pr-6 text-[11px] text-slate-200 placeholder:text-slate-500 focus:w-44 focus:border-indigo-500 focus:outline-none"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => setWrapLines((v) => !v)}
            title="切换自动换行"
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] transition ${
              wrapLines
                ? 'bg-slate-700 text-slate-100'
                : 'bg-slate-800 text-slate-400 hover:text-slate-200'
            }`}
          >
            <WrapText className="h-3 w-3" />
          </button>

          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 rounded-md bg-slate-800 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-700"
          >
            {copied ? (
              <Check className="h-3 w-3 text-emerald-400" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>

          <button
            type="button"
            onClick={handleDownloadLog}
            title="导出完整 .log 文件"
            className="inline-flex items-center gap-1 rounded-md bg-slate-800 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-700"
          >
            <Download className="h-3 w-3" />
            <span className="hidden sm:inline">.log</span>
          </button>
        </div>
      </div>

      {/* Hidden noise notice bar */}
      {viewMode === 'compact' && hiddenCount > 0 && (
        <div className="flex shrink-0 items-center justify-between border-b border-slate-800/60 bg-slate-900/40 px-3.5 py-1 text-[11px] text-slate-400">
          <span>已自动折叠 {hiddenCount} 条重复元数据/底层调试日志</span>
          <button
            type="button"
            onClick={() => setViewMode('raw')}
            className="text-indigo-400 hover:underline"
          >
            查看全部原始输出
          </button>
        </div>
      )}

      {/* Log list */}
      <div
        ref={scrollBoxRef}
        onScroll={handleScroll}
        className={`min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain p-3 font-mono text-[11.5px] leading-5 ${
          wrapLines ? 'overflow-x-hidden' : 'overflow-x-auto'
        }`}
      >
        {visibleLogs.length === 0 ? (
          <div className="py-12 text-center text-slate-500">
            {logs.length === 0
              ? '等待子进程输出日志...'
              : '当前筛选条件下没有匹配的日志行'}
          </div>
        ) : (
          visibleLogs.map((entry, i) => (
            <div
              key={`${entry.ts}-${i}`}
              className={`flex items-start gap-2 rounded px-1.5 py-0.5 hover:bg-slate-900/80 ${lineSeverityStyle(
                entry,
              )}`}
            >
              <span className="shrink-0 select-none text-[10.5px] text-slate-500">
                {formatShortTime(entry.ts)}
              </span>
              <span
                className={`mt-0.5 shrink-0 select-none rounded border px-1.5 text-[10px] uppercase leading-4 ${stageTagColor(
                  entry.stage,
                )}`}
              >
                {entry.stage}
              </span>
              <span
                className={
                  wrapLines ? 'min-w-0 flex-1 break-all' : 'whitespace-pre'
                }
              >
                {entry.line}
              </span>
            </div>
          ))
        )}
      </div>

      {/* Scroll-to-bottom floating pill when user scrolled up */}
      {!autoScroll && visibleLogs.length > 0 && (
        <button
          type="button"
          onClick={scrollToBottom}
          className="absolute bottom-3.5 right-4 inline-flex items-center gap-1 rounded-full border border-indigo-500/40 bg-indigo-600/90 px-3 py-1.5 text-[11px] font-medium text-white shadow-lg backdrop-blur transition hover:bg-indigo-500"
        >
          <ArrowDown className="h-3 w-3" />
          <span>回到底部</span>
        </button>
      )}
    </div>
  )
}
