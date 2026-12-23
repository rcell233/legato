"""Pure-CPU tests for RemoteGpuClient, decoupled JobScheduler, offline mode, and DB migration."""
from __future__ import annotations

import hashlib
import hmac
import io
import json
import sqlite3
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch
import zipfile
from pathlib import Path
from typing import Any

import httpx
import pretty_midi
from fastapi.testclient import TestClient

from backend import config, db
from backend.gpu_client import (
    GpuBundleVerificationError,
    GpuUnavailableError,
    RemoteGpuClient,
    build_idempotency_key,
    compute_file_sha256,
    extract_result_bundle,
    verify_webhook_signature,
)
from backend.jobs import JobBroadcaster, JobScheduler


def _make_fake_sheetsage(duration: float = 24.0, bpm: float = 120.0) -> dict[str, Any]:
    step = 60.0 / bpm
    beats = [round(0.25 + i * step, 4) for i in range(int(duration / step))]
    downbeats = beats[1::4]
    bars = [{"start": t, "beats": 4, "unit": 4, "meter": "4/4"} for t in downbeats]
    melody = []
    t0 = downbeats[0]
    pitches = [60, 62, 64, 67, 69, 72, 71, 67]
    for i in range(24):
        melody.append(
            {
                "start": round(t0 + i * 0.5, 4),
                "end": round(t0 + i * 0.5 + 0.42, 4),
                "pitch": pitches[i % len(pitches)],
                "track": 0,
                "steps": 4,
                "pos": 0,
                "confidence": 0.9,
            }
        )
    return {
        "duration": duration,
        "beats": beats,
        "downbeats": downbeats,
        "bars": bars,
        "meters": ["4/4"],
        "melody": melody,
        "chords": [
            {"start": downbeats[0], "label": "C:maj"},
            {"start": downbeats[2], "label": "G:7"},
        ],
        "sections": [
            {"start": downbeats[0], "label": "verse"},
            {"start": downbeats[4], "label": "chorus"},
        ],
        "keys": [{"start": 0.0, "key": "C:major"}],
    }


def _make_fake_midi_bytes() -> bytes:
    pm = pretty_midi.PrettyMIDI(initial_tempo=120.0)
    piano = pretty_midi.Instrument(program=0, name="Acoustic Grand Piano")
    lead = pretty_midi.Instrument(program=65, name="Alto Sax")
    for i in range(12):
        t = 0.75 + i * 0.5
        piano.notes.append(pretty_midi.Note(velocity=70, pitch=48 + (i % 4) * 2, start=t, end=t + 0.45))
        lead.notes.append(pretty_midi.Note(velocity=90, pitch=60 + (i % 7), start=t, end=t + 0.35))
    pm.instruments.extend([piano, lead])
    buf = io.BytesIO()
    pm.write(buf)
    return buf.getvalue()


def _build_valid_result_bundle(
    song_id: str,
    job_id: str,
    audio_sha256: str,
    *,
    corrupt_member: str | None = None,
    extra_entries: dict[str, bytes] | None = None,
) -> tuple[bytes, str]:
    """Build a spec-compliant /v1/jobs/{id}/result ZIP bundle and return (zip_bytes, zip_sha256)."""
    ss_bytes = json.dumps(_make_fake_sheetsage()).encode("utf-8")
    mid_bytes = _make_fake_midi_bytes()
    peaks_bytes = json.dumps(
        {name: [0.1, 0.5, 0.9, 0.4] for name in ("vocals", "bass", "drums", "guitar", "piano", "other")}
    ).encode("utf-8")
    lead_bytes = b"ID3" + b"\x11" * 2048
    backing_bytes = b"ID3" + b"\x22" * 2048

    members: dict[str, bytes] = {
        "analysis/sheetsage.json": ss_bytes,
        "analysis/tsumugi.mid": mid_bytes,
        "analysis/stem_peaks.json": peaks_bytes,
        "mix/lead.mp3": lead_bytes,
        "mix/backing.mp3": backing_bytes,
    }

    manifest_files = {
        rel: {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
        for rel, data in members.items()
    }
    manifest = {
        "schemaVersion": 1,
        "jobId": job_id,
        "songId": song_id,
        "audioSha256": audio_sha256,
        "elapsedSec": 12.3,
        "melodySource": "vocal",
        "mix": {
            "leadStems": ["vocals"],
            "backingStems": ["bass", "drums", "guitar", "piano", "other"],
        },
        "models": {
            "sheetsage": "SheetSage2-Refined",
            "chords": "Tsumugi-Chords",
            "tsumugi": "tsumugi-v2",
        },
        "files": manifest_files,
    }

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("manifest.json", json.dumps(manifest).encode("utf-8"), compress_type=zipfile.ZIP_DEFLATED)
        for rel, data in members.items():
            payload = (data[:-1] + b"\xff") if corrupt_member == rel else data
            comp = zipfile.ZIP_STORED if rel.endswith(".mp3") else zipfile.ZIP_DEFLATED
            zf.writestr(rel, payload, compress_type=comp)
        if extra_entries:
            for raw_name, raw_data in extra_entries.items():
                zf.writestr(raw_name, raw_data)

    zip_bytes = buf.getvalue()
    return zip_bytes, hashlib.sha256(zip_bytes).hexdigest()


class RemoteGpuClientUnitTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_root = Path(self._tmp.name)
        self.audio_file = self.tmp_root / "original.mp3"
        self.audio_file.write_bytes(b"ID3" + b"\xab" * 4096)
        self.audio_sha = compute_file_sha256(self.audio_file)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_blob_dedup_skips_multipart_upload_and_uses_json(self) -> None:
        seen_requests: list[dict[str, Any]] = []

        def handler(request: httpx.Request) -> httpx.Response:
            seen_requests.append(
                {
                    "method": request.method,
                    "path": request.url.path,
                    "auth": request.headers.get("authorization"),
                    "idem": request.headers.get("idempotency-key"),
                    "content_type": request.headers.get("content-type", ""),
                    "body": request.read(),
                }
            )
            if request.method == "HEAD" and request.url.path == f"/v1/blobs/{self.audio_sha}":
                return httpx.Response(200, headers={"X-Blob-Bytes": str(self.audio_file.stat().st_size)})
            if request.method == "POST" and request.url.path == "/v1/jobs":
                return httpx.Response(202, json={"jobId": "gj_dedup_1", "status": "queued", "position": 0, "pollAfterSec": 1})
            return httpx.Response(404)

        client = RemoteGpuClient(
            "https://gpu.example.com",
            api_key="secret-token",
            transport=httpx.MockTransport(handler),
            retry_delays=(0.01,),
        )
        try:
            resp = client.submit_job(song_id="song-1", audio_path=self.audio_file, audio_sha256=self.audio_sha)
        finally:
            client.close()

        self.assertEqual(resp["jobId"], "gj_dedup_1")
        self.assertEqual(len(seen_requests), 2)
        self.assertEqual(seen_requests[0]["method"], "HEAD")
        self.assertEqual(seen_requests[0]["auth"], "Bearer secret-token")
        self.assertEqual(seen_requests[1]["method"], "POST")
        self.assertEqual(seen_requests[1]["auth"], "Bearer secret-token")
        self.assertEqual(seen_requests[1]["idem"], build_idempotency_key("song-1", self.audio_sha, "full_pipeline"))
        self.assertIn("application/json", seen_requests[1]["content_type"])
        sent_json = json.loads(seen_requests[1]["body"].decode("utf-8"))
        self.assertEqual(sent_json["songId"], "song-1")
        self.assertEqual(sent_json["audioSha256"], self.audio_sha)
        self.assertEqual(sent_json["stage"], "full_pipeline")

    def test_blob_miss_uploads_multipart_and_retries_with_same_idempotency_key(self) -> None:
        post_attempts: list[dict[str, Any]] = []

        def handler(request: httpx.Request) -> httpx.Response:
            if request.method == "HEAD":
                return httpx.Response(404)
            if request.method == "POST" and request.url.path == "/v1/jobs":
                post_attempts.append(
                    {
                        "idem": request.headers.get("idempotency-key"),
                        "ct": request.headers.get("content-type", ""),
                        "size": len(request.read()),
                    }
                )
                if len(post_attempts) == 1:
                    return httpx.Response(503, text="GPU proxy warming up")
                return httpx.Response(202, json={"jobId": "gj_up_2", "status": "queued"})
            return httpx.Response(404)

        client = RemoteGpuClient(
            "https://gpu.example.com",
            api_key="tok123",
            transport=httpx.MockTransport(handler),
            retry_delays=(0.01, 0.01),
        )
        try:
            resp = client.submit_job(song_id="song-2", audio_path=self.audio_file)
        finally:
            client.close()

        self.assertEqual(resp["jobId"], "gj_up_2")
        self.assertEqual(len(post_attempts), 2)
        self.assertEqual(post_attempts[0]["idem"], post_attempts[1]["idem"])
        self.assertIn("multipart/form-data", post_attempts[0]["ct"])
        self.assertGreater(post_attempts[0]["size"], self.audio_file.stat().st_size)

    def test_download_result_range_resume_and_sha256_verify(self) -> None:
        zip_bytes, zip_sha = _build_valid_result_bundle("s1", "gj_dl_1", self.audio_sha)
        split_at = len(zip_bytes) // 2
        call_count = 0
        range_headers: list[str | None] = []

        class InterruptingStream(httpx.SyncByteStream):
            def __init__(self, first_part: bytes) -> None:
                self._first_part = first_part

            def __iter__(self):
                yield self._first_part
                raise httpx.ReadError("Simulated WAN drop mid-download")

        def handler(request: httpx.Request) -> httpx.Response:
            nonlocal call_count
            call_count += 1
            range_headers.append(request.headers.get("range"))
            if call_count == 1:
                return httpx.Response(
                    200,
                    headers={
                        "Content-Length": str(len(zip_bytes)),
                        "ETag": '"etag-bundle-1"',
                        "X-Bundle-SHA256": zip_sha,
                    },
                    stream=InterruptingStream(zip_bytes[:split_at]),
                )
            # Second call must send Range: bytes=<split_at>-
            rng = request.headers.get("range", "")
            self.assertEqual(rng, f"bytes={split_at}-")
            rest = zip_bytes[split_at:]
            return httpx.Response(
                206,
                headers={
                    "Content-Range": f"bytes {split_at}-{len(zip_bytes) - 1}/{len(zip_bytes)}",
                    "Content-Length": str(len(rest)),
                    "ETag": '"etag-bundle-1"',
                    "X-Bundle-SHA256": zip_sha,
                },
                content=rest,
            )

        dest = self.tmp_root / "downloaded.zip"
        client = RemoteGpuClient(
            "https://gpu.example.com",
            transport=httpx.MockTransport(handler),
            retry_delays=(0.01, 0.01),
        )
        try:
            out = client.download_result("gj_dl_1", dest, expected_sha256=zip_sha)
        finally:
            client.close()

        self.assertEqual(out, dest)
        self.assertEqual(call_count, 2)
        self.assertIsNone(range_headers[0])
        self.assertEqual(range_headers[1], f"bytes={split_at}-")
        self.assertEqual(compute_file_sha256(dest), zip_sha)

    def test_download_result_rejects_bundle_sha256_mismatch(self) -> None:
        zip_bytes, _ = _build_valid_result_bundle("s1", "gj_bad_sha", self.audio_sha)

        def handler(request: httpx.Request) -> httpx.Response:
            return httpx.Response(
                200,
                headers={"X-Bundle-SHA256": "0" * 64, "Content-Length": str(len(zip_bytes))},
                content=zip_bytes,
            )

        dest = self.tmp_root / "bad.zip"
        client = RemoteGpuClient("https://gpu.example.com", transport=httpx.MockTransport(handler))
        try:
            with self.assertRaises(GpuBundleVerificationError):
                client.download_result("gj_bad_sha", dest)
        finally:
            client.close()
        self.assertFalse(dest.exists())

    def test_extract_result_bundle_rejects_zip_slip_and_sha_tampering(self) -> None:
        song_dir = self.tmp_root / "songs" / "s_sec"

        # 1. Path traversal ../escape.txt
        evil_zip_bytes, _ = _build_valid_result_bundle(
            "s_sec",
            "gj_evil",
            self.audio_sha,
            extra_entries={"../escaped.txt": b"pwned"},
        )
        evil_zip = self.tmp_root / "evil.zip"
        evil_zip.write_bytes(evil_zip_bytes)
        with self.assertRaises(GpuBundleVerificationError):
            extract_result_bundle(evil_zip, song_dir)
        self.assertFalse((self.tmp_root / "songs" / "escaped.txt").exists())
        self.assertFalse((song_dir / "analysis" / "sheetsage.json").exists())

        # 2. Windows backslash traversal
        evil_bs_bytes, _ = _build_valid_result_bundle(
            "s_sec",
            "gj_evil_bs",
            self.audio_sha,
            extra_entries={"analysis\\..\\escaped2.txt": b"pwned"},
        )
        evil_bs_zip = self.tmp_root / "evil_bs.zip"
        evil_bs_zip.write_bytes(evil_bs_bytes)
        with self.assertRaises(GpuBundleVerificationError):
            extract_result_bundle(evil_bs_zip, song_dir)

        # 3. Absolute path
        evil_abs_bytes, _ = _build_valid_result_bundle(
            "s_sec",
            "gj_evil_abs",
            self.audio_sha,
            extra_entries={"/tmp/abs.txt": b"pwned"},
        )
        evil_abs_zip = self.tmp_root / "evil_abs.zip"
        evil_abs_zip.write_bytes(evil_abs_bytes)
        with self.assertRaises(GpuBundleVerificationError):
            extract_result_bundle(evil_abs_zip, song_dir)

        # 4. Per-file SHA-256 mismatch leaves song_dir untouched
        corrupt_bytes, _ = _build_valid_result_bundle(
            "s_sec",
            "gj_corrupt",
            self.audio_sha,
            corrupt_member="mix/lead.mp3",
        )
        corrupt_zip = self.tmp_root / "corrupt.zip"
        corrupt_zip.write_bytes(corrupt_bytes)
        with self.assertRaises(GpuBundleVerificationError):
            extract_result_bundle(corrupt_zip, song_dir)
        self.assertFalse((song_dir / "mix" / "lead.mp3").exists())
        self.assertFalse((song_dir / "analysis" / "sheetsage.json").exists())

    def test_webhook_signature_helper(self) -> None:
        secret = "my-webhook-secret"
        body = b'{"jobId":"gj_123","status":"done"}'
        sig = "sha256=" + hmac.new(secret.encode("utf-8"), body, hashlib.sha256).hexdigest()
        self.assertTrue(verify_webhook_signature(body, sig, secret))
        self.assertFalse(verify_webhook_signature(body, "sha256=deadbeef", secret))
        self.assertFalse(verify_webhook_signature(body, None, secret))


class JobSchedulerRemoteAndOfflineTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_root = Path(self._tmp.name)
        self.music_dir = self.tmp_root / "music"
        self.data_dir = self.tmp_root / "data"
        self.music_dir.mkdir(parents=True)
        self.data_dir.mkdir(parents=True)

        self._orig_music = config.MUSIC_DIR
        self._orig_data = config.DATA_DIR
        self._orig_runs = config.PRECOMPUTED_RUNS_DIR
        self._orig_disable = config.DISABLE_WORKER
        self._orig_gpu_mode = config.GPU_MODE
        self._orig_gpu_url = config.GPU_API_URL
        self._orig_gpu_key = config.GPU_API_KEY
        self._orig_wh_secret = config.GPU_WEBHOOK_SECRET

        config.MUSIC_DIR = self.music_dir
        config.DATA_DIR = self.data_dir
        config.PRECOMPUTED_RUNS_DIR = None
        config.DISABLE_WORKER = False
        config.GPU_MODE = "disabled"
        config.GPU_API_URL = ""
        config.GPU_API_KEY = ""
        config.GPU_WEBHOOK_SECRET = ""

        self.db_path = db.init_db(config.db_path(self.data_dir))
        self.audio_file = self.music_dir / "Artist - Test Song.mp3"
        self.audio_file.write_bytes(b"ID3" + b"\x42" * 4096)

    def tearDown(self) -> None:
        config.MUSIC_DIR = self._orig_music
        config.DATA_DIR = self._orig_data
        config.PRECOMPUTED_RUNS_DIR = self._orig_runs
        config.DISABLE_WORKER = self._orig_disable
        config.GPU_MODE = self._orig_gpu_mode
        config.GPU_API_URL = self._orig_gpu_url
        config.GPU_API_KEY = self._orig_gpu_key
        config.GPU_WEBHOOK_SECRET = self._orig_wh_secret
        self._tmp.cleanup()

    def _insert_song_and_job(
        self,
        song_id: str,
        *,
        job_status: str = "queued",
        remote_job_id: str | None = None,
    ) -> int:
        now = int(time.time())
        with db.connect(self.db_path) as conn:
            conn.execute(
                """
                INSERT INTO song (
                    id, rel_path, audio_path, file_name, ext, size_bytes,
                    title, artist, duration, genre, status, hue, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 'mp3', ?, 'Test Song', 'Artist', 24.0, 'Pop', ?, 30, ?, ?)
                """,
                (
                    song_id,
                    song_id + ".mp3",
                    str(self.audio_file),
                    self.audio_file.name,
                    self.audio_file.stat().st_size,
                    "processing" if job_status == "running" else "queued",
                    now,
                    now,
                ),
            )
            cur = conn.execute(
                """
                INSERT INTO job (song_id, stage, status, priority, progress, remote_job_id, created_at, started_at)
                VALUES (?, 'full_pipeline', ?, 10, 0, ?, ?, ?)
                """,
                (song_id, job_status, remote_job_id, now, now if job_status == "running" else None),
            )
            return int(cur.lastrowid)

    def test_task_actions_filter_pagination_and_explicit_retry(self) -> None:
        from backend.app import app
        from backend.library import normalize_and_enqueue_incomplete_songs

        first = self._insert_song_and_job("first")
        second = self._insert_song_and_job("second")
        with TestClient(app) as client:
            self.assertEqual(client.post(f"/api/jobs/{second}/prioritize").status_code, 200)
            first_page = client.get("/api/jobs?limit=1&status=active").json()
            self.assertEqual(first_page["jobs"][0]["id"], second)
            self.assertEqual(first_page["total"], 2)
            self.assertEqual(client.get("/api/jobs?limit=1&offset=1").json()["jobs"][0]["id"], first)
            self.assertEqual(client.post(f"/api/jobs/{second}/cancel").json()["status"], "cancelled")
            self.assertEqual(client.post(f"/api/jobs/{second}/prioritize").status_code, 409)
            normalize_and_enqueue_incomplete_songs(self.db_path, requeue_failed=True)
            page = client.get("/api/jobs?status=cancelled").json()
            self.assertEqual(page["counts"]["active"], 1)
            self.assertTrue(page["jobs"][0]["latest"])
            self.assertEqual(page["jobs"][0]["duration"], 24)
            self.assertEqual(client.get("/api/songs?status=ready").json()["songs"], [])
            self.assertEqual(client.post(f"/api/jobs/{second}/retry").json()["status"], "queued")
            self.assertEqual(client.post(f"/api/jobs/{second}/retry").status_code, 409)
            self.assertEqual(client.post("/api/jobs/9999999/cancel").status_code, 404)
            self.assertEqual(client.get("/api/jobs").json()["queuedCount"], 2)

    def test_cancel_during_submit_preserves_remote_id_and_runs_next(self) -> None:
        first = self._insert_song_and_job("upload")
        second = self._insert_song_and_job("next")
        gpu = Mock()
        gpu.check_health.return_value = {"ok": True}
        sched = JobScheduler(JobBroadcaster(), data_dir=self.data_dir, gpu_client=gpu)
        def submit(**kwargs):
            if kwargs["song_id"] == "upload":
                self.assertEqual(sched.cancel_job(first)["status"], "cancelling")
                return {"jobId": "remote-upload"}
            sched._stop.set()
            return {"jobId": "remote-next"}
        gpu.submit_job.side_effect = submit
        with patch.object(sched, "_resolve_upload_audio", return_value=self.audio_file):
            sched._run_loop()
        gpu.delete_job.assert_called_once_with("remote-upload")
        gpu.get_job.assert_not_called()
        view = sched.list_jobs()
        self.assertEqual(view["running"][0]["id"], second)
        self.assertEqual(view["counts"]["cancelled"], 1)

    def test_cancel_survives_offline_restart_and_late_progress(self) -> None:
        jid = self._insert_song_and_job("remote", job_status="running", remote_job_id="remote-id")
        gpu = Mock()
        sched = JobScheduler(JobBroadcaster(), data_dir=self.data_dir, gpu_client=gpu)
        self.assertEqual(sched.cancel_job(jid)["status"], "cancelling")
        self.assertFalse(sched._update_job_progress(jid, "remote", "full_pipeline", 53, "mert", "late"))
        sched._requeue_job_without_failure(jid, "remote")
        sched._fail_job(jid, "remote", "full_pipeline", "late")
        after = JobScheduler(JobBroadcaster(), data_dir=self.data_dir, gpu_client=gpu, health_backoff=(0.01,))
        after._reconcile_running_jobs_on_startup()
        gpu.delete_job.side_effect = [GpuUnavailableError("temporary"), False]
        with patch.object(after, "_next_queued_job", side_effect=lambda: after._stop.set()):
            after._run_loop()
        self.assertEqual(gpu.delete_job.call_count, 2)
        gpu.submit_job.assert_not_called()
        self.assertEqual(after.list_jobs()["jobs"][0]["status"], "cancelled")

    def test_cannot_cancel_while_installing_or_after_completion(self) -> None:
        jid = self._insert_song_and_job("saving", job_status="running", remote_job_id="remote-id")
        sched = JobScheduler(JobBroadcaster(), data_dir=self.data_dir, gpu_client=Mock())
        self.assertTrue(sched._update_job_progress(jid, "saving", "full_pipeline", 97, "postprocess", "saving"))
        with self.assertRaises(ValueError):
            sched.cancel_job(jid)
        with db.connect(self.db_path) as conn:
            conn.execute("UPDATE job SET status='done', step='done' WHERE id=?", (jid,))
        with self.assertRaises(ValueError):
            sched.cancel_job(jid)

    def test_db_migration_idempotently_adds_remote_job_id(self) -> None:
        legacy_db = self.tmp_root / "legacy.sqlite"
        # Initialize a normal DB, then recreate `job` without `remote_job_id` to simulate a pre-split DB
        db.init_db(legacy_db)
        conn = sqlite3.connect(str(legacy_db))
        conn.executescript(
            """
            DROP TABLE job;
            CREATE TABLE job (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                song_id TEXT NOT NULL REFERENCES song(id) ON DELETE CASCADE,
                stage TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'queued',
                priority INTEGER NOT NULL DEFAULT 0,
                progress REAL NOT NULL DEFAULT 0,
                step TEXT DEFAULT '',
                label TEXT DEFAULT '',
                error TEXT,
                created_at INTEGER NOT NULL,
                started_at INTEGER,
                finished_at INTEGER
            );
            """
        )
        conn.commit()
        conn.close()

        # Run init_db twice — must migrate idempotently without error
        db.init_db(legacy_db)
        db.init_db(legacy_db)
        with db.connect(legacy_db) as c:
            cols = {r["name"] for r in c.execute("PRAGMA table_info(job)").fetchall()}
        self.assertIn("remote_job_id", cols)

    def test_cpu_only_disabled_mode_stays_healthy_and_keeps_jobs_queued(self) -> None:
        config.GPU_MODE = "auto"
        config.GPU_API_URL = ""
        self._insert_song_and_job("song-cpu-only")

        from backend.app import app

        with TestClient(app) as client:
            h = client.get("/api/health")
            self.assertEqual(h.status_code, 200)
            hb = h.json()
            self.assertTrue(hb["ok"])
            self.assertEqual(hb["gpuMode"], "disabled")
            self.assertFalse(hb["gpuOnline"])
            self.assertFalse(hb["workerAlive"])
            self.assertEqual(hb["queuedJobs"], 1)

            j = client.get("/api/jobs")
            self.assertEqual(j.status_code, 200)
            jb = j.json()
            self.assertEqual(jb["gpuMode"], "disabled")
            self.assertFalse(jb["gpuOnline"])
            self.assertFalse(jb["workerAlive"])
            self.assertEqual(jb["queuedCount"], 1)
            self.assertEqual(jb["jobs"][0]["status"], "queued")

        with db.connect(self.db_path) as conn:
            row = conn.execute("SELECT status, error FROM job WHERE song_id = 'song-cpu-only'").fetchone()
            self.assertEqual(row["status"], "queued")
            self.assertIsNone(row["error"])

    @patch.object(config, "GPU_ON_DEMAND", True)
    def test_on_demand_only_probes_with_pending_work(self) -> None:
        client = Mock()
        client.check_health.return_value = {"ok": True}
        scheduler = JobScheduler(JobBroadcaster(), data_dir=self.data_dir, gpu_client=client)
        scheduler._wake.wait = Mock(side_effect=lambda **_: scheduler._stop.set())
        scheduler._run_loop()
        client.check_health.assert_not_called()

        self._insert_song_and_job("song-on-demand")
        scheduler._stop.clear()
        with patch.object(scheduler, "_execute_remote_job", side_effect=lambda *_: scheduler._stop.set()) as execute:
            scheduler._run_loop()
        client.check_health.assert_called_once()
        execute.assert_called_once()

    def test_remote_gpu_offline_backoff_then_auto_resume_full_flow(self) -> None:
        song_id = "song-remote-flow"
        self._insert_song_and_job(song_id)
        # Pre-seed local audio/original.mp3 so upload path is deterministic even without ffmpeg
        sdir = config.song_dir(song_id, self.data_dir)
        (sdir / "audio").mkdir(parents=True, exist_ok=True)
        orig_mp3 = sdir / "audio" / "original.mp3"
        orig_mp3.write_bytes(self.audio_file.read_bytes())
        audio_sha = compute_file_sha256(orig_mp3)

        remote_job_id = "gj_full_001"
        bundle_bytes, bundle_sha = _build_valid_result_bundle(song_id, remote_job_id, audio_sha)

        state = {
            "online": False,
            "health_calls": 0,
            "poll_calls": 0,
            "deleted": False,
            "submitted_multipart": False,
            "auth_ok": True,
        }
        lock = threading.Lock()

        def handler(request: httpx.Request) -> httpx.Response:
            with lock:
                if request.headers.get("authorization") != "Bearer test-key-xyz":
                    state["auth_ok"] = False
                    return httpx.Response(401, text="Unauthorized")

                if request.method == "GET" and request.url.path == "/v1/health":
                    state["health_calls"] += 1
                    if not state["online"]:
                        raise httpx.ConnectError("GCP GPU VM powered off")
                    return httpx.Response(
                        200,
                        json={
                            "ok": True,
                            "version": "1.0.0",
                            "gpu": {"available": True, "name": "NVIDIA L4", "vramTotalMB": 23034, "vramUsedMB": 4096},
                            "queue": {"running": 0, "queued": 0, "maxQueue": 16},
                        },
                    )

                if request.method == "HEAD" and request.url.path == f"/v1/blobs/{audio_sha}":
                    return httpx.Response(404)

                if request.method == "POST" and request.url.path == "/v1/jobs":
                    ct = request.headers.get("content-type", "")
                    state["submitted_multipart"] = "multipart/form-data" in ct
                    return httpx.Response(202, json={"jobId": remote_job_id, "status": "queued", "pollAfterSec": 1})

                if request.method == "GET" and request.url.path == f"/v1/jobs/{remote_job_id}":
                    state["poll_calls"] += 1
                    # Simulate 2 transient WAN blips (must be tolerated without failing job!)
                    if state["poll_calls"] in (2, 3):
                        raise httpx.ReadTimeout("Simulated transient WAN blip")
                    if state["poll_calls"] == 1:
                        return httpx.Response(
                            200,
                            json={
                                "jobId": remote_job_id,
                                "songId": song_id,
                                "status": "running",
                                "progress": 42.0,
                                "step": "transcribe",
                                "label": "转写分轨: vocals",
                                "elapsedSec": 6.5,
                                "resultReady": False,
                            },
                        )
                    return httpx.Response(
                        200,
                        json={
                            "jobId": remote_job_id,
                            "songId": song_id,
                            "status": "done",
                            "progress": 100.0,
                            "step": "done",
                            "label": "完成",
                            "elapsedSec": 12.3,
                            "resultReady": True,
                            "bundleBytes": len(bundle_bytes),
                            "bundleSha256": bundle_sha,
                        },
                    )

                if request.method == "GET" and request.url.path == f"/v1/jobs/{remote_job_id}/result":
                    return httpx.Response(
                        200,
                        headers={"Content-Length": str(len(bundle_bytes)), "X-Bundle-SHA256": bundle_sha},
                        content=bundle_bytes,
                    )

                if request.method == "DELETE" and request.url.path == f"/v1/jobs/{remote_job_id}":
                    state["deleted"] = True
                    return httpx.Response(204)

                return httpx.Response(404)

        client = RemoteGpuClient(
            "https://gpu.example.com",
            api_key="test-key-xyz",
            transport=httpx.MockTransport(handler),
            retry_delays=(0.01, 0.01),
        )
        sched = JobScheduler(
            broadcaster=JobBroadcaster(),
            data_dir=self.data_dir,
            gpu_client=client,
            gpu_mode="remote",
            health_backoff=(0.03, 0.05, 0.08),
            poll_interval_sec=0.02,
            max_poll_errors=5,
        )
        try:
            sched.start()
            # Wait for at least 2 failed health probes while offline
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline and state["health_calls"] < 2:
                time.sleep(0.02)

            self.assertGreaterEqual(state["health_calls"], 2)
            self.assertFalse(sched.gpu_online)
            self.assertFalse(sched.worker_alive)
            self.assertEqual(sched.gpu_mode, "remote")

            # Queued job MUST still be queued (never failed while GPU VM is offline)
            with db.connect(self.db_path) as conn:
                jrow = conn.execute("SELECT status, error FROM job WHERE song_id = ?", (song_id,)).fetchone()
                self.assertEqual(jrow["status"], "queued")
                self.assertIsNone(jrow["error"])

            # Flip remote GPU online -> scheduler must auto-resume and complete the song!
            with lock:
                state["online"] = True
            sched.notify()

            deadline = time.monotonic() + 10.0
            final_status = ""
            while time.monotonic() < deadline:
                with db.connect(self.db_path) as conn:
                    jrow = conn.execute("SELECT status, remote_job_id FROM job WHERE song_id = ?", (song_id,)).fetchone()
                    final_status = jrow["status"]
                    if final_status in ("done", "failed"):
                        break
                time.sleep(0.05)

            self.assertEqual(final_status, "done")
            self.assertTrue(state["auth_ok"])
            self.assertTrue(state["submitted_multipart"])
            self.assertTrue(state["deleted"])
            self.assertTrue(sched.gpu_online)
            self.assertIn("NVIDIA L4", sched.gpu_detail or "")

            with db.connect(self.db_path) as conn:
                srow = conn.execute("SELECT status, has_score, has_midi, has_mix FROM song WHERE id = ?", (song_id,)).fetchone()
                self.assertEqual(srow["status"], "full_ready")
                self.assertEqual(srow["has_score"], 1)
                self.assertEqual(srow["has_midi"], 1)
                self.assertEqual(srow["has_mix"], 1)

            self.assertTrue((sdir / "derived" / "score.json").is_file())
            self.assertTrue((sdir / "derived" / "score.musicxml").is_file())
            self.assertTrue((sdir / "analysis" / "melody_match.json").is_file())
            self.assertTrue((sdir / "analysis" / "stem_peaks.json").is_file())
            self.assertTrue((sdir / "mix" / "lead.mp3").is_file())
            self.assertTrue((sdir / "mix" / "backing.mp3").is_file())
        finally:
            sched.stop()
            client.close()

    def test_restart_reattaches_to_in_flight_remote_job_id_without_resubmit(self) -> None:
        song_id = "song-reattach"
        remote_job_id = "gj_inflight_999"
        self._insert_song_and_job(song_id, job_status="running", remote_job_id=remote_job_id)

        sdir = config.song_dir(song_id, self.data_dir)
        (sdir / "audio").mkdir(parents=True, exist_ok=True)
        orig_mp3 = sdir / "audio" / "original.mp3"
        orig_mp3.write_bytes(self.audio_file.read_bytes())
        audio_sha = compute_file_sha256(orig_mp3)

        bundle_bytes, bundle_sha = _build_valid_result_bundle(song_id, remote_job_id, audio_sha)
        post_calls = 0
        deleted = False

        def handler(request: httpx.Request) -> httpx.Response:
            nonlocal post_calls, deleted
            if request.method == "GET" and request.url.path == "/v1/health":
                return httpx.Response(200, json={"ok": True, "gpu": {"name": "NVIDIA T4"}})
            if request.method == "POST" and request.url.path == "/v1/jobs":
                post_calls += 1
                return httpx.Response(500, text="Should NOT re-submit when reattaching!")
            if request.method == "GET" and request.url.path == f"/v1/jobs/{remote_job_id}":
                return httpx.Response(
                    200,
                    json={
                        "jobId": remote_job_id,
                        "songId": song_id,
                        "status": "done",
                        "progress": 100.0,
                        "elapsedSec": 9.1,
                        "resultReady": True,
                        "bundleSha256": bundle_sha,
                    },
                )
            if request.method == "GET" and request.url.path == f"/v1/jobs/{remote_job_id}/result":
                return httpx.Response(
                    200,
                    headers={"Content-Length": str(len(bundle_bytes)), "X-Bundle-SHA256": bundle_sha},
                    content=bundle_bytes,
                )
            if request.method == "DELETE" and request.url.path == f"/v1/jobs/{remote_job_id}":
                deleted = True
                return httpx.Response(204)
            return httpx.Response(404)

        client = RemoteGpuClient("https://gpu.example.com", transport=httpx.MockTransport(handler))
        sched = JobScheduler(
            broadcaster=JobBroadcaster(),
            data_dir=self.data_dir,
            gpu_client=client,
            gpu_mode="remote",
            health_backoff=(0.02,),
            poll_interval_sec=0.02,
        )
        try:
            sched.start()
            deadline = time.monotonic() + 10.0
            final_status = ""
            while time.monotonic() < deadline:
                with db.connect(self.db_path) as conn:
                    row = conn.execute("SELECT status FROM job WHERE song_id = ?", (song_id,)).fetchone()
                    final_status = row["status"]
                    if final_status in ("done", "failed"):
                        break
                time.sleep(0.05)

            self.assertEqual(final_status, "done")
            self.assertEqual(post_calls, 0)
            self.assertTrue(deleted)
            with db.connect(self.db_path) as conn:
                srow = conn.execute("SELECT status FROM song WHERE id = ?", (song_id,)).fetchone()
                self.assertEqual(srow["status"], "full_ready")
        finally:
            sched.stop()
            client.close()

    def test_webhook_endpoint_signature_enforcement(self) -> None:
        config.GPU_MODE = "disabled"
        config.GPU_WEBHOOK_SECRET = "top-secret-hmac"

        from backend.app import app

        body = json.dumps({"jobId": "gj_hook_1", "status": "done"}).encode("utf-8")
        good_sig = "sha256=" + hmac.new(b"top-secret-hmac", body, hashlib.sha256).hexdigest()

        with TestClient(app) as client:
            r_bad = client.post(
                "/api/internal/gpu-webhook",
                content=body,
                headers={"Content-Type": "application/json", "X-Legato-Signature": "sha256=bad"},
            )
            self.assertEqual(r_bad.status_code, 401)

            r_ok = client.post(
                "/api/internal/gpu-webhook",
                content=body,
                headers={"Content-Type": "application/json", "X-Legato-Signature": good_sig},
            )
            self.assertEqual(r_ok.status_code, 200)
            self.assertTrue(r_ok.json()["ok"])


if __name__ == "__main__":
    unittest.main()
