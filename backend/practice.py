"""Practice session persistence, section x tempo progress matrix, FSRS review cards, and report analytics (docs/11)."""
from __future__ import annotations

import datetime as dt
import json
import math
import statistics
import time
import uuid
from pathlib import Path
from typing import Any

from backend import config, db

TEMPO_LEVELS = [60, 70, 80, 90, 100, 110]
STAGE_ORDER = ["intro", "sectional", "through", "tempo", "full", "mastered"]
NOTE_NAMES = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"]


def _input_summary(row: dict[str, Any]) -> dict[str, Any]:
    """Playback source and performance input are independent. Old scores have no input tag."""
    if row.get("is_acoustic"):
        return {"inputKind": "manual"}
    try:
        stats = json.loads(row.get("stats_json") or "{}")
    except (TypeError, ValueError):
        return {}
    if not isinstance(stats, dict) or stats.get("inputKind") not in ("mic", "midi", "keyboard"):
        return {}
    result = {"inputKind": stats["inputKind"]}
    if result["inputKind"] == "mic":
        name = stats.get("acousticInstrument")
        if name in ("concert", "alto", "tenor", "soprano", "harmonica", "flute", "clarinet", "trumpet", "oboe"):
            result["acousticInstrument"] = name
        if stats.get("readingOctave") in (-12, 0, 12):
            result["readingOctave"] = stats["readingOctave"]
    return result


def _midi_name(midi: int) -> str:
    return f"{NOTE_NAMES[midi % 12]}{midi // 12 - 1}"


def _tempo_bucket(tempo_pct: int) -> int:
    """Floor tempo percentage to nearest TEMPO_LEVELS bucket (docs/11 §6: 87% -> 80%)."""
    bucket = TEMPO_LEVELS[0]
    for lv in TEMPO_LEVELS:
        if tempo_pct >= lv:
            bucket = lv
    return bucket


def _days_ago(ts: int, now_ts: int | None = None) -> int:
    now = now_ts or int(time.time())
    d_now = dt.datetime.fromtimestamp(now).date()
    d_then = dt.datetime.fromtimestamp(ts).date()
    return max(0, (d_now - d_then).days)


def _format_hhmm(ts: int) -> str:
    return dt.datetime.fromtimestamp(ts).strftime("%H:%M")


def _song_dto_minimal(row: dict[str, Any]) -> dict[str, Any]:
    raw_status = row["status"]
    is_complete = (
        str(raw_status or "") == "full_ready"
        and bool(row["has_score"])
        and bool(row["has_mix"])
        and bool(row["has_midi"])
    )
    if is_complete:
        ui_status = "ready"
    elif raw_status in ("score_ready", "full_ready"):
        ui_status = "queued"
    else:
        ui_status = raw_status
    return {
        "id": row["id"],
        "file": Path(row["file_name"]).stem,
        "relPath": row["rel_path"],
        "title": row["title"],
        "artist": row["artist"],
        "album": row.get("album") or "",
        "ext": row["ext"],
        "sizeMB": round((row["size_bytes"] or 0) / (1024 * 1024), 1),
        "hasLyrics": bool(row["has_lyrics"]),
        "hasCover": bool(row["has_cover"]),
        "coverUrl": f"/media/{row['id']}/cover" if row["has_cover"] else None,
        "genre": row["genre"],
        "bpm": round(row["bpm"] or 120),
        "key": row["key_name"] or "C",
        "duration": round(row["duration"] or 0, 1),
        "difficulty": int(row["difficulty"] or 5),
        "bestKeyDifficulty": int(row["best_key_difficulty"] or 5),
        "bestKeyOffset": int(row["best_key_offset"] or 0),
        "melody": row["melody_source"] or "mixed",
        "status": ui_status,
        "rawStatus": raw_status,
        "hasScore": bool(row["has_score"]),
        "hasStems": bool(row["has_stems"]),
        "hasMidi": bool(row["has_midi"]),
        "hasMix": bool(row["has_mix"]),
        "progress": round(row["progress"] or 0, 1),
        "stage": row["stage"],
        "error": row["error_msg"],
        "instrument": row["instrument"] or "alto",
        "hue": int(row["hue"] or 30),
        "inRepertoire": bool(row.get("in_repertoire") or 0),
        "repertoireStatus": row.get("repertoire_status") or "queued",
        "repertoireAddedAt": int(row["repertoire_added_at"]) if row.get("repertoire_added_at") is not None else None,
    }


def _update_fsrs_card(
    conn,
    song_id: str,
    segment_id: str | None,
    section_label: str,
    bar_start: int,
    bar_end: int,
    accuracy: float,
    now: int,
    clear_threshold: float,
) -> None:
    """Simplified FSRS-style spaced repetition scheduling per practiced phrase/section."""
    card_id = f"{song_id}:{segment_id or section_label}"
    row = conn.execute("SELECT * FROM review_card WHERE id = ?", (card_id,)).fetchone()
    # Map accuracy to grade: 1=Again(<60), 2=Hard(60-75), 3=Good(75-90), 4=Easy(>=90)
    if accuracy < 60:
        grade = 1
    elif accuracy < clear_threshold:
        grade = 2
    elif accuracy < 92:
        grade = 3
    else:
        grade = 4

    if row is None:
        stability = {1: 0.5, 2: 1.0, 3: 3.0, 4: 6.0}[grade]
        diff = max(1.0, min(10.0, 6.0 - (grade - 2) * 1.1))
        reps = 1
        lapses = 1 if grade == 1 else 0
    else:
        stability = float(row["stability"])
        diff = float(row["difficulty"])
        reps = int(row["reps"]) + 1
        lapses = int(row["lapses"]) + (1 if grade == 1 else 0)
        if grade == 1:
            stability = max(0.5, stability * 0.5)
            diff = min(10.0, diff + 0.8)
        elif grade == 2:
            stability = max(1.0, stability * 1.2)
            diff = min(10.0, diff + 0.2)
        elif grade == 3:
            stability = max(2.0, stability * (1.8 + max(0.0, (10.0 - diff) * 0.1)))
            diff = max(1.0, diff - 0.15)
        else:
            stability = max(3.0, stability * (2.4 + max(0.0, (10.0 - diff) * 0.15)))
            diff = max(1.0, diff - 0.4)

    interval_days = max(1, min(90, int(round(stability))))
    due_at = now + interval_days * 86400
    conn.execute(
        """
        INSERT INTO review_card (
            id, song_id, segment_id, section_label, bar_start, bar_end,
            stability, difficulty, reps, lapses, last_score, last_review_at, due_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            stability = excluded.stability,
            difficulty = excluded.difficulty,
            reps = excluded.reps,
            lapses = excluded.lapses,
            last_score = excluded.last_score,
            last_review_at = excluded.last_review_at,
            due_at = excluded.due_at
        """,
        (
            card_id,
            song_id,
            segment_id,
            section_label,
            bar_start,
            bar_end,
            round(stability, 3),
            round(diff, 2),
            reps,
            lapses,
            round(accuracy, 1),
            now,
            due_at,
        ),
    )


def record_session(payload: dict[str, Any], db_file: Path | None = None) -> dict[str, Any]:
    """Persist a completed practice session + notes and update progress cells & FSRS review cards."""
    db_path = db_file or config.db_path()
    now = int(time.time())
    session_id = payload.get("id") or f"ses_{uuid.uuid4().hex[:12]}"
    song_id = str(payload["songId"])
    started_at = int(payload.get("startedAt") or (now - int(payload.get("durationSec", 60))))
    ended_at = int(payload.get("endedAt") or now)
    duration_sec = max(1, int(payload.get("durationSec") or (ended_at - started_at)))

    bar_start = int(payload.get("barStart", 0))
    bar_end = int(payload.get("barEnd", 0))
    tempo_pct = int(payload.get("tempoPct", 100))
    instrument = str(payload.get("instrument", "alto"))
    key_offset = int(payload.get("keyOffset", 0))
    source = str(payload.get("source", "backing"))
    mode = str(payload.get("mode", "follow"))
    strictness = str(payload.get("strictness", "standard"))
    guide_volume = int(payload.get("guideVolume", 35))
    score_visible = 1 if payload.get("scoreVisible", True) else 0
    completed = 1 if payload.get("completed", True) else 0
    is_acoustic = 1 if payload.get("isAcoustic", False) else 0

    notes = payload.get("notes") or []
    hit = int(payload.get("hit", 0))
    early = int(payload.get("early", 0))
    late = int(payload.get("late", 0))
    wrong = int(payload.get("wrong", 0))
    miss = int(payload.get("miss", 0))

    # Recompute counts from notes if provided and summary counts were omitted
    if notes and (hit + early + late + wrong + miss) == 0:
        for n in notes:
            res = str(n.get("result", "miss"))
            if res == "hit":
                hit += 1
            elif res == "early":
                early += 1
            elif res == "late":
                late += 1
            elif res == "wrong":
                wrong += 1
            elif res == "miss":
                miss += 1

    note_total = hit + early + late + wrong + miss
    accuracy: float | None
    if "accuracy" in payload and payload["accuracy"] is not None:
        accuracy = round(float(payload["accuracy"]), 1)
    elif is_acoustic and note_total == 0:
        accuracy = None
    else:
        accuracy = round(((hit + 0.65 * (early + late)) / max(1, note_total)) * 100.0, 1)

    devs = [float(n["deltaMs"]) for n in notes if n.get("deltaMs") is not None and n.get("result") in ("hit", "early", "late")]
    mean_dev = float(payload.get("meanDevMs")) if payload.get("meanDevMs") is not None else (round(statistics.mean(devs), 1) if devs else 0.0)
    std_dev = float(payload.get("stdDevMs")) if payload.get("stdDevMs") is not None else (round(statistics.pstdev(devs), 1) if len(devs) >= 2 else 0.0)
    max_combo = int(payload.get("maxCombo", 0))
    hold_pct = float(payload.get("holdPct", 92.0))

    new_records: list[str] = []

    with db.connect(db_path) as conn:
        song_row = conn.execute("SELECT * FROM song WHERE id = ?", (song_id,)).fetchone()
        if not song_row:
            raise KeyError(f"Song not found: {song_id}")
        settings = db.get_all_settings(conn)
        clear_threshold = float(settings.get("clearThreshold", 85))

        sections = conn.execute(
            "SELECT * FROM segment WHERE song_id = ? AND level = 'section' ORDER BY bar_start ASC",
            (song_id,),
        ).fetchall()

        section_label = payload.get("sectionLabel")
        if not section_label:
            if not sections or (bar_start <= sections[0]["bar_start"] and (bar_end == 0 or bar_end >= sections[-1]["bar_end"])):
                section_label = "整曲"
            else:
                covered = [s["label"] for s in sections if s["bar_end"] > bar_start and s["bar_start"] < bar_end]
                if not covered:
                    section_label = f"第 {bar_start + 1}–{max(bar_start + 1, bar_end)} 小节"
                elif len(covered) == 1:
                    section_label = covered[0]
                else:
                    section_label = f"{covered[0]} → {covered[-1]}"

        stats_json = json.dumps(payload.get("stats") or {}, ensure_ascii=False)
        conn.execute(
            """
            INSERT INTO session (
                id, song_id, started_at, ended_at, duration_sec,
                bar_start, bar_end, section_label, tempo_pct, instrument, key_offset,
                source, mode, strictness, guide_volume, score_visible, completed,
                is_acoustic, accuracy, hit, early, late, wrong, miss, mean_dev_ms, std_dev_ms,
                max_combo, hold_pct, stats_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                session_id, song_id, started_at, ended_at, duration_sec,
                bar_start, bar_end, section_label, tempo_pct, instrument, key_offset,
                source, mode, strictness, guide_volume, score_visible, completed,
                is_acoustic, accuracy, hit, early, late, wrong, miss, mean_dev, std_dev,
                max_combo, hold_pct, stats_json,
            ),
        )

        for n in notes:
            conn.execute(
                """
                INSERT INTO session_note (
                    session_id, note_id, bar, beat_pos, expected_pitch, played_pitch, result, delta_ms, hold_ratio
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    session_id,
                    n.get("noteId") or n.get("id"),
                    int(n.get("bar", 0)),
                    float(n.get("beatPos", 0.0)),
                    n.get("expectedPitch"),
                    n.get("playedPitch"),
                    str(n.get("result", "miss")),
                    float(n.get("deltaMs", 0.0)),
                    float(n.get("holdRatio", 1.0)),
                ),
            )

        # Wait mode & acoustic check-ins (null accuracy) do not produce scored progress cells
        if mode != "wait" and completed and not is_acoustic and accuracy is not None:
            bucket = _tempo_bucket(tempo_pct)
            # Determine which sections were covered
            if sections:
                target_secs = [
                    dict(s)
                    for s in sections
                    if (bar_end == 0) or (s["bar_start"] >= bar_start - 1 and s["bar_end"] <= bar_end + 1)
                    or (s["bar_end"] > bar_start and s["bar_start"] < bar_end and (min(s["bar_end"], bar_end) - max(s["bar_start"], bar_start)) >= max(1, (s["bar_end"] - s["bar_start"]) * 0.6))
                ]
                if not target_secs and sections:
                    for s in sections:
                        if s["bar_end"] > bar_start and s["bar_start"] < bar_end:
                            target_secs.append(dict(s))
                            break
            else:
                target_secs = [{"id": f"{song_id}-full", "label": section_label, "bar_start": bar_start, "bar_end": bar_end}]

            for sec in target_secs:
                sec_notes = [n for n in notes if sec["bar_start"] <= int(n.get("bar", -999)) < sec["bar_end"]]
                if len(sec_notes) >= 3:
                    sh = sum(1 for n in sec_notes if n.get("result") == "hit")
                    sel = sum(1 for n in sec_notes if n.get("result") in ("early", "late"))
                    sec_acc = round(((sh + 0.65 * sel) / len(sec_notes)) * 100.0, 1)
                else:
                    sec_acc = round(accuracy, 1)

                existing = conn.execute(
                    """
                    SELECT * FROM progress_cell
                    WHERE song_id = ? AND section_id = ? AND key_offset = ? AND tempo_level = ?
                    """,
                    (song_id, sec["id"], key_offset, bucket),
                ).fetchone()

                cleared_now = sec_acc >= clear_threshold
                if existing is None:
                    first_clear = ended_at if cleared_now else None
                    last_clear = ended_at if cleared_now else None
                    conn.execute(
                        """
                        INSERT INTO progress_cell (
                            song_id, section_id, section_label, bar_start, bar_end,
                            key_offset, tempo_level, best_accuracy, best_session_id,
                            first_clear_at, last_clear_at, last_attempt_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            song_id, sec["id"], sec["label"], sec["bar_start"], sec["bar_end"],
                            key_offset, bucket, sec_acc, session_id,
                            first_clear, last_clear, ended_at,
                        ),
                    )
                    if cleared_now:
                        new_records.append(f"{sec['label']} · {bucket}% 首次达标")
                else:
                    prev_best = float(existing["best_accuracy"])
                    was_cleared = existing["first_clear_at"] is not None
                    best_acc = max(prev_best, sec_acc)
                    best_sid = session_id if sec_acc >= prev_best else existing["best_session_id"]
                    first_clear = existing["first_clear_at"] or (ended_at if cleared_now else None)
                    last_clear = ended_at if cleared_now else existing["last_clear_at"]
                    conn.execute(
                        """
                        UPDATE progress_cell SET
                            best_accuracy = ?, best_session_id = ?,
                            first_clear_at = ?, last_clear_at = ?, last_attempt_at = ?
                        WHERE song_id = ? AND section_id = ? AND key_offset = ? AND tempo_level = ?
                        """,
                        (
                            best_acc, best_sid, first_clear, last_clear, ended_at,
                            song_id, sec["id"], key_offset, bucket,
                        ),
                    )
                    if cleared_now and not was_cleared:
                        new_records.append(f"{sec['label']} · {bucket}% 首次达标")
                    elif cleared_now and sec_acc > prev_best + 1.0:
                        new_records.append(f"{sec['label']} · {bucket}% 新高 {round(sec_acc)}%")

                _update_fsrs_card(
                    conn, song_id, sec["id"], sec["label"], sec["bar_start"], sec["bar_end"],
                    sec_acc, ended_at, clear_threshold,
                )

        # NEVER auto-add song to in_repertoire! Only auto-upgrade repertoire_status if ALREADY in_repertoire.
        if bool(song_row["in_repertoire"]):
            cur_rep_status = str(song_row["repertoire_status"] or "queued")
            is_full_song = (
                section_label == "整曲"
                or not sections
                or (bar_start <= sections[0]["bar_start"] + 1 and (bar_end == 0 or bar_end >= sections[-1]["bar_end"] - 1))
            )
            if (
                not is_acoustic
                and mode != "wait"
                and completed
                and accuracy is not None
                and accuracy >= clear_threshold
                and tempo_pct >= 100
                and is_full_song
            ):
                new_rep_status = "mastered"
            elif cur_rep_status == "queued":
                new_rep_status = "learning"
            else:
                new_rep_status = cur_rep_status

            if new_rep_status != cur_rep_status:
                conn.execute(
                    "UPDATE song SET repertoire_status = ?, updated_at = ? WHERE id = ?",
                    (new_rep_status, now, song_id),
                )

    prog = get_song_progress(song_id, db_file=db_path)
    return {
        "sessionId": session_id,
        "accuracy": accuracy,
        "isAcoustic": bool(is_acoustic),
        "newRecords": new_records,
        "progress": prog,
    }


def _recompute_progress_cells_for_song(conn, song_id: str, clear_threshold: float) -> None:
    """Rebuild progress_cell & review_card rows for a song from its remaining sessions."""
    conn.execute("DELETE FROM progress_cell WHERE song_id = ?", (song_id,))
    conn.execute("DELETE FROM review_card WHERE song_id = ?", (song_id,))

    sections = [
        dict(r)
        for r in conn.execute(
            "SELECT * FROM segment WHERE song_id = ? AND level = 'section' ORDER BY bar_start ASC",
            (song_id,),
        ).fetchall()
    ]
    rem_sessions = [
        dict(r)
        for r in conn.execute(
            "SELECT * FROM session WHERE song_id = ? ORDER BY ended_at ASC",
            (song_id,),
        ).fetchall()
    ]
    for ses in rem_sessions:
        if ses["mode"] == "wait" or not ses["completed"] or int(ses.get("is_acoustic") or 0) or ses["accuracy"] is None:
            continue
        bucket = _tempo_bucket(int(ses["tempo_pct"]))
        bar_start = int(ses["bar_start"])
        bar_end = int(ses["bar_end"])
        key_offset = int(ses["key_offset"])
        ended_at = int(ses["ended_at"])
        accuracy = float(ses["accuracy"])
        notes = [
            dict(r)
            for r in conn.execute("SELECT * FROM session_note WHERE session_id = ?", (ses["id"],)).fetchall()
        ]

        if sections:
            target_secs = [
                s
                for s in sections
                if (bar_end == 0)
                or (s["bar_start"] >= bar_start - 1 and s["bar_end"] <= bar_end + 1)
                or (
                    s["bar_end"] > bar_start
                    and s["bar_start"] < bar_end
                    and (min(s["bar_end"], bar_end) - max(s["bar_start"], bar_start)) >= max(1, (s["bar_end"] - s["bar_start"]) * 0.6)
                )
            ]
            if not target_secs:
                for s in sections:
                    if s["bar_end"] > bar_start and s["bar_start"] < bar_end:
                        target_secs.append(s)
                        break
        else:
            target_secs = [{"id": f"{song_id}-full", "label": ses["section_label"] or "整曲", "bar_start": bar_start, "bar_end": bar_end}]

        for sec in target_secs:
            sec_notes = [n for n in notes if sec["bar_start"] <= int(n.get("bar", -999)) < sec["bar_end"]]
            if len(sec_notes) >= 3:
                sh = sum(1 for n in sec_notes if n.get("result") == "hit")
                sel = sum(1 for n in sec_notes if n.get("result") in ("early", "late"))
                sec_acc = round(((sh + 0.65 * sel) / len(sec_notes)) * 100.0, 1)
            else:
                sec_acc = round(accuracy, 1)

            existing = conn.execute(
                "SELECT * FROM progress_cell WHERE song_id = ? AND section_id = ? AND key_offset = ? AND tempo_level = ?",
                (song_id, sec["id"], key_offset, bucket),
            ).fetchone()
            cleared_now = sec_acc >= clear_threshold
            if existing is None:
                conn.execute(
                    """
                    INSERT INTO progress_cell (
                        song_id, section_id, section_label, bar_start, bar_end,
                        key_offset, tempo_level, best_accuracy, best_session_id,
                        first_clear_at, last_clear_at, last_attempt_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        song_id, sec["id"], sec["label"], sec["bar_start"], sec["bar_end"],
                        key_offset, bucket, sec_acc, ses["id"],
                        ended_at if cleared_now else None,
                        ended_at if cleared_now else None,
                        ended_at,
                    ),
                )
            else:
                prev_best = float(existing["best_accuracy"])
                best_acc = max(prev_best, sec_acc)
                best_sid = ses["id"] if sec_acc >= prev_best else existing["best_session_id"]
                first_clear = existing["first_clear_at"] or (ended_at if cleared_now else None)
                last_clear = ended_at if cleared_now else existing["last_clear_at"]
                conn.execute(
                    """
                    UPDATE progress_cell SET
                        best_accuracy = ?, best_session_id = ?,
                        first_clear_at = ?, last_clear_at = ?, last_attempt_at = ?
                    WHERE song_id = ? AND section_id = ? AND key_offset = ? AND tempo_level = ?
                    """,
                    (best_acc, best_sid, first_clear, last_clear, ended_at, song_id, sec["id"], key_offset, bucket),
                )
            _update_fsrs_card(
                conn, song_id, sec["id"], sec["label"], sec["bar_start"], sec["bar_end"],
                sec_acc, ended_at, clear_threshold,
            )


def delete_session(session_id: str, db_file: Path | None = None) -> dict[str, Any]:
    """Delete a session + its session_note rows and recompute progress_cell for that song."""
    db_path = db_file or config.db_path()
    with db.connect(db_path) as conn:
        row = conn.execute("SELECT id, song_id FROM session WHERE id = ?", (session_id,)).fetchone()
        if not row:
            raise KeyError(f"Session not found: {session_id}")
        song_id = str(row["song_id"])
        settings = db.get_all_settings(conn)
        clear_threshold = float(settings.get("clearThreshold", 85))
        conn.execute("DELETE FROM session_note WHERE session_id = ?", (session_id,))
        conn.execute("DELETE FROM session WHERE id = ?", (session_id,))
        _recompute_progress_cells_for_song(conn, song_id, clear_threshold)
        song_row = conn.execute("SELECT in_repertoire FROM song WHERE id = ?", (song_id,)).fetchone()
        in_rep = bool(song_row["in_repertoire"]) if song_row else False

    prog = get_song_progress(song_id, db_file=db_path, include_unpracticed=in_rep)
    return {"deleted": session_id, "songId": song_id, "progress": prog}


def list_sessions(
    song_id: str | None = None,
    limit: int = 100,
    db_file: Path | None = None,
) -> dict[str, Any]:
    """Return newest-first SessionSummaryDTO list + global stats & calendar."""
    db_path = db_file or config.db_path()
    now = int(time.time())
    with db.connect(db_path) as conn:
        if song_id:
            rows = conn.execute(
                """
                SELECT ses.*, s.file_name, s.rel_path, s.title, s.artist, s.album, s.ext, s.size_bytes,
                       s.has_lyrics, s.has_cover, s.genre, s.bpm, s.key_name, s.duration,
                       s.difficulty, s.best_key_difficulty, s.best_key_offset, s.melody_source,
                       s.status, s.has_score, s.has_stems, s.has_midi, s.has_mix,
                       s.progress, s.stage, s.error_msg, s.instrument AS song_inst, s.hue,
                       s.in_repertoire, s.repertoire_status, s.repertoire_added_at
                FROM session ses
                JOIN song s ON s.id = ses.song_id
                WHERE ses.song_id = ?
                ORDER BY ses.ended_at DESC, ses.rowid DESC
                LIMIT ?
                """,
                (song_id, limit),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT ses.*, s.file_name, s.rel_path, s.title, s.artist, s.album, s.ext, s.size_bytes,
                       s.has_lyrics, s.has_cover, s.genre, s.bpm, s.key_name, s.duration,
                       s.difficulty, s.best_key_difficulty, s.best_key_offset, s.melody_source,
                       s.status, s.has_score, s.has_stems, s.has_midi, s.has_mix,
                       s.progress, s.stage, s.error_msg, s.instrument AS song_inst, s.hue,
                       s.in_repertoire, s.repertoire_status, s.repertoire_added_at
                FROM session ses
                JOIN song s ON s.id = ses.song_id
                ORDER BY ses.ended_at DESC, ses.rowid DESC
                LIMIT ?
                """,
                (limit,),
            ).fetchall()

        agg = conn.execute(
            "SELECT COUNT(*) AS cnt, COUNT(DISTINCT song_id) AS songs, COALESCE(SUM(duration_sec), 0) AS sec FROM session"
        ).fetchone()
        streak, cal, _, _ = _compute_streak_and_calendar(conn, weeks=44)

    sessions_out: list[dict[str, Any]] = []
    for r in rows:
        d = dict(r)
        song_dto = _song_dto_minimal(
            {
                "id": d["song_id"],
                "file_name": d["file_name"],
                "rel_path": d["rel_path"],
                "title": d["title"],
                "artist": d["artist"],
                "album": d["album"],
                "ext": d["ext"],
                "size_bytes": d["size_bytes"],
                "has_lyrics": d["has_lyrics"],
                "has_cover": d["has_cover"],
                "genre": d["genre"],
                "bpm": d["bpm"],
                "key_name": d["key_name"],
                "duration": d["duration"],
                "difficulty": d["difficulty"],
                "best_key_difficulty": d["best_key_difficulty"],
                "best_key_offset": d["best_key_offset"],
                "melody_source": d["melody_source"],
                "status": d["status"],
                "has_score": d["has_score"],
                "has_stems": d["has_stems"],
                "has_midi": d["has_midi"],
                "has_mix": d["has_mix"],
                "progress": d["progress"],
                "stage": d["stage"],
                "error_msg": d["error_msg"],
                "instrument": d["song_inst"],
                "hue": d["hue"],
                "in_repertoire": d["in_repertoire"],
                "repertoire_status": d["repertoire_status"],
                "repertoire_added_at": d["repertoire_added_at"],
            }
        )
        acc = round(float(d["accuracy"]), 1) if d["accuracy"] is not None else None
        sessions_out.append(
            {
                "id": d["id"],
                "songId": d["song_id"],
                "song": song_dto,
                "startedAt": int(d["started_at"]),
                "endedAt": int(d["ended_at"]),
                "daysAgo": _days_ago(int(d["ended_at"]), now),
                "time": _format_hhmm(int(d["ended_at"])),
                "durationSec": int(d["duration_sec"]),
                "barStart": int(d["bar_start"]),
                "barEnd": int(d["bar_end"]),
                "sectionLabel": d["section_label"] or "整曲",
                "tempoPct": int(d["tempo_pct"]),
                "instrument": d["instrument"],
                "keyOffset": int(d["key_offset"]),
                "source": d["source"],
                "mode": d["mode"],
                "completed": bool(d["completed"]),
                "isAcoustic": bool(d.get("is_acoustic") or 0),
                **_input_summary(d),
                "accuracy": acc,
                "hit": int(d["hit"]),
                "early": int(d["early"]),
                "late": int(d["late"]),
                "wrong": int(d["wrong"]),
                "miss": int(d["miss"]),
                "meanDevMs": round(float(d["mean_dev_ms"]), 1),
                "stdDevMs": round(float(d["std_dev_ms"]), 1),
            }
        )

    total_mins = round(int(agg["sec"] or 0) / 60.0) if agg and agg["sec"] else 0
    return {
        "sessions": sessions_out,
        "stats": {
            "totalMinutes": total_mins,
            "totalSessions": int(agg["cnt"] or 0) if agg else 0,
            "practicedSongs": int(agg["songs"] or 0) if agg else 0,
            "streakDays": streak,
        },
        "calendar": cal,
    }


def _compute_next_steps(prog: dict[str, Any], clear_threshold: float = 85.0) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if not prog["keys"]:
        return out
    secs = prog["keys"][0]["sections"]
    lvl100 = TEMPO_LEVELS.index(100)

    def max_cleared(sec: dict[str, Any]) -> int:
        m = -1
        for i, c in enumerate(sec["cells"]):
            if c and c["acc"] >= clear_threshold:
                m = i
        return m

    ranked = sorted([(s, max_cleared(s)) for s in secs], key=lambda x: x[1])
    for sec, m in ranked[:2]:
        if m >= lvl100:
            continue
        next_lv = TEMPO_LEVELS[m + 1]
        near = sec["cells"][m + 1]
        if near:
            detail = f"该速度最佳 {round(near['acc'])}%，还差 {max(1, round(clear_threshold - near['acc']))} 分达标"
        elif m < 0:
            detail = "尚未达标，从 60% 开始分段练"
        else:
            detail = f"已在 {TEMPO_LEVELS[m]}% 达标，升一档"
        out.append(
            {
                "title": f"{sec['label']} · 目标 {next_lv}% 速度",
                "detail": detail,
                "tempo": next_lv,
                "section": sec["label"],
                "bar0": sec["bar0"],
                "bar1": sec["bar0"] + sec["bars"],
            }
        )

    if prog["stage"] == "tempo":
        out.insert(0, {"title": "原速整曲贯通一遍", "detail": "所有段落都已原速达标，挑战一遍吹完整首", "tempo": 100})
    if prog["reviewDue"]:
        out.insert(0, {"title": "复习整曲", "detail": f"上次练习在 {prog['lastDaysAgo']} 天前，保持手感", "tempo": 100})
    if prog["stage"] == "mastered" and not out:
        out.append({"title": "挑战 110% 速度或换调", "detail": "已掌握原调原速，可尝试 −2 半音或更快速度", "tempo": 110})
    return out[:3]


def get_song_progress(
    song_id: str,
    db_file: Path | None = None,
    include_unpracticed: bool = False,
) -> dict[str, Any] | None:
    """Compute complete SongProgressDTO from real SQLite sessions and progress_cell rows."""
    db_path = db_file or config.db_path()
    now = int(time.time())
    with db.connect(db_path) as conn:
        song_row = conn.execute("SELECT * FROM song WHERE id = ?", (song_id,)).fetchone()
        if not song_row:
            return None
        sessions = [
            dict(r)
            for r in conn.execute(
                "SELECT * FROM session WHERE song_id = ? ORDER BY ended_at DESC",
                (song_id,),
            ).fetchall()
        ]
        if not sessions and not include_unpracticed:
            return None
        settings = db.get_all_settings(conn)
        clear_threshold = float(settings.get("clearThreshold", 85))
        sec_rows = [
            dict(r)
            for r in conn.execute(
                "SELECT * FROM segment WHERE song_id = ? AND level = 'section' ORDER BY bar_start ASC",
                (song_id,),
            ).fetchall()
        ]
        cells_rows = [
            dict(r)
            for r in conn.execute(
                "SELECT * FROM progress_cell WHERE song_id = ?",
                (song_id,),
            ).fetchall()
        ]

    # Group cells by (key_offset, section_id, tempo_level)
    key_offsets = sorted({0, *(int(c["key_offset"]) for c in cells_rows)})
    cell_map: dict[tuple[int, str, int], dict[str, Any]] = {
        (int(c["key_offset"]), str(c["section_id"]), int(c["tempo_level"])): c for c in cells_rows
    }

    if not sec_rows:
        sec_rows = [{"id": f"{song_id}-full", "label": "整曲", "bar_start": 0, "bar_end": 16, "bars": 16}]

    keys_progress: list[dict[str, Any]] = []
    for koff in key_offsets:
        sec_list: list[dict[str, Any]] = []
        for sr in sec_rows:
            cells: list[dict[str, Any] | None] = []
            for lv in TEMPO_LEVELS:
                c = cell_map.get((koff, sr["id"], lv))
                if c:
                    ts = c["last_clear_at"] or c["last_attempt_at"]
                    cells.append({"acc": round(float(c["best_accuracy"])), "date": _days_ago(int(ts), now)})
                else:
                    cells.append(None)
            sec_list.append(
                {
                    "id": sr["id"],
                    "label": sr["label"],
                    "bars": max(1, int(sr["bars"] or (sr["bar_end"] - sr["bar_start"]) or 4)),
                    "bar0": int(sr["bar_start"]) + 1,  # 1-indexed display bar
                    "cells": cells,
                }
            )
        keys_progress.append({"offset": koff, "sections": sec_list})

    original = keys_progress[0]["sections"]
    total_bars = max(1, sum(s["bars"] for s in original))
    lvl100 = TEMPO_LEVELS.index(100)

    def cleared(c: dict[str, Any] | None) -> bool:
        return bool(c and c["acc"] >= clear_threshold)

    cleared_100_bars = sum(
        s["bars"]
        for s in original
        if cleared(s["cells"][lvl100]) or (lvl100 + 1 < len(s["cells"]) and cleared(s["cells"][lvl100 + 1]))
    )
    completion = round(cleared_100_bars / total_bars, 3)

    sec_max: list[int] = []
    for s in original:
        m = -1
        for i, c in enumerate(s["cells"]):
            if cleared(c):
                m = i
        sec_max.append(m)

    min_lv = min(sec_max) if sec_max else -1
    max_lv = max(sec_max) if sec_max else -1
    current_tempo = TEMPO_LEVELS[min_lv] if min_lv >= 0 else None
    fastest = TEMPO_LEVELS[max_lv] if max_lv >= 0 else None
    bottleneck = original[sec_max.index(min_lv)]["label"] if any(m < lvl100 for m in sec_max) else None

    scored_sessions = [
        s for s in sessions if s["accuracy"] is not None and not int(s.get("is_acoustic") or 0)
    ]

    # Full-song runs at 100%
    first_bar = sec_rows[0]["bar_start"]
    last_bar = sec_rows[-1]["bar_end"]
    full_clears = [
        s
        for s in scored_sessions
        if s["completed"]
        and s["mode"] != "wait"
        and s["tempo_pct"] >= 100
        and float(s["accuracy"]) >= clear_threshold
        and (s["section_label"] == "整曲" or (s["bar_start"] <= first_bar + 1 and (s["bar_end"] == 0 or s["bar_end"] >= last_bar - 1)))
    ]
    mastered_runs = [s for s in full_clears if int(s["guide_volume"]) == 0 and not int(s["score_visible"])]

    stage = "intro"
    if any(m >= 0 for m in sec_max):
        stage = "sectional"
    if min_lv >= 0:
        stage = "through"
    if min_lv >= lvl100:
        stage = "tempo"
    if full_clears:
        stage = "full"
    if mastered_runs:
        stage = "mastered"

    si = STAGE_ORDER.index(stage)
    if sessions:
        earliest_ts = int(sessions[-1]["ended_at"])
        latest_ts = int(sessions[0]["ended_at"])
        last_days_ago: int | None = _days_ago(latest_ts, now)
        stage_dates: list[int | None] = [
            _days_ago(earliest_ts if i == 0 else latest_ts, now) if i <= si else None
            for i in range(len(STAGE_ORDER))
        ]
    else:
        last_days_ago = None
        stage_dates = [None for _ in range(len(STAGE_ORDER))]

    # Best record (from scored sessions)
    best: dict[str, Any] | None = None
    if scored_sessions:
        best_ses = max(
            scored_sessions,
            key=lambda s: (
                1 if s in full_clears else 0,
                1 if float(s["accuracy"]) >= clear_threshold else 0,
                int(s["tempo_pct"]),
                float(s["accuracy"]),
            ),
        )
        best = {
            "daysAgo": _days_ago(int(best_ses["ended_at"]), now),
            "tempo": int(best_ses["tempo_pct"]),
            "keyOffset": int(best_ses["key_offset"]),
            "range": best_ses["section_label"] or "整曲",
            "acc": round(float(best_ses["accuracy"])),
            "guide": int(best_ses["guide_volume"]),
            "memory": not bool(best_ses["score_visible"]),
            "full": best_ses in full_clears,
            "source": best_ses["source"],
            "strictness": best_ses["strictness"],
        }

    # Tempo progression history (ascending chronological)
    chrono = list(reversed(scored_sessions))
    history: list[dict[str, Any]] = []
    running_max = 0
    for s in chrono[-16:]:
        if float(s["accuracy"]) >= clear_threshold or not history:
            running_max = max(running_max, int(s["tempo_pct"]))
        history.append({"daysAgo": _days_ago(int(s["ended_at"]), now), "tempo": max(50, running_max)})

    # Include both scored performances and manual check-ins.
    logs: list[dict[str, Any]] = []
    for s in sessions[:20]:
        s_acc = round(float(s["accuracy"])) if s["accuracy"] is not None else None
        is_ac = bool(s.get("is_acoustic") or 0)
        logs.append(
            {
                "sessionId": s["id"],
                "daysAgo": _days_ago(int(s["ended_at"]), now),
                "time": _format_hhmm(int(s["ended_at"])),
                "minutes": max(1, round(int(s["duration_sec"]) / 60.0)),
                "range": s["section_label"] or "整曲",
                "tempo": int(s["tempo_pct"]),
                "keyOffset": int(s["key_offset"]),
                "acc": s_acc,
                "isAcoustic": is_ac,
                **_input_summary(s),
                "guide": int(s["guide_volume"]),
                "memory": not bool(s["score_visible"]),
                "record": (
                    f"{s['section_label']} · {s['tempo_pct']}% 达标"
                    if (s_acc is not None and not is_ac and s_acc >= clear_threshold)
                    else None
                ),
            }
        )

    total_minutes = max(1, round(sum(int(s["duration_sec"]) for s in sessions) / 60.0)) if sessions else 0
    review_due = (last_days_ago is not None) and stage in ("tempo", "full", "mastered") and last_days_ago >= 7
    stale = (last_days_ago is not None) and last_days_ago > 14

    song_dict = dict(song_row)
    song_dto = _song_dto_minimal(song_dict)
    song_dto["sessions"] = len(sessions)
    song_dto["best"] = round(max(float(s["accuracy"]) for s in scored_sessions)) if scored_sessions else 0
    song_dto["mastery"] = (
        "mastered"
        if (stage in ("full", "mastered") or song_dict.get("repertoire_status") == "mastered")
        else ("learning" if sessions else "new")
    )
    song_dto["lastPracticed"] = last_days_ago

    prog = {
        "song": song_dto,
        "inRepertoire": bool(song_dict.get("in_repertoire") or 0),
        "repertoireStatus": song_dict.get("repertoire_status") or "queued",
        "repertoireAddedAt": int(song_dict["repertoire_added_at"]) if song_dict.get("repertoire_added_at") is not None else None,
        "stale": stale,
        "stage": stage,
        "stageDates": stage_dates,
        "keys": keys_progress,
        "completion": completion,
        "currentTempo": current_tempo,
        "fastest": fastest,
        "bottleneck": bottleneck,
        "best": best,
        "history": history,
        "logs": logs,
        "totalMinutes": total_minutes,
        "sessions": len(sessions),
        "lastDaysAgo": last_days_ago,
        "reviewDue": review_due,
        "latestSessionId": sessions[0]["id"] if sessions else None,
    }
    prog["nextSteps"] = _compute_next_steps(prog, clear_threshold)
    return prog


def _compute_streak_and_calendar(conn, weeks: int = 44) -> tuple[int, list[dict[str, Any]], list[int], int]:
    now = int(time.time())
    today = dt.datetime.fromtimestamp(now).date()
    rows = conn.execute("SELECT ended_at, duration_sec FROM session").fetchall()
    by_day: dict[dt.date, float] = {}
    for r in rows:
        d = dt.datetime.fromtimestamp(int(r["ended_at"])).date()
        by_day[d] = by_day.get(d, 0.0) + max(1.0, float(r["duration_sec"]) / 60.0)

    # Streak ending today or yesterday
    streak = 0
    cur = today if by_day.get(today, 0) > 0 else (today - dt.timedelta(days=1))
    while by_day.get(cur, 0) > 0:
        streak += 1
        cur -= dt.timedelta(days=1)

    days_n = weeks * 7
    cal: list[dict[str, Any]] = []
    for i in range(days_n):
        days_ago = days_n - 1 - i
        d = today - dt.timedelta(days=days_ago)
        cal.append({"date": d.isoformat(), "daysAgo": days_ago, "minutes": round(by_day.get(d, 0.0))})

    # Current week Mon..Sun
    monday = today - dt.timedelta(days=today.weekday())
    week_mins = [round(by_day.get(monday + dt.timedelta(days=i), 0.0)) for i in range(7)]
    today_mins = round(by_day.get(today, 0.0))
    return streak, cal, week_mins, today_mins


def get_repertoire(db_file: Path | None = None) -> dict[str, Any]:
    """Return decoupled explicit repertoire, unlisted practiced songs, continueItem, staleSongs, stats & calendar."""
    db_path = db_file or config.db_path()
    now = int(time.time())
    with db.connect(db_path) as conn:
        # 1. Explicit repertoire songs (in_repertoire = 1), sorted by latest activity
        rep_rows = conn.execute(
            """
            SELECT s.id, COALESCE(MAX(ses.ended_at), s.repertoire_added_at, s.updated_at) AS sort_ts
            FROM song s
            LEFT JOIN session ses ON ses.song_id = s.id
            WHERE s.in_repertoire = 1
            GROUP BY s.id
            ORDER BY sort_ts DESC
            """
        ).fetchall()
        rep_ids = [r["id"] for r in rep_rows]

        # 2. Unlisted practiced songs (in_repertoire = 0 AND has sessions)
        unlisted_rows = conn.execute(
            """
            SELECT ses.song_id, MAX(ses.ended_at) AS last_at
            FROM session ses
            JOIN song s ON s.id = ses.song_id
            WHERE s.in_repertoire = 0
            GROUP BY ses.song_id
            ORDER BY last_at DESC
            """
        ).fetchall()
        unlisted_ids = [r["song_id"] for r in unlisted_rows]

        # 3. All practiced songs (for backward-compatible items & stats)
        practiced_rows = conn.execute(
            "SELECT song_id, MAX(ended_at) AS last_at FROM session GROUP BY song_id ORDER BY last_at DESC"
        ).fetchall()
        practiced_ids = [r["song_id"] for r in practiced_rows]

        last_ses = conn.execute("SELECT * FROM session ORDER BY ended_at DESC LIMIT 1").fetchone()
        streak, cal, _, _ = _compute_streak_and_calendar(conn, weeks=44)

    repertoire: list[dict[str, Any]] = []
    for sid in rep_ids:
        p = get_song_progress(sid, db_file=db_path, include_unpracticed=True)
        if p:
            repertoire.append(p)

    recent_unlisted: list[dict[str, Any]] = []
    for sid in unlisted_ids:
        p = get_song_progress(sid, db_file=db_path, include_unpracticed=False)
        if p:
            recent_unlisted.append(p)

    # All practiced items (repertoire with sessions + recent_unlisted)
    practiced_map = {p["song"]["id"]: p for p in repertoire if p["sessions"] > 0}
    for p in recent_unlisted:
        practiced_map[p["song"]["id"]] = p
    items = [practiced_map[sid] for sid in practiced_ids if sid in practiced_map]

    stale_songs = [p for p in repertoire if p["stale"]]
    review_due = [p for p in items if p["reviewDue"]]

    continue_item = None
    if last_ses:
        ls = dict(last_ses)
        prog = practiced_map.get(ls["song_id"]) or get_song_progress(ls["song_id"], db_file=db_path)
        if prog:
            nxt = prog["nextSteps"][0] if prog["nextSteps"] else None
            acc_hint = (
                f"上次准确率 {round(float(ls['accuracy']))}%"
                if ls["accuracy"] is not None
                else "上次手动打卡"
            )
            continue_item = {
                "song": prog["song"],
                "sectionLabel": (nxt.get("section") if nxt else None) or ls["section_label"] or "整曲",
                "bar0": nxt.get("bar0") if nxt else int(ls["bar_start"]),
                "bar1": nxt.get("bar1") if nxt else int(ls["bar_end"]),
                "bestAcc": prog["song"]["best"],
                "currentTempo": prog["currentTempo"] or int(ls["tempo_pct"]),
                "targetTempo": nxt.get("tempo") if nxt else min(100, int(ls["tempo_pct"]) + 5),
                "sessions": prog["sessions"],
                "lastDaysAgo": _days_ago(int(ls["ended_at"]), now),
                "latestSessionId": ls["id"],
                "isAcoustic": bool(ls.get("is_acoustic") or 0),
                "hint": nxt.get("detail") if nxt else acc_hint,
            }

    total_minutes = sum(p["totalMinutes"] for p in items)
    tempo_or_above = sum(1 for p in items if STAGE_ORDER.index(p["stage"]) >= 3)
    mastered_count = sum(1 for p in repertoire if p["repertoireStatus"] == "mastered")

    return {
        "repertoire": repertoire,
        "recentUnlisted": recent_unlisted,
        "continueItem": continue_item,
        "staleSongs": stale_songs,
        "stats": {
            "totalMinutes": total_minutes,
            "practicedSongs": len(items),
            "repertoireCount": len(repertoire),
            "masteredCount": mastered_count,
            "tempoOrAbove": tempo_or_above,
            "streakDays": streak,
        },
        "calendar": cal,
        "reviewDue": review_due,
        "items": items,
    }


def get_session_report(session_id: str, db_file: Path | None = None) -> dict[str, Any] | None:
    """Return full practice report analytics for a given session ID (or latest session if songId passed)."""
    db_path = db_file or config.db_path()
    now = int(time.time())
    with db.connect(db_path) as conn:
        row = conn.execute("SELECT * FROM session WHERE id = ?", (session_id,)).fetchone()
        if not row:
            # Convenience: allow passing a song_id to fetch its latest session
            row = conn.execute(
                "SELECT * FROM session WHERE song_id = ? ORDER BY ended_at DESC LIMIT 1",
                (session_id,),
            ).fetchone()
        if not row:
            return None
        ses = dict(row)
        song_row = dict(conn.execute("SELECT * FROM song WHERE id = ?", (ses["song_id"],)).fetchone())
        notes = [
            dict(r)
            for r in conn.execute(
                "SELECT * FROM session_note WHERE session_id = ? ORDER BY id ASC",
                (ses["id"],),
            ).fetchall()
        ]
        prev_sessions = [
            dict(r)
            for r in conn.execute(
                "SELECT id, ended_at, accuracy, tempo_pct, std_dev_ms FROM session WHERE song_id = ? ORDER BY ended_at ASC",
                (ses["song_id"],),
            ).fetchall()
        ]
        sections = [
            dict(r)
            for r in conn.execute(
                "SELECT id, label, bar_start, bar_end FROM segment WHERE song_id = ? AND level = 'section' ORDER BY bar_start ASC",
                (ses["song_id"],),
            ).fetchall()
        ]

    # Delta accuracy & sigma vs previous session
    idx = next((i for i, s in enumerate(prev_sessions) if s["id"] == ses["id"]), -1)
    prev_acc = prev_sessions[idx - 1]["accuracy"] if idx > 0 else None
    delta_acc = (
        round(float(ses["accuracy"]) - float(prev_acc), 1)
        if (idx > 0 and ses["accuracy"] is not None and prev_acc is not None)
        else None
    )
    delta_std = round(float(ses["std_dev_ms"]) - float(prev_sessions[idx - 1]["std_dev_ms"]), 1) if idx > 0 else None

    # Per-bar error rate
    bar_totals: dict[int, int] = {}
    bar_errs: dict[int, int] = {}
    for n in notes:
        b = int(n["bar"])
        bar_totals[b] = bar_totals.get(b, 0) + 1
        if n["result"] in ("wrong", "miss"):
            bar_errs[b] = bar_errs.get(b, 0) + 1
        elif n["result"] in ("early", "late"):
            bar_errs[b] = bar_errs.get(b, 0) + 0.35

    b0 = int(ses["bar_start"])
    b1 = max(b0 + 1, int(ses["bar_end"]) or (max(bar_totals.keys()) + 1 if bar_totals else b0 + 8))
    bar_errors = [
        {"bar": b, "errorRate": round(min(1.0, bar_errs.get(b, 0) / max(1, bar_totals.get(b, 1))), 3)}
        for b in range(b0, b1)
    ]

    # 21-bin timing histogram (-150ms..+150ms, 15ms bins)
    hist = [0] * 21
    for n in notes:
        if n["result"] in ("hit", "early", "late") and n["delta_ms"] is not None:
            bi = int(round((float(n["delta_ms"]) + 150.0) / 15.0))
            bi = max(0, min(20, bi))
            hist[bi] += 1

    # Beat-position breakdown
    buckets: dict[str, list[tuple[float, bool]]] = {
        "正拍": [],
        "后半拍": [],
        "十六分": [],
        "切分音": [],
        "三连音": [],
    }
    for n in notes:
        bp = float(n.get("beat_pos") or 0.0) % 1.0
        good = n["result"] == "hit"
        dms = float(n.get("delta_ms") or 0.0)
        if abs(bp) < 0.05 or abs(bp - 1.0) < 0.05:
            buckets["正拍"].append((dms, good))
        elif abs(bp - 0.5) < 0.08:
            buckets["后半拍"].append((dms, good))
        elif abs(bp - 0.25) < 0.08 or abs(bp - 0.75) < 0.08:
            buckets["十六分"].append((dms, good))
            if abs(bp - 0.75) < 0.08:
                buckets["切分音"].append((dms, good))
        else:
            buckets["三连音"].append((dms, good))

    beat_pos_stats = []
    for lbl, arr in buckets.items():
        if arr:
            avg_d = round(sum(x[0] for x in arr) / len(arr))
            acc = round(sum(1 for x in arr if x[1]) / len(arr), 2)
        else:
            avg_d, acc = 0, 1.0
        beat_pos_stats.append({"label": lbl, "meanDevMs": avg_d, "accuracy": acc, "count": len(arr)})

    # Pitch confusion pairs
    conf_counts: dict[tuple[int, int], int] = {}
    for n in notes:
        if n["result"] == "wrong" and n["expected_pitch"] is not None and n["played_pitch"] is not None:
            k = (int(n["expected_pitch"]), int(n["played_pitch"]))
            conf_counts[k] = conf_counts.get(k, 0) + 1
    confusions = []
    for (exp_p, play_p), cnt in sorted(conf_counts.items(), key=lambda kv: -kv[1])[:5]:
        diff = play_p - exp_p
        if abs(diff) == 12:
            why = "相差一个八度，请检查读谱八度和实际发音音区"
        elif abs(diff) == 1:
            why = "半音偏差，注意调号升降记号"
        else:
            why = "建议减速，逐个检查换音和指法"
        confusions.append(
            {
                "expected": _midi_name(exp_p),
                "played": _midi_name(play_p),
                "expectedMidi": exp_p,
                "playedMidi": play_p,
                "count": cnt,
                "reason": why,
            }
        )

    # Next steps
    worst_bar = max(bar_errors, key=lambda x: x["errorRate"]) if bar_errors else None
    next_steps = []
    if worst_bar and worst_bar["errorRate"] >= 0.25:
        wb = worst_bar["bar"]
        next_steps.append(
            {
                "title": f"第 {wb + 1}–{wb + 2} 小节循环",
                "detail": f"错误率 {round(worst_bar['errorRate'] * 100)}% · 建议降速至 {max(50, int(ses['tempo_pct']) - 10)}%",
                "bar0": wb,
                "bar1": wb + 2,
                "tempo": max(50, int(ses["tempo_pct"]) - 10),
            }
        )
    if ses["accuracy"] is not None and float(ses["accuracy"]) >= 85 and int(ses["tempo_pct"]) < 100:
        nxt = min(100, int(ses["tempo_pct"]) + 5)
        next_steps.append(
            {
                "title": f"速度阶梯：{ses['tempo_pct']}% → {nxt}%",
                "detail": "本次已达升速条件（准确率 ≥ 85%）",
                "tempo": nxt,
            }
        )

    return {
        "session": {
            "id": ses["id"],
            "songId": ses["song_id"],
            "startedAt": ses["started_at"],
            "endedAt": ses["ended_at"],
            "daysAgo": _days_ago(int(ses["ended_at"]), now),
            "time": _format_hhmm(int(ses["ended_at"])),
            "durationSec": ses["duration_sec"],
            "barStart": ses["bar_start"],
            "barEnd": ses["bar_end"],
            "sectionLabel": ses["section_label"],
            "tempoPct": ses["tempo_pct"],
            "instrument": ses["instrument"],
            "keyOffset": ses["key_offset"],
            "source": ses["source"],
            "mode": ses["mode"],
            "strictness": ses["strictness"],
            "guideVolume": ses["guide_volume"],
            "scoreVisible": bool(ses["score_visible"]),
            "completed": bool(ses["completed"]),
            "isAcoustic": bool(ses.get("is_acoustic") or 0),
            **_input_summary(ses),
            "accuracy": round(float(ses["accuracy"]), 1) if ses["accuracy"] is not None else None,
            "hit": ses["hit"],
            "early": ses["early"],
            "late": ses["late"],
            "wrong": ses["wrong"],
            "miss": ses["miss"],
            "meanDevMs": round(float(ses["mean_dev_ms"]), 1),
            "stdDevMs": round(float(ses["std_dev_ms"]), 1),
            "maxCombo": ses["max_combo"],
            "holdPct": round(float(ses["hold_pct"]), 1),
        },
        "song": _song_dto_minimal(song_row),
        "sections": [
            {"id": s["id"], "label": s["label"], "bar0": s["bar_start"], "bar1": s["bar_end"]}
            for s in sections
        ],
        "deltaAccuracy": delta_acc,
        "deltaStdMs": delta_std,
        "barErrors": bar_errors,
        "timingHistogram": hist,
        "beatPositionStats": beat_pos_stats,
        "pitchConfusions": confusions,
        "history": [
            {
                "sessionId": s["id"],
                "daysAgo": _days_ago(int(s["ended_at"]), now),
                "acc": round(float(s["accuracy"]), 1) if s["accuracy"] is not None else None,
                "speed": int(s["tempo_pct"]),
            }
            for s in prev_sessions[-14:]
        ],
        "nextSteps": next_steps,
    }


def get_today(db_file: Path | None = None) -> dict[str, Any]:
    """Build /api/today dashboard aggregation from real SQLite data."""
    db_path = db_file or config.db_path()
    now = int(time.time())
    today = dt.datetime.fromtimestamp(now).date()
    weekdays = ["星期一", "星期二", "星期三", "星期四", "星期五", "星期六", "星期日"]
    date_label = f"{today.month} 月 {today.day} 日 · {weekdays[today.weekday()]}"

    with db.connect(db_path) as conn:
        settings = db.get_all_settings(conn)
        target_min = int(settings.get("dailyGoalMinutes", 30))
        streak, _, week_mins, today_mins = _compute_streak_and_calendar(conn, weeks=2)

        # Latest practiced song for "Continue Practice" hero
        last_ses = conn.execute(
            "SELECT * FROM session ORDER BY ended_at DESC LIMIT 1"
        ).fetchone()

        # Due review cards
        review_rows = conn.execute(
            """
            SELECT rc.*, s.title, s.artist, s.file_name, s.hue, s.bpm, s.key_name, s.instrument,
                   seg.preview_notes_json
            FROM review_card rc
            JOIN song s ON s.id = rc.song_id
            LEFT JOIN segment seg ON seg.id = rc.segment_id
            WHERE rc.due_at <= ?
            ORDER BY rc.due_at ASC
            LIMIT 6
            """,
            (now + 86400,),
        ).fetchall()

        # Ready songs not yet practiced (recommendations) — strictly complete songs only
        rec_rows = conn.execute(
            """
            SELECT s.*, seg.label AS rec_section, seg.bar_start AS rec_b0, seg.bar_end AS rec_b1, seg.difficulty AS rec_diff
            FROM song s
            LEFT JOIN segment seg ON seg.song_id = s.id AND seg.level = 'section'
            WHERE s.status = 'full_ready'
              AND s.has_score = 1 AND s.has_mix = 1 AND s.has_midi = 1
              AND s.id NOT IN (SELECT DISTINCT song_id FROM session)
            GROUP BY s.id
            ORDER BY CASE WHEN s.id IN ('omens-of-love','gu-yong-zhe','my-dearest','ghost-of-a-smile') THEN 0 ELSE 1 END,
                     s.difficulty ASC
            LIMIT 6
            """
        ).fetchall()

        # Recent sessions for insight
        recent_ses = conn.execute(
            "SELECT id, song_id, accuracy, mean_dev_ms, std_dev_ms, section_label FROM session ORDER BY ended_at DESC LIMIT 10"
        ).fetchall()

    continue_practice = None
    if last_ses:
        sid = last_ses["song_id"]
        prog = get_song_progress(sid, db_file=db_path)
        if prog:
            nxt = prog["nextSteps"][0] if prog["nextSteps"] else None
            continue_practice = {
                "song": prog["song"],
                "sectionLabel": (nxt.get("section") if nxt else None) or last_ses["section_label"] or "整曲",
                "bar0": nxt.get("bar0") if nxt else last_ses["bar_start"],
                "bar1": nxt.get("bar1") if nxt else last_ses["bar_end"],
                "bestAcc": prog["song"]["best"],
                "currentTempo": prog["currentTempo"] or int(last_ses["tempo_pct"]),
                "targetTempo": nxt.get("tempo") if nxt else min(100, int(last_ses["tempo_pct"]) + 5),
                "sessions": prog["sessions"],
                "hint": nxt.get("detail")
                if nxt
                else (
                    f"上次准确率 {round(float(last_ses['accuracy']))}%"
                    if last_ses["accuracy"] is not None
                    else "上次手动打卡"
                ),
                "latestSessionId": last_ses["id"],
            }

    reviews = []
    for r in review_rows:
        overdue = int((now - int(r["due_at"])) // 86400)
        due_text = f"逾期 {overdue} 天" if overdue > 0 else "今天"
        preview = []
        if r["preview_notes_json"]:
            try:
                preview = json.loads(r["preview_notes_json"])
            except Exception:
                pass
        reviews.append(
            {
                "cardId": r["id"],
                "songId": r["song_id"],
                "song": {
                    "id": r["song_id"],
                    "title": r["title"],
                    "artist": r["artist"],
                    "file": Path(r["file_name"]).stem,
                    "hue": r["hue"],
                },
                "label": r["section_label"],
                "bar0": r["bar_start"],
                "bar1": r["bar_end"],
                "bars": f"{r['bar_start'] + 1}–{max(r['bar_start'] + 1, r['bar_end'])}",
                "due": due_text,
                "overdue": overdue > 0,
                "score": round(float(r["last_score"])),
                "previewNotes": preview,
            }
        )

    recommendations = []
    for r in rec_rows[:4]:
        d = _song_dto_minimal(dict(r))
        diff = int(r["rec_diff"] or d["difficulty"])
        recommendations.append(
            {
                "song": d,
                "sectionLabel": r["rec_section"] or "Theme A",
                "bar0": int(r["rec_b0"] or 0),
                "bar1": int(r["rec_b1"] or 8),
                "difficulty": diff,
                "predictedAccuracy": max(65, min(92, 96 - diff * 3)),
            }
        )

    insight = None
    if recent_ses:
        latest = recent_ses[0]
        avg_dev = round(sum(float(x["mean_dev_ms"]) for x in recent_ses) / len(recent_ses))
        avg_std = round(sum(float(x["std_dev_ms"]) for x in recent_ses) / len(recent_ses))
        direction = "略拖拍" if avg_dev > 12 else "略抢拍" if avg_dev < -12 else "节奏居中"
        insight = {
            "title": f"近期平均节奏稳定性 σ = {avg_std} ms",
            "detail": f"最近 {len(recent_ses)} 次练习平均偏差 {avg_dev:+d} ms（{direction}），可在练习页开启节拍器或节奏模式专项巩固。",
            "sessionId": latest["id"],
            "songId": latest["song_id"],
        }

    return {
        "dateLabel": date_label,
        "continuePractice": continue_practice,
        "todayGoal": {
            "minutes": today_mins,
            "targetMinutes": target_min,
            "streakDays": streak,
            "weekMinutes": week_mins,
        },
        "reviews": reviews,
        "recommendations": recommendations,
        "insight": insight,
    }
