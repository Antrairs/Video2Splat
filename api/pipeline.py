import concurrent.futures
import json
import math
import os
import re
import shutil
import statistics
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Callable

from config import (
    find_brush,
    find_colmap,
    find_ffmpeg,
    find_ffprobe,
    get_brush_env,
    get_colmap_env,
)
from models import CaptureView, JobDetail, StageName

STAGE_WEIGHTS: dict[StageName, float] = {
    "ffmpeg": 0.15,
    "colmap": 0.35,
    "brush": 0.50,
}

ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[a-zA-Z]")
FFMPEG_TIME_RE = re.compile(r"time=(\d+):(\d+):(\d+(?:\.\d+)?)")
COLMAP_PROCESSED_RE = re.compile(r"Processed file \[(\d+)/(\d+)\]")
COLMAP_MATCH_BLOCK_RE = re.compile(r"Matching (?:block|image) \[(\d+)/(\d+)\]")
COLMAP_REGISTER_RE = re.compile(r"Registering image #\d+ \((\d+)\)")
BRUSH_RATIO_RE = re.compile(r"(?:step|iter(?:ation)?s?)?[:=\s\[](\d+)\s*/\s*(\d+)", re.IGNORECASE)
BRUSH_STEP_RE = re.compile(r"(?:step|iter(?:ation)?)\s*[:=#]\s*(\d+)", re.IGNORECASE)
BRUSH_PCT_RE = re.compile(r"(\d+(?:\.\d+)?)%")
EXPORT_ITER_RE = re.compile(r"^export_(\d+)\.ply$")


class JobCancelledError(RuntimeError):
    """Raised when the user cancels a running reconstruction job."""


class PipelineError(RuntimeError):
    """Raised with a clear message when a pipeline stage fails."""


def compute_overall_progress(job: JobDetail) -> float:
    total = 0.0
    for stage in job.stages:
        weight = STAGE_WEIGHTS.get(stage.name, 0.0)
        total += weight * max(0.0, min(100.0, stage.progress))
    return round(total, 1)


def read_colmap_bin_count(bin_path: Path) -> int | None:
    """Read the leading uint64 element count from COLMAP images.bin / points3D.bin."""
    if not bin_path.is_file():
        return None
    try:
        with bin_path.open("rb") as f:
            header = f.read(8)
        if len(header) < 8:
            return None
        return int(struct.unpack("<Q", header)[0])
    except OSError:
        return None


def ensure_brush_sparse_layout(dataset_dir: Path) -> Path:
    """Ensure COLMAP undistorted model files sit inside <dataset_dir>/sparse/0/ for Brush 0.3.0."""
    sparse_dir = dataset_dir / "sparse"
    target_dir = sparse_dir / "0"
    target_dir.mkdir(parents=True, exist_ok=True)

    for ext in ("bin", "txt"):
        for name in ("cameras", "images", "points3D"):
            src = sparse_dir / f"{name}.{ext}"
            dst = target_dir / f"{name}.{ext}"
            if src.is_file():
                shutil.move(str(src), str(dst))
    return target_dir


def _qvec2rotmat(qvec: tuple[float, float, float, float]) -> list[list[float]]:
    w, x, y, z = qvec
    return [
        [1.0 - 2.0 * y * y - 2.0 * z * z, 2.0 * x * y - 2.0 * w * z, 2.0 * x * z + 2.0 * w * y],
        [2.0 * x * y + 2.0 * w * z, 1.0 - 2.0 * x * x - 2.0 * z * z, 2.0 * y * z - 2.0 * w * x],
        [2.0 * x * z - 2.0 * w * y, 2.0 * y * z + 2.0 * w * x, 1.0 - 2.0 * x * x - 2.0 * y * y],
    ]


def _solve_linear3(mat_a: list[list[float]], vec_b: list[float]) -> list[float] | None:
    aug = [mat_a[i][:] + [vec_b[i]] for i in range(3)]
    for col in range(3):
        piv = max(range(col, 3), key=lambda r: abs(aug[r][col]))
        aug[col], aug[piv] = aug[piv], aug[col]
        if abs(aug[col][col]) < 1e-9:
            return None
        for r in range(col + 1, 3):
            factor = aug[r][col] / aug[col][col]
            for c in range(col, 4):
                aug[r][c] -= factor * aug[col][c]
    sol = [0.0, 0.0, 0.0]
    for i in range(2, -1, -1):
        sol[i] = (aug[i][3] - sum(aug[i][j] * sol[j] for j in range(i + 1, 3))) / aug[i][i]
    return sol if all(math.isfinite(v) for v in sol) else None


def _normalize3(vec: list[float], fallback: list[float]) -> list[float]:
    norm = math.sqrt(vec[0] * vec[0] + vec[1] * vec[1] + vec[2] * vec[2])
    if norm <= 1e-8 or not math.isfinite(norm):
        return fallback[:]
    return [vec[0] / norm, vec[1] / norm, vec[2] / norm]


def _read_colmap_points3d_median(points_bin: Path) -> list[float] | None:
    if not points_bin.is_file():
        return None
    xs: list[float] = []
    ys: list[float] = []
    zs: list[float] = []
    try:
        with points_bin.open("rb") as f:
            hdr = f.read(8)
            if len(hdr) < 8:
                return None
            count = struct.unpack("<Q", hdr)[0]
            for _ in range(count):
                rec = f.read(32)
                if len(rec) < 32:
                    break
                _, x, y, z = struct.unpack("<Q3d", rec)
                f.seek(11, 1)
                tlen_raw = f.read(8)
                if len(tlen_raw) < 8:
                    break
                tlen = struct.unpack("<Q", tlen_raw)[0]
                f.seek(tlen * 8, 1)
                if math.isfinite(x) and math.isfinite(y) and math.isfinite(z):
                    xs.append(x)
                    ys.append(y)
                    zs.append(z)
    except OSError:
        return None
    if len(xs) < 10:
        return None
    return [statistics.median(xs), statistics.median(ys), statistics.median(zs)]


def compute_capture_view(sparse_dir: Path) -> CaptureView | None:
    """Compute subject center, upright vector, and opening viewpoint from COLMAP images.bin."""
    images_bin = sparse_dir / "images.bin"
    if not images_bin.is_file():
        return None

    cams: list[tuple[str, list[float], list[float], list[float]]] = []
    try:
        with images_bin.open("rb") as f:
            hdr = f.read(8)
            if len(hdr) < 8:
                return None
            num_imgs = struct.unpack("<Q", hdr)[0]
            for _ in range(num_imgs):
                rec = f.read(64)
                if len(rec) < 64:
                    break
                _img_id, qw, qx, qy, qz, tx, ty, tz, _cam_id = struct.unpack("<I7dI", rec)
                name_bytes = bytearray()
                while True:
                    ch = f.read(1)
                    if not ch or ch == b"\x00":
                        break
                    name_bytes.extend(ch)
                npts_raw = f.read(8)
                if len(npts_raw) < 8:
                    break
                npts = struct.unpack("<Q", npts_raw)[0]
                f.seek(npts * 24, 1)

                rot = _qvec2rotmat((qw, qx, qy, qz))
                cam_c = [-(rot[0][j] * tx + rot[1][j] * ty + rot[2][j] * tz) for j in range(3)]
                fwd = _normalize3([rot[2][0], rot[2][1], rot[2][2]], [0.0, 0.0, 1.0])
                up = _normalize3([-rot[1][0], -rot[1][1], -rot[1][2]], [0.0, -1.0, 0.0])
                if all(math.isfinite(v) for v in cam_c):
                    cams.append((name_bytes.decode("utf-8", errors="replace"), cam_c, fwd, up))
    except OSError:
        return None

    if len(cams) < 2:
        return None

    cams.sort(key=lambda item: item[0])
    mean_up = _normalize3([sum(c[3][k] for c in cams) for k in range(3)], [0.0, -1.0, 0.0])

    mat_a = [[0.0, 0.0, 0.0] for _ in range(3)]
    vec_b = [0.0, 0.0, 0.0]
    for _, cam_c, fwd, _ in cams:
        for i in range(3):
            for j in range(3):
                proj = (1.0 if i == j else 0.0) - fwd[i] * fwd[j]
                mat_a[i][j] += proj
                vec_b[i] += proj * cam_c[j]
    p_ray = _solve_linear3(mat_a, vec_b)

    cam_centroid = [sum(c[1][k] for c in cams) / len(cams) for k in range(3)]
    cam_spread = max(0.1, statistics.median(math.dist(c[1], cam_centroid) for c in cams))

    def eval_center(cand: list[float]) -> tuple[float, float]:
        dists = [math.dist(c[1], cand) for c in cams]
        front = sum(
            1
            for _, cam_c, fwd, _ in cams
            if sum((cand[k] - cam_c[k]) * fwd[k] for k in range(3)) > 0.0
        ) / len(cams)
        return statistics.median(dists), front

    center: list[float] | None = None
    med_dist = 0.0
    front_ratio = 0.0
    if p_ray is not None:
        med_dist, front_ratio = eval_center(p_ray)
        if front_ratio >= 0.60 and 0.05 < med_dist <= max(80.0, cam_spread * 25.0):
            center = p_ray

    if center is None:
        pts_med = _read_colmap_points3d_median(sparse_dir / "points3D.bin")
        if pts_med is not None:
            center = pts_med
        else:
            mean_fwd = _normalize3([sum(c[2][k] for c in cams) for k in range(3)], [0.0, 0.0, 1.0])
            step = max(1.0, cam_spread)
            center = [cam_centroid[k] + mean_fwd[k] * step for k in range(3)]
        med_dist, front_ratio = eval_center(center)

    if med_dist <= 0.05:
        med_dist = max(1.0, cam_spread * 1.5)

    unit_dirs: list[tuple[tuple[str, list[float], list[float], list[float]], list[float], float]] = []
    for cam in cams:
        diff = [cam[1][k] - center[k] for k in range(3)]
        dist = math.sqrt(diff[0] * diff[0] + diff[1] * diff[1] + diff[2] * diff[2])
        if dist > 1e-6:
            unit_dirs.append((cam, [diff[0] / dist, diff[1] / dist, diff[2] / dist], dist))

    if unit_dirs:
        mean_dir = [sum(item[1][k] for item in unit_dirs) / len(unit_dirs) for k in range(3)]
        md_len = math.sqrt(sum(v * v for v in mean_dir))
        if md_len >= 0.25:
            target_dir = [v / md_len for v in mean_dir]
            best_cam, best_dir, best_dist = max(
                unit_dirs,
                key=lambda item: sum(item[1][k] * target_dir[k] for k in range(3)),
            )
        else:
            best_cam, best_dir, best_dist = unit_dirs[0]
        del best_cam
    else:
        best_dir = _normalize3([-cams[0][2][k] for k in range(3)], [0.0, 0.0, 1.0])
        best_dist = med_dist

    view_dist = max(0.35, min(max(best_dist, med_dist * 0.75), med_dist * 1.15) * 1.05)
    camera_pos = [center[k] + best_dir[k] * view_dist for k in range(3)]
    radius = max(0.35, min(25.0, med_dist * 0.55))

    return CaptureView(
        center=[round(v, 4) for v in center],
        camera_pos=[round(v, 4) for v in camera_pos],
        up=[round(v, 4) for v in mean_up],
        radius=round(radius, 4),
        front_ratio=round(front_ratio, 4),
        camera_count=len(cams),
    )


def _kill_process_tree(proc: subprocess.Popen[bytes]) -> None:
    if proc.poll() is not None:
        return
    if sys.platform == "win32":
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                capture_output=True,
                timeout=5,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
        except Exception:
            pass
    try:
        proc.kill()
    except Exception:
        pass


def _stream_lines(pipe) -> list[str]:
    """Unused placeholder; reading happens inline in run_subprocess."""
    return []


def run_subprocess(
    cmd: list[str],
    *,
    cwd: Path,
    env: dict[str, str] | None,
    stage: StageName,
    on_line: Callable[[str], None],
    register_process: Callable[[subprocess.Popen[bytes] | None], None],
    is_cancelled: Callable[[], bool],
    log_raw: Callable[[StageName, str], None],
) -> int:
    """Execute a subprocess via Popen, splitting output on both CR and LF for live progress."""
    if is_cancelled():
        raise JobCancelledError("任务已取消")

    creationflags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    proc = subprocess.Popen(
        cmd,
        cwd=str(cwd),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        stdin=subprocess.DEVNULL,
        bufsize=0,
        creationflags=creationflags,
    )
    register_process(proc)

    try:
        assert proc.stdout is not None
        buffer = bytearray()
        while True:
            if is_cancelled():
                _kill_process_tree(proc)
                raise JobCancelledError("任务已取消")

            chunk = proc.stdout.read(1)
            if not chunk:
                break

            if chunk in (b"\n", b"\r"):
                if buffer:
                    raw_line = buffer.decode("utf-8", errors="replace")
                    buffer.clear()
                    clean = ANSI_RE.sub("", raw_line).strip()
                    if clean:
                        log_raw(stage, clean)
                        on_line(clean)
            else:
                buffer.extend(chunk)
                if len(buffer) > 8192:
                    raw_line = buffer.decode("utf-8", errors="replace")
                    buffer.clear()
                    clean = ANSI_RE.sub("", raw_line).strip()
                    if clean:
                        log_raw(stage, clean)
                        on_line(clean)

        if buffer:
            raw_line = buffer.decode("utf-8", errors="replace")
            clean = ANSI_RE.sub("", raw_line).strip()
            if clean:
                log_raw(stage, clean)
                on_line(clean)

        returncode = proc.wait()
        if is_cancelled():
            raise JobCancelledError("任务已取消")
        return returncode
    finally:
        register_process(None)
        if proc.stdout is not None:
            try:
                proc.stdout.close()
            except Exception:
                pass


def _probe_video(ffprobe_bin: Path, video_path: Path) -> tuple[float | None, int | None, int | None, float | None]:
    creationflags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    proc = subprocess.run(
        [
            str(ffprobe_bin),
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            str(video_path),
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=15,
        creationflags=creationflags,
    )
    if proc.returncode != 0 or not proc.stdout.strip():
        return None, None, None, None

    data = json.loads(proc.stdout)
    fmt = data.get("format") or {}
    streams = data.get("streams") or []
    v_stream = next((s for s in streams if s.get("codec_type") == "video"), None)

    duration: float | None = None
    if fmt.get("duration"):
        try:
            duration = float(fmt["duration"])
        except ValueError:
            pass
    if duration is None and v_stream and v_stream.get("duration"):
        try:
            duration = float(v_stream["duration"])
        except ValueError:
            pass

    width = int(v_stream["width"]) if v_stream and v_stream.get("width") else None
    height = int(v_stream["height"]) if v_stream and v_stream.get("height") else None

    fps: float | None = None
    if v_stream:
        rate_str = v_stream.get("avg_frame_rate") or v_stream.get("r_frame_rate")
        if rate_str and "/" in rate_str:
            num_s, den_s = rate_str.split("/", 1)
            try:
                num, den = float(num_s), float(den_s)
                if den > 0:
                    fps = round(num / den, 2)
            except ValueError:
                pass
    return duration, width, height, fps


def _select_best_sparse_model(sparse_root: Path) -> Path | None:
    if not sparse_root.is_dir():
        return None
    candidates: list[tuple[int, int, int, Path]] = []
    for sub in sparse_root.iterdir():
        if not sub.is_dir():
            continue
        images_bin = sub / "images.bin"
        if images_bin.is_file():
            reg_count = read_colmap_bin_count(images_bin) or 0
            pts_count = read_colmap_bin_count(sub / "points3D.bin") or 0
            candidates.append((reg_count, pts_count, images_bin.stat().st_size, sub))
    if not candidates:
        return None
    candidates.sort(key=lambda item: (item[0], item[1], item[2]), reverse=True)
    return candidates[0][3]


def _is_better_sparse_model(cand_reg: int, cand_pts: int, base_reg: int, base_pts: int) -> bool:
    """Compare two sparse SfM reconstructions by registered image count and 3D point density."""
    if base_reg <= 0 and cand_reg > 0:
        return True
    if cand_reg > base_reg and cand_pts >= int(base_pts * 0.85):
        return True
    if cand_reg >= int(base_reg * 0.95) and cand_pts > int(base_pts * 1.15):
        return True
    return False


def resolve_max_image_size(
    requested: int,
    width: int | None,
    height: int | None,
    total_steps: int,
) -> int:
    """Choose effective max image edge length (0 = auto based on video size & steps)."""
    if requested > 0:
        return requested
    if total_steps <= 3500:
        cap = 960
    elif total_steps <= 8000:
        cap = 1280
    else:
        cap = 1600

    if width and height and width > 0 and height > 0:
        src_long = max(width, height)
        chosen = min(src_long, cap)
        if src_long >= 480:
            chosen = max(480, chosen)
        chosen -= chosen % 2
        return max(chosen, 2)
    return cap


def _effective_size(job: JobDetail) -> int:
    if job.result.effective_max_image_size and job.result.effective_max_image_size > 0:
        return job.result.effective_max_image_size
    if job.params.max_image_size > 0:
        return job.params.max_image_size
    return resolve_max_image_size(0, job.video_info.width, job.video_info.height, job.params.total_steps)


def select_sharpest_frames(
    candidates_dir: Path,
    input_dir: Path,
    target_frames: int,
) -> tuple[int, int]:
    """Select the sharpest frame per uniform temporal bin using parallel file-size scoring."""
    candidates = sorted(candidates_dir.glob("cand_*.jpg"))
    total = len(candidates)
    if total == 0:
        return 0, 0

    if total <= target_frames:
        for idx, src in enumerate(candidates, start=1):
            shutil.move(str(src), str(input_dir / f"frame_{idx:05d}.jpg"))
        shutil.rmtree(candidates_dir, ignore_errors=True)
        return total, total

    workers = min(24, max(4, os.cpu_count() or 8))
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        sizes = list(pool.map(lambda p: p.stat().st_size, candidates))

    selected: list[Path] = []
    for bin_idx in range(target_frames):
        start = (bin_idx * total) // target_frames
        end = ((bin_idx + 1) * total) // target_frames
        if end <= start:
            end = min(total, start + 1)
        best_pos = max(range(start, end), key=lambda k: sizes[k])
        selected.append(candidates[best_pos])

    for out_idx, src in enumerate(selected, start=1):
        shutil.move(str(src), str(input_dir / f"frame_{out_idx:05d}.jpg"))

    shutil.rmtree(candidates_dir, ignore_errors=True)
    return total, len(selected)


def resolve_target_frames(
    requested: int,
    duration_sec: float | None,
    total_steps: int,
) -> int:
    """Choose optimal frame count from video duration and training steps (0 = auto)."""
    if requested > 0:
        return requested
    if duration_sec is None or duration_sec <= 0:
        if total_steps <= 3500:
            return 60
        if total_steps <= 5000:
            return 80
        if total_steps <= 8000:
            return 110
        return 150

    if total_steps <= 3500:
        fps, lo, hi = 4.0, 45, 100
    elif total_steps <= 5000:
        fps, lo, hi = 5.0, 60, 150
    elif total_steps <= 8000:
        fps, lo, hi = 6.0, 80, 220
    else:
        fps, lo, hi = 7.0, 100, 350
    return max(lo, min(hi, int(round(duration_sec * fps))))


def compute_export_every(total_steps: int) -> int:
    """Pick a checkpoint interval dividing total_steps evenly for progressive 3D preview."""
    if total_steps < 2000:
        return total_steps
    if total_steps <= 4000:
        candidates = (1000, 1500, 2000)
    elif total_steps <= 8000:
        candidates = (1500, 2000, 1000, 2500)
    else:
        candidates = (3000, 2500, 2000, 1500, 1000)

    for c in candidates:
        if c < total_steps and total_steps % c == 0:
            return c
    if total_steps % 2 == 0:
        return total_steps // 2
    return total_steps


def run_ffmpeg_stage(
    *,
    job: JobDetail,
    job_dir: Path,
    video_path: Path,
    update_stage: Callable[[StageName, dict], None],
    log_system: Callable[[StageName, str], None],
    log_raw: Callable[[StageName, str], None],
    register_process: Callable[[subprocess.Popen[bytes] | None], None],
    is_cancelled: Callable[[], bool],
) -> Path:
    ffmpeg_bin = find_ffmpeg()
    ffprobe_bin = find_ffprobe()
    if not ffmpeg_bin or not ffprobe_bin:
        raise PipelineError("未检测到 FFmpeg / FFprobe，请确认已正确配置到系统 PATH。")

    input_dir = job_dir / "input"
    input_dir.mkdir(parents=True, exist_ok=True)
    for old_frame in input_dir.glob("frame_*.jpg"):
        old_frame.unlink(missing_ok=True)

    update_stage("ffmpeg", {"progress": 3.0, "message": "正在分析视频元信息..."})
    duration, width, height, fps_src = _probe_video(ffprobe_bin, video_path)
    job.video_info.duration_sec = round(duration, 2) if duration is not None else None
    job.video_info.width = width
    job.video_info.height = height
    job.video_info.fps = fps_src

    target_frames = resolve_target_frames(job.params.target_frames, duration, job.params.total_steps)
    if job.params.target_frames == 0:
        log_system(
            "ffmpeg",
            f"根据视频时长自动设置抽帧目标: {target_frames} 帧 (时长 {duration:.1f}s, {job.params.total_steps} 步)"
            if duration
            else f"自动设置默认抽帧目标: {target_frames} 帧 ({job.params.total_steps} 步)",
        )
    use_sharp_filter = bool(job.params.sharp_filter and duration and duration >= 1.5)
    sample_goal = min(target_frames * 2, 720) if use_sharp_filter else target_frames
    if duration and duration > 0.2:
        max_fps = min(30.0, fps_src) if fps_src and fps_src > 1.0 else 30.0
        extract_fps = max(0.2, min(max_fps, sample_goal / duration))
    else:
        extract_fps = 2.0

    log_system(
        "ffmpeg",
        f"视频信息: {width or '?'}x{height or '?'} | 时长: {duration:.2f}s | 采样帧率: {extract_fps:.2f} fps (目标 {target_frames} 帧{'，2× 过采样清晰度优选' if use_sharp_filter else ''})"
        if duration
        else f"视频信息: {width or '?'}x{height or '?'} | 使用默认采样帧率: {extract_fps:.2f} fps",
    )

    max_size = resolve_max_image_size(job.params.max_image_size, width, height, job.params.total_steps)
    job.result.effective_max_image_size = max_size
    if job.params.max_image_size == 0:
        log_system(
            "ffmpeg",
            f"自动选择最大图像边长: {max_size}px (源视频 {width or '?'}x{height or '?'}, {job.params.total_steps} 步)",
        )

    candidates_dir = job_dir / "candidates"
    if candidates_dir.exists():
        shutil.rmtree(candidates_dir, ignore_errors=True)
    if use_sharp_filter:
        candidates_dir.mkdir(parents=True, exist_ok=True)
        out_pattern = candidates_dir / "cand_%05d.jpg"
    else:
        out_pattern = input_dir / "frame_%05d.jpg"

    vf = (
        f"fps={extract_fps:.4f},"
        f"scale='if(gt(iw,ih),min({max_size},iw),-2)':'if(gt(iw,ih),-2,min({max_size},ih))'"
    )
    cmd = [
        str(ffmpeg_bin),
        "-y",
        "-hide_banner",
        "-stats",
        "-i",
        str(video_path),
        "-vf",
        vf,
        "-qscale:v",
        "2",
        str(out_pattern),
    ]
    log_system("ffmpeg", f"执行命令: {' '.join(cmd)}")
    update_stage("ffmpeg", {"progress": 8.0, "message": "正在抽取关键帧..."})

    last_pct = 8.0

    def handle_line(line: str) -> None:
        nonlocal last_pct
        if duration and duration > 0:
            m = FFMPEG_TIME_RE.search(line)
            if m:
                sec = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
                pct = min(92.0, max(last_pct, 8.0 + (sec / duration) * 84.0))
                if pct - last_pct >= 1.5:
                    last_pct = pct
                    update_stage(
                        "ffmpeg",
                        {"progress": round(pct, 1), "message": f"抽帧中 ({sec:.1f}s / {duration:.1f}s)"},
                    )

    rc = run_subprocess(
        cmd,
        cwd=job_dir,
        env=None,
        stage="ffmpeg",
        on_line=handle_line,
        register_process=register_process,
        is_cancelled=is_cancelled,
        log_raw=log_raw,
    )
    if rc != 0:
        raise PipelineError(f"FFmpeg 抽帧失败 (退出码 {rc})")

    if use_sharp_filter:
        update_stage("ffmpeg", {"progress": 94.0, "message": "正在多线程筛选清晰关键帧..."})
        total_cands, selected = select_sharpest_frames(candidates_dir, input_dir, target_frames)
        job.result.candidate_frames = total_cands
        log_system(
            "ffmpeg",
            f"清晰度优选完成：从 {total_cands} 个候选帧中按时间分桶选出 {selected} 张清晰关键帧（剔除 {total_cands - selected} 帧相对模糊帧）",
        )
    else:
        job.result.candidate_frames = None

    frames = sorted(input_dir.glob("frame_*.jpg"))
    frame_count = len(frames)
    if frame_count < 5:
        raise PipelineError(
            f"抽取的有效帧数过少 ({frame_count} 帧)，至少需要 5 帧才能进行 SfM 三维重建，请上传更长的视频或提高采样帧数。"
        )

    job.result.frame_count = frame_count
    log_system("ffmpeg", f"抽帧完成：共输出 {frame_count} 张图像至 {input_dir}")
    return input_dir


def run_colmap_stage(
    *,
    job: JobDetail,
    job_dir: Path,
    input_dir: Path,
    update_stage: Callable[[StageName, dict], None],
    log_system: Callable[[StageName, str], None],
    log_raw: Callable[[StageName, str], None],
    register_process: Callable[[subprocess.Popen[bytes] | None], None],
    is_cancelled: Callable[[], bool],
) -> Path:
    colmap_bin = find_colmap()
    if not colmap_bin:
        raise PipelineError("未检测到 colmap.exe，请检查 api/bin/colmap-x64-windows-cuda 目录。")

    colmap_env = get_colmap_env(colmap_bin)
    colmap_dir = job_dir / "colmap"
    sparse_root = colmap_dir / "sparse"
    dataset_dir = job_dir / "dataset"
    for folder in (colmap_dir, sparse_root, dataset_dir):
        if folder.exists():
            shutil.rmtree(folder, ignore_errors=True)
        folder.mkdir(parents=True, exist_ok=True)

    db_path = colmap_dir / "database.db"
    frame_count = max(job.result.frame_count, 1)

    # 1. Feature extraction (0 -> 28%)
    update_stage("colmap", {"progress": 2.0, "message": "DSP-SIFT 特征提取..."})
    feat_cmd = [
        str(colmap_bin),
        "feature_extractor",
        "--database_path",
        str(db_path),
        "--image_path",
        str(input_dir),
        "--ImageReader.camera_model",
        "SIMPLE_RADIAL",
        "--ImageReader.single_camera",
        "1",
        "--FeatureExtraction.use_gpu",
        "1",
        "--SiftExtraction.max_num_features",
        str(job.params.max_num_features),
        "--SiftExtraction.domain_size_pooling",
        "1",
    ]
    log_system("colmap", f"[1/4 特征提取] {' '.join(feat_cmd)}")
    feat_last = 2.0

    def on_feat(line: str) -> None:
        nonlocal feat_last
        m = COLMAP_PROCESSED_RE.search(line)
        if m:
            cur, total = int(m.group(1)), max(int(m.group(2)), 1)
            pct = 2.0 + (cur / total) * 26.0
            if pct - feat_last >= 1.5 or cur == total:
                feat_last = pct
                update_stage(
                    "colmap",
                    {"progress": round(pct, 1), "message": f"特征提取 [{cur}/{total}]"},
                )

    rc = run_subprocess(
        feat_cmd,
        cwd=colmap_dir,
        env=colmap_env,
        stage="colmap",
        on_line=on_feat,
        register_process=register_process,
        is_cancelled=is_cancelled,
        log_raw=log_raw,
    )
    if rc != 0:
        raise PipelineError(f"COLMAP 特征提取失败 (退出码 {rc})")

    # 2. Feature matching (28 -> 52%)
    if job.params.matcher == "auto":
        matcher_cmd_name = "sequential_matcher"
    elif job.params.matcher == "exhaustive":
        matcher_cmd_name = "exhaustive_matcher"
    else:
        matcher_cmd_name = "sequential_matcher"

    update_stage("colmap", {"progress": 28.0, "message": f"特征匹配 ({matcher_cmd_name})..."})
    match_cmd = [
        str(colmap_bin),
        matcher_cmd_name,
        "--database_path",
        str(db_path),
        "--FeatureMatching.use_gpu",
        "1",
        "--FeatureMatching.guided_matching",
        "1",
    ]
    if matcher_cmd_name == "sequential_matcher":
        match_cmd.extend([
            "--SequentialMatching.overlap",
            "20",
            "--SequentialMatching.quadratic_overlap",
            "1",
        ])

    log_system("colmap", f"[2/4 特征匹配] {' '.join(match_cmd)}")
    match_last = 28.0

    def on_match(line: str) -> None:
        nonlocal match_last
        m = COLMAP_MATCH_BLOCK_RE.search(line)
        if m:
            cur, total = int(m.group(1)), max(int(m.group(2)), 1)
            pct = 28.0 + (cur / total) * 24.0
            if pct - match_last >= 1.5 or cur == total:
                match_last = pct
                update_stage(
                    "colmap",
                    {"progress": round(pct, 1), "message": f"特征匹配 [{cur}/{total}]"},
                )

    rc = run_subprocess(
        match_cmd,
        cwd=colmap_dir,
        env=colmap_env,
        stage="colmap",
        on_line=on_match,
        register_process=register_process,
        is_cancelled=is_cancelled,
        log_raw=log_raw,
    )
    if rc != 0:
        raise PipelineError(f"COLMAP 特征匹配失败 (退出码 {rc})")

    # 3. Sparse mapper (52 -> 85%)
    def run_mapper(solver_name: str, out_dir: Path) -> int:
        out_dir.mkdir(parents=True, exist_ok=True)
        is_global = solver_name == "global_mapper"
        update_stage(
            "colmap",
            {
                "progress": 54.0,
                "message": "全局 SfM (global_mapper) 稀疏重建..." if is_global else "增量式 SfM 稀疏重建...",
            },
        )
        mapper_cmd = [
            str(colmap_bin),
            solver_name,
            "--database_path",
            str(db_path),
            "--image_path",
            str(input_dir),
            "--output_path",
            str(out_dir),
        ]
        if not is_global:
            mapper_cmd.extend([
                "--Mapper.max_num_models",
                "2",
                "--Mapper.init_num_trials",
                "30",
            ])
        log_system("colmap", f"[3/4 稀疏重建:{solver_name}] {' '.join(mapper_cmd)}")
        map_last = 54.0

        def on_map(line: str) -> None:
            nonlocal map_last
            m = COLMAP_REGISTER_RE.search(line)
            if m:
                reg = int(m.group(1))
                pct = min(84.0, 54.0 + (reg / frame_count) * 30.0)
                if pct - map_last >= 1.5 or reg >= frame_count:
                    map_last = pct
                    update_stage(
                        "colmap",
                        {"progress": round(pct, 1), "message": f"稀疏重建中：已注册 {reg}/{frame_count} 视角"},
                    )

        return run_subprocess(
            mapper_cmd,
            cwd=colmap_dir,
            env=colmap_env,
            stage="colmap",
            on_line=on_map,
            register_process=register_process,
            is_cancelled=is_cancelled,
            log_raw=log_raw,
        )

    best_sparse: Path | None = None
    if job.params.mapper == "global":
        # Calibrate focal lengths before global_mapper when EXIF is absent (FFmpeg frames)
        update_stage("colmap", {"progress": 52.0, "message": "估计无 EXIF 视频焦距先验 (view_graph_calibrator)..."})
        vgc_cmd = [
            str(colmap_bin),
            "view_graph_calibrator",
            "--database_path",
            str(db_path),
        ]
        log_system("colmap", f"[3/4 焦距自标定] {' '.join(vgc_cmd)}")
        vgc_rc = run_subprocess(
            vgc_cmd,
            cwd=colmap_dir,
            env=colmap_env,
            stage="colmap",
            on_line=lambda _line: None,
            register_process=register_process,
            is_cancelled=is_cancelled,
            log_raw=log_raw,
        )
        if vgc_rc != 0:
            log_system("colmap", f"view_graph_calibrator 返回码 {vgc_rc}，继续尝试求解...")

        sparse_global = colmap_dir / "sparse_global"
        rc_g = run_mapper("global_mapper", sparse_global)
        global_best = _select_best_sparse_model(sparse_global) if rc_g == 0 else None
        global_reg = (read_colmap_bin_count(global_best / "images.bin") or 0) if global_best else 0
        global_pts = (read_colmap_bin_count(global_best / "points3D.bin") or 0) if global_best else 0

        if global_best is not None and global_reg >= 6:
            best_sparse = global_best
        elif not is_cancelled():
            log_system(
                "colmap",
                f"global_mapper 仅注册 {global_reg}/{frame_count} 张图像，启用增量式 mapper 兜底...",
            )
            sparse_inc = colmap_dir / "sparse_inc"
            rc_i = run_mapper("mapper", sparse_inc)
            inc_best = _select_best_sparse_model(sparse_inc) if rc_i == 0 else None
            inc_reg = (read_colmap_bin_count(inc_best / "images.bin") or 0) if inc_best else 0
            inc_pts = (read_colmap_bin_count(inc_best / "points3D.bin") or 0) if inc_best else 0
            if inc_best is not None and _is_better_sparse_model(inc_reg, inc_pts, global_reg, global_pts):
                best_sparse = inc_best
                log_system(
                    "colmap",
                    f"兜底切换至增量式 mapper ({inc_reg}/{frame_count} 视角, {inc_pts} 点)",
                )
            else:
                best_sparse = global_best
    else:
        rc = run_mapper("mapper", sparse_root)
        if rc != 0:
            raise PipelineError(f"COLMAP 稀疏重建失败 (退出码 {rc})")
        best_sparse = _select_best_sparse_model(sparse_root)

    if best_sparse is None:
        raise PipelineError(
            "COLMAP 未能生成有效的稀疏相机模型。常见原因：视频画面过糊、相机移动过快、纯原地旋转或场景纹理过少。"
        )

    reg_images = read_colmap_bin_count(best_sparse / "images.bin") or 0
    pts_3d = read_colmap_bin_count(best_sparse / "points3D.bin")
    job.result.registered_images = reg_images
    job.result.points3d_count = pts_3d
    log_system(
        "colmap",
        f"选取最佳稀疏模型 {best_sparse.parent.name}/{best_sparse.name}：注册图像 {reg_images}/{frame_count} 张，稀疏三维点 {pts_3d or '?'} 个",
    )
    if reg_images < 4:
        raise PipelineError(
            f"COLMAP 仅成功注册 {reg_images}/{frame_count} 张图像（至少需要 4 张才能重建有效 3DGS）。"
            "建议：拍摄时围绕物体平移移动避免纯原地旋转、减慢移动速度减少运动模糊，或检查抽帧画质。"
        )

    # 4. Image undistorter (85 -> 100%)
    update_stage("colmap", {"progress": 86.0, "message": "图像去畸变与整理 Brush 数据集..."})
    undistort_cmd = [
        str(colmap_bin),
        "image_undistorter",
        "--image_path",
        str(input_dir),
        "--input_path",
        str(best_sparse),
        "--output_path",
        str(dataset_dir),
        "--output_type",
        "COLMAP",
        "--max_image_size",
        str(_effective_size(job)),
    ]
    log_system("colmap", f"[4/4 去畸变] {' '.join(undistort_cmd)}")
    rc = run_subprocess(
        undistort_cmd,
        cwd=colmap_dir,
        env=colmap_env,
        stage="colmap",
        on_line=lambda _line: None,
        register_process=register_process,
        is_cancelled=is_cancelled,
        log_raw=log_raw,
    )
    if rc != 0:
        raise PipelineError(f"COLMAP 图像去畸变失败 (退出码 {rc})")

    sparse_zero = ensure_brush_sparse_layout(dataset_dir)
    if not (sparse_zero / "cameras.bin").is_file() or not (sparse_zero / "images.bin").is_file():
        raise PipelineError("未能在 dataset/sparse/0 中找到整理后的 COLMAP 模型文件。")

    capture_view = compute_capture_view(sparse_zero)
    job.result.capture_view = capture_view
    if capture_view is not None:
        log_system(
            "colmap",
            f"已基于 {capture_view.camera_count} 个相机位姿自动标定拍摄中心与水平面 (前向聚焦率 {capture_view.front_ratio * 100:.0f}%)",
        )

    log_system("colmap", f"COLMAP 完成：数据集已就绪 ({dataset_dir})")
    return dataset_dir


def resolve_brush_densification(
    points3d_count: int | None,
    total_steps: int,
    requested_refine_every: int,
    max_splats: int,
) -> tuple[int, int, float, str]:
    """Compute adaptive Brush growth parameters based on initial sparse 3D points and step budget."""
    del max_splats  # reserved for future cap-aware tuning
    growth_stop_iter = max(500, min(15000, int(total_steps * 0.75)))
    pts = points3d_count or 0
    if 0 < pts < 4000:
        eff_refine = max(50, min(requested_refine_every, 100))
        select_frac = 0.20 if total_steps <= 8000 else 0.15
        reason = f"初始 3D 点偏少 ({pts} 点)，启用强自适应增密"
    elif (0 < pts < 8000) or total_steps <= 5000:
        eff_refine = max(50, min(requested_refine_every, 100 if total_steps <= 5000 else 150))
        select_frac = 0.18 if total_steps <= 5000 else 0.15
        reason = f"中低点数/短步数 ({pts or '?'} 点, {total_steps} 步)，启用加速增密"
    else:
        eff_refine = max(
            50,
            min(requested_refine_every, 150) if total_steps <= 8000 else requested_refine_every,
        )
        select_frac = 0.12 if total_steps <= 8000 else 0.10
        reason = f"标准密化 ({pts or '?'} 初始点, {total_steps} 步)"
    return growth_stop_iter, eff_refine, select_frac, reason


def run_brush_stage(
    *,
    job: JobDetail,
    job_dir: Path,
    dataset_dir: Path,
    update_stage: Callable[[StageName, dict], None],
    log_system: Callable[[StageName, str], None],
    log_raw: Callable[[StageName, str], None],
    register_process: Callable[[subprocess.Popen[bytes] | None], None],
    is_cancelled: Callable[[], bool],
) -> Path:
    brush_bin = find_brush()
    if not brush_bin:
        raise PipelineError("未检测到 api/bin/brush_app.exe，请先下载放置 Brush CLI。")

    output_dir = job_dir / "output"
    if output_dir.exists():
        shutil.rmtree(output_dir, ignore_errors=True)
    output_dir.mkdir(parents=True, exist_ok=True)

    total_steps = job.params.total_steps
    growth_stop_iter, eff_refine_every, growth_select_fraction, densify_reason = resolve_brush_densification(
        job.result.points3d_count,
        total_steps,
        job.params.refine_every,
        job.params.max_splats,
    )
    export_every = compute_export_every(total_steps)
    cmd = [
        str(brush_bin),
        str(dataset_dir),
        "--total-steps",
        str(total_steps),
        "--growth-stop-iter",
        str(growth_stop_iter),
        "--refine-every",
        str(eff_refine_every),
        "--growth-select-fraction",
        f"{growth_select_fraction:.2f}",
        "--ssim-weight",
        str(job.params.ssim_weight),
        "--max-resolution",
        str(_effective_size(job)),
        "--max-splats",
        str(job.params.max_splats),
        "--sh-degree",
        str(job.params.sh_degree),
        "--export-path",
        str(output_dir),
        "--export-name",
        "export_{iter}.ply",
        "--export-every",
        str(export_every),
    ]
    log_system(
        "brush",
        f"自适应增密策略: {densify_reason} → refine_every={eff_refine_every}, growth_select_fraction={growth_select_fraction:.2f}, growth_stop_iter={growth_stop_iter}",
    )
    log_system("brush", f"执行 Brush 训练 (每 {export_every} 步导出渐进检查点): {' '.join(cmd)}")
    update_stage("brush", {"progress": 2.0, "message": f"初始化 Vulkan/GPU 并加载数据集 (0/{total_steps} 步)..."})

    start_mono = time.monotonic()
    last_pct = 2.0
    last_heartbeat = start_mono
    last_reported_iter = 0
    progress_lock = threading.Lock()
    stop_watch = threading.Event()

    def _watch_checkpoints() -> None:
        nonlocal last_pct, last_reported_iter
        while not stop_watch.wait(0.6):
            if is_cancelled():
                break
            candidates: list[tuple[int, Path]] = []
            for p in output_dir.glob("export_*.ply"):
                m = EXPORT_ITER_RE.match(p.name)
                if m:
                    candidates.append((int(m.group(1)), p))
            if not candidates:
                continue
            candidates.sort(key=lambda item: item[0], reverse=True)
            best_iter, best_path = candidates[0]
            if best_iter <= last_reported_iter:
                continue

            try:
                size1 = best_path.stat().st_size
                time.sleep(0.3)
                size2 = best_path.stat().st_size
            except OSError:
                continue

            if size2 <= 0 or size1 != size2:
                continue

            with progress_lock:
                if best_iter <= last_reported_iter:
                    continue
                last_reported_iter = best_iter
                job.result.ply_available = True
                job.result.ply_filename = best_path.name
                job.result.ply_size_bytes = size2
                job.result.ply_iter = best_iter
                job.result.ply_version += 1
                pct = min(98.0, round(2.0 + (best_iter / max(total_steps, 1)) * 96.0, 1))
                last_pct = max(last_pct, pct)

            update_stage(
                "brush",
                {
                    "progress": round(last_pct, 1),
                    "message": f"已完成第 {best_iter}/{total_steps} 步（可实时预览 3DGS）",
                },
            )
            log_system(
                "brush",
                f"已导出中间检查点 {best_path.name} ({best_iter}/{total_steps} 步, {size2 / (1024 * 1024):.2f} MB) — 3DGS 预览已就绪",
            )

    def filtered_brush_raw(stage: StageName, line: str) -> None:
        if "Created wgpu compute server on device Device {" in line:
            log_raw(stage, "[wgpu] 已初始化 Vulkan Compute Server (RTX 4060)")
            return
        log_raw(stage, line)

    def handle_line(line: str) -> None:
        nonlocal last_pct, last_heartbeat
        pct: float | None = None
        msg: str | None = None

        ratio_m = BRUSH_RATIO_RE.search(line)
        if ratio_m:
            cur, denom = int(ratio_m.group(1)), int(ratio_m.group(2))
            if denom == total_steps and 0 <= cur <= denom:
                pct = 2.0 + (cur / max(denom, 1)) * 96.0
                msg = f"3DGS 训练中 ({cur}/{denom} 步)"

        if pct is None:
            step_m = BRUSH_STEP_RE.search(line)
            if step_m:
                cur = int(step_m.group(1))
                if 0 <= cur <= total_steps:
                    pct = 2.0 + (cur / max(total_steps, 1)) * 96.0
                    msg = f"3DGS 训练中 ({cur}/{total_steps} 步)"

        if pct is None:
            pct_m = BRUSH_PCT_RE.search(line)
            if pct_m:
                raw_pct = float(pct_m.group(1))
                if 0.0 <= raw_pct <= 100.0:
                    pct = max(last_pct, min(98.0, raw_pct))
                    msg = f"3DGS 训练中 ({raw_pct:.1f}%)"

        now = time.monotonic()
        with progress_lock:
            if pct is not None and (pct - last_pct >= 1.0 or pct >= 97.5):
                last_pct = max(last_pct, pct)
                last_heartbeat = now
                update_stage("brush", {"progress": round(last_pct, 1), "message": msg or "3DGS 训练中..."})
            elif now - last_heartbeat >= 5.0:
                last_heartbeat = now
                elapsed = int(now - start_mono)
                preview_hint = f" · 已可预览 {last_reported_iter} 步" if last_reported_iter > 0 else ""
                update_stage("brush", {"message": f"GPU 训练进行中 (已运行 {elapsed}s{preview_hint})..."})

    watcher = threading.Thread(target=_watch_checkpoints, name="brush-ply-watcher", daemon=True)
    watcher.start()
    try:
        rc = run_subprocess(
            cmd,
            cwd=job_dir,
            env=get_brush_env(),
            stage="brush",
            on_line=handle_line,
            register_process=register_process,
            is_cancelled=is_cancelled,
            log_raw=filtered_brush_raw,
        )
    finally:
        stop_watch.set()
        watcher.join(timeout=2.0)

    if rc != 0:
        raise PipelineError(f"Brush 3DGS 训练失败 (退出码 {rc})")

    ply_files = [p for p in output_dir.glob("*.ply") if p.is_file() and p.stat().st_size > 0]
    if not ply_files:
        raise PipelineError("Brush 训练结束但未在 output 目录找到导出的 .ply 文件。")

    def _ply_sort_key(p: Path) -> tuple[int, float, int]:
        m = EXPORT_ITER_RE.match(p.name)
        iter_num = int(m.group(1)) if m else -1
        st = p.stat()
        return (iter_num, st.st_mtime, st.st_size)

    ply_files.sort(key=_ply_sort_key, reverse=True)
    final_ply = ply_files[0]
    final_match = EXPORT_ITER_RE.match(final_ply.name)
    final_iter = int(final_match.group(1)) if final_match else total_steps

    job.result.ply_available = True
    job.result.ply_filename = final_ply.name
    job.result.ply_size_bytes = final_ply.stat().st_size
    job.result.ply_iter = final_iter
    if final_iter != last_reported_iter:
        job.result.ply_version += 1
    log_system(
        "brush",
        f"3DGS 训练完成：已导出 {final_ply.name} ({final_ply.stat().st_size / (1024 * 1024):.2f} MB)",
    )
    return final_ply
