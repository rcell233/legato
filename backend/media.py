"""HTTP Range (206 Partial Content) media streaming, ETag/304 caching, on-demand 160kbps MP3 & WebP cover thumbnails."""
from __future__ import annotations

import email.utils
import logging
import mimetypes
import os
import re
import subprocess
import threading
import time
from pathlib import Path
from typing import Iterator

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, Response, StreamingResponse

from backend import config, db
from backend.analysis.mix import (
    ensure_local_original_mp3,
    find_local_original,
    find_mix_file,
    find_stems,
    revalidate_nfs_path,
    safe_path_exists,
)

logger = logging.getLogger(__name__)

router = APIRouter(tags=["media"])

RANGE_RE = re.compile(r"bytes=(\d*)-(\d*)")
SOUNDFONT_FILENAME_RE = re.compile(r"^[A-Za-z0-9._-]+\.(?:sf2|sf3)$", re.IGNORECASE)

LOSSLESS_AUDIO_EXTS = frozenset({".flac", ".wav", ".ape", ".aiff", ".aif", ".alac", ".wv"})
RAW_FALLBACK_MAX_BYTES = 1024 * 1024  # Never raw-stream >1 MB lossless/untranscoded files to browsers

COVER_VARIANTS: dict[str, tuple[str, int, int]] = {
    "sm": ("cover_sm.webp", 160, 78),
    "md": ("cover_md.webp", 480, 82),
}

_COVER_LOCKS_GUARD = threading.Lock()
_COVER_LOCKS: dict[str, threading.Lock] = {}

EXTRA_MIME = {
    ".mp3": "audio/mpeg",
    ".flac": "audio/flac",
    ".opus": "audio/ogg; codecs=opus",
    ".ogg": "audio/ogg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".sf2": "application/octet-stream",
    ".sf3": "application/octet-stream",
}


def _get_cover_lock(key: str) -> threading.Lock:
    with _COVER_LOCKS_GUARD:
        lock = _COVER_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _COVER_LOCKS[key] = lock
        return lock


def _guess_mime(path: Path) -> str:
    ext = path.suffix.lower()
    if ext in EXTRA_MIME:
        return EXTRA_MIME[ext]
    mt, _ = mimetypes.guess_type(str(path))
    return mt or "application/octet-stream"


def find_original_cover(song_dir: Path) -> Path | None:
    """Locate original cover image under a song directory (falling back to WebP thumbs if pruned)."""
    for name in ("cover.jpg", "cover.png", "cover.jpeg", "cover_md.webp", "cover_sm.webp"):
        cand = song_dir / name
        try:
            if cand.is_file() and cand.stat().st_size > 0:
                return cand
        except OSError:
            continue
    return None


def _encode_cover_webp_pil(src: Path, dst: Path, dim: int, quality: int) -> bool:
    try:
        from PIL import Image, ImageOps  # type: ignore
    except ImportError:
        return False

    tmp = dst.with_name(f"{dst.stem}.{os.getpid()}.{threading.get_ident()}.tmp.webp")
    try:
        with Image.open(src) as im:
            im = ImageOps.exif_transpose(im)
            if im.mode not in ("RGB", "RGBA"):
                im = im.convert("RGB")
            thumb = ImageOps.fit(im, (dim, dim), method=Image.Resampling.LANCZOS)
            thumb.save(tmp, format="WEBP", quality=quality, method=4)
        if tmp.is_file() and tmp.stat().st_size > 0:
            os.replace(tmp, dst)
            return True
    except Exception as exc:
        logger.debug("Pillow WebP encode failed for %s -> %s: %s", src, dst, exc)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass
    return False


def _encode_cover_webp_ffmpeg(src: Path, dst: Path, dim: int, quality: int) -> bool:
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_name(f"{dst.stem}.{os.getpid()}.{threading.get_ident()}.tmp.webp")
    vf = f"scale={dim}:{dim}:force_original_aspect_ratio=increase:flags=lanczos,crop={dim}:{dim}"
    cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(src),
        "-frames:v",
        "1",
        "-vf",
        vf,
        "-c:v",
        "libwebp",
        "-quality",
        str(quality),
        "-compression_level",
        "4",
        "-f",
        "webp",
        str(tmp),
    ]
    try:
        res = subprocess.run(cmd, capture_output=True, text=True)
        if res.returncode == 0 and tmp.is_file() and tmp.stat().st_size > 0:
            os.replace(tmp, dst)
            return True
        logger.warning("ffmpeg WebP cover encode failed for %s -> %s: %s", src, dst, res.stderr.strip())
    except OSError as exc:
        logger.warning("ffmpeg WebP cover encode error for %s: %s", src, exc)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass
    return False


def ensure_cover_thumbnail(song_dir: Path, size: str = "sm", force: bool = False) -> Path | None:
    """Ensure cover_sm.webp (160x160) or cover_md.webp (480x480) exists on disk, generating on demand."""
    spec = COVER_VARIANTS.get(size)
    if spec is None:
        spec = COVER_VARIANTS["sm"]
        size = "sm"
    filename, dim, quality = spec
    dst = song_dir / filename
    try:
        if not force and dst.is_file() and dst.stat().st_size > 0:
            return dst
    except OSError:
        pass

    src = find_original_cover(song_dir)
    if src is None:
        return None

    lock = _get_cover_lock(f"{song_dir.resolve()}::{size}")
    with lock:
        try:
            if not force and dst.is_file() and dst.stat().st_size > 0:
                return dst
        except OSError:
            pass

        if _encode_cover_webp_pil(src, dst, dim, quality):
            return dst
        if _encode_cover_webp_ffmpeg(src, dst, dim, quality):
            return dst
        return None


def ensure_cover_thumbnails(song_dir: Path, force: bool = False) -> dict[str, Path]:
    """Ensure both cover_sm.webp and cover_md.webp exist for a song directory."""
    out: dict[str, Path] = {}
    for sz in ("sm", "md"):
        p = ensure_cover_thumbnail(song_dir, size=sz, force=force)
        if p is not None:
            out[sz] = p
    return out


def _open_with_nfs_retry(path: Path, retries: int = 3):
    for attempt in range(retries):
        try:
            return path.open("rb")
        except PermissionError:
            revalidate_nfs_path(path)
            if attempt < retries - 1:
                time.sleep(0.15 * (attempt + 1))
            else:
                raise


def _stat_with_nfs_retry(path: Path, retries: int = 3) -> os.stat_result:
    for attempt in range(retries):
        try:
            return path.stat()
        except PermissionError:
            revalidate_nfs_path(path)
            if attempt < retries - 1:
                time.sleep(0.15 * (attempt + 1))
            else:
                raise
    return path.stat()


def make_etag(st: os.stat_result) -> str:
    """Stable ETag matching serve-prod.mjs: `"{sizeHex}-{mtimeMsHex}"`."""
    mtime_ms = st.st_mtime_ns // 1_000_000
    return f'"{st.st_size:x}-{mtime_ms:x}"'


def _etag_matches(if_none_match: str | None, etag: str) -> bool:
    if not if_none_match:
        return False
    raw = if_none_match.strip()
    if raw == "*":
        return True
    target = etag.lstrip("W/").strip()
    for part in raw.split(","):
        cand = part.strip()
        if cand == "*":
            return True
        if cand.startswith("W/"):
            cand = cand[2:].strip()
        if cand == target:
            return True
    return False


def _file_chunk_iter(path: Path, start: int, length: int, chunk_size: int = 256 * 1024) -> Iterator[bytes]:
    with _open_with_nfs_retry(path) as f:
        f.seek(start)
        remaining = length
        while remaining > 0:
            data = f.read(min(chunk_size, remaining))
            if not data:
                break
            remaining -= len(data)
            yield data


def stream_file_with_range(
    path: Path,
    request: Request,
    *,
    cache_control: str = "public, max-age=86400",
    media_type: str | None = None,
) -> Response:
    if not safe_path_exists(path, retries=3):
        raise HTTPException(status_code=404, detail="Media file not found")

    try:
        st = _stat_with_nfs_retry(path, retries=3)
    except PermissionError:
        raise HTTPException(status_code=503, detail="Media temporarily unreadable (NFS permission retry exhausted)")
    except OSError:
        raise HTTPException(status_code=404, detail="Media file not found")

    file_size = st.st_size
    etag = make_etag(st)
    last_modified = email.utils.formatdate(st.st_mtime, usegmt=True)
    content_type = media_type or _guess_mime(path)

    base_headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": cache_control,
        "ETag": etag,
        "Last-Modified": last_modified,
    }

    if_none_match = request.headers.get("if-none-match") or request.headers.get("If-None-Match")
    if _etag_matches(if_none_match, etag):
        return Response(status_code=304, headers=base_headers)

    range_header = request.headers.get("range") or request.headers.get("Range")
    if not range_header:
        return FileResponse(
            path=str(path),
            media_type=content_type,
            headers=base_headers,
        )

    m = RANGE_RE.match(range_header.strip())
    if not m:
        raise HTTPException(status_code=416, detail="Invalid Range header")

    start_s, end_s = m.group(1), m.group(2)
    if start_s == "" and end_s == "":
        raise HTTPException(status_code=416, detail="Empty Range header")

    if start_s == "":
        # suffix bytes: last N bytes
        suffix = int(end_s)
        start = max(0, file_size - suffix)
        end = file_size - 1
    else:
        start = int(start_s)
        end = int(end_s) if end_s else file_size - 1

    if start >= file_size or end < start:
        return Response(
            status_code=416,
            headers={"Content-Range": f"bytes */{file_size}", "Accept-Ranges": "bytes"},
        )
    end = min(end, file_size - 1)
    length = end - start + 1

    headers = {
        **base_headers,
        "Content-Range": f"bytes {start}-{end}/{file_size}",
        "Content-Length": str(length),
    }
    return StreamingResponse(
        _file_chunk_iter(path, start, length),
        status_code=206,
        media_type=content_type,
        headers=headers,
    )


def _should_block_raw_fallback(src_path: Path) -> bool:
    """Refuse to raw-stream large lossless/uncompressed NAS files if on-demand transcode fails."""
    ext = src_path.suffix.lower()
    try:
        size = src_path.stat().st_size
    except OSError:
        return ext in LOSSLESS_AUDIO_EXTS
    if ext in LOSSLESS_AUDIO_EXTS and size > RAW_FALLBACK_MAX_BYTES:
        return True
    return False


def _resolve_media_path(song_id: str, file_key: str, size: str | None = None) -> Path:
    sdir = config.song_dir(song_id)
    key = file_key.strip("/")

    if key in ("original", "original.mp3", "original.opus"):
        # Always serve local WSL SSD 160kbps MP3 first (zero NFS latency/EACCES!)
        local_orig = find_local_original(sdir)
        if local_orig is not None:
            return local_orig
        with db.connect() as conn:
            row = conn.execute("SELECT audio_path FROM song WHERE id = ?", (song_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Song not found")
        src_path = Path(row["audio_path"])
        if not safe_path_exists(src_path, retries=2):
            raise HTTPException(status_code=404, detail="Media file not found")

        # Transcode NAS lossless/high-bitrate audio to local SSD 160kbps MP3 before streaming
        local_mp3 = ensure_local_original_mp3(song_id, src_path)
        if local_mp3 is not None:
            return local_mp3
        if _should_block_raw_fallback(src_path):
            raise HTTPException(
                status_code=503,
                detail="Failed to transcode lossless audio to local 160kbps MP3",
            )
        return src_path

    if key in ("lead", "lead.mp3", "lead.opus"):
        p = find_mix_file(sdir, "lead")
        if p is not None:
            return p
        return sdir / "mix" / "lead.mp3"

    if key in ("backing", "backing.mp3", "backing.opus"):
        p = find_mix_file(sdir, "backing")
        if p is not None:
            return p
        return sdir / "mix" / "backing.mp3"

    if key == "cover":
        sz = (size or "sm").strip().lower()
        if sz == "orig":
            orig = find_original_cover(sdir)
            if orig is not None:
                return orig
            raise HTTPException(status_code=404, detail="Cover art not found")
        if sz not in COVER_VARIANTS:
            sz = "sm"
        thumb = ensure_cover_thumbnail(sdir, size=sz)
        if thumb is not None:
            return thumb
        orig = find_original_cover(sdir)
        if orig is not None:
            return orig
        raise HTTPException(status_code=404, detail="Cover art not found")

    if key == "cover_sm.webp":
        thumb = ensure_cover_thumbnail(sdir, size="sm")
        if thumb is not None:
            return thumb
        raise HTTPException(status_code=404, detail="Cover art not found")

    if key == "cover_md.webp":
        thumb = ensure_cover_thumbnail(sdir, size="md")
        if thumb is not None:
            return thumb
        raise HTTPException(status_code=404, detail="Cover art not found")

    if key in ("cover.jpg", "cover.png", "cover.jpeg"):
        sz = (size or "").strip().lower()
        if sz in COVER_VARIANTS:
            thumb = ensure_cover_thumbnail(sdir, size=sz)
            if thumb is not None:
                return thumb
        orig = find_original_cover(sdir)
        if orig is not None:
            return orig
        raise HTTPException(status_code=404, detail="Cover art not found")

    if key.startswith("stems/"):
        stem_name = Path(key.split("/", 1)[1]).stem
        stems = find_stems(sdir)
        if stem_name in stems:
            return stems[stem_name]
        raise HTTPException(status_code=404, detail=f"Stem not found: {stem_name}")

    raise HTTPException(status_code=404, detail=f"Unknown media key: {file_key}")


def _cache_control_for_media(file_key: str, request: Request) -> str:
    if request.query_params.get("v"):
        return "public, max-age=31536000, immutable"
    key = file_key.strip("/")
    if key in ("cover", "cover.jpg", "cover.png", "cover.jpeg", "cover_sm.webp", "cover_md.webp"):
        return "public, max-age=604800"
    return "public, max-age=86400"


@router.get("/media/soundfonts/{filename}")
def get_soundfont(filename: str, request: Request) -> Response:
    """Serve SoundFont (.sf2/.sf3) files from $SCORE_LIB_DATA_DIR/soundfonts/ with immutable caching & Range support."""
    if not SOUNDFONT_FILENAME_RE.match(filename) or ".." in filename or "/" in filename or "\\" in filename:
        raise HTTPException(status_code=400, detail="Invalid soundfont filename")
    sf_root = (config.DATA_DIR / "soundfonts").resolve()
    target = (sf_root / filename).resolve()
    try:
        target.relative_to(sf_root)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid soundfont path")
    return stream_file_with_range(
        target,
        request,
        cache_control="public, max-age=31536000, immutable",
        media_type="application/octet-stream",
    )


@router.get("/media/{song_id}/{file_key:path}")
def get_media(song_id: str, file_key: str, request: Request) -> Response:
    size = request.query_params.get("size")
    path = _resolve_media_path(song_id, file_key, size=size)
    cache_control = _cache_control_for_media(file_key, request)
    return stream_file_with_range(path, request, cache_control=cache_control)
