"""Pure-CPU integration & unit tests for gpu_service (GPU_MOCK_MODE=1, zero torch/ffmpeg required)."""

from __future__ import annotations

import hashlib
import io
import json
import os
import struct
import tempfile
import time
import unittest
import wave
import zipfile
from pathlib import Path

from fastapi.testclient import TestClient

from gpu_service.app import create_app
from gpu_service.auth import sign_webhook_payload, verify_webhook_signature
from gpu_service.config import GpuServiceConfig
from gpu_service.premix import (
    STEM_NAMES,
    compute_stem_peaks,
    detect_melody_source,
    select_lead_and_backing_stems,
)
from gpu_service.storage import StorageManager


def _make_wav_file(path: Path, freq_hz: float = 440.0, duration_sec: float = 0.5, sr: int = 8000) -> None:
    """Create a tiny valid PCM16 mono WAV file using stdlib wave only."""
    import math

    n_samples = int(duration_sec * sr)
    frames = bytearray()
    for i in range(n_samples):
        val = int(16000 * math.sin(2.0 * math.pi * freq_hz * i / sr))
        frames.extend(struct.pack("<h", val))
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(bytes(frames))


class GpuServiceApiTest(unittest.TestCase):
    """End-to-end /v1 API contract tests running in pure-CPU GPU_MOCK_MODE=1."""

    API_KEY = "super-secret-legato-gpu-key"

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="legato_gpu_test_")
        self.storage_dir = Path(self._tmp.name) / "storage"
        self.cfg = GpuServiceConfig(
            api_key=self.API_KEY,
            allow_unauthenticated=False,
            storage_dir=self.storage_dir,
            max_queue=4,
            max_upload_mb=1,
            blob_ttl_sec=3600,
            result_ttl_sec=3600,
            gc_interval_sec=3600,
            webhook_secret="whsec_test_123",
            mock_mode=True,
        )
        self._prev_delay = os.environ.get("GPU_MOCK_DELAY_SEC")
        os.environ["GPU_MOCK_DELAY_SEC"] = "0.005"
        self.app = create_app(self.cfg)
        self._client_cm = TestClient(self.app)
        self.client = self._client_cm.__enter__()
        self.auth_bearer = {"Authorization": f"Bearer {self.API_KEY}"}
        self.auth_header = {"X-API-Key": self.API_KEY}

    def tearDown(self) -> None:
        self._client_cm.__exit__(None, None, None)
        if self._prev_delay is None:
            os.environ.pop("GPU_MOCK_DELAY_SEC", None)
        else:
            os.environ["GPU_MOCK_DELAY_SEC"] = self._prev_delay
        self._tmp.cleanup()

    def _poll_until_done(self, job_id: str, timeout_sec: float = 10.0) -> dict:
        deadline = time.monotonic() + timeout_sec
        last = {}
        while time.monotonic() < deadline:
            r = self.client.get(f"/v1/jobs/{job_id}", headers=self.auth_bearer)
            self.assertEqual(r.status_code, 200)
            last = r.json()
            if last["status"] in ("done", "failed", "cancelled"):
                return last
            time.sleep(0.02)
        self.fail(f"Job {job_id} did not finish within {timeout_sec}s; last={last}")

    # ------------------------------------------------------------------
    # 1. Auth & Health
    # ------------------------------------------------------------------

    def test_auth_enforcement_and_headers(self) -> None:
        # Unauthenticated liveness probe works
        r_live = self.client.get("/healthz")
        self.assertEqual(r_live.status_code, 200)
        self.assertEqual(r_live.json(), {"ok": True})

        # Missing key -> 401
        r_missing = self.client.get("/v1/health")
        self.assertEqual(r_missing.status_code, 401)

        # Wrong Bearer key -> 401
        r_wrong = self.client.get("/v1/health", headers={"Authorization": "Bearer wrong-key"})
        self.assertEqual(r_wrong.status_code, 401)

        # Wrong X-API-Key -> 401
        r_wrong_x = self.client.get("/v1/health", headers={"X-API-Key": "nope"})
        self.assertEqual(r_wrong_x.status_code, 401)

        # Valid Bearer -> 200
        r_ok = self.client.get("/v1/health", headers=self.auth_bearer)
        self.assertEqual(r_ok.status_code, 200)
        body = r_ok.json()
        self.assertTrue(body["ok"])
        self.assertIn("version", body)
        self.assertIn("gpu", body)
        self.assertIn("available", body["gpu"])
        self.assertIn("models", body)
        self.assertIn("scoreLoaded", body["models"])
        self.assertIn("stemsLoaded", body["models"])
        self.assertIn("queue", body)
        self.assertEqual(body["queue"]["maxQueue"], 4)
        self.assertIsInstance(body["diskFreeGB"], (int, float))

        # Valid X-API-Key -> 200
        r_ok_x = self.client.get("/v1/health", headers=self.auth_header)
        self.assertEqual(r_ok_x.status_code, 200)
        self.assertTrue(r_ok_x.json()["ok"])

    def test_fail_closed_when_api_key_empty_without_allow_flag(self) -> None:
        cfg_closed = GpuServiceConfig(
            api_key="",
            allow_unauthenticated=False,
            storage_dir=self.storage_dir / "closed",
            mock_mode=True,
        )
        with TestClient(create_app(cfg_closed)) as c:
            self.assertEqual(c.get("/v1/health").status_code, 401)

        cfg_open = GpuServiceConfig(
            api_key="",
            allow_unauthenticated=True,
            storage_dir=self.storage_dir / "open",
            mock_mode=True,
        )
        with TestClient(create_app(cfg_open)) as c:
            self.assertEqual(c.get("/v1/health").status_code, 200)

    def test_webhook_hmac_signing(self) -> None:
        raw = b'{"event":"job.done","jobId":"gj_123"}'
        sig = sign_webhook_payload(raw, "my-secret")
        self.assertTrue(sig.startswith("sha256="))
        self.assertTrue(verify_webhook_signature(raw, sig, "my-secret"))
        self.assertFalse(verify_webhook_signature(raw, sig, "wrong-secret"))
        self.assertFalse(verify_webhook_signature(raw + b"x", sig, "my-secret"))

    # ------------------------------------------------------------------
    # 2. Content-Addressable Blob Dedup (HEAD & PUT)
    # ------------------------------------------------------------------

    def test_blob_head_put_dedup_and_validation(self) -> None:
        payload = b"ID3" + (b"\xAA\xBB\xCC\xDD" * 512)
        sha = hashlib.sha256(payload).hexdigest()

        # HEAD miss -> 404
        r_miss = self.client.head(f"/v1/blobs/{sha}", headers=self.auth_bearer)
        self.assertEqual(r_miss.status_code, 404)

        # Invalid SHA -> 400
        self.assertEqual(self.client.head("/v1/blobs/not-a-sha", headers=self.auth_bearer).status_code, 400)

        # PUT with mismatched SHA -> 400
        wrong_sha = "0" * 64
        r_bad = self.client.put(
            f"/v1/blobs/{wrong_sha}",
            content=payload,
            headers={**self.auth_bearer, "Content-Type": "audio/mpeg"},
        )
        self.assertEqual(r_bad.status_code, 400)

        # PUT valid -> 201 Created
        r_put = self.client.put(
            f"/v1/blobs/{sha}",
            content=payload,
            headers={
                **self.auth_bearer,
                "Content-Type": "audio/mpeg",
                "X-Content-SHA256": sha,
            },
        )
        self.assertEqual(r_put.status_code, 201)
        self.assertEqual(r_put.json()["sha256"], sha)
        self.assertEqual(r_put.json()["bytes"], len(payload))
        self.assertFalse(r_put.json()["existed"])
        self.assertEqual(r_put.headers.get("X-Blob-Bytes"), str(len(payload)))

        # Duplicate PUT -> 200 OK (existed=True)
        r_dup = self.client.put(
            f"/v1/blobs/{sha}",
            content=payload,
            headers={**self.auth_bearer, "Content-Type": "audio/mpeg"},
        )
        self.assertEqual(r_dup.status_code, 200)
        self.assertTrue(r_dup.json()["existed"])

        # HEAD hit -> 200 with X-Blob-Bytes
        r_hit = self.client.head(f"/v1/blobs/{sha}", headers=self.auth_bearer)
        self.assertEqual(r_hit.status_code, 200)
        self.assertEqual(r_hit.headers.get("X-Blob-Bytes"), str(len(payload)))

        # Oversize upload (> 1 MB configured in setUp) -> 413
        big_payload = b"\x00" * (1024 * 1024 + 64)
        big_sha = hashlib.sha256(big_payload).hexdigest()
        r_big = self.client.put(
            f"/v1/blobs/{big_sha}",
            content=big_payload,
            headers={**self.auth_bearer, "Content-Type": "audio/mpeg"},
        )
        self.assertEqual(r_big.status_code, 413)

    # ------------------------------------------------------------------
    # 3. Full Job Lifecycle: Multipart + Idempotency + Result Range + ZIP + DELETE
    # ------------------------------------------------------------------

    def test_multipart_job_result_range_zip_and_delete(self) -> None:
        audio_bytes = b"\xFF\xFB\xA0\x00" + (b"\x11\x22\x33\x44" * 1000)
        audio_sha = hashlib.sha256(audio_bytes).hexdigest()
        meta = {
            "songId": "omens-of-love",
            "audioSha256": audio_sha,
            "filename": "original.mp3",
            "stage": "full_pipeline",
            "options": {
                "mp3Bitrate": "160k",
                "peakBins": 60,
                "includeStems": False,
                "skipScore": False,
            },
        }
        idem_key = f"omens-of-love:{audio_sha}:full_pipeline:v1"

        r_create = self.client.post(
            "/v1/jobs",
            headers={**self.auth_bearer, "Idempotency-Key": idem_key},
            files={"audio": ("original.mp3", audio_bytes, "audio/mpeg")},
            data={"meta": json.dumps(meta)},
        )
        self.assertEqual(r_create.status_code, 202)
        created = r_create.json()
        job_id = created["jobId"]
        self.assertTrue(job_id.startswith("gj_"))
        self.assertIn(created["status"], ("queued", "running", "done"))
        self.assertEqual(created["pollAfterSec"], 2)

        # Duplicate request with same Idempotency-Key returns same jobId
        r_idem = self.client.post(
            "/v1/jobs",
            headers={**self.auth_bearer, "Idempotency-Key": idem_key},
            json=meta,
        )
        self.assertEqual(r_idem.status_code, 202)
        self.assertEqual(r_idem.json()["jobId"], job_id)

        # Conflicting request with same Idempotency-Key -> 409 Conflict
        meta_conflict = {**meta, "songId": "different-song"}
        r_conflict = self.client.post(
            "/v1/jobs",
            headers={**self.auth_bearer, "Idempotency-Key": idem_key},
            json=meta_conflict,
        )
        self.assertEqual(r_conflict.status_code, 409)

        # Poll until done
        status = self._poll_until_done(job_id)
        self.assertEqual(status["status"], "done")
        self.assertTrue(status["resultReady"])
        self.assertEqual(status["songId"], "omens-of-love")
        self.assertEqual(status["progress"], 100.0)
        self.assertIsNone(status["error"])
        self.assertGreater(status["bundleBytes"], 0)
        self.assertEqual(len(status["bundleSha256"]), 64)

        # Full result download
        r_zip = self.client.get(f"/v1/jobs/{job_id}/result", headers=self.auth_bearer)
        self.assertEqual(r_zip.status_code, 200)
        self.assertEqual(r_zip.headers.get("Accept-Ranges"), "bytes")
        self.assertEqual(r_zip.headers.get("X-Bundle-SHA256"), status["bundleSha256"])
        self.assertIn("ETag", r_zip.headers)
        self.assertEqual(int(r_zip.headers["Content-Length"]), status["bundleBytes"])

        zip_bytes = r_zip.content
        self.assertEqual(len(zip_bytes), status["bundleBytes"])
        self.assertEqual(hashlib.sha256(zip_bytes).hexdigest(), status["bundleSha256"])

        # Range request: bytes=0-63 -> 206 Partial Content
        r_part = self.client.get(
            f"/v1/jobs/{job_id}/result",
            headers={**self.auth_bearer, "Range": "bytes=0-63"},
        )
        self.assertEqual(r_part.status_code, 206)
        self.assertEqual(r_part.headers.get("Content-Range"), f"bytes 0-63/{len(zip_bytes)}")
        self.assertEqual(int(r_part.headers["Content-Length"]), 64)
        self.assertEqual(r_part.content, zip_bytes[:64])

        # Unsatisfiable Range -> 416
        r_bad_range = self.client.get(
            f"/v1/jobs/{job_id}/result",
            headers={**self.auth_bearer, "Range": f"bytes={len(zip_bytes) + 100}-"},
        )
        self.assertEqual(r_bad_range.status_code, 416)

        # Inspect ZIP contents, compression types, manifest & per-file SHA-256s
        with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
            names = set(zf.namelist())
            expected_members = {
                "manifest.json",
                "analysis/sheetsage.json",
                "analysis/tsumugi.mid",
                "analysis/stem_peaks.json",
                "mix/lead.mp3",
                "mix/backing.mp3",
            }
            self.assertEqual(names, expected_members)

            manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
            self.assertEqual(manifest["schemaVersion"], 1)
            self.assertEqual(manifest["jobId"], job_id)
            self.assertEqual(manifest["songId"], "omens-of-love")
            self.assertEqual(manifest["audioSha256"], audio_sha)
            self.assertIn(manifest["melodySource"], ("vocal", "inst", "mixed"))
            self.assertTrue(manifest["mix"]["leadStems"])
            self.assertTrue(manifest["mix"]["backingStems"])
            self.assertIn("sheetsage", manifest["models"])

            for rel, meta_entry in manifest["files"].items():
                info = zf.getinfo(rel)
                raw = zf.read(rel)
                self.assertEqual(len(raw), meta_entry["bytes"])
                self.assertEqual(hashlib.sha256(raw).hexdigest(), meta_entry["sha256"])
                if rel.endswith(".mp3"):
                    self.assertEqual(info.compress_type, zipfile.ZIP_STORED)
                else:
                    self.assertEqual(info.compress_type, zipfile.ZIP_DEFLATED)

            # Verify sheetsage.json & stem_peaks.json validity
            ss = json.loads(zf.read("analysis/sheetsage.json").decode("utf-8"))
            self.assertGreater(len(ss["beats"]), 0)
            self.assertGreater(len(ss["melody"]), 0)
            peaks = json.loads(zf.read("analysis/stem_peaks.json").decode("utf-8"))
            self.assertEqual(set(peaks.keys()), set(STEM_NAMES))
            self.assertEqual(len(peaks["vocals"]), 60)

            # Verify MIDI header magic
            midi_bytes = zf.read("analysis/tsumugi.mid")
            self.assertTrue(midi_bytes.startswith(b"MThd"))

        # DELETE finished job -> 204 No Content & cleanup verified
        r_del = self.client.delete(f"/v1/jobs/{job_id}", headers=self.auth_bearer)
        self.assertEqual(r_del.status_code, 204)
        self.assertEqual(
            self.client.get(f"/v1/jobs/{job_id}", headers=self.auth_bearer).status_code,
            404,
        )
        self.assertFalse((self.storage_dir / "jobs" / job_id).exists())

    # ------------------------------------------------------------------
    # 4. JSON Job (Cached Blob) + includeStems=True + Cancel + Queue Full
    # ------------------------------------------------------------------

    def test_json_job_with_cached_blob_and_include_stems(self) -> None:
        audio = b"MOCK_MP3_PAYLOAD_FOR_JSON_JOB" * 100
        sha = hashlib.sha256(audio).hexdigest()

        # Missing blob -> 404
        r_missing = self.client.post(
            "/v1/jobs",
            headers=self.auth_bearer,
            json={"songId": "cached-song", "audioSha256": sha},
        )
        self.assertEqual(r_missing.status_code, 404)

        # Upload blob via PUT
        self.assertEqual(
            self.client.put(
                f"/v1/blobs/{sha}",
                content=audio,
                headers={**self.auth_bearer, "Content-Type": "audio/mpeg"},
            ).status_code,
            201,
        )

        # Submit JSON job requesting includeStems=True
        r_job = self.client.post(
            "/v1/jobs",
            headers=self.auth_header,
            json={
                "songId": "cached-song",
                "audioSha256": sha,
                "filename": "original.mp3",
                "stage": "full_pipeline",
                "options": {"includeStems": True, "peakBins": 30},
            },
        )
        self.assertEqual(r_job.status_code, 202)
        job_id = r_job.json()["jobId"]

        done = self._poll_until_done(job_id)
        self.assertEqual(done["status"], "done")

        r_zip = self.client.get(f"/v1/jobs/{job_id}/result", headers=self.auth_bearer)
        self.assertEqual(r_zip.status_code, 200)
        with zipfile.ZipFile(io.BytesIO(r_zip.content), "r") as zf:
            names = set(zf.namelist())
            for stem in STEM_NAMES:
                self.assertIn(f"stems/{stem}.mp3", names)
                self.assertEqual(zf.getinfo(f"stems/{stem}.mp3").compress_type, zipfile.ZIP_STORED)

    def test_cancel_and_queue_full(self) -> None:
        os.environ["GPU_MOCK_DELAY_SEC"] = "0.25"
        audio = b"SLOW_MOCK_AUDIO" * 100
        sha = hashlib.sha256(audio).hexdigest()
        self.client.put(f"/v1/blobs/{sha}", content=audio, headers=self.auth_bearer)

        # Fill running + max_queue (4) slots -> next request gets 429
        job_ids: list[str] = []
        got_429 = False
        for i in range(8):
            r = self.client.post(
                "/v1/jobs",
                headers=self.auth_bearer,
                json={"songId": f"song-{i}", "audioSha256": sha},
            )
            if r.status_code == 429:
                got_429 = True
                self.assertIn("Retry-After", r.headers)
                break
            self.assertEqual(r.status_code, 202)
            job_ids.append(r.json()["jobId"])

        self.assertTrue(got_429, "Expected 429 Too Many Requests when queue is saturated")

        # Cancel last queued job -> 200 OK with status=cancelled
        target_id = job_ids[-1]
        r_cancel = self.client.delete(f"/v1/jobs/{target_id}", headers=self.auth_bearer)
        self.assertEqual(r_cancel.status_code, 200)
        self.assertEqual(r_cancel.json()["status"], "cancelled")

        # Second DELETE on cancelled job -> 204 No Content
        r_del = self.client.delete(f"/v1/jobs/{target_id}", headers=self.auth_bearer)
        self.assertEqual(r_del.status_code, 204)

        # Cancel remaining jobs so tearDown is fast
        for jid in job_ids[:-1]:
            self.client.delete(f"/v1/jobs/{jid}", headers=self.auth_bearer)


class PremixAndStorageUnitTest(unittest.TestCase):
    """Pure-Python unit tests for premix.py helpers and storage TTL GC."""

    def test_detect_melody_source_and_stem_selection(self) -> None:
        vocal_ss = {"melody": [{"track": 0, "pitch": 60, "start": 0.0, "end": 0.5}] * 10}
        inst_ss = {"melody": [{"track": 1, "pitch": 64, "start": 0.0, "end": 0.5}] * 10}
        mixed_ss = {
            "melody": [{"track": 0, "pitch": 60, "start": 0.0, "end": 0.5}] * 5
            + [{"track": 1, "pitch": 64, "start": 1.0, "end": 1.5}] * 5
        }

        self.assertEqual(detect_melody_source(vocal_ss), "vocal")
        self.assertEqual(detect_melody_source(inst_ss), "inst")
        self.assertEqual(detect_melody_source(mixed_ss), "mixed")
        self.assertEqual(detect_melody_source({"melody": []}), "inst")

        sel_vocal = select_lead_and_backing_stems(vocal_ss, None, STEM_NAMES)
        self.assertEqual(sel_vocal["leadStems"], ["vocals"])
        self.assertEqual(sel_vocal["backingStems"], ["bass", "drums", "guitar", "piano", "other"])

        sel_inst = select_lead_and_backing_stems(inst_ss, None, STEM_NAMES)
        self.assertEqual(sel_inst["leadStems"], ["other"])
        self.assertNotIn("other", sel_inst["backingStems"])
        self.assertEqual(len(sel_inst["backingStems"]), 5)

    def test_compute_stem_peaks_stdlib_wav(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            wav_map = {}
            for idx, name in enumerate(STEM_NAMES):
                p = Path(td) / f"{name}.wav"
                _make_wav_file(p, freq_hz=220.0 + idx * 55.0, duration_sec=0.4)
                wav_map[name] = p

            peaks = compute_stem_peaks(wav_map, bins=20)
            self.assertEqual(list(peaks.keys()), list(STEM_NAMES))
            for name, vals in peaks.items():
                self.assertEqual(len(vals), 20)
                self.assertGreater(max(vals), 0.5)
                self.assertLessEqual(max(vals), 1.0)
                self.assertGreaterEqual(min(vals), 0.0)

    def test_storage_ttl_gc(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            st = StorageManager(Path(td) / "store")
            sha, _n, bpath, _ex = st.save_blob_from_chunks([b"hello-world-blob"])
            # Backdate mtime by 2 hours
            old = time.time() - 7200
            os.utime(bpath, (old, old))

            st.save_job_meta(
                {
                    "jobId": "gj_expired_1",
                    "songId": "s1",
                    "status": "done",
                    "createdAt": int(old),
                    "finishedAt": int(old),
                }
            )
            st.save_job_meta(
                {
                    "jobId": "gj_active_1",
                    "songId": "s2",
                    "status": "running",
                    "createdAt": int(old),
                }
            )

            stats = st.gc_expired(
                blob_ttl_sec=3600,
                result_ttl_sec=3600,
                active_job_ids={"gj_active_1"},
            )
            self.assertEqual(stats["blobsRemoved"], 1)
            self.assertEqual(stats["jobsRemoved"], 1)
            self.assertIsNone(st.has_blob(sha))
            self.assertIsNone(st.load_job_meta("gj_expired_1"))
            self.assertIsNotNone(st.load_job_meta("gj_active_1"))


if __name__ == "__main__":
    unittest.main()
