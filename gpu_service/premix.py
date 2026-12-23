"""Self-contained melody source detection, lead/backing stem selection, waveform peaks, and 1-pass WAV->MP3 premixing.

Zero imports from `backend/` so `gpu_service/` can be deployed completely standalone.
"""

from __future__ import annotations

import concurrent.futures
import logging
import os
import subprocess
import threading
import wave
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence

import numpy as np

logger = logging.getLogger(__name__)

STEM_NAMES: tuple[str, ...] = ("vocals", "bass", "drums", "guitar", "piano", "other")
DEFAULT_MP3_BITRATE = "160k"
DEFAULT_MP3_SAMPLE_RATE = 44100


def program_to_stem(program: int, is_drum: bool, name: str = "") -> str:
    """Map GM MIDI program + track name heuristic to 6-stem bucket (matches backend/analysis/melody_match.py)."""
    if is_drum:
        return "drums"
    low = (name or "").lower()
    if any(k in low for k in ("vocal", "voice", "choir", "sing")):
        return "vocals"
    if any(k in low for k in ("bass",)):
        return "bass"
    if any(k in low for k in ("guitar", "gtr")):
        return "guitar"
    if any(k in low for k in ("piano", "epiano", "keys", "keyboard", "harpsichord", "celesta")):
        return "piano"
    if 0 <= program <= 7:
        return "piano"
    if 24 <= program <= 31:
        return "guitar"
    if 32 <= program <= 39:
        return "bass"
    if 52 <= program <= 54:
        return "vocals"
    return "other"


def detect_melody_source(sheetsage_data: Mapping[str, Any] | None) -> str:
    """Classify dominant melody source as 'vocal', 'inst', or 'mixed'.

    This threshold controls stem selection. The library separately requires
    zero vocal notes for its instrumental filter. Accepts both raw sheetsage.json
    note keys ('track') and quantized score.json keys ('tr').
    Track 0 = vocal melody; non-zero = instrumental melody.
    """
    melody = (sheetsage_data or {}).get("melody") or []
    if not melody:
        return "inst"
    vocal_count = sum(1 for n in melody if int(n.get("tr", n.get("track", 1))) == 0)
    total = len(melody)
    if vocal_count >= total * 0.9:
        return "vocal"
    if vocal_count <= total * 0.1:
        return "inst"
    return "mixed"


def _match_melody_to_midi_stems(
    melody: Sequence[Mapping[str, Any]],
    midi_path: Path,
) -> dict[str, Any] | None:
    """Match SheetSage melody notes against multi-track MIDI to identify dominant instrumental stem."""
    if not melody or not midi_path.is_file() or midi_path.stat().st_size <= 0:
        return None

    try:
        import pretty_midi  # type: ignore[import-not-found]
    except ImportError:
        logger.debug("pretty_midi not installed; skipping MIDI-based lead stem refinement")
        return None

    try:
        pm = pretty_midi.PrettyMIDI(str(midi_path))
    except Exception as exc:
        logger.warning("Failed to parse MIDI %s for lead stem matching: %s", midi_path, exc)
        return None

    track_notes: list[tuple[int, str, str, list[tuple[float, float, int, int]]]] = []
    for ti, inst in enumerate(pm.instruments):
        if inst.is_drum or not inst.notes:
            continue
        name = inst.name or pretty_midi.program_to_instrument_name(inst.program)
        stem = program_to_stem(int(inst.program), False, name)
        ns = sorted(
            [(float(n.start), float(n.end), int(n.pitch), ni) for ni, n in enumerate(inst.notes)],
            key=lambda x: x[0],
        )
        track_notes.append((ti, name, stem, ns))

    stem_hits: dict[str, int] = {}
    matched_ids: set[tuple[int, int]] = set()

    for m in melody:
        mt0 = float(m.get("t", m.get("start", 0.0)))
        mt1 = float(m.get("tEnd", m.get("end", mt0)))
        mp = int(m.get("p", m.get("pitch", 60)))
        is_vocal = int(m.get("tr", m.get("track", 1))) == 0

        best_match: tuple[float, int, str, int] | None = None
        for ti, _name, stem, ns in track_notes:
            for s, e, p, ni in ns:
                if e < mt0 - 0.12:
                    continue
                if s > mt1 + 0.12:
                    break
                dp = abs(p - mp)
                if dp != 0 and dp != 12:
                    continue
                overlap = min(e, mt1) - max(s, mt0)
                onset_diff = abs(s - mt0)
                if overlap < -0.05 and onset_diff > 0.12:
                    continue
                score = (2.0 if dp == 0 else 0.8) + max(0.0, overlap) - onset_diff * 2.0
                if best_match is None or score > best_match[0]:
                    best_match = (score, ti, stem, ni)

        if best_match is not None:
            _, ti, stem, ni = best_match
            eff_stem = "vocals" if is_vocal else stem
            stem_hits[eff_stem] = stem_hits.get(eff_stem, 0) + 1
            matched_ids.add((ti, ni))
        else:
            eff_stem = "vocals" if is_vocal else "other"
            stem_hits[eff_stem] = stem_hits.get(eff_stem, 0) + 1

    total = max(1, len(melody))
    dominant_stem = max(stem_hits.items(), key=lambda kv: kv[1])[0] if stem_hits else "vocals"
    inst_counts = {k: v for k, v in stem_hits.items() if k not in ("vocals", "drums", "bass")}
    dominant_inst_stem = max(inst_counts.items(), key=lambda kv: kv[1])[0] if inst_counts else "other"

    return {
        "totalMelodyNotes": len(melody),
        "matchedNotes": len(matched_ids),
        "matchRatio": round(len(matched_ids) / total, 3),
        "dominantStem": dominant_stem,
        "dominantInstStem": dominant_inst_stem,
        "stemCounts": stem_hits,
    }


def select_lead_and_backing_stems(
    sheetsage_data: Mapping[str, Any] | None,
    midi_path: Path | str | None,
    available_stems: Iterable[str] | Mapping[str, Any],
) -> dict[str, Any]:
    """Assign complementary leadStems and backingStems matching backend/analysis/mix.py & melody_match.py."""
    avail_list = list(available_stems.keys()) if isinstance(available_stems, Mapping) else list(available_stems)
    avail_set = set(avail_list)
    melody_source = detect_melody_source(sheetsage_data)

    if not avail_list:
        return {
            "melodySource": melody_source,
            "leadStems": [],
            "backingStems": [],
            "matchRatio": None,
        }

    melody = (sheetsage_data or {}).get("melody") or []
    match_data: dict[str, Any] | None = None
    if midi_path and melody:
        match_data = _match_melody_to_midi_stems(melody, Path(midi_path))

    lead_names: list[str] = []
    if melody_source in ("vocal", "mixed") and "vocals" in avail_set:
        lead_names.append("vocals")
    else:
        dom = (match_data or {}).get("dominantInstStem") or (match_data or {}).get("dominantStem")
        if dom and dom in avail_set and dom not in ("drums", "bass"):
            lead_names.append(dom)
        elif "other" in avail_set:
            lead_names.append("other")
        elif "vocals" in avail_set:
            lead_names.append("vocals")
        else:
            lead_names.append(avail_list[0])

    # Preserve canonical STEM_NAMES order, followed by any extra stems
    ordered_avail = [k for k in STEM_NAMES if k in avail_set] + [
        k for k in avail_list if k not in STEM_NAMES
    ]
    backing_names = [k for k in ordered_avail if k not in lead_names]
    if not backing_names:
        backing_names = list(ordered_avail)

    return {
        "melodySource": melody_source,
        "leadStems": lead_names,
        "backingStems": backing_names,
        "matchRatio": match_data.get("matchRatio") if match_data else None,
    }


def _normalize_peaks(peaks: list[float], bins: int) -> list[float]:
    if not peaks:
        return [0.0] * bins
    m = max(peaks)
    if m <= 1e-6:
        return [0.0] * bins
    return [round(min(1.0, p / m), 3) for p in peaks]


def _compute_peaks_stdlib_wav(wav_path: Path, bins: int) -> list[float] | None:
    """Pure-Python PCM WAV reader fallback when soundfile is unavailable."""
    try:
        with wave.open(str(wav_path), "rb") as wf:
            n_frames = wf.getnframes()
            sampwidth = wf.getsampwidth()
            n_channels = wf.getnchannels()
            if n_frames <= 0 or sampwidth not in (1, 2, 4):
                return None
            step = max(1, n_frames // bins)
            read_frames = min(step, 4096)
            peaks: list[float] = []
            for i in range(bins):
                wf.setpos(min(n_frames - 1, i * step))
                raw = wf.readframes(read_frames)
                if not raw:
                    peaks.append(0.0)
                    continue
                if sampwidth == 2:
                    arr = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
                elif sampwidth == 4:
                    arr = np.frombuffer(raw, dtype=np.int32).astype(np.float32) / 2147483648.0
                else:
                    arr = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
                if arr.size == 0 or n_channels <= 0:
                    peaks.append(0.0)
                else:
                    peaks.append(float(np.sqrt(np.mean(arr * arr))))
            return _normalize_peaks(peaks, bins)
    except Exception:
        return None


def _compute_peaks_ffmpeg(stem_path: Path, bins: int = 60) -> list[float]:
    """Fast ffmpeg raw PCM fallback for formats soundfile cannot seek/read."""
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
        res = subprocess.run(cmd, capture_output=True, check=False)
    except FileNotFoundError:
        return [0.0] * bins
    if res.returncode != 0 or not res.stdout:
        return [0.0] * bins
    samples = np.frombuffer(res.stdout, dtype=np.float32)
    if samples.size == 0:
        return [0.0] * bins
    chunks = np.array_split(samples, bins)
    peaks = [float(np.sqrt(np.mean(c * c))) if c.size > 0 else 0.0 for c in chunks]
    return _normalize_peaks(peaks, bins)


def compute_single_stem_peaks(stem_path: Path, bins: int = 60) -> list[float]:
    """Compute normalized RMS envelope (0..1) for one stem audio file."""
    bins = max(1, int(bins))
    try:
        import soundfile as sf  # type: ignore[import-not-found]

        info = sf.info(str(stem_path))
        frames = info.frames
        if frames > 0:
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
            return _normalize_peaks(peaks, bins)
    except Exception:
        pass

    wav_peaks = _compute_peaks_stdlib_wav(stem_path, bins=bins)
    if wav_peaks is not None:
        return wav_peaks
    return _compute_peaks_ffmpeg(stem_path, bins=bins)


def compute_stem_peaks(
    wav_map: Mapping[str, Path | str],
    bins: int = 60,
) -> dict[str, list[float]]:
    """Compute stem_peaks.json mapping {stem_name: [float, ...]} across all provided stems."""
    ordered_keys = [k for k in STEM_NAMES if k in wav_map] + [
        k for k in wav_map if k not in STEM_NAMES
    ]
    result: dict[str, list[float]] = {}
    for name in ordered_keys:
        result[name] = compute_single_stem_peaks(Path(wav_map[name]), bins=bins)
    return result


def _run_ffmpeg_mix(
    inputs: Sequence[Path],
    out_path: Path,
    bitrate: str = DEFAULT_MP3_BITRATE,
    sample_rate: int = DEFAULT_MP3_SAMPLE_RATE,
) -> bool:
    """Mix one or more raw WAV files directly to a single CBR MP3 atomically in 1 pass."""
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
                str(bitrate),
                "-ar",
                str(sample_rate),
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
                str(bitrate),
                "-ar",
                str(sample_rate),
                "-write_xing",
                "1",
                "-f",
                "mp3",
                str(tmp_path),
            ]
        )

    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0 or not tmp_path.exists() or tmp_path.stat().st_size <= 0:
        logger.warning("ffmpeg premix failed for %s: %s", out_path, res.stderr.strip())
        tmp_path.unlink(missing_ok=True)
        return False

    os.replace(tmp_path, out_path)
    return True


def premix_wavs_to_mp3(
    wav_map: Mapping[str, Path | str],
    lead_stems: Sequence[str],
    backing_stems: Sequence[str],
    out_dir: Path | str,
    bitrate: str = DEFAULT_MP3_BITRATE,
    sample_rate: int = DEFAULT_MP3_SAMPLE_RATE,
) -> dict[str, Any]:
    """Encode mix/lead.mp3 and mix/backing.mp3 directly from raw WAV stems in 1 pass (parallel)."""
    out_root = Path(out_dir)
    mix_dir = out_root / "mix"
    mix_dir.mkdir(parents=True, exist_ok=True)

    lead_list = [k for k in lead_stems if k in wav_map]
    backing_list = [k for k in backing_stems if k in wav_map]
    if not lead_list or not backing_list:
        raise ValueError(
            f"Invalid stem assignment for premix: lead={lead_list}, backing={backing_list}, "
            f"available={sorted(wav_map.keys())}"
        )

    lead_inputs = [Path(wav_map[k]) for k in lead_list]
    backing_inputs = [Path(wav_map[k]) for k in backing_list]
    lead_out = mix_dir / "lead.mp3"
    backing_out = mix_dir / "backing.mp3"

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        f_lead = pool.submit(_run_ffmpeg_mix, lead_inputs, lead_out, bitrate, sample_rate)
        f_backing = pool.submit(_run_ffmpeg_mix, backing_inputs, backing_out, bitrate, sample_rate)
        lead_ok = f_lead.result()
        backing_ok = f_backing.result()

    if not (lead_ok and backing_ok):
        raise RuntimeError(
            f"Premix encoding failed (lead_ok={lead_ok}, backing_ok={backing_ok})"
        )

    return {
        "hasMix": True,
        "leadStems": lead_list,
        "backingStems": backing_list,
        "leadPath": "mix/lead.mp3",
        "backingPath": "mix/backing.mp3",
    }
