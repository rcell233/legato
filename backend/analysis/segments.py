"""Section, phrase, and melody-lane segmentation (docs/05)."""
from __future__ import annotations

import math
from typing import Any

from backend.analysis.difficulty import compute_segment_features
from backend.analysis.quantize import STEP_TICKS
from backend.analysis.timemap import TimeMap

KIND_DISPLAY: dict[str, tuple[str, str]] = {
    "intro": ("intro", "Intro"),
    "verse": ("verse", "Verse"),
    "pre": ("pre", "Pre-Chorus"),
    "pre-chorus": ("pre", "Pre-Chorus"),
    "prechorus": ("pre", "Pre-Chorus"),
    "chorus": ("chorus", "Chorus"),
    "refrain": ("chorus", "Chorus"),
    "bridge": ("bridge", "Bridge"),
    "interlude": ("interlude", "Interlude"),
    "instrumental": ("interlude", "Interlude"),
    "solo": ("solo", "Solo"),
    "outro": ("outro", "Outro"),
    "coda": ("outro", "Outro"),
    "theme": ("verse", "Theme"),
}


def _normalize_section_kind(raw_label: str) -> tuple[str, str]:
    low = raw_label.strip().lower()
    for k, v in KIND_DISPLAY.items():
        if k in low:
            return v
    if low in ("a", "a1", "a'"):
        return ("verse", "Theme A")
    if low in ("b", "b1"):
        return ("pre", "Theme B")
    if low in ("c", "c1"):
        return ("chorus", "Chorus")
    return ("verse", raw_label.strip().title() or "Section")


def _melody_source(notes: list[dict[str, Any]]) -> str:
    if not notes:
        return "inst"
    vo = sum(1 for n in notes if int(n.get("tr", 1)) == 0)
    if vo == len(notes):
        return "vocal"
    if vo == 0:
        return "inst"
    return "mixed"


def _make_preview_notes(notes: list[dict[str, Any]], max_notes: int = 36) -> list[dict[str, Any]]:
    if not notes:
        return []
    sub = notes[:max_notes]
    s0 = int(sub[0]["s"])
    return [{"s": int(n["s"]) - s0, "d": int(n["d"]), "p": int(n["p"]), "tr": int(n["tr"])} for n in sub]


def build_sections(
    song_id: str,
    score: dict[str, Any],
    timemap: TimeMap,
    raw_sections: list[dict[str, Any]] | None = None,
    inst_id: str | None = None,
) -> list[dict[str, Any]]:
    """Build section list from SheetSage sections or intelligent melody-source fallback."""
    melody = score.get("melody") or []
    steps_per_bar = int(score.get("stepsPerBar", 16))
    bar0 = int(score.get("bar0", 0))
    bar1 = max(bar0 + 1, int(score.get("bar1", 8)))
    concert_key = str(score.get("key", "C"))
    bpm = float(score.get("bpm", 120.0))

    raw_ranges: list[tuple[int, int, str, str]] = []
    if raw_sections:
        parsed: list[tuple[int, str, str]] = []
        for s in raw_sections:
            if not isinstance(s, dict):
                continue
            t = float(s.get("start", s.get("t", 0.0)))
            lbl = str(s.get("label") or s.get("name") or s.get("kind") or "verse")
            b = int(round(timemap.t2sixteenth(t) / steps_per_bar))
            b = max(bar0, min(bar1 - 1, b))
            kind, disp = _normalize_section_kind(lbl)
            if not parsed or b > parsed[-1][0]:
                parsed.append((b, kind, disp))
        if parsed:
            if parsed[0][0] > bar0:
                parsed.insert(0, (bar0, "intro", "Intro"))
            for i, (b, kind, disp) in enumerate(parsed):
                e = parsed[i + 1][0] if i + 1 < len(parsed) else bar1
                if e > b:
                    raw_ranges.append((b, e, kind, disp))

    if not raw_ranges:
        # Clean 8-bar structural segmentation informed by vocal/inst track patterns
        has_vocal = any(int(n.get("tr", 1)) == 0 for n in melody)
        vocal_cycle = [
            ("verse", "Verse"),
            ("verse", "Verse"),
            ("pre", "Pre-Chorus"),
            ("chorus", "Chorus"),
            ("chorus", "Chorus"),
        ]
        inst_cycle = [
            ("verse", "Theme A"),
            ("verse", "Theme A′"),
            ("pre", "Theme B"),
            ("chorus", "Chorus"),
            ("chorus", "Chorus"),
            ("solo", "Solo"),
        ]
        vc = 0
        ic = 0
        tmp: list[tuple[int, int, str, str]] = []
        for b in range(bar0, bar1, 8):
            e = min(bar1, b + 8)
            notes = [n for n in melody if b * steps_per_bar <= n["s"] < e * steps_per_bar]
            src = _melody_source(notes)
            if b == bar0:
                kind, disp = "intro", "Intro"
            elif e == bar1:
                kind, disp = "outro", "Outro"
            elif has_vocal:
                if src == "inst":
                    kind, disp = "interlude", "Interlude"
                else:
                    kind, disp = vocal_cycle[vc % len(vocal_cycle)]
                    vc += 1
            else:
                kind, disp = inst_cycle[ic % len(inst_cycle)]
                ic += 1
            # Merge consecutive identical labels up to 16 bars
            if tmp and tmp[-1][3] == disp and (e - tmp[-1][0]) <= 16:
                prev = tmp[-1]
                tmp[-1] = (prev[0], e, prev[2], prev[3])
            else:
                tmp.append((b, e, kind, disp))
        raw_ranges = tmp

    # Disambiguate repeated section labels (e.g., Chorus, Chorus 2)
    label_counts: dict[str, int] = {}
    sections: list[dict[str, Any]] = []
    for idx, (b0, b1, kind, base_label) in enumerate(raw_ranges):
        label_counts[base_label] = label_counts.get(base_label, 0) + 1
        cnt = label_counts[base_label]
        label = base_label if cnt == 1 else f"{base_label} {cnt}"

        s_start = b0 * steps_per_bar
        s_end = b1 * steps_per_bar
        tick_start = s_start * STEP_TICKS
        tick_end = s_end * STEP_TICKS
        t_start = round(timemap.tick2t(tick_start), 3)
        t_end = round(timemap.tick2t(tick_end), 3)

        sec_notes = [n for n in melody if s_start <= n["s"] < s_end]
        src = _melody_source(sec_notes)
        # Estimate local BPM inside section
        sec_bars = max(1, b1 - b0)
        sec_beats = sec_bars * (score.get("meter", [4, 4])[0])
        local_bpm = (60.0 * sec_beats / max(0.5, t_end - t_start)) if (t_end - t_start) > 1.0 else bpm
        if local_bpm < 40 or local_bpm > 240:
            local_bpm = bpm

        feats = compute_segment_features(
            sec_notes, t_start, t_end, local_bpm, concert_key, inst_id=inst_id, s_start=s_start, s_end=s_end
        )
        sections.append(
            {
                "id": f"{song_id}-s{idx}",
                "songId": song_id,
                "level": "section",
                "label": label,
                "kind": kind,
                "bar0": b0,
                "bar1": b1,
                "bars": sec_bars,
                "tickStart": tick_start,
                "tickEnd": tick_end,
                "tStart": t_start,
                "tEnd": t_end,
                "source": src,
                "bpm": round(local_bpm),
                "difficulty": feats["difficulty"],
                "nps": feats["notesPerSec"],
                "noteCount": feats["noteCount"],
                "avgConfidence": feats["avgConfidence"],
                "melodyCoverage": feats["melodyCoverage"],
                "maxLeap": feats["maxLeap"],
                "syncopation": feats["syncopation"],
                "breath": feats["longestBreathSec"],
                "low": feats["pitchMin"],
                "high": feats["pitchMax"],
                "key": concert_key,
                "confidence": feats["confidence"],
                "radar": feats["radar"],
                "tags": feats["tags"],
                "features": feats,
                "previewNotes": _make_preview_notes(sec_notes),
            }
        )
    return sections


def build_combos(
    song_id: str,
    score: dict[str, Any],
    sections: list[dict[str, Any]],
    inst_id: str | None = None,
    max_combos: int = 5,
) -> list[dict[str, Any]]:
    """Build 12–32 bar combined long practice passages (level='combo') from adjacent playable sections."""
    melody = score.get("melody") or []
    steps_per_bar = int(score.get("stepsPerBar", 16))
    concert_key = str(score.get("key", "C"))
    song_bpm = float(score.get("bpm", 120.0))
    beats_per_bar = int((score.get("meter") or [4, 4])[0])

    ordered = sorted(
        (s for s in sections if s.get("level", "section") == "section"),
        key=lambda s: int(s["bar0"]),
    )
    if len(ordered) < 2:
        return []

    kind_priority = {
        "chorus": 5,
        "solo": 4,
        "bridge": 3,
        "pre": 2,
        "verse": 1,
        "interlude": 0,
    }

    def _playable(sec: dict[str, Any]) -> bool:
        if str(sec.get("kind", "")).lower() in ("intro", "outro"):
            return False
        if float(sec.get("melodyCoverage", 0.0)) < 0.45:
            return False
        if int(sec.get("noteCount", 0)) < 6:
            return False
        if float(sec.get("avgConfidence", sec.get("confidence", 0.8))) < 0.70:
            return False
        return True

    def _combo_score(chunk: list[dict[str, Any]], tot_bars: int, cov: float) -> float:
        kinds = [str(s.get("kind", "")).lower() for s in chunk]
        bonus = 0.5
        if kinds == ["pre", "chorus"]:
            bonus = 3.0
        elif kinds == ["chorus", "chorus"]:
            bonus = 2.8
        elif kinds == ["verse", "pre", "chorus"]:
            bonus = 2.6
        elif "chorus" in kinds:
            bonus = 2.0
        elif "solo" in kinds:
            bonus = 1.8
        elif kinds in (["verse", "pre"], ["bridge", "chorus"]):
            bonus = 1.5
        len_bonus = 1.0 - abs(tot_bars - 18) / 20.0
        return bonus + cov + len_bonus

    candidates: list[tuple[float, list[dict[str, Any]]]] = []
    for i in range(len(ordered)):
        if not _playable(ordered[i]):
            continue
        for span_len in (2, 3):
            if i + span_len > len(ordered):
                continue
            chunk = ordered[i : i + span_len]
            contiguous = True
            for j in range(1, span_len):
                if int(chunk[j]["bar0"]) != int(chunk[j - 1]["bar1"]) or not _playable(chunk[j]):
                    contiguous = False
                    break
            if not contiguous:
                continue
            tot_bars = int(chunk[-1]["bar1"]) - int(chunk[0]["bar0"])
            if not (12 <= tot_bars <= 32):
                continue
            w_cov = sum(float(c.get("melodyCoverage", 0.0)) * max(1, int(c["bars"])) for c in chunk) / tot_bars
            if w_cov < 0.48:
                continue
            candidates.append((_combo_score(chunk, tot_bars, w_cov), chunk))

    if not candidates:
        return []

    candidates.sort(key=lambda item: item[0], reverse=True)
    chosen_chunks: list[list[dict[str, Any]]] = []
    for _, chunk in candidates:
        b0 = int(chunk[0]["bar0"])
        b1 = int(chunk[-1]["bar1"])
        too_close = False
        for prev in chosen_chunks:
            pb0 = int(prev[0]["bar0"])
            pb1 = int(prev[-1]["bar1"])
            ov = max(0, min(b1, pb1) - max(b0, pb0))
            if ov > 0.5 * min(b1 - b0, pb1 - pb0):
                too_close = True
                break
        if too_close:
            continue
        chosen_chunks.append(chunk)
        if len(chosen_chunks) >= max_combos:
            break

    chosen_chunks.sort(key=lambda ch: int(ch[0]["bar0"]))
    combos: list[dict[str, Any]] = []
    for c_idx, chunk in enumerate(chosen_chunks):
        b0 = int(chunk[0]["bar0"])
        b1 = int(chunk[-1]["bar1"])
        tot_bars = b1 - b0
        s_start = b0 * steps_per_bar
        s_end = b1 * steps_per_bar
        tick_start = int(chunk[0].get("tickStart", s_start * STEP_TICKS))
        tick_end = int(chunk[-1].get("tickEnd", s_end * STEP_TICKS))
        t_start = round(float(chunk[0]["tStart"]), 3)
        t_end = round(float(chunk[-1]["tEnd"]), 3)

        notes = [n for n in melody if s_start <= int(n["s"]) < s_end]
        if len(notes) < 8:
            continue

        dur = max(0.5, t_end - t_start)
        local_bpm = (60.0 * tot_bars * beats_per_bar / dur) if dur > 1.0 else song_bpm
        if local_bpm < 40 or local_bpm > 240:
            local_bpm = song_bpm

        feats = compute_segment_features(
            notes, t_start, t_end, local_bpm, concert_key, inst_id=inst_id, s_start=s_start, s_end=s_end
        )
        if feats["melodyCoverage"] < 0.50 or feats["noteCount"] < 8 or feats["avgConfidence"] < 0.72:
            continue

        primary = max(chunk, key=lambda s: (kind_priority.get(str(s.get("kind", "")).lower(), 0), int(s["bars"])))
        label = " + ".join(str(s["label"]) for s in chunk)
        combos.append(
            {
                "id": f"{song_id}-c{c_idx}",
                "songId": song_id,
                "level": "combo",
                "label": label,
                "kind": str(primary["kind"]),
                "bar0": b0,
                "bar1": b1,
                "bars": tot_bars,
                "tickStart": tick_start,
                "tickEnd": tick_end,
                "tStart": t_start,
                "tEnd": t_end,
                "source": _melody_source(notes),
                "bpm": round(local_bpm),
                "difficulty": feats["difficulty"],
                "nps": feats["notesPerSec"],
                "noteCount": feats["noteCount"],
                "avgConfidence": feats["avgConfidence"],
                "melodyCoverage": feats["melodyCoverage"],
                "maxLeap": feats["maxLeap"],
                "syncopation": feats["syncopation"],
                "breath": feats["longestBreathSec"],
                "low": feats["pitchMin"],
                "high": feats["pitchMax"],
                "key": concert_key,
                "confidence": feats["confidence"],
                "radar": feats["radar"],
                "tags": feats["tags"],
                "features": feats,
                "previewNotes": _make_preview_notes(notes, max_notes=48),
            }
        )
    return combos


def build_phrases(
    song_id: str,
    score: dict[str, Any],
    timemap: TimeMap,
    sections: list[dict[str, Any]],
    inst_id: str | None = None,
    include_combos: bool = True,
) -> list[dict[str, Any]]:
    """Subdivide long sections (>8 bars) into 4-8 bar practice phrases, and optionally append combo passages."""
    melody = score.get("melody") or []
    steps_per_bar = int(score.get("stepsPerBar", 16))
    concert_key = str(score.get("key", "C"))
    phrases: list[dict[str, Any]] = []
    p_idx = 0
    for sec in sections:
        bars = sec["bars"]
        if bars <= 8:
            continue
        chunk = 4 if bars <= 12 else 8
        for sub_i, b0 in enumerate(range(sec["bar0"], sec["bar1"], chunk)):
            b1 = min(sec["bar1"], b0 + chunk)
            if b1 - b0 < 2:
                continue
            s_start = b0 * steps_per_bar
            s_end = b1 * steps_per_bar
            tick_start = s_start * STEP_TICKS
            tick_end = s_end * STEP_TICKS
            t_start = round(timemap.tick2t(tick_start), 3)
            t_end = round(timemap.tick2t(tick_end), 3)
            notes = [n for n in melody if s_start <= n["s"] < s_end]
            if len(notes) < 4:
                continue
            feats = compute_segment_features(
                notes, t_start, t_end, sec["bpm"], concert_key, inst_id=inst_id, s_start=s_start, s_end=s_end
            )
            phrases.append(
                {
                    "id": f"{song_id}-p{p_idx}",
                    "songId": song_id,
                    "level": "phrase",
                    "label": f"{sec['label']} ({sub_i + 1})",
                    "kind": sec["kind"],
                    "bar0": b0,
                    "bar1": b1,
                    "bars": b1 - b0,
                    "tickStart": tick_start,
                    "tickEnd": tick_end,
                    "tStart": t_start,
                    "tEnd": t_end,
                    "source": _melody_source(notes),
                    "bpm": sec["bpm"],
                    "difficulty": feats["difficulty"],
                    "nps": feats["notesPerSec"],
                    "noteCount": feats["noteCount"],
                    "avgConfidence": feats["avgConfidence"],
                    "melodyCoverage": feats["melodyCoverage"],
                    "maxLeap": feats["maxLeap"],
                    "syncopation": feats["syncopation"],
                    "breath": feats["longestBreathSec"],
                    "low": feats["pitchMin"],
                    "high": feats["pitchMax"],
                    "key": concert_key,
                    "confidence": feats["confidence"],
                    "radar": feats["radar"],
                    "tags": feats["tags"],
                    "features": feats,
                    "previewNotes": _make_preview_notes(notes),
                }
            )
            p_idx += 1
    if include_combos:
        phrases.extend(build_combos(song_id, score, sections, inst_id=inst_id))
    return phrases
