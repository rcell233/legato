#!/usr/bin/env python3
"""Batch recompute V2 density-driven difficulty & generate combo long segments for all scored songs.

Idempotent and safe to run against a live WAL-mode SQLite database (uses short batched transactions).
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from collections import Counter
from pathlib import Path
from typing import Any

# Allow running directly as `python tools/recompute_difficulty.py` from repo root
REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from backend import config, db
from backend.analysis.difficulty import compute_segment_features, evaluate_song_difficulty
from backend.analysis.segments import build_combos

SHOWCASE_KEYWORDS = (
    "naima",
    "after the rain",
    "someday my prince",
    "fly me to the moon",
    "lydia",
    "孤勇者",
    "lemon",
    "春日影",
    "omens of love",
    "take five",
    "ondine",
    "夜に駆ける",
    "ornithology",
    "donna lee",
    "bad apple",
)


def _atomic_write_json(path: Path, data: Any) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp.replace(path)


def _format_dist(dist: Counter[int], total: int) -> str:
    lines: list[str] = []
    for d in range(1, 11):
        c = dist.get(d, 0)
        pct = (c / total * 100.0) if total > 0 else 0.0
        bar = "#" * max(0, int(round(pct / 1.0)))
        lines.append(f"  D{d:2d}: {c:4d} ({pct:5.1f}%) {bar}")
    return "\n".join(lines)


def recompute_all(
    data_dir: Path,
    batch_size: int = 40,
    dry_run: bool = False,
    update_score_json: bool = True,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    db_path = config.db_path(data_dir)
    if not db_path.exists():
        raise FileNotFoundError(f"SQLite database not found: {db_path}")

    with db.connect(db_path) as conn:
        song_rows = [
            dict(r)
            for r in conn.execute(
                """
                SELECT id, title, artist, bpm, duration, difficulty, best_key_difficulty, instrument
                FROM song
                WHERE has_score = 1
                ORDER BY id ASC
                """
            ).fetchall()
        ]
        old_seg_rows = conn.execute(
            """
            SELECT song_id, id, level, label, kind, bar_start, bar_end, bars,
                   tick_start, tick_end, t_start, t_end, melody_source,
                   bpm_median, key_name, confidence, preview_notes_json
            FROM segment
            WHERE level IN ('section', 'phrase')
            ORDER BY song_id ASC, bar_start ASC, id ASC
            """
        ).fetchall()

    segs_by_song: dict[str, list[dict[str, Any]]] = {}
    for r in old_seg_rows:
        segs_by_song.setdefault(str(r["song_id"]), []).append(dict(r))

    old_song_dist: Counter[int] = Counter(int(r["difficulty"] or 5) for r in song_rows)
    new_song_dist: Counter[int] = Counter()
    new_sec_dist: Counter[int] = Counter()
    new_combo_dist: Counter[int] = Counter()
    combo_bars_list: list[int] = []
    combo_durs_list: list[float] = []
    songs_with_combo = 0
    showcase_rows: list[dict[str, Any]] = []

    processed = 0
    skipped = 0
    updated_segments = 0
    created_combos = 0

    # Process in batches and commit short transactions to SQLite
    for batch_start in range(0, len(song_rows), batch_size):
        batch = song_rows[batch_start : batch_start + batch_size]
        song_updates: list[tuple[Any, ...]] = []
        seg_updates: list[tuple[Any, ...]] = []
        combo_deletes: list[tuple[str]] = []
        combo_inserts: list[tuple[Any, ...]] = []

        for sr in batch:
            sid = str(sr["id"])
            sdir = config.song_dir(sid, data_dir)
            score_path = sdir / "derived" / "score.json"
            if not score_path.exists():
                skipped += 1
                continue

            score = json.loads(score_path.read_text(encoding="utf-8"))
            melody = score.get("melody") or []
            steps_per_bar = int(score.get("stepsPerBar", 16))
            concert_key = str(score.get("key", "C"))
            song_bpm = float(score.get("bpm", sr["bpm"] or 120.0))

            diff_summary = evaluate_song_difficulty(score)
            inst_id = diff_summary["instrument"]
            new_diff = int(diff_summary["difficulty"])
            new_best_diff = int(diff_summary["bestKeyDifficulty"])
            new_best_off = int(diff_summary["bestKeyOffset"])
            new_song_dist[new_diff] += 1

            song_updates.append(
                (
                    new_diff,
                    new_best_diff,
                    new_best_off,
                    inst_id,
                    diff_summary["melodySource"],
                    sid,
                )
            )

            low_title = str(sr["title"]).lower()
            if any(kw in low_title for kw in SHOWCASE_KEYWORDS):
                showcase_rows.append(
                    {
                        "title": sr["title"],
                        "artist": sr["artist"],
                        "bpm": round(song_bpm),
                        "oldDiff": int(sr["difficulty"] or 5),
                        "newDiff": new_diff,
                        "bestDiff": new_best_diff,
                        "activeNps": diff_summary["activeNps"],
                        "peakNps": diff_summary["peakNps"],
                        "effNps": diff_summary["effectiveNps"],
                    }
                )

            # Recompute existing section & phrase segments
            existing_segs = segs_by_song.get(sid, [])
            section_dicts_for_combo: list[dict[str, Any]] = []
            sec_feat_by_id: dict[str, dict[str, Any]] = {}

            for seg in existing_segs:
                b0 = int(seg["bar_start"])
                b1 = int(seg["bar_end"])
                bars_cnt = int(seg["bars"] or max(1, b1 - b0))
                s_start = b0 * steps_per_bar
                s_end = b1 * steps_per_bar
                t_start = float(seg["t_start"])
                t_end = float(seg["t_end"])
                local_bpm = float(seg["bpm_median"] or song_bpm)
                seg_notes = [n for n in melody if s_start <= int(n["s"]) < s_end]

                feats = compute_segment_features(
                    seg_notes,
                    t_start,
                    t_end,
                    local_bpm,
                    concert_key,
                    inst_id=inst_id,
                    s_start=s_start,
                    s_end=s_end,
                )
                seg_updates.append(
                    (
                        feats["notesPerSec"],
                        feats["maxLeap"],
                        feats["syncopation"],
                        feats["longestBreathSec"],
                        feats["pitchMin"],
                        feats["pitchMax"],
                        feats["confidence"],
                        feats["noteCount"],
                        feats["avgConfidence"],
                        feats["melodyCoverage"],
                        feats["difficulty"],
                        json.dumps(feats["radar"]),
                        json.dumps(feats["tags"], ensure_ascii=False),
                        json.dumps(feats, ensure_ascii=False),
                        seg["id"],
                    )
                )
                updated_segments += 1

                if seg["level"] == "section":
                    new_sec_dist[int(feats["difficulty"])] += 1
                    sec_feat_by_id[str(seg["id"])] = feats
                    section_dicts_for_combo.append(
                        {
                            "id": seg["id"],
                            "songId": sid,
                            "level": "section",
                            "label": seg["label"],
                            "kind": seg["kind"],
                            "bar0": b0,
                            "bar1": b1,
                            "bars": bars_cnt,
                            "tickStart": int(seg["tick_start"]),
                            "tickEnd": int(seg["tick_end"]),
                            "tStart": t_start,
                            "tEnd": t_end,
                            "bpm": round(local_bpm),
                            "noteCount": feats["noteCount"],
                            "avgConfidence": feats["avgConfidence"],
                            "melodyCoverage": feats["melodyCoverage"],
                        }
                    )

            # Generate fresh combo long segments (12..32 bars)
            combos = build_combos(sid, score, section_dicts_for_combo, inst_id=inst_id)
            combo_deletes.append((sid,))
            if combos:
                songs_with_combo += 1
            for c in combos:
                new_combo_dist[int(c["difficulty"])] += 1
                combo_bars_list.append(int(c["bars"]))
                combo_durs_list.append(max(0.0, float(c["tEnd"]) - float(c["tStart"])))
                combo_inserts.append(
                    (
                        c["id"],
                        sid,
                        c["level"],
                        c["label"],
                        c["kind"],
                        c["bar0"],
                        c["bar1"],
                        c["bars"],
                        c["tickStart"],
                        c["tickEnd"],
                        c["tStart"],
                        c["tEnd"],
                        c["source"],
                        c["bpm"],
                        c["nps"],
                        c["maxLeap"],
                        c["syncopation"],
                        c["breath"],
                        c["low"],
                        c["high"],
                        c["key"],
                        c["confidence"],
                        int(c["noteCount"]),
                        float(c["avgConfidence"]),
                        float(c["melodyCoverage"]),
                        c["difficulty"],
                        json.dumps(c["radar"]),
                        json.dumps(c["tags"], ensure_ascii=False),
                        json.dumps(c["features"], ensure_ascii=False),
                        json.dumps(c["previewNotes"]),
                    )
                )
                created_combos += 1

            # Update derived/difficulty.json & derived/score.json atomically
            if not dry_run:
                _atomic_write_json(sdir / "derived" / "difficulty.json", diff_summary)
                if update_score_json:
                    score["instrument"] = inst_id
                    score["difficulty"] = new_diff
                    score["bestKeyDifficulty"] = new_best_diff
                    score["bestKeyOffset"] = new_best_off
                    for sc_sec in score.get("sections") or []:
                        f = sec_feat_by_id.get(str(sc_sec.get("id", "")))
                        if f:
                            sc_sec["difficulty"] = f["difficulty"]
                            sc_sec["nps"] = f["notesPerSec"]
                            sc_sec["maxLeap"] = f["maxLeap"]
                            sc_sec["radar"] = f["radar"]
                            sc_sec["tags"] = f["tags"]
                    _atomic_write_json(score_path, score)

            processed += 1

        if not dry_run and (song_updates or seg_updates or combo_deletes):
            with db.connect(db_path) as conn:
                conn.executemany(
                    """
                    UPDATE song SET
                        difficulty = ?,
                        best_key_difficulty = ?,
                        best_key_offset = ?,
                        instrument = ?,
                        melody_source = ?
                    WHERE id = ?
                    """,
                    song_updates,
                )
                conn.executemany(
                    """
                    UPDATE segment SET
                        notes_per_sec = ?,
                        max_leap = ?,
                        syncopation = ?,
                        longest_breath_sec = ?,
                        pitch_min = ?,
                        pitch_max = ?,
                        confidence = ?,
                        note_count = ?,
                        avg_confidence = ?,
                        melody_coverage = ?,
                        difficulty = ?,
                        radar_json = ?,
                        tags_json = ?,
                        features_json = ?
                    WHERE id = ?
                    """,
                    seg_updates,
                )
                conn.executemany("DELETE FROM segment WHERE song_id = ? AND level = 'combo'", combo_deletes)
                if combo_inserts:
                    conn.executemany(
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
                        combo_inserts,
                    )

    elapsed = time.perf_counter() - t0
    combo_bars_list.sort()
    combo_durs_list.sort()

    print(f"Recompute complete in {elapsed:.2f}s (dry_run={dry_run})")
    print(f"Songs processed: {processed} (skipped: {skipped})")
    print(f"Existing segments updated: {updated_segments}")
    print(f"Combo long segments generated: {created_combos} across {songs_with_combo}/{processed} songs")
    if combo_bars_list:
        med_bars = combo_bars_list[len(combo_bars_list) // 2]
        med_dur = combo_durs_list[len(combo_durs_list) // 2]
        print(f"Combo median length: {med_bars} bars (~{med_dur:.1f}s), range {combo_bars_list[0]}–{combo_bars_list[-1]} bars")

    print("\n=== Song Difficulty 1..10 Distribution (BEFORE) ===")
    print(_format_dist(old_song_dist, len(song_rows)))
    print("\n=== Song Difficulty 1..10 Distribution (AFTER V2) ===")
    print(_format_dist(new_song_dist, processed))

    print("\n=== Section Difficulty 1..10 Distribution (AFTER V2) ===")
    print(_format_dist(new_sec_dist, sum(new_sec_dist.values())))
    print("\n=== Combo Segment Difficulty 1..10 Distribution (AFTER V2) ===")
    print(_format_dist(new_combo_dist, sum(new_combo_dist.values())))

    print("\n=== Showcase Songs (Old -> V2 Density Difficulty) ===")
    for row in sorted(showcase_rows, key=lambda r: r["effNps"]):
        print(
            f"  D{row['oldDiff']:2d} -> D{row['newDiff']:2d} (best={row['bestDiff']:2d}) | "
            f"eff={row['effNps']:4.2f} (act={row['activeNps']:4.2f}, pk={row['peakNps']:4.2f}) | "
            f"bpm={row['bpm']:3d} | {row['title']} — {row['artist']}"
        )

    return {
        "processed": processed,
        "skipped": skipped,
        "updatedSegments": updated_segments,
        "createdCombos": created_combos,
        "songsWithCombo": songs_with_combo,
        "elapsedSec": round(elapsed, 2),
        "oldSongDist": dict(sorted(old_song_dist.items())),
        "newSongDist": dict(sorted(new_song_dist.items())),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Recompute V2 density difficulty & combo segments for library.")
    parser.add_argument("--data-dir", type=Path, default=config.DATA_DIR, help="Path to score-library-data")
    parser.add_argument("--batch-size", type=int, default=40, help="Songs per SQLite transaction")
    parser.add_argument("--dry-run", action="store_true", help="Compute stats without modifying DB or files")
    parser.add_argument("--no-score-json", action="store_true", help="Skip updating derived/score.json")
    args = parser.parse_args()
    recompute_all(
        data_dir=args.data_dir,
        batch_size=args.batch_size,
        dry_run=args.dry_run,
        update_score_json=not args.no_score_json,
    )


if __name__ == "__main__":
    main()
