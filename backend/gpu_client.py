"""WAN-optimized HTTP client for the standalone Remote GPU Inference Service (/v1 API)."""
from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import shutil
import stat
import threading
import time
import zipfile
from pathlib import Path, PurePosixPath
from typing import Any

import httpx

from backend import config

logger = logging.getLogger(__name__)

REQUIRED_BUNDLE_FILES: tuple[str, ...] = (
    "analysis/sheetsage.json",
    "analysis/tsumugi.mid",
    "analysis/stem_peaks.json",
    "mix/lead.mp3",
    "mix/backing.mp3",
)

_ALLOWED_TOP_DIRS = frozenset({"analysis", "mix", "stems"})

_AUDIO_MIME_TYPES: dict[str, str] = {
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".flac": "audio/flac",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".ogg": "audio/ogg",
    ".opus": "audio/opus",
}


class GpuClientError(Exception):
    """Base error raised by RemoteGpuClient."""


class GpuUnavailableError(GpuClientError):
    """Remote GPU service is unreachable, timed out, or returned transient 5xx."""


class GpuAuthError(GpuClientError):
    """Remote GPU service rejected credentials (HTTP 401/403)."""


class GpuRateLimitError(GpuUnavailableError):
    """Remote GPU service queue is full (HTTP 429)."""

    def __init__(self, message: str, retry_after: float | None = None) -> None:
        super().__init__(message)
        self.retry_after = retry_after


class GpuJobNotFoundError(GpuClientError):
    """Remote GPU job does not exist or has expired (HTTP 404)."""


class GpuBundleVerificationError(GpuClientError):
    """Result ZIP bundle failed integrity, manifest, or path safety verification."""


def compute_file_sha256(path: Path, chunk_size: int = 1024 * 1024) -> str:
    """Stream a file from disk and return its lowercase hex SHA-256 digest."""
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(chunk_size)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def build_idempotency_key(song_id: str, audio_sha256: str, stage: str = "full_pipeline") -> str:
    """Build deterministic idempotency key for POST /v1/jobs."""
    return f"{song_id}:{audio_sha256}:{stage}:v1"


def verify_webhook_signature(raw_body: bytes, signature_header: str | None, secret: str) -> bool:
    """Verify X-Legato-Signature: sha256=<hex> using constant-time comparison."""
    if not secret or not signature_header:
        return False
    sig = signature_header.strip()
    if sig.lower().startswith("sha256="):
        sig = sig[7:].strip()
    expected = hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(sig.lower(), expected.lower())


def _parse_retry_after(value: str | None) -> float | None:
    if not value:
        return None
    try:
        return max(0.0, float(value.strip()))
    except ValueError:
        return None


def _validate_bundle_relpath(raw_name: str) -> PurePosixPath:
    """Strictly validate a ZIP member path against zip-slip, absolute paths, and disallowed targets."""
    if not raw_name or "\x00" in raw_name:
        raise GpuBundleVerificationError(f"Invalid empty/null ZIP entry name: {raw_name!r}")
    if "\\" in raw_name:
        raise GpuBundleVerificationError(f"Backslash path rejected in ZIP bundle: {raw_name!r}")
    if raw_name.startswith("/"):
        raise GpuBundleVerificationError(f"Absolute path rejected in ZIP bundle: {raw_name!r}")

    p = PurePosixPath(raw_name)
    if p.is_absolute():
        raise GpuBundleVerificationError(f"Absolute path rejected in ZIP bundle: {raw_name!r}")

    parts = p.parts
    if not parts:
        raise GpuBundleVerificationError(f"Empty path parts in ZIP bundle: {raw_name!r}")

    for part in parts:
        if part in ("", ".", ".."):
            raise GpuBundleVerificationError(f"Path traversal segment rejected in ZIP bundle: {raw_name!r}")
        if ":" in part:
            raise GpuBundleVerificationError(f"Drive/colon path segment rejected in ZIP bundle: {raw_name!r}")

    norm = "/".join(parts)
    if norm == "manifest.json":
        return PurePosixPath(norm)
    if len(parts) == 2 and parts[0] in _ALLOWED_TOP_DIRS:
        return PurePosixPath(norm)

    raise GpuBundleVerificationError(f"Unexpected file path in ZIP bundle: {raw_name!r}")


def _is_zip_symlink(info: zipfile.ZipInfo) -> bool:
    mode = info.external_attr >> 16
    return bool(mode and stat.S_ISLNK(mode))


def _atomic_write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    try:
        tmp.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        os.replace(tmp, path)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


class RemoteGpuClient:
    """HTTP client implementing Legato's WAN-optimized Remote GPU /v1 protocol."""

    def __init__(
        self,
        base_url: str,
        api_key: str = "",
        *,
        transport: httpx.BaseTransport | None = None,
        retry_delays: tuple[float, ...] = (2.0, 6.0, 15.0),
        health_timeout: httpx.Timeout | None = None,
        submit_timeout: httpx.Timeout | None = None,
        poll_timeout: httpx.Timeout | None = None,
        download_timeout: httpx.Timeout | None = None,
    ) -> None:
        self.base_url = base_url.strip().rstrip("/")
        if not self.base_url:
            raise ValueError("RemoteGpuClient requires a non-empty base_url")
        self.api_key = api_key.strip()
        self.retry_delays = retry_delays
        self.health_timeout = health_timeout or httpx.Timeout(
            connect=3.0, read=60.0 if config.GPU_ON_DEMAND else 5.0, write=5.0, pool=5.0
        )
        self.submit_timeout = submit_timeout or httpx.Timeout(connect=10.0, write=120.0, read=30.0, pool=10.0)
        self.poll_timeout = poll_timeout or httpx.Timeout(connect=5.0, read=10.0, write=10.0, pool=5.0)
        self.download_timeout = download_timeout or httpx.Timeout(connect=10.0, read=180.0, write=30.0, pool=10.0)

        headers: dict[str, str] = {"User-Agent": "Legato-CPU-Server/1.0"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"

        self._client = httpx.Client(
            base_url=self.base_url,
            headers=headers,
            transport=transport,
            follow_redirects=True,
        )

    def close(self) -> None:
        self._client.close()

    def __enter__(self) -> RemoteGpuClient:
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()

    def _raise_for_auth(self, resp: httpx.Response) -> None:
        if resp.status_code in (401, 403):
            raise GpuAuthError(f"Remote GPU authentication failed (HTTP {resp.status_code}): {resp.text[:200]}")

    def check_health(self) -> dict[str, Any]:
        """GET /v1/health — probe remote GPU availability, VRAM, loaded models, and queue depth."""
        try:
            resp = self._client.get("/v1/health", timeout=self.health_timeout)
        except (httpx.TransportError, httpx.TimeoutException) as exc:
            raise GpuUnavailableError(f"Health probe failed: {exc}") from exc

        self._raise_for_auth(resp)
        if resp.status_code != 200:
            raise GpuUnavailableError(f"Health probe returned HTTP {resp.status_code}: {resp.text[:200]}")
        try:
            data = resp.json()
        except Exception as exc:
            raise GpuUnavailableError(f"Health probe returned invalid JSON: {exc}") from exc
        if not isinstance(data, dict):
            raise GpuUnavailableError("Health probe returned non-object JSON payload")
        return data

    def blob_exists(self, sha256: str) -> bool:
        """HEAD /v1/blobs/{sha256} — check if compressed audio blob is already cached on GPU node."""
        digest = sha256.strip().lower()
        try:
            resp = self._client.head(f"/v1/blobs/{digest}", timeout=self.poll_timeout)
        except (httpx.TransportError, httpx.TimeoutException) as exc:
            raise GpuUnavailableError(f"Blob existence check failed: {exc}") from exc

        self._raise_for_auth(resp)
        if resp.status_code == 200:
            return True
        if resp.status_code == 404:
            return False
        if resp.status_code >= 500:
            raise GpuUnavailableError(f"Blob check returned HTTP {resp.status_code}")
        raise GpuClientError(f"Unexpected HTTP {resp.status_code} from HEAD /v1/blobs/{digest}")

    def submit_job(
        self,
        *,
        song_id: str,
        audio_path: Path,
        audio_sha256: str | None = None,
        stage: str = "full_pipeline",
        options: dict[str, Any] | None = None,
        callback_url: str | None = None,
        blob_cached: bool | None = None,
    ) -> dict[str, Any]:
        """POST /v1/jobs with idempotency key, blob dedup JSON fast-path, and exponential backoff retries."""
        audio_file = Path(audio_path)
        if not audio_file.is_file():
            raise FileNotFoundError(f"Audio file not found for GPU submission: {audio_file}")

        digest = (audio_sha256 or compute_file_sha256(audio_file)).strip().lower()
        idem_key = build_idempotency_key(song_id, digest, stage)

        use_json = self.blob_exists(digest) if blob_cached is None else bool(blob_cached)

        merged_options: dict[str, Any] = {
            "mp3Bitrate": config.GPU_MP3_BITRATE,
            "peakBins": 60,
            "includeStems": False,
            "skipScore": False,
        }
        if options:
            merged_options.update(options)

        meta: dict[str, Any] = {
            "songId": song_id,
            "audioSha256": digest,
            "filename": audio_file.name,
            "stage": stage,
            "options": merged_options,
        }
        if callback_url:
            meta["callbackUrl"] = callback_url

        headers = {"Idempotency-Key": idem_key}
        mime_type = _AUDIO_MIME_TYPES.get(audio_file.suffix.lower(), "application/octet-stream")

        max_attempts = len(self.retry_delays) + 1
        last_exc: Exception | None = None

        for attempt in range(max_attempts):
            try:
                if use_json:
                    resp = self._client.post(
                        "/v1/jobs",
                        json=meta,
                        headers=headers,
                        timeout=self.submit_timeout,
                    )
                else:
                    with audio_file.open("rb") as fh:
                        resp = self._client.post(
                            "/v1/jobs",
                            files={"audio": (audio_file.name, fh, mime_type)},
                            data={"meta": json.dumps(meta, ensure_ascii=False)},
                            headers=headers,
                            timeout=self.submit_timeout,
                        )
            except (httpx.TransportError, httpx.TimeoutException) as exc:
                last_exc = GpuUnavailableError(f"Job submit transport error: {exc}")
                if attempt < len(self.retry_delays):
                    delay = self.retry_delays[attempt]
                    logger.warning(
                        "POST /v1/jobs attempt %d/%d failed (%s); retrying in %.1fs with same Idempotency-Key",
                        attempt + 1,
                        max_attempts,
                        exc,
                        delay,
                    )
                    time.sleep(delay)
                    continue
                raise last_exc from exc

            self._raise_for_auth(resp)

            if resp.status_code in (200, 201, 202):
                try:
                    payload = resp.json()
                except Exception as exc:
                    raise GpuClientError(f"Invalid JSON returned from POST /v1/jobs: {exc}") from exc
                if not isinstance(payload, dict) or not payload.get("jobId"):
                    raise GpuClientError(f"Missing jobId in POST /v1/jobs response: {payload!r}")
                return payload

            # Blob may have been evicted between HEAD and POST; fall back once to multipart upload
            if use_json and resp.status_code == 404:
                logger.info("Cached blob %s evicted before submit; falling back to multipart upload", digest[:12])
                use_json = False
                continue

            if resp.status_code == 429:
                retry_after = _parse_retry_after(resp.headers.get("Retry-After"))
                raise GpuRateLimitError(
                    f"Remote GPU queue full (HTTP 429): {resp.text[:200]}",
                    retry_after=retry_after,
                )

            if resp.status_code in (502, 503, 504):
                last_exc = GpuUnavailableError(f"POST /v1/jobs transient HTTP {resp.status_code}: {resp.text[:200]}")
                if attempt < len(self.retry_delays):
                    delay = self.retry_delays[attempt]
                    logger.warning(
                        "POST /v1/jobs attempt %d/%d got HTTP %d; retrying in %.1fs",
                        attempt + 1,
                        max_attempts,
                        resp.status_code,
                        delay,
                    )
                    time.sleep(delay)
                    continue
                raise last_exc

            if resp.status_code >= 500:
                raise GpuUnavailableError(f"POST /v1/jobs server error HTTP {resp.status_code}: {resp.text[:200]}")

            raise GpuClientError(f"POST /v1/jobs rejected (HTTP {resp.status_code}): {resp.text[:300]}")

        raise last_exc or GpuUnavailableError("POST /v1/jobs exhausted retries")

    def get_job(self, remote_job_id: str) -> dict[str, Any]:
        """GET /v1/jobs/{remote_job_id} — fetch current status and granular progress."""
        try:
            resp = self._client.get(f"/v1/jobs/{remote_job_id}", timeout=self.poll_timeout)
        except (httpx.TransportError, httpx.TimeoutException) as exc:
            raise GpuUnavailableError(f"Job poll failed for {remote_job_id}: {exc}") from exc

        self._raise_for_auth(resp)
        if resp.status_code == 404:
            raise GpuJobNotFoundError(f"Remote GPU job not found: {remote_job_id}")
        if resp.status_code >= 500:
            raise GpuUnavailableError(f"GET /v1/jobs/{remote_job_id} returned HTTP {resp.status_code}")
        if resp.status_code != 200:
            raise GpuClientError(f"GET /v1/jobs/{remote_job_id} returned HTTP {resp.status_code}: {resp.text[:200]}")
        try:
            data = resp.json()
        except Exception as exc:
            raise GpuUnavailableError(f"Invalid JSON from GET /v1/jobs/{remote_job_id}: {exc}") from exc
        if not isinstance(data, dict):
            raise GpuUnavailableError(f"Unexpected payload from GET /v1/jobs/{remote_job_id}")
        return data

    def download_result(
        self,
        remote_job_id: str,
        dest_zip: Path,
        *,
        expected_sha256: str | None = None,
        max_resumes: int = 5,
    ) -> Path:
        """Stream GET /v1/jobs/{remote_job_id}/result to dest_zip with Range resume & X-Bundle-SHA256 check."""
        dest = Path(dest_zip)
        dest.parent.mkdir(parents=True, exist_ok=True)
        part_path = dest.with_name(f"{dest.name}.{os.getpid()}.{threading.get_ident()}.part")

        downloaded = 0
        expected_total: int | None = None
        etag: str | None = None
        header_sha256: str | None = None

        try:
            for attempt in range(max_resumes + 1):
                req_headers: dict[str, str] = {}
                if downloaded > 0:
                    req_headers["Range"] = f"bytes={downloaded}-"
                    if etag:
                        req_headers["If-Range"] = etag

                try:
                    with self._client.stream(
                        "GET",
                        f"/v1/jobs/{remote_job_id}/result",
                        headers=req_headers,
                        timeout=self.download_timeout,
                    ) as resp:
                        self._raise_for_auth(resp)
                        if resp.status_code == 404:
                            raise GpuJobNotFoundError(f"Result bundle not found for job {remote_job_id}")
                        if resp.status_code == 416:
                            if expected_total is not None and downloaded >= expected_total:
                                break
                            # Restart from byte 0 if server rejected Range
                            downloaded = 0
                            expected_total = None
                            if part_path.exists():
                                part_path.unlink(missing_ok=True)
                            continue
                        if resp.status_code in (502, 503, 504):
                            raise GpuUnavailableError(f"Result download transient HTTP {resp.status_code}")
                        if resp.status_code >= 500:
                            raise GpuUnavailableError(f"Result download server error HTTP {resp.status_code}")
                        if resp.status_code not in (200, 206):
                            raise GpuClientError(f"Result download failed with HTTP {resp.status_code}")

                        if resp.headers.get("ETag"):
                            etag = resp.headers["ETag"]
                        if resp.headers.get("X-Bundle-SHA256"):
                            header_sha256 = resp.headers["X-Bundle-SHA256"].strip().lower()

                        if resp.status_code == 206:
                            # Parse total size from Content-Range: bytes start-end/total
                            cr = resp.headers.get("Content-Range", "")
                            if "/" in cr:
                                total_str = cr.rsplit("/", 1)[1].strip()
                                if total_str.isdigit():
                                    expected_total = int(total_str)
                            mode = "ab"
                        else:
                            # 200 OK — full response, overwrite from byte 0
                            downloaded = 0
                            cl = resp.headers.get("Content-Length", "")
                            expected_total = int(cl) if cl.isdigit() else None
                            mode = "wb"

                        with part_path.open(mode) as out_f:
                            for chunk in resp.iter_bytes():
                                if chunk:
                                    out_f.write(chunk)
                                    downloaded += len(chunk)

                    # Stream ended cleanly; verify completeness if total size is known
                    if expected_total is not None and downloaded < expected_total:
                        raise httpx.ReadError(
                            f"Incomplete bundle stream: got {downloaded} of {expected_total} bytes"
                        )
                    break

                except (httpx.TransportError, httpx.TimeoutException, httpx.StreamError, GpuUnavailableError) as exc:
                    if attempt >= max_resumes:
                        raise GpuUnavailableError(
                            f"Result download failed for {remote_job_id} after {attempt + 1} attempts: {exc}"
                        ) from exc
                    delay = self.retry_delays[min(attempt, len(self.retry_delays) - 1)] if self.retry_delays else 0.1
                    logger.warning(
                        "Result download interrupted at %d bytes (%s); resuming in %.2fs (attempt %d/%d)",
                        downloaded,
                        exc,
                        delay,
                        attempt + 1,
                        max_resumes,
                    )
                    time.sleep(delay)

            if not part_path.is_file() or part_path.stat().st_size == 0:
                raise GpuBundleVerificationError(f"Downloaded empty result bundle for job {remote_job_id}")

            # Verify X-Bundle-SHA256 & expected_sha256
            exp_clean = expected_sha256.strip().lower() if expected_sha256 else None
            if header_sha256 and exp_clean and header_sha256 != exp_clean:
                raise GpuBundleVerificationError(
                    f"Bundle SHA-256 header ({header_sha256}) disagrees with job metadata ({exp_clean})"
                )
            target_sha = header_sha256 or exp_clean
            if target_sha:
                actual_sha = compute_file_sha256(part_path)
                if not hmac.compare_digest(actual_sha.lower(), target_sha.lower()):
                    raise GpuBundleVerificationError(
                        f"Bundle SHA-256 mismatch for {remote_job_id}: expected {target_sha}, got {actual_sha}"
                    )

            os.replace(part_path, dest)
            return dest
        except Exception:
            if part_path.exists():
                try:
                    part_path.unlink()
                except OSError:
                    pass
            raise

    @staticmethod
    def extract_result_bundle(zip_path: Path, song_dir: Path) -> dict[str, Any]:
        """Validate (zip-slip + per-file SHA-256) and atomically move bundle artifacts into song_dir."""
        zpath = Path(zip_path)
        target_root = Path(song_dir)
        target_root.mkdir(parents=True, exist_ok=True)
        resolved_target = target_root.resolve()

        if not zpath.is_file():
            raise GpuBundleVerificationError(f"Result bundle ZIP does not exist: {zpath}")

        stage_dir = target_root / f".bundle_stage_{os.getpid()}_{threading.get_ident()}"
        if stage_dir.exists():
            shutil.rmtree(stage_dir, ignore_errors=True)
        stage_dir.mkdir(parents=True, exist_ok=True)
        resolved_stage = stage_dir.resolve()

        try:
            try:
                zf = zipfile.ZipFile(zpath, "r")
            except zipfile.BadZipFile as exc:
                raise GpuBundleVerificationError(f"Corrupt ZIP bundle: {exc}") from exc

            with zf:
                infos = zf.infolist()
                validated_entries: dict[str, zipfile.ZipInfo] = {}

                # Pass 1: strict path & symlink validation on every ZIP member before extracting a single byte
                for info in infos:
                    if _is_zip_symlink(info):
                        raise GpuBundleVerificationError(f"Symlink entry rejected in ZIP bundle: {info.filename!r}")
                    if info.is_dir():
                        # Still validate directory names against traversal
                        stripped = info.filename.rstrip("/")
                        if stripped:
                            parts = PurePosixPath(stripped).parts
                            if "\\" in stripped or stripped.startswith("/") or any(p in ("..", ".") or ":" in p for p in parts):
                                raise GpuBundleVerificationError(f"Unsafe directory in ZIP bundle: {info.filename!r}")
                        continue

                    rel = _validate_bundle_relpath(info.filename)
                    rel_str = rel.as_posix()

                    # Verify resolved destination stays strictly within both staging & target dirs
                    staged_dst = (stage_dir / rel_str).resolve()
                    final_dst = (target_root / rel_str).resolve()
                    if not staged_dst.is_relative_to(resolved_stage):
                        raise GpuBundleVerificationError(f"Zip-slip detected in staging path: {info.filename!r}")
                    if not final_dst.is_relative_to(resolved_target):
                        raise GpuBundleVerificationError(f"Zip-slip detected in target path: {info.filename!r}")
                    if rel_str in validated_entries:
                        raise GpuBundleVerificationError(f"Duplicate entry in ZIP bundle: {rel_str}")
                    validated_entries[rel_str] = info

                if "manifest.json" not in validated_entries:
                    raise GpuBundleVerificationError("Result bundle is missing manifest.json")

                try:
                    manifest_raw = zf.read(validated_entries["manifest.json"]).decode("utf-8")
                    manifest = json.loads(manifest_raw)
                except Exception as exc:
                    raise GpuBundleVerificationError(f"Invalid manifest.json in result bundle: {exc}") from exc

                if not isinstance(manifest, dict):
                    raise GpuBundleVerificationError("manifest.json in result bundle must be a JSON object")

                manifest_files = manifest.get("files")
                if not isinstance(manifest_files, dict) or not manifest_files:
                    raise GpuBundleVerificationError("manifest.json is missing a non-empty 'files' map")

                # Validate every declared file path in manifest.json
                normalized_manifest_files: dict[str, dict[str, Any]] = {}
                for mf_path, mf_meta in manifest_files.items():
                    rel_mf = _validate_bundle_relpath(str(mf_path)).as_posix()
                    if rel_mf == "manifest.json":
                        continue
                    if not isinstance(mf_meta, dict) or not mf_meta.get("sha256"):
                        raise GpuBundleVerificationError(f"manifest.json entry missing sha256 for {rel_mf}")
                    normalized_manifest_files[rel_mf] = mf_meta

                # Ensure all required core artifacts are present
                skip_score = bool(manifest.get("skipScore"))
                for req_path in REQUIRED_BUNDLE_FILES:
                    if req_path == "analysis/sheetsage.json" and skip_score and (target_root / req_path).is_file():
                        continue
                    if req_path not in validated_entries:
                        raise GpuBundleVerificationError(f"Result bundle missing required artifact: {req_path}")
                    if req_path not in normalized_manifest_files:
                        raise GpuBundleVerificationError(f"manifest.json missing checksum for required artifact: {req_path}")

                # Ensure every non-manifest entry in ZIP is declared in manifest.json
                for entry_path in validated_entries:
                    if entry_path != "manifest.json" and entry_path not in normalized_manifest_files:
                        raise GpuBundleVerificationError(f"Undeclared file in ZIP bundle: {entry_path}")

                # Pass 2: extract every artifact into staging dir while verifying byte count & SHA-256
                staged_files: list[tuple[Path, Path]] = []
                for rel_str, mf_meta in normalized_manifest_files.items():
                    info = validated_entries.get(rel_str)
                    if info is None:
                        raise GpuBundleVerificationError(f"File declared in manifest.json missing from ZIP: {rel_str}")

                    staged_path = stage_dir / rel_str
                    staged_path.parent.mkdir(parents=True, exist_ok=True)
                    h = hashlib.sha256()
                    written = 0
                    with zf.open(info, "r") as src, staged_path.open("wb") as dst:
                        while True:
                            buf = src.read(262144)
                            if not buf:
                                break
                            dst.write(buf)
                            h.update(buf)
                            written += len(buf)

                    exp_bytes = mf_meta.get("bytes")
                    if exp_bytes is not None and int(exp_bytes) != written:
                        raise GpuBundleVerificationError(
                            f"Byte size mismatch for {rel_str}: expected {exp_bytes}, got {written}"
                        )
                    exp_sha = str(mf_meta["sha256"]).strip().lower()
                    actual_sha = h.hexdigest().lower()
                    if not hmac.compare_digest(actual_sha, exp_sha):
                        raise GpuBundleVerificationError(
                            f"SHA-256 mismatch for {rel_str}: expected {exp_sha}, got {actual_sha}"
                        )

                    staged_files.append((staged_path, target_root / rel_str))

            # Pass 3: atomically move verified artifacts into song_dir
            for staged_path, final_path in staged_files:
                final_path.parent.mkdir(parents=True, exist_ok=True)
                os.replace(staged_path, final_path)

            # Merge GPU bundle metadata (mix stem assignments, models, melodySource, etc.) into song manifest.json
            local_manifest_path = target_root / "manifest.json"
            existing_manifest: dict[str, Any] = {}
            if local_manifest_path.is_file():
                try:
                    loaded = json.loads(local_manifest_path.read_text(encoding="utf-8"))
                    if isinstance(loaded, dict):
                        existing_manifest = loaded
                except Exception:
                    existing_manifest = {}

            for key in ("melodySource", "mix", "models", "audioSha256"):
                if key in manifest and manifest[key] is not None:
                    existing_manifest[key] = manifest[key]
            if manifest.get("jobId"):
                existing_manifest["remoteJobId"] = manifest["jobId"]
            existing_manifest.setdefault("version", 1)
            existing_manifest["updatedAt"] = int(time.time())
            _atomic_write_json(local_manifest_path, existing_manifest)

            return manifest
        finally:
            shutil.rmtree(stage_dir, ignore_errors=True)

    def delete_job(self, remote_job_id: str) -> bool:
        """DELETE /v1/jobs/{remote_job_id} — cancel active job or free completed bundle on GPU VM."""
        try:
            resp = self._client.delete(f"/v1/jobs/{remote_job_id}", timeout=self.poll_timeout)
        except (httpx.TransportError, httpx.TimeoutException) as exc:
            raise GpuUnavailableError(f"DELETE /v1/jobs/{remote_job_id} failed: {exc}") from exc

        self._raise_for_auth(resp)
        if resp.status_code in (200, 202, 204):
            return True
        if resp.status_code == 404:
            return False
        if resp.status_code >= 500:
            raise GpuUnavailableError(f"DELETE /v1/jobs/{remote_job_id} returned HTTP {resp.status_code}")
        raise GpuClientError(f"DELETE /v1/jobs/{remote_job_id} returned HTTP {resp.status_code}: {resp.text[:200]}")


# Convenience module-level alias
extract_result_bundle = RemoteGpuClient.extract_result_bundle
