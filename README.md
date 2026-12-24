# Legato（连音）

> Legato 是供电吹管、萨克斯、口琴、长笛等旋律乐器使用的**开源本地曲谱库与智能陪练系统**。
> 听谱、练习和麦克风识别都可以在没有 GPU 的情况下使用。AI 自动转谱与伴奏分离可按需连接远端 GPU。

---

## 核心特性

- **五线谱与实时跟谱**：基于 Verovio 的高清晰度 SVG 乐谱排版（支持横向滚屏与多行谱架模式）、自动按乐器音域推荐移调、和弦标记与 `.lrc` 歌词对齐。
- **三音源低延迟练习播放器**：原曲、去主旋律伴奏（Lead / Backing 预混）、以及基于 SpessaSynth SoundFont 的多轨 MIDI 合成；支持无损变速、实时移调、A-B 循环与节拍器。
- **实时判定与复盘**。可接电吹管或 MIDI 键盘，也可戴上耳机用麦克风练习原声乐器。支持试音、延迟校准、跟奏、等待、错音复盘和小节热力图。
- **乐段检索与曲目进度管理**：自动切分主歌/副歌/乐句/长乐段组合并计算吹奏专项难度（1–10 级），提供段落 × 速度掌握矩阵与练习日历。
- **CPU / 远端 GPU 彻底解耦**：Web 前端与 FastAPI 主服务**零 PyTorch / CUDA 依赖**；远端 GPU 推理服务通过优化后的 HTTPS `/v1` 协议通信，单曲往返流量仅 ~14.5 MB（支持 SHA-256 去重与断点续传），GPU 离线时待转谱任务安全排队，其余功能零影响。

---

## 系统架构

```mermaid
flowchart LR
  Browser["浏览器 / iPad 谱架<br/>Web MIDI · 麦克风单音识别 · AudioWorklet · Verovio"]
  subgraph CPU["主机 A：纯 CPU 服务器（零 GPU）"]
    Web["Web 前端 & 静态/媒体零拷贝代理<br/>web/serve-prod.mjs :5288"]
    Backend["CPU FastAPI 服务端<br/>backend/app.py :8780<br/>SQLite · 曲谱量化 · 难度/乐段 · 练习评测"]
    Web <-->|/api, /ws| Backend
  end
  subgraph GPU["主机 B：远端 GCP GPU VM（按需启停）"]
    Caddy["Caddy / Cloud LB<br/>HTTPS TLS :443"]
    Service["Standalone GPU Service<br/>gpu_service/app.py :8790<br/>SheetSage2 + Tsumugi + 1-Pass 预混"]
    Caddy <--> Service
  end

  Browser <-->|HTTP / HTTPS| Web
  Backend <==>|"HTTPS WAN /v1/*<br/>Bearer Auth · SHA-256 Dedup · ZIP Bundle"| Caddy
```

```text
+------------------------------------------+         HTTPS WAN (/v1/*)          +-----------------------------------+
|  CPU Server + Web Host (Zero GPU)        |  --- 4.8 MB MP3 (or 0 MB dedup) -> |  Remote GCP GPU VM (L4 / T4)      |
|  - web/serve-prod.mjs (:5288)            |                                    |  - Caddy HTTPS TLS (:443)         |
|  - backend/app.py (:8780, SQLite)        |  <-- ~9.7 MB verified ZIP bundle - |  - gpu_service/app.py (:8790)     |
|  - 99% features work even when GPU is OFF|     (sheetsage+midi+lead/backing)  |  - Zero SQLite, TTL auto-GC       |
+------------------------------------------+                                    +-----------------------------------+
```

详细协议规范见 [docs/12-cpu-gpu-split-api.md](docs/12-cpu-gpu-split-api.md)。

---

## 快速开始：纯 CPU 模式（无需 GPU）

不配置 `GPU_API_URL` 时，Legato 自动进入纯 CPU 模式（`SCORE_LIB_GPU_MODE=auto` → `disabled`）。曲库浏览、导入、音频流播放、乐谱渲染、MIDI 与麦克风练习判定、精选乐段与进度统计均可使用。

### 方式 A · Docker Compose（推荐）

```bash
git clone https://github.com/rcell233/legato.git
cd legato
cp .env.example .env

# 准备本地音乐目录与数据目录（也可在 .env 中修改 SCORE_LIB_MUSIC_DIR / SCORE_LIB_DATA_DIR）
mkdir -p music data

# 启动纯 CPU 服务端 + Web 前端
docker compose -f docker-compose.cpu.yml up -d --build
```

启动后访问 `http://localhost:5288`。

### 方式 B · 本机直接运行（Linux / macOS / WSL）

依赖：Python 3.10+、Node.js 20+、`ffmpeg`。

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements-cpu.txt

# 构建前端并一键启动 CPU 后端 (:8780) + Web 服务 (:5288)
chmod +x tools/start_cpu.sh
./tools/start_cpu.sh
```

> Windows 开发调试：分别启动 `python -m uvicorn backend.app:app --port 8780` 与 `cd web && npm install && npm run dev`。

---

## 戴耳机练习原声乐器

1. 在 HTTPS 或 localhost 打开网站，戴好耳机。进入「设置 → 演奏输入 → 麦克风」，选择乐器和拾音设备。
2. 点「开启麦克风」并授权，吹一个长音。对照试音区的记谱音、实音、音分和电平。可调整拾音门限和参考 A4。
3. 在「延迟校准」中重新开启麦克风，跟拍短吹。换耳机或拾音设备后建议重新校准。
4. 打开一首已有曲谱的歌，在上栏的演奏输入中开启麦克风，再按播放。可独立选择原曲、伴奏或 MIDI 作为播放音源。

支持单人单音旋律。口琴请一次吹一个音。外放会被麦克风拾取，当前不做回声消除、和弦识别或多人分离。设备偏好保存在当前浏览器，离开页面或转到后台后拾音停止。麦克风波形只在本机处理，练习记录可包含音高、时值、输入类型和成绩。详见[设计与验收方案](docs/13-原声乐器与麦克风练习.md)。
## 可选的网站访问密码

默认不要求登录。需要公开到互联网时，在 CPU 主机项目根目录运行 `python -m backend.auth`，按提示输入两次密码。将输出的整行 `LEGATO_PASSWORD_HASH=...` 写入本机 `.env`，再设置 `LEGATO_PUBLIC_ORIGIN=https://你的域名`。保留 `LEGATO_COOKIE_SECURE=1`，对外只发布 HTTPS 网站入口。不要把密码、哈希或 `.env` 提交到 Git。

重启 API 和 Web 服务后，未登录的访问者须先输入密码才能浏览曲库、播放媒体、上传和转谱。生产环境使用 `web/serve-prod.mjs`，API 端口仅供内网使用。Docker Compose 需重新创建容器。手动启动 API 时请加载 `.env`，例如 `python -m uvicorn backend.app:app --env-file .env --host 127.0.0.1 --port 8780`。只有在本机 HTTP 调试时才将 `LEGATO_COOKIE_SECURE` 设为 `0`，并清空公网地址。

浏览器可保存此站点的密码。服务端在数据目录的 `access.sqlite` 中保留登录凭证的摘要，重启后继续有效，没有定时过期。每次打开网页都会刷新 HttpOnly Cookie，浏览器仍可能清除或限制它。使用“设置 → 退出登录”撤销当前设备的凭证。重新生成密码哈希并重启 API 可撤销所有设备的凭证。清空 `LEGATO_PASSWORD_HASH` 并重启可恢复开放访问。

## Modal 按需转谱

在项目根目录运行 `python -m deploy.setup_modal --smoke` 可准备模型、部署服务，并用 16 秒合成音频检验云端推理。脚本验证成功后会把地址和按需模式写入本机 `.env`。首次安装、模型来源、CPU 主机接入和停用方法见 [Modal 部署说明](deploy/Modal.md)。

## 远端 GCP GPU 推理节点部署（按需转谱）

`gpu_service/` 与 `backend/` 零代码耦合，可独立部署在任意配备 NVIDIA GPU（建议 ≥12 GB VRAM，如 GCP L4 / T4）的虚拟机上。平时可将 GPU VM 关机以节省费用，有新歌需要转谱时开机即可自动拉取队列。

### 1. 在 GPU 节点启动推理服务

```bash
git clone https://github.com/rcell233/legato.git
cd legato
cp .env.example .env

# 在 .env 中生成强随机密钥：openssl rand -hex 32
# 设置 GPU_API_KEY、GPU_MODEL_ROOT（模型权重路径）与 GPU_DOMAIN（如 gpu.legato.example.com）
```

**Docker Compose（含自动 HTTPS 的 Caddy 反代）：**

```bash
# 确保宿主机已安装 NVIDIA Container Toolkit，且仅开放防火墙 80/443（不要暴露 8790）
docker compose -f docker-compose.gpu.yml --profile tls up -d --build
```

**或纯虚拟环境运行：**

```bash
pip install --index-url https://download.pytorch.org/whl/cu124 torch torchaudio
pip install -r requirements-gpu.txt
uvicorn gpu_service.app:app --host 127.0.0.1 --port 8790
```

更多 GCP 实例选型、模型权重准备与开机自启步骤请参阅 [gpu_service/README.md](gpu_service/README.md)。

### 2. 在 CPU 服务器连接远端 GPU

编辑 CPU 主机的 `.env`（无需重新构建镜像，重启 `api` 即可）：

```dotenv
SCORE_LIB_GPU_MODE=remote
GPU_API_URL=https://gpu.legato.example.com
GPU_API_KEY=<与 GPU 节点一致的密钥>
```

> **单机本地有 GPU**：在同一台机器启动 `gpu_service` 并设置 `GPU_API_URL=http://127.0.0.1:8790` 即可，协议完全一致。

### 3. 命令行批量转谱与监控（可选）

```bash
# 触发 CPU 服务端扫描并实时监控队列
python tools/batch_remote.py server --api-url http://127.0.0.1:8780 --scan --watch

# 或直接向远端 GPU /v1 API 提交本地音频并下载校验后的产物包
python tools/batch_remote.py direct --gpu-url https://gpu.legato.example.com --gpu-key "$GPU_API_KEY" ./music/demo.mp3
```

---

## 环境变量一览

完整示例见 [.env.example](.env.example)。

### CPU 服务端与 Web 前端

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `SCORE_LIB_HOST` / `SCORE_LIB_PORT` | `0.0.0.0` / `8780` | CPU FastAPI 监听地址与端口 |
| `SCORE_LIB_MUSIC_DIR` | `./music` | 只读音乐源目录（支持 FLAC/MP3/WAV/M4A 等及同名 `.lrc`） |
| `SCORE_LIB_DATA_DIR` | `./data` | 运行时数据目录（SQLite、曲谱缓存、封面 WebP、伴奏 MP3、SoundFont） |
| `SCORE_LIB_GPU_MODE` | `auto` | `auto`（有 `GPU_API_URL` 时启用远端，否则禁用）/ `remote` / `disabled` |
| `GPU_API_URL` | *空* | 远端 GPU 服务 HTTPS 地址（留空即纯 CPU 模式） |
| `GPU_API_KEY` | *空* | 调用远端 GPU 的 Bearer / X-API-Key 共享密钥 |
| `GPU_ON_DEMAND` | `0` | Modal 设为 `1`，队列为空时跳过探活，允许 API 冷启动 |
| `GPU_WEBHOOK_URL` / `GPU_WEBHOOK_SECRET` | *空* | 可选完成回调地址与 HMAC 签名密钥（内网主机无需配置，轮询即可工作） |
| `GPU_JOB_TIMEOUT_SEC` | `900` | 单首曲目最大推理等待秒数 |
| `GPU_POLL_INTERVAL_SEC` | `2.5` | 远端任务进度轮询间隔（秒） |
| `GPU_MP3_BITRATE` | `160k` | 远端 1-pass 伴奏/主旋律 MP3 编码码率 |
| `HOST` / `PORT` / `API_TARGET` | `0.0.0.0` / `5288` / `http://127.0.0.1:8780` | Web 前端 `serve-prod.mjs` 监听地址与后端代理目标 |

### 独立远端 GPU 服务（`gpu_service/`）

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `GPU_HOST` / `GPU_PORT` | `0.0.0.0` / `8790` | GPU FastAPI 监听地址与端口（反代后建议绑定 `127.0.0.1`） |
| `GPU_API_KEY` | *必填* | 访问鉴权密钥（本地测试可配合 `GPU_ALLOW_UNAUTHENTICATED=1`） |
| `GPU_STORAGE_DIR` | `./gpu-storage` | 音频去重缓存、任务状态与输出 ZIP 临时目录 |
| `GPU_MODEL_ROOT` | `./models` | 上游 AI 模型仓库与权重根目录（亦可单独指定 `HF_HOME` 等） |
| `GPU_DEVICE` | `auto` | 推理设备（`cuda` / `cpu` / `auto`） |
| `GPU_TSUMUGI_BATCH` | `4` | Tsumugi 窗口推理批大小 |
| `GPU_MAX_QUEUE` / `GPU_MAX_UPLOAD_MB` | `16` / `120` | 最大排队任务数与单文件上传上限（MB） |
| `GPU_BLOB_TTL_SEC` / `GPU_RESULT_TTL_SEC` | `86400` / `21600` | 音频去重缓存（24h）与未领取产物包（6h）自动回收周期 |
| `GPU_MOCK_MODE` | `0` | 设为 `1` 时启用纯 CPU 合成假数据推理，用于 CI 与联调测试 |

---

## 目录结构

```text
legato/
├── README.md                    # 项目总览与快速部署指南
├── .env.example                 # CPU + 远端 GPU 环境变量模板
├── requirements-cpu.txt         # 纯 CPU 服务端依赖（零 torch/CUDA）
├── requirements-gpu.txt         # 独立 GPU 推理服务依赖
├── docker-compose.cpu.yml       # 纯 CPU 主机编排（CPU API + Web 前端）
├── docker-compose.gpu.yml       # 远端 GCP GPU 节点编排（NVIDIA + 可选 Caddy TLS）
├── backend/                     # 纯 CPU FastAPI 服务端（零 GPU/ML 依赖）
│   ├── app.py, config.py, db.py, jobs.py, gpu_client.py, library.py, media.py, practice.py
│   ├── routes/                  # songs / segments / practice / system REST & WebSocket API
│   ├── analysis/                # 乐理、TimeMap、量化、难度、乐段切分、旋律匹配与后处理
│   └── tests/                   # 后端与远端 GPU 客户端纯 CPU 单元测试
├── gpu_service/                 # 独立远端 GPU 推理服务（零 SQLite / backend 耦合）
│   ├── Dockerfile, README.md
│   ├── app.py, auth.py, config.py, jobs.py, storage.py, premix.py
│   ├── audio_io.py, score_fast.py, full_stems.py
│   └── tests/                   # 纯 CPU Mock 模式的 `/v1` API 契约测试
├── web/                         # React + TypeScript + Vite 前端 & serve-prod.mjs 零拷贝代理
├── deploy/                      # Dockerfile.cpu 与 Caddyfile.gpu.example HTTPS 模板
├── tools/                       # start_cpu.sh、batch_remote.py、optimize_media.py、recompute_difficulty.py
└── docs/                        # 设计文档与 12-cpu-gpu-split-api.md 协议规范
```

---

## 文档索引

- [CPU / 远端 GPU 分离架构与 `/v1` WAN API 规范](docs/12-cpu-gpu-split-api.md)
- [远端 GPU 节点部署与权重准备指南](gpu_service/README.md)
- [完整系统设计与调研文档目录](docs/README.md)
