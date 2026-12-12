"""Practice session recording, report analytics, repertoire progress, and Today dashboard endpoints."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel

from backend.practice import (
    delete_session,
    get_repertoire,
    get_session_report,
    get_song_progress,
    get_today,
    list_sessions,
    record_session,
)

router = APIRouter(prefix="/api", tags=["practice"])


class SessionNoteIn(BaseModel):
    noteId: str | None = None
    id: str | None = None
    bar: int = 0
    beatPos: float = 0.0
    expectedPitch: int | None = None
    playedPitch: int | None = None
    result: str = "hit"
    deltaMs: float = 0.0
    holdRatio: float = 1.0


class CreateSessionRequest(BaseModel):
    id: str | None = None
    songId: str
    startedAt: int | None = None
    endedAt: int | None = None
    durationSec: int = 60
    barStart: int = 0
    barEnd: int = 0
    sectionLabel: str | None = None
    tempoPct: int = 100
    instrument: str = "alto"
    keyOffset: int = 0
    source: str = "backing"
    mode: str = "follow"
    strictness: str = "standard"
    guideVolume: int = 35
    scoreVisible: bool = True
    completed: bool = True
    isAcoustic: bool = False
    accuracy: float | None = None
    hit: int = 0
    early: int = 0
    late: int = 0
    wrong: int = 0
    miss: int = 0
    meanDevMs: float | None = None
    stdDevMs: float | None = None
    maxCombo: int = 0
    holdPct: float = 92.0
    stats: dict[str, Any] | None = None
    notes: list[SessionNoteIn] = []


@router.get("/sessions")
def get_sessions_list(
    songId: str | None = None,
    limit: int = Query(100, ge=1, le=500),
) -> dict[str, Any]:
    return list_sessions(song_id=songId, limit=limit)


@router.post("/sessions")
def create_session(body: CreateSessionRequest) -> dict[str, Any]:
    try:
        return record_session(body.model_dump())
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@router.get("/sessions/{session_id}")
def get_session(session_id: str) -> dict[str, Any]:
    rep = get_session_report(session_id)
    if not rep:
        raise HTTPException(status_code=404, detail="Session not found")
    return rep


@router.delete("/sessions/{session_id}")
def remove_session(session_id: str) -> dict[str, Any]:
    try:
        return delete_session(session_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@router.get("/repertoire")
def list_repertoire() -> dict[str, Any]:
    return get_repertoire()


@router.get("/repertoire/{song_id}")
def get_repertoire_song(song_id: str) -> dict[str, Any]:
    prog = get_song_progress(song_id, include_unpracticed=True)
    if not prog:
        return {"practiced": False, "songId": song_id, "progress": None}
    if prog["sessions"] == 0:
        return {
            "practiced": False,
            "songId": song_id,
            "inRepertoire": prog["inRepertoire"],
            "repertoireStatus": prog["repertoireStatus"],
            "progress": prog if prog["inRepertoire"] else None,
        }
    return {"practiced": True, "songId": song_id, "progress": prog, **prog}


@router.get("/today")
def today_dashboard() -> dict[str, Any]:
    return get_today()
