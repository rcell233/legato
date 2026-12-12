"""Melody <-> tsumugi MIDI track/stem matching and accompaniment MIDI rendering."""
from __future__ import annotations

import io
from pathlib import Path
from typing import Any

import mido
import pretty_midi

from backend.analysis.theory import NAME_TO_PC, parse_key_name
from backend.analysis.timemap import PPQ, TimeMap

# GM program heuristics -> Demucs 6-stem bucket
def program_to_stem(program: int, is_drum: bool, name: str = "") -> str:
    if is_drum:
        return "drums"
    low = name.lower()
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


def extract_midi_metadata(midi_path: Path) -> dict[str, Any]:
    """Extract chord markers, key signature, and compact track roll data from tsumugi.mid."""
    chords: list[tuple[float, str]] = []
    pm = pretty_midi.PrettyMIDI(str(midi_path))
    try:
        mf = mido.MidiFile(str(midi_path))
        for tr in mf.tracks:
            tick = 0
            for msg in tr:
                tick += msg.time
                if msg.is_meta and msg.type == "marker":
                    chords.append((float(pm.tick_to_time(tick)), str(msg.text)))
    except Exception:
        pass

    key_name: str | None = None
    if pm.key_signature_changes:
        try:
            key_name = pretty_midi.key_number_to_key_name(pm.key_signature_changes[0].key_number)
        except Exception:
            key_name = None

    tracks: list[dict[str, Any]] = []
    for inst in pm.instruments:
        if not inst.notes:
            continue
        name = inst.name or (
            "Drums" if inst.is_drum else pretty_midi.program_to_instrument_name(inst.program)
        )
        tracks.append(
            {
                "name": name,
                "program": int(inst.program),
                "drum": bool(inst.is_drum),
                "stem": program_to_stem(int(inst.program), bool(inst.is_drum), name),
                "notes": [
                    [
                        round(float(n.start), 3),
                        round(float(max(0.02, n.end - n.start)), 3),
                        int(n.pitch),
                        int(n.velocity),
                    ]
                    for n in inst.notes
                ],
            }
        )
    return {"chords": chords, "key": key_name, "tracks": tracks}


def match_melody_to_midi(
    melody: list[dict[str, Any]],
    midi_path: Path,
) -> dict[str, Any]:
    """Match each SheetSage melody note to overlapping MIDI track notes and infer dominant lead stem."""
    pm = pretty_midi.PrettyMIDI(str(midi_path))
    # Pre-index non-drum tracks sorted by start time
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

    matches: list[dict[str, Any]] = []
    stem_hits: dict[str, int] = {}
    track_hits: dict[int, int] = {}
    matched_midi_ids: set[tuple[int, int]] = set()

    for m in melody:
        mt0 = float(m["t"])
        mt1 = float(m["tEnd"])
        mp = int(m["p"])
        is_vocal = int(m.get("tr", 1)) == 0
        best_match: tuple[float, int, str, str, int] | None = None

        for ti, name, stem, ns in track_notes:
            # Binary-ish scan using simple bounds (track notes are typically < 3000)
            for s, e, p, ni in ns:
                if e < mt0 - 0.12:
                    continue
                if s > mt1 + 0.12:
                    break
                # Exact pitch or octave match
                dp = abs(p - mp)
                if dp != 0 and dp != 12:
                    continue
                overlap = min(e, mt1) - max(s, mt0)
                onset_diff = abs(s - mt0)
                if overlap < -0.05 and onset_diff > 0.12:
                    continue
                score = (2.0 if dp == 0 else 0.8) + max(0.0, overlap) - onset_diff * 2.0
                if best_match is None or score > best_match[0]:
                    best_match = (score, ti, name, stem, ni)

        if best_match is not None:
            _, ti, name, stem, ni = best_match
            eff_stem = "vocals" if is_vocal else stem
            stem_hits[eff_stem] = stem_hits.get(eff_stem, 0) + 1
            track_hits[ti] = track_hits.get(ti, 0) + 1
            matched_midi_ids.add((ti, ni))
            matches.append(
                {
                    "noteId": m["id"],
                    "trackIndex": ti,
                    "trackName": name,
                    "noteIndex": ni,
                    "stem": eff_stem,
                }
            )
        else:
            eff_stem = "vocals" if is_vocal else "other"
            stem_hits[eff_stem] = stem_hits.get(eff_stem, 0) + 1
            matches.append(
                {
                    "noteId": m["id"],
                    "trackIndex": None,
                    "trackName": None,
                    "noteIndex": None,
                    "stem": eff_stem,
                }
            )

    # Determine dominant lead stem(s)
    total = max(1, len(melody))
    dominant_stem = max(stem_hits.items(), key=lambda kv: kv[1])[0] if stem_hits else "vocals"
    inst_stem_counts = {k: v for k, v in stem_hits.items() if k not in ("vocals", "drums", "bass")}
    dominant_inst_stem = max(inst_stem_counts.items(), key=lambda kv: kv[1])[0] if inst_stem_counts else "other"

    return {
        "totalMelodyNotes": len(melody),
        "matchedNotes": len(matched_midi_ids),
        "matchRatio": round(len(matched_midi_ids) / total, 3),
        "dominantStem": dominant_stem,
        "dominantInstStem": dominant_inst_stem,
        "stemCounts": stem_hits,
        "trackCounts": {str(k): v for k, v in track_hits.items()},
        "matches": matches,
    }


def _chord_to_midi_pitches(label: str) -> list[int]:
    """Convert a chord label like 'Cm7', 'F♯maj7/C♯' into voicing MIDI pitches around C3-C4."""
    clean = label.replace("♭", "b").replace("♯", "#").strip()
    if not clean:
        return []
    main, _, bass_str = clean.partition("/")
    root_str = main[0].upper()
    idx = 1
    if len(main) > 1 and main[1] in ("#", "b"):
        root_str += main[1]
        idx = 2
    pc = NAME_TO_PC.get(root_str)
    if pc is None:
        return []
    qual = main[idx:].lower()
    if qual.startswith("dim7"):
        ivs = [0, 3, 6, 9]
    elif qual.startswith("dim"):
        ivs = [0, 3, 6]
    elif qual.startswith("aug"):
        ivs = [0, 4, 8]
    elif qual.startswith("sus2"):
        ivs = [0, 2, 7]
    elif qual.startswith("sus4") or qual.startswith("sus"):
        ivs = [0, 5, 7]
    elif qual.startswith("m7b5") or qual.startswith("m7-5"):
        ivs = [0, 3, 6, 10]
    elif qual.startswith("m7") or qual.startswith("min7"):
        ivs = [0, 3, 7, 10]
    elif qual.startswith("maj7"):
        ivs = [0, 4, 7, 11]
    elif qual.startswith("m") or qual.startswith("min"):
        ivs = [0, 3, 7]
    elif "7" in qual:
        ivs = [0, 4, 7, 10]
    else:
        ivs = [0, 4, 7]

    base = 48 + pc
    pitches = [base + iv for iv in ivs]
    if bass_str:
        bpc = NAME_TO_PC.get(bass_str[0].upper() + (bass_str[1] if len(bass_str) > 1 and bass_str[1] in "#b" else ""))
        if bpc is not None:
            pitches.insert(0, 36 + bpc)
    return pitches


def render_fallback_midi(
    score: dict[str, Any],
    timemap: TimeMap,
    remove_melody: bool = True,
    steady: bool = False,
    transpose: int = 0,
) -> bytes:
    """Synthesize a clean MIDI accompaniment from score.json when Stage B tsumugi.mid is absent."""
    bpm = float(score.get("bpm") or timemap.bpm or 120.0)
    pm = pretty_midi.PrettyMIDI(initial_tempo=bpm)

    def tick_to_out_t(tick: float) -> float:
        if steady:
            return max(0.0, (tick / PPQ) * (60.0 / max(30.0, bpm)))
        return max(0.0, timemap.tick2t(tick))

    # Chord pad / electric piano track
    ep = pretty_midi.Instrument(program=4, name="Electric Piano")
    bass = pretty_midi.Instrument(program=33, name="Electric Bass")
    chords = score.get("chords") or []
    for c in chords:
        t0 = tick_to_out_t(float(c["tick"]))
        t1 = tick_to_out_t(float(c["tick"] + c.get("dur", PPQ * 2)))
        if t1 <= t0 + 0.05:
            t1 = t0 + 0.5
        pitches = _chord_to_midi_pitches(str(c.get("l") or c.get("label") or ""))
        if not pitches:
            continue
        root_bass = max(28, min(55, (pitches[0] % 12) + 36 + transpose))
        bass.notes.append(pretty_midi.Note(velocity=78, pitch=root_bass, start=t0, end=max(t0 + 0.1, t1 - 0.03)))
        for p in pitches:
            tp = max(36, min(84, p + transpose))
            ep.notes.append(pretty_midi.Note(velocity=62, pitch=tp, start=t0, end=max(t0 + 0.1, t1 - 0.03)))

    if ep.notes:
        pm.instruments.append(ep)
    if bass.notes:
        pm.instruments.append(bass)

    # Optional melody track (if remove_melody is False, or if no chords exist at all)
    if not remove_melody or not chords:
        mel_inst = pretty_midi.Instrument(program=65, name="Lead Melody")
        for n in score.get("melody") or []:
            if steady:
                t0 = tick_to_out_t(float(n["tick"]))
                t1 = tick_to_out_t(float(n["tick"] + n["dur"]))
            else:
                t0 = max(0.0, float(n["t"]))
                t1 = max(t0 + 0.05, float(n["tEnd"]))
            p = max(21, min(108, int(n["p"]) + transpose))
            mel_inst.notes.append(pretty_midi.Note(velocity=90, pitch=p, start=t0, end=t1))
        if mel_inst.notes:
            pm.instruments.append(mel_inst)

    buf = io.BytesIO()
    pm.write(buf)
    return buf.getvalue()


def render_accompaniment_midi(
    midi_path: Path | None,
    score: dict[str, Any],
    timemap: TimeMap,
    melody_match: dict[str, Any] | None = None,
    remove_melody: bool = False,
    steady: bool = False,
    transpose: int = 0,
) -> tuple[bytes, str]:
    """Render MIDI bytes. When remove_melody=False, steady=False, transpose=0, serves raw tsumugi.mid intact."""
    if not midi_path or not midi_path.exists():
        return render_fallback_midi(score, timemap, remove_melody=remove_melody, steady=steady, transpose=transpose), "fallback"

    if not remove_melody and not steady and transpose == 0:
        return midi_path.read_bytes(), "tsumugi"

    pm = pretty_midi.PrettyMIDI(str(midi_path))
    bpm = float(score.get("bpm") or timemap.bpm or 120.0)
    sec_per_tick = 60.0 / max(30.0, bpm) / PPQ

    # Build set of (track_index, note_index) to drop if remove_melody is requested
    drop_set: set[tuple[int, int]] = set()
    if remove_melody and melody_match:
        for m in melody_match.get("matches") or []:
            ti = m.get("trackIndex")
            ni = m.get("noteIndex")
            if ti is not None and ni is not None:
                drop_set.add((int(ti), int(ni)))

    def map_time(t: float) -> float:
        if not steady:
            return max(0.0, t)
        tick = timemap.t2tick(t)
        return max(0.0, tick * sec_per_tick)

    out_pm = pretty_midi.PrettyMIDI(initial_tempo=bpm)
    for ti, inst in enumerate(pm.instruments):
        new_inst = pretty_midi.Instrument(program=inst.program, is_drum=inst.is_drum, name=inst.name)
        for ni, n in enumerate(inst.notes):
            if (ti, ni) in drop_set:
                continue
            s = map_time(float(n.start))
            e = map_time(float(n.end))
            if e <= s + 0.015:
                e = s + 0.02
            pitch = int(n.pitch) if inst.is_drum else max(21, min(108, int(n.pitch) + transpose))
            new_inst.notes.append(
                pretty_midi.Note(velocity=int(n.velocity), pitch=pitch, start=s, end=e)
            )
        if new_inst.notes:
            out_pm.instruments.append(new_inst)

    buf = io.BytesIO()
    out_pm.write(buf)
    return buf.getvalue(), "tsumugi"
