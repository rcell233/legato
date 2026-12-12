# 12 · CPU / 远端 GPU 分离架构与 WAN HTTP API 规范（`/v1`）

> 本文档定义 Legato（`https://github.com/rcell233/legato`）**纯 CPU 业务服务端**（`backend/` + `web/`）与**独立远端 GPU 推理服务**（`gpu_service/`）之间的架构边界、公网（WAN）传输协议、带宽预算、安全鉴权、幂等容错与离线降级规范。

---

## 1. 架构总览与依赖隔离

Legato 将重计算 AI 推理（6 轨分离、多乐器 AMT 转写、MERT 旋律/节拍/段落/和弦分析）彻底抽离至无状态的独立服务 `gpu_service/`，与面向用户的 Web 前端、SQLite 数据库、媒体流服务及曲谱后处理完全解耦。

```mermaid
flowchart LR
  subgraph Host["主机 A · 纯 CPU 服务器 (本地 PC / NAS / 轻量 VPS)"]
    UI["Web 前端 (React + Verovio + SpessaSynth)<br/>web/serve-prod.mjs :5288"]
    API["CPU FastAPI 服务端<br/>backend/app.py :8780<br/>SQLite · 曲库 · 练习评测 · 曲谱量化"]
    DATA[("本地数据目录<br/>SQLite + derived/ + mix/")]
    MUSIC[("本地音乐库 (只读)<br/>FLAC / MP3 / LRC")]
    UI <-->|/api, /ws| API
    UI -.->|零拷贝 /media/*| DATA
    API <--> DATA
    API --> MUSIC
  end

  subgraph Cloud["主机 B · 远端 GPU 节点 (如 GCP L4 / T4 VM，可按需开关机)"]
    TLS["HTTPS TLS 反代<br/>Caddy / Cloud LB :443"]
    GPU["Standalone GPU Service<br/>gpu_service/app.py :8790<br/>SheetSage2 + Tsumugi + 1-Pass 预混"]
    SCRATCH[("临时缓存<br/>SHA-256 Blobs (24h TTL)<br/>ZIP Bundles (6h TTL)")]
    TLS <--> GPU
    GPU <--> SCRATCH
  end

  API <==>|"HTTPS WAN /v1/*<br/>Bearer Auth · SHA-256 Dedup · ZIP Bundle"| TLS
```

### 依赖边界

| 层级 | 纯 CPU 服务端（`requirements-cpu.txt`） | 独立 GPU 推理服务（`requirements-gpu.txt`） |
|---|---|---|
| **Web / HTTP** | `fastapi`, `uvicorn[standard]`, `pydantic`, `python-multipart`, `httpx` | `fastapi`, `uvicorn[standard]`, `pydantic`, `python-multipart`, `httpx` |
| **音频 / MIDI / 图像** | `mutagen`, `mido`, `pretty_midi`, `numpy`, `Pillow` | `numpy`, `soundfile`, `pretty_midi` |
| **ML / GPU** | **无**（零 `torch` / `torchaudio` / CUDA / `soundfile`） | `torch` (CUDA), `torchaudio`, `huggingface_hub` + 上游模型包 |
| **持久化与耦合** | SQLite + 本地音乐目录 + 产物目录 | **零 SQLite、零 `backend/` 导入**，仅使用临时目录与 TTL GC |
| **系统依赖** | `ffmpeg`（`libmp3lame`, `libwebp`）、Node.js 20+ | `ffmpeg`（`libmp3lame`）、`libsndfile1`、NVIDIA CUDA 驱动 |

> **单机本地开发**：与远端 GCP 完全复用同一套协议——在本地启动 `uvicorn gpu_service.app:app --port 8790`，并设置 `GPU_API_URL=http://127.0.0.1:8790` 即可。

---

## 2. WAN 带宽与音质优化预算

针对一首典型 **4 分钟（240s）** 歌曲：

| 传输方向 | 负载内容 | 朴素方案 | 优化方案（`/v1` 协议） | 关键优化点 |
|---|---|---|---|---|
| **上行（CPU → GPU）** | 压缩音频 `original.mp3`（160 kbps CBR, 44.1 kHz） | 35–55 MB（FLAC/WAV） | **4.80 MB**（缓存命中时 **0 MB**） | CPU 侧先在本地生成可复用 `audio/original.mp3`，计算 SHA-256 后先探测 `HEAD /v1/blobs/{sha256}` |
| **下行（GPU → CPU）** | 单个 `.zip` 产物包（MP3 使用 `ZIP_STORED`，JSON/MIDI 使用 `ZIP_DEFLATED`） | ~280 MB（6 轨 WAV）或 ~28.8 MB（6 轨 MP3） | **~9.67 MB** | GPU 节点直接从 6 轨原始 WAV 计算 `stem_peaks.json` 并 **1-Pass** 编码 `mix/lead.mp3` + `mix/backing.mp3`，避免 MP3→MP3 二次有损转码，并省去 4× 冗余分轨传输 |
| **单曲往返总流量** | 完整转谱 + 伴奏分离 | ~320 MB（WAV）/ ~75 MB（FLAC+6MP3） | **~14.5 MB**（重试/去重时 **~9.7 MB**） | 相对原始 WAV 降低 **~22×**；100 Mbps 公网出口下载耗时 < 1 秒 |

---

## 3. 安全与传输规范

1. **TLS 传输加密**：公网部署时必须在 GPU 节点前端使用 Caddy（见 `deploy/Caddyfile.gpu.example`）、Nginx 或 GCP Cloud Load Balancer 终结 HTTPS，禁止将 `8790` 端口直接暴露于公网。
2. **共享密钥鉴权**：所有 `/v1/*` 接口均要求携带密钥，服务端使用常量时间比较（`hmac.compare_digest`）校验：
   - 首选请求头：`Authorization: Bearer <GPU_API_KEY>`
   - 备用请求头：`X-API-Key: <GPU_API_KEY>`
   - 未认证或密钥不匹配统一返回 `401 Unauthorized`。仅当 `GPU_ALLOW_UNAUTHENTICATED=1` 且 `GPU_API_KEY` 为空时允许本地回环无鉴权调试。
3. **可选 Webhook 签名**：若请求体提供 `callbackUrl` 且配置了 `GPU_WEBHOOK_SECRET`，GPU 节点回调时附带：
   ```http
   X-Legato-Signature: sha256=<hex(HMAC-SHA256(GPU_WEBHOOK_SECRET, raw_body))>
   ```
4. **产物完整性与安全解包**：CPU 客户端接收 ZIP 后，先校验整包 `X-Bundle-SHA256`，再严格拦截路径穿越（zip-slip，仅允许相对路径且不得包含 `..` 或绝对路径），逐文件校验 `manifest.json` 中记录的 SHA-256 后，才原子移动至 `DATA_DIR/songs/{song_id}/`。

---

## 4. `/v1` HTTP API 端点规范

### 4.1 `GET /v1/health`

探测远端 GPU 节点在线状态、显存、模型加载情况、队列深度与磁盘余量。

- **响应 `200 OK`**：
```json
{
  "ok": true,
  "version": "1.0.0",
  "gpu": {
    "available": true,
    "name": "NVIDIA L4",
    "vramTotalMB": 23034,
    "vramUsedMB": 8420
  },
  "models": {
    "scoreLoaded": true,
    "stemsLoaded": true,
    "sheetsage": "SheetSage2-Refined",
    "chords": "Tsumugi-Chords",
    "tsumugi": "tsumugi-v2"
  },
  "queue": {
    "running": 1,
    "queued": 2,
    "maxQueue": 16
  },
  "diskFreeGB": 64.2
}
```

### 4.2 `HEAD /v1/blobs/{sha256}` 与 `PUT /v1/blobs/{sha256}`（音频去重缓存）

基于内容寻址（64 位小写十六进制 SHA-256）避免重试或重跑任务时重复上传音频。

- **`HEAD /v1/blobs/{sha256}`**
  - `200 OK`（附带 `X-Blob-Bytes: <int>`）：该音频已在 GPU 节点缓存（默认 TTL 24h），可直接以 `application/json` 提交任务。
  - `404 Not Found`：缓存未命中，需在 `POST /v1/jobs` 中通过 `multipart/form-data` 上传音频，或先调用 `PUT /v1/blobs/{sha256}`。
- **`PUT /v1/blobs/{sha256}`**
  - 请求体为原始音频字节流（如 `Content-Type: audio/mpeg`），可选 `X-Content-SHA256` 校验头；服务端流式落盘并验证实际 SHA-256 匹配路径参数后返回 `200 OK` / `201 Created`（不匹配返回 `400 Bad Request`，超过 `GPU_MAX_UPLOAD_MB` 返回 `413 Payload Too Large`）。

### 4.3 `POST /v1/jobs`（创建异步推理任务）

- **请求头**：
  - `Authorization: Bearer <GPU_API_KEY>`（或 `X-API-Key`）
  - `Idempotency-Key: <song_id>:<audio_sha256>:<stage>:v1`（强烈推荐）：相同幂等键若对应处于 `queued` / `running` / `done` 状态的任务，直接返回已有任务信息，防止公网超时重试导致重复占用 GPU 算力。
- **请求体（两种格式二选一）**：
  1. `multipart/form-data`（Blob 未缓存时）：
     - `audio`：音频文件字段（推荐 `original.mp3`）
     - `meta`：JSON 字符串（结构见下）
  2. `application/json`（`HEAD /v1/blobs/{sha256}` 返回 `200` 时）：
     - 直接发送 `meta` JSON 对象。
- **`meta` JSON 结构**：
```json
{
  "songId": "omens-of-love",
  "audioSha256": "<64-char lowercase hex>",
  "filename": "original.mp3",
  "stage": "full_pipeline",
  "options": {
    "mp3Bitrate": "160k",
    "peakBins": 60,
    "includeStems": false,
    "skipScore": false
  },
  "callbackUrl": "https://cpu.example.com/api/internal/gpu-webhook"
}
```
- **响应状态码**：
  - `202 Accepted`（或幂等命中返回 `200`/`202`）：
    ```json
    {
      "jobId": "gj_01JXYZ...",
      "status": "queued",
      "position": 0,
      "pollAfterSec": 2
    }
    ```
  - `409 Conflict`：幂等键冲突（参数不一致）
  - `413 Payload Too Large`：上传文件超过 `GPU_MAX_UPLOAD_MB`（默认 `120 MB`）
  - `429 Too Many Requests`：队列已满（`GPU_MAX_QUEUE`，默认 `16`），附带 `Retry-After`

### 4.4 `GET /v1/jobs/{job_id}`（轮询任务状态与细粒度进度）

- **任务状态机**：`queued` → `running` → `done` | `failed` | `cancelled`
- **响应 `200 OK`**：
```json
{
  "jobId": "gj_01JXYZ...",
  "songId": "omens-of-love",
  "status": "running",
  "progress": 62.5,
  "step": "transcribe",
  "label": "转写分轨: vocals",
  "createdAt": 1765500000,
  "startedAt": 1765500003,
  "finishedAt": null,
  "elapsedSec": 41.2,
  "resultReady": false,
  "bundleBytes": null,
  "bundleSha256": null,
  "error": null
}
```

### 4.5 `GET /v1/jobs/{job_id}/result`（断点续传下载产物包）

仅当 `status == "done"` 且 `resultReady == true` 时可用（否则返回 `409 Conflict` 或 `404 Not Found`）。

- **响应头**：
  - `Content-Type: application/zip`
  - `Accept-Ranges: bytes`
  - `Content-Length: <bytes>`
  - `ETag: "<bundle_sha256>"`
  - `X-Bundle-SHA256: <64-char lowercase hex>`
- 支持标准 HTTP `Range: bytes=<start>-<end>`（返回 `206 Partial Content` 与 `Content-Range`），公网中断后可无缝断点续传。

### 4.6 `DELETE /v1/jobs/{job_id}`（取消任务或确认回收磁盘）

- 若任务处于 `queued` / `running`：标记取消并返回 `200 OK`。
- 若任务处于 `done` / `failed` / `cancelled`：立即删除产物 ZIP 与任务元数据并返回 `204 No Content`。
- **兜底 TTL GC**：即便 CPU 客户端断网未发送 `DELETE`，GPU 服务后台定时清理超时产物（默认 `GPU_RESULT_TTL_SEC=21600`，6 小时）与过期音频 Blob（默认 `GPU_BLOB_TTL_SEC=86400`，24 小时），确保 GPU 虚拟机磁盘永不撑爆。

---

## 5. 产物 ZIP 包结构与 `manifest.json` Schema

压缩策略：`.mp3` 文件采用 `ZIP_STORED`（避免无意义 CPU 压缩消耗），`.json` 与 `.mid` 采用 `ZIP_DEFLATED`。

```text
bundle.zip
├── manifest.json
├── analysis/
│   ├── sheetsage.json      # 节拍、强拍、旋律、段落、调性、和弦（~35 KB deflated）
│   ├── tsumugi.mid         # 多乐器分轨 MIDI（~25 KB deflated）
│   └── stem_peaks.json     # 6 轨 60-bin 波形包络（~1.5 KB deflated）
└── mix/
    ├── lead.mp3            # 1-pass WAV→160k CBR 主旋律轨（~4.8 MB stored）
    └── backing.mp3         # 1-pass WAV→160k CBR 伴奏轨（~4.8 MB stored）
```
（仅当 `options.includeStems=true` 时额外包含 `stems/*.mp3`。）

### `manifest.json`（`schemaVersion: 1`）

```json
{
  "schemaVersion": 1,
  "jobId": "gj_01JXYZ...",
  "songId": "omens-of-love",
  "audioSha256": "<64-char hex>",
  "elapsedSec": 68.4,
  "melodySource": "inst",
  "mix": {
    "leadStems": ["other"],
    "backingStems": ["vocals", "bass", "drums", "guitar", "piano"]
  },
  "models": {
    "sheetsage": "SheetSage2-Refined",
    "chords": "Tsumugi-Chords",
    "tsumugi": "tsumugi-v2"
  },
  "files": {
    "analysis/sheetsage.json": { "bytes": 148210, "sha256": "<64-char hex>" },
    "analysis/tsumugi.mid":    { "bytes": 76402,  "sha256": "<64-char hex>" },
    "analysis/stem_peaks.json":{ "bytes": 2910,   "sha256": "<64-char hex>" },
    "mix/lead.mp3":            { "bytes": 4812032,"sha256": "<64-char hex>" },
    "mix/backing.mp3":         { "bytes": 4812032,"sha256": "<64-char hex>" }
  }
}
```

下载校验解包完成后，CPU 服务端自动执行：
1. `process_score_stage()`：生成 `derived/{timemap.json, score.json, difficulty.json, score.musicxml}` 并更新 SQLite 曲目与乐段索引。
2. `process_full_stage(strict=True)`：执行旋律-MIDI 匹配 `analysis/melody_match.json`，复用包内 `stem_peaks.json` 与 `mix/{lead,backing}.mp3`，标记曲目 `full_ready`。
3. 调用 `DELETE /v1/jobs/{job_id}` 释放远端 GPU 磁盘。

---

## 6. 超时、重试与离线降级矩阵

### 6.1 客户端超时与重试策略（`backend/gpu_client.py`）

| 操作 | 超时配置 | 重试 / 容错策略 |
|---|---|---|
| `GET /v1/health` | connect `3s`, read `5s` | 离线时按 `15s → 30s → 60s` 指数退避探测，上线后自动恢复队列 |
| `POST /v1/jobs` | connect `10s`, write `120s`, read `30s` | 携带相同 `Idempotency-Key` 重试最多 3 次（退避 `2s, 6s, 15s`） |
| `GET /v1/jobs/{id}` | timeout `10s`，每 `2–3s` 轮询 | 连续容忍最多 `5` 次瞬时公网抖动，不因单次丢包误判失败 |
| `GET /v1/jobs/{id}/result` | 流式 read `180s` | 断连后自动携带 `Range: bytes=<offset>-` 断点续传并校验 `X-Bundle-SHA256` |
| 单任务总墙钟上限 | `GPU_JOB_TIMEOUT_SEC`（默认 `900s`） | 覆盖 10 分钟以上长曲目推理 |
| CPU 服务端重启恢复 | SQLite `job.remote_job_id` 持久化 | 调度器启动时若存在 `running` 且含 `remote_job_id` 的任务，直接重连轮询而不重复提交 |

### 6.2 优雅离线与纯 CPU 模式降级矩阵

| 运行模式（`SCORE_LIB_GPU_MODE`） | `gpuMode` | `gpuOnline` / `workerAlive` | 曲库 / 播放 / 跟谱 / 练习 / 统计 | 新上传 / 待转谱任务行为 |
|---|---|---|---|---|
| `disabled`（或 `auto` 且未设 `GPU_API_URL`） | `"disabled"` | `false` | **100% 正常可用** | 安全保持 `status='queued'`（**绝不标为 failed**）；UI 队列抽屉平静提示纯 CPU 模式 |
| `remote` 且远端 GCP GPU VM 关机 / 断网 | `"remote"` | `false` | **100% 正常可用** | 安全保持 `status='queued'`；后台退避探测，GCP 开机上线后自动接续消化队列 |
| `remote` 且远端 GPU 在线 | `"remote"` | `true` | **100% 正常可用** | 自动压缩上传 → 实时 WebSocket 推送进度 → 下载校验 → CPU 后处理 → 清理远端缓存 |

`GET /api/health` 与 `GET /api/jobs` 在保持 `workerAlive: bool` 向后兼容的基础上，同步返回 `gpuMode: "remote" | "local" | "disabled"`、`gpuOnline: bool` 与 `gpuDetail: string | null`，供前端 `QueueDrawer` 与运维监控清晰展示当前状态。
