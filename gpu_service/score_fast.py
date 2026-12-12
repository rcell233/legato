"""Phase 1 (score_fast): Persistent GPU pipeline for SheetSage2-Refined (single MERT pass) + Tsumugi-Chords.

Standalone module with zero `backend/` imports and lazy ML imports so it can be
imported safely on CPU-only environments.
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from typing import Any, Callable

import numpy as np

from .audio_io import (
    decode_audio_once,
    to_mono_resampled,
    to_stereo_resampled,
    validate_audio_path,
    write_json_atomic,
)
from .config import GpuServiceConfig, configure_runtime_env, resolve_device

ProgressCallback = Callable[[float, str, str], None]
CancelCheck = Callable[[], bool]


class JobCancelledError(RuntimeError):
    """Raised when a running inference job is cancelled mid-flight."""


def _check_cancelled(cancel_check: CancelCheck | None) -> None:
    if cancel_check is not None and cancel_check():
        raise JobCancelledError("Job cancelled")


class ScoreFastPipeline:
    """Loads MERT encoder + beat/melody/section/key/chord heads + Tsumugi-Chords ONCE into GPU VRAM.

    For each song:
    - Decodes audio from disk ONCE (libsndfile with ffmpeg fallback)
    - Runs ONE MERT encoder pass across 30s windows
    - Decodes beats, downbeats, bars, meters, melody (+ per-note confidence), sections, keys
    - Runs Tsumugi-Chords using the already-computed beats/downbeats/keys (no redundant MERT pass)
    - Atomically writes analysis/sheetsage.json (plus optional subset files)
    """

    def __init__(self, cfg: GpuServiceConfig | None = None) -> None:
        self.cfg = configure_runtime_env(cfg)
        self._loaded = False

        self.device: Any = None
        self.encoder = None
        self.beats = None
        self.melody_head = None
        self.melody_decoder = None
        self.section_model = None
        self.section_priors = None
        self.section_decoding: dict[str, Any] = {}
        self.chord_head = None
        self.key_model = None
        self.key_boundary_weight: float = 1.0
        self.key_bias: np.ndarray | None = None
        self.key_min_bars: int = 4
        self.chords_model = None
        self.chords_decoder = None
        self.chords_rate: int = 25_600
        self.model_meta: dict[str, Any] = {}

    @property
    def is_loaded(self) -> bool:
        return self._loaded

    def load(self) -> None:
        if self._loaded:
            return

        t0 = time.monotonic()
        import torch  # type: ignore[import-not-found]
        from sheetsage2_refined.beats import HeadBeats, load_encoder  # type: ignore[import-not-found]
        from sheetsage2_refined.heads import load_head  # type: ignore[import-not-found]
        from sheetsage2_refined.keys import KEYS, load_keys  # type: ignore[import-not-found]
        from sheetsage2_refined.melody import HeadMelody  # type: ignore[import-not-found]
        from sheetsage2_refined.pipeline import DEFAULT_MODEL, mode_bias, model_folder  # type: ignore[import-not-found]
        from sheetsage2_refined.sections import load_sections  # type: ignore[import-not-found]
        from sheetsage2_refined.theory import MODES  # type: ignore[import-not-found]

        self.device = torch.device(resolve_device(self.cfg.device))

        def _all_files(config: dict) -> list[str]:
            return [
                config["base_weights"],
                config["beat_tracker"]["head"],
                config["melody_tracker"]["head"],
                config["section_tracker"]["head"],
                config["key_tracker"]["head"],
                config["rescoring"]["quality"]["head"],
            ]

        folder = model_folder(DEFAULT_MODEL, None, _all_files)
        config = json.loads((folder / "config.json").read_text(encoding="utf-8"))

        # 1. Single shared MERT encoder
        self.encoder = load_encoder(folder / config["base_weights"], self.device)

        # 2. Beat head
        beat_head = load_head(folder / config["beat_tracker"]["head"], self.device)
        self.beats = HeadBeats(self.encoder, beat_head, self.device)

        # 3. Melody head + decoder
        mel_cfg = config["melody_tracker"]
        self.melody_head = load_head(folder / mel_cfg["head"], self.device)
        self.melody_decoder = HeadMelody(
            self.encoder,
            self.melody_head,
            self.device,
            self.melody_head.line is not None,
            **(mel_cfg.get("decoding") or {}),
        )
        self.melody_decoder.fast_equal_moves = True

        # 4. Section head
        sec_cfg = config["section_tracker"]
        self.section_model, self.section_priors = load_sections(folder / sec_cfg["head"], self.device)
        self.section_decoding = dict(sec_cfg.get("decoding") or {})

        # 5. Chord helper head + Key model
        self.chord_head = load_head(folder / config["rescoring"]["quality"]["head"], self.device)
        key_cfg = config["key_tracker"]
        self.key_model = load_keys(folder / key_cfg["head"], self.device)
        key_dec = dict(key_cfg.get("decoding") or {})
        if key_dec.get("local_weight") is not None:
            self.key_model.config["local_weight"] = key_dec["local_weight"]
        per_mode = mode_bias(key_dec.get("mode_tau", 0.0), config.get("mode_counts"))
        self.key_bias = (
            None if per_mode is None else np.array([per_mode[MODES.index(mode)] for _, mode in KEYS])
        )
        self.key_boundary_weight = float(key_dec.get("boundary_weight", 1.0))
        self.key_min_bars = int(key_dec.get("min_bars") or 4)

        # 6. Tsumugi-Chords — uses our already-computed beats/downbeats/keys
        chords_loaded = False
        if self.cfg.tsumugi_chords_weights.is_dir():
            try:
                from tsumugi_chords.axis import RATE as CHORDS_RATE  # type: ignore[import-not-found]
                from tsumugi_chords.decode import ChordDecoder  # type: ignore[import-not-found]
                from tsumugi_chords.note_chords import load_note_chords  # type: ignore[import-not-found]

                c_cfg = json.loads(
                    (self.cfg.tsumugi_chords_weights / "config.json").read_text(encoding="utf-8")
                )
                c_trk = c_cfg["chord_tracker"]
                self.chords_model = load_note_chords(
                    self.cfg.tsumugi_chords_weights / c_trk["model"],
                    self.device,
                )
                self.chords_decoder = ChordDecoder(
                    self.cfg.tsumugi_chords_weights / c_trk["tables"],
                    self.cfg.tsumugi_chords_weights / c_trk["bigram"],
                    c_trk["decoding"],
                )
                self.chords_rate = int(CHORDS_RATE)
                chords_loaded = True
            except Exception as exc:
                print(
                    f"[score_fast] Warning: failed to load Tsumugi-Chords ({exc}); continuing without it",
                    file=sys.stderr,
                    flush=True,
                )

        self.model_meta = {
            "sheetsage": config.get("name", "SheetSage2-Refined"),
            "sheetsage_heads": {
                "beat": config["beat_tracker"]["head"],
                "melody": mel_cfg["head"],
                "section": sec_cfg["head"],
                "key": key_cfg["head"],
            },
            "chords": "Tsumugi-Chords" if chords_loaded else "none",
            "device": str(self.device),
        }
        self._loaded = True
        print(
            f"[score_fast] Loaded MERT + 4 SheetSage heads + Tsumugi-Chords={chords_loaded} "
            f"on {self.device} in {time.monotonic() - t0:.2f}s",
            file=sys.stderr,
            flush=True,
        )

    @property
    def sample_rate(self) -> int:
        assert self.encoder is not None
        return int(self.encoder.config.sample_rate)

    def run(
        self,
        audio_path: Path | str,
        out_dir: Path | str,
        on_progress: ProgressCallback | None = None,
        cancel_check: CancelCheck | None = None,
        predecoded: tuple[Any, int] | None = None,
    ) -> dict[str, Any]:
        """Run complete Phase 1 analysis for one song and write artifacts atomically."""
        import torch  # type: ignore[import-not-found]

        with torch.no_grad():
            return self._run_no_grad(
                audio_path=audio_path,
                out_dir=out_dir,
                on_progress=on_progress,
                cancel_check=cancel_check,
                predecoded=predecoded,
            )

    def _run_no_grad(
        self,
        audio_path: Path | str,
        out_dir: Path | str,
        on_progress: ProgressCallback | None = None,
        cancel_check: CancelCheck | None = None,
        predecoded: tuple[Any, int] | None = None,
    ) -> dict[str, Any]:
        import torch  # type: ignore[import-not-found]
        from sheetsage2_refined.beats import encode_windows  # type: ignore[import-not-found]
        from sheetsage2_refined.heads import CHUNK, FRAME_RATE, LINE, MELODY_LOWEST, OFFSETS  # type: ignore[import-not-found]
        from sheetsage2_refined.keys import decode as decode_keys, key_inputs, key_name  # type: ignore[import-not-found]
        from sheetsage2_refined.model import WINDOW_SECONDS  # type: ignore[import-not-found]
        from sheetsage2_refined.sections import (  # type: ignore[import-not-found]
            BLOCKS,
            LABELS,
            bar_layout,
            beat_features,
            beat_spans,
            collate,
            model_inputs,
            pool,
            segments as decode_sections,
        )
        from sheetsage2_refined.transcribe import autocast  # type: ignore[import-not-found]

        def _emit(pct: float, step: str, label: str) -> None:
            if on_progress is not None:
                on_progress(pct, step, label)

        _check_cancelled(cancel_check)
        self.load()
        assert self.device is not None
        assert self.encoder is not None
        assert self.beats is not None
        assert self.melody_head is not None
        assert self.melody_decoder is not None
        assert self.section_model is not None
        assert self.section_priors is not None
        assert self.chord_head is not None
        assert self.key_model is not None

        t0 = time.monotonic()
        audio_file = validate_audio_path(audio_path)
        out_root = Path(out_dir)
        analysis_dir = out_root / "analysis"
        analysis_dir.mkdir(parents=True, exist_ok=True)

        _emit(5.0, "decode", "解码音频")
        if predecoded is not None:
            raw_wave, raw_sr = predecoded
        else:
            raw_wave, raw_sr = decode_audio_once(audio_file)

        duration = round(float(raw_wave.shape[-1]) / float(raw_sr), 4)
        wave_24k = to_mono_resampled(raw_wave, raw_sr, self.sample_rate)
        if len(wave_24k) < self.sample_rate // 2:
            raise ValueError(f"Audio too short ({duration:.2f}s): {audio_file.name}")

        wave_chords = (
            to_stereo_resampled(raw_wave, raw_sr, self.chords_rate)
            if self.chords_model is not None
            else None
        )
        del raw_wave

        _check_cancelled(cancel_check)
        _emit(15.0, "mert", "提取音频特征 (MERT)")

        window_samples = round(float(WINDOW_SECONDS) * self.sample_rate)
        est_windows = max(1, (len(wave_24k) + window_samples - 1) // window_samples)

        groups: list[Any] = []
        beat_outs: list[dict[str, Any]] = []
        melody_outs: list[dict[str, Any]] = []
        chord_outs: list[Any] = []

        for idx, (states, keep) in enumerate(encode_windows(self.encoder, wave_24k, self.device)):
            _check_cancelled(cancel_check)
            groups.append(
                torch.stack(
                    [torch.stack(states[lo:hi]).float().mean(0)[0] for lo, hi in BLOCKS], 1
                )[:keep].half()
            )
            beat_outs.append({k: v[:, :keep] for k, v in self.beats.head(states, CHUNK).items()})
            melody_outs.append({k: v[:, :keep] for k, v in self.melody_head(states, CHUNK).items()})
            c = self.chord_head(states, CHUNK)
            chord_outs.append(
                torch.cat(
                    [
                        torch.softmax(c["root"].float(), -1),
                        torch.softmax(c["bass"].float(), -1),
                        torch.sigmoid(c["tones"].float()),
                    ],
                    -1,
                )[0, :keep].cpu()
            )
            del states
            pct = 15.0 + 40.0 * min(1.0, (idx + 1) / est_windows)
            _emit(pct, "mert", "提取音频特征 (MERT)")

        del wave_24k
        if not beat_outs:
            raise ValueError(f"MERT encoder produced 0 windows for {audio_file.name}")

        _check_cancelled(cancel_check)
        _emit(58.0, "beats", "追踪节拍与小节")

        b_cat = {k: torch.cat([o[k] for o in beat_outs], 1)[0].float().cpu() for k in beat_outs[0]}
        beat_probs: dict[str, np.ndarray] = {k: torch.sigmoid(b_cat[k]).numpy() for k in ("beat", "downbeat")}
        beat_probs |= {
            k: torch.softmax(b_cat[k], -1).numpy()
            for k in ("bar_beats", "beats_left", "bar_unit")
            if k in b_cat
        }
        beat_probs |= {k: b_cat[k].numpy() for k in OFFSETS if k in b_cat}
        del beat_outs, b_cat

        tracked = self.beats.track_probabilities(beat_probs)
        beats_arr = np.asarray(tracked["beats"], dtype=np.float64)
        downbeats_arr = np.asarray(tracked["downbeats"], dtype=np.float64)

        _check_cancelled(cancel_check)
        _emit(66.0, "melody", "识别主旋律")

        m_cat = {k: torch.cat([o[k] for o in melody_outs], 1)[0].float().cpu() for k in melody_outs[0]}
        del melody_outs

        mel_probs: dict[str, np.ndarray] = {
            k: torch.sigmoid(m_cat[k]).numpy()
            for k in ("melody", "melody_on", "melody_vocal")
            if k in m_cat
        }
        mel_probs |= {k: torch.softmax(m_cat[k], -1).numpy() for k in LINE if k in m_cat}
        if "melody_offset" in m_cat:
            mel_probs["melody_offset"] = m_cat["melody_offset"].numpy()

        pitch_probs_np = mel_probs["melody_pitch"]
        sung_np = (1.0 - pitch_probs_np[:, 0]) * mel_probs["melody_vocal"]
        del m_cat

        raw_notes = self.melody_decoder.notes(mel_probs)
        melody_notes: list[dict[str, Any]] = []
        n_frames = pitch_probs_np.shape[0]
        n_classes = pitch_probs_np.shape[1]
        for note in raw_notes:
            s_t = float(note["start"])
            e_t = float(note["end"])
            pitch = int(note["pitch"])
            f0 = max(0, min(n_frames - 1, int(round(s_t * FRAME_RATE))))
            f1 = max(f0 + 1, min(n_frames, int(round(e_t * FRAME_RATE))))
            cls_idx = pitch - MELODY_LOWEST + 1
            if 1 <= cls_idx < n_classes:
                conf = float(np.mean(pitch_probs_np[f0:f1, cls_idx]))
            else:
                conf = 0.75
            melody_notes.append(
                {
                    "start": round(s_t, 4),
                    "end": round(e_t, 4),
                    "pitch": pitch,
                    "track": int(note.get("track", 0)),
                    "steps": int(note.get("steps", 1)),
                    "pos": int(note.get("pos", 0)),
                    "confidence": round(max(0.05, min(0.99, conf)), 3),
                }
            )

        frames_dict = {
            "probs": beat_probs,
            "states": torch.cat(groups).cpu(),
            "pitch": pitch_probs_np,
            "sung": sung_np,
            "chord": torch.cat(chord_outs),
            "duration": duration,
        }
        del groups, chord_outs

        _check_cancelled(cancel_check)
        _emit(74.0, "sections", "识别段落结构与调性")

        sections_list: list[dict[str, Any]] = []
        keys_list: list[dict[str, Any]] = []

        if len(beats_arr) >= 2 and len(downbeats_arr) >= 1:
            b_feats = beat_features(frames_dict, beats_arr)
            bar_start_idx = bar_layout(beats_arr, downbeats_arr)[1]
            bar_start = beats_arr[bar_start_idx]
            edges = np.append(bar_start, max(duration, float(beats_arr[-1])))

            sec_inputs = model_inputs({"beats": beats_arr, "downbeats": downbeats_arr, **b_feats})
            sec_batch = {k: v.to(self.device) for k, v in collate([sec_inputs]).items()}
            with autocast(self.device):
                sec_out = self.section_model(sec_batch)
            label_logp = torch.log_softmax(sec_out["label"][0].float(), -1).cpu().numpy()
            sec_boundary_p = torch.sigmoid(sec_out["boundary"][0].float()).cpu().numpy()
            for s, e, label_idx in decode_sections(
                label_logp, sec_boundary_p, self.section_priors, **self.section_decoding
            ):
                sections_list.append(
                    {
                        "start": round(float(edges[s]), 4),
                        "end": round(float(edges[e]), 4),
                        "label": LABELS[label_idx],
                        "bars": int(e - s),
                    }
                )

            chord_pooled = (
                pool(frames_dict["chord"], beat_spans(beats_arr, len(frames_dict["chord"])))
                .numpy()
                .astype(np.float16)
            )
            key_feats = {"beats": beats_arr, "downbeats": downbeats_arr, "chord": chord_pooled} | b_feats
            key_batch = {k: v.to(self.device) for k, v in collate([key_inputs(key_feats)]).items()}
            key_out = self.key_model(key_batch)
            key_logp = torch.log_softmax(key_out["key"][0].float(), -1).cpu().numpy()
            if self.key_bias is not None:
                key_logp = key_logp + self.key_bias
            key_boundary_p = torch.sigmoid(key_out["boundary"][0].float()).cpu().numpy()

            key_edges = edges.copy()
            key_edges[0] = 0.0
            for i, key_idx in enumerate(
                decode_keys(key_logp, key_boundary_p, self.key_boundary_weight, self.key_min_bars)
            ):
                kname = key_name(key_idx)
                if keys_list and keys_list[-1]["key"] == kname:
                    keys_list[-1]["end"] = round(float(key_edges[i + 1]), 4)
                    keys_list[-1]["bars"] += 1
                else:
                    keys_list.append(
                        {
                            "start": round(float(key_edges[i]), 4),
                            "end": round(float(key_edges[i + 1]), 4),
                            "key": kname,
                            "bars": 1,
                        }
                    )

        del frames_dict

        chords_list: list[dict[str, Any]] = []
        if (
            self.chords_model is not None
            and self.chords_decoder is not None
            and wave_chords is not None
            and len(beats_arr) >= 2
        ):
            _check_cancelled(cancel_check)
            _emit(82.0, "chords", "识别细粒度和弦 (Tsumugi-Chords)")
            from tsumugi_chords.note_chords import song_logits  # type: ignore[import-not-found]

            info = {
                "duration": duration,
                "beats": tracked["beats"],
                "downbeats": tracked["downbeats"],
                "keys": keys_list,
            }
            logits = song_logits(self.chords_model, wave_chords, info)
            detail_p = torch.softmax(logits["detail"], -1).cpu().numpy()
            bass_p = torch.softmax(logits["bass"], -1).cpu().numpy()
            boundary_p = torch.sigmoid(logits["chord_boundary"]).cpu().numpy()
            del logits, wave_chords

            decoded_chords = self.chords_decoder(
                detail_p,
                bass_p,
                boundary_p,
                info["beats"],
                info["downbeats"],
                info["keys"],
            )
            for ch in decoded_chords:
                sym = ch.symbol or "N"
                clean_sym = sym.replace("m7-5", "m7b5").replace("M7", "maj7") if sym != "N" else "N"
                chords_list.append(
                    {
                        "start": round(float(ch.start), 4),
                        "end": round(float(ch.end), 4),
                        "label": clean_sym,
                        "symbol": sym,
                        "harte": ch.label,
                        "src": "tsumugi-chords",
                        "root": None if ch.root is None else int(ch.root),
                        "quality": ch.quality,
                        "bass": None if ch.bass is None else int(ch.bass),
                    }
                )
        else:
            del wave_chords

        _emit(95.0, "write_score", "保存转谱分析产物")
        elapsed = round(time.monotonic() - t0, 3)

        sheetsage_payload = {
            "duration": duration,
            "beats": tracked["beats"],
            "downbeats": tracked["downbeats"],
            "bars": tracked["bars"],
            "meters": tracked["meters"],
            "melody": melody_notes,
            "sections": sections_list,
            "keys": keys_list,
            "chords": chords_list,
            "models": self.model_meta,
            "elapsed_sec": elapsed,
        }

        write_json_atomic(analysis_dir / "sheetsage.json", sheetsage_payload)

        if torch.cuda.is_available():
            torch.cuda.empty_cache()

        return {
            "elapsed_sec": elapsed,
            "duration": duration,
            "beats_count": len(tracked["beats"]),
            "bars_count": len(tracked["bars"]),
            "melody_count": len(melody_notes),
            "sections_count": len(sections_list),
            "keys_count": len(keys_list),
            "chords_count": len(chords_list),
            "sheetsage": sheetsage_payload,
            "models": dict(self.model_meta),
            "artifacts": {
                "sheetsage": "analysis/sheetsage.json",
            },
        }
