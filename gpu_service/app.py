"""FastAPI application for the standalone Legato Remote GPU Inference Service (`/v1` WAN API)."""

from __future__ import annotations

import json
import re
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, AsyncIterator

from fastapi import Depends, FastAPI, Header, HTTPException, Request, Response
from fastapi.responses import JSONResponse, StreamingResponse
from starlette.concurrency import run_in_threadpool

from .auth import require_api_key
from .config import GpuServiceConfig
from .jobs import IdempotencyConflictError, JobManager, QueueFullError
from .storage import (
    CHUNK_SIZE,
    ChecksumMismatchError,
    InvalidIdentifierError,
    PayloadTooLargeError,
    StorageManager,
    normalize_sha256,
    validate_job_id,
)

_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")
_ALLOWED_STAGES = ("full_pipeline", "score_fast", "full_stems")


def _parse_range_header(range_header: str, total_size: int) -> tuple[int, int] | None:
    """Parse a single HTTP byte Range header into inclusive (start, end). Returns None if unsatisfiable."""
    m = _RANGE_RE.match(range_header.strip())
    if not m or total_size <= 0:
        return None
    start_s, end_s = m.group(1), m.group(2)
    if not start_s and not end_s:
        return None
    if not start_s:
        # Suffix byte range: bytes=-N
        suffix = int(end_s)
        if suffix <= 0:
            return None
        start = max(0, total_size - suffix)
        end = total_size - 1
    else:
        start = int(start_s)
        end = int(end_s) if end_s else total_size - 1
        if start >= total_size:
            return None
        end = min(end, total_size - 1)
    if start > end or start < 0:
        return None
    return start, end


def _iter_file_range(path: Path, start: int, end: int, chunk_size: int = CHUNK_SIZE):
    remaining = end - start + 1
    with path.open("rb") as fh:
        fh.seek(start)
        while remaining > 0:
            data = fh.read(min(chunk_size, remaining))
            if not data:
                break
            remaining -= len(data)
            yield data


async def _iter_upload_file(upload_file: Any, chunk_size: int = CHUNK_SIZE) -> AsyncIterator[bytes]:
    while True:
        chunk = await upload_file.read(chunk_size)
        if not chunk:
            break
        yield chunk


def create_app(cfg: GpuServiceConfig | None = None, *, manager: JobManager | None = None) -> FastAPI:
    """Create a configured standalone FastAPI GPU service application."""
    if manager is None:
        config = cfg or GpuServiceConfig.from_env()
        manager = JobManager(config, StorageManager(config.storage_dir))
    job_manager = manager
    storage = manager.storage
    config = manager.cfg

    @asynccontextmanager
    async def lifespan(application: FastAPI):
        await run_in_threadpool(job_manager.start)
        try:
            yield
        finally:
            await run_in_threadpool(job_manager.stop)

    app = FastAPI(
        title="Legato Remote GPU Inference Service",
        version=config.version,
        lifespan=lifespan,
    )
    app.state.config = config
    app.state.storage = storage
    app.state.job_manager = job_manager

    # Minimal unauthenticated liveness endpoint for load balancers / systemd health checks
    @app.get("/healthz")
    def healthz() -> dict[str, bool]:
        return {"ok": True}

    # ------------------------------------------------------------------
    # 1. GET /v1/health
    # ------------------------------------------------------------------
    @app.get("/v1/health", dependencies=[Depends(require_api_key)])
    def v1_health() -> dict[str, Any]:
        return job_manager.health_info()

    # ------------------------------------------------------------------
    # 2. HEAD /v1/blobs/{sha256}
    # ------------------------------------------------------------------
    @app.head("/v1/blobs/{sha256}", dependencies=[Depends(require_api_key)])
    def v1_head_blob(sha256: str) -> Response:
        try:
            digest = normalize_sha256(sha256)
        except InvalidIdentifierError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        size = storage.has_blob(digest, touch=True)
        if size is None:
            raise HTTPException(status_code=404, detail="Blob not found")
        return Response(
            status_code=200,
            headers={
                "X-Blob-Bytes": str(size),
            },
        )

    # ------------------------------------------------------------------
    # 3. PUT /v1/blobs/{sha256}
    # ------------------------------------------------------------------
    @app.put("/v1/blobs/{sha256}", dependencies=[Depends(require_api_key)])
    async def v1_put_blob(
        sha256: str,
        request: Request,
        x_content_sha256: str | None = Header(default=None, alias="X-Content-SHA256"),
    ) -> JSONResponse:
        try:
            digest = normalize_sha256(sha256)
            if x_content_sha256:
                hdr_digest = normalize_sha256(x_content_sha256)
                if hdr_digest != digest:
                    raise HTTPException(
                        status_code=400,
                        detail="X-Content-SHA256 header does not match path sha256",
                    )
        except InvalidIdentifierError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        # Fast-reject if Content-Length exceeds max upload size
        cl = request.headers.get("content-length")
        if cl:
            try:
                if int(cl) > config.max_upload_bytes:
                    raise HTTPException(
                        status_code=413,
                        detail=f"Upload exceeds limit of {config.max_upload_mb} MB",
                    )
            except ValueError:
                pass

        try:
            saved_sha, size, _path, existed = await storage.save_blob_from_async_chunks(
                request.stream(),
                expected_sha256=digest,
                max_bytes=config.max_upload_bytes,
            )
        except PayloadTooLargeError as exc:
            raise HTTPException(status_code=413, detail=str(exc)) from exc
        except (ChecksumMismatchError, ValueError) as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        return JSONResponse(
            status_code=200 if existed else 201,
            content={"sha256": saved_sha, "bytes": size, "existed": existed},
            headers={"X-Blob-Bytes": str(size)},
        )

    # ------------------------------------------------------------------
    # 4. POST /v1/jobs (multipart/form-data OR application/json)
    # ------------------------------------------------------------------
    @app.post("/v1/jobs", dependencies=[Depends(require_api_key)])
    async def v1_create_job(
        request: Request,
        idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
    ) -> JSONResponse:
        content_type = (request.headers.get("content-type") or "").lower()

        if "multipart/form-data" in content_type:
            form = await request.form()
            audio_upload = form.get("audio")
            raw_meta = form.get("meta")

            meta: dict[str, Any] = {}
            if raw_meta is not None:
                if hasattr(raw_meta, "read"):
                    raw_meta_bytes = await raw_meta.read()  # type: ignore[union-attr]
                    raw_meta_str = raw_meta_bytes.decode("utf-8", errors="replace")
                else:
                    raw_meta_str = str(raw_meta)
                if raw_meta_str.strip():
                    try:
                        parsed = json.loads(raw_meta_str)
                        if not isinstance(parsed, dict):
                            raise ValueError("meta must be a JSON object")
                        meta = parsed
                    except Exception as exc:
                        raise HTTPException(status_code=400, detail=f"Invalid meta JSON: {exc}") from exc

            declared_sha = meta.get("audioSha256")
            if audio_upload is not None and hasattr(audio_upload, "read"):
                try:
                    audio_sha, _size, _path, _existed = await storage.save_blob_from_async_chunks(
                        _iter_upload_file(audio_upload),
                        expected_sha256=str(declared_sha) if declared_sha else None,
                        max_bytes=config.max_upload_bytes,
                    )
                except PayloadTooLargeError as exc:
                    raise HTTPException(status_code=413, detail=str(exc)) from exc
                except (InvalidIdentifierError, ChecksumMismatchError, ValueError) as exc:
                    raise HTTPException(status_code=400, detail=str(exc)) from exc
                finally:
                    if hasattr(audio_upload, "close"):
                        await audio_upload.close()
                filename = str(meta.get("filename") or getattr(audio_upload, "filename", None) or "original.mp3")
            elif declared_sha:
                try:
                    audio_sha = normalize_sha256(str(declared_sha))
                except InvalidIdentifierError as exc:
                    raise HTTPException(status_code=400, detail=str(exc)) from exc
                if storage.has_blob(audio_sha, touch=True) is None:
                    raise HTTPException(status_code=404, detail="Audio blob not found in cache")
                filename = str(meta.get("filename") or "original.mp3")
            else:
                raise HTTPException(
                    status_code=400,
                    detail="Multipart request must include an 'audio' file or a cached meta.audioSha256",
                )

        elif "application/json" in content_type:
            try:
                meta = await request.json()
                if not isinstance(meta, dict):
                    raise ValueError("Request body must be a JSON object")
            except Exception as exc:
                raise HTTPException(status_code=400, detail=f"Invalid JSON body: {exc}") from exc

            raw_sha = meta.get("audioSha256")
            if not raw_sha:
                raise HTTPException(
                    status_code=400,
                    detail="JSON job request requires 'audioSha256' referencing an uploaded blob",
                )
            try:
                audio_sha = normalize_sha256(str(raw_sha))
            except InvalidIdentifierError as exc:
                raise HTTPException(status_code=400, detail=str(exc)) from exc

            if storage.has_blob(audio_sha, touch=True) is None:
                raise HTTPException(
                    status_code=404,
                    detail=f"Audio blob {audio_sha} not found; upload via PUT /v1/blobs/{{sha256}} or multipart POST /v1/jobs",
                )
            filename = str(meta.get("filename") or "original.mp3")
        else:
            raise HTTPException(
                status_code=415,
                detail="Content-Type must be multipart/form-data or application/json",
            )

        song_id = str(meta.get("songId") or "").strip()
        if not song_id:
            raise HTTPException(status_code=400, detail="Missing required field 'songId'")

        stage = str(meta.get("stage") or "full_pipeline").strip()
        if stage not in _ALLOWED_STAGES:
            raise HTTPException(
                status_code=400,
                detail=f"Unsupported stage {stage!r}; expected one of {_ALLOWED_STAGES}",
            )

        options = meta.get("options")
        if options is not None and not isinstance(options, dict):
            raise HTTPException(status_code=400, detail="'options' must be a JSON object")

        callback_url = meta.get("callbackUrl")
        if callback_url is not None:
            callback_url = str(callback_url).strip() or None

        try:
            job_view, position, _created = await run_in_threadpool(
                job_manager.submit_job,
                song_id=song_id,
                audio_sha256=audio_sha,
                filename=filename,
                stage=stage,
                options=options,
                callback_url=callback_url,
                idempotency_key=idempotency_key.strip() if idempotency_key else None,
            )
        except IdempotencyConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except QueueFullError as exc:
            return JSONResponse(
                status_code=429,
                content={"detail": str(exc)},
                headers={"Retry-After": "10"},
            )

        return JSONResponse(
            status_code=202,
            content={
                "jobId": job_view["jobId"],
                "status": job_view["status"],
                "position": position,
                "pollAfterSec": 2,
            },
        )

    # ------------------------------------------------------------------
    # 5. GET /v1/jobs/{job_id}
    # ------------------------------------------------------------------
    @app.get("/v1/jobs/{job_id}", dependencies=[Depends(require_api_key)])
    def v1_get_job(job_id: str) -> dict[str, Any]:
        try:
            jid = validate_job_id(job_id)
        except InvalidIdentifierError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        view = job_manager.get_job(jid)
        if view is None:
            raise HTTPException(status_code=404, detail="Job not found")
        return view

    # ------------------------------------------------------------------
    # 6. GET /v1/jobs/{job_id}/result (streaming ZIP with HTTP Range)
    # ------------------------------------------------------------------
    @app.get("/v1/jobs/{job_id}/result", dependencies=[Depends(require_api_key)])
    def v1_get_job_result(
        job_id: str,
        range_header: str | None = Header(default=None, alias="Range"),
    ) -> Response:
        try:
            jid = validate_job_id(job_id)
        except InvalidIdentifierError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        status, bpath, bsha, _bbytes = job_manager.get_bundle_info(jid)
        if status == "not_found":
            raise HTTPException(status_code=404, detail="Job not found")
        if status in ("queued", "running"):
            raise HTTPException(status_code=409, detail=f"Job is not finished yet (status={status})")
        if status in ("failed", "cancelled"):
            raise HTTPException(status_code=409, detail=f"Job did not succeed (status={status})")
        if bpath is None or not bpath.is_file():
            raise HTTPException(status_code=410, detail="Result bundle is no longer available")

        total_size = bpath.stat().st_size
        etag = f'"{bsha or jid}"'
        base_headers = {
            "Accept-Ranges": "bytes",
            "ETag": etag,
            "X-Bundle-SHA256": str(bsha or ""),
            "Content-Disposition": f'attachment; filename="{jid}.zip"',
        }

        if range_header:
            parsed = _parse_range_header(range_header, total_size)
            if parsed is None:
                return Response(
                    status_code=416,
                    headers={
                        "Content-Range": f"bytes */{total_size}",
                        "Accept-Ranges": "bytes",
                    },
                )
            start, end = parsed
            length = end - start + 1
            headers = {
                **base_headers,
                "Content-Range": f"bytes {start}-{end}/{total_size}",
                "Content-Length": str(length),
            }
            return StreamingResponse(
                _iter_file_range(bpath, start, end),
                status_code=206,
                media_type="application/zip",
                headers=headers,
            )

        headers = {
            **base_headers,
            "Content-Length": str(total_size),
        }
        return StreamingResponse(
            _iter_file_range(bpath, 0, total_size - 1),
            status_code=200,
            media_type="application/zip",
            headers=headers,
        )

    # ------------------------------------------------------------------
    # 7. DELETE /v1/jobs/{job_id}
    # ------------------------------------------------------------------
    @app.delete("/v1/jobs/{job_id}", dependencies=[Depends(require_api_key)])
    def v1_delete_job(job_id: str) -> Response:
        try:
            jid = validate_job_id(job_id)
        except InvalidIdentifierError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        outcome, view = job_manager.cancel_or_delete_job(jid)
        if outcome == "not_found":
            raise HTTPException(status_code=404, detail="Job not found")
        if outcome == "cancelled":
            return JSONResponse(status_code=200, content=view)
        return Response(status_code=204)

    return app


app = create_app()
