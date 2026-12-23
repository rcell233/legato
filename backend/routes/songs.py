"""Song library, score, timemap, MIDI, transcription inspection, edits, and upload endpoints."""
from __future__ import annotations

import datetime as dt
import json
import math
import time
from pathlib import Path
from typing import Any

from fastapi import APIRouter, File, HTTPException, Query, Request, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel

from backend import config, db
from backend.analysis.melody_match import extract_midi_metadata, render_accompaniment_midi
from backend.analysis.mix import STEM_NAMES, find_mix_file, find_stems
from backend.analysis.pipeline import process_score_stage
from backend.analysis.quantize import export_musicxml
from backend.analysis.theory import inst_by_id, parse_key_name
from backend.analysis.timemap import TimeMap
from backend.library import (
    COMPLETE_SONG_SQL_ALIAS_S,
    enqueue_job_if_needed,
    get_song_counts,
    is_song_complete,
    register_uploaded_audio,
    scan_library,
)
from backend.practice import get_song_progress

router = APIRouter(prefix="/api", tags=["songs"])


class ScanRequest(BaseModel):
    enqueue: bool = True
    includeFull: bool = True
    recursive: bool = True
    requeueFailed: bool = True
    fullRescan: bool = False


class PrioritizeRequest(BaseModel):
    stage: str | None = None


class BeatsEditRequest(BaseModel):
    beats: list[float] | None = None
    downbeats: list[float] | None = None
    offsetSec: float | None = None


class MelodyEditRequest(BaseModel):
    patches: list[dict[str, Any]]


class RepertoireToggleRequest(BaseModel):
    inRepertoire: bool
    status: str | None = None  # 'queued' | 'learning' | 'mastered'


def _build_cover_url(row: dict[str, Any]) -> str | None:
    if not row.get("has_cover"):
        return None
    sid = row["id"]
    ver = int(row.get("updated_at") or 0)
    if ver > 0:
        return f"/media/{sid}/cover?v={ver}"
    return f"/media/{sid}/cover"


def _song_row_to_dto(row: dict[str, Any], prog_map: dict[str, dict[str, Any]] | None = None) -> dict[str, Any]:
    raw_status = row["status"]
    complete = is_song_complete(row)
    if complete:
        ui_status = "ready"
    elif raw_status in ("score_ready", "full_ready"):
        # Strictly forbid half-processed songs from appearing as ready
        ui_status = "queued"
    else:
        ui_status = raw_status
    sid = row["id"]
    p = (prog_map or {}).get(sid)
    return {
        "id": sid,
        "file": Path(row["file_name"]).stem,
        "relPath": row["rel_path"],
        "title": row["title"],
        "artist": row["artist"],
        "album": row.get("album") or "",
        "ext": row["ext"],
        "sizeMB": round((row["size_bytes"] or 0) / (1024 * 1024), 1),
        "hasLyrics": bool(row["has_lyrics"]),
        "hasCover": bool(row["has_cover"]),
        "coverUrl": _build_cover_url(row),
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
        "progress": round(float(row["progress"] or 0), 1),
        "stage": row["stage"],
        "error": row["error_msg"],
        "sessions": p["sessions"] if p else 0,
        "best": p["best"] if p else 0,
        "mastery": p["mastery"] if p else "new",
        "lastPracticed": p["lastDaysAgo"] if p else None,
        "instrument": row["instrument"] or "alto",
        "hue": int(row["hue"] or 30),
        "inRepertoire": bool(row.get("in_repertoire") or 0),
        "repertoireStatus": row.get("repertoire_status") or "queued",
        "repertoireAddedAt": int(row["repertoire_added_at"]) if row.get("repertoire_added_at") is not None else None,
        "progressSummary": p["summary"] if p else None,
    }


def _load_progress_summaries(conn, song_ids: list[str] | None = None) -> dict[str, dict[str, Any]]:
    """Fast per-song summary from session & progress_cell without N+1 heavy queries."""
    if song_ids is not None and len(song_ids) == 0:
        return {}
    now = int(time.time())
    if song_ids is not None and len(song_ids) <= 800:
        placeholders = ",".join("?" for _ in song_ids)
        rows = conn.execute(
            f"""
            SELECT song_id, COUNT(*) AS sessions, MAX(accuracy) AS best, MAX(ended_at) AS last_at
            FROM session
            WHERE song_id IN ({placeholders})
            GROUP BY song_id
            """,
            song_ids,
        ).fetchall()
        id_filter: set[str] | None = None
    else:
        rows = conn.execute(
            """
            SELECT song_id, COUNT(*) AS sessions, MAX(accuracy) AS best, MAX(ended_at) AS last_at
            FROM session
            GROUP BY song_id
            """
        ).fetchall()
        id_filter = set(song_ids) if song_ids is not None else None
    if not rows:
        return {}
    out: dict[str, dict[str, Any]] = {}
    for r in rows:
        sid = r["song_id"]
        if id_filter is not None and sid not in id_filter:
            continue
        full_p = get_song_progress(sid)
        if full_p:
            out[sid] = {
                "sessions": full_p["sessions"],
                "best": full_p["song"]["best"],
                "mastery": full_p["song"]["mastery"],
                "lastDaysAgo": full_p["lastDaysAgo"],
                "summary": {
                    "stage": full_p["stage"],
                    "completion": full_p["completion"],
                    "currentTempo": full_p["currentTempo"],
                    "fastest": full_p["fastest"],
                    "bottleneck": full_p["bottleneck"],
                },
            }
        else:
            days = max(0, int((now - int(r["last_at"])) // 86400))
            out[sid] = {
                "sessions": int(r["sessions"]),
                "best": round(float(r["best"] or 0)),
                "mastery": "learning",
                "lastDaysAgo": days,
                "summary": None,
            }
    return out


def _escape_like(term: str) -> str:
    return term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


@router.get("/songs")
def list_songs(
    q: str = "",
    status: str = "all",
    source: str = "all",
    trackFilter: str | None = None,
    keyPcs: str = Query(default="", pattern=r"^(?:[0-9]|1[01])(?:,(?:[0-9]|1[01])){0,11}$|^$"),
    genre: str = "all",
    maxDiff: int = 10,
    maxBpm: int = 300,
    allowTranspose: bool = True,
    sort: str = "recent",
    page: int | None = Query(default=None, ge=1),
    pageSize: int = Query(default=50, ge=1, le=500),
) -> dict[str, Any]:
    now_date = dt.datetime.fromtimestamp(int(time.time())).date()

    def _py_lower(val: Any) -> str:
        return str(val).lower() if val is not None else ""

    def _py_days_ago(ts: Any) -> int:
        if ts is None:
            return 99999
        try:
            d_then = dt.datetime.fromtimestamp(int(ts)).date()
            return max(0, (now_date - d_then).days)
        except Exception:
            return 99999

    where_clauses: list[str] = []
    params: list[Any] = []

    ql = q.strip().lower()
    if ql:
        for tok in ql.split():
            like_pat = f"%{_escape_like(tok)}%"
            where_clauses.append(
                "py_lower("
                "s.title || ' ' || s.artist || ' ' || COALESCE(s.album, '') || ' ' || "
                "s.file_name || ' ' || s.rel_path || ' ' || COALESCE(s.genre, '')"
                ") LIKE ? ESCAPE '\\'"
            )
            params.append(like_pat)

    st = (status or "all").strip().lower()
    if st == "ready":
        where_clauses.append(COMPLETE_SONG_SQL_ALIAS_S)
    elif st == "pending":
        where_clauses.append(f"NOT {COMPLETE_SONG_SQL_ALIAS_S}")
    elif st in ("in_queue", "transcribing"):
        where_clauses.append(f"(s.status NOT IN ('failed', 'cancelled') AND NOT {COMPLETE_SONG_SQL_ALIAS_S})")
    elif st == "full_ready":
        where_clauses.append(COMPLETE_SONG_SQL_ALIAS_S)
    elif st == "queued":
        where_clauses.append(f"(s.status NOT IN ('processing', 'failed', 'cancelled') AND NOT {COMPLETE_SONG_SQL_ALIAS_S})")
    elif st in ("score_ready", "processing", "failed"):
        where_clauses.append("s.status = ?")
        params.append(st)
    elif st in ("starred", "repertoire"):
        where_clauses.append("s.in_repertoire = 1")

    eff_source = (trackFilter if (trackFilter and trackFilter.strip().lower() != "all") else source) or "all"
    eff_source = eff_source.strip().lower()
    if eff_source == "vocal":
        where_clauses.append("s.melody_source IN ('vocal', 'mixed')")
    elif eff_source in ("inst", "instrumental"):
        where_clauses.append("s.melody_source = 'inst'")
    elif eff_source == "mixed":
        where_clauses.append("s.melody_source = 'mixed'")

    # The client converts its displayed signature to matching concert pitch
    # classes. Apply before COUNT and LIMIT so the entire library is filtered.
    if keyPcs:
        pcs = [int(pc) for pc in keyPcs.split(",")]
        where_clauses.append(f"signature_pc(s.key_name) IN ({','.join('?' for _ in pcs)})")
        params.extend(pcs)

    if genre and genre != "all":
        where_clauses.append("s.genre = ?")
        params.append(genre)

    diff_col = "s.best_key_difficulty" if allowTranspose else "s.difficulty"
    where_clauses.append(f"(NOT {COMPLETE_SONG_SQL_ALIAS_S} OR COALESCE({diff_col}, 5) <= ?)")
    params.append(int(maxDiff))

    where_clauses.append(f"(NOT {COMPLETE_SONG_SQL_ALIAS_S} OR ROUND(COALESCE(s.bpm, 120)) <= ?)")
    params.append(int(maxBpm))

    where_sql = f"WHERE {' AND '.join(where_clauses)}" if where_clauses else ""

    featured_ids = tuple(sorted(set(config.KNOWN_DEMO_IDS.values())))
    feat_placeholders = ",".join("?" for _ in featured_ids)
    sort_key = (sort or "recent").strip().lower()
    order_params: list[Any] = []
    if sort_key in ("diff", "difficulty"):
        order_sql = (
            f"ORDER BY CASE WHEN {COMPLETE_SONG_SQL_ALIAS_S} THEN 0 ELSE 1 END ASC, "
            "COALESCE(s.difficulty, 5) ASC, py_lower(s.title) ASC, s.id ASC"
        )
    elif sort_key == "bpm":
        order_sql = (
            f"ORDER BY CASE WHEN {COMPLETE_SONG_SQL_ALIAS_S} THEN 0 ELSE 1 END ASC, "
            "ROUND(COALESCE(s.bpm, 120)) ASC, py_lower(s.title) ASC, s.id ASC"
        )
    elif sort_key == "title":
        order_sql = "ORDER BY py_lower(s.title) ASC, s.id ASC"
    elif sort_key == "artist":
        order_sql = "ORDER BY py_lower(s.artist) ASC, py_lower(s.title) ASC, s.id ASC"
    elif sort_key in ("added", "newest"):
        order_sql = "ORDER BY s.created_at DESC, py_lower(s.title) ASC, s.id ASC"
    else:
        order_sql = (
            "ORDER BY "
            "CASE WHEN COALESCE(ses.ses_cnt, 0) > 0 THEN 0 ELSE 1 END ASC, "
            "CASE WHEN ses.last_at IS NOT NULL THEN py_days_ago(ses.last_at) ELSE 99999 END ASC, "
            f"CASE WHEN s.id IN ({feat_placeholders}) THEN 0 ELSE 1 END ASC, "
            f"CASE WHEN {COMPLETE_SONG_SQL_ALIAS_S} THEN 0 "
            "WHEN s.status = 'processing' THEN 1 "
            "WHEN s.status IN ('queued', 'score_ready', 'full_ready') THEN 2 "
            "WHEN s.status = 'failed' THEN 3 "
            "ELSE 9 END ASC, "
            "py_lower(s.title) ASC, s.id ASC"
        )
        order_params.extend(featured_ids)

    base_from_sql = (
        "FROM song s "
        "LEFT JOIN ("
        "SELECT song_id, COUNT(*) AS ses_cnt, MAX(ended_at) AS last_at "
        "FROM session GROUP BY song_id"
        ") ses ON ses.song_id = s.id"
    )

    with db.connect() as conn:
        conn.create_function("py_lower", 1, _py_lower, deterministic=True)
        conn.create_function("py_days_ago", 1, _py_days_ago, deterministic=True)
        if keyPcs:
            conn.create_function("signature_pc", 1, lambda name: parse_key_name((name or "").strip())[1],
                                 deterministic=True)

        counts = get_song_counts(conn)
        genres = [
            str(r["genre"])
            for r in conn.execute(
                "SELECT DISTINCT genre FROM song WHERE genre IS NOT NULL AND genre != '' ORDER BY genre ASC"
            ).fetchall()
        ]
        filtered_total = int(
            conn.execute(f"SELECT COUNT(*) AS c FROM song s {where_sql}", params).fetchone()["c"] or 0
        )

        query_params = [*params, *order_params]
        if page is not None:
            total_pages = max(1, math.ceil(filtered_total / pageSize)) if filtered_total > 0 else 1
            offset = (page - 1) * pageSize
            rows = [
                dict(r)
                for r in conn.execute(
                    f"SELECT s.* {base_from_sql} {where_sql} {order_sql} LIMIT ? OFFSET ?",
                    [*query_params, int(pageSize), int(offset)],
                ).fetchall()
            ]
        else:
            total_pages = 1
            rows = [
                dict(r)
                for r in conn.execute(
                    f"SELECT s.* {base_from_sql} {where_sql} {order_sql}",
                    query_params,
                ).fetchall()
            ]

        page_song_ids = [str(r["id"]) for r in rows]
        prog_map = _load_progress_summaries(conn, song_ids=page_song_ids)

    dtos = [_song_row_to_dto(r, prog_map) for r in rows]
    return {
        "songs": dtos,
        "genres": genres,
        "counts": counts,
        "total": counts["total"],
        "filteredTotal": filtered_total,
        "page": int(page) if page is not None else 1,
        "pageSize": int(pageSize) if page is not None else max(1, len(dtos)),
        "totalPages": total_pages,
        "paginated": page is not None,
    }


@router.post("/songs/scan")
@router.post("/library/scan")
def trigger_scan(body: ScanRequest | None = None, request: Request = None) -> dict[str, Any]:
    req = body or ScanRequest()
    res = scan_library(
        enqueue=req.enqueue,
        include_full=req.includeFull,
        recursive=req.recursive,
        requeue_failed=req.requeueFailed,
        full_rescan=req.fullRescan,
    )
    if request is not None:
        sched = getattr(request.app.state, "scheduler", None)
        broadcaster = getattr(request.app.state, "broadcaster", None)
        if sched:
            sched.notify()
        if broadcaster:
            broadcaster.broadcast({"type": "scan_complete", **res})
    return res


@router.post("/songs/upload")
async def upload_song(file: UploadFile = File(...), request: Request = None) -> dict[str, Any]:
    if not file.filename:
        raise HTTPException(status_code=400, detail="Missing filename")
    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="Empty file")
    try:
        res = register_uploaded_audio(file.filename, content)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    if request is not None:
        sched = getattr(request.app.state, "scheduler", None)
        if sched:
            sched.notify()
            sched.broadcaster.broadcast({"type": "job_update", "status": "queued",
                                         "jobId": res["jobId"], "songId": res["id"]})
    return res


@router.get("/songs/{song_id}")
def get_song_detail(song_id: str) -> dict[str, Any]:
    with db.connect() as conn:
        row = conn.execute("SELECT * FROM song WHERE id = ?", (song_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Song not found")
        arts = [dict(r) for r in conn.execute("SELECT stage, version, path, duration_sec, created_at FROM artifact WHERE song_id = ?", (song_id,)).fetchall()]
        prog_map = _load_progress_summaries(conn, song_ids=[song_id])

    dto = _song_row_to_dto(dict(row), prog_map)
    sdir = config.song_dir(song_id)
    stems = find_stems(sdir)
    media_urls: dict[str, str | None] = {
        "original": f"/media/{song_id}/original",
        "lead": f"/media/{song_id}/lead" if find_mix_file(sdir, "lead") else None,
        "backing": f"/media/{song_id}/backing" if find_mix_file(sdir, "backing") else None,
        "midi": f"/api/songs/{song_id}/midi?removeMelody=0",
        "cover": dto["coverUrl"],
    }
    dto["artifacts"] = arts
    dto["mediaUrls"] = media_urls
    dto["stems"] = sorted(stems.keys())
    return dto


@router.get("/songs/{song_id}/score")
def get_song_score(
    song_id: str,
    format: str = Query("json", pattern="^(json|musicxml)$"),
    transpose: int = 0,
    instrument: str | None = None,
) -> Response:
    sdir = config.song_dir(song_id)
    score_path = sdir / "derived" / "score.json"
    if not score_path.exists():
        raise HTTPException(status_code=404, detail="Score not yet generated for this song")

    score = json.loads(score_path.read_text(encoding="utf-8"))
    if format == "musicxml":
        extra = transpose
        if instrument:
            extra += inst_by_id(instrument).transpose
        if extra == 0 and (sdir / "derived" / "score.musicxml").exists():
            xml_str = (sdir / "derived" / "score.musicxml").read_text(encoding="utf-8")
        else:
            xml_str = export_musicxml(score, transpose_semitones=extra)
        return Response(content=xml_str, media_type="application/vnd.recordare.musicxml+xml; charset=utf-8")

    return Response(content=json.dumps(score, ensure_ascii=False), media_type="application/json")


@router.get("/songs/{song_id}/timemap")
def get_song_timemap(song_id: str) -> dict[str, Any]:
    tm_path = config.song_dir(song_id) / "derived" / "timemap.json"
    if not tm_path.exists():
        raise HTTPException(status_code=404, detail="TimeMap not yet generated for this song")
    return json.loads(tm_path.read_text(encoding="utf-8"))


@router.get("/songs/{song_id}/midi")
def get_song_midi(
    song_id: str,
    removeMelody: int = 0,
    steady: int = 0,
    transpose: int = 0,
) -> Response:
    sdir = config.song_dir(song_id)
    score_path = sdir / "derived" / "score.json"
    tm_path = sdir / "derived" / "timemap.json"
    if not score_path.exists() or not tm_path.exists():
        raise HTTPException(status_code=404, detail="Song score/timemap not ready")

    score = json.loads(score_path.read_text(encoding="utf-8"))
    tm = TimeMap.from_dict(json.loads(tm_path.read_text(encoding="utf-8")))
    midi_path = sdir / "analysis" / "tsumugi.mid"
    match_path = sdir / "analysis" / "melody_match.json"
    melody_match = json.loads(match_path.read_text(encoding="utf-8")) if match_path.exists() else None

    midi_bytes, source_tag = render_accompaniment_midi(
        midi_path=midi_path if midi_path.exists() else None,
        score=score,
        timemap=tm,
        melody_match=melody_match,
        remove_melody=bool(removeMelody),
        steady=bool(steady),
        transpose=transpose,
    )
    return Response(
        content=midi_bytes,
        media_type="audio/midi",
        headers={
            "X-Midi-Source": source_tag,
            "Content-Disposition": f'inline; filename="{song_id}.mid"',
        },
    )


@router.get("/songs/{song_id}/transcription")
def get_song_transcription(song_id: str) -> dict[str, Any]:
    with db.connect() as conn:
        row = conn.execute("SELECT * FROM song WHERE id = ?", (song_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Song not found")
        arts = {
            r["stage"]: dict(r)
            for r in conn.execute("SELECT * FROM artifact WHERE song_id = ?", (song_id,)).fetchall()
        }

    dto = _song_row_to_dto(dict(row))
    sdir = config.song_dir(song_id)
    score_path = sdir / "derived" / "score.json"
    score = json.loads(score_path.read_text(encoding="utf-8")) if score_path.exists() else None
    midi_path = sdir / "analysis" / "tsumugi.mid"
    midi_meta = extract_midi_metadata(midi_path) if midi_path.exists() else {"tracks": []}
    manifest_path = sdir / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8")) if manifest_path.exists() else {}

    stems_map = find_stems(sdir)
    peaks_path = sdir / "analysis" / "stem_peaks.json"
    peaks_map = json.loads(peaks_path.read_text(encoding="utf-8")) if peaks_path.exists() else {}
    stems_out = [
        {
            "name": name,
            "available": name in stems_map,
            "url": f"/media/{song_id}/stems/{name}" if name in stems_map else None,
            "peaks": peaks_map.get(name, []),
        }
        for name in STEM_NAMES
    ]

    has_stems = bool(stems_map)
    has_midi = midi_path.exists()
    has_score = score is not None
    stages = [
        {"id": "separate", "label": "分离", "done": bool(has_stems or dto["hasMix"])},
        {"id": "transcribe", "label": "转写", "done": has_midi},
        {"id": "refine", "label": "乐器细分", "done": has_midi},
        {"id": "velocity", "label": "力度", "done": has_midi},
        {"id": "beats", "label": "节拍", "done": has_score},
        {"id": "melody", "label": "旋律", "done": has_score},
        {"id": "chords", "label": "和弦", "done": bool(score and score.get("chords"))},
        {"id": "quantize", "label": "量化", "done": has_score},
    ]

    elapsed = float(manifest.get("scoreElapsedSec", 0) or 0) + float(manifest.get("fullElapsedSec", 0) or 0)
    if elapsed <= 0:
        elapsed = sum(float(a.get("duration_sec") or 0) for a in arts.values())

    return {
        "song": dto,
        "status": dto["rawStatus"],
        "hasScore": has_score,
        "hasStems": has_stems,
        "hasMidi": has_midi,
        "hasMix": dto["hasMix"],
        "stages": stages,
        "tracks": midi_meta.get("tracks", []),
        "stems": stems_out,
        "melody": score.get("melody", []) if score else [],
        "chords": score.get("chords", []) if score else [],
        "sections": score.get("sections", []) if score else [],
        "beats": score.get("beats", []) if score else [],
        "firstDownbeatIndex": score.get("firstDownbeatIndex", 0) if score else 0,
        "key": score.get("key", dto["key"]) if score else dto["key"],
        "bpm": score.get("bpm", dto["bpm"]) if score else dto["bpm"],
        "meter": score.get("meter", [4, 4]) if score else [4, 4],
        "duration": score.get("duration", dto["duration"]) if score else dto["duration"],
        "elapsedSec": round(elapsed, 1),
        "models": manifest.get("models") or {"sheetsage": "SheetSage2-Refined", "tsumugi": "tsumugi-v2"},
    }


@router.post("/songs/{song_id}/repertoire")
def toggle_song_repertoire(
    song_id: str,
    body: RepertoireToggleRequest,
    request: Request = None,
) -> dict[str, Any]:
    valid_statuses = ("queued", "learning", "mastered")
    if body.status is not None and body.status not in valid_statuses:
        raise HTTPException(status_code=400, detail=f"Invalid status; must be one of {valid_statuses}")

    now = int(time.time())
    queued_job_id: int | None = None
    with db.connect() as conn:
        row = conn.execute("SELECT * FROM song WHERE id = ?", (song_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Song not found")
        row_d = dict(row)
        new_in_rep = 1 if body.inRepertoire else 0
        new_status = body.status or row_d.get("repertoire_status") or "queued"
        new_added_at = (row_d.get("repertoire_added_at") or now) if body.inRepertoire else None

        conn.execute(
            """
            UPDATE song SET
                in_repertoire = ?,
                repertoire_status = ?,
                repertoire_added_at = ?,
                updated_at = ?
            WHERE id = ?
            """,
            (new_in_rep, new_status, new_added_at, now, song_id),
        )

        # Auto-enqueue/bump unified full_pipeline when starring any incomplete song
        if body.inRepertoire and not is_song_complete(row_d) and row_d["status"] != "cancelled":
            queued_job_id = enqueue_job_if_needed(conn, song_id, "full_pipeline", priority=5)

        updated_row = dict(conn.execute("SELECT * FROM song WHERE id = ?", (song_id,)).fetchone())
        prog_map = _load_progress_summaries(conn, song_ids=[song_id])

    if queued_job_id is not None and request is not None:
        sched = getattr(request.app.state, "scheduler", None)
        broadcaster = getattr(request.app.state, "broadcaster", None)
        if sched:
            sched.notify()
        if broadcaster:
            broadcaster.broadcast(
                {
                    "type": "job_update",
                    "jobId": queued_job_id,
                    "songId": song_id,
                    "stage": "full_pipeline",
                    "status": "queued",
                    "priority": 5,
                }
            )

    dto = _song_row_to_dto(updated_row, prog_map)
    return {
        "song": dto,
        "inRepertoire": bool(dto["inRepertoire"]),
        "repertoireStatus": dto["repertoireStatus"],
        "repertoireAddedAt": dto["repertoireAddedAt"],
        "queuedFullStemsJobId": queued_job_id,
    }


@router.post("/songs/{song_id}/prioritize")
def prioritize_song(song_id: str, body: PrioritizeRequest | None = None, request: Request = None) -> dict[str, Any]:
    sched = getattr(request.app.state, "scheduler", None) if request else None
    if not sched:
        raise HTTPException(status_code=503, detail="Scheduler unavailable")
    try:
        return sched.prioritize_song(song_id, stage=body.stage if body else None)
    except KeyError:
        raise HTTPException(status_code=404, detail="Song not found")


def _append_edit_and_reprocess(song_id: str, edit: dict[str, Any]) -> dict[str, Any]:
    sdir = config.song_dir(song_id)
    if not (sdir / "analysis" / "sheetsage.json").exists():
        raise HTTPException(status_code=404, detail="Base transcription not found for this song")
    epath = sdir / "edits" / "edits.jsonl"
    epath.parent.mkdir(parents=True, exist_ok=True)
    edit["ts"] = int(time.time())
    with epath.open("a", encoding="utf-8") as f:
        f.write(json.dumps(edit, ensure_ascii=False) + "\n")
    return process_score_stage(song_id)


@router.patch("/songs/{song_id}/beats")
def patch_beats(song_id: str, body: BeatsEditRequest) -> dict[str, Any]:
    edit: dict[str, Any] = {"type": "beats"}
    if body.beats is not None:
        edit["beats"] = body.beats
    if body.downbeats is not None:
        edit["downbeats"] = body.downbeats
    if body.offsetSec is not None:
        edit["offsetSec"] = body.offsetSec
    return _append_edit_and_reprocess(song_id, edit)


@router.patch("/songs/{song_id}/melody")
def patch_melody(song_id: str, body: MelodyEditRequest) -> dict[str, Any]:
    return _append_edit_and_reprocess(song_id, {"type": "melody_patch", "patches": body.patches})
