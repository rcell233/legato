"""Melody quantization, canonical ScoreModel construction, LRC parsing, and MusicXML export."""
from __future__ import annotations

import math
import re
from pathlib import Path
from typing import Any
from xml.sax.saxutils import escape

from backend.analysis.theory import (
    NAME_TO_PC,
    estimate_key_from_pitches,
    format_chord_label,
    parse_key_name,
    spell_pitch,
    transpose_key,
)
from backend.analysis.timemap import PPQ, TimeMap

STEP_TICKS = PPQ // 4  # 120 ticks per 16th note
TRIPLET_TICKS = PPQ // 3  # 160 ticks per eighth-note triplet

LRC_LINE_RE = re.compile(r"((?:\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\])+)\s*(.*)")
LRC_TIME_RE = re.compile(r"\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]")


def parse_lrc(path: Path | None) -> list[dict[str, Any]]:
    """Parse a standard .lrc file into sorted [{t, text}] entries."""
    if not path:
        return []
    try:
        if not path.exists():
            return []
        raw = path.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        try:
            raw = path.read_text(encoding="gb18030", errors="replace")
        except Exception:
            return []
    except OSError:
        return []
    out: list[dict[str, Any]] = []
    for line in raw.splitlines():
        m = LRC_LINE_RE.match(line.strip())
        if not m:
            continue
        tags_str, text = m.group(1), m.group(2).strip()
        if not text:
            continue
        for tm in LRC_TIME_RE.finditer(tags_str):
            mins = int(tm.group(1))
            secs = int(tm.group(2))
            frac_s = tm.group(3) or "0"
            frac = int(frac_s) / (10 ** len(frac_s))
            t = round(mins * 60.0 + secs + frac, 3)
            out.append({"t": t, "text": text})
    out.sort(key=lambda x: x["t"])
    return out


def _snap_to_grid(raw_tick: float, allow_triplet: bool = True) -> tuple[int, bool]:
    """Snap a tick position to 16th grid (120) or triplet 8th grid (160) with complexity penalty."""
    q16 = int(round(raw_tick / STEP_TICKS)) * STEP_TICKS
    err16 = abs(raw_tick - q16)
    if not allow_triplet:
        return q16, False
    q3 = int(round(raw_tick / TRIPLET_TICKS)) * TRIPLET_TICKS
    err3 = abs(raw_tick - q3)
    # Only choose triplet if it beats 16th significantly (avoids spurious triplets)
    if err3 + 18 < err16 and (q3 % PPQ) != 0:
        return q3, True
    return q16, False


_XML_TYPES: dict[int, tuple[str, bool]] = {
    16: ("whole", False),
    12: ("half", True),
    8: ("half", False),
    6: ("quarter", True),
    4: ("quarter", False),
    3: ("eighth", True),
    2: ("eighth", False),
    1: ("16th", False),
}


def _is_compound_meter(meter: list[int] | tuple[int, int] | None) -> bool:
    if not meter or len(meter) < 2:
        return False
    num, den = int(meter[0]), int(meter[1])
    return den == 8 and num >= 3 and num % 3 == 0


def _split_pieces(
    pos: int,
    length: int,
    bar_len: int,
    is_rest: bool,
    meter: list[int] | tuple[int, int] | None = None,
) -> list[int]:
    """Elaine Gould *Behind Bars* compliant duration splitter for notes and rests across all meters."""
    out: list[int] = []
    m = list(meter) if meter and len(meter) >= 2 else [4, 4]
    is_compound = _is_compound_meter(m)
    is_4_4 = m[0] == 4 and m[1] == 4 and bar_len == 16
    half_bar = bar_len // 2

    while length > 0:
        pick = 1
        for d in (16, 12, 8, 6, 4, 3, 2, 1):
            if d > length or pos + d > bar_len:
                continue

            if is_rest:
                # Never cross 4/4 mid-bar (pos=8) except full-bar rest
                if is_4_4 and d < bar_len and pos < half_bar < pos + d:
                    continue
                if is_compound:
                    # Compound meters (3/8, 6/8, 9/8, 12/8): compound beat = 6 sixteenths
                    if d == 16:
                        continue
                    if d == 12:
                        if not (pos % 12 == 0 and bar_len >= 12):
                            continue
                    elif d == 8:
                        continue
                    elif d == 6:
                        if pos % 6 != 0:
                            continue
                    elif d == 4:
                        if pos % 6 != 0:
                            continue
                    elif d == 3:
                        # Dotted 8th rest only on compound beat start when filling exact 3 steps
                        if not (pos % 6 == 0 and length == 3):
                            continue
                    elif d == 2:
                        if pos % 2 != 0:
                            continue
                else:
                    # Simple meters (4/4, 3/4, 2/4, 5/4, 7/4, 5/8, 4/8)
                    if d == 16:
                        if not (pos == 0 and bar_len == 16):
                            continue
                    elif d == 12:
                        # Only full 3/4 bar (never dotted-half rest inside 4/4)
                        if not (pos == 0 and bar_len == 12):
                            continue
                    elif d == 8:
                        # Half rest on strong half-bar (never on beat 2 in 4/4; avoid half rest in 3/4)
                        if pos % 8 != 0 or bar_len == 12:
                            continue
                    elif d == 6:
                        # Ban dotted-quarter rests in simple meters
                        continue
                    elif d == 4:
                        if pos % 4 != 0:
                            continue
                    elif d == 3:
                        # Ban off-beat dotted-8th rests; allow only on beat start immediately before a 16th
                        if not (pos % 4 == 0 and length == 3):
                            continue
                    elif d == 2:
                        if pos % 2 != 0:
                            continue
            else:
                # Notes
                if is_compound:
                    if d == 16:
                        continue
                    if d == 12:
                        if pos % 6 != 0:
                            continue
                    elif d == 8:
                        # Avoid crossing compound beat 6 with a half note
                        continue
                    elif d == 6:
                        if pos % 6 != 0:
                            continue
                    elif d == 4:
                        if pos % 6 not in (0, 2):
                            continue
                    elif d == 3:
                        if pos % 6 not in (0, 3):
                            continue
                    elif d == 2:
                        if pos % 2 != 0:
                            continue
                else:
                    # Simple meters
                    if d == 16:
                        if not (pos == 0 and bar_len >= 16):
                            continue
                    elif d == 12:
                        if pos % 4 != 0:
                            continue
                    elif d == 8:
                        # In 4/4: beats 1, 2 (classic syncopation), or 3
                        if pos % 4 != 0:
                            continue
                    elif d == 6:
                        if pos % 2 != 0:
                            continue
                        if is_4_4 and pos < half_bar < pos + d:
                            continue
                    elif d == 4:
                        if pos % 2 != 0:
                            continue
                        if is_4_4 and pos < half_bar < pos + d:
                            continue
                    elif d == 3:
                        # Dotted 8th stays inside a single quarter beat (0..3 or 1..4)
                        if pos % 4 not in (0, 1):
                            continue
                    elif d == 2:
                        # 8th stays inside a quarter beat (0..2, 1..3 syncopation, 2..4)
                        if pos % 4 == 3:
                            continue

            pick = d
            break

        out.append(pick)
        pos += pick
        length -= pick
    return out


def _note_head_cost(s: int, d: int, bar_len: int, meter: list[int]) -> int:
    """Count total notation heads (including tied splits across beats/barlines) for a note (s, d)."""
    rem = d
    cur = s
    heads = 0
    while rem > 0:
        pos = cur % bar_len
        avail = bar_len - pos
        take = min(rem, avail)
        heads += len(_split_pieces(pos, take, bar_len, is_rest=False, meter=meter))
        cur += take
        rem -= take
    return heads


def quantize_melody(
    raw_melody: list[dict[str, Any]],
    timemap: TimeMap,
) -> list[dict[str, Any]]:
    """Project SheetSage melody onto TimeMap grid, filter spikes, apply 4 BPM-adaptive legato rules."""
    if not raw_melody:
        return []

    meter = timemap.meter or [4, 4]
    bar_len = max(4, int(round(meter[0] * (16.0 / max(1, meter[1])))))
    bpm = max(40.0, float(timemap.bpm or 120.0))
    beat_ms = 60000.0 / bpm

    provisional: list[dict[str, Any]] = []
    for raw in raw_melody:
        t_start = float(raw.get("start", raw.get("t", 0.0)))
        t_end = float(raw.get("end", raw.get("te", t_start + 0.25)))
        if t_end <= t_start:
            t_end = t_start + 0.1
        pitch = int(round(float(raw.get("pitch", raw.get("p", 60)))))
        pitch = max(21, min(108, pitch))
        tr_raw = raw.get("track", raw.get("tr", 1))
        if isinstance(tr_raw, str):
            tr = 0 if tr_raw.lower() in ("vocal", "vo", "voice", "0") else 1
        else:
            tr = 0 if int(tr_raw) == 0 else 1

        # Same sixteenth grid for onset AND offset (no steps_prior duration override!)
        raw_tick = timemap.t2tick(t_start)
        raw_end_tick = timemap.t2tick(t_end)
        s_step = int(round(raw_tick / STEP_TICKS))
        e_step = max(s_step + 1, int(round(raw_end_tick / STEP_TICKS)))
        d_step = e_step - s_step
        tick_start = s_step * STEP_TICKS
        dur_ticks = d_step * STEP_TICKS

        quant_t = timemap.tick2t(tick_start)
        quant_err = round(abs(t_start - quant_t), 4)
        conf = raw.get("confidence", raw.get("prob"))
        if conf is None:
            conf = max(0.35, min(0.98, 0.92 - quant_err * 1.4))
        else:
            conf = max(0.0, min(1.0, float(conf)))

        # Filter pure acoustic spikes: (< 55ms AND confidence < 0.75)
        if (t_end - t_start) < 0.055 and conf < 0.75:
            continue

        grace = (t_end - t_start) < 0.065 and d_step <= 1

        provisional.append(
            {
                "s": s_step,
                "d": d_step,
                "tick": tick_start,
                "dur": dur_ticks,
                "pitch": pitch,
                "tr": tr,
                "track": "vocal" if tr == 0 else "inst",
                "t": round(t_start, 3),
                "tEnd": round(t_end, 3),
                "quantErr": quant_err,
                "confidence": round(conf, 3),
                "grace": grace,
                "triplet": False,
            }
        )

    provisional.sort(key=lambda n: (n["s"], -n["d"], -n["confidence"]))

    # Resolve overlaps cleanly
    cleaned: list[dict[str, Any]] = []
    for n in provisional:
        if cleaned:
            prev = cleaned[-1]
            if n["s"] == prev["s"]:
                # Same grid slot: keep longer / higher-confidence note
                if n["d"] > prev["d"] or (n["d"] == prev["d"] and n["confidence"] > prev["confidence"]):
                    cleaned[-1] = n
                continue
            prev_end_s = prev["s"] + prev["d"]
            if prev_end_s > n["s"]:
                prev["d"] = max(1, n["s"] - prev["s"])
                prev["dur"] = prev["d"] * STEP_TICKS
        cleaned.append(n)

    # Apply the 4 BPM-adaptive legato / micro-gap bridging rules
    half_bar = bar_len // 2
    n_len = len(cleaned)
    for i in range(n_len):
        a = cleaned[i]
        b = cleaned[i + 1] if i + 1 < n_len else None
        end_old = a["s"] + a["d"]

        if b is not None:
            gap_s = b["s"] - end_old
            gap_ms = max(0.0, (b["t"] - a["tEnd"]) * 1000.0)

            # Rule 1 (Physical legato hard lock): gap_ms <= 35 -> a.d += gap_s
            if gap_s > 0 and gap_ms <= 35.0:
                a["d"] += gap_s
                a["dur"] = a["d"] * STEP_TICKS
                continue

            # Rule 2 (1-sixteenth release micro-gap)
            if (
                a["tr"] == b["tr"]
                and gap_s == 1
                and gap_ms <= max(165.0, 0.30 * beat_ms)
            ):
                end_new = end_old + 1
                # Does not cross barline into next bar interior (ending on barline b.s % bar_len == 0 is allowed)
                same_bar_end = ((end_old - 1) // bar_len) == ((end_new - 1) // bar_len)
                if same_bar_end:
                    c_old = _note_head_cost(a["s"], a["d"], bar_len, meter)
                    c_new = _note_head_cost(a["s"], a["d"] + 1, bar_len, meter)
                    if c_new <= c_old + 1 or (b["s"] % 4 == 0):
                        a["d"] += 1
                        a["dur"] = a["d"] * STEP_TICKS
                        continue

            # Rule 3 (2-sixteenth dual-gated micro-gap): preserves jazz syncopation
            if a["tr"] == b["tr"] and gap_s == 2:
                end_new = end_old + 2
                same_bar_end = ((end_old - 1) // bar_len) == ((end_new - 1) // bar_len)
                same_half = (
                    ((end_old - 1) // half_bar) == ((end_new - 1) // half_bar)
                    if (bar_len % 2 == 0 and half_bar >= 4)
                    else same_bar_end
                )
                if same_bar_end and same_half:
                    c_old = _note_head_cost(a["s"], a["d"], bar_len, meter)
                    c_new = _note_head_cost(a["s"], a["d"] + 2, bar_len, meter)
                    if (gap_ms <= 145.0 and c_new <= c_old) or (gap_ms <= 220.0 and c_new == 1):
                        a["d"] += 2
                        a["dur"] = a["d"] * STEP_TICKS
                        continue
        else:
            gap_s = 999

        # Rule 4 (Phrase-end cleanup): followed by real rest (gap_s >= 2), ends on weak 4th 16th
        if gap_s >= 2 and (end_old % 4 == 3) and a["d"] >= 3:
            c_old = _note_head_cost(a["s"], a["d"], bar_len, meter)
            c_new = _note_head_cost(a["s"], a["d"] + 1, bar_len, meter)
            if c_new < c_old or (a["d"] + 1) in (4, 8, 12, 16):
                a["d"] += 1
                a["dur"] = a["d"] * STEP_TICKS

    # Assign stable sequential IDs & compact aliases (s, d, p, tr, te) for frontend compatibility
    out: list[dict[str, Any]] = []
    for i, n in enumerate(cleaned):
        s_step = int(n["s"])
        d_step = max(1, int(n["d"]))
        out.append(
            {
                "id": f"m{i + 1:04d}",
                "tick": s_step * STEP_TICKS,
                "dur": d_step * STEP_TICKS,
                "pitch": n["pitch"],
                "track": n["track"],
                "t": n["t"],
                "tEnd": n["tEnd"],
                "quantErr": n["quantErr"],
                "confidence": n["confidence"],
                "grace": n["grace"],
                "tieNext": False,
                # Compact fields matching existing web ScoreView / RollStrip / musicxml.ts
                "s": s_step,
                "d": d_step,
                "p": n["pitch"],
                "tr": n["tr"],
                "te": n["tEnd"],
            }
        )
    return out


def quantize_chords(
    raw_chords: list[dict[str, Any]] | list[tuple[float, str]],
    timemap: TimeMap,
) -> list[dict[str, Any]]:
    """Quantize chord annotations onto half-beat (eighth note) grid."""
    if not raw_chords:
        return []
    items: list[tuple[float, str, str]] = []
    for c in raw_chords:
        if isinstance(c, dict):
            t = float(c.get("start", c.get("t", 0.0)))
            raw_lab = c.get("label") or c.get("chord") or c.get("name") or c.get("text")
            src = str(c.get("src", "sheetsage"))
        elif isinstance(c, (list, tuple)) and len(c) >= 2:
            t = float(c[0])
            raw_lab = str(c[1])
            src = "tsumugi-chords"
        else:
            continue
        lab = format_chord_label(raw_lab)
        if lab:
            items.append((t, lab, src))

    items.sort(key=lambda x: x[0])
    out: list[dict[str, Any]] = []
    for t, lab, src in items:
        s_raw = timemap.t2sixteenth(t)
        s = int(round(s_raw / 2.0)) * 2  # half-beat in sixteenths
        tick = s * STEP_TICKS
        if out and out[-1]["s"] == s:
            out[-1]["l"] = lab
            out[-1]["label"] = lab
            continue
        if out and out[-1]["l"] == lab:
            continue
        out.append({"tick": tick, "dur": PPQ * 2, "s": s, "l": lab, "label": lab, "src": src})

    for i in range(len(out) - 1):
        out[i]["dur"] = max(STEP_TICKS * 2, out[i + 1]["tick"] - out[i]["tick"])
    return out


def extract_key_segments(
    raw_keys: list[dict[str, Any]] | None,
    melody: list[dict[str, Any]],
    timemap: TimeMap,
    fallback_key: str | None = None,
) -> tuple[str, list[dict[str, Any]]]:
    """Return (primary_concert_key_major_name, keySegments)."""
    segs: list[dict[str, Any]] = []
    if raw_keys:
        for k in raw_keys:
            if isinstance(k, dict):
                t = float(k.get("start", k.get("t", 0.0)))
                raw_name = k.get("key") or k.get("label") or k.get("name")
            elif isinstance(k, str):
                t = 0.0
                raw_name = k
            else:
                continue
            if not raw_name:
                continue
            maj_name, _, _, mode = parse_key_name(str(raw_name))
            tick = int(round(timemap.t2tick(t) / PPQ)) * PPQ
            key_str = f"{maj_name}:{mode}"
            if not segs or segs[-1]["key"] != key_str:
                segs.append({"tick": tick, "key": key_str, "major": maj_name})
    if not segs:
        if fallback_key:
            maj_name, _, _, mode = parse_key_name(fallback_key)
        else:
            maj_name = estimate_key_from_pitches([n["p"] for n in melody])
            mode = "major"
        segs = [{"tick": 0, "key": f"{maj_name}:{mode}", "major": maj_name}]
    return segs[0]["major"], segs


def build_score_model(
    sheetsage: dict[str, Any],
    timemap: TimeMap,
    raw_chords: list[Any] | None = None,
    raw_keys: list[Any] | None = None,
    raw_sections: list[Any] | None = None,
    lyrics: list[dict[str, Any]] | None = None,
    fallback_key: str | None = None,
    edits: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Build canonical ScoreModel JSON ready for storage & frontend playback."""
    melody = quantize_melody(sheetsage.get("melody") or [], timemap)
    chords_input = raw_chords if raw_chords is not None else (sheetsage.get("chords") or [])
    chords = quantize_chords(chords_input, timemap)
    keys_input = raw_keys if raw_keys is not None else (sheetsage.get("keys") or [])
    primary_key, key_segments = extract_key_segments(keys_input, melody, timemap, fallback_key=fallback_key)

    meter = timemap.meter or [4, 4]
    steps_per_bar = max(4, int(round(meter[0] * (16.0 / max(1, meter[1])))))

    if melody:
        bar0 = min(0, math.floor(melody[0]["s"] / steps_per_bar))
        last_n = melody[-1]
        bar1 = math.floor((last_n["s"] + last_n["d"] - 1) / steps_per_bar) + 1
    else:
        total_beats = max(4, len(timemap.beats) - timemap.first_downbeat_index)
        bar0 = 0
        bar1 = max(4, math.ceil(total_beats / max(1, meter[0])))

    duration = float(sheetsage.get("duration") or (timemap.beats[-1] if timemap.beats else 180.0))

    meter_segments = [{"tick": 0, "meter": list(meter)}]
    for b in timemap.bars:
        m = b.get("meter")
        if m and m != meter_segments[-1]["meter"]:
            meter_segments.append({"tick": b["tick"], "meter": list(m)})

    return {
        "version": 1,
        "ppq": PPQ,
        "duration": round(duration, 3),
        "bpm": round(timemap.bpm),
        "bpmExact": round(timemap.bpm, 2),
        "meter": list(meter),
        "stepsPerBar": steps_per_bar,
        "key": primary_key,
        "bar0": bar0,
        "bar1": bar1,
        "firstDownbeatIndex": timemap.first_downbeat_index,
        "beats": [round(b, 4) for b in timemap.beats],
        "keySegments": key_segments,
        "meterSegments": meter_segments,
        "sections": raw_sections or [],
        "chords": chords,
        "melody": melody,
        "lyrics": lyrics or [],
        "edits": edits or [],
    }


# ---------------- MusicXML Export ----------------

_CHORD_KIND_MAP: dict[str, str] = {
    "": "major",
    "m": "minor",
    "7": "dominant",
    "maj7": "major-seventh",
    "m7": "minor-seventh",
    "dim": "diminished",
    "dim7": "diminished-seventh",
    "aug": "augmented",
    "sus4": "suspended-fourth",
    "sus2": "suspended-second",
    "m7♭5": "half-diminished",
    "m7b5": "half-diminished",
    "6": "major-sixth",
    "m6": "minor-sixth",
    "9": "dominant-ninth",
    "maj9": "major-ninth",
    "m9": "minor-ninth",
    "add9": "major",
}


def _chord_xml(label: str, transpose_semitones: int, fifths: int) -> str:
    """Build native MusicXML 3.1 <harmony> element with root/bass transposition & proper <kind>."""
    clean = label.replace("♭", "b").replace("♯", "#").strip()
    if not clean:
        return ""
    main_part, _, bass_part = clean.partition("/")
    if not main_part or main_part[0].upper() not in "ABCDEFG":
        return ""

    idx = 1
    if idx < len(main_part) and main_part[idx] in ("#", "b"):
        idx += 1
    raw_root = main_part[0].upper() + main_part[1:idx]
    qual_raw = main_part[idx:]
    # Preserve pretty accidental symbols in kind text
    qual_display = qual_raw.replace("b", "♭").replace("#", "♯")

    root_pc = NAME_TO_PC.get(raw_root)
    if root_pc is None:
        return ""
    trans_root_pc = (root_pc + transpose_semitones) % 12
    root_step, root_alter, _ = spell_pitch(60 + trans_root_pc, fifths)
    root_alter_xml = f"<root-alter>{root_alter}</root-alter>" if root_alter else ""

    kind_val = _CHORD_KIND_MAP.get(qual_display, _CHORD_KIND_MAP.get(qual_raw, "other"))
    kind_text_attr = f' text="{escape(qual_display)}"'

    bass_xml = ""
    if bass_part and bass_part[0].upper() in "ABCDEFG":
        b_idx = 1
        if b_idx < len(bass_part) and bass_part[b_idx] in ("#", "b"):
            b_idx += 1
        raw_bass = bass_part[0].upper() + bass_part[1:b_idx]
        bass_pc = NAME_TO_PC.get(raw_bass)
        if bass_pc is not None:
            trans_bass_pc = (bass_pc + transpose_semitones) % 12
            b_step, b_alter, _ = spell_pitch(60 + trans_bass_pc, fifths)
            b_alter_xml = f"<bass-alter>{b_alter}</bass-alter>" if b_alter else ""
            bass_xml = f"<bass><bass-step>{b_step}</bass-step>{b_alter_xml}</bass>"

    return (
        f"<harmony>"
        f"<root><root-step>{root_step}</root-step>{root_alter_xml}</root>"
        f"<kind{kind_text_attr}>{kind_val}</kind>"
        f"{bass_xml}"
        f"</harmony>"
    )


def _compute_beams(events: list[dict[str, Any]], meter: list[int], bar_len: int) -> None:
    """Attach explicit MusicXML <beam> tags (level 1 & 2) to beamable note events in a measure."""
    is_compound = _is_compound_meter(meter)
    is_duple_4 = meter[1] == 4 and meter[0] in (2, 4) and bar_len in (8, 16)
    beat_len = 6 if is_compound else max(2, int(round(16.0 / max(1, meter[1]))))
    sub_len = 2 if is_compound else beat_len

    # Partition events into maximal contiguous beamable runs broken by rests or quarter+ notes
    raw_runs: list[list[dict[str, Any]]] = []
    cur: list[dict[str, Any]] = []
    for ev in events:
        if (not ev["is_rest"]) and ev["dur"] in (1, 2, 3):
            cur.append(ev)
        else:
            if cur:
                raw_runs.append(cur)
                cur = []
    if cur:
        raw_runs.append(cur)

    # Split each run into metric beam groups
    groups: list[list[dict[str, Any]]] = []
    for run in raw_runs:
        if is_duple_4:
            # First split by half-bar (8 sixteenths)
            half_buckets: dict[int, list[dict[str, Any]]] = {}
            for ev in run:
                hb = ev["pos"] // 8
                half_buckets.setdefault(hb, []).append(ev)
            for hb in sorted(half_buckets.keys()):
                sub_run = half_buckets[hb]
                # Pure 8ths beam per half-bar; any 16th or dotted-8th splits per beat (4 sixteenths)
                if all(ev["dur"] == 2 for ev in sub_run):
                    groups.append(sub_run)
                else:
                    beat_buckets: dict[int, list[dict[str, Any]]] = {}
                    for ev in sub_run:
                        bb = ev["pos"] // 4
                        beat_buckets.setdefault(bb, []).append(ev)
                    for bb in sorted(beat_buckets.keys()):
                        groups.append(beat_buckets[bb])
        else:
            beat_buckets = {}
            for ev in run:
                bb = ev["pos"] // beat_len
                beat_buckets.setdefault(bb, []).append(ev)
            for bb in sorted(beat_buckets.keys()):
                groups.append(beat_buckets[bb])

    # Emit level 1 & level 2 beam tags
    for grp in groups:
        if len(grp) < 2:
            continue
        for idx, ev in enumerate(grp):
            beams: list[tuple[int, str]] = []
            if idx == 0:
                beams.append((1, "begin"))
            elif idx == len(grp) - 1:
                beams.append((1, "end"))
            else:
                beams.append((1, "continue"))

            if ev["dur"] == 1:
                sub_id = ev["pos"] // sub_len
                prev16 = (
                    idx > 0
                    and grp[idx - 1]["dur"] == 1
                    and (grp[idx - 1]["pos"] // sub_len) == sub_id
                )
                next16 = (
                    idx + 1 < len(grp)
                    and grp[idx + 1]["dur"] == 1
                    and (grp[idx + 1]["pos"] // sub_len) == sub_id
                )
                if prev16 and next16:
                    beams.append((2, "continue"))
                elif not prev16 and next16:
                    beams.append((2, "begin"))
                elif prev16 and not next16:
                    beams.append((2, "end"))
                else:
                    if idx == 0:
                        beams.append((2, "forward hook"))
                    elif idx == len(grp) - 1:
                        beams.append((2, "backward hook"))
                    elif (ev["pos"] % sub_len) < (sub_len / 2.0):
                        beams.append((2, "forward hook"))
                    else:
                        beams.append((2, "backward hook"))
            ev["beams"] = beams


_SHARP_ORDER = ("F", "C", "G", "D", "A", "E", "B")
_FLAT_ORDER = ("B", "E", "A", "D", "G", "C", "F")
_ACCID_NAME: dict[int, str] = {
    -2: "flat-flat",
    -1: "flat",
    0: "natural",
    1: "sharp",
    2: "double-sharp",
}


def _key_default_alter(fifths: int) -> dict[str, int]:
    out = {s: 0 for s in "ABCDEFG"}
    if fifths > 0:
        for s in _SHARP_ORDER[: min(7, fifths)]:
            out[s] = 1
    elif fifths < 0:
        for s in _FLAT_ORDER[: min(7, -fifths)]:
            out[s] = -1
    return out


def export_musicxml(
    score: dict[str, Any],
    transpose_semitones: int = 0,
    part_name: str = "Melody",
    title: str = "",
) -> str:
    """Export canonical ScoreModel to publication-grade MusicXML 3.1 with beams, accidentals, anacrusis & harmony."""
    meter_raw = score.get("meter") or [4, 4]
    beats_num, beat_type = max(1, int(meter_raw[0])), max(1, int(meter_raw[1]))
    meter = [beats_num, beat_type]
    bar_len = max(4, int(round(beats_num * (16.0 / beat_type))))
    bar0 = int(score.get("bar0", 0))
    bar1 = int(score.get("bar1", max(bar0 + 1, 4)))
    melody = score.get("melody") or []
    chords = score.get("chords") or []

    _, fifths = transpose_key(score.get("key") or "C", transpose_semitones)
    key_default = _key_default_alter(fifths)
    # Index chords by 16th step
    chord_by_step: dict[int, str] = {}
    for c in chords:
        chord_by_step[int(c["s"])] = str(c.get("l") or c.get("label") or "")

    notes = [n for n in melody if n["s"] < bar1 * bar_len and n["s"] + n["d"] > bar0 * bar_len]
    ni = 0
    rest_id = 0
    carry: dict[str, Any] | None = None
    measures: list[str] = []
    has_anacrusis = bar0 < 0 and bool(notes) and notes[0]["s"] < 0

    for bar in range(bar0, bar1):
        start = bar * bar_len
        end = start + bar_len
        pos = 0
        is_implicit = False
        events: list[dict[str, Any]] = []

        # Anacrusis pickup measure (bar == bar0 < 0): start at first note without filling leading rests
        if bar == bar0 and has_anacrusis and carry is None and ni < len(notes):
            first_rel = notes[ni]["s"] - start
            if 0 < first_rel < bar_len:
                pos = first_rel
                is_implicit = True

        def _collect_harmony(cur_step: int) -> str:
            lab = chord_by_step.get(cur_step)
            if lab:
                return _chord_xml(lab, transpose_semitones, fifths)
            return ""

        def write_note(n: dict[str, Any], length: int, tie_start: bool, tie_stop: bool, k: int) -> None:
            nonlocal pos
            midi = max(21, min(108, int(n["p"]) + transpose_semitones))
            step, alter, octave = spell_pitch(midi, fifths)
            pieces = _split_pieces(pos, length, bar_len, is_rest=False, meter=meter)
            for i, d in enumerate(pieces):
                harm_xml = _collect_harmony(start + pos)
                nid = n["id"] if (k == 0 and i == 0) else f"{n['id']}-t{k}-{i}"
                ntype, dot = _XML_TYPES.get(d, ("16th", False))
                ts = tie_stop or i > 0
                tst = tie_start or i < len(pieces) - 1
                events.append(
                    {
                        "is_rest": False,
                        "pos": pos,
                        "dur": d,
                        "id": nid,
                        "step": step,
                        "alter": alter,
                        "octave": octave,
                        "type": ntype,
                        "dot": dot,
                        "tie_stop": ts,
                        "tie_start": tst,
                        "harmony": harm_xml,
                        "beams": [],
                    }
                )
                pos += d

        def write_rest(length: int) -> None:
            nonlocal pos, rest_id
            # Whole-measure empty rest (for any time signature)
            if pos == 0 and length == bar_len and not is_implicit:
                harm_xml = _collect_harmony(start)
                ntype, dot = _XML_TYPES.get(bar_len, ("whole", False))
                type_xml = f"<type>{ntype}</type>" if bar_len in _XML_TYPES else ""
                dot_xml = "<dot/>" if (bar_len in _XML_TYPES and dot) else ""
                events.append(
                    {
                        "is_rest": True,
                        "pos": 0,
                        "dur": bar_len,
                        "id": f"r{rest_id}",
                        "whole_measure": True,
                        "type_xml": type_xml,
                        "dot_xml": dot_xml,
                        "harmony": harm_xml,
                    }
                )
                rest_id += 1
                pos += bar_len
                return

            for d in _split_pieces(pos, length, bar_len, is_rest=True, meter=meter):
                harm_xml = _collect_harmony(start + pos)
                ntype, dot = _XML_TYPES.get(d, ("16th", False))
                events.append(
                    {
                        "is_rest": True,
                        "pos": pos,
                        "dur": d,
                        "id": f"r{rest_id}",
                        "whole_measure": False,
                        "type_xml": f"<type>{ntype}</type>",
                        "dot_xml": "<dot/>" if dot else "",
                        "harmony": harm_xml,
                    }
                )
                rest_id += 1
                pos += d

        if carry is not None:
            length = min(carry["remain"], bar_len)
            write_note(carry["note"], length, carry["remain"] > bar_len, True, carry["k"])
            if carry["remain"] > bar_len:
                carry = {"note": carry["note"], "remain": carry["remain"] - bar_len, "k": carry["k"] + 1}
            else:
                carry = None

        while ni < len(notes) and notes[ni]["s"] < end:
            n = notes[ni]
            ni += 1
            rel = n["s"] - start
            if rel < pos:
                continue
            if rel > pos:
                write_rest(rel - pos)
            avail = bar_len - pos
            if avail <= 0:
                break
            if n["d"] > avail:
                write_note(n, avail, True, False, 0)
                carry = {"note": n, "remain": n["d"] - avail, "k": 1}
            else:
                write_note(n, n["d"], False, False, 0)

        if pos < bar_len and carry is None:
            write_rest(bar_len - pos)

        # Compute explicit beat-grouped <beam> tags for all notes in this measure
        _compute_beams(events, meter, bar_len)

        # Textbook per-measure <accidental> tracking per (step, octave) against key signature
        bar_alter: dict[tuple[str, int], int] = {}
        parts: list[str] = []
        for ev in events:
            if ev.get("harmony"):
                parts.append(ev["harmony"])
            if ev["is_rest"]:
                meas_attr = ' measure="yes"' if ev.get("whole_measure") else ""
                parts.append(
                    f'<note id="{ev["id"]}"><rest{meas_attr}/><duration>{ev["dur"]}</duration>'
                    f'{ev["type_xml"]}{ev["dot_xml"]}</note>'
                )
            else:
                alter = int(ev["alter"] or 0)
                k_pitch = (ev["step"], int(ev["octave"]))
                prev_alter = bar_alter.get(k_pitch, key_default[ev["step"]])
                accid_xml = ""
                if ev["tie_stop"]:
                    # Skip <accidental> on tied continuations, but track active alteration in bar
                    bar_alter[k_pitch] = alter
                else:
                    if alter != prev_alter:
                        acc_name = _ACCID_NAME.get(alter)
                        if acc_name:
                            accid_xml = f"<accidental>{acc_name}</accidental>"
                        bar_alter[k_pitch] = alter

                alter_xml = f"<alter>{alter}</alter>" if alter else ""
                tie_xml = (
                    ('<tie type="stop"/>' if ev["tie_stop"] else "")
                    + ('<tie type="start"/>' if ev["tie_start"] else "")
                )
                dot_xml = "<dot/>" if ev["dot"] else ""
                beam_xml = "".join(f'<beam number="{lvl}">{val}</beam>' for lvl, val in ev.get("beams", []))
                notations = ""
                if ev["tie_stop"] or ev["tie_start"]:
                    notations = (
                        "<notations>"
                        + ('<tied type="stop"/>' if ev["tie_stop"] else "")
                        + ('<tied type="start"/>' if ev["tie_start"] else "")
                        + "</notations>"
                    )
                parts.append(
                    f'<note id="{escape(ev["id"])}">'
                    f"<pitch><step>{ev['step']}</step>{alter_xml}<octave>{ev['octave']}</octave></pitch>"
                    f"<duration>{ev['dur']}</duration>{tie_xml}<type>{ev['type']}</type>{dot_xml}{accid_xml}{beam_xml}{notations}"
                    f"</note>"
                )

        attrs = ""
        if bar == bar0:
            attrs = (
                f"<attributes><divisions>4</divisions>"
                f"<key><fifths>{fifths}</fifths></key>"
                f"<time><beats>{beats_num}</beats><beat-type>{beat_type}</beat-type></time>"
                f"<clef><sign>G</sign><line>2</line></clef></attributes>"
            )
        meas_num = 0 if is_implicit else (bar + 1 if has_anacrusis else bar - bar0 + 1)
        imp_attr = ' implicit="yes"' if is_implicit else ""
        measures.append(f'<measure number="{meas_num}"{imp_attr} id="m{bar}">{attrs}{"".join(parts)}</measure>')

    work_xml = f"<work><work-title>{escape(title)}</work-title></work>" if title else ""
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<score-partwise version="3.1">'
        f"{work_xml}"
        f'<part-list><score-part id="P1"><part-name>{escape(part_name)}</part-name></score-part></part-list>'
        f'<part id="P1">{"".join(measures)}</part>'
        "</score-partwise>"
    )
