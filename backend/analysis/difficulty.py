"""Difficulty evaluation (V2 density-driven), radar vectors, technique tagging & Decision D2 instrument/key selection."""
from __future__ import annotations

import math
from typing import Any, Sequence

from backend.analysis.theory import (
    auto_instrument,
    best_transpose_for_instrument,
    fit_instrument,
    inst_by_id,
    key_accidentals_for_instrument,
)

# V2 intuitive density-driven difficulty scale (completely decoupled from BPM):
#   effNps = 0.45 * activeNps + 0.55 * peakNps
# Calibrated across the 1,003-song library so difficulty directly reflects visual/playable note density:
#   1 (<1.5):  ballads / long notes (Naima, After The Rain)
#   2 (1.5-2.0): slow lyrical (Someday My Prince Will Come ballad, Fly Me To The Moon)
#   3 (2.0-2.5): relaxed pop / smooth jazz
#   4 (2.5-3.0): standard pop (Lydia, Lemon, 孤勇者)
#   5 (3.0-3.5): mid-tempo / energetic pop & fusion (春日影, Take Five, OMENS OF LOVE)
#   6 (3.5-4.1): brisk fusion / classical / jazz solo (Ondine, Autumn Leaves)
#   7 (4.1-4.7): high-density fast pop / instrumental
#   8 (4.7-5.4): rapid vocal / virtuosic jazz (夜に駆ける, Bill Evans)
#   9 (5.4-6.2): bebop / high-speed technical (Ornithology)
#  10 (>=6.2):   extreme speed / bebop virtuoso (Donna Lee, Truth, Cherokee, Bad Apple!!)
EFF_NPS_THRESHOLDS: tuple[float, ...] = (1.5, 2.0, 2.5, 3.0, 3.5, 4.1, 4.7, 5.4, 6.2)
ACTIVE_GAP_THRESHOLD_SEC: float = 2.5


def _clamp(v: float, lo: float = 0.0, hi: float = 1.0) -> float:
    return max(lo, min(hi, v))


def _note_end(n: dict[str, Any]) -> float:
    t = float(n["t"])
    te = n.get("tEnd", n.get("te", t))
    return max(t, float(te))


def compute_density_metrics(
    notes: Sequence[dict[str, Any]],
    t_start: float,
    t_end: float,
    gap_threshold: float = ACTIVE_GAP_THRESHOLD_SEC,
) -> tuple[float, float, float]:
    """Compute BPM-independent density metrics: (activeNps, peakNps, effNps).

    - activeNps: notes per second during active playing spans (silences > 2.5s excluded).
    - peakNps: P90 notes per second across non-empty 4s sliding windows (step 1s;
      uses 2s window / activeNps fallback for segments shorter than 6s).
    - effNps: 0.45 * activeNps + 0.55 * peakNps.
    """
    if not notes:
        return 0.0, 0.0, 0.0

    ordered = sorted(notes, key=lambda n: float(n["t"]))
    n_count = len(ordered)

    # 1. Active playing seconds (exclude intro/interlude/outro rests > gap_threshold)
    active_sec = 0.0
    block_start = float(ordered[0]["t"])
    block_end = _note_end(ordered[0])
    for n in ordered[1:]:
        nt = float(n["t"])
        nte = _note_end(n)
        if nt - block_end > gap_threshold:
            active_sec += max(0.2, block_end - block_start)
            block_start = nt
            block_end = nte
        elif nte > block_end:
            block_end = nte
    active_sec += max(0.2, block_end - block_start)
    active_sec = max(1.0, active_sec)
    active_nps = n_count / active_sec

    # 2. Local peak density (P90 across sliding onset windows)
    onsets = [float(n["t"]) for n in ordered]
    min_t = onsets[0]
    max_t = onsets[-1]
    span = max(float(t_end) - float(t_start), max_t - min_t)
    win = 2.0 if span < 6.0 else 4.0
    step = 0.5 if span < 6.0 else 1.0

    if (max_t - min_t) <= win:
        peak_nps = active_nps
    else:
        win_rates: list[float] = []
        pos = min_t
        lo = 0
        hi = 0
        while pos <= max_t - win + 1e-6:
            while lo < n_count and onsets[lo] < pos:
                lo += 1
            while hi < n_count and onsets[hi] < pos + win:
                hi += 1
            cnt = hi - lo
            if cnt > 0:
                win_rates.append(cnt / win)
            pos += step
        # Include trailing window anchored at max_t so ending bursts aren't clipped
        tail_start = max_t - win
        if tail_start > min_t + 1e-6:
            c_tail = sum(1 for x in onsets if tail_start <= x <= max_t + 1e-6)
            if c_tail > 0:
                win_rates.append(c_tail / win)
        if not win_rates:
            peak_nps = active_nps
        else:
            win_rates.sort()
            p90_idx = int(math.floor(0.90 * (len(win_rates) - 1)))
            peak_nps = win_rates[p90_idx]

    eff_nps = 0.45 * active_nps + 0.55 * peak_nps
    return active_nps, peak_nps, eff_nps


def difficulty_from_effective_nps(eff_nps: float) -> int:
    """Map effective note density (effNps) monotonically to a 1..10 difficulty rating."""
    if eff_nps <= 0.0:
        return 1
    for level, cutoff in enumerate(EFF_NPS_THRESHOLDS, start=1):
        if eff_nps < cutoff:
            return level
    return 10


def longest_breath_sec(notes: Sequence[dict[str, Any]], gap_threshold: float = 0.35) -> float:
    if not notes:
        return 0.0
    best = 0.0
    start = float(notes[0]["t"])
    prev_end = _note_end(notes[0])
    best = max(best, prev_end - start)
    for n in notes[1:]:
        t = float(n["t"])
        te = _note_end(n)
        if t - prev_end > gap_threshold:
            start = t
        prev_end = max(prev_end, te)
        best = max(best, prev_end - start)
    return round(best, 2)


def _percentile_pitches(pitches: Sequence[int]) -> tuple[int, int, list[int]]:
    """Return (p05, p95, trimmed_pitches) filtering out isolated <5% / >95% pitch spikes."""
    if not pitches:
        return 60, 72, []
    sp = sorted(int(p) for p in pitches)
    if len(sp) < 5:
        return sp[0], sp[-1], sp
    lo_idx = int(math.floor(0.05 * (len(sp) - 1)))
    hi_idx = int(math.ceil(0.95 * (len(sp) - 1)))
    p_min = sp[lo_idx]
    p_max = sp[hi_idx]
    trimmed = [p for p in sp if p_min <= p <= p_max]
    return p_min, p_max, (trimmed or sp)


def _merged_time_coverage(notes: Sequence[dict[str, Any]], t_start: float, t_end: float) -> float:
    span = float(t_end - t_start)
    if span <= 0.1 or not notes:
        return 0.0
    ivs: list[tuple[float, float]] = []
    for n in notes:
        a = max(t_start, float(n["t"]))
        b = min(t_end, _note_end(n))
        if b > a:
            ivs.append((a, b))
    if not ivs:
        return 0.0
    ivs.sort()
    covered = 0.0
    cur_a, cur_b = ivs[0]
    for a, b in ivs[1:]:
        if a <= cur_b:
            cur_b = max(cur_b, b)
        else:
            covered += cur_b - cur_a
            cur_a, cur_b = a, b
    covered += cur_b - cur_a
    return round(_clamp(covered / span, 0.0, 1.0), 3)


def compute_segment_features(
    notes: Sequence[dict[str, Any]],
    t_start: float,
    t_end: float,
    bpm: float,
    concert_key: str,
    inst_id: str | None = None,
    key_offset: int = 0,
    s_start: int | None = None,
    s_end: int | None = None,
) -> dict[str, Any]:
    """Compute V2 density-driven difficulty metrics, 6-axis radar vector, and technique tags."""
    n_count = len(notes)
    pitches = [int(n["p"]) for n in notes]

    if n_count == 0:
        return {
            "bpmMedian": round(bpm),
            "notesPerSec": 0.0,
            "peakNotesPerSec": 0.0,
            "effectiveNps": 0.0,
            "noteCount": 0,
            "melodyCoverage": 0.0,
            "avgConfidence": 0.5,
            "maxLeap": 0,
            "avgLeap": 0.0,
            "leapRatio": 0.0,
            "syncopation": 0.0,
            "longestBreathSec": 0.0,
            "pitchMin": 60,
            "pitchMax": 72,
            "pitchRange": 0,
            "confidence": 0.5,
            "difficulty": 1,
            "radar": [0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
            "tags": [],
            "instrument": inst_id or "alto",
            "fit": True,
            "recommendedTranspose": 0,
        }

    # V2 BPM-independent note density metrics
    active_nps, peak_nps, eff_nps = compute_density_metrics(notes, t_start, t_end)

    intervals = [abs(pitches[i] - pitches[i - 1]) for i in range(1, n_count)]
    max_leap = max(intervals) if intervals else 0
    avg_leap = sum(intervals) / len(intervals) if intervals else 0.0
    leap_ratio = sum(1 for iv in intervals if iv >= 7) / max(1, len(intervals))

    # Syncopation (fixed): only true 16th-note offbeats (s % 4 in (1, 3)), NOT ordinary 8th notes (s % 4 == 2)
    sync_count = sum(1 for n in notes if int(n["s"]) % 4 in (1, 3))
    syncopation = sync_count / n_count

    # Longest consecutive 16th-note run
    fast_run = 0
    cur_run = 0
    for n in notes:
        if int(n["d"]) <= 1:
            cur_run += 1
            fast_run = max(fast_run, cur_run)
        else:
            cur_run = 0

    # Chromatic runs (consecutive semitones)
    chrom_run = 0
    cur_chrom = 0
    for iv in intervals:
        if iv == 1:
            cur_chrom += 1
            chrom_run = max(chrom_run, cur_chrom)
        else:
            cur_chrom = 0

    # Long notes (duration >= 1.5s)
    has_long_note = any((_note_end(n) - float(n["t"])) >= 1.5 for n in notes)
    has_triplet = any(bool(n.get("triplet")) for n in notes)

    breath = longest_breath_sec(notes)
    # 5%-95% percentile pitch range (filters isolated pitch spikes)
    p_min, p_max, trimmed_pitches = _percentile_pitches(pitches)
    p_range = p_max - p_min
    avg_conf = sum(float(n.get("confidence", 0.8)) for n in notes) / n_count

    # Quantized step coverage when s_start/s_end given, else merged time coverage
    if s_start is not None and s_end is not None and s_end > s_start:
        cov_steps = 0
        for n in notes:
            ns = int(n["s"])
            ne = ns + max(1, int(n["d"]))
            a = max(s_start, ns)
            b = min(s_end, ne)
            if b > a:
                cov_steps += b - a
        mel_cov = round(_clamp(cov_steps / float(s_end - s_start), 0.0, 1.0), 3)
    else:
        mel_cov = _merged_time_coverage(notes, t_start, t_end)

    # Instrument & key fit (using 5%-95% trimmed pitches so isolated spikes don't distort fit)
    if not inst_id:
        auto = auto_instrument(trimmed_pitches)
        inst_id = auto.inst_id
    inst = inst_by_id(inst_id)
    fit = fit_instrument(trimmed_pitches, inst, extra_semitones=key_offset)
    best_off, _, _ = best_transpose_for_instrument(trimmed_pitches, concert_key, inst_id)
    accidentals = key_accidentals_for_instrument(concert_key, inst_id, key_offset)

    # 6-axis radar: [speed, technique, rhythm, range, key, breath] in [0.08, 1.0]
    # r_speed is driven purely by local peak note density (never raw BPM)
    r_speed = _clamp(peak_nps / 7.5, 0.08, 1.0)
    r_tech = _clamp((active_nps / 5.5) * 0.65 + (leap_ratio * 1.4) * 0.35, 0.08, 1.0)
    r_rhythm = _clamp(syncopation * 1.6 + (0.15 if has_triplet else 0.0), 0.08, 1.0)
    r_range = _clamp((p_range / 24.0) * 0.65 + fit.palm * 0.5 + fit.out_of_range * 0.8, 0.08, 1.0)
    r_key = _clamp(accidentals / 6.0, 0.08, 1.0)
    r_breath = _clamp(breath / 10.0, 0.08, 1.0)
    radar = [round(v, 3) for v in (r_speed, r_tech, r_rhythm, r_range, r_key, r_breath)]

    # Transparent 1..10 difficulty directly mapped from effective note density
    difficulty = difficulty_from_effective_nps(eff_nps)

    # Automatic technique tags (matching web Segments.tsx filter chips)
    tags: list[str] = []
    if fast_run >= 4 or peak_nps >= 5.0:
        tags.append("快速经过句")
    if max_leap >= 10 or leap_ratio >= 0.18:
        tags.append("大跳")
    if has_long_note:
        tags.append("长音")
    if syncopation >= 0.28:
        tags.append("切分密集")
    if has_triplet:
        tags.append("三连音")
    if fit.palm >= 0.12 or (p_max + inst.transpose + fit.octave) >= 86:
        tags.append("高音区")
    if fit.low_stack >= 0.15:
        tags.append("低音区")
    if chrom_run >= 3:
        tags.append("半音进行")

    return {
        "bpmMedian": round(bpm),
        "notesPerSec": round(active_nps, 2),
        "peakNotesPerSec": round(peak_nps, 2),
        "effectiveNps": round(eff_nps, 2),
        "noteCount": int(n_count),
        "melodyCoverage": mel_cov,
        "avgConfidence": round(avg_conf, 3),
        "maxLeap": int(max_leap),
        "avgLeap": round(avg_leap, 2),
        "leapRatio": round(leap_ratio, 3),
        "syncopation": round(syncopation, 3),
        "longestBreathSec": breath,
        "pitchMin": int(p_min),
        "pitchMax": int(p_max),
        "pitchRange": int(p_range),
        "confidence": round(avg_conf, 3),
        "difficulty": difficulty,
        "radar": radar,
        "tags": tags[:4],
        "instrument": inst_id,
        "fit": fit.out_of_range <= 0.03,
        "recommendedTranspose": int(best_off),
    }


def evaluate_song_difficulty(score: dict[str, Any]) -> dict[str, Any]:
    """Compute song-level V2 density difficulty, Decision D2 best instrument, and best-key difficulty."""
    melody = score.get("melody") or []
    bpm = float(score.get("bpm", 120))
    concert_key = str(score.get("key", "C"))
    duration = float(score.get("duration", 180.0))

    pitches = [int(n["p"]) for n in melody]
    _, _, trimmed = _percentile_pitches(pitches)
    auto = auto_instrument(trimmed)
    inst_id = auto.inst_id

    orig = compute_segment_features(melody, 0.0, duration, bpm, concert_key, inst_id=inst_id, key_offset=0)
    best_off, _, _ = best_transpose_for_instrument(trimmed, concert_key, inst_id)

    orig_acc = key_accidentals_for_instrument(concert_key, inst_id, 0)
    best_acc = key_accidentals_for_instrument(concert_key, inst_id, best_off)
    # Transposing out of a sharp/flat-heavy key (>=4 accidentals, saving >=3) eases fingerings by 1 grade
    best_key_diff = (
        max(1, orig["difficulty"] - 1)
        if (best_off != 0 and orig_acc >= 4 and (orig_acc - best_acc) >= 3)
        else orig["difficulty"]
    )

    # Library classification is stricter than the dominant-stem heuristic used by the mixer.
    vo = sum(1 for n in melody if int(n.get("tr", 1)) == 0)
    if not melody:
        mel_source = "unknown"
    elif vo >= len(melody) * 0.9:
        mel_source = "vocal"
    elif vo == 0:
        mel_source = "inst"
    else:
        mel_source = "mixed"

    return {
        "instrument": inst_id,
        "octaveShift": auto.octave,
        "difficulty": orig["difficulty"],
        "bestKeyDifficulty": best_key_diff,
        "bestKeyOffset": int(best_off),
        "activeNps": orig["notesPerSec"],
        "peakNps": orig["peakNotesPerSec"],
        "effectiveNps": orig["effectiveNps"],
        "melodySource": mel_source,
        "radar": orig["radar"],
        "features": orig,
    }
