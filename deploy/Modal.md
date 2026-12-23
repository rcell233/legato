# Legato 的 Modal GPU 后端

Web 和曲库数据库继续在 CPU 主机上运行。Modal 的 CPU 容器负责鉴权、上传、查询进度和下载 ZIP，只有提交新任务会调用 GPU。默认最多同时使用一张卡，优先分配 L4，缺货时允许使用每秒单价更高的 A10。空闲缩容窗口为 15 秒，常驻 GPU 数为 0。模型准备、容器运行、存储和流量可能产生费用。可在 Modal 控制台查看实际用量。

## 接入已部署的服务

部署脚本会更新项目根目录下的 `.env`。同一台机器用 `tools/start_cpu.sh` 或 Docker Compose 启动时会读取它。在另一台 CPU 主机运行时，将下列五项安全地合并到那台主机的 `.env`，保留原有曲库和数据目录。无需向 CPU 主机提供 Modal 账号令牌。

| 变量 | 取值 |
| --- | --- |
| `GPU_API_URL` | 部署脚本输出的 HTTPS 根地址，末尾不带 `/v1` |
| `GPU_API_KEY` | 部署机 `.env` 中的共享密钥，勿提交到 Git |
| `GPU_ON_DEMAND` | `1` |
| `SCORE_LIB_GPU_MODE` | `remote` |
| `GPU_JOB_TIMEOUT_SEC` | `2100`，给冷启动和最长 1800 秒的推理留出余量 |

**重启 CPU 服务前先查看待处理队列。** 启动后它会自动提交未完成的歌曲，音频将传到 Modal 并消耗额度。更新到本仓库代码后，Docker 可执行 `docker compose -f docker-compose.cpu.yml up -d --build api`。直接运行 Python 时用 `python -m uvicorn backend.app:app --env-file .env --host 127.0.0.1 --port 8780`。仅部署 GPU 后端无需启动本机曲库。

## 首次部署和更新

在 Windows PowerShell 中进入仓库根目录。已有 Python 3.11 虚拟环境时可跳过第一行。

```powershell
uv venv --python 3.11 .venv
uv pip install -r deploy/requirements-modal.txt
.\.venv\Scripts\python.exe -m deploy.setup_modal --check
.\.venv\Scripts\python.exe -m deploy.setup_modal --smoke
```

- `--check` 仅检查本地源码，若缺少共享密钥会在 `.env` 中生成一个。首次部署缺少 CLI 凭据时，脚本会发起浏览器授权。部署使用当前 Modal 工作区和环境，执行前可用 `python -m modal profile list` 核对。
- 默认读取 WSL 的 `Ubuntu-Imported` 发行版或 Linux 主目录下的 `~/code/piano-cover`。用 `--source <目录>` 或 `PIANO_COVER_ROOT` 指定其他位置。需要 `vendor/SheetSage2-Refined`、`vendor/tsumugi`、`.runtime/tsumugi-chords-reference` 三个源码目录。仅打包推理包中的 Python 文件、乐器分类表和许可证。
- CPU 函数从 Hugging Face 下载 [固定版本的模型文件](modal_models.py)。推理时以只读方式挂载 `legato-models-v1`，并离线加载。模型及代码沿用各自的许可证。仅更新服务代码时可加 `--skip-models`，复用原有模型和上游源码。
- 脚本创建 `legato-gpu-api` Secret，保留同名 Secret 的已有值。若出现 401，核对部署环境和本机密钥。项目密钥与 Modal CLI 令牌分开管理。
- 默认部署后只验证鉴权和 CPU 网关。`--smoke` 额外提交一次会计费的真实 GPU 转谱，校验 ZIP 和关键文件后删除测试任务。HTTP 网关的 `/v1/health` 返回网关状态，不能单独证明 GPU 推理成功。

## 任务和停用

采用 [Modal 异步调用](https://modal.com/docs/guide/job-queue) 保存任务调用 ID，网关缩容后可以重新接管轮询。保持网关单容器和默认单请求并发，避免多个写入者同时修改同一任务。中间 WAV 只在 GPU 临时目录内处理。`legato-jobs-v1` 保存输入、任务信息和结果，`legato-progress-v1` 保存进度。常规 CPU 客户端下载成功后会删除远端任务。网关启动或处理后续请求时会回收过期文件，输入默认缓存 24 小时，未领取结果默认 6 小时。长时间没有请求时，清理会推迟到下次使用。

暂停自动转谱可把 CPU 主机的 `SCORE_LIB_GPU_MODE` 设为 `disabled` 并重启 CPU 服务。停止云端服务可在任务结束后执行 `python -m modal app stop legato-gpu`。停止服务会保留 Volume 和 Secret。
