"""Serialized GPU worker queue, job lifecycle manager, webhooks, and pure-CPU mock pipeline."""

from __future__ import annotations

import collections
import json
import logging
import os
import secrets
import shutil
import struct
import threading
import time
import traceback
import urllib.request
from pathlib import Path
from typing import Any

from .audio_io import write_json_atomic
from .auth import sign_webhook_payload
from .config import GpuServiceConfig, configure_runtime_env
from .full_stems import EXPECTED_STEMS, FullStemsPipeline
from .premix import DEFAULT_MP3_BITRATE, detect_melody_source, select_lead_and_backing_stems
from .score_fast import JobCancelledError, ScoreFastPipeline
from .storage import StorageManager

logger = logging.getLogger(__name__)


class QueueFullError(RuntimeError):
    """Raised when the GPU job queue is at max capacity (maps to HTTP 429)."""


class IdempotencyConflictError(RuntimeError):
    """Raised when an Idempotency-Key is reused with a different request payload (maps to HTTP 409)."""


def _encode_vlq(value: int) -> bytes:
    """Encode a non-negative integer as a MIDI variable-length quantity."""
    v = max(0, int(value))
    out = [v & 0x7F]
    v >>= 7
    while v:
        out.append((v & 0x7F) | 0x80)
        v >>= 7
    return bytes(reversed(out))


def _build_minimal_midi_bytes(melody_notes: list[dict[str, Any]], bpm: float = 120.0) -> bytes:
    """Build a standard Format-1 MIDI binary file in pure Python (parseable by mido & pretty_midi)."""
    tpq = 480
    us_per_quarter = max(100_000, int(round(60_000_000.0 / max(30.0, bpm))))

    # Track 0: tempo + 4/4 time signature + EOT
    t0 = bytearray()
    t0 += b"\x00\xFF\x51\x03" + us_per_quarter.to_bytes(3, "big")
    t0 += b"\x00\xFF\x58\x04\x04\x02\x18\x08"
    t0 += b"\x00\xFF\x2F\x00"

    # Track 1: Lead melody (GM 65 Alto Sax)
    t1 = bytearray()
    name1 = b"Lead Sax"
    t1 += b"\x00\xFF\x03" + _encode_vlq(len(name1)) + name1
    t1 += b"\x00\xC0\x41"  # Program 65 (maps to 'other' stem)

    events: list[tuple[int, int, int, int]] = []
    sec_per_tick = 60.0 / max(30.0, bpm) / tpq
    for n in melody_notes:
        s_tick = max(0, int(round(float(n["start"]) / sec_per_tick)))
        e_tick = max(s_tick + 60, int(round(float(n["end"]) / sec_per_tick)))
        pitch = max(21, min(108, int(n["pitch"])))
        events.append((s_tick, 1, 0x90, pitch))
        events.append((e_tick, 0, 0x80, pitch))
    events.sort(key=lambda x: (x[0], x[1]))

    last_tick = 0
    for tick, is_on, status, pitch in events:
        delta = max(0, tick - last_tick)
        last_tick = tick
        vel = 92 if is_on else 0
        t1 += _encode_vlq(delta) + bytes([status, pitch, vel])
    t1 += b"\x00\xFF\x2F\x00"

    # Track 2: Piano chord pad (GM 0 Acoustic Grand Piano)
    t2 = bytearray()
    name2 = b"Piano"
    t2 += b"\x00\xFF\x03" + _encode_vlq(len(name2)) + name2
    t2 += b"\x00\xC1\x00"
    for bar in range(4):
        s_tick = bar * tpq * 4
        e_tick = s_tick + tpq * 3
        if bar == 0:
            t2 += _encode_vlq(s_tick) + bytes([0x91, 48, 72])
            t2 += b"\x00" + bytes([0x91, 52, 72])
            t2 += b"\x00" + bytes([0x91, 55, 72])
        else:
            t2 += _encode_vlq(tpq) + bytes([0x91, 48, 72])
            t2 += b"\x00" + bytes([0x91, 52, 72])
            t2 += b"\x00" + bytes([0x91, 55, 72])
        t2 += _encode_vlq(e_tick - s_tick) + bytes([0x81, 48, 0])
        t2 += b"\x00" + bytes([0x81, 52, 0])
        t2 += b"\x00" + bytes([0x81, 55, 0])
    t2 += b"\x00\xFF\x2F\x00"

    def _chunk(tag: bytes, payload: bytes) -> bytes:
        return tag + struct.pack(">I", len(payload)) + payload

    header = b"MThd" + struct.pack(">IHHH", 6, 1, 3, tpq)
    return header + _chunk(b"MTrk", bytes(t0)) + _chunk(b"MTrk", bytes(t1)) + _chunk(b"MTrk", bytes(t2))


def _build_silent_mp3_bytes(frame_count: int = 8) -> bytes:
    """Build valid MPEG-1 Layer III 160kbps 44.1kHz stereo silent frames (>4KB)."""
    # 0xFF 0xFB = sync + MPEG1 + Layer III + no CRC
    # 0xA0 = 160 kbps (index 10) + 44100 Hz (index 0) + no padding + private=0
    # 0x00 = stereo + mode_ext=0 + no copyright + original=0 + no emphasis
    # Frame size = floor(144 * 160000 / 44100) = 522 bytes
    frame = b"\xFF\xFB\xA0\x00" + (b"\x00" * (522 - 4))
    return frame * max(4, frame_count)


def _probe_gpu_info() -> dict[str, Any]:
    """Return GPU hardware metadata without crashing if torch/CUDA is unavailable."""
    try:
        import torch  # type: ignore[import-not-found]

        if not torch.cuda.is_available():
            return {"available": False, "name": None, "vramTotalMB": 0, "vramUsedMB": 0}
        idx = torch.cuda.current_device()
        props = torch.cuda.get_device_properties(idx)
        total_mb = int(props.total_memory // (1024 * 1024))
        used_mb = int(torch.cuda.memory_allocated(idx) // (1024 * 1024))
        try:
            free_b, total_b = torch.cuda.mem_get_info(idx)
            total_mb = int(total_b // (1024 * 1024))
            used_mb = int((total_b - free_b) // (1024 * 1024))
        except Exception:
            pass
        return {
            "available": True,
            "name": str(props.name),
            "vramTotalMB": total_mb,
            "vramUsedMB": used_mb,
        }
    except Exception:
        return {"available": False, "name": None, "vramTotalMB": 0, "vramUsedMB": 0}


class JobManager:
    """Serialized single-GPU job scheduler with persistence, cancellation, TTL GC, and mock mode."""

    def __init__(self, cfg: GpuServiceConfig, storage: StorageManager) -> None:
        self.cfg = configure_runtime_env(cfg)
        self.storage = storage

        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._stop_event = threading.Event()
        self._queue: collections.deque[str] = collections.deque()
        self._jobs: dict[str, dict[str, Any]] = {}
        self._cancel_flags: dict[str, threading.Event] = {}
        self._running_job_id: str | None = None

        self._score_pipeline: ScoreFastPipeline | None = None
        self._stems_pipeline: FullStemsPipeline | None = None

        self._worker_thread: threading.Thread | None = None
        self._gc_thread: threading.Thread | None = None
        self._started = False

    def start(self) -> None:
        with self._lock:
            if self._started:
                return
            self._stop_event.clear()
            self._load_persisted_jobs()

            if not self.cfg.mock_mode:
                self._score_pipeline = ScoreFastPipeline(self.cfg)
                self._stems_pipeline = FullStemsPipeline(self.cfg)
                if self.cfg.preload_models:
                    try:
                        self._score_pipeline.load()
                    except Exception as exc:
                        logger.warning("Preloading score_fast pipeline failed: %s", exc)

            self._worker_thread = threading.Thread(
                target=self._worker_loop,
                name="gpu-service-worker",
                daemon=True,
            )
            self._gc_thread = threading.Thread(
                target=self._gc_loop,
                name="gpu-service-gc",
                daemon=True,
            )
            self._worker_thread.start()
            self._gc_thread.start()
            self._started = True

    def stop(self) -> None:
        with self._lock:
            if not self._started:
                return
            self._stop_event.set()
            for flag in self._cancel_flags.values():
                flag.set()
            self._cond.notify_all()
            worker = self._worker_thread
            gc = self._gc_thread
            self._started = False

        if worker is not None:
            worker.join(timeout=5.0)
        if gc is not None:
            gc.join(timeout=2.0)

    def _load_persisted_jobs(self) -> None:
        """Reload job metadata from disk; mark stale in-flight jobs as failed."""
        now = int(time.time())
        for meta in self.storage.list_job_metas():
            jid = str(meta["jobId"])
            if meta.get("status") in ("queued", "running"):
                meta["status"] = "failed"
                meta["error"] = "Interrupted by service restart"
                meta["finishedAt"] = now
                meta["resultReady"] = False
                self.storage.save_job_meta(meta)
            elif meta.get("status") == "done":
                bpath = self.storage.job_bundle_path(jid)
                if not bpath.is_file():
                    meta["resultReady"] = False
            self._jobs[jid] = meta

    # ------------------------------------------------------------------
    # Public API operations
    # ------------------------------------------------------------------

    def _public_view(self, rec: dict[str, Any]) -> dict[str, Any]:
        started = rec.get("startedAt")
        finished = rec.get("finishedAt")
        elapsed = rec.get("elapsedSec")
        if rec.get("status") == "running" and started is not None:
            elapsed = round(max(0.0, time.time() - float(started)), 2)
        elif elapsed is None and started is not None and finished is not None:
            elapsed = round(max(0.0, float(finished) - float(started)), 2)

        return {
            "jobId": rec["jobId"],
            "songId": rec["songId"],
            "status": rec["status"],
            "progress": round(float(rec.get("progress", 0.0)), 1),
            "step": rec.get("step"),
            "label": rec.get("label"),
            "createdAt": rec.get("createdAt"),
            "startedAt": started,
            "finishedAt": finished,
            "elapsedSec": float(elapsed or 0.0),
            "resultReady": bool(rec.get("resultReady", False)),
            "bundleBytes": rec.get("bundleBytes"),
            "bundleSha256": rec.get("bundleSha256"),
            "error": rec.get("error"),
        }

    def _queue_position(self, job_id: str) -> int:
        try:
            return list(self._queue).index(job_id)
        except ValueError:
            return 0

    def submit_job(
        self,
        song_id: str,
        audio_sha256: str,
        filename: str = "original.mp3",
        stage: str = "full_pipeline",
        options: dict[str, Any] | None = None,
        callback_url: str | None = None,
        idempotency_key: str | None = None,
    ) -> tuple[dict[str, Any], int, bool]:
        """Enqueue a new GPU job (or return existing job for a matching Idempotency-Key).

        Returns (public_job_dict, queue_position, created_new).
        """
        opts = dict(options or {})
        normalized_opts = {
            "mp3Bitrate": str(opts.get("mp3Bitrate") or DEFAULT_MP3_BITRATE),
            "peakBins": max(10, min(500, int(opts.get("peakBins") or 60))),
            "includeStems": bool(opts.get("includeStems", False)),
            "skipScore": bool(opts.get("skipScore", False)),
        }
        fingerprint = (
            f"{song_id}:{audio_sha256}:{stage}:"
            f"{json.dumps(normalized_opts, sort_keys=True, separators=(',', ':'))}"
        )

        with self._lock:
            if idempotency_key:
                existing_idx = self.storage.lookup_idempotency(idempotency_key)
                if existing_idx:
                    ex_jid = str(existing_idx.get("jobId") or "")
                    ex_fp = str(existing_idx.get("fingerprint") or "")
                    ex_rec = self._jobs.get(ex_jid)
                    if ex_rec is not None:
                        if ex_fp != fingerprint:
                            raise IdempotencyConflictError(
                                f"Idempotency-Key {idempotency_key!r} already bound to a different request"
                            )
                        if ex_rec.get("status") in ("queued", "running", "done"):
                            return (
                                self._public_view(ex_rec),
                                self._queue_position(ex_jid),
                                False,
                            )

            if len(self._queue) >= self.cfg.max_queue:
                raise QueueFullError(
                    f"GPU job queue is full ({len(self._queue)}/{self.cfg.max_queue})"
                )

            job_id = f"gj_{int(time.time() * 1000):x}_{secrets.token_hex(6)}"
            now = int(time.time())
            rec: dict[str, Any] = {
                "jobId": job_id,
                "songId": song_id,
                "audioSha256": audio_sha256,
                "filename": filename or "original.mp3",
                "stage": stage or "full_pipeline",
                "options": normalized_opts,
                "callbackUrl": callback_url,
                "status": "queued",
                "progress": 0.0,
                "step": "queued",
                "label": "排队等待 GPU",
                "createdAt": now,
                "startedAt": None,
                "finishedAt": None,
                "elapsedSec": 0.0,
                "resultReady": False,
                "bundleBytes": None,
                "bundleSha256": None,
                "error": None,
            }
            self._jobs[job_id] = rec
            self._cancel_flags[job_id] = threading.Event()
            self.storage.save_job_meta(rec)
            if idempotency_key:
                self.storage.register_idempotency(idempotency_key, job_id, fingerprint)
            self._queue.append(job_id)
            pos = len(self._queue) - 1
            self._cond.notify()
            return self._public_view(rec), pos, True

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None:
                return None
            return self._public_view(rec)

    def get_bundle_info(self, job_id: str) -> tuple[str, Path | None, str | None, int | None]:
        """Return (status, bundle_path, bundle_sha256, bundle_bytes) for a job."""
        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None:
                return "not_found", None, None, None
            status = str(rec.get("status"))
            if status != "done" or not rec.get("resultReady"):
                return status, None, None, None
            bpath = self.storage.job_bundle_path(job_id)
            if not bpath.is_file():
                return "missing_bundle", None, None, None
            return status, bpath, rec.get("bundleSha256"), rec.get("bundleBytes")

    def cancel_or_delete_job(self, job_id: str) -> tuple[str, dict[str, Any] | None]:
        """Cancel queued/running job (-> 'cancelled', view) or delete finished job (-> 'deleted', None)."""
        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None:
                return "not_found", None

            status = rec.get("status")
            if status == "queued":
                try:
                    self._queue.remove(job_id)
                except ValueError:
                    pass
                flag = self._cancel_flags.get(job_id)
                if flag is not None:
                    flag.set()
                rec["status"] = "cancelled"
                rec["step"] = "cancelled"
                rec["label"] = "任务已取消"
                rec["finishedAt"] = int(time.time())
                rec["resultReady"] = False
                self.storage.save_job_meta(rec)
                return "cancelled", self._public_view(rec)

            if status == "running":
                flag = self._cancel_flags.get(job_id)
                if flag is not None:
                    flag.set()
                rec["status"] = "cancelled"
                rec["step"] = "cancelling"
                rec["label"] = "正在取消任务"
                rec["finishedAt"] = int(time.time())
                rec["resultReady"] = False
                self.storage.save_job_meta(rec)
                return "cancelled", self._public_view(rec)

            # Finished (done / failed / cancelled): remove bundle and metadata immediately
            self._jobs.pop(job_id, None)
            self._cancel_flags.pop(job_id, None)

        self.storage.delete_job_files(job_id)
        return "deleted", None

    def health_info(self) -> dict[str, Any]:
        with self._lock:
            running_count = 1 if self._running_job_id is not None else 0
            queued_count = len(self._queue)

        gpu = _probe_gpu_info()
        score_loaded = bool(
            self.cfg.mock_mode or (self._score_pipeline is not None and self._score_pipeline.is_loaded)
        )
        stems_loaded = bool(
            self.cfg.mock_mode or (self._stems_pipeline is not None and self._stems_pipeline.is_loaded)
        )
        score_meta = (
            self._score_pipeline.model_meta
            if (self._score_pipeline is not None and self._score_pipeline.model_meta)
            else {}
        )
        info: dict[str, Any] = {
            "ok": True,
            "version": self.cfg.version,
            "gpu": gpu,
            "models": {
                "scoreLoaded": score_loaded,
                "stemsLoaded": stems_loaded,
                "sheetsage": score_meta.get("sheetsage", "SheetSage2-Refined"),
                "chords": score_meta.get("chords", "Tsumugi-Chords"),
                "tsumugi": "tsumugi-v2",
            },
            "queue": {
                "running": running_count,
                "queued": queued_count,
                "maxQueue": self.cfg.max_queue,
            },
            "diskFreeGB": self.storage.disk_free_gb(),
        }
        if self.cfg.mock_mode:
            info["mockMode"] = True
        return info

    # ------------------------------------------------------------------
    # Background worker & GC loops
    # ------------------------------------------------------------------

    def _worker_loop(self) -> None:
        while not self._stop_event.is_set():
            with self._lock:
                while not self._queue and not self._stop_event.is_set():
                    self._cond.wait(timeout=1.0)
                if self._stop_event.is_set():
                    return
                if not self._queue:
                    continue
                job_id = self._queue.popleft()
                rec = self._jobs.get(job_id)
                if rec is None or rec.get("status") != "queued":
                    continue
                self._running_job_id = job_id
                rec["status"] = "running"
                rec["startedAt"] = int(time.time())
                rec["progress"] = 1.0
                rec["step"] = "starting"
                rec["label"] = "准备开始 GPU 推理"
                self.storage.save_job_meta(rec)
                job_snapshot = dict(rec)
                cancel_flag = self._cancel_flags.setdefault(job_id, threading.Event())

            try:
                self._execute_job(job_snapshot, cancel_flag)
            finally:
                with self._lock:
                    if self._running_job_id == job_id:
                        self._running_job_id = None

    def _gc_loop(self) -> None:
        while not self._stop_event.wait(timeout=float(self.cfg.gc_interval_sec)):
            try:
                with self._lock:
                    active_ids = {
                        jid
                        for jid, rec in self._jobs.items()
                        if rec.get("status") in ("queued", "running")
                    }
                    active_shas = {
                        str(rec["audioSha256"])
                        for jid, rec in self._jobs.items()
                        if jid in active_ids and rec.get("audioSha256")
                    }
                stats = self.storage.gc_expired(
                    blob_ttl_sec=self.cfg.blob_ttl_sec,
                    result_ttl_sec=self.cfg.result_ttl_sec,
                    active_job_ids=active_ids,
                    active_blob_shas=active_shas,
                )
                # Evict GC'd jobs from in-memory map
                with self._lock:
                    for jid in list(self._jobs.keys()):
                        if jid not in active_ids and not self.storage.job_meta_path(jid).is_file():
                            self._jobs.pop(jid, None)
                            self._cancel_flags.pop(jid, None)
                if stats["blobsRemoved"] or stats["jobsRemoved"]:
                    logger.info("TTL GC cleaned %s", stats)
            except Exception as exc:
                logger.warning("TTL GC loop error: %s", exc)

    def _update_progress(self, job_id: str, progress: float, step: str, label: str) -> None:
        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None or rec.get("status") != "running":
                return
            rec["progress"] = round(max(0.0, min(99.5, float(progress))), 1)
            rec["step"] = step
            rec["label"] = label
            if rec.get("startedAt") is not None:
                rec["elapsedSec"] = round(max(0.0, time.time() - float(rec["startedAt"])), 2)

    def _execute_job(self, job: dict[str, Any], cancel_flag: threading.Event) -> None:
        job_id = str(job["jobId"])
        song_id = str(job["songId"])
        audio_sha = str(job["audioSha256"])
        options = dict(job.get("options") or {})
        callback_url = job.get("callbackUrl")
        work_dir = self.storage.job_work_dir(job_id)
        t0 = time.monotonic()

        def _is_cancelled() -> bool:
            return cancel_flag.is_set() or self._stop_event.is_set()

        try:
            audio_path = self.storage.blob_path(audio_sha)
            if not audio_path.is_file():
                raise FileNotFoundError(f"Audio blob missing on GPU node: {audio_sha}")

            if self.cfg.mock_mode:
                bundle_inputs = self._run_mock_pipeline(
                    job_id=job_id,
                    work_dir=work_dir,
                    options=options,
                    cancel_check=_is_cancelled,
                )
            else:
                bundle_inputs = self._run_real_pipeline(
                    job_id=job_id,
                    audio_path=audio_path,
                    work_dir=work_dir,
                    options=options,
                    cancel_check=_is_cancelled,
                )

            if _is_cancelled():
                raise JobCancelledError("Job cancelled before bundling")

            self._update_progress(job_id, 97.0, "bundle", "打包推理结果 (ZIP)")
            elapsed = round(time.monotonic() - t0, 3)

            _bundle_path, bundle_bytes, bundle_sha = self.storage.build_result_bundle(
                job_id=job_id,
                song_id=song_id,
                audio_sha256=audio_sha,
                work_dir=work_dir,
                elapsed_sec=elapsed,
                melody_source=bundle_inputs["melodySource"],
                mix=bundle_inputs["mix"],
                models=bundle_inputs["models"],
                rel_files=bundle_inputs["rel_files"],
            )

            finished_view: dict[str, Any] | None = None
            with self._lock:
                rec = self._jobs.get(job_id)
                if rec is not None:
                    if cancel_flag.is_set():
                        rec["status"] = "cancelled"
                        rec["step"] = "cancelled"
                        rec["label"] = "任务已取消"
                        rec["resultReady"] = False
                    else:
                        rec["status"] = "done"
                        rec["progress"] = 100.0
                        rec["step"] = "done"
                        rec["label"] = "推理完成"
                        rec["resultReady"] = True
                        rec["bundleBytes"] = bundle_bytes
                        rec["bundleSha256"] = bundle_sha
                    rec["finishedAt"] = int(time.time())
                    rec["elapsedSec"] = elapsed
                    rec["error"] = None
                    self.storage.save_job_meta(rec)
                    finished_view = self._public_view(rec)

            if finished_view and callback_url:
                self._dispatch_webhook(callback_url, finished_view)

        except JobCancelledError:
            elapsed = round(time.monotonic() - t0, 3)
            cancelled_view: dict[str, Any] | None = None
            with self._lock:
                rec = self._jobs.get(job_id)
                if rec is not None:
                    rec["status"] = "cancelled"
                    rec["step"] = "cancelled"
                    rec["label"] = "任务已取消"
                    rec["finishedAt"] = int(time.time())
                    rec["elapsedSec"] = elapsed
                    rec["resultReady"] = False
                    self.storage.save_job_meta(rec)
                    cancelled_view = self._public_view(rec)
            if cancelled_view and callback_url:
                self._dispatch_webhook(callback_url, cancelled_view)

        except Exception as exc:
            elapsed = round(time.monotonic() - t0, 3)
            err_msg = f"{type(exc).__name__}: {exc}"
            logger.error("Job %s (%s) failed:\n%s", job_id, song_id, traceback.format_exc())
            failed_view: dict[str, Any] | None = None
            with self._lock:
                rec = self._jobs.get(job_id)
                if rec is not None:
                    rec["status"] = "failed"
                    rec["step"] = "failed"
                    rec["label"] = "推理失败"
                    rec["finishedAt"] = int(time.time())
                    rec["elapsedSec"] = elapsed
                    rec["resultReady"] = False
                    rec["error"] = err_msg
                    self.storage.save_job_meta(rec)
                    failed_view = self._public_view(rec)
            if failed_view and callback_url:
                self._dispatch_webhook(callback_url, failed_view)

        finally:
            shutil.rmtree(work_dir, ignore_errors=True)

    def _run_real_pipeline(
        self,
        job_id: str,
        audio_path: Path,
        work_dir: Path,
        options: dict[str, Any],
        cancel_check: Any,
    ) -> dict[str, Any]:
        assert self._score_pipeline is not None
        assert self._stems_pipeline is not None

        skip_score = bool(options.get("skipScore", False))
        mp3_bitrate = str(options.get("mp3Bitrate") or DEFAULT_MP3_BITRATE)
        peak_bins = int(options.get("peakBins") or 60)
        include_stems = bool(options.get("includeStems", False))

        rel_files: list[str] = []
        sheetsage_data: dict[str, Any] | None = None
        models: dict[str, Any] = {
            "sheetsage": "SheetSage2-Refined",
            "chords": "Tsumugi-Chords",
            "tsumugi": "tsumugi-v2",
        }

        if not skip_score:
            def _score_progress(pct: float, step: str, label: str) -> None:
                mapped = 3.0 + 35.0 * (max(0.0, min(100.0, pct)) / 100.0)
                self._update_progress(job_id, mapped, step, label)

            score_res = self._score_pipeline.run(
                audio_path=audio_path,
                out_dir=work_dir,
                on_progress=_score_progress,
                cancel_check=cancel_check,
            )
            sheetsage_data = score_res.get("sheetsage")
            s_models = score_res.get("models") or {}
            models["sheetsage"] = s_models.get("sheetsage", models["sheetsage"])
            models["chords"] = s_models.get("chords", models["chords"])
            rel_files.append("analysis/sheetsage.json")

        def _stems_progress(pct: float, step: str, label: str) -> None:
            lo = 5.0 if skip_score else 38.0
            span = 90.0 if skip_score else 58.0
            mapped = lo + span * (max(0.0, min(100.0, pct)) / 100.0)
            self._update_progress(job_id, mapped, step, label)

        stems_res = self._stems_pipeline.run(
            audio_path=audio_path,
            out_dir=work_dir,
            sheetsage_data=sheetsage_data,
            mp3_bitrate=mp3_bitrate,
            peak_bins=peak_bins,
            include_stems=include_stems,
            on_progress=_stems_progress,
            cancel_check=cancel_check,
        )

        rel_files.extend(
            [
                "analysis/tsumugi.mid",
                "analysis/stem_peaks.json",
                "mix/lead.mp3",
                "mix/backing.mp3",
            ]
        )
        if include_stems:
            for name in EXPECTED_STEMS:
                rel_files.append(f"stems/{name}.mp3")

        return {
            "melodySource": stems_res["melodySource"],
            "mix": stems_res["mix"],
            "models": models,
            "rel_files": rel_files,
        }

    def _run_mock_pipeline(
        self,
        job_id: str,
        work_dir: Path,
        options: dict[str, Any],
        cancel_check: Any,
    ) -> dict[str, Any]:
        """Pure-CPU synthetic pipeline (GPU_MOCK_MODE=1) requiring zero torch/ffmpeg."""
        delay = float(os.environ.get("GPU_MOCK_DELAY_SEC", "0.01") or "0.01")
        peak_bins = int(options.get("peakBins") or 60)
        include_stems = bool(options.get("includeStems", False))
        skip_score = bool(options.get("skipScore", False))

        def _step(pct: float, step: str, label: str) -> None:
            if cancel_check():
                raise JobCancelledError("Job cancelled")
            self._update_progress(job_id, pct, step, label)
            if delay > 0:
                time.sleep(delay)
            if cancel_check():
                raise JobCancelledError("Job cancelled")

        _step(10.0, "decode", "解码音频 (mock)")

        analysis_dir = work_dir / "analysis"
        mix_dir = work_dir / "mix"
        analysis_dir.mkdir(parents=True, exist_ok=True)
        mix_dir.mkdir(parents=True, exist_ok=True)

        # Synthetic 16s / 120 BPM C-major melody (instrumental track=1)
        duration = 16.0
        beats = [round(i * 0.5, 4) for i in range(32)]
        downbeats = [round(i * 2.0, 4) for i in range(8)]
        bars = [
            {"start": round(i * 2.0, 4), "end": round((i + 1) * 2.0, 4), "beats": 4}
            for i in range(8)
        ]
        pitches = [60, 62, 64, 67, 69, 67, 64, 62, 60, 64, 67, 72, 71, 69, 67, 64]
        melody = [
            {
                "start": round(i * 0.5 + 0.5, 4),
                "end": round(i * 0.5 + 0.95, 4),
                "pitch": pitches[i],
                "track": 1,
                "steps": 2,
                "pos": (i * 2) % 16,
                "confidence": 0.92,
            }
            for i in range(len(pitches))
        ]
        sections = [
            {"start": 0.0, "end": 8.0, "label": "verse", "bars": 4},
            {"start": 8.0, "end": 16.0, "label": "chorus", "bars": 4},
        ]
        keys = [{"start": 0.0, "end": 16.0, "key": "C major", "bars": 8}]
        chords = [
            {"start": 0.0, "end": 4.0, "label": "C", "symbol": "C", "harte": "C:maj", "src": "tsumugi-chords", "root": 0, "quality": "maj", "bass": 0},
            {"start": 4.0, "end": 8.0, "label": "Am", "symbol": "Am", "harte": "A:min", "src": "tsumugi-chords", "root": 9, "quality": "min", "bass": 9},
            {"start": 8.0, "end": 12.0, "label": "F", "symbol": "F", "harte": "F:maj", "src": "tsumugi-chords", "root": 5, "quality": "maj", "bass": 5},
            {"start": 12.0, "end": 16.0, "label": "G", "symbol": "G", "harte": "G:maj", "src": "tsumugi-chords", "root": 7, "quality": "maj", "bass": 7},
        ]
        models = {
            "sheetsage": "SheetSage2-Refined-mock",
            "chords": "Tsumugi-Chords-mock",
            "tsumugi": "tsumugi-v2-mock",
        }
        sheetsage_payload = {
            "duration": duration,
            "beats": beats,
            "downbeats": downbeats,
            "bars": bars,
            "meters": [[4, 4]],
            "melody": melody,
            "sections": sections,
            "keys": keys,
            "chords": chords,
            "models": models,
            "elapsed_sec": 0.05,
        }

        rel_files: list[str] = []
        if not skip_score:
            _step(35.0, "mert", "提取音频特征 (mock)")
            write_json_atomic(analysis_dir / "sheetsage.json", sheetsage_payload)
            rel_files.append("analysis/sheetsage.json")

        _step(65.0, "separate", "6 轨分离与多轨 MIDI (mock)")
        midi_path = analysis_dir / "tsumugi.mid"
        midi_path.write_bytes(_build_minimal_midi_bytes(melody, bpm=120.0))

        # Synthetic normalized stem peaks for all 6 stems
        stem_peaks = {
            name: [round(((i + idx) % 10) / 10.0, 3) for i in range(peak_bins)]
            for idx, name in enumerate(EXPECTED_STEMS)
        }
        write_json_atomic(analysis_dir / "stem_peaks.json", stem_peaks)

        _step(88.0, "premix", "一步混音 lead/backing MP3 (mock)")
        selection = select_lead_and_backing_stems(
            sheetsage_data=sheetsage_payload,
            midi_path=midi_path,
            available_stems=EXPECTED_STEMS,
        )
        mp3_bytes = _build_silent_mp3_bytes(frame_count=8)
        (mix_dir / "lead.mp3").write_bytes(mp3_bytes)
        (mix_dir / "backing.mp3").write_bytes(mp3_bytes)

        rel_files.extend(
            [
                "analysis/tsumugi.mid",
                "analysis/stem_peaks.json",
                "mix/lead.mp3",
                "mix/backing.mp3",
            ]
        )

        if include_stems:
            stems_dir = work_dir / "stems"
            stems_dir.mkdir(parents=True, exist_ok=True)
            for name in EXPECTED_STEMS:
                (stems_dir / f"{name}.mp3").write_bytes(mp3_bytes)
                rel_files.append(f"stems/{name}.mp3")

        return {
            "melodySource": selection["melodySource"] or detect_melody_source(sheetsage_payload),
            "mix": {
                "leadStems": selection["leadStems"],
                "backingStems": selection["backingStems"],
            },
            "models": models,
            "rel_files": rel_files,
        }

    # ------------------------------------------------------------------
    # Signed async webhook delivery
    # ------------------------------------------------------------------

    def _dispatch_webhook(self, callback_url: str, job_view: dict[str, Any]) -> None:
        payload = {"event": f"job.{job_view['status']}", **job_view}
        raw_body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        headers = {"Content-Type": "application/json"}
        if self.cfg.webhook_secret:
            headers["X-Legato-Signature"] = sign_webhook_payload(raw_body, self.cfg.webhook_secret)

        def _send() -> None:
            for attempt in range(3):
                try:
                    try:
                        import httpx  # type: ignore[import-not-found]

                        resp = httpx.post(callback_url, content=raw_body, headers=headers, timeout=10.0)
                        if 200 <= resp.status_code < 300:
                            return
                    except ImportError:
                        req = urllib.request.Request(
                            callback_url,
                            data=raw_body,
                            headers=headers,
                            method="POST",
                        )
                        with urllib.request.urlopen(req, timeout=10.0) as resp:
                            if 200 <= resp.status < 300:
                                return
                except Exception as exc:
                    logger.warning(
                        "Webhook delivery attempt %d to %s failed: %s",
                        attempt + 1,
                        callback_url,
                        exc,
                    )
                if attempt < 2:
                    time.sleep(1.5 * (attempt + 1))

        threading.Thread(target=_send, name=f"webhook-{job_view['jobId']}", daemon=True).start()
