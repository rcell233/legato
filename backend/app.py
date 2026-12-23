"""FastAPI application entrypoint for Score Library ("Legato")."""
from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.gzip import GZipMiddleware

from backend import auth, config, db, media
from backend.jobs import JobBroadcaster, JobScheduler
from backend.library import scan_library
from backend.routes import practice, segments, songs, system

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("score-library")


@asynccontextmanager
async def lifespan(app: FastAPI):
    db.init_db()
    # If library DB is completely empty on first startup, perform an initial scan + precomputed import
    with db.connect() as conn:
        cnt = conn.execute("SELECT COUNT(*) AS c FROM song").fetchone()["c"]
    if cnt == 0 and config.MUSIC_DIR.exists():
        logger.info("Empty library DB on boot; scanning %s ...", config.MUSIC_DIR)
        try:
            res = scan_library(enqueue=True, include_full=True, import_runs=True, recursive=True)
            logger.info("Initial scan complete: %s", res)
        except Exception as exc:
            logger.warning("Initial scan failed: %s", exc)

    broadcaster = JobBroadcaster()
    broadcaster.set_loop(asyncio.get_running_loop())
    scheduler = JobScheduler(broadcaster=broadcaster)
    app.state.broadcaster = broadcaster
    app.state.scheduler = scheduler
    scheduler.start()
    try:
        yield
    finally:
        scheduler.stop()


app = FastAPI(
    title="Score Library (Legato) API",
    version="1.0.0",
    lifespan=lifespan,
)

class _ApiGZipMiddleware:
    """Apply GZip compression to API JSON/XML responses while bypassing /media/ binary & Range streams."""

    def __init__(self, app, minimum_size: int = 512) -> None:
        self.app = app
        self.gzip = GZipMiddleware(app, minimum_size=minimum_size)

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] == "http" and not scope.get("path", "").startswith("/media/"):
            await self.gzip(scope, receive, send)
            return
        await self.app(scope, receive, send)


app.add_middleware(_ApiGZipMiddleware, minimum_size=512)
access = auth.install(app)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[] if access.enabled else [
        "http://localhost:5288",
        "http://127.0.0.1:5288",
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "*",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["Content-Range", "Accept-Ranges", "Content-Length", "X-Midi-Source"],
)

app.include_router(songs.router)
app.include_router(segments.router)
app.include_router(practice.router)
app.include_router(system.router)
app.include_router(media.router)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("backend.app:app", host=config.HOST, port=config.PORT, reload=False)
