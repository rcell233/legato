"""Content-addressable blob cache, job state persistence, ZIP bundle builder, and TTL garbage collector."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import threading
import time
import zipfile
from pathlib import Path
from typing import Any, AsyncIterable, Iterable, Mapping, Sequence

from .audio_io import write_json_atomic

_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_JOB_ID_RE = re.compile(r"^[A-Za-z0-9_-]{3,80}$")

CHUNK_SIZE = 256 * 1024


class StorageError(Exception):
    """Base storage error."""


class InvalidIdentifierError(StorageError):
    """Raised when a SHA-256 hash or job ID is malformed."""


class PayloadTooLargeError(StorageError):
    """Raised when an uploaded blob exceeds GPU_MAX_UPLOAD_MB."""


class ChecksumMismatchError(StorageError):
    """Raised when uploaded content does not match the declared SHA-256."""


def normalize_sha256(value: str) -> str:
    cleaned = (value or "").strip().lower()
    if not _SHA256_RE.fullmatch(cleaned):
        raise InvalidIdentifierError(f"Invalid SHA-256 hex digest: {value!r}")
    return cleaned


def is_valid_sha256(value: str | None) -> bool:
    return bool(value and _SHA256_RE.fullmatch(value.strip().lower()))


def validate_job_id(job_id: str) -> str:
    cleaned = (job_id or "").strip()
    if not _JOB_ID_RE.fullmatch(cleaned):
        raise InvalidIdentifierError(f"Invalid job ID: {job_id!r}")
    return cleaned


def _validate_rel_posix_path(relpath: str) -> str:
    """Validate safe relative archive member path (prevents zip-slip / absolute paths)."""
    norm = relpath.replace("\\", "/").strip()
    if not norm or norm.startswith("/") or norm.startswith("../") or "/../" in norm or norm == "..":
        raise ValueError(f"Unsafe archive relative path: {relpath!r}")
    parts = [p for p in norm.split("/") if p not in ("", ".")]
    if not parts or any(p == ".." for p in parts):
        raise ValueError(f"Unsafe archive relative path: {relpath!r}")
    return "/".join(parts)


def sha256_file(path: Path) -> tuple[int, str]:
    """Compute (byte_size, hex_sha256) of a file streaming in chunks."""
    h = hashlib.sha256()
    total = 0
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(CHUNK_SIZE)
            if not chunk:
                break
            total += len(chunk)
            h.update(chunk)
    return total, h.hexdigest()


class StorageManager:
    """Manages blobs/, jobs/, and idempotency/ under GPU_STORAGE_DIR."""

    def __init__(self, storage_dir: Path | str) -> None:
        self.root = Path(storage_dir).resolve()
        self.blobs_dir = self.root / "blobs"
        self.jobs_dir = self.root / "jobs"
        self.idempotency_dir = self.root / "idempotency"
        self._lock = threading.Lock()
        self.ensure_dirs()

    def ensure_dirs(self) -> None:
        self.blobs_dir.mkdir(parents=True, exist_ok=True)
        self.jobs_dir.mkdir(parents=True, exist_ok=True)
        self.idempotency_dir.mkdir(parents=True, exist_ok=True)

    # ------------------------------------------------------------------
    # Content-addressable audio blobs
    # ------------------------------------------------------------------

    def blob_path(self, sha256: str) -> Path:
        digest = normalize_sha256(sha256)
        return self.blobs_dir / digest

    def has_blob(self, sha256: str, touch: bool = True) -> int | None:
        """Return cached blob byte size if present, optionally refreshing mtime TTL."""
        path = self.blob_path(sha256)
        if not path.is_file():
            return None
        try:
            st = path.stat()
            if st.st_size <= 0:
                return None
            if touch:
                try:
                    os.utime(path, None)
                except OSError:
                    pass
            return int(st.st_size)
        except OSError:
            return None

    def _finalize_blob_temp(
        self,
        tmp_path: Path,
        computed_sha: str,
        total_bytes: int,
        expected_sha256: str | None,
    ) -> tuple[str, int, Path, bool]:
        if total_bytes <= 0:
            tmp_path.unlink(missing_ok=True)
            raise ValueError("Empty audio upload")
        if expected_sha256:
            exp = normalize_sha256(expected_sha256)
            if computed_sha != exp:
                tmp_path.unlink(missing_ok=True)
                raise ChecksumMismatchError(
                    f"SHA-256 mismatch: expected {exp}, got {computed_sha}"
                )

        dst = self.blobs_dir / computed_sha
        existed = dst.is_file() and dst.stat().st_size == total_bytes
        if existed:
            tmp_path.unlink(missing_ok=True)
            try:
                os.utime(dst, None)
            except OSError:
                pass
            return computed_sha, total_bytes, dst, True

        os.replace(tmp_path, dst)
        return computed_sha, total_bytes, dst, False

    def save_blob_from_chunks(
        self,
        chunks: Iterable[bytes],
        expected_sha256: str | None = None,
        max_bytes: int = 120 * 1024 * 1024,
    ) -> tuple[str, int, Path, bool]:
        """Synchronously stream chunks to disk, verify SHA-256, and atomically commit to blobs/."""
        if expected_sha256:
            normalize_sha256(expected_sha256)
        self.blobs_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = self.blobs_dir / f".upload.{os.getpid()}.{threading.get_ident()}.{time.time_ns()}.tmp"
        h = hashlib.sha256()
        total = 0
        try:
            with tmp_path.open("wb") as fh:
                for chunk in chunks:
                    if not chunk:
                        continue
                    total += len(chunk)
                    if total > max_bytes:
                        raise PayloadTooLargeError(
                            f"Upload exceeds limit of {max_bytes // (1024 * 1024)} MB"
                        )
                    h.update(chunk)
                    fh.write(chunk)
            return self._finalize_blob_temp(tmp_path, h.hexdigest(), total, expected_sha256)
        except Exception:
            tmp_path.unlink(missing_ok=True)
            raise

    async def save_blob_from_async_chunks(
        self,
        chunks: AsyncIterable[bytes],
        expected_sha256: str | None = None,
        max_bytes: int = 120 * 1024 * 1024,
    ) -> tuple[str, int, Path, bool]:
        """Asynchronously stream chunks to disk, verify SHA-256, and atomically commit to blobs/."""
        if expected_sha256:
            normalize_sha256(expected_sha256)
        self.blobs_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = self.blobs_dir / f".upload.{os.getpid()}.{threading.get_ident()}.{time.time_ns()}.tmp"
        h = hashlib.sha256()
        total = 0
        try:
            with tmp_path.open("wb") as fh:
                async for chunk in chunks:
                    if not chunk:
                        continue
                    total += len(chunk)
                    if total > max_bytes:
                        raise PayloadTooLargeError(
                            f"Upload exceeds limit of {max_bytes // (1024 * 1024)} MB"
                        )
                    h.update(chunk)
                    fh.write(chunk)
            return self._finalize_blob_temp(tmp_path, h.hexdigest(), total, expected_sha256)
        except Exception:
            tmp_path.unlink(missing_ok=True)
            raise

    # ------------------------------------------------------------------
    # Job metadata & work directories
    # ------------------------------------------------------------------

    def job_dir(self, job_id: str) -> Path:
        jid = validate_job_id(job_id)
        return self.jobs_dir / jid

    def job_meta_path(self, job_id: str) -> Path:
        return self.job_dir(job_id) / "meta.json"

    def job_bundle_path(self, job_id: str) -> Path:
        return self.job_dir(job_id) / "bundle.zip"

    def job_work_dir(self, job_id: str) -> Path:
        d = self.job_dir(job_id) / "work"
        d.mkdir(parents=True, exist_ok=True)
        return d

    def save_job_meta(self, meta: Mapping[str, Any]) -> None:
        jid = validate_job_id(str(meta["jobId"]))
        write_json_atomic(self.job_meta_path(jid), dict(meta))

    def load_job_meta(self, job_id: str) -> dict[str, Any] | None:
        path = self.job_meta_path(job_id)
        if not path.is_file():
            return None
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else None
        except Exception:
            return None

    def list_job_metas(self) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        if not self.jobs_dir.is_dir():
            return out
        for child in sorted(self.jobs_dir.iterdir()):
            if not child.is_dir():
                continue
            meta_file = child / "meta.json"
            if not meta_file.is_file():
                continue
            try:
                data = json.loads(meta_file.read_text(encoding="utf-8"))
                if isinstance(data, dict) and data.get("jobId"):
                    out.append(data)
            except Exception:
                continue
        return out

    def delete_job_files(self, job_id: str) -> None:
        jdir = self.job_dir(job_id)
        if jdir.exists():
            shutil.rmtree(jdir, ignore_errors=True)
        self.remove_idempotency_for_job(job_id)

    # ------------------------------------------------------------------
    # Idempotency-Key index
    # ------------------------------------------------------------------

    def _idempotency_path(self, key: str) -> Path:
        digest = hashlib.sha256(key.encode("utf-8")).hexdigest()
        return self.idempotency_dir / f"{digest}.json"

    def lookup_idempotency(self, key: str) -> dict[str, Any] | None:
        path = self._idempotency_path(key)
        if not path.is_file():
            return None
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else None
        except Exception:
            return None

    def register_idempotency(self, key: str, job_id: str, fingerprint: str) -> None:
        payload = {
            "key": key,
            "jobId": job_id,
            "fingerprint": fingerprint,
            "updatedAt": int(time.time()),
        }
        write_json_atomic(self._idempotency_path(key), payload)

    def remove_idempotency_for_job(self, job_id: str) -> None:
        if not self.idempotency_dir.is_dir():
            return
        with self._lock:
            for item in list(self.idempotency_dir.glob("*.json")):
                try:
                    data = json.loads(item.read_text(encoding="utf-8"))
                    if isinstance(data, dict) and data.get("jobId") == job_id:
                        item.unlink(missing_ok=True)
                except Exception:
                    continue

    # ------------------------------------------------------------------
    # ZIP result bundle builder
    # ------------------------------------------------------------------

    def build_result_bundle(
        self,
        job_id: str,
        song_id: str,
        audio_sha256: str,
        work_dir: Path,
        elapsed_sec: float,
        melody_source: str,
        mix: Mapping[str, Any],
        models: Mapping[str, Any],
        rel_files: Sequence[str],
    ) -> tuple[Path, int, str]:
        """Package inference outputs into an atomic ZIP bundle with manifest.json.

        Uses ZIP_STORED for .mp3 files (already compressed) and ZIP_DEFLATED for .json/.mid.
        Returns (bundle_path, bundle_bytes, bundle_sha256).
        """
        jid = validate_job_id(job_id)
        bundle_path = self.job_bundle_path(jid)
        bundle_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_zip = bundle_path.with_name(f"bundle.{os.getpid()}.{threading.get_ident()}.tmp.zip")

        work_root = work_dir.resolve()
        validated_entries: list[tuple[str, Path]] = []
        files_manifest: dict[str, dict[str, Any]] = {}

        for raw_rel in rel_files:
            rel = _validate_rel_posix_path(raw_rel)
            abs_path = (work_root / rel).resolve()
            if work_root not in abs_path.parents:
                raise ValueError(f"Bundle file escapes work_dir: {rel}")
            if not abs_path.is_file():
                raise FileNotFoundError(f"Expected artifact missing for bundle: {rel}")
            fbytes, fsha = sha256_file(abs_path)
            files_manifest[rel] = {"bytes": fbytes, "sha256": fsha}
            validated_entries.append((rel, abs_path))

        manifest = {
            "schemaVersion": 1,
            "jobId": jid,
            "songId": song_id,
            "audioSha256": audio_sha256,
            "elapsedSec": round(float(elapsed_sec), 3),
            "melodySource": melody_source,
            "mix": {
                "leadStems": list(mix.get("leadStems") or []),
                "backingStems": list(mix.get("backingStems") or []),
            },
            "models": dict(models),
            "files": files_manifest,
        }
        manifest_bytes = json.dumps(manifest, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

        try:
            with zipfile.ZipFile(tmp_zip, mode="w", allowZip64=True) as zf:
                zf.writestr(
                    zipfile.ZipInfo("manifest.json"),
                    manifest_bytes,
                    compress_type=zipfile.ZIP_DEFLATED,
                )
                for rel, abs_path in validated_entries:
                    compress = (
                        zipfile.ZIP_STORED
                        if rel.lower().endswith(".mp3")
                        else zipfile.ZIP_DEFLATED
                    )
                    zf.write(abs_path, arcname=rel, compress_type=compress)
            os.replace(tmp_zip, bundle_path)
        except Exception:
            tmp_zip.unlink(missing_ok=True)
            raise

        bundle_bytes, bundle_sha = sha256_file(bundle_path)
        return bundle_path, bundle_bytes, bundle_sha

    # ------------------------------------------------------------------
    # TTL Garbage Collection & Disk stats
    # ------------------------------------------------------------------

    def gc_expired(
        self,
        blob_ttl_sec: int,
        result_ttl_sec: int,
        active_job_ids: set[str] | None = None,
        active_blob_shas: set[str] | None = None,
    ) -> dict[str, int]:
        """Remove expired cached audio blobs and uncollected finished job bundles."""
        now = time.time()
        keep_jobs = active_job_ids or set()
        keep_blobs = active_blob_shas or set()
        blobs_removed = 0
        jobs_removed = 0

        if self.blobs_dir.is_dir():
            for p in list(self.blobs_dir.iterdir()):
                if not p.is_file():
                    continue
                if p.name.startswith("."):
                    # Stale temp upload older than 1 hour
                    try:
                        if now - p.stat().st_mtime > 3600:
                            p.unlink(missing_ok=True)
                    except OSError:
                        pass
                    continue
                if p.name in keep_blobs:
                    continue
                try:
                    age = now - p.stat().st_mtime
                    if age > blob_ttl_sec:
                        p.unlink(missing_ok=True)
                        blobs_removed += 1
                except OSError:
                    continue

        if self.jobs_dir.is_dir():
            for jdir in list(self.jobs_dir.iterdir()):
                if not jdir.is_dir():
                    continue
                jid = jdir.name
                if jid in keep_jobs:
                    continue
                meta = self.load_job_meta(jid)
                if meta and meta.get("status") in ("queued", "running"):
                    continue
                ref_ts = None
                if meta:
                    ref_ts = meta.get("finishedAt") or meta.get("createdAt")
                if ref_ts is None:
                    try:
                        ref_ts = jdir.stat().st_mtime
                    except OSError:
                        ref_ts = now
                if now - float(ref_ts) > result_ttl_sec:
                    self.delete_job_files(jid)
                    jobs_removed += 1

        return {"blobsRemoved": blobs_removed, "jobsRemoved": jobs_removed}

    def disk_free_gb(self) -> float:
        try:
            usage = shutil.disk_usage(self.root)
            return round(usage.free / (1024 ** 3), 2)
        except OSError:
            return 0.0
