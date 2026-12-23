"""Legato /v1 API on CPU and serialized, on-demand GPU inference."""
from functools import lru_cache

import modal

from deploy.modal_models import MODEL_VOLUME

APP_NAME = "legato-gpu"
SECRET_NAME = "legato-gpu-api"
app = modal.App(APP_NAME)
models = modal.Volume.from_name(MODEL_VOLUME)
data = modal.Volume.from_name("legato-jobs-v1", create_if_missing=True, version=2)
progress = modal.Dict.from_name("legato-progress-v1", create_if_missing=True)
secret = modal.Secret.from_name(SECRET_NAME, required_keys=["GPU_API_KEY"])

base = (
    modal.Image.debian_slim(python_version="3.11")
    .pip_install("fastapi==0.141.1", "httpx==0.28.1", "python-multipart==0.0.32",
                 "numpy==2.4.6", "pretty-midi==0.2.11.post0", "mido==1.3.3")
    .env({"GPU_STORAGE_DIR": "/data", "GPU_MOCK_MODE": "0", "GPU_ALLOW_UNAUTHENTICATED": "0"})
)
web_image = base.add_local_python_source("gpu_service")
gpu_image = (
    base.apt_install("ffmpeg", "libsndfile1", "libgomp1", "build-essential")
    .uv_pip_install("torch==2.13.0", "torchaudio==2.11.0", "torchcodec==0.16.0")
    .uv_pip_install(
        # NumPy 2.4's testing module fails during SciPy import in this worker.
        "numpy==2.2.6",
        "stem-splitter==0.0.9", "dlchordx==1.0.5", "chord-romanizer==0.1.18",
        "librosa==0.11.0", "einops==0.8.2", "mir_eval==0.8.2", "soundfile==0.14.0",
        "scipy==1.17.1", "numba==0.67.0", "safetensors==0.8.0", "pyyaml==6.0.3",
        "huggingface_hub==1.29.0", "symusic==0.6.0",
    )
    .run_commands("python -c 'import torch, scipy.linalg, numba, stem_splitter.inference'")
    .env({
        "GPU_DEVICE": "cuda", "GPU_MODEL_ROOT": "/models", "GPU_TSUMUGI_BATCH": "4",
        "GPU_COMPILE_SEPARATOR": "0", "HF_HUB_OFFLINE": "1",
        "HF_HOME": "/models/hf", "NUMBA_CACHE_DIR": "/tmp/numba",
        "PYTHONDONTWRITEBYTECODE": "1",
    })
    .add_local_python_source("gpu_service")
)


@lru_cache(maxsize=1)
def _worker():
    import torch
    from gpu_service.config import GpuServiceConfig
    from gpu_service.serverless import InferenceWorker

    if not torch.cuda.is_available():
        raise RuntimeError("No CUDA device in the Modal GPU container")
    print(f"Legato inference device: {torch.cuda.get_device_name()}", flush=True)
    return InferenceWorker(GpuServiceConfig.from_env(), data, progress)


@app.function(
    image=gpu_image, gpu=["L4", "A10"], cpu=2, memory=12288, timeout=1800,
    min_containers=0, max_containers=1, scaledown_window=15,
    volumes={"/data": data, "/models": models.with_mount_options(read_only=True)},
)
def infer(job: dict) -> dict:
    return _worker().run(job)


@app.function(
    image=web_image, secrets=[secret], volumes={"/data": data},
    min_containers=0, max_containers=1, scaledown_window=30, timeout=150,
)
@modal.asgi_app()
def api():
    from gpu_service.app import create_app
    from gpu_service.config import GpuServiceConfig
    from gpu_service.serverless import Gateway

    cfg = GpuServiceConfig.from_env()
    if not cfg.api_key:
        raise RuntimeError("Missing GPU_API_KEY")
    return create_app(manager=Gateway(cfg, data, infer, modal.FunctionCall.from_id, progress))
