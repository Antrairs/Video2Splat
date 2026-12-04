import asyncio
import json
import re
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import quote

import aiofiles
from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, StreamingResponse

from config import ALLOWED_VIDEO_EXTENSIONS, check_environment
from job_manager import JobManager
from models import JobDetail, MapperType, MatcherType, PipelineParams

FRAME_NAME_RE = re.compile(r"^frame_\d+\.jpg$")

job_manager = JobManager()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    loop = asyncio.get_running_loop()
    job_manager.start(loop)
    try:
        yield
    finally:
        job_manager.shutdown()


app = FastAPI(title="Video2Splat API", version="0.1.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:4173",
        "http://127.0.0.1:4173",
    ],
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _format_sse(event: str, data: object) -> str:
    payload = json.dumps(data, ensure_ascii=False)
    return f"event: {event}\ndata: {payload}\n\n"


@app.get("/api/health")
def get_health(refresh: bool = Query(default=False)):
    env = check_environment(refresh=refresh)
    running, queued = job_manager.count_active()
    return {
        **env,
        "active_jobs": running,
        "queued_jobs": queued,
    }


@app.get("/api/jobs", response_model=list[JobDetail])
def list_jobs():
    return job_manager.list_jobs()


@app.get("/api/jobs/{job_id}", response_model=JobDetail)
def get_job(job_id: str):
    job = job_manager.get_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="任务不存在")
    return job


@app.post("/api/jobs", response_model=JobDetail, status_code=201)
async def create_job(
    file: UploadFile = File(...),
    target_frames: int = Form(default=0),
    max_image_size: int = Form(default=0),
    matcher: MatcherType = Form(default="auto"),
    mapper: MapperType = Form(default="global"),
    max_num_features: int = Form(default=12288),
    sharp_filter: bool = Form(default=True),
    ssim_weight: float = Form(default=0.2),
    refine_every: int = Form(default=150),
    total_steps: int = Form(default=7000),
    max_splats: int = Form(default=1_000_000),
    sh_degree: int = Form(default=3),
):
    orig_name = Path(file.filename or "video.mp4").name
    ext = Path(orig_name).suffix.lower()
    if ext not in ALLOWED_VIDEO_EXTENSIONS:
        await file.close()
        raise HTTPException(
            status_code=400,
            detail=f"不支持的视频格式 '{ext or '无后缀'}'，仅支持 {', '.join(sorted(ALLOWED_VIDEO_EXTENSIONS))}",
        )

    try:
        params = PipelineParams(
            target_frames=target_frames,
            max_image_size=max_image_size,
            matcher=matcher,
            mapper=mapper,
            max_num_features=max_num_features,
            sharp_filter=sharp_filter,
            ssim_weight=ssim_weight,
            refine_every=refine_every,
            total_steps=total_steps,
            max_splats=max_splats,
            sh_degree=sh_degree,
        )
    except Exception as exc:
        await file.close()
        raise HTTPException(status_code=422, detail=f"参数校验失败: {exc}") from exc

    job_id, job_dir = job_manager.create_job_dir()
    dest_path = job_dir / f"input{ext}"
    size_bytes = 0

    try:
        async with aiofiles.open(dest_path, "wb") as out_f:
            while chunk := await file.read(1024 * 1024):
                size_bytes += len(chunk)
                await out_f.write(chunk)
    except Exception as exc:
        dest_path.unlink(missing_ok=True)
        raise HTTPException(status_code=500, detail=f"保存上传视频失败: {exc}") from exc
    finally:
        await file.close()

    if size_bytes == 0:
        dest_path.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="上传的视频文件为空")

    return job_manager.enqueue_job(
        job_id=job_id,
        filename=orig_name,
        size_bytes=size_bytes,
        params=params,
    )


@app.get("/api/jobs/{job_id}/events")
async def stream_job_events(job_id: str, request: Request):
    sub = job_manager.subscribe(job_id)
    if sub is None:
        raise HTTPException(status_code=404, detail="任务不存在")
    snapshot_job, snapshot_logs, queue = sub

    async def event_generator():
        try:
            yield _format_sse(
                "snapshot",
                {
                    "job": snapshot_job.model_dump(),
                    "logs": [entry.model_dump() for entry in snapshot_logs],
                },
            )
            if snapshot_job.status in ("completed", "failed", "cancelled"):
                return

            while True:
                if await request.is_disconnected():
                    break
                try:
                    msg = await asyncio.wait_for(queue.get(), timeout=15.0)
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
                    continue

                event_name = msg["event"]
                data = msg["data"]
                yield _format_sse(event_name, data)

                if event_name == "status" and data.get("status") in ("completed", "failed", "cancelled"):
                    break
        finally:
            job_manager.unsubscribe(job_id, queue)

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.post("/api/jobs/{job_id}/cancel", response_model=JobDetail)
def cancel_job(job_id: str):
    job = job_manager.cancel_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="任务不存在")
    return job


@app.delete("/api/jobs/{job_id}")
def delete_job(job_id: str):
    if not job_manager.delete_job(job_id):
        raise HTTPException(status_code=404, detail="任务不存在")
    return {"ok": True, "id": job_id}


@app.get("/api/jobs/{job_id}/ply")
def download_ply(job_id: str, download: int = Query(default=0)):
    job = job_manager.get_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="任务不存在")
    ply_path = job_manager.get_ply_path(job_id)
    if not ply_path:
        raise HTTPException(status_code=404, detail="该任务尚未生成 .ply 文件")

    stem = Path(job.filename).stem or job_id
    safe_stem = re.sub(r"[^a-zA-Z0-9_\-\u4e00-\u9fff]+", "_", stem).strip("_") or job_id
    download_name = f"{safe_stem}_splat.ply"

    if download == 1:
        return FileResponse(
            path=str(ply_path),
            media_type="application/octet-stream",
            filename=download_name,
        )
    ascii_fallback = re.sub(r"[^a-zA-Z0-9_\-]+", "_", stem).strip("_") or job_id
    encoded_name = quote(download_name)
    return FileResponse(
        path=str(ply_path),
        media_type="application/octet-stream",
        headers={
            "Content-Disposition": f"inline; filename=\"{ascii_fallback}_splat.ply\"; filename*=UTF-8''{encoded_name}",
            "Cache-Control": "no-store",
        },
    )


@app.get("/api/jobs/{job_id}/frames")
def list_job_frames(job_id: str):
    frames_dir = job_manager.get_frames_dir(job_id)
    if frames_dir is None:
        raise HTTPException(status_code=404, detail="任务不存在")

    all_frames = sorted(p.name for p in frames_dir.glob("frame_*.jpg") if p.is_file())
    total = len(all_frames)
    max_sample = 24
    if total <= max_sample:
        sampled = all_frames
    else:
        step = (total - 1) / (max_sample - 1)
        sampled = [all_frames[round(i * step)] for i in range(max_sample)]

    return {
        "total": total,
        "frames": [
            {"filename": name, "url": f"/api/jobs/{job_id}/frames/{name}"}
            for name in sampled
        ],
    }


@app.get("/api/jobs/{job_id}/frames/{filename}")
def get_job_frame(job_id: str, filename: str):
    if not FRAME_NAME_RE.match(filename):
        raise HTTPException(status_code=400, detail="非法帧文件名")
    frames_dir = job_manager.get_frames_dir(job_id)
    if frames_dir is None:
        raise HTTPException(status_code=404, detail="任务不存在")
    frame_path = frames_dir / filename
    if not frame_path.is_file():
        raise HTTPException(status_code=404, detail="帧图片不存在")
    return FileResponse(path=str(frame_path), media_type="image/jpeg")
