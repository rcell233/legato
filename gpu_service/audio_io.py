"""Standalone audio decoding and atomic file writing helpers (zero backend/ or NAS dependencies)."""

from __future__ import annotations

import json
import os
import subprocess
import threading
from pathlib import Path
from typing import Any

import numpy as np


def validate_audio_path(path: Path | str) -> Path:
    """Verify that an audio input file exists and is readable."""
    if not path:
        raise FileNotFoundError("Audio path is empty")
    candidate = Path(path)
    if not candidate.is_file():
        raise FileNotFoundError(f"Audio file not found: {candidate}")
    if candidate.stat().st_size <= 0:
        raise ValueError(f"Audio file is empty: {candidate}")
    return candidate.resolve()


def decode_audio_once(path: Path | str) -> tuple[Any, int]:
    """Decode audio file ONCE into float32 torch.Tensor [channels, samples] and sample_rate.

    Uses libsndfile (fast, direct) and falls back to ffmpeg for mp3/m4a/aac/opus
    or quirky headers that libsndfile cannot open.
    """
    import torch  # type: ignore[import-not-found]

    audio_path = validate_audio_path(path)

    try:
        import soundfile as sf  # type: ignore[import-not-found]

        data, sr = sf.read(str(audio_path), dtype="float32", always_2d=True)
        if data.size == 0 or sr <= 0:
            raise ValueError("Empty audio data from soundfile")
        return torch.from_numpy(data.T.copy()), int(sr)
    except Exception:
        return _decode_with_ffmpeg(audio_path, target_sr=44100)


def _decode_with_ffmpeg(audio_path: Path, target_sr: int = 44100) -> tuple[Any, int]:
    import torch  # type: ignore[import-not-found]

    cmd = [
        "ffmpeg",
        "-v",
        "error",
        "-i",
        str(audio_path),
        "-f",
        "f32le",
        "-acodec",
        "pcm_f32le",
        "-ac",
        "2",
        "-ar",
        str(target_sr),
        "pipe:1",
    ]
    proc = subprocess.run(cmd, capture_output=True, check=False)
    if proc.returncode != 0 or not proc.stdout:
        stderr = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(
            f"ffmpeg decode failed for {audio_path.name}: {stderr or f'exit {proc.returncode}'}"
        )
    samples = np.frombuffer(proc.stdout, dtype=np.float32)
    frames = len(samples) // 2
    if frames == 0:
        raise RuntimeError(f"ffmpeg decoded 0 frames for {audio_path.name}")
    stereo = samples[: frames * 2].reshape(frames, 2).T.copy()
    return torch.from_numpy(stereo), target_sr


def to_mono_resampled(wave: Any, sr: int, target_sr: int) -> Any:
    """Convert [channels, samples] -> mono [samples] at target_sr."""
    mono = wave.mean(0) if wave.ndim == 2 else wave
    if sr != target_sr:
        import torchaudio  # type: ignore[import-not-found]

        mono = torchaudio.functional.resample(mono, sr, target_sr)
    return mono.contiguous()


def to_stereo_resampled(wave: Any, sr: int, target_sr: int) -> Any:
    """Convert [channels, samples] -> stereo [2, samples] at target_sr."""
    if wave.ndim == 1:
        stereo = wave.unsqueeze(0).expand(2, -1).contiguous()
    elif wave.shape[0] >= 2:
        stereo = wave[:2]
    else:
        stereo = wave.expand(2, -1).contiguous()
    if sr != target_sr:
        import torchaudio  # type: ignore[import-not-found]

        stereo = torchaudio.functional.resample(stereo, sr, target_sr)
    return stereo.contiguous()


def write_json_atomic(path: Path, payload: Any) -> None:
    """Atomically write compact UTF-8 JSON to disk."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    try:
        tmp.write_text(
            json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        os.replace(tmp, path)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


def encode_wav_to_mp3_atomic(
    src_wav: Path,
    dst_mp3: Path,
    bitrate: str = "160k",
    sample_rate: int = 44100,
) -> None:
    """Encode a WAV stem into CBR MP3 (with Xing/Info header) atomically via ffmpeg libmp3lame."""
    dst_mp3.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst_mp3.with_name(f"{dst_mp3.name}.{os.getpid()}.{threading.get_ident()}.tmp.mp3")
    cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(src_wav),
        "-vn",
        "-c:a",
        "libmp3lame",
        "-b:a",
        str(bitrate),
        "-ar",
        str(sample_rate),
        "-write_xing",
        "1",
        "-f",
        "mp3",
        str(tmp),
    ]
    proc = subprocess.run(cmd, capture_output=True, check=False)
    if proc.returncode != 0 or not tmp.is_file() or tmp.stat().st_size == 0:
        tmp.unlink(missing_ok=True)
        stderr = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(
            f"ffmpeg MP3 encode failed for {src_wav.name}: {stderr or f'exit {proc.returncode}'}"
        )
    os.replace(tmp, dst_mp3)
