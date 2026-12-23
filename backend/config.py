"""Configuration and filesystem layout for Score Library (Legato) CPU server."""
from __future__ import annotations

import os
import sys
from pathlib import Path

# Project root directory
PROJECT_ROOT = Path(__file__).resolve().parent.parent


def _env_path(name: str, default: Path) -> Path:
    raw = os.environ.get(name, "").strip()
    return Path(raw) if raw else default


def _env_optional_path(name: str) -> Path | None:
    raw = os.environ.get(name, "").strip()
    return Path(raw) if raw else None


def _env_path_list(name: str) -> list[Path]:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return []
    return [Path(p.strip()) for p in raw.split(os.pathsep) if p.strip()]


# Source music directory (portable default: ./music relative to cwd)
MUSIC_DIR = _env_path("SCORE_LIB_MUSIC_DIR", Path.cwd() / "music")
# Optional Windows display path shown in UI settings (empty by default)
WINDOWS_MUSIC_DIR = os.environ.get("SCORE_LIB_WINDOWS_MUSIC_DIR", "").strip()

# Local data directory for SQLite DB & generated artifacts (portable default: ./data)
DATA_DIR = _env_path("SCORE_LIB_DATA_DIR", Path.cwd() / "data")

# Optional precomputed runs directory to seed existing artifacts (disabled when empty)
PRECOMPUTED_RUNS_DIR: Path | None = _env_optional_path("SCORE_LIB_PRECOMPUTED_RUNS_DIR")

# Optional extra directories searched when resolving audio files for precomputed runs
EXTRA_AUDIO_SEARCH_DIRS: list[Path] = _env_path_list("SCORE_LIB_EXTRA_AUDIO_DIRS")

# Legacy fallback Python executable (no longer spawned by CPU server)
WORKER_PYTHON = os.environ.get("SCORE_LIB_WORKER_PYTHON", "").strip() or sys.executable

# Server binding
HOST = os.environ.get("SCORE_LIB_HOST", "0.0.0.0")
PORT = int(os.environ.get("SCORE_LIB_PORT", "8780"))

# Legacy switch to force GPU worker disabled (e.g., during tests or CPU-only runs)
DISABLE_WORKER = os.environ.get("SCORE_LIB_DISABLE_WORKER", "0").lower() in (
    "1",
    "true",
    "yes",
)

# Remote GPU transcription service configuration (WAN /v1 HTTP API)
# SCORE_LIB_GPU_MODE: "auto" ("remote" if GPU_API_URL is set else "disabled"), "remote", "disabled"
GPU_MODE = os.environ.get("SCORE_LIB_GPU_MODE", "auto").strip().lower() or "auto"
GPU_API_URL = os.environ.get("GPU_API_URL", "").strip().rstrip("/")
GPU_API_KEY = os.environ.get("GPU_API_KEY", "").strip()
GPU_ON_DEMAND = os.environ.get("GPU_ON_DEMAND", "").strip().lower() in ("1", "true", "yes", "on")
GPU_WEBHOOK_URL = os.environ.get("GPU_WEBHOOK_URL", "").strip()
GPU_WEBHOOK_SECRET = os.environ.get("GPU_WEBHOOK_SECRET", "").strip()
GPU_JOB_TIMEOUT_SEC = float(os.environ.get("GPU_JOB_TIMEOUT_SEC", "900"))
GPU_POLL_INTERVAL_SEC = float(os.environ.get("GPU_POLL_INTERVAL_SEC", "2.5"))
GPU_MP3_BITRATE = os.environ.get("GPU_MP3_BITRATE", "160k").strip() or "160k"

AUDIO_EXTS = {
    ".flac",
    ".mp3",
    ".wav",
    ".m4a",
    ".aac",
    ".ogg",
    ".opus",
    ".ape",
    ".wma",
    ".aiff",
    ".aif",
    ".alac",
    ".wv",
    ".mka",
}

IGNORED_SCAN_DIRS = {
    "@eaDir",
    "#recycle",
    "$RECYCLE.BIN",
    "System Volume Information",
    "lost+found",
}

KNOWN_DEMO_IDS = {
    "T-SQUARE - Omens Of Love": "omens-of-love",
    "陈奕迅 - 孤勇者": "gu-yong-zhe",
    "supercell - My Dearest": "my-dearest",
    "EGOIST - Ghost of a smile": "ghost-of-a-smile",
}


def resolve_gpu_mode(
    mode: str | None = None,
    api_url: str | None = None,
    disable_worker: bool | None = None,
) -> str:
    """Resolve effective GPU execution mode ('remote' or 'disabled')."""
    disabled_flag = DISABLE_WORKER if disable_worker is None else disable_worker
    if disabled_flag:
        return "disabled"
    raw_mode = (GPU_MODE if mode is None else mode).strip().lower()
    url = (GPU_API_URL if api_url is None else api_url).strip()
    if raw_mode in ("disabled", "off", "none", "0", "false"):
        return "disabled"
    if raw_mode == "remote":
        return "remote"
    # Default ("auto" or unrecognized): enable remote iff GPU_API_URL is configured
    return "remote" if url else "disabled"


def db_path(data_dir: Path | None = None) -> Path:
    return (data_dir or DATA_DIR) / "library.sqlite"


def songs_dir(data_dir: Path | None = None) -> Path:
    return (data_dir or DATA_DIR) / "songs"


def uploads_dir(data_dir: Path | None = None) -> Path:
    return (data_dir or DATA_DIR) / "uploads"


def song_dir(song_id: str, data_dir: Path | None = None) -> Path:
    return songs_dir(data_dir) / song_id


def ensure_data_dirs(data_dir: Path | None = None) -> Path:
    root = data_dir or DATA_DIR
    root.mkdir(parents=True, exist_ok=True)
    songs_dir(root).mkdir(parents=True, exist_ok=True)
    uploads_dir(root).mkdir(parents=True, exist_ok=True)
    return root
