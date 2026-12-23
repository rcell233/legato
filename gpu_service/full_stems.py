"""Phase 2 (full_stems): 6-stem separation + multi-track AMT + direct 1-pass WAV->MP3 lead/backing premix.

WAN optimization:
- Keeps raw separated WAV stems in a temporary job scratch directory.
- Computes `analysis/stem_peaks.json` directly from raw WAVs.
- Selects lead vs backing stems using `gpu_service.premix` and encodes `mix/lead.mp3` &
  `mix/backing.mp3` directly from the raw WAVs in 1 pass (zero MP3->MP3 double-lossy
  transcoding and zero 6-stem WAN transfer bloat!).
- Only encodes `stems/{vocals,bass,drums,guitar,piano,other}.mp3` when `include_stems=True`.
"""

from __future__ import annotations

import concurrent.futures
import functools
import inspect
import os
import shutil
import tempfile
import time
from pathlib import Path
from typing import Any, Callable, Mapping

from .audio_io import encode_wav_to_mp3_atomic, validate_audio_path, write_json_atomic
from .config import GpuServiceConfig, configure_runtime_env, resolve_device
from .premix import (
    DEFAULT_MP3_BITRATE,
    STEM_NAMES,
    compute_stem_peaks,
    premix_wavs_to_mp3,
    select_lead_and_backing_stems,
)
from .score_fast import CancelCheck, JobCancelledError, ProgressCallback

EXPECTED_STEMS = STEM_NAMES


def _check_cancelled(cancel_check: CancelCheck | None) -> None:
    if cancel_check is not None and cancel_check():
        raise JobCancelledError("Job cancelled")


class FullStemsPipeline:
    """Runs tsumugi 6-stem separation + multi-track AMT + 1-pass WAV->MP3 lead/backing premix."""

    def __init__(self, cfg: GpuServiceConfig | None = None) -> None:
        self.cfg = configure_runtime_env(cfg)
        self._infer_stem = None
        self._orig_separate = None
        self._orig_run_inference = None
        self._orig_resolve_model = None
        self._active_progress: ProgressCallback | None = None
        self._active_cancel: CancelCheck | None = None
        self._stem_index: int = 0
        self._stem_total: int = len(EXPECTED_STEMS)

    @property
    def is_loaded(self) -> bool:
        return self._infer_stem is not None

    def load(self) -> None:
        if self._infer_stem is not None:
            return
        from instrument_agnostic_amt.cli import infer_stem  # type: ignore[import-not-found]

        self._infer_stem = infer_stem
        self._orig_separate = getattr(infer_stem, "_separate_one_file", None)
        self._orig_run_inference = infer_stem.infer.run_inference
        self._orig_resolve_model = infer_stem.resolve_stem_model_type
        self._install_hooks()

    def _install_hooks(self) -> None:
        infer_stem = self._infer_stem
        assert infer_stem is not None

        # stem-splitter has a separate compile switch from Tsumugi AMT.
        # Avoid rebuilding its fullgraph kernels on short-lived GPU workers.
        if os.environ.get("GPU_COMPILE_SEPARATOR") == "0":
            infer_stem.SeparationConfig = functools.partial(
                infer_stem.SeparationConfig, torch_compile=False
            )

        # Hook 1: stem separation batch progress (5% -> 35%)
        orig_sep = self._orig_separate
        if orig_sep is not None:
            try:
                has_on_batch = "on_batch" in inspect.signature(orig_sep).parameters
            except (TypeError, ValueError):
                has_on_batch = False
            if has_on_batch:

                def _on_batch(done: int, total: int) -> None:
                    _check_cancelled(self._active_cancel)
                    cb = self._active_progress
                    if cb and total > 0:
                        pct = 5.0 + 30.0 * min(1.0, done / total)
                        cb(pct, "separate", f"6 轨分离 ({done}/{total})")

                infer_stem._separate_one_file = functools.partial(orig_sep, on_batch=_on_batch)

        # Hook 2: per-stem AMT progress (35% -> 78%)
        orig_run = self._orig_run_inference
        orig_resolve = self._orig_resolve_model
        current = {"stem": None}

        def _resolve(stem_name: str):
            current["stem"] = stem_name
            return orig_resolve(stem_name)

        def _run_inference(*args, **kwargs):
            _check_cancelled(self._active_cancel)
            stem = current["stem"] or "stem"
            cb = self._active_progress
            idx = self._stem_index
            self._stem_index += 1
            base_pct = 35.0 + (43.0 * idx / max(1, self._stem_total))
            if cb:
                cb(base_pct, "transcribe", f"转写分轨: {stem}")
            result = orig_run(*args, **kwargs)
            end_pct = 35.0 + (43.0 * self._stem_index / max(1, self._stem_total))
            if cb:
                cb(end_pct, "transcribe", f"完成分轨: {stem}")
            return result

        infer_stem.resolve_stem_model_type = _resolve
        infer_stem.infer.run_inference = _run_inference

    def _find_stem_wavs(self, stem_dir: Path, audio_stem: str) -> dict[str, Path]:
        """Locate separated WAV stems produced by tsumugi inside stem_dir."""
        found: dict[str, Path] = {}
        for folder in (stem_dir / audio_stem, stem_dir):
            if not folder.is_dir():
                continue
            for wav in sorted(folder.glob("*.wav")):
                low = wav.stem.lower()
                for name in EXPECTED_STEMS:
                    if low == name or low.endswith(f"_{name}") or low.endswith(f"-{name}"):
                        found.setdefault(name, wav)
                        break
            if found:
                break
        return found

    def run(
        self,
        audio_path: Path | str,
        out_dir: Path | str,
        sheetsage_data: Mapping[str, Any] | None = None,
        mp3_bitrate: str = DEFAULT_MP3_BITRATE,
        peak_bins: int = 60,
        include_stems: bool = False,
        on_progress: ProgressCallback | None = None,
        cancel_check: CancelCheck | None = None,
    ) -> dict[str, Any]:
        """Run tsumugi 6-stem separation + AMT + 1-pass WAV->MP3 premix & stem peaks."""
        import torch  # type: ignore[import-not-found]

        def _emit(pct: float, step: str, label: str) -> None:
            if on_progress is not None:
                on_progress(pct, step, label)

        _check_cancelled(cancel_check)
        self.load()
        assert self._infer_stem is not None

        t0 = time.monotonic()
        audio_file = validate_audio_path(audio_path)
        out_root = Path(out_dir).resolve()
        analysis_dir = out_root / "analysis"
        analysis_dir.mkdir(parents=True, exist_ok=True)

        work_dir = Path(tempfile.mkdtemp(prefix="_tsumugi_work_", dir=str(out_root)))
        prev_cwd = os.getcwd()

        self._active_progress = on_progress
        self._active_cancel = cancel_check
        self._stem_index = 0
        self._stem_total = len(EXPECTED_STEMS)

        try:
            _emit(4.0, "separate", "开始 6 轨分离 (stem_splitter)")

            # tsumugi resolves checkpoints/ relative to TSUMUGI_DIR
            if self.cfg.tsumugi_dir.is_dir():
                os.chdir(self.cfg.tsumugi_dir)
            device = resolve_device(self.cfg.device)

            result = self._infer_stem.run_stem_separated_transcription(
                audio_file,
                output_root=work_dir,
                refine_instruments=True,
                predict_velocity=True,
                predict_beat_chord=True,
                cleanup_separated_stems=False,
                amp=device.startswith("cuda"),
                window_batch_size=self.cfg.window_batch_size,
                merge_onset_ms=50.0,
                semi_crf_backend="auto",
                compile_model=False,
                compile_velocity=False,
                device=device,
            )

            _check_cancelled(cancel_check)
            merged_midi = Path(result["merged_midi_path"])
            if not merged_midi.is_file():
                raise RuntimeError(f"tsumugi did not produce merged MIDI: {merged_midi}")

            _emit(80.0, "save_midi", "保存多轨 MIDI")
            dst_midi = analysis_dir / "tsumugi.mid"
            tmp_midi = dst_midi.with_suffix(".mid.tmp")
            shutil.copy2(merged_midi, tmp_midi)
            os.replace(tmp_midi, dst_midi)

            stem_dir = Path(result["stem_dir"])
            stem_wavs = self._find_stem_wavs(stem_dir, audio_file.stem)
            missing_stems = [name for name in EXPECTED_STEMS if name not in stem_wavs]
            if missing_stems:
                raise RuntimeError(
                    f"Incomplete 6-stem separation: missing {missing_stems} "
                    f"(got {sorted(stem_wavs.keys())})"
                )

            _check_cancelled(cancel_check)
            _emit(84.0, "peaks", "计算 6 轨波形包络 (stem_peaks)")
            stem_peaks = compute_stem_peaks(stem_wavs, bins=peak_bins)
            write_json_atomic(analysis_dir / "stem_peaks.json", stem_peaks)

            _check_cancelled(cancel_check)
            _emit(88.0, "premix", "一步混音 lead/backing 160kbps MP3")
            selection = select_lead_and_backing_stems(
                sheetsage_data=sheetsage_data,
                midi_path=dst_midi,
                available_stems=stem_wavs,
            )
            mix_info = premix_wavs_to_mp3(
                wav_map=stem_wavs,
                lead_stems=selection["leadStems"],
                backing_stems=selection["backingStems"],
                out_dir=out_root,
                bitrate=mp3_bitrate,
            )

            artifacts: dict[str, str] = {
                "tsumugi_midi": "analysis/tsumugi.mid",
                "stem_peaks": "analysis/stem_peaks.json",
                "mix_lead": mix_info["leadPath"],
                "mix_backing": mix_info["backingPath"],
            }

            saved_stems: dict[str, str] = {}
            if include_stems:
                _check_cancelled(cancel_check)
                _emit(93.0, "encode_stems", "编码附加 6 轨 MP3 分离音频")
                stems_out_dir = out_root / "stems"
                stems_out_dir.mkdir(parents=True, exist_ok=True)

                def _encode_one(item: tuple[str, Path]) -> tuple[str, str]:
                    name, wav_path = item
                    dst = stems_out_dir / f"{name}.mp3"
                    encode_wav_to_mp3_atomic(wav_path, dst, bitrate=mp3_bitrate, sample_rate=44100)
                    return name, f"stems/{name}.mp3"

                with concurrent.futures.ThreadPoolExecutor(
                    max_workers=min(6, len(stem_wavs))
                ) as pool:
                    for name, rel in pool.map(_encode_one, sorted(stem_wavs.items())):
                        saved_stems[name] = rel
                        artifacts[f"stem_{name}"] = rel

            _emit(99.0, "stems_done", "分离与混音完成")
            elapsed = round(time.monotonic() - t0, 3)

            return {
                "elapsed_sec": elapsed,
                "stem_count": len(stem_wavs),
                "stems": sorted(stem_wavs.keys()),
                "melodySource": selection["melodySource"],
                "mix": {
                    "leadStems": selection["leadStems"],
                    "backingStems": selection["backingStems"],
                },
                "matchRatio": selection.get("matchRatio"),
                "beat_source": result.get("beat_source"),
                "instruments_refined": bool(result.get("instruments_refined")),
                "velocity_predicted": bool(result.get("velocity_predicted")),
                "beat_chord_predicted": bool(result.get("beat_chord_predicted")),
                "included_stems": bool(include_stems),
                "artifacts": artifacts,
            }
        finally:
            self._active_progress = None
            self._active_cancel = None
            os.chdir(prev_cwd)
            shutil.rmtree(work_dir, ignore_errors=True)
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
