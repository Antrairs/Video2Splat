import asyncio
import json
import os
import queue
import shutil
import subprocess
import sys
import threading
import time
import uuid
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from config import ALLOWED_VIDEO_EXTENSIONS, JOBS_DIR
from models import (
    JobDetail,
    LogEntry,
    PipelineParams,
    StageName,
    VideoInfo,
    default_stages,
)
from pipeline import (
    JobCancelledError,
    PipelineError,
    _kill_process_tree,
    compute_capture_view,
    compute_overall_progress,
    run_brush_stage,
    run_colmap_stage,
    run_ffmpeg_stage,
)

MAX_LOGS_PER_JOB = 2000


def _now_iso() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    content = json.dumps(payload, ensure_ascii=False, indent=2)
    tmp_path = path.with_name(f"{path.name}.{uuid.uuid4().hex[:8]}.tmp")
    try:
        tmp_path.write_text(content, encoding="utf-8")
        last_err: OSError | None = None
        for attempt in range(8):
            try:
                os.replace(tmp_path, path)
                return
            except OSError as exc:
                last_err = exc
                time.sleep(0.02 * (attempt + 1))

        # Fallback: direct overwrite if external reader temporarily blocks rename-over on Windows
        tmp_path.unlink(missing_ok=True)
        for attempt in range(3):
            try:
                path.write_text(content, encoding="utf-8")
                return
            except OSError as exc:
                last_err = exc
                time.sleep(0.03 * (attempt + 1))

        if last_err is not None:
            raise last_err
    finally:
        tmp_path.unlink(missing_ok=True)


class JobManager:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._jobs: dict[str, JobDetail] = {}
        self._logs: dict[str, deque[LogEntry]] = {}
        self._subscribers: dict[str, list[asyncio.Queue[dict[str, Any]]]] = {}
        self._cancel_flags: dict[str, bool] = {}
        self._active_procs: dict[str, subprocess.Popen[bytes] | None] = {}
        self._persisted_ply_versions: dict[str, int] = {}
        self._queue: queue.Queue[str | None] = queue.Queue()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._stop_requested = False
        self._worker: threading.Thread | None = None

    def start(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop
        self._load_existing_jobs()
        self._stop_requested = False
        self._worker = threading.Thread(target=self._worker_loop, name="video2splat-worker", daemon=True)
        self._worker.start()

    def shutdown(self) -> None:
        self._stop_requested = True
        with self._lock:
            for job_id, proc in list(self._active_procs.items()):
                self._cancel_flags[job_id] = True
                if proc is not None:
                    _kill_process_tree(proc)
        self._queue.put(None)
        if self._worker and self._worker.is_alive():
            self._worker.join(timeout=3.0)

    def _load_existing_jobs(self) -> None:
        if not JOBS_DIR.is_dir():
            return
        for job_dir in JOBS_DIR.iterdir():
            if not job_dir.is_dir():
                continue
            meta_file = job_dir / "job.json"
            if not meta_file.is_file():
                continue
            try:
                job = JobDetail.model_validate_json(meta_file.read_text(encoding="utf-8"))
                if job.status in ("queued", "running"):
                    job.status = "failed"
                    job.error = "服务重启导致任务中断"
                    job.updated_at = _now_iso()
                    for st in job.stages:
                        if st.status == "running":
                            st.status = "failed"
                            st.message = "服务重启中断"
                    _atomic_write_json(meta_file, job.model_dump())

                if job.result.capture_view is None:
                    sparse_zero = job_dir / "dataset" / "sparse" / "0"
                    if (sparse_zero / "images.bin").is_file():
                        job.result.capture_view = compute_capture_view(sparse_zero)

                self._jobs[job.id] = job
                log_buf: deque[LogEntry] = deque(maxlen=MAX_LOGS_PER_JOB)
                log_file = job_dir / "pipeline.log"
                if log_file.is_file():
                    with log_file.open("r", encoding="utf-8", errors="replace") as f:
                        for raw_line in f:
                            raw_line = raw_line.strip()
                            if not raw_line:
                                continue
                            try:
                                log_buf.append(LogEntry.model_validate_json(raw_line))
                            except Exception:
                                pass
                self._logs[job.id] = log_buf
            except Exception:
                continue

    def _job_dir(self, job_id: str) -> Path:
        return JOBS_DIR / job_id

    def _persist_job(self, job: JobDetail) -> None:
        job_dir = self._job_dir(job.id)
        job_dir.mkdir(parents=True, exist_ok=True)
        try:
            _atomic_write_json(job_dir / "job.json", job.model_dump())
            self._persisted_ply_versions[job.id] = job.result.ply_version
        except OSError as exc:
            print(f"[Video2Splat] 持久化 job.json 失败 ({job.id}): {exc}", file=sys.stderr)

    def _push_sse(self, job_id: str, event: str, data: dict[str, Any]) -> None:
        loop = self._loop
        if loop is None or loop.is_closed():
            return
        with self._lock:
            queues = list(self._subscribers.get(job_id, ()))
        for q in queues:
            loop.call_soon_threadsafe(q.put_nowait, {"event": event, "data": data})

    def create_job_dir(self) -> tuple[str, Path]:
        job_id = uuid.uuid4().hex[:12]
        job_dir = self._job_dir(job_id)
        job_dir.mkdir(parents=True, exist_ok=True)
        return job_id, job_dir

    def enqueue_job(
        self,
        *,
        job_id: str,
        filename: str,
        size_bytes: int,
        params: PipelineParams,
    ) -> JobDetail:
        now = _now_iso()
        job = JobDetail(
            id=job_id,
            filename=filename,
            status="queued",
            created_at=now,
            updated_at=now,
            params=params,
            video_info=VideoInfo(size_bytes=size_bytes),
            stages=default_stages(),
            overall_progress=0.0,
        )
        with self._lock:
            self._jobs[job_id] = job
            self._logs[job_id] = deque(maxlen=MAX_LOGS_PER_JOB)
            self._cancel_flags[job_id] = False
            self._persist_job(job)

        self._append_log(job_id, "system", "system", f"任务已创建并加入队列: {filename} ({size_bytes / (1024 * 1024):.2f} MB)")
        self._queue.put(job_id)
        return job.model_copy(deep=True)

    def list_jobs(self) -> list[JobDetail]:
        with self._lock:
            jobs = [j.model_copy(deep=True) for j in self._jobs.values()]
        jobs.sort(key=lambda j: j.created_at, reverse=True)
        return jobs

    def get_job(self, job_id: str) -> JobDetail | None:
        with self._lock:
            job = self._jobs.get(job_id)
            return job.model_copy(deep=True) if job else None

    def get_logs(self, job_id: str) -> list[LogEntry]:
        with self._lock:
            return list(self._logs.get(job_id, ()))

    def count_active(self) -> tuple[int, int]:
        with self._lock:
            running = sum(1 for j in self._jobs.values() if j.status == "running")
            queued = sum(1 for j in self._jobs.values() if j.status == "queued")
        return running, queued

    def subscribe(self, job_id: str) -> tuple[JobDetail, list[LogEntry], asyncio.Queue[dict[str, Any]]] | None:
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return None
            self._subscribers.setdefault(job_id, []).append(q)
            snapshot_job = job.model_copy(deep=True)
            snapshot_logs = list(self._logs.get(job_id, ()))
        return snapshot_job, snapshot_logs, q

    def unsubscribe(self, job_id: str, q: asyncio.Queue[dict[str, Any]]) -> None:
        with self._lock:
            subs = self._subscribers.get(job_id)
            if subs and q in subs:
                subs.remove(q)

    def cancel_job(self, job_id: str) -> JobDetail | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return None
            if job.status in ("completed", "failed", "cancelled"):
                return job.model_copy(deep=True)

            self._cancel_flags[job_id] = True
            proc = self._active_procs.get(job_id)
            if proc is not None:
                _kill_process_tree(proc)

            if job.status == "queued":
                job.status = "cancelled"
                job.updated_at = _now_iso()
                job.error = "任务已被用户取消"
                for st in job.stages:
                    if st.status in ("pending", "running"):
                        st.status = "cancelled"
                self._persist_job(job)
                snapshot = job.model_copy(deep=True)
                self._push_sse(job_id, "status", snapshot.model_dump())
            else:
                snapshot = job.model_copy(deep=True)

        self._append_log(job_id, "system", "system", "收到取消请求，正在中止任务...")
        return snapshot

    def delete_job(self, job_id: str) -> bool:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return False
            self._cancel_flags[job_id] = True
            proc = self._active_procs.get(job_id)
            if proc is not None:
                _kill_process_tree(proc)

        # Wait briefly if currently running so files are unlocked before rmtree on Windows
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            with self._lock:
                cur = self._jobs.get(job_id)
                if cur is None or cur.status != "running":
                    break
            time.sleep(0.1)

        with self._lock:
            self._jobs.pop(job_id, None)
            self._logs.pop(job_id, None)
            self._subscribers.pop(job_id, None)
            self._cancel_flags.pop(job_id, None)
            self._active_procs.pop(job_id, None)
            self._persisted_ply_versions.pop(job_id, None)

        job_dir = self._job_dir(job_id)
        if job_dir.exists():
            shutil.rmtree(job_dir, ignore_errors=True)
        return True

    def get_ply_path(self, job_id: str) -> Path | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job or not job.result.ply_available or not job.result.ply_filename:
                return None
            filename = job.result.ply_filename
        path = self._job_dir(job_id) / "output" / filename
        return path if path.is_file() else None

    def get_frames_dir(self, job_id: str) -> Path | None:
        with self._lock:
            if job_id not in self._jobs:
                return None
        input_dir = self._job_dir(job_id) / "input"
        return input_dir if input_dir.is_dir() else None

    def _find_input_video(self, job_dir: Path) -> Path | None:
        for ext in ALLOWED_VIDEO_EXTENSIONS:
            candidate = job_dir / f"input{ext}"
            if candidate.is_file():
                return candidate
        for candidate in job_dir.glob("input.*"):
            if candidate.is_file():
                return candidate
        return None

    def _append_log(self, job_id: str, stage: str, stream: str, line: str) -> None:
        entry = LogEntry(
            ts=_now_iso(),
            stage=stage,
            stream="system" if stream == "system" else ("stderr" if stream == "stderr" else "stdout"),
            line=line,
        )
        with self._lock:
            if job_id not in self._jobs:
                return
            buf = self._logs.setdefault(job_id, deque(maxlen=MAX_LOGS_PER_JOB))
            buf.append(entry)
            log_file = self._job_dir(job_id) / "pipeline.log"
            try:
                with log_file.open("a", encoding="utf-8") as f:
                    f.write(entry.model_dump_json() + "\n")
            except OSError:
                pass
        self._push_sse(job_id, "log", entry.model_dump())

    def _update_stage(
        self,
        job_id: str,
        stage_name: StageName,
        patch: dict[str, Any],
        *,
        persist: bool = False,
    ) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return
            for st in job.stages:
                if st.name == stage_name:
                    for key, val in patch.items():
                        setattr(st, key, val)
                    break
            job.overall_progress = compute_overall_progress(job)
            job.updated_at = _now_iso()
            should_persist = (
                persist
                or ("status" in patch)
                or (job.result.ply_version != self._persisted_ply_versions.get(job_id, 0))
            )
            if should_persist:
                self._persist_job(job)
            snapshot = job.model_copy(deep=True)
        self._push_sse(job_id, "status", snapshot.model_dump())

    def _emit_job(self, job_id: str) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return
            job.overall_progress = compute_overall_progress(job)
            job.updated_at = _now_iso()
            self._persist_job(job)
            snapshot = job.model_copy(deep=True)
        self._push_sse(job_id, "status", snapshot.model_dump())

    def _worker_loop(self) -> None:
        while not self._stop_requested:
            try:
                job_id = self._queue.get(timeout=0.5)
            except queue.Empty:
                continue

            if job_id is None:
                break

            try:
                self._execute_job(job_id)
            except Exception as exc:
                self._append_log(job_id, "system", "system", f"后台工作线程异常: {exc}")
            finally:
                self._queue.task_done()

    def _execute_job(self, job_id: str) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job or job.status == "cancelled" or self._cancel_flags.get(job_id):
                return
            job.status = "running"
            job.updated_at = _now_iso()
            self._persist_job(job)
            snapshot = job.model_copy(deep=True)
        self._push_sse(job_id, "status", snapshot.model_dump())

        job_dir = self._job_dir(job_id)
        video_path = self._find_input_video(job_dir)
        if not video_path:
            self._mark_failed(job_id, None, "未找到上传的视频源文件")
            return

        current_stage: StageName | None = None

        def is_cancelled() -> bool:
            return self._stop_requested or self._cancel_flags.get(job_id, False)

        def register_process(proc: subprocess.Popen[bytes] | None) -> None:
            with self._lock:
                self._active_procs[job_id] = proc

        def update_stage(stage: StageName, patch: dict[str, Any]) -> None:
            self._update_stage(job_id, stage, patch)

        def log_system(stage: StageName, msg: str) -> None:
            self._append_log(job_id, stage, "system", msg)

        def log_raw(stage: StageName, line: str) -> None:
            self._append_log(job_id, stage, "stdout", line)

        try:
            # Stage 1: FFmpeg
            current_stage = "ffmpeg"
            t0 = time.monotonic()
            self._update_stage(job_id, "ffmpeg", {"status": "running", "started_at": _now_iso(), "progress": 1.0, "message": "准备抽帧..."})
            input_dir = run_ffmpeg_stage(
                job=job,
                job_dir=job_dir,
                video_path=video_path,
                update_stage=update_stage,
                log_system=log_system,
                log_raw=log_raw,
                register_process=register_process,
                is_cancelled=is_cancelled,
            )
            self._update_stage(
                job_id,
                "ffmpeg",
                {
                    "status": "completed",
                    "progress": 100.0,
                    "message": f"已完成：提取 {job.result.frame_count} 帧",
                    "finished_at": _now_iso(),
                    "duration_sec": round(time.monotonic() - t0, 1),
                },
            )

            # Stage 2: COLMAP
            current_stage = "colmap"
            t1 = time.monotonic()
            self._update_stage(
                job_id,
                "colmap",
                {"status": "running", "started_at": _now_iso(), "progress": 1.0, "message": "启动 COLMAP SfM..."},
            )
            dataset_dir = run_colmap_stage(
                job=job,
                job_dir=job_dir,
                input_dir=input_dir,
                update_stage=update_stage,
                log_system=log_system,
                log_raw=log_raw,
                register_process=register_process,
                is_cancelled=is_cancelled,
            )
            self._update_stage(
                job_id,
                "colmap",
                {
                    "status": "completed",
                    "progress": 100.0,
                    "message": f"已完成：注册 {job.result.registered_images or '?'}/{job.result.frame_count} 张图像，{job.result.points3d_count or '?'} 个 3D 点",
                    "finished_at": _now_iso(),
                    "duration_sec": round(time.monotonic() - t1, 1),
                },
            )

            # Stage 3: Brush
            current_stage = "brush"
            t2 = time.monotonic()
            self._update_stage(
                job_id,
                "brush",
                {"status": "running", "started_at": _now_iso(), "progress": 1.0, "message": "启动 Brush 3DGS 训练..."},
            )
            run_brush_stage(
                job=job,
                job_dir=job_dir,
                dataset_dir=dataset_dir,
                update_stage=update_stage,
                log_system=log_system,
                log_raw=log_raw,
                register_process=register_process,
                is_cancelled=is_cancelled,
            )
            self._update_stage(
                job_id,
                "brush",
                {
                    "status": "completed",
                    "progress": 100.0,
                    "message": f"已完成：{job.result.ply_filename}",
                    "finished_at": _now_iso(),
                    "duration_sec": round(time.monotonic() - t2, 1),
                },
            )

            with self._lock:
                job.status = "completed"
                job.overall_progress = 100.0
                job.updated_at = _now_iso()
                self._persist_job(job)
                done_snapshot = job.model_copy(deep=True)
            self._append_log(job_id, "system", "system", "全流程三维高斯重建已完成！可在 3DGS Viewer 中预览或导出 .ply。")
            self._push_sse(job_id, "status", done_snapshot.model_dump())

        except JobCancelledError:
            with self._lock:
                job.status = "cancelled"
                job.error = "任务已被用户取消"
                job.updated_at = _now_iso()
                for st in job.stages:
                    if st.status in ("running", "pending"):
                        st.status = "cancelled"
                        if not st.finished_at and st.started_at:
                            st.finished_at = _now_iso()
                self._persist_job(job)
                cancel_snapshot = job.model_copy(deep=True)
            self._append_log(job_id, current_stage or "system", "system", "任务已取消")
            self._push_sse(job_id, "status", cancel_snapshot.model_dump())

        except PipelineError as exc:
            self._mark_failed(job_id, current_stage, str(exc))
        except Exception as exc:
            self._mark_failed(job_id, current_stage, f"未知错误: {exc}")

    def _mark_failed(self, job_id: str, stage: StageName | None, message: str) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return
            job.status = "failed"
            job.error = message
            job.updated_at = _now_iso()
            for st in job.stages:
                if stage and st.name == stage:
                    st.status = "failed"
                    st.message = message
                    st.finished_at = _now_iso()
            self._persist_job(job)
            snapshot = job.model_copy(deep=True)
        self._append_log(job_id, stage or "system", "system", f"失败: {message}")
        self._push_sse(job_id, "status", snapshot.model_dump())
