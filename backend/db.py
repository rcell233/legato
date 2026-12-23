"""SQLite database connection management and schema definition."""
from __future__ import annotations

import json
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from backend import config

SCHEMA_SQL = """
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 30000;

CREATE TABLE IF NOT EXISTS song (
    id TEXT PRIMARY KEY,
    rel_path TEXT NOT NULL UNIQUE,
    audio_path TEXT NOT NULL,
    lrc_path TEXT,
    file_name TEXT NOT NULL,
    ext TEXT NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    audio_hash TEXT,
    title TEXT NOT NULL,
    artist TEXT NOT NULL DEFAULT '未知艺人',
    album TEXT DEFAULT '',
    duration REAL NOT NULL DEFAULT 0,
    has_lyrics INTEGER NOT NULL DEFAULT 0,
    has_cover INTEGER NOT NULL DEFAULT 0,
    genre TEXT NOT NULL DEFAULT 'Pop',
    bpm REAL NOT NULL DEFAULT 120,
    key_name TEXT NOT NULL DEFAULT 'C',
    melody_source TEXT NOT NULL DEFAULT 'mixed',
    difficulty INTEGER NOT NULL DEFAULT 5,
    best_key_difficulty INTEGER NOT NULL DEFAULT 5,
    best_key_offset INTEGER NOT NULL DEFAULT 0,
    instrument TEXT NOT NULL DEFAULT 'alto',
    status TEXT NOT NULL DEFAULT 'queued',
    has_score INTEGER NOT NULL DEFAULT 0,
    has_stems INTEGER NOT NULL DEFAULT 0,
    has_midi INTEGER NOT NULL DEFAULT 0,
    has_mix INTEGER NOT NULL DEFAULT 0,
    stage TEXT,
    progress REAL NOT NULL DEFAULT 0,
    error_msg TEXT,
    hue INTEGER NOT NULL DEFAULT 30,
    in_repertoire INTEGER NOT NULL DEFAULT 0,
    repertoire_status TEXT NOT NULL DEFAULT 'queued',
    repertoire_added_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_song_status ON song(status);
CREATE INDEX IF NOT EXISTS idx_song_hash ON song(audio_hash);
CREATE INDEX IF NOT EXISTS idx_song_repertoire ON song(in_repertoire, repertoire_added_at DESC);

CREATE TABLE IF NOT EXISTS artifact (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    song_id TEXT NOT NULL REFERENCES song(id) ON DELETE CASCADE,
    stage TEXT NOT NULL,
    version TEXT NOT NULL DEFAULT '1',
    path TEXT NOT NULL,
    input_hash TEXT,
    duration_sec REAL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE(song_id, stage)
);

CREATE TABLE IF NOT EXISTS job (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    song_id TEXT NOT NULL REFERENCES song(id) ON DELETE CASCADE,
    stage TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    priority INTEGER NOT NULL DEFAULT 0,
    progress REAL NOT NULL DEFAULT 0,
    step TEXT DEFAULT '',
    label TEXT DEFAULT '',
    error TEXT,
    remote_job_id TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_job_queue ON job(status, priority DESC, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_job_song ON job(song_id, stage);
CREATE INDEX IF NOT EXISTS idx_job_remote ON job(remote_job_id);

CREATE TABLE IF NOT EXISTS segment (
    id TEXT PRIMARY KEY,
    song_id TEXT NOT NULL REFERENCES song(id) ON DELETE CASCADE,
    level TEXT NOT NULL DEFAULT 'section',
    label TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'verse',
    bar_start INTEGER NOT NULL,
    bar_end INTEGER NOT NULL,
    bars INTEGER NOT NULL,
    tick_start INTEGER NOT NULL,
    tick_end INTEGER NOT NULL,
    t_start REAL NOT NULL,
    t_end REAL NOT NULL,
    melody_source TEXT NOT NULL DEFAULT 'mixed',
    bpm_median REAL NOT NULL DEFAULT 120,
    notes_per_sec REAL NOT NULL DEFAULT 0,
    max_leap INTEGER NOT NULL DEFAULT 0,
    syncopation REAL NOT NULL DEFAULT 0,
    longest_breath_sec REAL NOT NULL DEFAULT 0,
    pitch_min INTEGER NOT NULL DEFAULT 60,
    pitch_max INTEGER NOT NULL DEFAULT 72,
    key_name TEXT NOT NULL DEFAULT 'C',
    confidence REAL NOT NULL DEFAULT 0.8,
    note_count INTEGER NOT NULL DEFAULT 0,
    avg_confidence REAL NOT NULL DEFAULT 0.8,
    melody_coverage REAL NOT NULL DEFAULT 0.0,
    difficulty INTEGER NOT NULL DEFAULT 5,
    radar_json TEXT NOT NULL DEFAULT '[0.5,0.5,0.5,0.5,0.5,0.5]',
    tags_json TEXT NOT NULL DEFAULT '[]',
    features_json TEXT NOT NULL DEFAULT '{}',
    preview_notes_json TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_segment_song ON segment(song_id, level);
CREATE INDEX IF NOT EXISTS idx_segment_filter ON segment(level, difficulty, bpm_median);

CREATE TABLE IF NOT EXISTS session (
    id TEXT PRIMARY KEY,
    song_id TEXT NOT NULL REFERENCES song(id) ON DELETE CASCADE,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    duration_sec INTEGER NOT NULL DEFAULT 0,
    bar_start INTEGER NOT NULL DEFAULT 0,
    bar_end INTEGER NOT NULL DEFAULT 0,
    section_label TEXT DEFAULT '整曲',
    tempo_pct INTEGER NOT NULL DEFAULT 100,
    instrument TEXT NOT NULL DEFAULT 'alto',
    key_offset INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'backing',
    mode TEXT NOT NULL DEFAULT 'follow',
    strictness TEXT NOT NULL DEFAULT 'standard',
    guide_volume INTEGER NOT NULL DEFAULT 35,
    score_visible INTEGER NOT NULL DEFAULT 1,
    completed INTEGER NOT NULL DEFAULT 1,
    is_acoustic INTEGER NOT NULL DEFAULT 0,
    accuracy REAL,
    hit INTEGER NOT NULL DEFAULT 0,
    early INTEGER NOT NULL DEFAULT 0,
    late INTEGER NOT NULL DEFAULT 0,
    wrong INTEGER NOT NULL DEFAULT 0,
    miss INTEGER NOT NULL DEFAULT 0,
    mean_dev_ms REAL NOT NULL DEFAULT 0,
    std_dev_ms REAL NOT NULL DEFAULT 0,
    max_combo INTEGER NOT NULL DEFAULT 0,
    hold_pct REAL NOT NULL DEFAULT 100,
    stats_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_session_song ON session(song_id, ended_at DESC);

CREATE TABLE IF NOT EXISTS session_note (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES session(id) ON DELETE CASCADE,
    note_id TEXT,
    bar INTEGER NOT NULL DEFAULT 0,
    beat_pos REAL NOT NULL DEFAULT 0,
    expected_pitch INTEGER,
    played_pitch INTEGER,
    result TEXT NOT NULL,
    delta_ms REAL DEFAULT 0,
    hold_ratio REAL DEFAULT 1.0
);

CREATE INDEX IF NOT EXISTS idx_session_note_session ON session_note(session_id);

CREATE TABLE IF NOT EXISTS progress_cell (
    song_id TEXT NOT NULL REFERENCES song(id) ON DELETE CASCADE,
    section_id TEXT NOT NULL,
    section_label TEXT NOT NULL DEFAULT '',
    bar_start INTEGER NOT NULL DEFAULT 0,
    bar_end INTEGER NOT NULL DEFAULT 0,
    key_offset INTEGER NOT NULL DEFAULT 0,
    tempo_level INTEGER NOT NULL,
    best_accuracy REAL NOT NULL DEFAULT 0,
    best_session_id TEXT,
    first_clear_at INTEGER,
    last_clear_at INTEGER,
    last_attempt_at INTEGER NOT NULL,
    PRIMARY KEY (song_id, section_id, key_offset, tempo_level)
);

CREATE TABLE IF NOT EXISTS review_card (
    id TEXT PRIMARY KEY,
    song_id TEXT NOT NULL REFERENCES song(id) ON DELETE CASCADE,
    segment_id TEXT,
    section_label TEXT NOT NULL,
    bar_start INTEGER NOT NULL,
    bar_end INTEGER NOT NULL,
    stability REAL NOT NULL DEFAULT 1.0,
    difficulty REAL NOT NULL DEFAULT 5.0,
    reps INTEGER NOT NULL DEFAULT 0,
    lapses INTEGER NOT NULL DEFAULT 0,
    last_score REAL NOT NULL DEFAULT 0,
    last_review_at INTEGER NOT NULL,
    due_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_review_due ON review_card(due_at ASC);

CREATE TABLE IF NOT EXISTS device_profile (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    midi_device_name TEXT DEFAULT '',
    input_transpose INTEGER NOT NULL DEFAULT 0,
    breath_cc TEXT NOT NULL DEFAULT 'CC2',
    latency_ms INTEGER NOT NULL DEFAULT 38,
    monitor_synth INTEGER NOT NULL DEFAULT 1,
    monitor_patch TEXT NOT NULL DEFAULT 'Tenor Sax · Breath',
    is_default INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
"""

DEFAULT_SETTINGS: dict[str, Any] = {
    "theme": "dark",
    "instrumentPreset": "ewi_c",
    "ewiSoftTranspose": False,
    "allowOctaveError": True,
    "defaultScoreView": "page",
    "perSongOctave": {},
    "instrumentMode": "auto",
    "instrument": "alto",
    "allowTranspose": True,
    "strictness": "standard",
    "breathCC": "CC2",
    "inputTranspose": 0,
    "latencyMs": 38,
    "monitorSynth": True,
    "monitorPatch": "Tenor Sax · Breath",
    "device": "EWI USB",
    "libraryPath": config.WINDOWS_MUSIC_DIR or str(config.MUSIC_DIR),
    "wslPath": str(config.MUSIC_DIR),
    "clearThreshold": 85,
    "dailyGoalMinutes": 30,
}

DEFAULT_DEVICES: list[dict[str, Any]] = [
    {
        "id": "ewi-usb",
        "name": "EWI USB",
        "midi_device_name": "EWI-USB",
        "input_transpose": 0,
        "breath_cc": "CC2",
        "latency_ms": 38,
        "monitor_synth": 1,
        "monitor_patch": "Tenor Sax · Breath",
        "is_default": 1,
    },
    {
        "id": "ewi-5000",
        "name": "Akai EWI5000",
        "midi_device_name": "EWI5000",
        "input_transpose": 0,
        "breath_cc": "CC2",
        "latency_ms": 28,
        "monitor_synth": 0,
        "monitor_patch": "Alto Sax · Breath",
        "is_default": 0,
    },
    {
        "id": "ewi-solo",
        "name": "Akai EWI Solo",
        "midi_device_name": "EWI Solo",
        "input_transpose": 0,
        "breath_cc": "CC2",
        "latency_ms": 30,
        "monitor_synth": 0,
        "monitor_patch": "Alto Sax · Breath",
        "is_default": 0,
    },
    {
        "id": "aerophone-ae20",
        "name": "Roland Aerophone AE-20",
        "midi_device_name": "AE-20",
        "input_transpose": 0,
        "breath_cc": "CC2",
        "latency_ms": 25,
        "monitor_synth": 0,
        "monitor_patch": "Soprano Sax · Breath",
        "is_default": 0,
    },
]


def get_connection(path: Path | None = None) -> sqlite3.Connection:
    db_file = path or config.db_path()
    db_file.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_file), timeout=30.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 30000")
    return conn


@contextmanager
def connect(path: Path | None = None) -> Iterator[sqlite3.Connection]:
    conn = get_connection(path)
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def _migrate_schema(conn: sqlite3.Connection) -> None:
    """Idempotent ALTER TABLE migrations for existing SQLite databases."""
    def _cols(table: str) -> dict[str, sqlite3.Row]:
        return {r["name"]: r for r in conn.execute(f"PRAGMA table_info({table})").fetchall()}

    song_cols = _cols("song")
    if "in_repertoire" not in song_cols:
        conn.execute("ALTER TABLE song ADD COLUMN in_repertoire INTEGER NOT NULL DEFAULT 0")
    if "repertoire_status" not in song_cols:
        conn.execute("ALTER TABLE song ADD COLUMN repertoire_status TEXT NOT NULL DEFAULT 'queued'")
    if "repertoire_added_at" not in song_cols:
        conn.execute("ALTER TABLE song ADD COLUMN repertoire_added_at INTEGER")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_song_repertoire ON song(in_repertoire, repertoire_added_at DESC)")

    seg_cols = _cols("segment")
    if "note_count" not in seg_cols:
        conn.execute("ALTER TABLE segment ADD COLUMN note_count INTEGER NOT NULL DEFAULT 0")
    if "avg_confidence" not in seg_cols:
        conn.execute("ALTER TABLE segment ADD COLUMN avg_confidence REAL NOT NULL DEFAULT 0.8")
    if "melody_coverage" not in seg_cols:
        conn.execute("ALTER TABLE segment ADD COLUMN melody_coverage REAL NOT NULL DEFAULT 0.0")

    ses_cols = _cols("session")
    if "is_acoustic" not in ses_cols:
        conn.execute("ALTER TABLE session ADD COLUMN is_acoustic INTEGER NOT NULL DEFAULT 0")

    job_cols = _cols("job")
    if job_cols and "remote_job_id" not in job_cols:
        conn.execute("ALTER TABLE job ADD COLUMN remote_job_id TEXT")
    if job_cols:
        conn.execute("CREATE INDEX IF NOT EXISTS idx_job_remote ON job(remote_job_id)")

    # If legacy session.accuracy was NOT NULL, recreate session table with nullable accuracy
    acc_col = ses_cols.get("accuracy")
    if acc_col is not None and int(acc_col["notnull"]) == 1:
        conn.commit()
        conn.execute("PRAGMA foreign_keys = OFF")
        conn.execute(
            """
            CREATE TABLE session_v2 (
                id TEXT PRIMARY KEY,
                song_id TEXT NOT NULL REFERENCES song(id) ON DELETE CASCADE,
                started_at INTEGER NOT NULL,
                ended_at INTEGER NOT NULL,
                duration_sec INTEGER NOT NULL DEFAULT 0,
                bar_start INTEGER NOT NULL DEFAULT 0,
                bar_end INTEGER NOT NULL DEFAULT 0,
                section_label TEXT DEFAULT '整曲',
                tempo_pct INTEGER NOT NULL DEFAULT 100,
                instrument TEXT NOT NULL DEFAULT 'alto',
                key_offset INTEGER NOT NULL DEFAULT 0,
                source TEXT NOT NULL DEFAULT 'backing',
                mode TEXT NOT NULL DEFAULT 'follow',
                strictness TEXT NOT NULL DEFAULT 'standard',
                guide_volume INTEGER NOT NULL DEFAULT 35,
                score_visible INTEGER NOT NULL DEFAULT 1,
                completed INTEGER NOT NULL DEFAULT 1,
                is_acoustic INTEGER NOT NULL DEFAULT 0,
                accuracy REAL,
                hit INTEGER NOT NULL DEFAULT 0,
                early INTEGER NOT NULL DEFAULT 0,
                late INTEGER NOT NULL DEFAULT 0,
                wrong INTEGER NOT NULL DEFAULT 0,
                miss INTEGER NOT NULL DEFAULT 0,
                mean_dev_ms REAL NOT NULL DEFAULT 0,
                std_dev_ms REAL NOT NULL DEFAULT 0,
                max_combo INTEGER NOT NULL DEFAULT 0,
                hold_pct REAL NOT NULL DEFAULT 100,
                stats_json TEXT NOT NULL DEFAULT '{}'
            )
            """
        )
        conn.execute(
            """
            INSERT INTO session_v2 (
                id, song_id, started_at, ended_at, duration_sec, bar_start, bar_end,
                section_label, tempo_pct, instrument, key_offset, source, mode, strictness,
                guide_volume, score_visible, completed, is_acoustic, accuracy,
                hit, early, late, wrong, miss, mean_dev_ms, std_dev_ms, max_combo, hold_pct, stats_json
            )
            SELECT
                id, song_id, started_at, ended_at, duration_sec, bar_start, bar_end,
                section_label, tempo_pct, instrument, key_offset, source, mode, strictness,
                guide_volume, score_visible, completed, is_acoustic, accuracy,
                hit, early, late, wrong, miss, mean_dev_ms, std_dev_ms, max_combo, hold_pct, stats_json
            FROM session
            """
        )
        conn.execute("DROP TABLE session")
        conn.execute("ALTER TABLE session_v2 RENAME TO session")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_session_song ON session(song_id, ended_at DESC)")
        conn.commit()
        conn.execute("PRAGMA foreign_keys = ON")


def init_db(path: Path | None = None) -> Path:
    db_file = path or config.db_path()
    config.ensure_data_dirs(db_file.parent)
    with connect(db_file) as conn:
        # Run migrations first if tables already exist (so CREATE INDEX on new cols succeeds)
        existing_tables = {
            r["name"] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
        }
        if "song" in existing_tables:
            _migrate_schema(conn)
        conn.executescript(SCHEMA_SQL)
        _migrate_schema(conn)
        # Legacy song labels allowed up to 10% vocal notes. The existing section
        # and phrase labels already record even a single vocal note.
        conn.execute(
            """
            UPDATE song SET melody_source = 'mixed'
            WHERE has_score = 1 AND melody_source = 'inst'
              AND EXISTS (SELECT 1 FROM segment WHERE song_id = song.id
                          AND melody_source IN ('vocal', 'mixed'))
            """
        )
        now = int(time.time())
        # Seed default settings if absent
        existing = conn.execute("SELECT key FROM settings").fetchall()
        existing_keys = {r["key"] for r in existing}
        for k, v in DEFAULT_SETTINGS.items():
            if k not in existing_keys:
                conn.execute(
                    "INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)",
                    (k, json.dumps(v, ensure_ascii=False), now),
                )
        # Seed default device profiles if table is empty
        dev_count = conn.execute("SELECT COUNT(*) AS c FROM device_profile").fetchone()["c"]
        if dev_count == 0:
            for d in DEFAULT_DEVICES:
                conn.execute(
                    """
                    INSERT INTO device_profile
                    (id, name, midi_device_name, input_transpose, breath_cc, latency_ms, monitor_synth, monitor_patch, is_default, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        d["id"],
                        d["name"],
                        d["midi_device_name"],
                        d["input_transpose"],
                        d["breath_cc"],
                        d["latency_ms"],
                        d["monitor_synth"],
                        d["monitor_patch"],
                        d["is_default"],
                        now,
                    ),
                )
    return db_file


def get_all_settings(conn: sqlite3.Connection) -> dict[str, Any]:
    out = dict(DEFAULT_SETTINGS)
    for row in conn.execute("SELECT key, value_json FROM settings").fetchall():
        try:
            out[row["key"]] = json.loads(row["value_json"])
        except Exception:
            pass
    return out


def update_settings(conn: sqlite3.Connection, patch: dict[str, Any]) -> dict[str, Any]:
    now = int(time.time())
    for k, v in patch.items():
        conn.execute(
            """
            INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
            """,
            (k, json.dumps(v, ensure_ascii=False), now),
        )
    return get_all_settings(conn)


def upsert_artifact(
    conn: sqlite3.Connection,
    song_id: str,
    stage: str,
    rel_path: str,
    version: str = "1",
    input_hash: str | None = None,
    duration_sec: float = 0.0,
) -> None:
    now = int(time.time())
    conn.execute(
        """
        INSERT INTO artifact (song_id, stage, version, path, input_hash, duration_sec, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(song_id, stage) DO UPDATE SET
            version = excluded.version,
            path = excluded.path,
            input_hash = excluded.input_hash,
            duration_sec = excluded.duration_sec,
            created_at = excluded.created_at
        """,
        (song_id, stage, version, rel_path, input_hash, duration_sec, now),
    )
