"""Premix complementary lead.mp3 & backing.mp3 (160kbps MP3) from Demucs 6-stems, local original.mp3 caching, and stem waveform peaks."""
from __future__ import annotations

import logging
import os
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

import numpy as np

from backend import config

logger = logging.getLogger(__name__)

STEM_NAMES = ("vocals", "bass", "drums", "guitar", "piano", "other")
STEM_EXT_PRIORITY = (".mp3", ".flac", ".opus", ".wav", ".ogg")
MP3_BITRATE = "160k"
MP3_SAMPLE_RATE = "44100"

_ORIGINAL_ENCODE_LOCKS_GUARD = threading.Lock()
_ORIGINAL_ENCODE_LOCKS: dict[str, threading.Lock] = {}


def _get_original_encode_lock(song_id: str) -> threading.Lock:
    with _ORIGINAL_ENCODE_LOCKS_GUARD:
        lock = _ORIGINAL_ENCODE_LOCKS.get(song_id)
        if lock is None:
            lock = threading.Lock()
            _ORIGINAL_ENCODE_LOCKS[song_id] = lock
        return lock


def revalidate_nfs_path(path: Path) -> bool:
    """Revalidate NFSv4 dentry/attribute cache on PermissionError by listing parent directory."""
    try:
        os.listdir(str(path.parent))
    except OSError:
        try:
            os.listdir(str(path.parent.parent))
            os.listdir(str(path.parent))
        except OSError:
            return False
    return True


def safe_path_exists(path: Path, retries: int = 3) -> bool:
    """Check path.exists() with automatic NFSv4 PermissionError recovery."""
    for attempt in range(retries):
        try:
            return path.exists() and path.is_file()
        except PermissionError:
            revalidate_nfs_path(path)
            if attempt < retries - 1:
                time.sleep(0.15 * (attempt + 1))
        except OSError:
            return False
    return False


def find_stems(song_dir: Path) -> dict[str, Path]:
    """Find separated stems in priority order: .mp3 > .flac > .opus > .wav > .ogg."""
    stems_dir = song_dir / "stems"
    found: dict[str, Path] = {}
    if not stems_dir.exists():
        return found
    for name in STEM_NAMES:
        for ext in STEM_EXT_PRIORITY:
            p = stems_dir / f"{name}{ext}"
            if p.exists() and p.stat().st_size > 0:
                found[name] = p
                break
    return found


def find_mix_file(song_dir: Path, kind: str) -> Path | None:
    """Return local premix file (preferring .mp3 over legacy .opus)."""
    mix_dir = song_dir / "mix"
    for ext in (".mp3", ".opus"):
        p = mix_dir / f"{kind}{ext}"
        if p.exists() and p.stat().st_size > 0:
            return p
    return None


def find_local_original(song_dir: Path) -> Path | None:
    """Return local cached original audio (preferring audio/original.mp3 over legacy .opus)."""
    audio_dir = song_dir / "audio"
    for ext in (".mp3", ".opus"):
        p = audio_dir / f"original{ext}"
        if p.exists() and p.stat().st_size > 0:
            return p
    return None


def encode_mp3(
    src_path: Path,
    dst_path: Path,
    retries: int = 3,
    bitrate: str = MP3_BITRATE,
) -> bool:
    """Encode an audio file to streaming-friendly CBR MP3 (default 160kbps with Xing/Info header) atomically."""
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = dst_path.with_name(f"{dst_path.stem}.{os.getpid()}.{threading.get_ident()}.tmp.mp3")

    for attempt in range(retries):
        if not safe_path_exists(src_path, retries=2):
            revalidate_nfs_path(src_path)
        cmd = [
            "ffmpeg",
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(src_path),
            "-vn",
            "-c:a",
            "libmp3lame",
            "-b:a",
            str(bitrate),
            "-ar",
            MP3_SAMPLE_RATE,
            "-write_xing",
            "1",
            "-f",
            "mp3",
            str(tmp_path),
        ]
        try:
            res = subprocess.run(cmd, capture_output=True, text=True)
        except FileNotFoundError:
            logger.warning("ffmpeg not found on PATH; cannot encode %s -> %s", src_path, dst_path)
            return False
        if res.returncode == 0 and tmp_path.exists() and tmp_path.stat().st_size > 0:
            os.replace(tmp_path, dst_path)
            return True

        err = res.stderr.strip()
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        if ("Permission denied" in err or "Operation not permitted" in err) and attempt < retries - 1:
            revalidate_nfs_path(src_path)
            time.sleep(0.25 * (attempt + 1))
            continue
        logger.warning("ffmpeg %s MP3 encode failed for %s -> %s: %s", bitrate, src_path, dst_path, err)
        return False
    return False


def encode_mp3_320(src_path: Path, dst_path: Path, retries: int = 3) -> bool:
    """Backward-compatible alias that encodes at MP3_BITRATE (default 160kbps CBR with Xing header)."""
    return encode_mp3(src_path, dst_path, retries=retries, bitrate=MP3_BITRATE)


def ensure_local_original_mp3(
    song_id: str,
    audio_path: str | Path,
    data_dir: Path | None = None,
    force: bool = False,
) -> Path | None:
    """Ensure $SONG_DIR/audio/original.mp3 exists as a local 160kbps MP3 (per-song lock prevents duplicate work)."""
    sdir = config.song_dir(song_id, data_dir)
    dst = sdir / "audio" / "original.mp3"
    if not force and dst.exists() and dst.stat().st_size > 0:
        return dst
    lock = _get_original_encode_lock(f"{sdir.resolve()}::{song_id}")
    with lock:
        if not force and dst.exists() and dst.stat().st_size > 0:
            return dst
        src = Path(audio_path)
        if encode_mp3(src, dst, retries=3, bitrate=MP3_BITRATE):
            # Clean up legacy original.opus if present
            legacy = sdir / "audio" / "original.opus"
            if legacy.exists():
                try:
                    legacy.unlink()
                except OSError:
                    pass
            return dst
        return None


def _compute_peaks_ffmpeg(stem_path: Path, bins: int = 60) -> list[float]:
    """Fast ffmpeg raw PCM fallback for formats soundfile cannot seek/read (e.g. MP3)."""
    cmd = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(stem_path),
        "-ac",
        "1",
        "-ar",
        "4000",
        "-f",
        "f32le",
        "-",
    ]
    try:
        res = subprocess.run(cmd, capture_output=True)
    except FileNotFoundError:
        return [0.0] * bins
    if res.returncode != 0 or not res.stdout:
        return [0.0] * bins
    samples = np.frombuffer(res.stdout, dtype=np.float32)
    if samples.size == 0:
        return [0.0] * bins
    chunks = np.array_split(samples, bins)
    peaks = [float(np.sqrt(np.mean(c * c))) if c.size > 0 else 0.0 for c in chunks]
    m = max(peaks) if peaks else 1.0
    if m <= 1e-6:
        return [0.0] * bins
    return [round(min(1.0, p / m), 3) for p in peaks]


def compute_stem_peaks(stem_path: Path, bins: int = 60) -> list[float]:
    """Compute normalized RMS/peak envelope (0..1) for UI waveform visualization."""
    try:
        import soundfile as sf  # type: ignore[import-not-found]
    except ImportError:
        return _compute_peaks_ffmpeg(stem_path, bins=bins)

    try:
        info = sf.info(str(stem_path))
        frames = info.frames
        if frames <= 0:
            return _compute_peaks_ffmpeg(stem_path, bins=bins)
        step = max(1, frames // bins)
        peaks: list[float] = []
        with sf.SoundFile(str(stem_path)) as f:
            for i in range(bins):
                f.seek(min(frames - 1, i * step))
                chunk = f.read(min(step, 4096), dtype="float32", always_2d=True)
                if chunk.size == 0:
                    peaks.append(0.0)
                else:
                    peaks.append(float(np.sqrt(np.mean(chunk ** 2))))
        m = max(peaks) if peaks else 1.0
        if m <= 1e-6:
            return [0.0] * bins
        return [round(min(1.0, p / m), 3) for p in peaks]
    except Exception:
        return _compute_peaks_ffmpeg(stem_path, bins=bins)


def _run_ffmpeg_mix(inputs: list[Path], out_path: Path) -> bool:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    if not inputs:
        return False
    tmp_path = out_path.with_name(f"{out_path.stem}.{os.getpid()}.{threading.get_ident()}.tmp.mp3")
    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error"]
    for p in inputs:
        cmd.extend(["-i", str(p)])
    if len(inputs) == 1:
        cmd.extend(
            [
                "-vn",
                "-c:a",
                "libmp3lame",
                "-b:a",
                MP3_BITRATE,
                "-ar",
                MP3_SAMPLE_RATE,
                "-write_xing",
                "1",
                "-f",
                "mp3",
                str(tmp_path),
            ]
        )
    else:
        filter_str = f"amix=inputs={len(inputs)}:duration=longest:normalize=0"
        cmd.extend(
            [
                "-filter_complex",
                filter_str,
                "-vn",
                "-c:a",
                "libmp3lame",
                "-b:a",
                MP3_BITRATE,
                "-ar",
                MP3_SAMPLE_RATE,
                "-write_xing",
                "1",
                "-f",
                "mp3",
                str(tmp_path),
            ]
        )
    try:
        res = subprocess.run(cmd, capture_output=True, text=True)
    except FileNotFoundError:
        logger.warning("ffmpeg not found on PATH; cannot mix %s", out_path)
        return False
    if res.returncode != 0 or not tmp_path.exists() or tmp_path.stat().st_size <= 0:
        logger.warning("ffmpeg mix failed for %s: %s", out_path, res.stderr.strip())
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        return False
    os.replace(tmp_path, out_path)
    return True


def premix_lead_and_backing(
    song_dir: Path,
    melody_source: str = "mixed",
    melody_match: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Create mix/lead.mp3 and mix/backing.mp3 (160kbps MP3) from available stems so original ≈ lead + backing."""
    stems = find_stems(song_dir)
    if not stems:
        return {"hasMix": False, "leadStems": [], "backingStems": []}

    # Choose lead stem(s): vocals for vocal/mixed songs; dominant matched inst stem for instrumental songs
    lead_names: list[str] = []
    if melody_source in ("vocal", "mixed") and "vocals" in stems:
        lead_names.append("vocals")
    else:
        dom = (melody_match or {}).get("dominantInstStem") or (melody_match or {}).get("dominantStem")
        if dom and dom in stems and dom not in ("drums", "bass"):
            lead_names.append(dom)
        elif "other" in stems:
            lead_names.append("other")
        elif "vocals" in stems:
            lead_names.append("vocals")
        else:
            lead_names.append(next(iter(stems.keys())))

    backing_names = [k for k in STEM_NAMES if k in stems and k not in lead_names]
    if not backing_names:
        backing_names = list(stems.keys())

    mix_dir = song_dir / "mix"
    lead_out = mix_dir / "lead.mp3"
    backing_out = mix_dir / "backing.mp3"
    lead_ok = _run_ffmpeg_mix([stems[k] for k in lead_names], lead_out)
    backing_ok = _run_ffmpeg_mix([stems[k] for k in backing_names], backing_out)

    # Remove legacy .opus premixes once .mp3 is verified non-empty
    if lead_ok:
        old_lead = mix_dir / "lead.opus"
        if old_lead.exists():
            try:
                old_lead.unlink()
            except OSError:
                pass
    if backing_ok:
        old_backing = mix_dir / "backing.opus"
        if old_backing.exists():
            try:
                old_backing.unlink()
            except OSError:
                pass

    return {
        "hasMix": bool(lead_ok and backing_ok),
        "leadStems": lead_names,
        "backingStems": backing_names,
        "leadPath": "mix/lead.mp3" if lead_ok else None,
        "backingPath": "mix/backing.mp3" if backing_ok else None,
    }
