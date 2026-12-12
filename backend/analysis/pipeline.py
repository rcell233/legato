"""High-level analysis post-processing hooks invoked after Stage A (score_fast) and Stage B (full_stems)."""
from __future__ import annotations

import json
import logging
import shutil
import time
from pathlib import Path
from typing import Any

from backend import config, db
from backend.analysis.difficulty import evaluate_song_difficulty
from backend.analysis.melody_match import extract_midi_metadata, match_melody_to_midi
from backend.analysis.mix import compute_stem_peaks, ensure_local_original_mp3, find_mix_file, find_stems, premix_lead_and_backing
from backend.analysis.quantize import build_score_model, export_musicxml, parse_lrc
from backend.analysis.segments import build_phrases, build_sections
from backend.analysis.timemap import TimeMap, build_timemap

logger = logging.getLogger(__name__)


def _read_json(path: Path) -> Any | None:
    if not path.exists():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception as exc:
        logger.warning("Failed to read JSON %s: %s", path, exc)
        return None


def _write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(path)


def _load_edits(sdir: Path) -> list[dict[str, Any]]:
    edits_path = sdir / "edits" / "edits.jsonl"
    if not edits_path.exists():
        return []
    out: list[dict[str, Any]] = []
    for line in edits_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            out.append(json.loads(line))
        except Exception:
            continue
    return out


def _apply_edits_to_sheetsage(sheetsage: dict[str, Any], edits: list[dict[str, Any]]) -> tuple[dict[str, Any], bool]:
    """Replay user beat/melody edits on top of SheetSage output."""
    if not edits:
        return sheetsage, False
    data = json.loads(json.dumps(sheetsage))
    beats_edited = False
    for e in edits:
        kind = e.get("type")
        if kind == "beats":
            if "beats" in e and isinstance(e["beats"], list) and len(e["beats"]) >= 2:
                data["beats"] = [float(x) for x in e["beats"]]
                beats_edited = True
            if "downbeats" in e and isinstance(e["downbeats"], list):
                data["downbeats"] = [float(x) for x in e["downbeats"]]
            if "offsetSec" in e:
                off = float(e["offsetSec"])
                data["beats"] = [round(float(x) + off, 4) for x in data.get("beats", [])]
                data["downbeats"] = [round(float(x) + off, 4) for x in data.get("downbeats", [])]
                beats_edited = True
        elif kind == "melody_patch":
            # Patch specific note pitches/durations by index or noteId
            patches = e.get("patches") or []
            mel = data.get("melody") or []
            for p in patches:
                idx = p.get("index")
                if idx is not None and 0 <= int(idx) < len(mel):
                    if p.get("delete"):
                        mel[int(idx)] = None
                    else:
                        if "pitch" in p:
                            mel[int(idx)]["pitch"] = int(p["pitch"])
                        if "start" in p:
                            mel[int(idx)]["start"] = float(p["start"])
                        if "end" in p:
                            mel[int(idx)]["end"] = float(p["end"])
            data["melody"] = [n for n in mel if n is not None]
    return data, beats_edited


def _save_manifest(sdir: Path, patch: dict[str, Any]) -> dict[str, Any]:
    mpath = sdir / "manifest.json"
    manifest = _read_json(mpath) or {"version": 1}
    manifest.update(patch)
    manifest["updatedAt"] = int(time.time())
    _write_json(mpath, manifest)
    return manifest


def process_score_stage(
    song_id: str,
    data_dir: Path | None = None,
    db_file: Path | None = None,
    elapsed_sec: float = 0.0,
) -> dict[str, Any]:
    """Post-process Stage A (SheetSage) outputs into timemap, score.json, MusicXML, segments, and difficulty."""
    root = data_dir or config.DATA_DIR
    sdir = config.song_dir(song_id, root)
    db_path = db_file or config.db_path(root)

    ss_path = sdir / "analysis" / "sheetsage.json"
    sheetsage = _read_json(ss_path)
    if not sheetsage:
        raise FileNotFoundError(f"Missing sheetsage.json for {song_id} at {ss_path}")

    edits = _load_edits(sdir)
    sheetsage, beats_edited = _apply_edits_to_sheetsage(sheetsage, edits)

    # Optional separate Stage A files
    sections_raw = _read_json(sdir / "analysis" / "sections.json")
    if isinstance(sections_raw, dict):
        sections_raw = sections_raw.get("sections")
    if sections_raw is None:
        sections_raw = sheetsage.get("sections")

    keys_raw = _read_json(sdir / "analysis" / "keys.json")
    if isinstance(keys_raw, dict):
        keys_raw = keys_raw.get("keys")
    if keys_raw is None:
        keys_raw = sheetsage.get("keys")

    chords_raw = _read_json(sdir / "analysis" / "chords.json")
    if isinstance(chords_raw, dict):
        chords_raw = chords_raw.get("chords")
    if chords_raw is None:
        chords_raw = sheetsage.get("chords")

    # If tsumugi.mid already exists, also extract its chords/key as rich fallback
    midi_path = sdir / "analysis" / "tsumugi.mid"
    midi_meta = extract_midi_metadata(midi_path) if midi_path.exists() else None
    if (not chords_raw) and midi_meta and midi_meta.get("chords"):
        chords_raw = midi_meta["chords"]
    fallback_key = midi_meta.get("key") if midi_meta else None

    # Fetch song row for lrc_path & title
    with db.connect(db_path) as conn:
        song_row = conn.execute("SELECT * FROM song WHERE id = ?", (song_id,)).fetchone()
    if not song_row:
        raise KeyError(f"Song {song_id} not registered in SQLite")

    lrc_path = Path(song_row["lrc_path"]) if song_row["lrc_path"] else None
    lyrics = parse_lrc(lrc_path)
    if not lyrics:
        prev_score = _read_json(sdir / "derived" / "score.json")
        if prev_score and prev_score.get("lyrics"):
            lyrics = prev_score["lyrics"]

    # Ensure local 160kbps MP3 cache of original audio exists (best-effort; skips invalid dummy test files)
    if song_row["audio_path"] and not (sdir / "audio" / "original.mp3").exists():
        ensure_local_original_mp3(song_id, song_row["audio_path"], data_dir=root)

    # 1. TimeMap
    tm = build_timemap(sheetsage, edited=beats_edited)
    _write_json(sdir / "derived" / "timemap.json", tm.to_dict())

    # 2. ScoreModel (initial without sections)
    score = build_score_model(
        sheetsage=sheetsage,
        timemap=tm,
        raw_chords=chords_raw,
        raw_keys=keys_raw,
        raw_sections=[],
        lyrics=lyrics,
        fallback_key=fallback_key,
        edits=edits,
    )

    # 3. Song-level difficulty & Decision D2 auto-instrument
    diff_summary = evaluate_song_difficulty(score)
    inst_id = diff_summary["instrument"]

    # 4. Sections & Phrases
    sections = build_sections(song_id, score, tm, raw_sections=sections_raw, inst_id=inst_id)
    phrases = build_phrases(song_id, score, tm, sections, inst_id=inst_id)

    # Attach slim section objects directly to score.json for fast player loading
    score["sections"] = [
        {
            "id": s["id"],
            "label": s["label"],
            "kind": s["kind"],
            "bar0": s["bar0"],
            "bar1": s["bar1"],
            "tStart": s["tStart"],
            "tEnd": s["tEnd"],
            "source": s["source"],
            "difficulty": s["difficulty"],
            "nps": s["nps"],
            "maxLeap": s["maxLeap"],
            "bpm": s["bpm"],
            "radar": s["radar"],
            "tags": s["tags"],
        }
        for s in sections
    ]
    score["instrument"] = inst_id
    score["difficulty"] = diff_summary["difficulty"]
    score["bestKeyDifficulty"] = diff_summary["bestKeyDifficulty"]
    score["bestKeyOffset"] = diff_summary["bestKeyOffset"]

    _write_json(sdir / "derived" / "score.json", score)
    _write_json(sdir / "derived" / "difficulty.json", diff_summary)

    # 5. Concert-pitch MusicXML
    xml_str = export_musicxml(score, transpose_semitones=0, part_name="Melody", title=song_row["title"])
    xml_path = sdir / "derived" / "score.musicxml"
    xml_path.parent.mkdir(parents=True, exist_ok=True)
    xml_path.write_text(xml_str, encoding="utf-8")

    # 6. Persist into SQLite (song metadata + segment rows + artifacts)
    # Strict invariant: a song is ONLY marked 'full_ready' when ALL required artifacts
    # (score + separated lead/backing mix + multi-track MIDI) exist.
    # Never mark a half-processed song as ready ('score_ready')!
    now = int(time.time())
    all_segs = sections + phrases
    has_stems = bool(find_stems(sdir))
    has_midi = midi_path.exists() and midi_path.stat().st_size > 0
    has_mix = bool(find_mix_file(sdir, "lead") and find_mix_file(sdir, "backing"))
    is_complete = bool(has_midi and has_mix)
    new_status = "full_ready" if is_complete else "queued"
    new_progress = 100 if is_complete else 40
    new_stage = None if is_complete else "转谱完成，等待分离伴奏"

    with db.connect(db_path) as conn:
        conn.execute(
            """
            UPDATE song SET
                duration = CASE WHEN ? > 0 THEN ? ELSE duration END,
                bpm = ?,
                key_name = ?,
                melody_source = ?,
                difficulty = ?,
                best_key_difficulty = ?,
                best_key_offset = ?,
                instrument = ?,
                status = ?,
                has_score = 1,
                has_midi = ?,
                has_stems = ?,
                has_mix = ?,
                stage = ?,
                progress = ?,
                error_msg = NULL,
                updated_at = ?
            WHERE id = ?
            """,
            (
                score["duration"],
                score["duration"],
                score["bpm"],
                score["key"],
                diff_summary["melodySource"],
                diff_summary["difficulty"],
                diff_summary["bestKeyDifficulty"],
                diff_summary["bestKeyOffset"],
                inst_id,
                new_status,
                1 if has_midi else 0,
                1 if has_stems else 0,
                1 if has_mix else 0,
                new_stage,
                new_progress,
                now,
                song_id,
            ),
        )
        # Replace segments for this song
        conn.execute("DELETE FROM segment WHERE song_id = ?", (song_id,))
        for seg in all_segs:
            conn.execute(
                """
                INSERT INTO segment (
                    id, song_id, level, label, kind, bar_start, bar_end, bars,
                    tick_start, tick_end, t_start, t_end, melody_source,
                    bpm_median, notes_per_sec, max_leap, syncopation, longest_breath_sec,
                    pitch_min, pitch_max, key_name, confidence,
                    note_count, avg_confidence, melody_coverage, difficulty,
                    radar_json, tags_json, features_json, preview_notes_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    seg["id"],
                    song_id,
                    seg["level"],
                    seg["label"],
                    seg["kind"],
                    seg["bar0"],
                    seg["bar1"],
                    seg["bars"],
                    seg["tickStart"],
                    seg["tickEnd"],
                    seg["tStart"],
                    seg["tEnd"],
                    seg["source"],
                    seg["bpm"],
                    seg["nps"],
                    seg["maxLeap"],
                    seg["syncopation"],
                    seg["breath"],
                    seg["low"],
                    seg["high"],
                    seg["key"],
                    seg["confidence"],
                    int(seg.get("noteCount", 0)),
                    float(seg.get("avgConfidence", seg["confidence"])),
                    float(seg.get("melodyCoverage", 0.0)),
                    seg["difficulty"],
                    json.dumps(seg["radar"]),
                    json.dumps(seg["tags"], ensure_ascii=False),
                    json.dumps(seg["features"], ensure_ascii=False),
                    json.dumps(seg["previewNotes"]),
                ),
            )
        db.upsert_artifact(conn, song_id, "sheetsage", "analysis/sheetsage.json", duration_sec=elapsed_sec)
        db.upsert_artifact(conn, song_id, "timemap", "derived/timemap.json")
        db.upsert_artifact(conn, song_id, "score", "derived/score.json")
        db.upsert_artifact(conn, song_id, "musicxml", "derived/score.musicxml")

    _save_manifest(
        sdir,
        {
            "songId": song_id,
            "status": new_status,
            "hasScore": True,
            "hasMidi": has_midi,
            "hasStems": has_stems,
            "hasMix": has_mix,
            "scoreElapsedSec": round(elapsed_sec, 2),
            "models": {"sheetsage": "SheetSage2-Refined"},
        },
    )

    return {
        "songId": song_id,
        "status": new_status,
        "notes": len(score["melody"]),
        "chords": len(score["chords"]),
        "sections": len(sections),
        "phrases": len(phrases),
        "bpm": score["bpm"],
        "key": score["key"],
        "instrument": inst_id,
        "difficulty": diff_summary["difficulty"],
    }


def process_full_stage(
    song_id: str,
    data_dir: Path | None = None,
    db_file: Path | None = None,
    elapsed_sec: float = 0.0,
    strict: bool = True,
    prune_stems: bool = True,
) -> dict[str, Any]:
    """Post-process unified Stage B (tsumugi stems + multi-track MIDI): melody matching, chord enrichment, premix.

    Strict invariant: a song is ONLY marked `full_ready` (100%) when ALL of
    (has_score, has_midi, has_mix) are true. Once mix/lead.mp3 + mix/backing.mp3 +
    analysis/stem_peaks.json are verified on disk, raw 6-stem MP3s under `stems/` and
    uncompressed `cover.jpg` (when WebP thumbnails exist) are pruned to save ~45 GB disk space.
    """
    root = data_dir or config.DATA_DIR
    sdir = config.song_dir(song_id, root)
    db_path = db_file or config.db_path(root)

    midi_path = sdir / "analysis" / "tsumugi.mid"
    has_midi = midi_path.exists() and midi_path.stat().st_size > 0
    stems = find_stems(sdir)
    has_stems = len(stems) > 0

    # Ensure Stage A score exists (or refresh it so tsumugi chords/key get integrated)
    score_path = sdir / "derived" / "score.json"
    if (sdir / "analysis" / "sheetsage.json").exists():
        # Re-run score stage if score doesn't exist or currently lacks chords while tsumugi.mid has chords
        cur_score = _read_json(score_path)
        if cur_score is None or (has_midi and not cur_score.get("chords")):
            process_score_stage(song_id, data_dir=root, db_file=db_path)

    score = _read_json(score_path) or {"melody": []}
    melody = score.get("melody") or []

    # 1. Melody <-> MIDI matching
    match_data: dict[str, Any] | None = None
    if has_midi:
        match_data = match_melody_to_midi(melody, midi_path)
        _write_json(sdir / "analysis" / "melody_match.json", match_data)

    # 2. Stem waveform peaks (cached for Transcription page)
    stem_peaks: dict[str, list[float]] = {}
    for name, path in stems.items():
        stem_peaks[name] = compute_stem_peaks(path, bins=60)
    if stem_peaks:
        _write_json(sdir / "analysis" / "stem_peaks.json", stem_peaks)

    # 3. Premix lead.mp3 + backing.mp3 (or verify already-generated mix files)
    with db.connect(db_path) as conn:
        row = conn.execute("SELECT melody_source, has_score FROM song WHERE id = ?", (song_id,)).fetchone()
    mel_source = row["melody_source"] if row else "mixed"
    has_score = bool(row["has_score"]) if row else score_path.exists()

    if has_stems:
        mix_info = premix_lead_and_backing(sdir, melody_source=mel_source, melody_match=match_data)
        has_mix = bool(mix_info.get("hasMix"))
    else:
        existing_lead = find_mix_file(sdir, "lead")
        existing_backing = find_mix_file(sdir, "backing")
        has_mix = bool(existing_lead and existing_backing)
        existing_manifest = _read_json(sdir / "manifest.json") or {}
        prev_mix = existing_manifest.get("mix") if isinstance(existing_manifest.get("mix"), dict) else {}
        mix_info = {
            "hasMix": has_mix,
            "leadStems": prev_mix.get("leadStems", []),
            "backingStems": prev_mix.get("backingStems", []),
            "leadPath": f"mix/{existing_lead.name}" if existing_lead else None,
            "backingPath": f"mix/{existing_backing.name}" if existing_backing else None,
        }

    is_complete = bool(has_score and has_midi and has_mix)
    if strict and not is_complete:
        raise RuntimeError(
            f"Unified processing incomplete for {song_id}: "
            f"has_score={has_score}, has_midi={has_midi}, has_stems={has_stems}, has_mix={has_mix}"
        )

    # 4. Auto-prune redundant 6-stem audio & raw cover.jpg once final mix & WebP thumbs are verified
    if is_complete and prune_stems:
        lead_ok = find_mix_file(sdir, "lead")
        backing_ok = find_mix_file(sdir, "backing")
        stems_dir = sdir / "stems"
        if lead_ok and backing_ok and stems_dir.is_dir():
            shutil.rmtree(stems_dir, ignore_errors=True)
            has_stems = False
        # Generate WebP cover thumbnails if raw cover.jpg is still present, then drop raw cover.jpg
        raw_cover = sdir / "cover.jpg"
        if raw_cover.is_file():
            try:
                from backend.media import ensure_cover_thumbnails

                ensure_cover_thumbnails(sdir)
            except Exception:
                pass
            c_sm = sdir / "cover_sm.webp"
            c_md = sdir / "cover_md.webp"
            if c_sm.is_file() and c_sm.stat().st_size > 0 and c_md.is_file() and c_md.stat().st_size > 0:
                raw_cover.unlink(missing_ok=True)

    new_status = "full_ready" if is_complete else "queued"
    new_progress = 100 if is_complete else (40 if has_score else 0)
    new_stage = None if is_complete else ("转谱完成，等待分离伴奏" if has_score else None)

    now = int(time.time())
    with db.connect(db_path) as conn:
        conn.execute(
            """
            UPDATE song SET
                status = ?,
                has_midi = ?,
                has_stems = ?,
                has_mix = ?,
                stage = ?,
                progress = ?,
                error_msg = NULL,
                updated_at = ?
            WHERE id = ?
            """,
            (new_status, 1 if has_midi else 0, 1 if has_stems else 0, 1 if has_mix else 0, new_stage, new_progress, now, song_id),
        )
        if has_midi:
            db.upsert_artifact(conn, song_id, "tsumugi_mid", "analysis/tsumugi.mid", duration_sec=elapsed_sec)
            db.upsert_artifact(conn, song_id, "melody_match", "analysis/melody_match.json")
        if has_stems:
            db.upsert_artifact(conn, song_id, "stems", "stems/", duration_sec=elapsed_sec)
        if has_mix:
            db.upsert_artifact(conn, song_id, "mix_lead", mix_info.get("leadPath") or "mix/lead.mp3")
            db.upsert_artifact(conn, song_id, "mix_backing", mix_info.get("backingPath") or "mix/backing.mp3")

    _save_manifest(
        sdir,
        {
            "songId": song_id,
            "status": new_status,
            "hasScore": has_score,
            "hasMidi": has_midi,
            "hasStems": has_stems,
            "hasMix": has_mix,
            "mix": mix_info,
            "fullElapsedSec": round(elapsed_sec, 2),
            "models": {"sheetsage": "SheetSage2-Refined", "tsumugi": "tsumugi-v2"},
        },
    )

    return {
        "songId": song_id,
        "status": new_status,
        "hasMidi": has_midi,
        "hasStems": has_stems,
        "hasMix": has_mix,
        "matchRatio": match_data.get("matchRatio") if match_data else None,
    }
