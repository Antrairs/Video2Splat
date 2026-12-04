from typing import Literal

from pydantic import BaseModel, Field, field_validator

StageName = Literal["ffmpeg", "colmap", "brush"]
JobStatus = Literal["queued", "running", "completed", "failed", "cancelled"]
StageStatus = Literal["pending", "running", "completed", "failed", "cancelled"]
MatcherType = Literal["auto", "exhaustive", "sequential"]
MapperType = Literal["global", "incremental"]


class PipelineParams(BaseModel):
    target_frames: int = Field(default=0)
    max_image_size: int = Field(default=0)
    matcher: MatcherType = "auto"
    mapper: MapperType = "global"
    max_num_features: int = Field(default=12288, ge=1024, le=16384)
    sharp_filter: bool = True
    ssim_weight: float = Field(default=0.2, ge=0.0, le=1.0)
    refine_every: int = Field(default=150, ge=50, le=1000)
    total_steps: int = Field(default=7000, ge=1000, le=30000)
    max_splats: int = Field(default=1_000_000, ge=100_000, le=5_000_000)
    sh_degree: int = Field(default=3, ge=0, le=3)

    @field_validator("target_frames")
    @classmethod
    def validate_target_frames(cls, v: int) -> int:
        if v == 0 or 15 <= v <= 500:
            return v
        raise ValueError("target_frames 必须为 0（自动）或 15–500 之间的整数")

    @field_validator("max_image_size")
    @classmethod
    def validate_max_image_size(cls, v: int) -> int:
        if v == 0 or 480 <= v <= 2160:
            return v
        raise ValueError("max_image_size 必须为 0（自动）或 480–2160 之间的整数")


class VideoInfo(BaseModel):
    duration_sec: float | None = None
    width: int | None = None
    height: int | None = None
    fps: float | None = None
    size_bytes: int = 0


class StageInfo(BaseModel):
    name: StageName
    label: str
    status: StageStatus = "pending"
    progress: float = 0.0
    message: str = ""
    started_at: str | None = None
    finished_at: str | None = None
    duration_sec: float | None = None


class CaptureView(BaseModel):
    center: list[float]
    camera_pos: list[float]
    up: list[float]
    radius: float
    front_ratio: float = 1.0
    camera_count: int = 0


class JobResult(BaseModel):
    frame_count: int = 0
    candidate_frames: int | None = None
    effective_max_image_size: int | None = None
    registered_images: int | None = None
    points3d_count: int | None = None
    capture_view: CaptureView | None = None
    ply_available: bool = False
    ply_filename: str | None = None
    ply_size_bytes: int | None = None
    ply_iter: int | None = None
    ply_version: int = 0


class LogEntry(BaseModel):
    ts: str
    stage: str
    stream: Literal["stdout", "stderr", "system"]
    line: str


class JobDetail(BaseModel):
    id: str
    filename: str
    status: JobStatus
    created_at: str
    updated_at: str
    params: PipelineParams
    video_info: VideoInfo
    stages: list[StageInfo]
    overall_progress: float = 0.0
    error: str | None = None
    result: JobResult = Field(default_factory=JobResult)


def default_stages() -> list[StageInfo]:
    return [
        StageInfo(name="ffmpeg", label="FFmpeg 视频抽帧"),
        StageInfo(name="colmap", label="COLMAP 稀疏重建 (SfM)"),
        StageInfo(name="brush", label="Brush 3DGS 训练"),
    ]
