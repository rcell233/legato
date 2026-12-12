"""Segment search, length-mode filtering, server-side pagination, and instrument-aware range fit (docs/05)."""
from __future__ import annotations

import json
import math
from typing import Any

from fastapi import APIRouter, Query

from backend import db
from backend.analysis.theory import best_transpose_for_instrument, fit_instrument, inst_by_id
from backend.library import COMPLETE_SONG_SQL_ALIAS_S
from backend.practice import _song_dto_minimal

router = APIRouter(prefix="/api", tags=["segments"])

VALID_LENGTH_MODES = ("all", "short", "standard", "long")
VALID_SORTS = ("recommended", "diff_asc", "diff_desc", "bars_desc", "nps_asc")

_SELECT_COLS = """
    seg.*, s.file_name, s.rel_path, s.title, s.artist, s.album, s.ext, s.size_bytes,
    s.has_lyrics, s.has_cover, s.genre, s.bpm AS song_bpm, s.key_name AS song_key,
    s.duration, s.difficulty AS song_diff, s.best_key_difficulty, s.best_key_offset,
    s.melody_source AS song_melody, s.status, s.has_score, s.has_stems, s.has_midi,
    s.has_mix, s.progress, s.stage, s.error_msg, s.instrument AS song_inst, s.hue,
    s.in_repertoire, s.repertoire_status, s.repertoire_added_at
"""


def _escape_like(s: str) -> str:
    return s.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _py_lower(val: Any) -> str:
    return str(val).lower() if val is not None else ""


def _row_to_segment_dto(
    r: Any,
    instrument: str,
    allow_transpose: bool,
    precomputed_fit: tuple[bool, list[int], str] | None = None,
) -> dict[str, Any]:
    label = str(r["label"])
    kind = str(r["kind"])
    bar_start = int(r["bar_start"])
    bar_end = int(r["bar_end"])
    bars_cnt = int(r["bars"] or max(0, bar_end - bar_start))
    note_count = int(r["note_count"] or 0)
    coverage = float(r["melody_coverage"] or 0.0)
    avg_conf = float(r["avg_confidence"] if r["avg_confidence"] is not None else (r["confidence"] or 0.8))
    seg_source = r["melody_source"] or "mixed"
    bpm = round(float(r["bpm_median"] or r["song_bpm"] or 120))
    diff = int(r["difficulty"] or 5)
    t_start = round(float(r["t_start"]), 3)
    t_end = round(float(r["t_end"]), 3)
    duration_sec = round(max(0.0, t_end - t_start), 1)

    low = int(r["pitch_min"] or 60)
    high = int(r["pitch_max"] or 72)

    if precomputed_fit is not None:
        is_fit, pitches, inst_id = precomputed_fit
    else:
        target_inst_id = r["song_inst"] if instrument == "auto" else instrument
        inst = inst_by_id(target_inst_id or "alto")
        inst_id = inst.id
        pitches = [low, (low + high) // 2, high]
        fit_res = fit_instrument(pitches, inst, extra_semitones=0)
        is_fit = fit_res.out_of_range == 0.0

    rec_transpose = 0
    if allow_transpose and not is_fit:
        rec_transpose, _, _ = best_transpose_for_instrument(pitches, r["key_name"] or "C", inst_id)

    seg_tags: list[str] = json.loads(r["tags_json"] or "[]")
    feats: dict[str, Any] = {}
    try:
        raw_feats = r["features_json"]
        if raw_feats:
            feats = json.loads(raw_feats)
    except Exception:
        feats = {}

    notes_per_sec = round(float(r["notes_per_sec"] or feats.get("notesPerSec", 0.0) or 0.0), 2)
    peak_nps = round(float(feats.get("peakNotesPerSec", notes_per_sec) or notes_per_sec), 2)
    eff_nps = round(float(feats.get("effectiveNps", notes_per_sec) or notes_per_sec), 2)

    song_dto = _song_dto_minimal(
        {
            "id": r["song_id"],
            "file_name": r["file_name"],
            "rel_path": r["rel_path"],
            "title": r["title"],
            "artist": r["artist"],
            "album": r["album"],
            "ext": r["ext"],
            "size_bytes": r["size_bytes"],
            "has_lyrics": r["has_lyrics"],
            "has_cover": r["has_cover"],
            "genre": r["genre"],
            "bpm": r["song_bpm"],
            "key_name": r["song_key"],
            "duration": r["duration"],
            "difficulty": r["song_diff"],
            "best_key_difficulty": r["best_key_difficulty"],
            "best_key_offset": r["best_key_offset"],
            "melody_source": r["song_melody"],
            "status": r["status"],
            "has_score": r["has_score"],
            "has_stems": r["has_stems"],
            "has_midi": r["has_midi"],
            "has_mix": r["has_mix"],
            "progress": r["progress"],
            "stage": r["stage"],
            "error_msg": r["error_msg"],
            "instrument": r["song_inst"],
            "hue": r["hue"],
            "in_repertoire": r["in_repertoire"],
            "repertoire_status": r["repertoire_status"],
            "repertoire_added_at": r["repertoire_added_at"],
        }
    )

    return {
        "id": r["id"],
        "songId": r["song_id"],
        "song": song_dto,
        "level": r["level"],
        "label": label,
        "kind": kind,
        "bar0": bar_start,
        "bar1": bar_end,
        "bars": [bar_start + 1, max(bar_start + 1, bar_end)],
        "barCount": bars_cnt,
        "tStart": t_start,
        "tEnd": t_end,
        "durationSec": duration_sec,
        "bpm": bpm,
        "difficulty": diff,
        "notesPerSec": notes_per_sec,
        "peakNotesPerSec": peak_nps,
        "effectiveNps": eff_nps,
        "source": "vocal" if seg_source == "vocal" else "inst" if seg_source == "inst" else "mixed",
        "radar": json.loads(r["radar_json"] or "[0.5,0.5,0.5,0.5,0.5,0.5]"),
        "tags": seg_tags,
        "low": low,
        "high": high,
        "breath": round(float(r["longest_breath_sec"] or 0.0), 1),
        "confidence": round(float(r["confidence"] or 0.8), 2),
        "noteCount": note_count,
        "coverage": round(coverage, 3),
        "avgConfidence": round(avg_conf, 3),
        "fit": is_fit,
        "recommendedTranspose": rec_transpose,
        "previewNotes": json.loads(r["preview_notes_json"] or "[]"),
    }


@router.get("/segments")
def list_segments(
    q: str = "",
    kinds: str = "",
    source: str = "all",
    bpmMin: int = 0,
    bpmMax: int = 300,
    dMin: int = 1,
    dMax: int = 10,
    tags: str = "",
    instrument: str = "auto",
    allowTranspose: bool = True,
    fitOnly: bool = False,
    level: str = "",
    lengthMode: str | None = None,
    sort: str = "recommended",
    curated: int = 1,
    page: int | None = Query(default=None, ge=1),
    pageSize: int = Query(default=24, ge=12, le=100),
    limit: int = Query(120, ge=1, le=500),
) -> dict[str, Any]:
    raw_page = page if isinstance(page, int) else None
    raw_page_size = pageSize if isinstance(pageSize, int) else 24
    raw_limit = limit if isinstance(limit, int) else 120
    is_paginated = raw_page is not None
    raw_lm = (lengthMode if lengthMode is not None else ("standard" if is_paginated else "all")).strip().lower()
    eff_length_mode = raw_lm if raw_lm in VALID_LENGTH_MODES else "standard"

    raw_sort = (sort or "recommended").strip().lower()
    eff_sort = raw_sort if raw_sort in VALID_SORTS else "recommended"

    kind_set = {k.strip().lower() for k in kinds.split(",") if k.strip()}
    tag_set = {t.strip() for t in tags.split(",") if t.strip()}
    ql = q.strip().lower()
    req_level = (level or "").strip().lower()

    eff_bars_expr = "CASE WHEN seg.bars > 0 THEN seg.bars ELSE MAX(0, seg.bar_end - seg.bar_start) END"

    where_clauses: list[str] = [COMPLETE_SONG_SQL_ALIAS_S]
    params: list[Any] = []

    # Level filter (explicit level overrides auto lengthMode mapping)
    if req_level and req_level not in ("auto", "all"):
        where_clauses.append("seg.level = ?")
        params.append(req_level)
        scope_where = f"{COMPLETE_SONG_SQL_ALIAS_S} AND seg.level = ?"
        scope_params: list[Any] = [req_level]
    elif req_level == "all":
        scope_where = COMPLETE_SONG_SQL_ALIAS_S
        scope_params = []
    else:
        if eff_length_mode == "short":
            where_clauses.append("seg.level = 'section'")
        else:
            where_clauses.append("seg.level IN ('section', 'combo')")
        scope_where = f"{COMPLETE_SONG_SQL_ALIAS_S} AND seg.level IN ('section', 'combo')"
        scope_params = []

    # Length mode bar range filter pushed to SQL
    if eff_length_mode == "short":
        where_clauses.append(f"({eff_bars_expr}) BETWEEN 4 AND 8")
    elif eff_length_mode == "standard":
        where_clauses.append(f"({eff_bars_expr}) BETWEEN 8 AND 16")
    elif eff_length_mode == "long":
        where_clauses.append(f"({eff_bars_expr}) BETWEEN 12 AND 32")

    # Curated quality gate pushed to SQL
    if curated:
        where_clauses.append(
            f"COALESCE(seg.note_count, 0) >= 8 "
            f"AND ({eff_bars_expr}) >= 4 "
            f"AND COALESCE(seg.melody_coverage, 0.0) >= 0.50 "
            f"AND COALESCE(seg.avg_confidence, seg.confidence, 0.8) >= 0.72"
        )
        if not ql and not kind_set:
            where_clauses.append("py_lower(seg.kind) NOT IN ('intro', 'outro')")

    # Melody source filter
    src_norm = (source or "all").strip().lower()
    if src_norm == "vocal":
        where_clauses.append("COALESCE(seg.melody_source, 'mixed') != 'inst'")
    elif src_norm == "inst":
        where_clauses.append("COALESCE(seg.melody_source, 'mixed') != 'vocal'")

    # BPM & difficulty range filters
    where_clauses.append("ROUND(COALESCE(NULLIF(seg.bpm_median, 0), NULLIF(s.bpm, 0), 120)) BETWEEN ? AND ?")
    params.extend([int(bpmMin), int(bpmMax)])

    where_clauses.append("COALESCE(seg.difficulty, 5) BETWEEN ? AND ?")
    params.extend([int(dMin), int(dMax)])

    # Section kind filter
    if kind_set:
        kind_parts: list[str] = []
        for k in sorted(kind_set):
            esc = _escape_like(k)
            sub = ["py_lower(seg.kind) = ?", "py_lower(seg.label) LIKE ? ESCAPE '\\'"]
            params.extend([k, f"{esc}%"])
            if k in ("pre-chorus", "pre"):
                sub.append("py_lower(seg.kind) = 'pre'")
            if k == "verse":
                sub.append("py_lower(seg.label) LIKE 'theme%'")
            kind_parts.append("(" + " OR ".join(sub) + ")")
        where_clauses.append("(" + " OR ".join(kind_parts) + ")")

    # Multi-token search filter
    if ql:
        for tok in ql.split():
            like_pat = f"%{_escape_like(tok)}%"
            where_clauses.append(
                "py_lower(s.title || ' ' || s.artist || ' ' || seg.label || ' ' || seg.kind || ' ' || COALESCE(s.genre, '')) "
                "LIKE ? ESCAPE '\\'"
            )
            params.append(like_pat)

    where_sql = "WHERE " + " AND ".join(where_clauses)

    # Sort clause
    kind_rank_sql = (
        "CASE seg.kind WHEN 'chorus' THEN 0 WHEN 'solo' THEN 1 WHEN 'bridge' THEN 2 "
        "WHEN 'pre' THEN 3 WHEN 'verse' THEN 4 ELSE 5 END"
    )
    if eff_sort == "diff_asc":
        order_sql = "ORDER BY seg.difficulty ASC, seg.notes_per_sec ASC, seg.id ASC"
    elif eff_sort == "diff_desc":
        order_sql = "ORDER BY seg.difficulty DESC, seg.notes_per_sec DESC, seg.id ASC"
    elif eff_sort == "bars_desc":
        order_sql = f"ORDER BY ({eff_bars_expr}) DESC, (seg.t_end - seg.t_start) DESC, seg.id ASC"
    elif eff_sort == "nps_asc":
        order_sql = "ORDER BY seg.notes_per_sec ASC, seg.difficulty ASC, seg.id ASC"
    else:
        if eff_length_mode == "long":
            order_sql = (
                f"ORDER BY CASE seg.level WHEN 'combo' THEN 0 ELSE 1 END ASC, "
                f"{kind_rank_sql} ASC, seg.melody_coverage DESC, seg.difficulty ASC, seg.id ASC"
            )
        else:
            order_sql = (
                f"ORDER BY {kind_rank_sql} ASC, "
                f"CASE WHEN ({eff_bars_expr}) >= 12 THEN 0 WHEN ({eff_bars_expr}) >= 8 THEN 1 ELSE 2 END ASC, "
                f"seg.difficulty ASC, seg.notes_per_sec ASC, seg.id ASC"
            )

    eff_page = int(raw_page) if is_paginated else 1
    eff_limit = int(raw_page_size) if is_paginated else int(raw_limit)
    offset = (eff_page - 1) * eff_limit if is_paginated else 0

    out: list[dict[str, Any]] = []
    with db.connect() as conn:
        conn.create_function("py_lower", 1, _py_lower, deterministic=True)
        total_ready = int(
            conn.execute(f"SELECT COUNT(*) AS c FROM song s WHERE {COMPLETE_SONG_SQL_ALIAS_S}").fetchone()["c"] or 0
        )
        total_segments = int(
            conn.execute(
                f"SELECT COUNT(*) AS c FROM segment seg JOIN song s ON s.id = seg.song_id WHERE {scope_where}",
                scope_params,
            ).fetchone()["c"]
            or 0
        )

        if not fitOnly and not tag_set:
            # Fast pure-SQL pagination path: count + fetch only the requested page slice
            filtered_total = int(
                conn.execute(
                    f"SELECT COUNT(*) AS c FROM segment seg JOIN song s ON s.id = seg.song_id {where_sql}",
                    params,
                ).fetchone()["c"]
                or 0
            )
            page_rows = conn.execute(
                f"SELECT {_SELECT_COLS} FROM segment seg JOIN song s ON s.id = seg.song_id {where_sql} {order_sql} LIMIT ? OFFSET ?",
                [*params, eff_limit, offset],
            ).fetchall()
            for r in page_rows:
                out.append(_row_to_segment_dto(r, instrument=instrument, allow_transpose=allowTranspose))
        else:
            # Streaming dynamic filter path for fitOnly / tag_set (still SQL pre-filtered & ordered)
            cursor = conn.execute(
                f"SELECT {_SELECT_COLS} FROM segment seg JOIN song s ON s.id = seg.song_id {where_sql} {order_sql}",
                params,
            )
            filtered_total = 0
            page_end = offset + eff_limit
            for r in cursor:
                if tag_set:
                    seg_tags = json.loads(r["tags_json"] or "[]")
                    if not tag_set.issubset(set(seg_tags)):
                        continue
                pre_fit: tuple[bool, list[int], str] | None = None
                if fitOnly:
                    target_inst_id = r["song_inst"] if instrument == "auto" else instrument
                    inst = inst_by_id(target_inst_id or "alto")
                    low = int(r["pitch_min"] or 60)
                    high = int(r["pitch_max"] or 72)
                    pitches = [low, (low + high) // 2, high]
                    fit_res = fit_instrument(pitches, inst, extra_semitones=0)
                    if fit_res.out_of_range != 0.0:
                        continue
                    pre_fit = (True, pitches, inst.id)

                if offset <= filtered_total < page_end:
                    out.append(
                        _row_to_segment_dto(
                            r,
                            instrument=instrument,
                            allow_transpose=allowTranspose,
                            precomputed_fit=pre_fit,
                        )
                    )
                filtered_total += 1

    if is_paginated:
        total_pages = max(1, math.ceil(filtered_total / eff_limit)) if filtered_total > 0 else 1
        resp_page_size = eff_limit
    else:
        total_pages = 1
        resp_page_size = max(1, len(out))

    return {
        "totalSongsReady": total_ready,
        "totalSegments": total_segments,
        "filteredTotal": filtered_total,
        "matched": len(out),
        "page": eff_page,
        "pageSize": resp_page_size,
        "totalPages": total_pages,
        "paginated": is_paginated,
        "lengthMode": eff_length_mode,
        "sort": eff_sort,
        "segments": out,
    }
