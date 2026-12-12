# Legato Standalone Remote GPU Inference Service (`gpu_service/`)

A completely self-contained FastAPI GPU inference microservice for **Legato**. It has **zero** imports from `backend/`, **zero** SQLite state, and **zero** NAS mount assumptions so it can be deployed independently on a remote cloud GPU VM (e.g. GCP L4 / T4) and consumed over WAN by a lightweight CPU-only Legato server.

## WAN Bandwidth Optimization

For a typical 4-minute song:
- **Upload (CPU → GPU)**: `original.mp3` (160 kbps CBR, ~4.8 MB) — or **0 MB** on SHA-256 dedup hit (`HEAD /v1/blobs/{sha256}`).
- **On-GPU 1-pass premix**: Keeps raw separated 6-stem WAVs in local scratch storage, computes `analysis/stem_peaks.json`, selects complementary `leadStems` / `backingStems`, and encodes `mix/lead.mp3` & `mix/backing.mp3` directly from the raw WAVs in **1 pass** (no double-lossy MP3→MP3 transcoding, no 6-stem transfer bloat).
- **Download (GPU → CPU)**: Single `.zip` bundle (~9.7 MB, `ZIP_STORED` for `.mp3` + `ZIP_DEFLATED` for `.json`/`.mid`) with HTTP `Range` (`206 Partial Content`) resumable downloads and `X-Bundle-SHA256` + per-file SHA-256 verification in `manifest.json`.

---

## 1. GCP GPU VM Setup (L4 / T4)

### Recommended Machine Types
- **Best price/performance**: `g2-standard-4` (1× NVIDIA L4 24 GB VRAM, 4 vCPU, 16 GB RAM, 100 GB Balanced PD).
- **Budget option**: `n1-standard-4` + 1× NVIDIA T4 (16 GB VRAM, 100 GB Balanced PD).

### Provision with `gcloud`
```bash
gcloud compute instances create legato-gpu \
  --zone=us-central1-a \
  --machine-type=g2-standard-4 \
  --accelerator=type=nvidia-l4,count=1 \
  --maintenance-policy=TERMINATE \
  --boot-disk-size=100GB \
  --boot-disk-type=pd-balanced \
  --image-family=common-cu124-ubuntu-2204-nvidia-550 \
  --image-project=deeplearning-platform-release \
  --tags=legato-gpu
```

Verify CUDA inside the VM:
```bash
nvidia-smi
```

---

## 2. Model Weights & Vendor Checkout Layout

Place vendor repos and model caches under `GPU_MODEL_ROOT` (e.g. `/mnt/models`):

```text
/mnt/models/
├── hf/                         # HF_HOME (SheetSage2-Refined MERT + heads snapshot)
├── stem/                       # STEM_SPLITTER_CACHE (6-stem separator weights)
├── tsumugi-chords/             # TSUMUGI_CHORDS_REPO (Python source)
├── tsumugi-chords-weights/     # TSUMUGI_CHORDS_WEIGHTS (config.json + weights)
└── vendor/
    ├── SheetSage2-Refined/     # SHEETSAGE_VENDOR_DIR
    └── tsumugi/                # TSUMUGI_DIR (contains checkpoints/ and instrument_agnostic_amt/)
```

All paths are configurable individually via environment variables (see below).

---

## 3. Running the Service

### Option A: Docker (Recommended)
```bash
# Build from repository root
docker build -f gpu_service/Dockerfile -t legato-gpu:latest .

# Generate a strong API key
export GPU_API_KEY="$(openssl rand -hex 32)"

# Run on loopback (expose publicly only via HTTPS reverse proxy)
docker run -d --name legato-gpu --restart unless-stopped \
  --gpus all \
  -p 127.0.0.1:8790:8790 \
  -e GPU_API_KEY="${GPU_API_KEY}" \
  -e GPU_STORAGE_DIR=/data/gpu-storage \
  -e GPU_MODEL_ROOT=/models \
  -e HF_HUB_OFFLINE=0 \
  -v /mnt/models:/models \
  -v /mnt/gpu-storage:/data/gpu-storage \
  legato-gpu:latest
```

### Option B: Direct Python venv
```bash
export GPU_API_KEY="$(openssl rand -hex 32)"
export GPU_STORAGE_DIR=/mnt/gpu-storage
export GPU_MODEL_ROOT=/mnt/models
uvicorn gpu_service.app:app --host 127.0.0.1 --port 8790 --workers 1
```

### Local Pure-CPU Mock Mode (CI / Integration Testing)
No GPU, PyTorch, or ffmpeg required:
```bash
export GPU_MOCK_MODE=1
export GPU_API_KEY=dev-secret
uvicorn gpu_service.app:app --host 127.0.0.1 --port 8790 --workers 1
```

Run the unit test suite:
```bash
python -m unittest gpu_service/tests/test_gpu_service.py -v
```

---

## 4. HTTPS Reverse Proxy (Caddy) & Firewall Security

Never expose port `8790` directly over plain HTTP on the public internet. Bind `uvicorn` to `127.0.0.1:8790` and terminate TLS with **Caddy**:

```caddyfile
gpu.legato.example.com {
    reverse_proxy 127.0.0.1:8790 {
        flush_interval -1
        transport http {
            read_timeout 300s
            write_timeout 300s
        }
    }
}
```

### GCP Firewall Hardening
1. Open only TCP `443` (and `80` for Let's Encrypt ACME HTTP-01) on instances tagged `legato-gpu`.
2. Keep port `8790` blocked from external traffic.
3. Always set a 32-byte random `GPU_API_KEY` (never enable `GPU_ALLOW_UNAUTHENTICATED=1` in production).
4. Optionally restrict ingress source IP ranges to your home/office CPU server IP or use Tailscale / Cloudflare Tunnel.

---

## 5. Auto-Start / Auto-Stop Cost Saving on GCP

Legato's CPU server gracefully handles an offline GPU VM: new uploads stay `queued` in SQLite and automatically drain as soon as the GPU VM boots.

### Manual On-Demand Start / Stop
```bash
# Start GPU VM when you want to transcribe a batch
gcloud compute instances start legato-gpu --zone=us-central1-a

# Stop GPU VM when done (pay only for disk storage ~$10/mo, $0 GPU compute)
gcloud compute instances stop legato-gpu --zone=us-central1-a
```

### Scheduled Off-Hours Shutdown (GCP Instance Schedules)
Create a GCP Resource Policy to automatically stop the VM every night (e.g., 01:00 local time) so you never accidentally leave a GPU VM running overnight.

### Optional Idle Auto-Shutdown Cron
Poll `GET http://127.0.0.1:8790/v1/health` (with `Authorization: Bearer $GPU_API_KEY`) every 5 minutes; if `queue.running == 0` and `queue.queued == 0` for 30 consecutive minutes, call `sudo poweroff`.

---

## 6. Environment Variables

| Variable | Default | Description |
|---|---|---|
| `GPU_API_KEY` | `""` | Required shared secret (`Authorization: Bearer` or `X-API-Key`). |
| `GPU_ALLOW_UNAUTHENTICATED` | `0` | Set `1` **only** for local dev without `GPU_API_KEY`. |
| `GPU_STORAGE_DIR` | `./gpu-storage` | Local SSD dir for blobs, job metadata, workdirs, and ZIP bundles. |
| `GPU_MODEL_ROOT` / `PIANO_COVER_ROOT` | `./models` | Root directory for vendor checkouts and model weights. |
| `SHEETSAGE_VENDOR_DIR` | `$GPU_MODEL_ROOT/vendor/SheetSage2-Refined` | Path to `sheetsage2_refined` package. |
| `TSUMUGI_CHORDS_REPO` | `$GPU_MODEL_ROOT/tsumugi-chords` | Path to `tsumugi_chords` source repo. |
| `TSUMUGI_CHORDS_WEIGHTS` | `$GPU_MODEL_ROOT/tsumugi-chords-weights` | Path to Tsumugi-Chords weights directory. |
| `TSUMUGI_DIR` | `$GPU_MODEL_ROOT/vendor/tsumugi` | Path to Tsumugi repo (with `checkpoints/`). |
| `HF_HOME` | `$GPU_MODEL_ROOT/hf` | HuggingFace cache directory. |
| `HF_HUB_OFFLINE` | `0` | Set `1` to disallow outbound HuggingFace network access. |
| `STEM_SPLITTER_CACHE` | `$GPU_MODEL_ROOT/stem` | Cache directory for 6-stem separator weights. |
| `GPU_DEVICE` | `auto` | `auto`, `cuda`, `cuda:0`, or `cpu`. |
| `GPU_TSUMUGI_BATCH` | `4` | Window batch size for Tsumugi AMT inference. |
| `GPU_MAX_QUEUE` | `16` | Maximum queued jobs before returning `429 Too Many Requests`. |
| `GPU_MAX_UPLOAD_MB` | `120` | Maximum audio upload size before returning `413`. |
| `GPU_BLOB_TTL_SEC` | `86400` | TTL (seconds) for cached audio blobs before GC. |
| `GPU_RESULT_TTL_SEC` | `21600` | TTL (seconds) for uncollected result ZIP bundles before GC. |
| `GPU_WEBHOOK_SECRET` | `""` | HMAC-SHA256 secret for `X-Legato-Signature` webhook headers. |
| `GPU_MOCK_MODE` | `0` | Set `1` to run pure-CPU synthetic pipeline without torch/ffmpeg. |
| `GPU_PRELOAD_MODELS` | `0` | Set `1` to preload SheetSage + Chords into VRAM at startup. |

---

## 7. `/v1` API Summary

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/healthz` | Unauthenticated minimal liveness probe (`{"ok": true}`). |
| `GET` | `/v1/health` | GPU VRAM, loaded model status, queue counts, `diskFreeGB`. |
| `HEAD` | `/v1/blobs/{sha256}` | Check cached audio blob (`200` + `X-Blob-Bytes` or `404`). |
| `PUT` | `/v1/blobs/{sha256}` | Streaming audio upload with SHA-256 verification. |
| `POST` | `/v1/jobs` | Submit async job (`multipart/form-data` or `application/json`, supports `Idempotency-Key`). |
| `GET` | `/v1/jobs/{job_id}` | Poll job status, progress (`0..100`), step, label, and bundle info. |
| `GET` | `/v1/jobs/{job_id}/result` | Stream ZIP artifact bundle (`Range` / `206`, `ETag`, `X-Bundle-SHA256`). |
| `DELETE` | `/v1/jobs/{job_id}` | Cancel queued/running job (`200`) or delete finished bundle (`204`). |
