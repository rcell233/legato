"""Music library scanner, metadata/cover extractor, upload handler, and precomputed run importer."""
from __future__ import annotations

import hashlib
import logging
import os
import re
import shutil
import stat
import time
from pathlib import Path
from typing import Any

from mutagen import File as MutagenFile

from backend import config, db
from backend.analysis.mix import ensure_local_original_mp3, revalidate_nfs_path
from backend.analysis.pipeline import process_full_stage, process_score_stage
from backend.media import ensure_cover_thumbnails

logger = logging.getLogger(__name__)

_SCAN_BATCH_SIZE = 50
_IGNORED_DIRS_LOWER = {d.lower() for d in config.IGNORED_SCAN_DIRS}


def _deterministic_hue(seed: str) -> int:
    h = 2166136261
    for ch in seed:
        h ^= ord(ch)
        h = (h * 16777619) & 0xFFFFFFFF
    return h % 360


def make_hash_song_id(rel_path: str) -> str:
    digest = hashlib.sha1(rel_path.encode("utf-8", errors="surrogatepass")).hexdigest()[:10]
    return f"s_{digest}"


def make_song_id(stem: str, rel_path: str) -> str:
    if stem in config.KNOWN_DEMO_IDS:
        return config.KNOWN_DEMO_IDS[stem]
    return make_hash_song_id(rel_path)


def fast_audio_hash(path: Path, size_bytes: int | None = None) -> str:
    """Fast content fingerprint (size + first 64KB + last 64KB) suitable for NAS audio files."""
    h = hashlib.sha256()
    try:
        fsize = size_bytes if size_bytes is not None else path.stat().st_size
    except OSError:
        fsize = 0
    h.update(str(fsize).encode("ascii"))
    try:
        with path.open("rb") as f:
            h.update(f.read(65536))
            if fsize > 131072:
                f.seek(-65536, 2)
                h.update(f.read(65536))
    except OSError:
        h.update(path.name.encode("utf-8", errors="surrogatepass"))
    return h.hexdigest()[:32]


def infer_genre(artist: str, title: str, tag_genre: str = "") -> str:
    if tag_genre:
        tg = tag_genre.strip()
        low_tg = tg.lower()
        if "jazz" in low_tg:
            return "Jazz"
        if "fusion" in low_tg:
            return "Fusion"
        if "piano" in low_tg or "classical" in low_tg:
            return "Piano"
        if any(k in low_tg for k in ("elec", "edm", "dubstep", "house", "trance")):
            return "Electronic"
        if any(k in low_tg for k in ("soundtrack", "ost", "score")):
            return "Soundtrack"
        if any(k in low_tg for k in ("anime", "j-pop", "jpop")):
            return "Anime / J-Pop"
    a = f"{artist} {title}".lower()
    if re.search(r"miles davis|coltrane|bill evans|chet|jazz", a):
        return "Jazz"
    if re.search(r"t-square|casiopea|fusion|dimension", a):
        return "Fusion"
    if re.search(r"animenz|钢琴|piano", a):
        return "Piano"
    if re.search(r"remix|deadmau5|krewella|flip|original mix|rezz|cargo|vinai|bro safari", a):
        return "Electronic"
    if re.search(r"scott bradley|tom and jerry|ost|soundtrack", a):
        return "Soundtrack"
    if re.search(r"[\u3040-\u30ff]", a) or re.search(
        r"supercell|egoist|fhána|radwimps|坂本|茅原|平野|kalafina|claris|lisa|yoasobi|aimer|sawano", a
    ):
        return "Anime / J-Pop"
    if re.search(r"[\u4e00-\u9fa5]", a):
        return "C-Pop"
    return "Pop"


def _parse_filename(stem: str) -> tuple[str, str]:
    if " - " in stem:
        artist, title = stem.split(" - ", 1)
        artist = artist.strip()
        title = title.strip()
        if title:
            return title, artist or "未知艺人"
        return artist.rstrip(" -") or stem, "未知艺人"
    return stem.strip(), "未知艺人"


def _extract_tags_and_cover(audio_path: Path, cover_out: Path) -> dict[str, Any]:
    title_fn, artist_fn = _parse_filename(audio_path.stem)
    meta: dict[str, Any] = {
        "title": title_fn,
        "artist": artist_fn,
        "album": "",
        "duration": 0.0,
        "genre": "",
        "has_cover": False,
    }
    try:
        mf = MutagenFile(str(audio_path))
        if mf is None:
            return meta
        if getattr(mf, "info", None) and getattr(mf.info, "length", None):
            meta["duration"] = round(float(mf.info.length), 2)

        tags = getattr(mf, "tags", None)
        if tags:
            def _get_first(keys: tuple[str, ...]) -> str:
                for k in keys:
                    if k in tags:
                        v = tags[k]
                        if isinstance(v, list) and v:
                            return str(v[0]).strip()
                        if hasattr(v, "text") and v.text:
                            return str(v.text[0]).strip()
                        return str(v).strip()
                return ""

            t_tag = _get_first(("title", "TITLE", "TIT2", "\xa9nam"))
            a_tag = _get_first(("artist", "ARTIST", "TPE1", "\xa9ART"))
            alb_tag = _get_first(("album", "ALBUM", "TALB", "\xa9alb"))
            g_tag = _get_first(("genre", "GENRE", "TCON", "\xa9gen"))
            if t_tag:
                meta["title"] = t_tag
            if a_tag:
                meta["artist"] = a_tag
            if alb_tag:
                meta["album"] = alb_tag
            if g_tag:
                meta["genre"] = g_tag

            # Extract embedded cover art once if not already cached
            if not cover_out.exists():
                pic_bytes: bytes | None = None
                # FLAC pictures
                pics = getattr(mf, "pictures", None)
                if pics:
                    pic_bytes = pics[0].data
                # ID3 APIC
                if pic_bytes is None and hasattr(tags, "getall"):
                    apics = tags.getall("APIC")
                    if apics:
                        pic_bytes = apics[0].data
                # MP4 covr
                if pic_bytes is None and "covr" in tags and tags["covr"]:
                    pic_bytes = bytes(tags["covr"][0])
                if pic_bytes:
                    cover_out.parent.mkdir(parents=True, exist_ok=True)
                    cover_out.write_bytes(pic_bytes)
                    meta["has_cover"] = True
                    try:
                        ensure_cover_thumbnails(cover_out.parent)
                    except Exception as exc:
                        logger.debug("Cover thumbnail generation failed for %s: %s", cover_out, exc)
            else:
                meta["has_cover"] = True
                try:
                    ensure_cover_thumbnails(cover_out.parent)
                except Exception as exc:
                    logger.debug("Cover thumbnail generation failed for %s: %s", cover_out, exc)
    except Exception as exc:
        logger.debug("Tag parse failed for %s: %s", audio_path.name, exc)
    return meta


def _find_lrc(audio_path: Path) -> Path | None:
    for suffix in (".lrc", ".LRC"):
        try:
            cand = audio_path.with_suffix(suffix)
            if cand.exists() and cand.is_file():
                return cand
        except OSError:
            continue
    return None


COMPLETE_SONG_SQL = "(status = 'full_ready' AND has_score = 1 AND has_mix = 1 AND has_midi = 1)"
COMPLETE_SONG_SQL_ALIAS_S = "(s.status = 'full_ready' AND s.has_score = 1 AND s.has_mix = 1 AND s.has_midi = 1)"


def is_song_complete(row: dict[str, Any] | Any) -> bool:
    """Strict single-unit completion check: score + separated lead/backing mix + multi-track MIDI."""
    return (
        str(row["status"] or "") == "full_ready"
        and bool(row["has_score"])
        and bool(row["has_mix"])
        and bool(row["has_midi"])
    )


def get_song_counts(conn) -> dict[str, int]:
    """Aggregate global song status counts in a single SQL pass.

    Strict invariant: ONLY fully processed songs (score + stems + mix + midi) count as `ready`.
    Any half-processed song (e.g. legacy `score_ready`) counts as `queued` until completed.
    """
    row = conn.execute(
        f"""
        SELECT
            COUNT(*) AS total,
            COALESCE(SUM(CASE WHEN {COMPLETE_SONG_SQL} THEN 1 ELSE 0 END), 0) AS ready,
            COALESCE(SUM(CASE WHEN has_score = 1 THEN 1 ELSE 0 END), 0) AS score_ready,
            COALESCE(SUM(CASE WHEN {COMPLETE_SONG_SQL} THEN 1 ELSE 0 END), 0) AS full_ready,
            COALESCE(SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END), 0) AS processing,
            COALESCE(SUM(CASE WHEN status NOT IN ('failed','cancelled','processing') AND NOT {COMPLETE_SONG_SQL} THEN 1 ELSE 0 END), 0) AS queued,
            COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed
        FROM song
        """
    ).fetchone()
    return {
        "total": int(row["total"] or 0),
        "ready": int(row["ready"] or 0),
        "scoreReady": int(row["score_ready"] or 0),
        "fullReady": int(row["full_ready"] or 0),
        "processing": int(row["processing"] or 0),
        "queued": int(row["queued"] or 0),
        "failed": int(row["failed"] or 0),
    }


def _enqueue_job_with_flag(
    conn,
    song_id: str,
    stage: str = "full_pipeline",
    priority: int = 0,
) -> tuple[int, bool]:
    """Queue a unified job if no queued/running job exists for this song; returns (job_id, created_new).

    All stages normalize to `full_pipeline` so transcription and stem separation are strictly atomic.
    """
    norm_stage = "full_pipeline"
    row = conn.execute(
        """
        SELECT id, stage, status FROM job
        WHERE song_id = ? AND status IN ('queued', 'running')
        ORDER BY CASE status WHEN 'running' THEN 0 ELSE 1 END, id ASC
        LIMIT 1
        """,
        (song_id,),
    ).fetchone()
    if row:
        if row["status"] == "queued" and row["stage"] != norm_stage:
            conn.execute("UPDATE job SET stage = ? WHERE id = ?", (norm_stage, row["id"]))
        if priority > 0:
            conn.execute("UPDATE job SET priority = MAX(priority, ?) WHERE id = ?", (priority, row["id"]))
        return int(row["id"]), False
    now = int(time.time())
    conn.execute(
        "UPDATE song SET status='queued', stage=NULL, progress=0, error_msg=NULL WHERE id=? AND status='cancelled'",
        (song_id,),
    )
    cur = conn.execute(
        "INSERT INTO job (song_id, stage, status, priority, progress, created_at) VALUES (?, ?, 'queued', ?, 0, ?)",
        (song_id, norm_stage, priority, now),
    )
    return int(cur.lastrowid), True


def enqueue_job_if_needed(
    conn,
    song_id: str,
    stage: str = "full_pipeline",
    priority: int = 0,
) -> int | None:
    """Queue a unified job if no queued/running job for `song_id` already exists."""
    job_id, _ = _enqueue_job_with_flag(conn, song_id, stage, priority=priority)
    return job_id


def normalize_and_enqueue_incomplete_songs(
    db_path: Path | None = None,
    requeue_failed: bool = False,
) -> tuple[int, int]:
    """Enforce the strict unified invariant across the entire library DB.

    Any song missing any of (has_score, has_stems, has_mix, has_midi) is:
    - Normalized from legacy `score_ready` (or partial `full_ready`) back to `queued`
    - Enqueued for unified `full_pipeline` execution so transcription + stem separation run as one unit.
    Returns `(queued_new_jobs, requeued_failed_songs)`.
    """
    target_db = db_path or config.db_path()
    now_ts = int(time.time())
    queued = 0
    requeued_failed = 0
    with db.connect(target_db) as conn:
        # Upgrade any legacy queued split-stage jobs to unified full_pipeline
        conn.execute(
            "UPDATE job SET stage = 'full_pipeline' WHERE status = 'queued' AND stage IN ('score_fast', 'full_stems')"
        )
        rows = conn.execute(
            "SELECT id, has_score, has_stems, has_mix, has_midi, status, in_repertoire FROM song"
        ).fetchall()
        for r in rows:
            if is_song_complete(r):
                continue
            sid = str(r["id"])
            cur_status = str(r["status"] or "")
            if cur_status == "cancelled" or (cur_status == "failed" and not requeue_failed):
                continue
            prio = 50 if sid in config.KNOWN_DEMO_IDS.values() else (5 if r["in_repertoire"] else 0)
            if cur_status == "failed":
                conn.execute(
                    "UPDATE song SET status = 'queued', stage = NULL, progress = 0, error_msg = NULL, updated_at = ? WHERE id = ?",
                    (now_ts, sid),
                )
                requeued_failed += 1
            elif cur_status not in ("queued", "processing"):
                # Strictly forbid half-processed 'score_ready' or partial 'full_ready'
                conn.execute(
                    """
                    UPDATE song SET
                        status = 'queued',
                        stage = CASE WHEN has_score = 1 THEN '待分离伴奏' ELSE NULL END,
                        progress = CASE WHEN has_score = 1 THEN 40 ELSE 0 END,
                        error_msg = NULL,
                        updated_at = ?
                    WHERE id = ?
                    """,
                    (now_ts, sid),
                )
            _, is_new = _enqueue_job_with_flag(conn, sid, "full_pipeline", priority=prio)
            if is_new:
                queued += 1
    return queued, requeued_failed


def _find_featured_audio(stem: str) -> Path | None:
    search_dirs: list[Path] = [config.MUSIC_DIR, *config.EXTRA_AUDIO_SEARCH_DIRS]
    exts = sorted(config.AUDIO_EXTS)
    for d in search_dirs:
        try:
            if not d.exists() or not d.is_dir():
                continue
        except OSError:
            continue
        for ext in exts:
            for sfx in (ext, ext.upper()):
                cand = d / f"{stem}{sfx}"
                try:
                    if cand.exists() and cand.is_file():
                        return cand
                except OSError:
                    continue
    return None


def import_precomputed_runs(
    runs_dir: Path | None = None,
    data_dir: Path | None = None,
    db_file: Path | None = None,
) -> list[str]:
    """Import existing SheetSage + tsumugi MIDI artifacts from precomputed runs to avoid redundant GPU work."""
    rdir_raw = runs_dir if runs_dir is not None else config.PRECOMPUTED_RUNS_DIR
    root = data_dir or config.DATA_DIR
    db_path = db_file or config.db_path(root)
    imported: list[str] = []
    if not rdir_raw:
        return imported
    rdir = Path(rdir_raw)
    try:
        if not rdir.exists() or not rdir.is_dir():
            return imported
        subdirs = sorted(rdir.iterdir())
    except OSError:
        return imported

    with db.connect(db_path) as conn:
        rows = conn.execute("SELECT id, file_name, has_score, has_midi FROM song").fetchall()
    by_stem = {Path(r["file_name"]).stem: dict(r) for r in rows}

    for sub in subdirs:
        try:
            if not sub.is_dir():
                continue
        except OSError:
            continue
        stem = sub.name
        song = by_stem.get(stem)
        if not song:
            # Register featured precomputed run if its audio exists in configured search directories
            audio_path = _find_featured_audio(stem)
            if not audio_path:
                continue
            try:
                st = audio_path.stat()
            except OSError:
                continue
            rel_path = (
                audio_path.relative_to(config.MUSIC_DIR).as_posix()
                if str(audio_path).startswith(str(config.MUSIC_DIR))
                else f"featured/{audio_path.name}"
            )
            song_id = make_song_id(stem, rel_path)
            lrc = _find_lrc(audio_path)
            cover_path = config.song_dir(song_id, root) / "cover.jpg"
            tags = _extract_tags_and_cover(audio_path, cover_path)
            genre = infer_genre(tags["artist"], tags["title"], tags.get("genre", ""))
            now = int(time.time())
            with db.connect(db_path) as conn:
                conn.execute(
                    """
                    INSERT OR IGNORE INTO song (
                        id, rel_path, audio_path, lrc_path, file_name, ext, size_bytes, audio_hash,
                        title, artist, album, duration, has_lyrics, has_cover, genre,
                        status, hue, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
                    """,
                    (
                        song_id,
                        rel_path,
                        str(audio_path),
                        str(lrc) if lrc else None,
                        audio_path.name,
                        audio_path.suffix.lstrip(".").lower(),
                        st.st_size,
                        fast_audio_hash(audio_path, size_bytes=st.st_size),
                        tags["title"],
                        tags["artist"],
                        tags["album"],
                        tags["duration"],
                        1 if lrc else 0,
                        1 if tags["has_cover"] else 0,
                        genre,
                        _deterministic_hue(stem),
                        now,
                        now,
                    ),
                )
            song = {"id": song_id, "file_name": audio_path.name, "has_score": 0, "has_midi": 0}
        song_id = song["id"]
        sdir = config.song_dir(song_id, root)
        (sdir / "analysis").mkdir(parents=True, exist_ok=True)

        ss_src = sub / f"{stem}.sheetsage.json"
        mid_src = sub / "source.mid"
        ss_dst = sdir / "analysis" / "sheetsage.json"
        mid_dst = sdir / "analysis" / "tsumugi.mid"

        changed = False
        if ss_src.exists() and not ss_dst.exists():
            shutil.copy2(ss_src, ss_dst)
            changed = True
        if mid_src.exists() and not mid_dst.exists():
            shutil.copy2(mid_src, mid_dst)
            changed = True

        if changed or (ss_dst.exists() and not song["has_score"]):
            try:
                process_score_stage(song_id, data_dir=root, db_file=db_path)
                if mid_dst.exists():
                    process_full_stage(song_id, data_dir=root, db_file=db_path, strict=False)
                imported.append(song_id)
            except Exception as exc:
                logger.warning("Failed to import precomputed run for %s: %s", song_id, exc)
    return imported


def _stat_audio_with_retry(path: Path, retries: int = 2) -> os.stat_result | None:
    for attempt in range(max(1, retries)):
        try:
            return path.stat()
        except PermissionError:
            revalidate_nfs_path(path)
            if attempt + 1 < retries:
                time.sleep(0.1 * (attempt + 1))
        except OSError:
            return None
    return None


def _is_ignored_dir_name(name: str) -> bool:
    return name.startswith(".") or name in config.IGNORED_SCAN_DIRS or name.lower() in _IGNORED_DIRS_LOWER


def _discover_audio_files(
    mdir: Path,
    recursive: bool = True,
) -> tuple[list[tuple[Path, str, int]], bool, str | None, int]:
    """Discover audio files under `mdir` with symlink cycle protection and per-entry error isolation.

    Returns (items[(audio_path, rel_path, size_bytes)], mount_available, mount_error, skipped_errors).
    """
    skipped_errors = 0
    try:
        if not mdir.exists() or not mdir.is_dir():
            return [], False, f"Music directory not found: {mdir}", 0
        with os.scandir(mdir) as probe:
            next(probe, None)
    except PermissionError as exc:
        revalidate_nfs_path(mdir)
        try:
            with os.scandir(mdir) as probe:
                next(probe, None)
        except OSError as exc2:
            logger.warning("Music directory unavailable (%s): %s", mdir, exc2)
            return [], False, f"{type(exc2).__name__}: {exc2}", 0
    except OSError as exc:
        logger.warning("Music directory unavailable (%s): %s", mdir, exc)
        return [], False, f"{type(exc).__name__}: {exc}", 0

    found: list[tuple[Path, str, int]] = []

    if not recursive:
        try:
            with os.scandir(mdir) as it:
                entries = sorted(list(it), key=lambda e: e.name)
        except OSError as exc:
            logger.warning("Failed to list %s: %s", mdir, exc)
            return [], False, f"{type(exc).__name__}: {exc}", 0

        for entry in entries:
            name = entry.name
            if name.startswith("."):
                continue
            ext = Path(name).suffix.lower()
            if ext not in config.AUDIO_EXTS:
                continue
            fp = mdir / name
            st = _stat_audio_with_retry(fp)
            if st is None or not stat.S_ISREG(st.st_mode) or st.st_size <= 0:
                skipped_errors += 1
                continue
            found.append((fp, name, int(st.st_size)))
        return found, True, None, skipped_errors

    visited_dirs: set[tuple[int, int]] = set()

    def _on_walk_err(err: OSError) -> None:
        nonlocal skipped_errors
        skipped_errors += 1
        logger.warning("Directory walk error while scanning %s: %s", mdir, err)

    for dirpath, dirnames, filenames in os.walk(mdir, topdown=True, followlinks=True, onerror=_on_walk_err):
        dir_p = Path(dirpath)
        st_dir = _stat_audio_with_retry(dir_p)
        if st_dir is not None and (st_dir.st_dev, st_dir.st_ino) != (0, 0):
            dev_ino = (st_dir.st_dev, st_dir.st_ino)
            if dev_ino in visited_dirs:
                dirnames[:] = []
                continue
            visited_dirs.add(dev_ino)

        dirnames[:] = [d for d in sorted(dirnames) if not _is_ignored_dir_name(d)]

        for fn in sorted(filenames):
            if fn.startswith("."):
                continue
            ext = Path(fn).suffix.lower()
            if ext not in config.AUDIO_EXTS:
                continue
            fp = dir_p / fn
            try:
                rel_parts = fp.relative_to(mdir).parts
            except ValueError:
                skipped_errors += 1
                continue
            if any(_is_ignored_dir_name(part) for part in rel_parts[:-1]):
                continue
            st = _stat_audio_with_retry(fp)
            if st is None or not stat.S_ISREG(st.st_mode) or st.st_size <= 0:
                skipped_errors += 1
                continue
            rel_posix = "/".join(rel_parts)
            found.append((fp, rel_posix, int(st.st_size)))

    found.sort(key=lambda item: item[1])
    return found, True, None, skipped_errors


def _resolve_scan_song_id(
    stem: str,
    rel_path: str,
    existing_by_rel: dict[str, dict[str, Any]],
    claimed_ids: set[str],
) -> str:
    """Resolve deterministic song_id without colliding across duplicate stems in subdirectories."""
    if rel_path in existing_by_rel:
        sid = str(existing_by_rel[rel_path]["id"])
        claimed_ids.add(sid)
        return sid
    demo_id = config.KNOWN_DEMO_IDS.get(stem)
    if demo_id and demo_id not in claimed_ids:
        claimed_ids.add(demo_id)
        return demo_id
    sid = make_hash_song_id(rel_path)
    if sid in claimed_ids:
        digest_full = hashlib.sha1(rel_path.encode("utf-8", errors="surrogatepass")).hexdigest()[:16]
        sid = f"s_{digest_full}"
    claimed_ids.add(sid)
    return sid


def scan_library(
    music_dir: Path | None = None,
    data_dir: Path | None = None,
    db_file: Path | None = None,
    enqueue: bool = True,
    include_full: bool = True,
    import_runs: bool = True,
    recursive: bool = True,
    requeue_failed: bool = True,
    full_rescan: bool = False,
) -> dict[str, Any]:
    """Scan NAS music directory recursively, register audio files in SQLite in safe batches, and queue jobs."""
    mdir = music_dir or config.MUSIC_DIR
    root = data_dir or config.DATA_DIR
    db_path = db_file or config.db_path(root)
    db.init_db(db_path)

    discovered = 0
    added = 0
    updated = 0
    queued = 0
    requeued_failed = 0

    audio_items, mount_available, mount_error, skipped_errors = _discover_audio_files(mdir, recursive=recursive)

    if audio_items:
        with db.connect(db_path) as conn:
            raw_existing = [
                dict(r)
                for r in conn.execute(
                    "SELECT id, rel_path, audio_path, lrc_path, size_bytes, has_lyrics, has_cover, has_score FROM song"
                ).fetchall()
            ]
        existing_by_id = {r["id"]: r for r in raw_existing}
        existing_by_rel = {r["rel_path"]: r for r in raw_existing}
        # Reserve IDs already bound to real (non-featured-placeholder) paths so duplicate demo stems don't overwrite them
        claimed_ids: set[str] = {
            r["id"] for r in raw_existing if not str(r.get("rel_path") or "").startswith("featured/")
        }
        seen_rel_paths: set[str] = set()

        fast_updates: list[tuple[str | None, int, int, str]] = []
        full_upserts: list[tuple[str, tuple[Any, ...]]] = []

        def _flush_batches() -> None:
            nonlocal fast_updates, full_upserts
            if not fast_updates and not full_upserts:
                return
            with db.connect(db_path) as conn:
                if fast_updates:
                    conn.executemany(
                        "UPDATE song SET lrc_path = ?, has_lyrics = ?, has_cover = MAX(has_cover, ?) WHERE id = ?",
                        fast_updates,
                    )
                    fast_updates = []
                for kind, params in full_upserts:
                    if kind == "update":
                        conn.execute(
                            """
                            UPDATE song SET
                                rel_path = ?, audio_path = ?, lrc_path = ?, file_name = ?,
                                ext = ?, size_bytes = ?, audio_hash = ?,
                                title = ?, artist = ?, album = ?,
                                duration = CASE WHEN ? > 0 THEN ? ELSE duration END,
                                has_lyrics = ?, has_cover = ?, genre = ?, updated_at = ?
                            WHERE id = ?
                            """,
                            params,
                        )
                    else:
                        conn.execute(
                            """
                            INSERT INTO song (
                                id, rel_path, audio_path, lrc_path, file_name, ext, size_bytes, audio_hash,
                                title, artist, album, duration, has_lyrics, has_cover, genre,
                                status, hue, created_at, updated_at
                            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
                            ON CONFLICT(id) DO UPDATE SET
                                rel_path = excluded.rel_path,
                                audio_path = excluded.audio_path,
                                lrc_path = excluded.lrc_path,
                                file_name = excluded.file_name,
                                ext = excluded.ext,
                                size_bytes = excluded.size_bytes,
                                audio_hash = excluded.audio_hash,
                                title = excluded.title,
                                artist = excluded.artist,
                                album = excluded.album,
                                duration = CASE WHEN excluded.duration > 0 THEN excluded.duration ELSE song.duration END,
                                has_lyrics = excluded.has_lyrics,
                                has_cover = MAX(song.has_cover, excluded.has_cover),
                                genre = excluded.genre,
                                updated_at = excluded.updated_at
                            """,
                            params,
                        )
                full_upserts = []

        now = int(time.time())
        for audio_path, rel_path, file_size in audio_items:
            if rel_path in seen_rel_paths:
                continue
            seen_rel_paths.add(rel_path)

            try:
                song_id = _resolve_scan_song_id(audio_path.stem, rel_path, existing_by_rel, claimed_ids)
                lrc = _find_lrc(audio_path)
                lrc_str = str(lrc) if lrc else None
                has_lrc = 1 if lrc else 0
                ex = existing_by_id.get(song_id) or existing_by_rel.get(rel_path)
                cover_path = config.song_dir(song_id, root) / "cover.jpg"

                if (
                    not full_rescan
                    and ex is not None
                    and ex["id"] == song_id
                    and ex["rel_path"] == rel_path
                    and ex["audio_path"] == str(audio_path)
                    and int(ex["size_bytes"] or 0) == file_size
                ):
                    disk_cover = 1 if (
                        ex.get("has_cover")
                        or cover_path.is_file()
                        or (cover_path.parent / "cover_sm.webp").is_file()
                        or (cover_path.parent / "cover_md.webp").is_file()
                    ) else 0
                    if ex.get("lrc_path") != lrc_str or int(ex.get("has_lyrics") or 0) != has_lrc or int(ex.get("has_cover") or 0) != disk_cover:
                        fast_updates.append((lrc_str, has_lrc, disk_cover, song_id))
                    discovered += 1
                    updated += 1
                    if len(fast_updates) + len(full_upserts) >= _SCAN_BATCH_SIZE:
                        _flush_batches()
                    continue

                tags = _extract_tags_and_cover(audio_path, cover_path)
                genre = infer_genre(tags["artist"], tags["title"], tags.get("genre", ""))
                ahash = fast_audio_hash(audio_path, size_bytes=file_size)
                hue = _deterministic_hue(audio_path.stem)
                ext_clean = audio_path.suffix.lstrip(".").lower()

                if ex is not None and ex["id"] == song_id:
                    full_upserts.append(
                        (
                            "update",
                            (
                                rel_path,
                                str(audio_path),
                                lrc_str,
                                audio_path.name,
                                ext_clean,
                                file_size,
                                ahash,
                                tags["title"],
                                tags["artist"],
                                tags["album"],
                                tags["duration"],
                                tags["duration"],
                                has_lrc,
                                1 if tags["has_cover"] else 0,
                                genre,
                                now,
                                song_id,
                            ),
                        )
                    )
                    updated += 1
                else:
                    full_upserts.append(
                        (
                            "insert",
                            (
                                song_id,
                                rel_path,
                                str(audio_path),
                                lrc_str,
                                audio_path.name,
                                ext_clean,
                                file_size,
                                ahash,
                                tags["title"],
                                tags["artist"],
                                tags["album"],
                                tags["duration"],
                                has_lrc,
                                1 if tags["has_cover"] else 0,
                                genre,
                                hue,
                                now,
                                now,
                            ),
                        )
                    )
                    added += 1
                discovered += 1

                if len(fast_updates) + len(full_upserts) >= _SCAN_BATCH_SIZE:
                    _flush_batches()
            except Exception as exc:
                skipped_errors += 1
                logger.warning("Skipping unreadable audio file %s: %s", audio_path, exc)

        _flush_batches()

    imported: list[str] = []
    if import_runs:
        imported = import_precomputed_runs(data_dir=root, db_file=db_path)

    should_requeue_failed = bool(requeue_failed or full_rescan)
    if enqueue:
        # Strictly unified: ignore legacy include_full=False so no song is ever queued for half-processing.
        queued, requeued_failed = normalize_and_enqueue_incomplete_songs(
            db_path=db_path,
            requeue_failed=should_requeue_failed,
        )

    with db.connect(db_path) as conn:
        counts = get_song_counts(conn)

    total = counts["total"]
    return {
        "ok": True,
        "musicDir": str(mdir),
        "mountAvailable": mount_available,
        "mountError": mount_error,
        "recursive": recursive,
        "fullRescan": full_rescan,
        "requeueFailed": should_requeue_failed,
        "discovered": discovered,
        "scanned": discovered,
        "added": added,
        "updated": updated,
        "skippedErrors": skipped_errors,
        "importedPrecomputed": imported,
        "requeuedFailed": requeued_failed,
        "requeued": requeued_failed,
        "queuedJobs": queued,
        "queued": queued,
        "enqueued": queued,
        "totalSongs": total,
        "total": total,
        "counts": counts,
    }


def register_uploaded_audio(
    filename: str,
    content: bytes,
    data_dir: Path | None = None,
    db_file: Path | None = None,
) -> dict[str, Any]:
    """Save an uploaded audio file under DATA_DIR/uploads/, register in SQLite, and enqueue transcription."""
    root = data_dir or config.DATA_DIR
    db_path = db_file or config.db_path(root)
    config.ensure_data_dirs(root)

    safe_name = Path(filename).name
    ext = Path(safe_name).suffix.lower()
    if ext not in config.AUDIO_EXTS:
        raise ValueError(f"Unsupported audio format: {ext}")

    dst = config.uploads_dir(root) / safe_name
    if dst.exists():
        dst = config.uploads_dir(root) / f"{Path(safe_name).stem}_{int(time.time())}{ext}"
    dst.write_bytes(content)

    rel_path = f"uploads/{dst.name}"
    song_id = make_song_id(dst.stem, rel_path)
    ensure_local_original_mp3(song_id, dst, data_dir=root)
    cover_path = config.song_dir(song_id, root) / "cover.jpg"
    tags = _extract_tags_and_cover(dst, cover_path)
    genre = infer_genre(tags["artist"], tags["title"], tags.get("genre", ""))
    ahash = fast_audio_hash(dst)
    now = int(time.time())

    with db.connect(db_path) as conn:
        conn.execute(
            """
            INSERT INTO song (
                id, rel_path, audio_path, lrc_path, file_name, ext, size_bytes, audio_hash,
                title, artist, album, duration, has_lyrics, has_cover, genre,
                status, hue, created_at, updated_at
            ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'queued', ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                audio_path = excluded.audio_path,
                size_bytes = excluded.size_bytes,
                updated_at = excluded.updated_at
            """,
            (
                song_id,
                rel_path,
                str(dst),
                dst.name,
                ext.lstrip("."),
                len(content),
                ahash,
                tags["title"],
                tags["artist"],
                tags["album"],
                tags["duration"],
                1 if tags["has_cover"] else 0,
                genre,
                _deterministic_hue(dst.stem),
                now,
                now,
            ),
        )
        job_id = enqueue_job_if_needed(conn, song_id, "full_pipeline", priority=100)

    return {"id": song_id, "title": tags["title"], "artist": tags["artist"], "jobId": job_id}
