# Standalone Legato Remote GPU Inference Service
# Build from repository root:
#   docker build -f gpu_service/Dockerfile -t legato-gpu:latest .
# Run with NVIDIA Container Toolkit:
#   docker run --gpus all -p 8790:8790 \
#     -e GPU_API_KEY="change-me" \
#     -v /mnt/models:/models \
#     -v /mnt/gpu-storage:/data/gpu-storage \
#     legato-gpu:latest

FROM nvidia/cuda:12.4.1-cudnn-runtime-ubuntu22.04

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    GPU_STORAGE_DIR=/data/gpu-storage \
    GPU_MODEL_ROOT=/models \
    HF_HOME=/models/hf \
    STEM_SPLITTER_CACHE=/models/stem \
    GPU_DEVICE=auto \
    GPU_TSUMUGI_BATCH=4 \
    GPU_MAX_QUEUE=16 \
    GPU_MAX_UPLOAD_MB=120 \
    GPU_BLOB_TTL_SEC=86400 \
    GPU_RESULT_TTL_SEC=21600 \
    GPU_MOCK_MODE=0

RUN apt-get update && apt-get install -y --no-install-recommends \
    python3.11 \
    python3.11-venv \
    python3-pip \
    ffmpeg \
    libsndfile1 \
    git \
    curl \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && ln -sf /usr/bin/python3.11 /usr/bin/python3 \
    && ln -sf /usr/bin/python3.11 /usr/bin/python

WORKDIR /app

# Install PyTorch CUDA wheels + standalone GPU service Python dependencies
RUN python -m pip install --upgrade pip \
    && python -m pip install \
        --index-url https://download.pytorch.org/whl/cu124 \
        torch torchaudio \
    && python -m pip install \
        "fastapi>=0.115,<1.0" \
        "uvicorn[standard]>=0.30,<1.0" \
        "pydantic>=2.7,<3.0" \
        "python-multipart>=0.0.9" \
        "httpx>=0.27,<1.0" \
        "numpy>=1.26,<3.0" \
        "soundfile>=0.12" \
        "mido>=1.3" \
        "pretty_midi>=0.2.10" \
        "huggingface_hub>=0.24"

# Copy ONLY the standalone gpu_service package (zero dependency on backend/)
COPY gpu_service/ /app/gpu_service/

RUN mkdir -p /data/gpu-storage /models

VOLUME ["/data/gpu-storage", "/models"]

EXPOSE 8790

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD curl -fsS http://127.0.0.1:8790/healthz || exit 1

# Single Uvicorn worker keeps serialized GPU VRAM usage predictable
CMD ["uvicorn", "gpu_service.app:app", "--host", "0.0.0.0", "--port", "8790", "--workers", "1"]
