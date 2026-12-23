"""System endpoints: health, jobs queue, settings, device profiles, and WebSocket /ws/jobs."""
from __future__ import annotations

import hmac
import json
import time
import uuid
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from pydantic import BaseModel

from backend import config, db
from backend.gpu_client import verify_webhook_signature
from backend.library import COMPLETE_SONG_SQL

router = APIRouter(tags=["system"])


class DeviceProfileIn(BaseModel):
    id: str | None = None
    name: str
    midiDeviceName: str = ""
    inputTranspose: int = 0
    breathCC: str = "CC2"
    latencyMs: int = 38
    monitorSynth: bool = True
    monitorPatch: str = "Tenor Sax · Breath"
    isDefault: bool = False


def _device_row_to_dto(r) -> dict[str, Any]:
    return {
        "id": r["id"],
        "name": r["name"],
        "midiDeviceName": r["midi_device_name"] or "",
        "inputTranspose": int(r["input_transpose"]),
        "breathCC": r["breath_cc"],
        "latencyMs": int(r["latency_ms"]),
        "monitorSynth": bool(r["monitor_synth"]),
        "monitorPatch": r["monitor_patch"],
        "isDefault": bool(r["is_default"]),
        "updatedAt": int(r["updated_at"]),
    }


@router.get("/api/health")
def health(request: Request) -> dict[str, Any]:
    sched = getattr(request.app.state, "scheduler", None)
    with db.connect() as conn:
        total = conn.execute("SELECT COUNT(*) AS c FROM song").fetchone()["c"]
        score_ready = conn.execute("SELECT COUNT(*) AS c FROM song WHERE has_score = 1").fetchone()["c"]
        full_ready = conn.execute(f"SELECT COUNT(*) AS c FROM song WHERE {COMPLETE_SONG_SQL}").fetchone()["c"]
        queued = conn.execute("SELECT COUNT(*) AS c FROM job WHERE status = 'queued'").fetchone()["c"]
    gpu_mode = sched.gpu_mode if sched else config.resolve_gpu_mode()
    gpu_online = bool(sched and sched.gpu_online)
    gpu_detail = sched.gpu_detail if sched else None
    return {
        "ok": True,
        "songsTotal": total,
        "authEnabled": request.app.state.access.enabled,
        "scoreReady": score_ready,
        "fullReady": full_ready,
        "queuedJobs": queued,
        "workerAlive": bool(sched and sched.worker_alive),
        "gpuMode": gpu_mode,
        "gpuOnline": gpu_online,
        "gpuDetail": gpu_detail,
        "musicDir": str(config.MUSIC_DIR),
        "dataDir": str(config.DATA_DIR),
    }


@router.get("/api/jobs")
def get_jobs(request: Request, limit: int = Query(80, ge=1, le=500), offset: int = Query(0, ge=0),
             status: Literal["all", "active", "done", "failed", "cancelled"] = "all") -> dict[str, Any]:
    sched = getattr(request.app.state, "scheduler", None)
    if sched:
        return sched.list_jobs(limit=limit, offset=offset, status=status)
    return {
        "jobs": [],
        "running": [],
        "runningCount": 0,
        "queuedCount": 0,
        "workerAlive": False,
        "gpuMode": config.resolve_gpu_mode(),
        "gpuOnline": False,
        "gpuDetail": None,
    }


@router.post("/api/jobs/{job_id}/{action}")
def manage_job(request: Request, job_id: int, action: Literal["cancel", "prioritize", "retry"]) -> dict[str, Any]:
    try:
        return request.app.state.scheduler.manage_job(job_id, action)
    except KeyError:
        raise HTTPException(404, "找不到该任务")
    except ValueError as exc:
        raise HTTPException(409, str(exc))


@router.post("/api/internal/gpu-webhook")
async def gpu_webhook(request: Request) -> dict[str, Any]:
    """Optional webhook endpoint notified by remote GPU service on job completion."""
    raw_body = await request.body()
    if config.GPU_WEBHOOK_SECRET:
        sig = request.headers.get("X-Legato-Signature")
        if not verify_webhook_signature(raw_body, sig, config.GPU_WEBHOOK_SECRET):
            raise HTTPException(status_code=401, detail="Invalid webhook signature")
    elif config.GPU_API_KEY:
        auth = request.headers.get("Authorization", "")
        token = auth[7:].strip() if auth.lower().startswith("bearer ") else request.headers.get("X-API-Key", "").strip()
        if not token or not hmac.compare_digest(token, config.GPU_API_KEY):
            raise HTTPException(status_code=401, detail="Unauthorized webhook call")

    try:
        payload = json.loads(raw_body.decode("utf-8")) if raw_body else {}
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON payload")

    remote_job_id = str(payload.get("jobId") or "") if isinstance(payload, dict) else ""
    sched = getattr(request.app.state, "scheduler", None)
    if sched:
        sched.notify_remote_job(remote_job_id or None)
    return {"ok": True, "jobId": remote_job_id or None}


@router.get("/api/settings")
def get_settings() -> dict[str, Any]:
    with db.connect() as conn:
        return db.get_all_settings(conn)


@router.put("/api/settings")
def put_settings(patch: dict[str, Any]) -> dict[str, Any]:
    with db.connect() as conn:
        return db.update_settings(conn, patch)


@router.get("/api/devices")
def list_devices() -> dict[str, Any]:
    with db.connect() as conn:
        rows = conn.execute("SELECT * FROM device_profile ORDER BY is_default DESC, name ASC").fetchall()
    return {"devices": [_device_row_to_dto(r) for r in rows]}


@router.post("/api/devices")
def create_device(body: DeviceProfileIn) -> dict[str, Any]:
    dev_id = body.id or f"dev_{uuid.uuid4().hex[:8]}"
    now = int(time.time())
    with db.connect() as conn:
        if body.isDefault:
            conn.execute("UPDATE device_profile SET is_default = 0")
        conn.execute(
            """
            INSERT INTO device_profile (
                id, name, midi_device_name, input_transpose, breath_cc,
                latency_ms, monitor_synth, monitor_patch, is_default, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                dev_id,
                body.name,
                body.midiDeviceName,
                body.inputTranspose,
                body.breathCC,
                body.latencyMs,
                1 if body.monitorSynth else 0,
                body.monitorPatch,
                1 if body.isDefault else 0,
                now,
            ),
        )
        row = conn.execute("SELECT * FROM device_profile WHERE id = ?", (dev_id,)).fetchone()
    return _device_row_to_dto(row)


@router.put("/api/devices/{device_id}")
def update_device(device_id: str, body: DeviceProfileIn) -> dict[str, Any]:
    now = int(time.time())
    with db.connect() as conn:
        ex = conn.execute("SELECT id FROM device_profile WHERE id = ?", (device_id,)).fetchone()
        if not ex:
            raise HTTPException(status_code=404, detail="Device profile not found")
        if body.isDefault:
            conn.execute("UPDATE device_profile SET is_default = 0")
        conn.execute(
            """
            UPDATE device_profile SET
                name = ?, midi_device_name = ?, input_transpose = ?, breath_cc = ?,
                latency_ms = ?, monitor_synth = ?, monitor_patch = ?, is_default = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                body.name,
                body.midiDeviceName,
                body.inputTranspose,
                body.breathCC,
                body.latencyMs,
                1 if body.monitorSynth else 0,
                body.monitorPatch,
                1 if body.isDefault else 0,
                now,
                device_id,
            ),
        )
        row = conn.execute("SELECT * FROM device_profile WHERE id = ?", (device_id,)).fetchone()
    return _device_row_to_dto(row)


@router.delete("/api/devices/{device_id}")
def delete_device(device_id: str) -> dict[str, Any]:
    with db.connect() as conn:
        cur = conn.execute("DELETE FROM device_profile WHERE id = ?", (device_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Device profile not found")
    return {"deleted": device_id}


@router.websocket("/ws/jobs")
async def ws_jobs(ws: WebSocket) -> None:
    broadcaster = ws.app.state.broadcaster
    sched = ws.app.state.scheduler
    await broadcaster.connect(ws)
    try:
        # Send immediate snapshot on connect
        snap = sched.list_jobs(limit=50) if sched else {"jobs": [], "running": [], "queuedCount": 0, "workerAlive": False}
        await ws.send_json({"type": "snapshot", **snap})
        while True:
            # Keep connection alive; accept optional ping/refresh messages
            msg = await ws.receive_text()
            if msg.strip().lower() in ("ping", "refresh"):
                snap = sched.list_jobs(limit=50) if sched else {"jobs": [], "running": [], "queuedCount": 0, "workerAlive": False}
                await ws.send_json({"type": "snapshot", **snap})
    except WebSocketDisconnect:
        broadcaster.disconnect(ws)
    except Exception:
        broadcaster.disconnect(ws)
