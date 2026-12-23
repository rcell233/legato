"""Single-writer HTTP gateway and independent inference calls for Modal.

The gateway owns metadata and the idempotency index. Workers read the input
and publish only the ZIP on the shared volume. Intermediate WAVs stay local.
"""
from __future__ import annotations

import logging
import shutil
import tempfile
import threading
import time
from pathlib import Path

from .config import GpuServiceConfig
from .full_stems import FullStemsPipeline
from .jobs import JobManager
from .score_fast import ScoreFastPipeline
from .storage import StorageManager

logger = logging.getLogger(__name__)
ACTIVE = ("queued", "running")


class VolumeStorage(StorageManager):
    def __init__(self, root, volume):
        super().__init__(root)
        self.volume = volume

    async def save_blob_from_async_chunks(self, *args, **kwargs):
        result = await super().save_blob_from_async_chunks(*args, **kwargs)
        await self.volume.commit.aio()
        return result


class Gateway(JobManager):
    """Modal serializes HTTP requests. No GPU or background threads live here."""

    def __init__(self, cfg, volume, worker, lookup, progress):
        super().__init__(cfg, VolumeStorage(cfg.storage_dir, volume))
        self.volume = volume
        self.worker = worker
        self.lookup = lookup
        self.progress = progress
        self._last_gc = 0.0

    def start(self):
        for job in self.storage.list_job_metas():
            jid = job["jobId"]
            self._jobs[jid] = job
            if job["status"] in ACTIVE:
                if job.get("callId"):
                    self._queue.append(jid)
                else:
                    self._fail(job, "Submission interrupted before receiving a Modal call ID")
        self._collect()

    def stop(self):
        # Inference calls survive an HTTP container scaling down.
        pass

    def _fail(self, job, message):
        job.update(status="failed", step="failed", label="推理失败", error=message,
                   finishedAt=int(time.time()), resultReady=False)
        self._save_final(job)

    def _save_final(self, job):
        jid = job["jobId"]
        if jid in self._queue:
            self._queue.remove(jid)
        self.storage.save_job_meta(job)
        self.volume.commit()
        if job.get("callbackUrl"):
            self._dispatch_webhook(job["callbackUrl"], self._public_view(job))

    def _refresh(self, jid):
        job = self._jobs.get(jid)
        if not job or job["status"] not in ACTIVE:
            return
        try:
            result = self.lookup(job["callId"]).get(timeout=0)
        except TimeoutError:
            state = self.progress.get(jid)
            if state:
                job.update(state)
            return
        except Exception as exc:
            # A platform timeout, expired result or failed worker must not
            # leave a job queued forever. Transport errors can be retried.
            import modal
            if isinstance(exc, (modal.exception.ConnectionError, modal.exception.ServiceError,
                                modal.exception.InternalError)):
                raise
            self._fail(job, f"{type(exc).__name__}: {exc}")
            return
        if result["status"] == "done":
            self.volume.reload()
            bundle = self.storage.job_bundle_path(jid)
            if not bundle.is_file() or bundle.stat().st_size != result["bundleBytes"]:
                raise OSError("Waiting for committed GPU result")
        job.update(result)
        self._save_final(job)

    def _collect(self):
        if time.monotonic() - self._last_gc < self.cfg.gc_interval_sec and self._last_gc:
            return
        for jid in list(self._queue):
            self._refresh(jid)
        stats = self.storage.gc_expired(
            self.cfg.blob_ttl_sec, self.cfg.result_ttl_sec, set(self._queue),
            {self._jobs[jid]["audioSha256"] for jid in self._queue},
        )
        if stats["jobsRemoved"] or stats["blobsRemoved"]:
            for jid in list(self._jobs):
                if not self.storage.job_meta_path(jid).is_file():
                    self._jobs.pop(jid)
                    self._cancel_flags.pop(jid, None)
            self.volume.commit()
        self._last_gc = time.monotonic()

    def submit_job(self, **kwargs):
        self._collect()
        for jid in list(self._queue):
            self._refresh(jid)
        view, position, created = super().submit_job(**kwargs)
        if created:
            job = self._jobs[view["jobId"]]
            self.volume.commit()
            try:
                call = self.worker.spawn({**job, "callbackUrl": None})
            except Exception as exc:
                self._fail(job, f"Modal submission failed: {exc}")
                raise
            job["callId"] = call.object_id
            self.storage.save_job_meta(job)
            self.volume.commit()
        return view, position, created

    def get_job(self, job_id):
        self._refresh(job_id)
        return super().get_job(job_id)

    def get_bundle_info(self, job_id):
        self._refresh(job_id)
        return super().get_bundle_info(job_id)

    def cancel_or_delete_job(self, job_id):
        self._refresh(job_id)
        if job_id in self._queue:
            self.lookup(self._jobs[job_id]["callId"]).cancel()
            self._queue.remove(job_id)
        result = super().cancel_or_delete_job(job_id)
        self.volume.commit()
        return result

    def health_info(self):
        self._collect()
        info = super().health_info()
        running = sum(job["status"] == "running" for job in self._jobs.values())
        info["queue"].update(running=running, queued=len(self._queue) - running)
        info["gpu"].update(name="Modal L4 / A10 (on demand)", available=None)
        return info


class InferenceWorker(JobManager):
    """Reuse loaded models across serial calls without running a daemon queue."""

    def __init__(self, cfg: GpuServiceConfig, volume, progress):
        super().__init__(cfg, StorageManager(cfg.storage_dir))
        self.volume = volume
        self.progress = progress
        if not cfg.mock_mode:
            self._score_pipeline = ScoreFastPipeline(cfg)
            self._stems_pipeline = FullStemsPipeline(cfg)

    def _update_progress(self, job_id, progress, step, label):
        super()._update_progress(job_id, progress, step, label)
        if time.monotonic() - self._last_update < 1.5:
            return
        self._last_update = time.monotonic()
        try:
            self.progress[job_id] = self._public_view(self._jobs[job_id])
        except Exception:
            logger.warning("Could not publish progress", exc_info=True)

    def run(self, job):
        self.volume.reload()
        shared = StorageManager(self.cfg.storage_dir)
        jid, sha = job["jobId"], job["audioSha256"]
        job.update(status="running", startedAt=int(time.time()))
        self._jobs = {jid: job}
        self._last_update = 0.0
        self._update_progress(jid, 1.0, "starting", "加载 GPU 模型")
        with tempfile.TemporaryDirectory() as scratch:
            self.storage = StorageManager(Path(scratch))
            shutil.copyfile(shared.blob_path(sha), self.storage.blob_path(sha))
            self._execute_job(dict(job), threading.Event())
            if job["status"] == "done":
                target = shared.job_bundle_path(jid)
                tmp = target.with_suffix(".partial")
                shutil.copyfile(self.storage.job_bundle_path(jid), tmp)
                tmp.replace(target)
                self.volume.commit()
        return self._public_view(job)
