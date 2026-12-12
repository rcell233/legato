"""Environment-driven configuration for the standalone Legato GPU inference service."""

from __future__ import annotations

import os
import sys
from dataclasses import dataclass
from pathlib import Path

from . import __version__


def _env_bool(name: str, default: bool = False) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def _env_int(name: str, default: int, minimum: int | None = None) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        val = default
    else:
        try:
            val = int(raw.strip())
        except ValueError:
            val = default
    if minimum is not None:
        val = max(minimum, val)
    return val


@dataclass(frozen=True)
class GpuServiceConfig:
    """100% env-var driven configuration (zero hardcoded personal or NAS paths)."""

    api_key: str = ""
    allow_unauthenticated: bool = False
    storage_dir: Path = Path("./gpu-storage")
    model_root: Path = Path("./models")
    sheetsage_vendor_dir: Path = Path("./models/vendor/SheetSage2-Refined")
    tsumugi_chords_repo: Path = Path("./models/tsumugi-chords")
    tsumugi_chords_weights: Path = Path("./models/tsumugi-chords-weights")
    tsumugi_dir: Path = Path("./models/vendor/tsumugi")
    hf_home: Path = Path("./models/hf")
    stem_splitter_cache: Path = Path("./models/stem")
    hf_offline: bool = False
    device: str = "auto"
    window_batch_size: int = 4
    max_queue: int = 16
    max_upload_mb: int = 120
    blob_ttl_sec: int = 86400
    result_ttl_sec: int = 21600
    gc_interval_sec: int = 600
    webhook_secret: str = ""
    mock_mode: bool = False
    preload_models: bool = False
    version: str = __version__

    @property
    def max_upload_bytes(self) -> int:
        return self.max_upload_mb * 1024 * 1024

    @classmethod
    def from_env(cls) -> "GpuServiceConfig":
        storage_dir = Path(os.environ.get("GPU_STORAGE_DIR", "./gpu-storage")).expanduser()
        model_root_raw = (
            os.environ.get("GPU_MODEL_ROOT")
            or os.environ.get("PIANO_COVER_ROOT")
            or "./models"
        )
        model_root = Path(model_root_raw).expanduser()

        sheetsage_vendor_dir = Path(
            os.environ.get(
                "SHEETSAGE_VENDOR_DIR",
                str(model_root / "vendor" / "SheetSage2-Refined"),
            )
        ).expanduser()
        tsumugi_chords_repo = Path(
            os.environ.get(
                "TSUMUGI_CHORDS_REPO",
                str(model_root / "tsumugi-chords"),
            )
        ).expanduser()
        tsumugi_chords_weights = Path(
            os.environ.get(
                "TSUMUGI_CHORDS_WEIGHTS",
                str(model_root / "tsumugi-chords-weights"),
            )
        ).expanduser()
        tsumugi_dir = Path(
            os.environ.get(
                "TSUMUGI_DIR",
                str(model_root / "vendor" / "tsumugi"),
            )
        ).expanduser()
        hf_home = Path(
            os.environ.get("HF_HOME", str(model_root / "hf"))
        ).expanduser()
        stem_splitter_cache = Path(
            os.environ.get("STEM_SPLITTER_CACHE", str(model_root / "stem"))
        ).expanduser()

        device = (os.environ.get("GPU_DEVICE", "auto") or "auto").strip().lower()
        if device not in ("auto", "cuda", "cpu") and not device.startswith("cuda:"):
            device = "auto"

        return cls(
            api_key=os.environ.get("GPU_API_KEY", "").strip(),
            allow_unauthenticated=_env_bool("GPU_ALLOW_UNAUTHENTICATED", False),
            storage_dir=storage_dir,
            model_root=model_root,
            sheetsage_vendor_dir=sheetsage_vendor_dir,
            tsumugi_chords_repo=tsumugi_chords_repo,
            tsumugi_chords_weights=tsumugi_chords_weights,
            tsumugi_dir=tsumugi_dir,
            hf_home=hf_home,
            stem_splitter_cache=stem_splitter_cache,
            hf_offline=_env_bool("HF_HUB_OFFLINE", False),
            device=device,
            window_batch_size=_env_int("GPU_TSUMUGI_BATCH", 4, minimum=1),
            max_queue=_env_int("GPU_MAX_QUEUE", 16, minimum=1),
            max_upload_mb=_env_int("GPU_MAX_UPLOAD_MB", 120, minimum=1),
            blob_ttl_sec=_env_int("GPU_BLOB_TTL_SEC", 86400, minimum=60),
            result_ttl_sec=_env_int("GPU_RESULT_TTL_SEC", 21600, minimum=60),
            gc_interval_sec=_env_int("GPU_GC_INTERVAL_SEC", 600, minimum=10),
            webhook_secret=os.environ.get("GPU_WEBHOOK_SECRET", "").strip(),
            mock_mode=_env_bool("GPU_MOCK_MODE", False),
            preload_models=_env_bool("GPU_PRELOAD_MODELS", False),
            version=__version__,
        )


def resolve_device(device_spec: str = "auto") -> str:
    """Resolve 'auto'/'cuda'/'cpu' into an available torch device string without crashing if torch is absent."""
    spec = (device_spec or "auto").strip().lower()
    if spec == "cpu":
        return "cpu"
    try:
        import torch  # type: ignore[import-not-found]

        if torch.cuda.is_available():
            return "cuda" if spec == "auto" else spec
    except Exception:
        pass
    return "cpu"


def configure_runtime_env(cfg: GpuServiceConfig | None = None) -> GpuServiceConfig:
    """Set HuggingFace / stem_splitter cache env vars and vendor sys.path entries before ML imports."""
    cfg = cfg or GpuServiceConfig.from_env()

    os.environ.setdefault("HF_HOME", str(cfg.hf_home))
    if cfg.hf_offline:
        os.environ.setdefault("HF_HUB_OFFLINE", "1")
    os.environ.setdefault("HF_HUB_DISABLE_XET", "1")
    os.environ.setdefault("STEM_SPLITTER_CACHE", str(cfg.stem_splitter_cache))
    os.environ.setdefault("OMP_NUM_THREADS", "4")
    os.environ.setdefault("OPENBLAS_NUM_THREADS", "2")
    os.environ.setdefault("PYTHONUNBUFFERED", "1")

    for path in (cfg.sheetsage_vendor_dir, cfg.tsumugi_chords_repo, cfg.tsumugi_dir):
        if path.is_dir():
            s = str(path.resolve())
            if s not in sys.path:
                sys.path.insert(0, s)

    return cfg
