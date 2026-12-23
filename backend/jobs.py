"""SQLite-backed job queue, decoupled Remote GPU scheduler, and WebSocket progress broadcaster."""
from __future__ import annotations

import asyncio
import json
import logging
import threading
import time
from pathlib import Path
from typing import Any

from fastapi import WebSocket

from backend import config, db
from backend.analysis.mix import ensure_local_original_mp3
from backend.analysis.pipeline import process_full_stage, process_score_stage
from backend.gpu_client import (
    GpuAuthError,
    GpuBundleVerificationError,
    GpuClientError,
    GpuJobNotFoundError,
    GpuRateLimitError,
    GpuUnavailableError,
    RemoteGpuClient,
    compute_file_sha256,
)
from backend.library import (
    COMPLETE_SONG_SQL,
    enqueue_job_if_needed,
    is_song_complete,
    normalize_and_enqueue_incomplete_songs,
)

logger = logging.getLogger(__name__)


class JobBroadcaster:
    """Thread-safe WebSocket broadcaster for live transcription job updates."""

    def __init__(self) -> None:
        self._clients: set[WebSocket] = set()
        self._loop: asyncio.AbstractEventLoop | None = None

    def set_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    async def connect(self, ws: WebSocket) -> None:
        await ws.accept()
        self._clients.add(ws)

    def disconnect(self, ws: WebSocket) -> None:
        self._clients.discard(ws)

    async def broadcast_async(self, message: dict[str, Any]) -> None:
        if not self._clients:
            return
        payload = json.dumps(message, ensure_ascii=False)
        dead: list[WebSocket] = []
        for ws in list(self._clients):
            try:
                await ws.send_text(payload)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self._clients.discard(ws)

    def broadcast(self, message: dict[str, Any]) -> None:
        if self._loop and self._loop.is_running():
            asyncio.run_coroutine_threadsafe(self.broadcast_async(message), self._loop)


class JobScheduler:
    """Manages SQLite job queue and dispatches transcription jobs to a Remote GPU /v1 service.

    Supports graceful CPU-only (`disabled`) and offline-GPU operation:
    - When `disabled` or remote GPU is unreachable, the CPU server boots cleanly with 0 errors.
    - Pending jobs remain `status='queued'` (never marked `failed` because GPU VM is powered off).
    - Probes `/v1/health` with exponential backoff (15s -> 30s -> 60s) and resumes automatically when online.
    - Persists `remote_job_id` in SQLite so CPU server restarts reattach to in-flight remote GPU jobs.
    """

    def __init__(
        self,
        broadcaster: JobBroadcaster,
        data_dir: Path | None = None,
        *,
        gpu_client: RemoteGpuClient | None = None,
        gpu_mode: str | None = None,
        health_backoff: tuple[float, ...] = (15.0, 30.0, 60.0),
        poll_interval_sec: float | None = None,
        job_timeout_sec: float | None = None,
        max_poll_errors: int = 5,
    ) -> None:
        self.broadcaster = broadcaster
        self.data_dir = data_dir or config.DATA_DIR
        self._explicit_mode = gpu_mode
        self._gpu_client = gpu_client
        self._owns_client = gpu_client is None
        self._health_backoff = health_backoff or (15.0, 30.0, 60.0)
        self._poll_interval_override = poll_interval_sec
        self._job_timeout_override = job_timeout_sec
        self._max_poll_errors = max(1, int(max_poll_errors))

        self._stop = threading.Event()
        self._wake = threading.Event()
        self._webhook_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._active_job_id: int | None = None
        self._lock = threading.Lock()

        self._gpu_online = False
        self._gpu_detail: str | None = None
        self._gpu_health: dict[str, Any] | None = None
        self._backoff_idx = 0
        self._last_health_probe = 0.0

    @property
    def gpu_mode(self) -> str:
        if self._explicit_mode is not None:
            url_hint = config.GPU_API_URL or ("http://injected" if self._gpu_client is not None else "")
            return config.resolve_gpu_mode(mode=self._explicit_mode, api_url=url_hint, disable_worker=False)
        if self._gpu_client is not None:
            return "remote"
        return config.resolve_gpu_mode()

    @property
    def gpu_online(self) -> bool:
        if self.gpu_mode != "remote":
            return False
        with self._lock:
            return self._gpu_online

    @property
    def gpu_detail(self) -> str | None:
        if self.gpu_mode != "remote":
            return "CPU-only mode (GPU worker disabled)"
        with self._lock:
            if self._gpu_detail is not None:
                return self._gpu_detail
        if not config.GPU_API_URL and self._gpu_client is None:
            return "GPU_API_URL not configured"
        if config.GPU_ON_DEMAND:
            return "On demand (idle)"
        return "Waiting for remote GPU health check"

    @property
    def worker_alive(self) -> bool:
        """Backward-compatible alias reflecting whether the remote GPU worker is currently online."""
        return self.gpu_online

    def gpu_status(self) -> dict[str, Any]:
        return {
            "gpuMode": self.gpu_mode,
            "gpuOnline": self.gpu_online,
            "gpuDetail": self.gpu_detail,
            "workerAlive": self.worker_alive,
        }

    def start(self) -> None:
        mode = self.gpu_mode
        if mode == "disabled":
            with self._lock:
                self._gpu_online = False
                self._gpu_detail = "CPU-only mode (GPU worker disabled)"
            logger.info("JobScheduler running in disabled (CPU-only) mode; queued jobs remain queued")
            return

        if self._thread and self._thread.is_alive():
            return

        self._stop.clear()
        self._wake.clear()
        self._webhook_event.clear()
        self._reconcile_running_jobs_on_startup()
        queued, _ = normalize_and_enqueue_incomplete_songs(
            db_path=config.db_path(self.data_dir),
            requeue_failed=False,
        )
        if queued:
            logger.info("Normalized & queued %d incomplete songs for unified full_pipeline processing", queued)

        self._thread = threading.Thread(target=self._run_loop, name="job-scheduler", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        self._webhook_event.set()
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=5.0)
        if self._owns_client and self._gpu_client is not None:
            try:
                self._gpu_client.close()
            except Exception:
                pass
            self._gpu_client = None

    def notify(self) -> None:
        self._wake.set()

    def notify_remote_job(self, remote_job_id: str | None = None) -> None:
        """Wake scheduler immediately when a GPU webhook reports completion/progress."""
        logger.info("Received remote GPU webhook notification for job %s", remote_job_id or "<unknown>")
        self._webhook_event.set()
        self._wake.set()

    def _get_client(self) -> RemoteGpuClient | None:
        if self._gpu_client is not None:
            return self._gpu_client
        url = config.GPU_API_URL.strip()
        if not url:
            return None
        self._gpu_client = RemoteGpuClient(url, config.GPU_API_KEY)
        self._owns_client = True
        return self._gpu_client

    def _set_gpu_online(self, detail: str, health_data: dict[str, Any] | None = None) -> None:
        with self._lock:
            changed = (not self._gpu_online) or (self._gpu_detail != detail)
            self._gpu_online = True
            self._gpu_detail = detail
            if health_data is not None:
                self._gpu_health = health_data
            self._backoff_idx = 0
            self._last_health_probe = time.monotonic()
        if changed:
            logger.info("Remote GPU online: %s", detail)
            self.broadcaster.broadcast({"type": "gpu_status", **self.gpu_status()})

    def _set_gpu_offline(self, detail: str) -> None:
        with self._lock:
            changed = self._gpu_online or (self._gpu_detail != detail)
            self._gpu_online = False
            self._gpu_detail = detail
            self._last_health_probe = time.monotonic()
        if changed:
            logger.warning("Remote GPU offline: %s", detail)
            self.broadcaster.broadcast({"type": "gpu_status", **self.gpu_status()})

    def _probe_remote_health(self, client: RemoteGpuClient) -> bool:
        try:
            data = client.check_health()
        except (GpuUnavailableError, GpuAuthError, GpuClientError) as exc:
            self._set_gpu_offline(str(exc))
            return False

        if not data.get("ok"):
            self._set_gpu_offline(f"Remote GPU reported unhealthy: {data.get('error') or 'ok=false'}")
            return False

        gpu_info = data.get("gpu") if isinstance(data.get("gpu"), dict) else {}
        gpu_name = str(gpu_info.get("name") or "").strip()
        vram = gpu_info.get("vramTotalMB")
        if gpu_name and vram:
            detail = f"{gpu_name} ({vram} MB VRAM)"
        elif gpu_name:
            detail = gpu_name
        else:
            detail = "Remote GPU online"
        self._set_gpu_online(detail, health_data=data)
        return True

    def _wait_backoff(self) -> None:
        idx = min(self._backoff_idx, len(self._health_backoff) - 1)
        delay = self._health_backoff[idx]
        self._backoff_idx = min(self._backoff_idx + 1, len(self._health_backoff) - 1)
        if self._wake.wait(timeout=delay):
            self._wake.clear()

    def _sleep_poll(self, interval: float) -> None:
        if self._webhook_event.wait(timeout=interval):
            self._webhook_event.clear()

    def _reconcile_running_jobs_on_startup(self) -> None:
        """Preserve in-flight running jobs that have a remote_job_id (for restart reattachment); reset orphans."""
        with db.connect(config.db_path(self.data_dir)) as conn:
            # Jobs without a remote_job_id crashed before submission completed -> safely requeue
            conn.execute(
                """
                UPDATE job
                SET status = 'queued', stage = 'full_pipeline', progress = 0, step = '', label = ''
                WHERE status = 'running' AND COALESCE(step,'') != 'cancelling'
                  AND (remote_job_id IS NULL OR TRIM(remote_job_id) = '')
                """
            )
            # Songs stuck in 'processing' whose jobs are no longer 'running' -> revert to queued (unless complete)
            conn.execute(
                f"""
                UPDATE song
                SET status = CASE WHEN {COMPLETE_SONG_SQL} THEN 'full_ready' ELSE 'queued' END,
                    stage = NULL
                WHERE status = 'processing'
                  AND id NOT IN (SELECT song_id FROM job WHERE status = 'running')
                """
            )

    def _next_reattachable_job(self) -> dict[str, Any] | None:
        with db.connect(config.db_path(self.data_dir)) as conn:
            row = conn.execute(
                """
                SELECT j.*, s.audio_path, s.title
                FROM job j
                JOIN song s ON s.id = j.song_id
                WHERE j.status = 'running'
                  AND (j.step = 'cancelling' OR TRIM(j.remote_job_id) != '')
                ORDER BY CASE WHEN j.step = 'cancelling' THEN 0 ELSE 1 END, j.started_at ASC, j.id ASC
                LIMIT 1
                """
            ).fetchone()
            return dict(row) if row else None

    def _next_queued_job(self) -> dict[str, Any] | None:
        with db.connect(config.db_path(self.data_dir)) as conn:
            row = conn.execute(
                """
                SELECT j.*, s.audio_path, s.title
                FROM job j
                JOIN song s ON s.id = j.song_id
                WHERE j.status = 'queued'
                ORDER BY j.priority DESC, j.created_at ASC, j.id ASC
                LIMIT 1
                """
            ).fetchone()
            return dict(row) if row else None

    def _run_loop(self) -> None:
        while not self._stop.is_set():
            job = self._next_reattachable_job() or self._next_queued_job()
            if not job and config.GPU_ON_DEMAND:
                if self._wake.wait(timeout=2.0):
                    self._wake.clear()
                continue

            client = self._get_client()
            if client is None:
                self._set_gpu_offline("GPU_API_URL not configured")
                self._wait_backoff()
                continue

            # A persisted cancellation must be resolved before any retry or reattachment.
            if job and job["step"] == "cancelling":
                try:
                    if job["remote_job_id"]:
                        client.delete_job(job["remote_job_id"])
                    self.cancel_job(job["id"], confirmed=True)
                except GpuClientError as exc:
                    logger.warning("Pending GPU cancellation for job %d: %s", job["id"], exc)
                    self._wait_backoff()
                continue

            if not self._gpu_online or (
                config.GPU_ON_DEMAND and time.monotonic() - self._last_health_probe >= 30.0
            ):
                if not self._probe_remote_health(client):
                    self._wait_backoff()
                    continue

            if not job:
                if time.monotonic() - self._last_health_probe >= 30.0:
                    self._probe_remote_health(client)
                if self._wake.wait(timeout=2.0):
                    self._wake.clear()
                continue

            self._execute_remote_job(client, job)

    def _resolve_upload_audio(self, song_id: str, audio_path: str) -> Path | None:
        sdir = config.song_dir(song_id, self.data_dir)
        cached_mp3 = sdir / "audio" / "original.mp3"
        if cached_mp3.is_file() and cached_mp3.stat().st_size > 0:
            return cached_mp3
        if audio_path:
            ensured = ensure_local_original_mp3(song_id, audio_path, data_dir=self.data_dir)
            if ensured is not None and ensured.is_file() and ensured.stat().st_size > 0:
                return ensured
            orig = Path(audio_path)
            if orig.is_file() and orig.stat().st_size > 0:
                return orig
        return None

    def _requeue_job_without_failure(
        self,
        job_id: int,
        song_id: str,
        *,
        label: str = "等待远端 GPU 就绪",
        clear_remote_id: bool = False,
    ) -> None:
        now = int(time.time())
        with db.connect(config.db_path(self.data_dir)) as conn:
            changed = conn.execute(
                """UPDATE job SET status='queued', remote_job_id=CASE WHEN ? THEN NULL ELSE remote_job_id END,
                   progress=0, step='waiting_gpu', label=?, error=NULL
                   WHERE id=? AND status='running' AND COALESCE(step,'')!='cancelling'""",
                (clear_remote_id, label, job_id),
            )
            if not changed.rowcount:
                return
            conn.execute(
                f"""
                UPDATE song SET
                    status = CASE WHEN {COMPLETE_SONG_SQL} THEN 'full_ready' ELSE 'queued' END,
                    stage = ?,
                    progress = 0,
                    error_msg = NULL,
                    updated_at = ?
                WHERE id = ?
                """,
                (label, now, song_id),
            )
        self.broadcaster.broadcast(
            {
                "type": "job_update",
                "jobId": job_id,
                "songId": song_id,
                "stage": "full_pipeline",
                "status": "queued",
                "step": "waiting_gpu",
                "label": label,
                "progress": 0,
            }
        )

    def _update_job_progress(
        self,
        job_id: int,
        song_id: str,
        stage: str,
        progress: float,
        step: str,
        label: str,
        *,
        remote_job_id: str | None = None,
    ) -> bool:
        now = int(time.time())
        with db.connect(config.db_path(self.data_dir)) as conn:
            # A cancellation during upload still needs the ID returned by the server.
            if remote_job_id and step == "queued_remote":
                conn.execute("UPDATE job SET remote_job_id=? WHERE id=? AND status='running'", (remote_job_id, job_id))
            changed = conn.execute(
                """UPDATE job SET progress=?, step=?, label=? WHERE id=? AND status='running'
                   AND COALESCE(step,'')!='cancelling'""",
                (progress, step, label, job_id),
            )
            if not changed.rowcount:
                return False
            conn.execute(
                "UPDATE song SET stage = ?, progress = ?, updated_at = ? WHERE id = ?",
                (label, progress, now, song_id),
            )
        msg: dict[str, Any] = {
            "type": "job_update",
            "jobId": job_id,
            "songId": song_id,
            "stage": stage,
            "status": "running",
            "step": step,
            "label": label,
            "progress": progress,
        }
        if remote_job_id:
            msg["remoteJobId"] = remote_job_id
        self.broadcaster.broadcast(msg)
        return True

    def _execute_remote_job(self, client: RemoteGpuClient, job: dict[str, Any]) -> None:
        job_id = int(job["id"])
        song_id = str(job["song_id"])
        stage = "full_pipeline"
        audio_path = str(job.get("audio_path") or "")
        existing_remote_id = str(job.get("remote_job_id") or "").strip()
        sdir = config.song_dir(song_id, self.data_dir)
        sdir.mkdir(parents=True, exist_ok=True)

        self._active_job_id = job_id
        try:
            if existing_remote_id:
                remote_job_id = existing_remote_id
                logger.info("Reattaching to remote GPU job %s for song %s (local job %d)", remote_job_id, song_id, job_id)
                now = int(time.time())
                with db.connect(config.db_path(self.data_dir)) as conn:
                    if not conn.execute(
                        "UPDATE job SET status = 'running', stage = 'full_pipeline', step = 'reattaching', label = '恢复连接远端 GPU 任务' WHERE id = ? AND status IN ('queued','running') AND COALESCE(step,'')!='cancelling'",
                        (job_id,),
                    ).rowcount:
                        return
                    conn.execute(
                        f"""
                        UPDATE song SET
                            status = CASE WHEN {COMPLETE_SONG_SQL} THEN 'full_ready' ELSE 'processing' END,
                            stage = '恢复连接远端 GPU 任务',
                            error_msg = NULL,
                            updated_at = ?
                        WHERE id = ?
                        """,
                        (now, song_id),
                    )
            else:
                upload_path = self._resolve_upload_audio(song_id, audio_path)
                if upload_path is None:
                    self._fail_job(job_id, song_id, stage, f"Audio file not found: {audio_path}")
                    return

                now = int(time.time())
                with db.connect(config.db_path(self.data_dir)) as conn:
                    if not conn.execute(
                        "UPDATE job SET status = 'running', stage = 'full_pipeline', started_at = ?, progress = 2, step = 'hashing', label = '准备音频并检查远端缓存' WHERE id = ? AND status='queued'",
                        (now, job_id),
                    ).rowcount:
                        return
                    conn.execute(
                        f"""
                        UPDATE song SET
                            status = CASE WHEN {COMPLETE_SONG_SQL} THEN 'full_ready' ELSE 'processing' END,
                            stage = '准备音频并检查远端缓存',
                            progress = 2,
                            error_msg = NULL,
                            updated_at = ?
                        WHERE id = ?
                        """,
                        (now, song_id),
                    )
                self.broadcaster.broadcast(
                    {
                        "type": "job_update",
                        "jobId": job_id,
                        "songId": song_id,
                        "stage": stage,
                        "status": "running",
                        "step": "hashing",
                        "label": "准备音频并检查远端缓存",
                        "progress": 2,
                    }
                )

                try:
                    audio_sha256 = compute_file_sha256(upload_path)
                    blob_cached = client.blob_exists(audio_sha256)
                    submit_label = "命中远端音频缓存，提交任务" if blob_cached else "上传音频至远端 GPU"
                    if not self._update_job_progress(job_id, song_id, stage, 5, "uploading", submit_label):
                        return
                    submit_resp = client.submit_job(
                        song_id=song_id,
                        audio_path=upload_path,
                        audio_sha256=audio_sha256,
                        stage=stage,
                        options={
                            "mp3Bitrate": config.GPU_MP3_BITRATE,
                            "peakBins": 60,
                            "includeStems": False,
                            "skipScore": False,
                        },
                        callback_url=config.GPU_WEBHOOK_URL or None,
                        blob_cached=blob_cached,
                    )
                except GpuRateLimitError as exc:
                    self._requeue_job_without_failure(job_id, song_id, label="远端 GPU 队列已满，排队等待重试")
                    wait_sec = min(exc.retry_after if exc.retry_after is not None else 5.0, 30.0)
                    if wait_sec > 0:
                        self._wake.wait(timeout=wait_sec)
                        self._wake.clear()
                    return
                except GpuAuthError as exc:
                    self._requeue_job_without_failure(job_id, song_id, label="远端 GPU 认证失败，任务已保留")
                    self._set_gpu_offline(str(exc))
                    return
                except GpuUnavailableError as exc:
                    self._requeue_job_without_failure(job_id, song_id, label="远端 GPU 离线，任务已排队")
                    self._set_gpu_offline(str(exc))
                    return
                except (GpuClientError, OSError) as exc:
                    self._fail_job(job_id, song_id, stage, f"Remote GPU submit error: {exc}")
                    return

                remote_job_id = str(submit_resp["jobId"])
                self._update_job_progress(
                    job_id,
                    song_id,
                    stage,
                    8,
                    "queued_remote",
                    "已提交至远端 GPU 队列",
                    remote_job_id=remote_job_id,
                )

            # Poll remote job until done/failed/cancelled (tolerating transient WAN blips)
            self._poll_and_finalize(client, job_id, song_id, stage, remote_job_id, sdir)
        finally:
            self._active_job_id = None

    def _poll_and_finalize(
        self,
        client: RemoteGpuClient,
        job_id: int,
        song_id: str,
        stage: str,
        remote_job_id: str,
        sdir: Path,
    ) -> None:
        started_mono = time.monotonic()
        poll_interval = (
            self._poll_interval_override
            if self._poll_interval_override is not None
            else max(0.05, float(config.GPU_POLL_INTERVAL_SEC))
        )
        job_timeout = (
            self._job_timeout_override
            if self._job_timeout_override is not None
            else max(10.0, float(config.GPU_JOB_TIMEOUT_SEC))
        )
        consecutive_errors = 0
        last_sig: tuple[float, str, str] | None = None

        while not self._stop.is_set():
            with db.connect(config.db_path(self.data_dir)) as conn:
                if not conn.execute(
                    "SELECT 1 FROM job WHERE id=? AND status='running' AND COALESCE(step,'')!='cancelling'",
                    (job_id,),
                ).fetchone():
                    return
            elapsed_local = time.monotonic() - started_mono
            if elapsed_local > job_timeout:
                logger.warning("Remote GPU job %s timed out after %.1fs", remote_job_id, elapsed_local)
                try:
                    client.delete_job(remote_job_id)
                except Exception:
                    pass
                self._fail_job(job_id, song_id, stage, f"Remote GPU job timed out after {int(elapsed_local)}s")
                return

            try:
                status_data = client.get_job(remote_job_id)
                consecutive_errors = 0
            except GpuJobNotFoundError:
                logger.warning(
                    "Remote GPU job %s no longer exists on server; clearing remote_job_id and requeuing local job %d",
                    remote_job_id,
                    job_id,
                )
                self._requeue_job_without_failure(
                    job_id,
                    song_id,
                    label="远端任务已过期，等待重新提交",
                    clear_remote_id=True,
                )
                return
            except GpuAuthError as exc:
                self._set_gpu_offline(str(exc))
                return
            except GpuUnavailableError as exc:
                consecutive_errors += 1
                logger.warning(
                    "Transient WAN poll error (%d/%d) for remote job %s: %s",
                    consecutive_errors,
                    self._max_poll_errors,
                    remote_job_id,
                    exc,
                )
                if consecutive_errors > self._max_poll_errors:
                    # Keep remote_job_id & running state so scheduler reattaches once remote GPU returns
                    self._set_gpu_offline(f"Lost connection while polling {remote_job_id}: {exc}")
                    return
                self._sleep_poll(poll_interval)
                continue
            except GpuClientError as exc:
                self._fail_job(job_id, song_id, stage, f"Remote GPU poll error: {exc}")
                return

            r_status = str(status_data.get("status") or "").lower()
            if r_status in ("queued", "running"):
                raw_prog = float(status_data.get("progress") or 0.0)
                prog = min(94.0, max(8.0, raw_prog))
                step = str(status_data.get("step") or r_status)
                label = str(status_data.get("label") or ("远端 GPU 排队中" if r_status == "queued" else "远端 GPU 处理中"))
                sig = (round(prog, 1), step, label)
                if sig != last_sig:
                    last_sig = sig
                    self._update_job_progress(
                        job_id,
                        song_id,
                        stage,
                        prog,
                        step,
                        label,
                        remote_job_id=remote_job_id,
                    )
                self._sleep_poll(poll_interval)
                continue

            if r_status == "done":
                self._finalize_remote_job(client, job_id, song_id, stage, remote_job_id, status_data, sdir)
                return

            if r_status == "cancelled":
                self.cancel_job(job_id, confirmed=True)
                return
            if r_status == "failed":
                err = str(status_data.get("error") or f"Remote GPU job {r_status}")
                try:
                    client.delete_job(remote_job_id)
                except Exception:
                    pass
                self._fail_job(job_id, song_id, stage, err)
                return

            self._sleep_poll(poll_interval)

    def _finalize_remote_job(
        self,
        client: RemoteGpuClient,
        job_id: int,
        song_id: str,
        stage: str,
        remote_job_id: str,
        status_data: dict[str, Any],
        sdir: Path,
    ) -> None:
        if not self._update_job_progress(
            job_id,
            song_id,
            stage,
            95.0,
            "downloading",
            "下载远端识别结果包",
            remote_job_id=remote_job_id,
        ):
            return
        tmp_zip = sdir / f".result_{remote_job_id}.zip"
        try:
            try:
                client.download_result(
                    remote_job_id,
                    tmp_zip,
                    expected_sha256=status_data.get("bundleSha256"),
                )
            except GpuUnavailableError as exc:
                # Network dropped during download: keep remote_job_id intact and retry when GPU returns
                self._set_gpu_offline(f"Result download interrupted for {remote_job_id}: {exc}")
                return
            except GpuJobNotFoundError:
                self._requeue_job_without_failure(
                    job_id,
                    song_id,
                    label="远端结果已过期，等待重新提交",
                    clear_remote_id=True,
                )
                return
            except (GpuBundleVerificationError, GpuClientError) as exc:
                self._fail_job(job_id, song_id, stage, f"Result download/verification error: {exc}")
                return

            # Once local files are being replaced we must finish the import atomically.
            if not self._update_job_progress(job_id, song_id, stage, 97.0, "postprocess", "正在写入识别结果"):
                return
            try:
                bundle_manifest = client.extract_result_bundle(tmp_zip, sdir)
            except GpuBundleVerificationError as exc:
                self._fail_job(job_id, song_id, stage, f"Result bundle verification error: {exc}")
                return
        finally:
            if tmp_zip.exists():
                try:
                    tmp_zip.unlink()
                except OSError:
                    pass

        self._update_job_progress(
            job_id,
            song_id,
            stage,
            98.0,
            "postprocess",
            "生成乐谱与小节难度分析",
            remote_job_id=remote_job_id,
        )
        elapsed = float(status_data.get("elapsedSec") or bundle_manifest.get("elapsedSec") or 0.0)
        try:
            with db.connect(config.db_path(self.data_dir)) as conn:
                srow = conn.execute("SELECT has_score FROM song WHERE id = ?", (song_id,)).fetchone()
            need_score_post = (
                (sdir / "analysis" / "sheetsage.json").is_file()
                or not (srow and srow["has_score"])
                or not (sdir / "derived" / "score.json").is_file()
            )
            if need_score_post:
                process_score_stage(song_id, data_dir=self.data_dir, elapsed_sec=elapsed)
            summary = process_full_stage(song_id, data_dir=self.data_dir, elapsed_sec=elapsed, strict=True)

            done_ts = int(time.time())
            with db.connect(config.db_path(self.data_dir)) as conn:
                conn.execute(
                    "UPDATE job SET status = 'done', progress = 100, step = 'done', label = '完整识别完成', finished_at = ? WHERE id = ?",
                    (done_ts, job_id),
                )
                conn.execute(
                    "UPDATE job SET status = 'done', progress = 100, step = 'done', label = '完整识别完成', finished_at = ? WHERE song_id = ? AND status = 'queued'",
                    (done_ts, song_id),
                )
            self.broadcaster.broadcast(
                {
                    "type": "job_done",
                    "jobId": job_id,
                    "remoteJobId": remote_job_id,
                    "songId": song_id,
                    "stage": stage,
                    "summary": summary,
                }
            )
        except Exception as exc:
            logger.exception("Post-processing failed for %s (%s)", song_id, stage)
            self._fail_job(job_id, song_id, stage, f"Post-processing error: {exc}")
            return

        # Free remote GPU SSD immediately after successful local verification & post-processing
        try:
            client.delete_job(remote_job_id)
        except Exception as exc:
            logger.warning("Failed to delete completed remote job %s (will rely on GPU TTL GC): %s", remote_job_id, exc)

    def _fail_job(self, job_id: int, song_id: str, stage: str, error: str) -> None:
        now = int(time.time())
        with db.connect(config.db_path(self.data_dir)) as conn:
            if not conn.execute(
                "UPDATE job SET status = 'failed', error = ?, finished_at = ? WHERE id = ? AND status IN ('queued','running') AND COALESCE(step,'')!='cancelling'",
                (error, now, job_id),
            ).rowcount:
                return
            conn.execute(
                f"""
                UPDATE song SET
                    status = CASE WHEN {COMPLETE_SONG_SQL} THEN 'full_ready' ELSE 'failed' END,
                    stage = NULL,
                    error_msg = ?,
                    updated_at = ?
                WHERE id = ?
                """,
                (error, now, song_id),
            )
        self.broadcaster.broadcast(
            {
                "type": "job_error",
                "jobId": job_id,
                "songId": song_id,
                "stage": stage,
                "error": error,
            }
        )

    def cancel_job(self, job_id: int, *, confirmed: bool = False) -> dict[str, Any]:
        """Cancel local work immediately, or let the single worker cancel its remote call."""
        now = int(time.time())
        with db.connect(config.db_path(self.data_dir)) as conn:
            conn.execute("BEGIN IMMEDIATE")
            job = conn.execute("SELECT * FROM job WHERE id=?", (job_id,)).fetchone()
            if not job:
                raise KeyError(job_id)
            sid = job["song_id"]
            if job["status"] == "cancelled":
                return {"jobId": job_id, "songId": sid, "status": "cancelled"}
            if job["status"] not in ("queued", "running") or job["step"] == "postprocess":
                raise ValueError("任务已结束或正在写入乐谱，无法取消")
            pending = not confirmed and (job["remote_job_id"] or job["step"] in ("uploading", "cancelling"))
            if pending:
                label = "等待远端确认取消"
                conn.execute("UPDATE job SET status='running', step='cancelling', label=? WHERE id=?", (label, job_id))
                conn.execute("UPDATE song SET stage=? WHERE id=?", (label, sid))
            else:
                label = "已取消"
                conn.execute(
                    """UPDATE job SET status='cancelled', step='cancelled', label=?, error=NULL,
                       finished_at=? WHERE id=?""", (label, now, job_id),
                )
                conn.execute(
                    f"""UPDATE song SET status=CASE WHEN {COMPLETE_SONG_SQL} THEN 'full_ready' ELSE 'cancelled' END,
                        stage=NULL, progress=CASE WHEN {COMPLETE_SONG_SQL} THEN 100 ELSE 0 END,
                        error_msg=NULL, updated_at=? WHERE id=?""", (now, sid),
                )
        result = {"jobId": job_id, "songId": sid, "status": "cancelling" if pending else "cancelled"}
        self.broadcaster.broadcast({"type": "job_update" if pending else "job_cancelled", **result,
                                    "step": result["status"], "label": label, "progress": job["progress"]})
        self._webhook_event.set()
        self.notify()
        return result

    def manage_job(self, job_id: int, action: str) -> dict[str, Any]:
        if action == "cancel":
            return self.cancel_job(job_id)
        with db.connect(config.db_path(self.data_dir)) as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT song_id, status FROM job WHERE id=?", (job_id,)).fetchone()
            if not row:
                raise KeyError(job_id)
            sid = row["song_id"]
            if action == "prioritize" and row["status"] == "queued":
                conn.execute(
                    "UPDATE job SET priority=(SELECT MAX(priority)+1 FROM job WHERE status='queued') WHERE id=?",
                    (job_id,),
                )
            elif action == "retry" and row["status"] in ("failed", "cancelled"):
                if conn.execute("SELECT 1 FROM job WHERE song_id=? AND id>?", (sid, job_id)).fetchone():
                    raise ValueError("这首曲子已有更新的任务，请刷新列表")
                job_id = enqueue_job_if_needed(conn, sid)
                conn.execute(
                    f"""UPDATE song SET status='queued', progress=0, error_msg=NULL, stage=NULL
                        WHERE id=? AND NOT {COMPLETE_SONG_SQL}""", (sid,),
                )
            else:
                raise ValueError("任务状态已变更，请刷新列表")
        result = {"jobId": job_id, "songId": sid, "status": "queued"}
        self.broadcaster.broadcast({"type": "job_update", **result})
        self.notify()
        return result

    def prioritize_song(self, song_id: str, stage: str | None = None) -> dict[str, Any]:
        """Bump a song's unified full_pipeline job to top priority (creating a job if needed)."""
        with db.connect(config.db_path(self.data_dir)) as conn:
            row = conn.execute(
                "SELECT id, status, has_score, has_stems, has_mix, has_midi FROM song WHERE id = ?",
                (song_id,),
            ).fetchone()
            if not row:
                raise KeyError(f"Song not found: {song_id}")
            target_stage = "full_pipeline"
            max_prio_row = conn.execute("SELECT COALESCE(MAX(priority), 0) AS m FROM job WHERE status = 'queued'").fetchone()
            new_prio = int(max_prio_row["m"]) + 10
            job_id = enqueue_job_if_needed(conn, song_id, target_stage, priority=new_prio)
            if not is_song_complete(row) and row["status"] != "processing":
                conn.execute("UPDATE song SET status = 'queued', error_msg = NULL WHERE id = ?", (song_id,))
        self.notify()
        self.broadcaster.broadcast(
            {"type": "job_update", "jobId": job_id, "songId": song_id, "stage": target_stage, "status": "queued", "priority": new_prio}
        )
        return {"jobId": job_id, "songId": song_id, "stage": target_stage, "priority": new_prio}

    def list_jobs(self, limit: int = 80, offset: int = 0, status: str = "all") -> dict[str, Any]:
        conditions = {
            "all": "1", "active": "j.status IN ('queued','running')", "failed": "j.status='failed'",
            "done": "j.status='done'", "cancelled": "j.status='cancelled'",
        }
        with db.connect(config.db_path(self.data_dir)) as conn:
            counts = {r["status"]: r["n"] for r in conn.execute("SELECT status, COUNT(*) n FROM job GROUP BY status")}
            counts["all"] = sum(counts.values())
            counts["active"] = counts.get("running", 0) + counts.get("queued", 0)
            rows = conn.execute(
                f"""
                SELECT j.*, s.title, s.artist, s.file_name, s.hue, s.duration, s.has_cover,
                       (s.status='full_ready' AND s.has_score AND s.has_mix AND s.has_midi) AS playable,
                       NOT EXISTS (SELECT 1 FROM job n WHERE n.song_id=j.song_id AND n.id>j.id) AS latest
                FROM job j
                JOIN song s ON s.id = j.song_id
                WHERE {conditions[status]}
                ORDER BY CASE j.status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END,
                         CASE WHEN j.status='queued' THEN j.priority END DESC,
                         CASE WHEN j.status='queued' THEN j.created_at END,
                         CASE WHEN j.status='queued' THEN j.id END,
                         COALESCE(j.finished_at, j.created_at) DESC, j.id DESC
                LIMIT ? OFFSET ?
                """,
                (limit, offset),
            ).fetchall()
        jobs = [
            {
                "id": r["id"],
                "songId": r["song_id"],
                "title": r["title"],
                "songTitle": r["title"],
                "duration": r["duration"],
                "hasCover": bool(r["has_cover"]),
                "playable": bool(r["playable"]),
                "latest": bool(r["latest"]),
                "artist": r["artist"],
                "file": Path(r["file_name"]).stem,
                "hue": r["hue"],
                "stage": r["stage"],
                "status": r["status"],
                "priority": r["priority"],
                "progress": round(float(r["progress"] or 0), 1),
                "step": r["step"] or "",
                "label": r["label"] or "",
                "error": r["error"],
                "remoteJobId": r["remote_job_id"],
                "createdAt": r["created_at"],
                "startedAt": r["started_at"],
                "finishedAt": r["finished_at"],
            }
            for r in rows
        ]
        return {
            "jobs": jobs,
            "running": [j for j in jobs if j["status"] == "running"],
            "counts": counts,
            "total": counts.get(status, 0),
            "runningCount": counts.get("running", 0),
            "queuedCount": counts.get("queued", 0),
            "workerAlive": self.worker_alive,
            "gpuMode": self.gpu_mode,
            "gpuOnline": self.gpu_online,
            "gpuDetail": self.gpu_detail,
        }
