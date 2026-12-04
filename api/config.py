import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

API_DIR = Path(__file__).resolve().parent
REPO_ROOT = API_DIR.parent
BIN_DIR = API_DIR / "bin"
JOBS_DIR = REPO_ROOT / "data" / "jobs"
JOBS_DIR.mkdir(parents=True, exist_ok=True)

ALLOWED_VIDEO_EXTENSIONS = {".mp4", ".mov", ".mkv", ".avi", ".webm"}

_ENV_CACHE: dict[str, Any] | None = None


def _creation_flags() -> int:
    return subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0


def _resolve_override(env_var: str) -> Path | None:
    raw = os.environ.get(env_var)
    if not raw:
        return None
    p = Path(raw).expanduser()
    return p.resolve() if p.is_file() else None


def find_ffmpeg() -> Path | None:
    if override := _resolve_override("FFMPEG_BIN"):
        return override
    found = shutil.which("ffmpeg")
    return Path(found).resolve() if found else None


def find_ffprobe() -> Path | None:
    if override := _resolve_override("FFPROBE_BIN"):
        return override
    found = shutil.which("ffprobe")
    return Path(found).resolve() if found else None


def find_colmap() -> Path | None:
    if override := _resolve_override("COLMAP_BIN"):
        return override
    candidates = [
        BIN_DIR / "colmap-x64-windows-cuda" / "bin" / "colmap.exe",
        BIN_DIR / "colmap" / "bin" / "colmap.exe",
        BIN_DIR / "colmap.exe",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate.resolve()
    if BIN_DIR.is_dir():
        for match in BIN_DIR.rglob("colmap.exe"):
            if match.is_file():
                return match.resolve()
    found = shutil.which("colmap")
    return Path(found).resolve() if found else None


def find_brush() -> Path | None:
    if override := _resolve_override("BRUSH_BIN"):
        return override
    candidate = BIN_DIR / "brush_app.exe"
    if candidate.is_file():
        return candidate.resolve()
    found = shutil.which("brush_app")
    return Path(found).resolve() if found else None


def get_colmap_env(colmap_exe: Path) -> dict[str, str]:
    """Return environment with COLMAP bin & Qt plugins configured for Windows."""
    env = os.environ.copy()
    bin_dir = str(colmap_exe.parent)
    existing_path = env.get("PATH", "")
    env["PATH"] = f"{bin_dir}{os.pathsep}{existing_path}" if existing_path else bin_dir
    plugins_dir = colmap_exe.parent.parent / "plugins"
    if plugins_dir.is_dir():
        env["QT_PLUGIN_PATH"] = str(plugins_dir)
    return env


def get_brush_env() -> dict[str, str]:
    """Return environment forcing high-performance discrete GPU selection for Brush."""
    env = os.environ.copy()
    env["WGPU_POWER_PREFERENCE"] = "high-performance"
    env.setdefault("RUST_LOG", "info,cubecl_runtime::tune=warn")
    return env


def _probe_version(cmd: list[str], env: dict[str, str] | None = None) -> str | None:
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5,
            env=env,
            creationflags=_creation_flags(),
        )
        output = (proc.stdout or proc.stderr or "").strip()
        if not output:
            return None
        for line in output.splitlines():
            clean = line.strip()
            if clean:
                return clean
        return None
    except Exception:
        return None


def _probe_gpu() -> dict[str, Any]:
    nvidia_smi = shutil.which("nvidia-smi")
    if not nvidia_smi:
        return {"available": False, "name": None, "vram_mb": None, "driver": None}
    try:
        proc = subprocess.run(
            [
                nvidia_smi,
                "--query-gpu=name,memory.total,driver_version",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5,
            creationflags=_creation_flags(),
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            return {"available": False, "name": None, "vram_mb": None, "driver": None}
        first_line = proc.stdout.strip().splitlines()[0]
        parts = [p.strip() for p in first_line.split(",")]
        name = parts[0] if len(parts) > 0 else None
        vram_mb = int(float(parts[1])) if len(parts) > 1 and parts[1].replace(".", "", 1).isdigit() else None
        driver = parts[2] if len(parts) > 2 else None
        return {"available": True, "name": name, "vram_mb": vram_mb, "driver": driver}
    except Exception:
        return {"available": False, "name": None, "vram_mb": None, "driver": None}


def check_environment(refresh: bool = False) -> dict[str, Any]:
    """Probe FFmpeg, FFprobe, COLMAP, Brush, and GPU status."""
    global _ENV_CACHE
    if _ENV_CACHE is not None and not refresh:
        return _ENV_CACHE

    ffmpeg_path = find_ffmpeg()
    ffprobe_path = find_ffprobe()
    colmap_path = find_colmap()
    brush_path = find_brush()

    ffmpeg_info = {
        "available": ffmpeg_path is not None,
        "path": str(ffmpeg_path) if ffmpeg_path else None,
        "version": _probe_version([str(ffmpeg_path), "-version"]) if ffmpeg_path else None,
    }
    ffprobe_info = {
        "available": ffprobe_path is not None,
        "path": str(ffprobe_path) if ffprobe_path else None,
        "version": _probe_version([str(ffprobe_path), "-version"]) if ffprobe_path else None,
    }
    colmap_info = {
        "available": colmap_path is not None,
        "path": str(colmap_path) if colmap_path else None,
        "version": (
            _probe_version([str(colmap_path), "-h"], env=get_colmap_env(colmap_path))
            if colmap_path
            else None
        ),
    }
    brush_info = {
        "available": brush_path is not None,
        "path": str(brush_path) if brush_path else None,
        "version": (
            _probe_version([str(brush_path), "--version"], env=get_brush_env())
            if brush_path
            else None
        ),
    }
    gpu_info = _probe_gpu()

    all_ready = (
        ffmpeg_info["available"]
        and ffprobe_info["available"]
        and colmap_info["available"]
        and brush_info["available"]
    )

    _ENV_CACHE = {
        "ready": all_ready,
        "platform": sys.platform,
        "jobs_dir": str(JOBS_DIR),
        "ffmpeg": ffmpeg_info,
        "ffprobe": ffprobe_info,
        "colmap": colmap_info,
        "brush": brush_info,
        "gpu": gpu_info,
    }
    return _ENV_CACHE
