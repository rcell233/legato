"""Comprehensive backend unit & API integration tests (run via python -m unittest)."""
from __future__ import annotations

import io
import json
import os
import tempfile
import time
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

import pretty_midi
from fastapi.testclient import TestClient

from backend import config, db
from backend.analysis.pipeline import process_full_stage, process_score_stage
from backend.analysis.timemap import TimeMap, build_timemap


def _make_fake_sheetsage(duration: float = 40.0, bpm: float = 120.0) -> dict:
    step = 60.0 / bpm
    beats = [round(0.25 + i * step, 4) for i in range(int(duration / step))]
    downbeats = beats[1::4]  # 1-beat pickup
    bars = [{"start": t, "beats": 4, "unit": 4, "meter": "4/4"} for t in downbeats]
    melody = []
    t = downbeats[0]
    pitches = [60, 62, 64, 67, 69, 72, 71, 67, 64, 62, 60, 64, 67, 72, 74, 76]
    for i in range(48):
        p = pitches[i % len(pitches)]
        melody.append(
            {
                "start": round(t + i * 0.375, 4),
                "end": round(t + i * 0.375 + 0.32, 4),
                "pitch": p,
                "track": 0 if i < 24 else 1,
                "steps": 3,
                "pos": (i * 3) % 4,
            }
        )
    chords = [
        {"start": downbeats[0], "label": "C:maj"},
        {"start": downbeats[2], "label": "A:min7"},
        {"start": downbeats[4], "label": "F:maj7"},
        {"start": downbeats[6], "label": "G:7"},
    ]
    sections = [
        {"start": downbeats[0], "label": "intro"},
        {"start": downbeats[4], "label": "verse"},
        {"start": downbeats[8], "label": "chorus"},
    ]
    return {
        "duration": duration,
        "beats": beats,
        "downbeats": downbeats,
        "bars": bars,
        "meters": ["4/4"],
        "melody": melody,
        "chords": chords,
        "sections": sections,
        "keys": [{"start": 0.0, "key": "C:major"}],
    }


def _make_fake_midi(path: Path) -> None:
    pm = pretty_midi.PrettyMIDI(initial_tempo=120.0)
    piano = pretty_midi.Instrument(program=0, name="Acoustic Grand Piano")
    lead = pretty_midi.Instrument(program=65, name="Alto Sax")
    for i in range(16):
        t = 0.75 + i * 0.5
        piano.notes.append(pretty_midi.Note(velocity=70, pitch=48 + (i % 4) * 2, start=t, end=t + 0.45))
        lead.notes.append(pretty_midi.Note(velocity=90, pitch=60 + (i % 7), start=t, end=t + 0.35))
    pm.instruments.extend([piano, lead])
    path.parent.mkdir(parents=True, exist_ok=True)
    pm.write(str(path))


class BackendTestSuite(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_root = Path(self._tmp.name)
        self.music_dir = self.tmp_root / "music"
        self.data_dir = self.tmp_root / "data"
        self.music_dir.mkdir(parents=True)
        self.data_dir.mkdir(parents=True)

        # Patch config paths for isolated test run
        self._orig_music = config.MUSIC_DIR
        self._orig_data = config.DATA_DIR
        self._orig_runs = config.PRECOMPUTED_RUNS_DIR
        self._orig_disable = config.DISABLE_WORKER
        config.MUSIC_DIR = self.music_dir
        config.DATA_DIR = self.data_dir
        config.PRECOMPUTED_RUNS_DIR = self.tmp_root / "precomputed_runs"
        config.DISABLE_WORKER = True

        # Create a dummy audio file + LRC
        self.audio_file = self.music_dir / "T-SQUARE - Omens Of Love.wav"
        self.audio_file.write_bytes(b"RIFF" + b"\x00" * 4096)
        (self.music_dir / "T-SQUARE - Omens Of Love.lrc").write_text(
            "[00:01.00]First lyric line\n[00:05.50]Second lyric line\n", encoding="utf-8"
        )

        db.init_db(config.db_path(self.data_dir))
        now = int(time.time())
        with db.connect(config.db_path(self.data_dir)) as conn:
            conn.execute(
                """
                INSERT INTO song (
                    id, rel_path, audio_path, lrc_path, file_name, ext, size_bytes,
                    title, artist, duration, has_lyrics, genre, status, hue, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    "omens-of-love",
                    self.audio_file.name,
                    str(self.audio_file),
                    str(self.music_dir / "T-SQUARE - Omens Of Love.lrc"),
                    self.audio_file.name,
                    "wav",
                    4100,
                    "Omens Of Love",
                    "T-SQUARE",
                    40.0,
                    1,
                    "Fusion",
                    "queued",
                    42,
                    now,
                    now,
                ),
            )

        # Write complete unified artifacts (score + 6 stems + lead/backing mix + multi-track MIDI)
        sdir = config.song_dir("omens-of-love", self.data_dir)
        (sdir / "analysis").mkdir(parents=True, exist_ok=True)
        (sdir / "stems").mkdir(parents=True, exist_ok=True)
        (sdir / "mix").mkdir(parents=True, exist_ok=True)
        (sdir / "analysis" / "sheetsage.json").write_text(
            json.dumps(_make_fake_sheetsage()), encoding="utf-8"
        )
        _make_fake_midi(sdir / "analysis" / "tsumugi.mid")
        for stem_name in ("vocals", "bass", "drums", "guitar", "piano", "other"):
            (sdir / "stems" / f"{stem_name}.mp3").write_bytes(b"ID3" + b"\x00" * 256)
        (sdir / "mix" / "lead.mp3").write_bytes(b"ID3" + b"\x00" * 256)
        (sdir / "mix" / "backing.mp3").write_bytes(b"ID3" + b"\x00" * 256)
        process_score_stage("omens-of-love", data_dir=self.data_dir)

        from backend.app import app

        self.client = TestClient(app)
        self.client.__enter__()

    def tearDown(self) -> None:
        self.client.__exit__(None, None, None)
        config.MUSIC_DIR = self._orig_music
        config.DATA_DIR = self._orig_data
        config.PRECOMPUTED_RUNS_DIR = self._orig_runs
        config.DISABLE_WORKER = self._orig_disable
        self._tmp.cleanup()

    def test_timemap_bijection(self) -> None:
        tm = build_timemap(_make_fake_sheetsage())
        self.assertGreater(tm.pickup_ticks, 0)
        self.assertAlmostEqual(tm.bpm, 120.0, delta=1.0)
        for t in (0.1, 0.75, 2.34, 15.6, 42.0):
            q = tm.t2q(t)
            t2 = tm.q2t(q)
            self.assertAlmostEqual(t, t2, delta=1e-4)

    def test_health_songs_score_musicxml_timemap(self) -> None:
        r = self.client.get("/api/health")
        self.assertEqual(r.status_code, 200)
        self.assertTrue(r.json()["ok"])
        self.assertEqual(r.json()["scoreReady"], 1)

        r = self.client.get("/api/songs")
        self.assertEqual(r.status_code, 200)
        songs = r.json()["songs"]
        self.assertEqual(len(songs), 1)
        self.assertEqual(songs[0]["id"], "omens-of-love")
        self.assertEqual(songs[0]["status"], "ready")
        self.assertTrue(songs[0]["hasScore"])

        # Score JSON
        rs = self.client.get("/api/songs/omens-of-love/score")
        self.assertEqual(rs.status_code, 200)
        score = rs.json()
        self.assertGreater(len(score["melody"]), 10)
        self.assertEqual(score["melody"][0]["id"], "m0001")
        self.assertEqual(len(score["lyrics"]), 2)
        self.assertGreaterEqual(len(score["sections"]), 2)

        # MusicXML valid & contains xml:id="m0001"
        rx = self.client.get("/api/songs/omens-of-love/score?format=musicxml&instrument=alto&transpose=-2")
        self.assertEqual(rx.status_code, 200)
        root = ET.fromstring(rx.text)
        note_ids = [el.attrib.get("id") for el in root.iter("note")]
        self.assertIn("m0001", note_ids)

        # TimeMap
        rt = self.client.get("/api/songs/omens-of-love/timemap")
        self.assertEqual(rt.status_code, 200)
        self.assertEqual(rt.json()["ppq"], 480)

    def test_midi_fallback_and_tsumugi(self) -> None:
        sdir = config.song_dir("omens-of-love", self.data_dir)
        midi_file = sdir / "analysis" / "tsumugi.mid"

        # Before tsumugi.mid: fallback MIDI works
        midi_file.unlink(missing_ok=True)
        r = self.client.get("/api/songs/omens-of-love/midi?removeMelody=1&steady=1")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers.get("x-midi-source"), "fallback")
        pm = pretty_midi.PrettyMIDI(io.BytesIO(r.content))
        self.assertGreater(len(pm.instruments), 0)

        # After tsumugi.mid + Stage B (non-strict for synthetic dummy mp3 bytes in unit test)
        _make_fake_midi(midi_file)
        process_full_stage("omens-of-love", data_dir=self.data_dir, strict=False)

        # Default GET /api/songs/{id}/midi (no query string) returns 100% raw intact notes (removeMelody=0 default)
        raw_pm = pretty_midi.PrettyMIDI(str(midi_file))
        raw_total = sum(len(inst.notes) for inst in raw_pm.instruments)
        r_default = self.client.get("/api/songs/omens-of-love/midi")
        self.assertEqual(r_default.status_code, 200)
        self.assertEqual(r_default.headers.get("x-midi-source"), "tsumugi")
        pm_def = pretty_midi.PrettyMIDI(io.BytesIO(r_default.content))
        self.assertEqual(sum(len(inst.notes) for inst in pm_def.instruments), raw_total)
        self.assertEqual(len(pm_def.instruments), len(raw_pm.instruments))

        # Song detail mediaUrls.midi explicitly includes ?removeMelody=0
        detail = self.client.get("/api/songs/omens-of-love").json()
        self.assertEqual(detail["mediaUrls"]["midi"], "/api/songs/omens-of-love/midi?removeMelody=0")

        # Explicit ?removeMelody=1 still strips matched melody notes
        r2 = self.client.get("/api/songs/omens-of-love/midi?removeMelody=1&steady=1&transpose=2")
        self.assertEqual(r2.status_code, 200)
        self.assertEqual(r2.headers.get("x-midi-source"), "tsumugi")
        pm2 = pretty_midi.PrettyMIDI(io.BytesIO(r2.content))
        self.assertGreater(len(pm2.instruments), 0)
        self.assertLessEqual(sum(len(inst.notes) for inst in pm2.instruments), raw_total)

        # Transcription endpoint includes tracks
        r3 = self.client.get("/api/songs/omens-of-love/transcription")
        self.assertEqual(r3.status_code, 200)
        self.assertTrue(r3.json()["hasMidi"])
        self.assertGreater(len(r3.json()["tracks"]), 0)

    def test_segments_and_media_range(self) -> None:
        r = self.client.get("/api/segments?instrument=alto&allowTranspose=true")
        self.assertEqual(r.status_code, 200)
        body = r.json()
        self.assertGreater(len(body["segments"]), 0)

        # Media HTTP Range 206 Partial Content
        rm = self.client.get("/media/omens-of-love/original", headers={"Range": "bytes=0-127"})
        self.assertEqual(rm.status_code, 206)
        self.assertEqual(len(rm.content), 128)
        self.assertEqual(rm.headers.get("accept-ranges"), "bytes")
        self.assertIn("bytes 0-127/", rm.headers.get("content-range", ""))

        # Invalid Range -> 416
        rm_bad = self.client.get("/media/omens-of-love/original", headers={"Range": "bytes=999999-1000000"})
        self.assertEqual(rm_bad.status_code, 416)

    def test_practice_sessions_repertoire_today_and_report(self) -> None:
        payload = {
            "songId": "omens-of-love",
            "durationSec": 180,
            "barStart": 0,
            "barEnd": 8,
            "tempoPct": 90,
            "instrument": "alto",
            "keyOffset": 0,
            "source": "backing",
            "mode": "follow",
            "strictness": "standard",
            "guideVolume": 30,
            "scoreVisible": True,
            "completed": True,
            "maxCombo": 12,
            "notes": [
                {"noteId": "m0001", "bar": 0, "beatPos": 0.0, "expectedPitch": 60, "playedPitch": 60, "result": "hit", "deltaMs": 8},
                {"noteId": "m0002", "bar": 0, "beatPos": 0.5, "expectedPitch": 62, "playedPitch": 62, "result": "hit", "deltaMs": -5},
                {"noteId": "m0003", "bar": 1, "beatPos": 0.75, "expectedPitch": 64, "playedPitch": 64, "result": "late", "deltaMs": 45},
                {"noteId": "m0004", "bar": 1, "beatPos": 0.0, "expectedPitch": 67, "playedPitch": 66, "result": "wrong", "deltaMs": 12},
                {"noteId": "m0005", "bar": 2, "beatPos": 0.0, "expectedPitch": 69, "playedPitch": 69, "result": "hit", "deltaMs": 4},
                {"noteId": "m0006", "bar": 2, "beatPos": 0.5, "expectedPitch": 72, "playedPitch": 72, "result": "hit", "deltaMs": 2},
                {"noteId": "m0007", "bar": 3, "beatPos": 0.0, "expectedPitch": 71, "playedPitch": 71, "result": "hit", "deltaMs": -3},
                {"noteId": "m0008", "bar": 3, "beatPos": 0.5, "expectedPitch": 67, "playedPitch": 67, "result": "hit", "deltaMs": 6},
                {"noteId": "m0009", "bar": 4, "beatPos": 0.0, "expectedPitch": 64, "playedPitch": 64, "result": "hit", "deltaMs": 1},
                {"noteId": "m0010", "bar": 4, "beatPos": 0.5, "expectedPitch": 62, "playedPitch": 62, "result": "hit", "deltaMs": 0},
            ],
        }
        r = self.client.post("/api/sessions", json=payload)
        self.assertEqual(r.status_code, 200)
        res = r.json()
        sid = res["sessionId"]
        self.assertGreaterEqual(res["accuracy"], 85.0)
        self.assertTrue(res["newRecords"])

        # Report
        rr = self.client.get(f"/api/sessions/{sid}")
        self.assertEqual(rr.status_code, 200)
        rep = rr.json()
        self.assertEqual(len(rep["timingHistogram"]), 21)
        self.assertEqual(len(rep["pitchConfusions"]), 1)

        # Repertoire
        rp = self.client.get("/api/repertoire")
        self.assertEqual(rp.status_code, 200)
        self.assertEqual(rp.json()["stats"]["practicedSongs"], 1)

        rpd = self.client.get("/api/repertoire/omens-of-love")
        self.assertEqual(rpd.status_code, 200)
        self.assertTrue(rpd.json()["practiced"])
        self.assertIn(rpd.json()["stage"], ("sectional", "through", "tempo", "full", "mastered"))

        # Today
        rt = self.client.get("/api/today")
        self.assertEqual(rt.status_code, 200)
        self.assertIsNotNone(rt.json()["continuePractice"])

    def test_microphone_input_is_scored_independently_of_playback_and_manual_logs(self) -> None:
        payload = {
            "songId": "omens-of-love", "durationSec": 60, "barStart": 0, "barEnd": 4,
            "tempoPct": 90, "source": "midi", "instrument": "alto_eb", "completed": True,
            "stats": {"inputKind": "mic", "acousticInstrument": "alto", "readingOctave": -12},
            "notes": [{"noteId": "m0001", "bar": 0, "beatPos": 0.0,
                       "expectedPitch": 60, "playedPitch": 60, "result": "hit", "deltaMs": 5}],
        }
        scored = self.client.post("/api/sessions", json=payload)
        self.assertEqual(scored.status_code, 200)
        sid = scored.json()["sessionId"]
        row = self.client.get(f"/api/sessions/{sid}").json()["session"]
        self.assertEqual(row["source"], "midi")
        self.assertEqual(row["inputKind"], "mic")
        self.assertEqual(row["acousticInstrument"], "alto")
        self.assertEqual(row["readingOctave"], -12)
        self.assertFalse(row["isAcoustic"])
        self.assertEqual(row["accuracy"], 100)
        latest = self.client.get("/api/sessions").json()["sessions"][0]
        self.assertEqual(latest["inputKind"], "mic")
        self.assertEqual(latest["acousticInstrument"], "alto")
        log = self.client.get("/api/repertoire/omens-of-love").json()["logs"][0]
        self.assertEqual(log["inputKind"], "mic")
        wrong = {**payload["notes"][0], "playedPitch": 59, "result": "wrong"}
        miss = self.client.post("/api/sessions", json={**payload, "notes": [wrong]}).json()
        pair = self.client.get(f"/api/sessions/{miss['sessionId']}").json()["pitchConfusions"][0]
        self.assertEqual((pair["expectedMidi"], pair["playedMidi"]), (60, 59))
        self.assertEqual((pair["expected"], pair["played"]), ("C4", "B3"))
        old = self.client.post("/api/sessions", json={**payload, "stats": {}}).json()
        self.assertNotIn("inputKind", self.client.get(f"/api/sessions/{old['sessionId']}").json()["session"])
        manual = self.client.post("/api/sessions", json={**payload, "isAcoustic": True, "notes": []}).json()
        row = self.client.get(f"/api/sessions/{manual['sessionId']}").json()["session"]
        self.assertEqual(row["inputKind"], "manual")
        self.assertNotIn("acousticInstrument", row)
        self.assertIsNone(row["accuracy"])

    def test_settings_devices_prioritize_and_ws(self) -> None:
        rs = self.client.put("/api/settings", json={"latencyMs": 42, "theme": "light"})
        self.assertEqual(rs.status_code, 200)
        self.assertEqual(rs.json()["latencyMs"], 42)
        self.assertEqual(self.client.get("/api/settings").json()["theme"], "light")

        rd = self.client.post("/api/devices", json={"name": "Custom EWI", "breathCC": "CC11", "latencyMs": 33})
        self.assertEqual(rd.status_code, 200)
        dev_id = rd.json()["id"]
        self.assertEqual(self.client.delete(f"/api/devices/{dev_id}").status_code, 200)

        rp = self.client.post("/api/songs/omens-of-love/prioritize", json={"stage": "full_stems"})
        self.assertEqual(rp.status_code, 200)
        self.assertEqual(rp.json()["stage"], "full_pipeline")

        with self.client.websocket_connect("/ws/jobs") as ws:
            snap = ws.receive_json()
            self.assertEqual(snap["type"], "snapshot")
            ws.send_text("ping")
            snap2 = ws.receive_json()
            self.assertEqual(snap2["type"], "snapshot")

    def test_v2_timemap_fast_bpm_thinning_and_quantize_rules(self) -> None:
        from backend.analysis.quantize import export_musicxml, quantize_melody

        # 1. Fast BPM (>215) thins beats by 2 preserving firstDownbeatIndex alignment
        fast_ss = _make_fake_sheetsage(duration=20.0, bpm=240.0)
        orig_db_time = fast_ss["beats"][1]
        tm = build_timemap(fast_ss)
        self.assertLessEqual(tm.bpm, 130.0)
        self.assertGreaterEqual(tm.bpm, 110.0)
        self.assertAlmostEqual(tm.beats[tm.first_downbeat_index], orig_db_time, delta=1e-4)

        # 2. Quantize: filter <55ms & conf<0.75 spikes, remove steps_prior override, apply 4 legato rules
        tm120 = build_timemap(_make_fake_sheetsage(duration=20.0, bpm=120.0))
        t0 = tm120.tick2t(0)
        raw = [
            # Acoustic spike: 30ms & conf=0.5 -> filtered out
            {"start": t0, "end": t0 + 0.03, "pitch": 90, "track": 0, "confidence": 0.5},
            # Physical legato (Rule 1, gap ~10ms) with wrong steps_prior=1 -> must ignore steps_prior and bridge!
            {"start": t0, "end": t0 + 0.36, "pitch": 60, "track": 0, "steps": 1, "confidence": 0.9},
            {"start": t0 + 0.37, "end": t0 + 0.74, "pitch": 62, "track": 0, "steps": 1, "confidence": 0.9},
            # Rule 2 (1-sixteenth micro-gap, ~100ms, same track, beat-aligned next note at step 8)
            {"start": t0 + 1.0, "end": t0 + 1.375, "pitch": 64, "track": 0, "confidence": 0.9},
            {"start": t0 + 1.5, "end": t0 + 1.875, "pitch": 65, "track": 0, "confidence": 0.9},
            # Rule 4 (phrase-end on 4th sixteenth: starts at step 12, d=3 -> 4, followed by long rest)
            {"start": t0 + 2.0, "end": t0 + 2.5, "pitch": 67, "track": 0, "confidence": 0.9},
        ]
        q_notes = quantize_melody(raw, tm120)
        # Spike filtered
        self.assertTrue(all(n["p"] != 90 for n in q_notes))
        # First note bridged to second note with no gap
        self.assertEqual(q_notes[0]["s"] + q_notes[0]["d"], q_notes[1]["s"])
        # Rule 2 bridged step 8..11 -> 8..12 (gap_s==1 to step 12)
        n_64 = next(n for n in q_notes if n["p"] == 64)
        n_65 = next(n for n in q_notes if n["p"] == 65)
        self.assertEqual(n_64["s"] + n_64["d"], n_65["s"])

        # 3. MusicXML: beams, anacrusis implicit="yes", 0 illegal dotted rests, transposed harmony
        score_6_8 = {
            "meter": [6, 8],
            "key": "C",
            "bar0": -1,
            "bar1": 2,
            "chords": [{"s": 0, "l": "C"}, {"s": 6, "l": "G7/B"}],
            "melody": [
                {"id": "m0001", "s": -2, "d": 2, "p": 67, "tr": 0},  # 8th anacrusis
                {"id": "m0002", "s": 0, "d": 2, "p": 60, "tr": 0},
                {"id": "m0003", "s": 2, "d": 2, "p": 62, "tr": 0},
                {"id": "m0004", "s": 4, "d": 2, "p": 64, "tr": 0},
                {"id": "m0005", "s": 7, "d": 1, "p": 65, "tr": 0},  # preceded by 16th rest (pos=6)
                {"id": "m0006", "s": 8, "d": 2, "p": 67, "tr": 0},
            ],
        }
        xml_str = export_musicxml(score_6_8, transpose_semitones=2)
        root = ET.fromstring(xml_str)
        measures = list(root.iter("measure"))
        self.assertEqual(measures[0].attrib.get("implicit"), "yes")
        self.assertEqual(measures[0].attrib.get("number"), "0")
        self.assertGreater(len(list(root.iter("beam"))), 0)
        # Chord C transposed +2 -> D
        harms = list(root.iter("harmony"))
        self.assertGreaterEqual(len(harms), 2)
        self.assertEqual(harms[0].findtext("./root/root-step"), "D")

    def test_v2_repertoire_decoupling_sessions_undo_curated_and_settings(self) -> None:
        # 1. Settings new defaults
        st = self.client.get("/api/settings").json()
        self.assertEqual(st["instrumentPreset"], "ewi_c")
        self.assertFalse(st["ewiSoftTranspose"])
        self.assertTrue(st["allowOctaveError"])
        self.assertEqual(st["defaultScoreView"], "page")
        self.assertEqual(st["perSongOctave"], {})

        # 2. SongDTO includes repertoire fields (initially false)
        song = self.client.get("/api/songs/omens-of-love").json()
        self.assertFalse(song["inRepertoire"])
        self.assertEqual(song["repertoireStatus"], "queued")
        self.assertIsNone(song["repertoireAddedAt"])

        # 3. Recording a session NEVER auto-adds to in_repertoire
        r_ses = self.client.post(
            "/api/sessions",
            json={
                "songId": "omens-of-love",
                "durationSec": 120,
                "barStart": 0,
                "barEnd": 8,
                "tempoPct": 90,
                "accuracy": 91.0,
                "hit": 10,
            },
        )
        self.assertEqual(r_ses.status_code, 200)
        sid1 = r_ses.json()["sessionId"]
        rep = self.client.get("/api/repertoire").json()
        self.assertEqual(len(rep["repertoire"]), 0)
        self.assertEqual(len(rep["recentUnlisted"]), 1)
        self.assertIsNotNone(rep["continueItem"])

        # 4. Acoustic check-in (nullable accuracy)
        r_ac = self.client.post(
            "/api/sessions",
            json={
                "songId": "omens-of-love",
                "durationSec": 90,
                "barStart": 0,
                "barEnd": 16,
                "tempoPct": 100,
                "isAcoustic": True,
                "accuracy": None,
            },
        )
        self.assertEqual(r_ac.status_code, 200)
        self.assertTrue(r_ac.json()["isAcoustic"])
        self.assertIsNone(r_ac.json()["accuracy"])
        sid_ac = r_ac.json()["sessionId"]

        # 5. GET /api/sessions lists newest-first
        sl = self.client.get("/api/sessions?limit=50").json()
        self.assertEqual(len(sl["sessions"]), 2)
        self.assertEqual(sl["sessions"][0]["id"], sid_ac)
        self.assertTrue(sl["sessions"][0]["isAcoustic"])
        self.assertIsNone(sl["sessions"][0]["accuracy"])

        # 6. DELETE /api/sessions/{id} (Undo) deletes & recomputes progress_cell
        rd = self.client.delete(f"/api/sessions/{sid1}")
        self.assertEqual(rd.status_code, 200)
        self.assertEqual(rd.json()["deleted"], sid1)
        self.assertEqual(len(self.client.get("/api/sessions").json()["sessions"]), 1)
        self.assertEqual(self.client.delete(f"/api/sessions/{sid_ac}").status_code, 200)
        self.assertEqual(len(self.client.get("/api/sessions").json()["sessions"]), 0)

        # 7. POST /api/songs/{id}/repertoire stars song & auto-enqueues unified full_pipeline if incomplete
        r_star = self.client.post(
            "/api/songs/omens-of-love/repertoire",
            json={"inRepertoire": True},
        )
        self.assertEqual(r_star.status_code, 200)
        body = r_star.json()
        self.assertTrue(body["inRepertoire"])
        self.assertEqual(body["repertoireStatus"], "queued")
        self.assertIsNotNone(body["repertoireAddedAt"])
        # Already complete song doesn't need extra job
        self.assertIsNone(body["queuedFullStemsJobId"])

        # Repertoire now lists the starred song even with 0 sessions
        rep2 = self.client.get("/api/repertoire").json()
        self.assertEqual(len(rep2["repertoire"]), 1)
        self.assertEqual(rep2["repertoire"][0]["song"]["id"], "omens-of-love")
        self.assertEqual(rep2["repertoire"][0]["repertoireStatus"], "queued")

        # Session while in_repertoire promotes queued -> learning -> mastered
        self.client.post(
            "/api/sessions",
            json={"songId": "omens-of-love", "durationSec": 60, "barStart": 0, "barEnd": 4, "tempoPct": 80, "accuracy": 70.0, "hit": 7, "miss": 3},
        )
        self.assertEqual(self.client.get("/api/songs/omens-of-love").json()["repertoireStatus"], "learning")

        self.client.post(
            "/api/sessions",
            json={"songId": "omens-of-love", "durationSec": 180, "sectionLabel": "整曲", "tempoPct": 100, "accuracy": 92.0, "hit": 20},
        )
        self.assertEqual(self.client.get("/api/songs/omens-of-love").json()["repertoireStatus"], "mastered")

        # 8. Stale song flag (> 14 days ago)
        old_ts = int(time.time()) - 20 * 86400
        with db.connect(config.db_path(self.data_dir)) as conn:
            conn.execute("UPDATE session SET ended_at = ?, started_at = ? WHERE song_id = ?", (old_ts, old_ts - 60, "omens-of-love"))
        rep_stale = self.client.get("/api/repertoire").json()
        self.assertEqual(len(rep_stale["staleSongs"]), 1)
        self.assertTrue(rep_stale["repertoire"][0]["stale"])

        # 9. Curated segments filter & new fields
        r_cur = self.client.get("/api/segments?curated=1").json()
        r_all = self.client.get("/api/segments?curated=0").json()
        self.assertGreaterEqual(r_all["matched"], r_cur["matched"])
        for seg in r_cur["segments"]:
            self.assertGreaterEqual(seg["noteCount"], 8)
            self.assertGreaterEqual(seg["coverage"], 0.50)
            self.assertGreaterEqual(seg["avgConfidence"], 0.72)
            self.assertNotIn(seg["kind"], ("intro", "outro"))

    def test_v2_local_mp3_media_priority(self) -> None:
        from backend.analysis.mix import find_mix_file, find_stems

        sdir = config.song_dir("omens-of-love", self.data_dir)
        # Create local audio/original.mp3, mix/lead.mp3, mix/backing.mp3, stems/vocals.mp3 + legacy .opus/.flac
        (sdir / "audio").mkdir(parents=True, exist_ok=True)
        (sdir / "mix").mkdir(parents=True, exist_ok=True)
        (sdir / "stems").mkdir(parents=True, exist_ok=True)
        (sdir / "audio" / "original.mp3").write_bytes(b"ID3" + b"\x00" * 512)
        (sdir / "mix" / "lead.opus").write_bytes(b"OggS" + b"\x00" * 128)
        (sdir / "mix" / "lead.mp3").write_bytes(b"ID3" + b"\x00" * 256)
        (sdir / "mix" / "backing.mp3").write_bytes(b"ID3" + b"\x00" * 256)
        (sdir / "stems" / "vocals.flac").write_bytes(b"fLaC" + b"\x00" * 128)
        (sdir / "stems" / "vocals.mp3").write_bytes(b"ID3" + b"\x00" * 256)

        self.assertEqual(find_mix_file(sdir, "lead").suffix, ".mp3")
        self.assertEqual(find_stems(sdir)["vocals"].suffix, ".mp3")

        # Streaming /media/{id}/original serves local audio/original.mp3 as audio/mpeg
        r_orig = self.client.get("/media/omens-of-love/original", headers={"Range": "bytes=0-63"})
        self.assertEqual(r_orig.status_code, 206)
        self.assertEqual(r_orig.headers.get("content-type"), "audio/mpeg")
        self.assertEqual(r_orig.content[:3], b"ID3")

        # Lead, backing, and stem stream as audio/mpeg
        for key in ("lead", "backing", "stems/vocals"):
            r = self.client.get(f"/media/omens-of-love/{key}", headers={"Range": "bytes=0-31"})
            self.assertEqual(r.status_code, 206)
            self.assertEqual(r.headers.get("content-type"), "audio/mpeg")
            self.assertEqual(r.content[:3], b"ID3")

    def test_v2_musicxml_accidentals(self) -> None:
        from backend.analysis.quantize import export_musicxml

        # Key of G major (1 sharp: F#):
        # Bar 0:
        #   - F#4 (66): in key sig -> NO <accidental>
        #   - C#4 (61): chromatic sharp -> <accidental>sharp</accidental>
        #   - C#4 (61) repeated in same bar -> NO duplicate <accidental>
        #   - C4  (60) natural cancelation in same bar -> <accidental>natural</accidental>
        #   - F4  (65) cancels key-sig F# -> <accidental>natural</accidental> (spelled F natural)
        #   - G#4 (68) tied across barline into Bar 1 -> sharp on start, NO accidental on tieStop in Bar 1
        # Bar 1:
        #   - (tieStop G#4 from bar 0): NO <accidental>, sets bar_alter[(G,4)] = 1
        #   - G4  (67) fresh note in Bar 1 after tied G#4 -> <accidental>natural</accidental>
        #   - C#4 (61) in Bar 1 -> <accidental>sharp</accidental> (measure reset!)
        score = {
            "meter": [4, 4],
            "key": "G",
            "bar0": 0,
            "bar1": 2,
            "chords": [],
            "melody": [
                {"id": "m0001", "s": 0, "d": 2, "p": 66, "tr": 0},   # F#4 (in key)
                {"id": "m0002", "s": 2, "d": 2, "p": 61, "tr": 0},   # C#4 (sharp)
                {"id": "m0003", "s": 4, "d": 2, "p": 61, "tr": 0},   # C#4 (repeat -> none)
                {"id": "m0004", "s": 6, "d": 2, "p": 60, "tr": 0},   # C4  (natural cancel)
                {"id": "m0005", "s": 8, "d": 4, "p": 65, "tr": 0},   # F4  (natural cancels key F#)
                {"id": "m0006", "s": 12, "d": 8, "p": 68, "tr": 0},  # G#4 tied across barline (12..20)
                {"id": "m0007", "s": 20, "d": 4, "p": 67, "tr": 0},  # G4  (natural after tied G#4)
                {"id": "m0008", "s": 24, "d": 4, "p": 61, "tr": 0},  # C#4 (sharp again in new bar)
            ],
        }
        xml_str = export_musicxml(score, transpose_semitones=0)
        root = ET.fromstring(xml_str)
        by_id = {el.attrib.get("id"): el for el in root.iter("note")}

        self.assertIsNone(by_id["m0001"].find("accidental"))
        self.assertEqual(by_id["m0002"].findtext("accidental"), "sharp")
        self.assertIsNone(by_id["m0003"].find("accidental"))
        self.assertEqual(by_id["m0004"].findtext("accidental"), "natural")
        self.assertEqual(by_id["m0005"].findtext("accidental"), "natural")
        self.assertEqual(by_id["m0006"].findtext("accidental"), "sharp")
        # Tied continuation in bar 1
        self.assertIn("m0006-t1-0", by_id)
        self.assertIsNone(by_id["m0006-t1-0"].find("accidental"))
        # Fresh G natural after tied G#4 in bar 1
        self.assertEqual(by_id["m0007"].findtext("accidental"), "natural")
        # C#4 in bar 1 needs sharp again after barline reset
        self.assertEqual(by_id["m0008"].findtext("accidental"), "sharp")

        # Verify DTD element order: <accidental> comes after <type> and before <beam>/<notations>
        m2_tags = [child.tag for child in by_id["m0002"]]
        self.assertLess(m2_tags.index("type"), m2_tags.index("accidental"))
        if "beam" in m2_tags:
            self.assertLess(m2_tags.index("accidental"), m2_tags.index("beam"))
        m6_tags = [child.tag for child in by_id["m0006"]]
        self.assertLess(m6_tags.index("type"), m6_tags.index("accidental"))
        self.assertLess(m6_tags.index("accidental"), m6_tags.index("notations"))

        # Flat key check (F major: Bb in key sig; Eb chromatic -> flat; B natural -> natural)
        score_flat = {
            "meter": [4, 4],
            "key": "F",
            "bar0": 0,
            "bar1": 1,
            "chords": [],
            "melody": [
                {"id": "f1", "s": 0, "d": 4, "p": 70, "tr": 0},  # Bb4 (in key -> none)
                {"id": "f2", "s": 4, "d": 4, "p": 63, "tr": 0},  # Eb4 (chromatic -> flat)
                {"id": "f3", "s": 8, "d": 4, "p": 71, "tr": 0},  # B4  (cancels key Bb -> natural)
            ],
        }
        root_f = ET.fromstring(export_musicxml(score_flat, transpose_semitones=0))
        by_f = {el.attrib.get("id"): el for el in root_f.iter("note")}
        self.assertIsNone(by_f["f1"].find("accidental"))
        self.assertEqual(by_f["f2"].findtext("accidental"), "flat")
        self.assertEqual(by_f["f3"].findtext("accidental"), "natural")

    def test_v2_soundfont_serving_and_security(self) -> None:
        sf_dir = self.data_dir / "soundfonts"
        sf_dir.mkdir(parents=True, exist_ok=True)
        fake_sf2 = b"RIFF" + b"\x10\x00\x00\x00" + b"sfbk" + b"\x00" * 128
        (sf_dir / "GeneralUser-GS.sf2").write_bytes(fake_sf2)

        # Full 200 OK with immutable cache header & application/octet-stream
        r200 = self.client.get("/media/soundfonts/GeneralUser-GS.sf2")
        self.assertEqual(r200.status_code, 200)
        self.assertEqual(r200.headers.get("content-type"), "application/octet-stream")
        self.assertIn("immutable", r200.headers.get("cache-control", ""))
        self.assertIn("max-age=31536000", r200.headers.get("cache-control", ""))
        self.assertEqual(r200.content[:4], b"RIFF")
        self.assertEqual(r200.content[8:12], b"sfbk")

        # 206 Partial Content Range support
        r206 = self.client.get("/media/soundfonts/GeneralUser-GS.sf2", headers={"Range": "bytes=0-11"})
        self.assertEqual(r206.status_code, 206)
        self.assertEqual(r206.headers.get("content-type"), "application/octet-stream")
        self.assertIn("immutable", r206.headers.get("cache-control", ""))
        self.assertEqual(r206.content[:4], b"RIFF")
        self.assertEqual(r206.content[8:12], b"sfbk")

        # Reject invalid extension & path traversal
        self.assertEqual(self.client.get("/media/soundfonts/secret.txt").status_code, 400)
        self.assertEqual(self.client.get("/media/soundfonts/..evil.sf2").status_code, 400)
        self.assertIn(self.client.get("/media/soundfonts/..%2Fevil.sf2").status_code, (400, 404))
        self.assertEqual(self.client.get("/media/soundfonts/missing.sf2").status_code, 404)

        # SF3 serving (200 + 206 + immutable + NO gzip on /media/*)
        (sf_dir / "GeneralUser-GS.sf3").write_bytes(fake_sf2)
        rs3 = self.client.get(
            "/media/soundfonts/GeneralUser-GS.sf3",
            headers={"Accept-Encoding": "gzip"},
        )
        self.assertEqual(rs3.status_code, 200)
        self.assertEqual(rs3.headers.get("content-type"), "application/octet-stream")
        self.assertIn("immutable", rs3.headers.get("cache-control", ""))
        self.assertIsNone(rs3.headers.get("content-encoding"))
        self.assertEqual(rs3.content[:4], b"RIFF")
        self.assertEqual(rs3.content[8:12], b"sfbk")

        rs3_206 = self.client.get(
            "/media/soundfonts/GeneralUser-GS.sf3",
            headers={"Range": "bytes=0-11", "Accept-Encoding": "gzip"},
        )
        self.assertEqual(rs3_206.status_code, 206)
        self.assertIsNone(rs3_206.headers.get("content-encoding"))
        self.assertEqual(rs3_206.content[:4], b"RIFF")
        self.assertEqual(rs3_206.content[8:12], b"sfbk")

        # API JSON GZip compression works on /api/songs & /api/songs/{id}/score (>512 bytes)
        rz_songs = self.client.get("/api/songs", headers={"Accept-Encoding": "gzip"})
        self.assertEqual(rz_songs.status_code, 200)
        self.assertEqual(rz_songs.headers.get("content-encoding"), "gzip")
        self.assertEqual(len(rz_songs.json()["songs"]), 1)

        rz_score = self.client.get("/api/songs/omens-of-love/score", headers={"Accept-Encoding": "gzip"})
        self.assertEqual(rz_score.status_code, 200)
        self.assertEqual(rz_score.headers.get("content-encoding"), "gzip")
        self.assertGreater(len(rz_score.json()["melody"]), 10)

    def test_recursive_nas_scan_extensions_symlinks_collisions_and_requeue(self) -> None:
        from backend.library import scan_library

        dummy_bytes = b"RIFF" + b"\x00" * 1024

        # 1. Nested subdirectories + duplicate KNOWN_DEMO_IDS stem + diverse/uppercase audio extensions
        downloads_dir = self.music_dir / "Downloads"
        nested_dir = self.music_dir / "Artists" / "坂本龍一" / "1996\xa0Trio"
        downloads_dir.mkdir(parents=True)
        nested_dir.mkdir(parents=True)

        # Duplicate stem matching KNOWN_DEMO_IDS ("T-SQUARE - Omens Of Love") in subdir -> must NOT collide or drop
        (downloads_dir / "T-SQUARE - Omens Of Love.FLAC").write_bytes(dummy_bytes)
        (downloads_dir / "YOASOBI - 夜に駆ける.Mp3").write_bytes(dummy_bytes)
        (downloads_dir / "Miles Davis - So What.ape").write_bytes(dummy_bytes)
        (nested_dir / "坂本龍一 - Merry Christmas Mr. Lawrence.aiff").write_bytes(dummy_bytes)
        (nested_dir / "Bill Evans - Waltz for Debby.alac").write_bytes(dummy_bytes)
        (nested_dir / "Casiopea - Asayake.wv").write_bytes(dummy_bytes)
        (nested_dir / "fhána - 青空のラプソディ.mka").write_bytes(dummy_bytes)

        # 2. External symlinked directory + circular symlink loop back to root
        ext_share = self.tmp_root / "external_nas_share"
        ext_share.mkdir(parents=True)
        (ext_share / "Chet Baker - Almost Blue.aif").write_bytes(dummy_bytes)
        os.symlink(ext_share, self.music_dir / "LinkedShare")
        os.symlink(self.music_dir, ext_share / "LoopBackToRoot")

        # 3. Ignored NAS metadata/recycle folders, hidden AppleDouble files, and 0-byte corrupt placeholder
        for ignored in ("@eaDir", "#recycle", "$RECYCLE.BIN", ".Trash-1000"):
            ig_dir = self.music_dir / ignored
            ig_dir.mkdir(parents=True)
            (ig_dir / "should_ignore.flac").write_bytes(dummy_bytes)
        (downloads_dir / "._YOASOBI - 夜に駆ける.Mp3").write_bytes(dummy_bytes)
        (downloads_dir / "corrupt_empty.flac").write_bytes(b"")

        # Expected valid files:
        # 1 existing root Omens Of Love.wav + 7 subdir files + 1 symlinked share file = 9 total songs
        r1 = self.client.post("/api/songs/scan")
        self.assertEqual(r1.status_code, 200)
        b1 = r1.json()
        self.assertTrue(b1["ok"])
        self.assertTrue(b1["mountAvailable"])
        self.assertTrue(b1["recursive"])
        self.assertEqual(b1["discovered"], 9)
        self.assertEqual(b1["scanned"], 9)
        self.assertEqual(b1["added"], 8)
        self.assertEqual(b1["total"], 9)
        self.assertEqual(b1["totalSongs"], 9)
        self.assertEqual(b1["queued"], 8)
        self.assertEqual(b1["enqueued"], 8)
        self.assertEqual(b1["counts"]["total"], 9)
        self.assertEqual(b1["counts"]["ready"], 1)
        self.assertEqual(b1["counts"]["queued"], 8)

        # Both Omens Of Love editions exist with distinct IDs
        all_songs = self.client.get("/api/songs").json()["songs"]
        self.assertEqual(len(all_songs), 9)
        omens = [s for s in all_songs if "Omens Of Love" in s["title"]]
        self.assertEqual(len(omens), 2)
        self.assertEqual(len({s["id"] for s in omens}), 2)

        # 4. Second scan is idempotent (0 duplicate jobs created)
        r2 = self.client.post("/api/songs/scan")
        self.assertEqual(r2.status_code, 200)
        b2 = r2.json()
        self.assertEqual(b2["added"], 0)
        self.assertEqual(b2["queued"], 0)
        self.assertEqual(b2["total"], 9)

        # 5. Failed song gets reset & re-enqueued via POST /api/library/scan with requeueFailed/fullRescan
        queued_song_id = next(s["id"] for s in all_songs if not s["hasScore"])
        with db.connect(config.db_path(self.data_dir)) as conn:
            conn.execute(
                "UPDATE song SET status = 'failed', error_msg = 'Transient NFS timeout' WHERE id = ?",
                (queued_song_id,),
            )
            conn.execute(
                "UPDATE job SET status = 'failed', error = 'Transient NFS timeout' WHERE song_id = ?",
                (queued_song_id,),
            )

        self.assertEqual(self.client.get("/api/songs?status=failed").json()["filteredTotal"], 1)

        r3 = self.client.post("/api/library/scan", json={"fullRescan": True, "requeueFailed": True})
        self.assertEqual(r3.status_code, 200)
        b3 = r3.json()
        self.assertEqual(b3["requeuedFailed"], 1)
        self.assertEqual(b3["requeued"], 1)
        self.assertEqual(b3["queued"], 1)
        self.assertEqual(b3["counts"]["failed"], 0)
        self.assertEqual(b3["counts"]["queued"], 8)

        # 6. Unmounted / unreachable NAS directory returns mountAvailable=False (never crashes with 500)
        #    while still requeuing failed DB songs
        with db.connect(config.db_path(self.data_dir)) as conn:
            conn.execute("UPDATE song SET status = 'failed' WHERE id = ?", (queued_song_id,))
            conn.execute("UPDATE job SET status = 'failed' WHERE song_id = ?", (queued_song_id,))
        offline_res = scan_library(
            music_dir=self.tmp_root / "unmounted_nas_device",
            data_dir=self.data_dir,
            requeue_failed=True,
        )
        self.assertTrue(offline_res["ok"])
        self.assertFalse(offline_res["mountAvailable"])
        self.assertIsNotNone(offline_res["mountError"])
        self.assertEqual(offline_res["requeuedFailed"], 1)
        self.assertEqual(offline_res["queued"], 1)

    def test_signature_filter_and_source_intersection_before_pagination(self) -> None:
        keys = ["G", "E minor", "G", "Bb", "F#", "C", "Am"]
        now = int(time.time())
        with db.connect(config.db_path(self.data_dir)) as conn:
            for i, name in enumerate(keys):
                sid = f"signaturecase{i}"
                conn.execute(
                    """INSERT INTO song(id,rel_path,audio_path,file_name,ext,title,key_name,melody_source,
                       status,has_score,has_mix,has_midi,created_at,updated_at)
                       VALUES(?,?,?,?, 'mp3',?,?,?,'full_ready',1,1,1,?,?)""",
                    (sid, sid, sid, sid, sid, name, "mixed" if i == 1 else "inst", now, now),
                )

        url = "/api/songs?q=signaturecase&status=ready&pageSize=1&sort=title"
        result = self.client.get(url + "&page=2&keyPcs=7&source=inst").json()
        self.assertEqual(result["filteredTotal"], 2)
        self.assertEqual(result["songs"][0]["id"], "signaturecase2")
        self.assertEqual(self.client.get(url + "&page=1&keyPcs=7&trackFilter=vocal").json()["filteredTotal"], 1)
        self.assertEqual(self.client.get(url + "&page=1&keyPcs=10,6").json()["filteredTotal"], 2)
        self.assertEqual(self.client.get(url + "&page=1&keyPcs=0").json()["filteredTotal"], 2)
        self.assertEqual(self.client.get(url + "&keyPcs=12").status_code, 422)

    def test_one_vocal_note_excludes_instrumental_and_upgrades_old_labels(self) -> None:
        from backend.analysis.difficulty import evaluate_song_difficulty
        score_path = config.song_dir("omens-of-love", self.data_dir) / "derived" / "score.json"
        score = json.loads(score_path.read_text(encoding="utf-8"))
        for note in score["melody"]:
            note["tr"] = 1
        self.assertEqual(evaluate_song_difficulty(score)["melodySource"], "inst")
        score["melody"][0]["tr"] = 0
        self.assertEqual(evaluate_song_difficulty(score)["melodySource"], "mixed")
        with db.connect(config.db_path(self.data_dir)) as conn:
            conn.execute("UPDATE song SET melody_source='inst'")
            conn.execute("UPDATE segment SET melody_source='mixed'")
        db.init_db(config.db_path(self.data_dir))
        self.assertEqual(self.client.get("/api/songs?source=inst").json()["songs"], [])
        self.assertEqual(self.client.get("/api/songs?source=vocal").json()["songs"][0]["melody"], "mixed")
        self.assertEqual(self.client.get("/api/segments?source=inst").json()["segments"], [])
        self.assertTrue(self.client.get("/api/segments?source=vocal").json()["segments"])

    def test_songs_server_pagination_filters_and_backward_compat(self) -> None:
        now = int(time.time())
        genres_cycle = ("Jazz", "Anime / J-Pop", "C-Pop", "Fusion")
        melody_cycle = ("vocal", "inst", "mixed")
        status_cycle = ("full_ready", "score_ready", "queued", "processing", "failed")

        with db.connect(config.db_path(self.data_dir)) as conn:
            for i in range(1, 25):
                st = status_cycle[i % len(status_cycle)]
                has_sc = 1 if st in ("full_ready", "score_ready") else 0
                has_st = 1 if st == "full_ready" else 0
                conn.execute(
                    """
                    INSERT INTO song (
                        id, rel_path, audio_path, file_name, ext, size_bytes,
                        title, artist, album, duration, genre, bpm, difficulty, best_key_difficulty,
                        melody_source, status, has_score, has_stems, hue, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, 'flac', 2048, ?, ?, ?, 180.0, ?, ?, ?, ?, ?, ?, ?, ?, 60, ?, ?)
                    """,
                    (
                        f"s_page_{i:02d}",
                        f"SubFolder_{i % 3}/Track_{i:02d}.flac",
                        str(self.music_dir / f"Track_{i:02d}.flac"),
                        f"Track_{i:02d}.flac",
                        f"Song Title {i:02d}",
                        f"Artist {(i % 5) + 1}",
                        f"SpecialAlbum_{(i % 4) + 1}",
                        genres_cycle[i % len(genres_cycle)],
                        90 + i * 4,
                        (i % 9) + 1,
                        max(1, (i % 9)),
                        melody_cycle[i % len(melody_cycle)],
                        st,
                        has_sc,
                        has_st,
                        now + i,
                        now + i,
                    ),
                )

        # Total songs in DB = 1 ("omens-of-love") + 24 = 25
        # 1. Legacy unpaginated call (no `page` query param) returns all 25 songs
        r_all = self.client.get("/api/songs?sort=title").json()
        self.assertFalse(r_all["paginated"])
        self.assertEqual(r_all["total"], 25)
        self.assertEqual(r_all["filteredTotal"], 25)
        self.assertEqual(r_all["counts"]["total"], 25)
        self.assertEqual(len(r_all["songs"]), 25)
        full_ids = [s["id"] for s in r_all["songs"]]

        # 2. SQL paginated calls (pageSize=10 -> 3 pages: 10 + 10 + 5)
        p1 = self.client.get("/api/songs?page=1&pageSize=10&sort=title").json()
        p2 = self.client.get("/api/songs?page=2&pageSize=10&sort=title").json()
        p3 = self.client.get("/api/songs?page=3&pageSize=10&sort=title").json()
        p4 = self.client.get("/api/songs?page=4&pageSize=10&sort=title").json()

        self.assertTrue(p1["paginated"])
        self.assertEqual(p1["total"], 25)
        self.assertEqual(p1["filteredTotal"], 25)
        self.assertEqual(p1["page"], 1)
        self.assertEqual(p1["pageSize"], 10)
        self.assertEqual(p1["totalPages"], 3)
        self.assertEqual(len(p1["songs"]), 10)
        self.assertEqual(len(p2["songs"]), 10)
        self.assertEqual(len(p3["songs"]), 5)
        self.assertEqual(len(p4["songs"]), 0)
        self.assertEqual(
            [s["id"] for s in p1["songs"]] + [s["id"] for s in p2["songs"]] + [s["id"] for s in p3["songs"]],
            full_ids,
        )

        # 3. Search `q` across album & rel_path + multi-token + wildcard literal safety
        r_album = self.client.get("/api/songs?page=1&pageSize=50&q=SpecialAlbum_2").json()
        self.assertGreater(r_album["filteredTotal"], 0)
        self.assertTrue(all("SpecialAlbum_2" in s["album"] for s in r_album["songs"]))

        r_path = self.client.get("/api/songs?page=1&pageSize=50&q=SubFolder_1%20Artist").json()
        self.assertGreater(r_path["filteredTotal"], 0)
        self.assertTrue(all("SubFolder_1/" in (s["relPath"] or "") for s in r_path["songs"]))

        # Literal '%' in q must NOT match everything
        r_pct = self.client.get("/api/songs?page=1&pageSize=50&q=%25").json()
        self.assertEqual(r_pct["filteredTotal"], 0)

        # 4. Status filters & trackFilter
        counts = p1["counts"]
        self.assertEqual(
            counts["ready"] + counts["processing"] + counts["queued"] + counts["failed"],
            counts["total"],
        )
        r_ready = self.client.get("/api/songs?page=1&pageSize=5&status=ready").json()
        self.assertEqual(r_ready["filteredTotal"], counts["ready"])
        self.assertEqual(r_ready["counts"]["total"], 25)
        self.assertTrue(all(s["status"] == "ready" for s in r_ready["songs"]))

        r_failed = self.client.get("/api/songs?page=1&pageSize=50&status=failed").json()
        self.assertEqual(r_failed["filteredTotal"], counts["failed"])
        self.assertTrue(all(s["rawStatus"] == "failed" for s in r_failed["songs"]))

        r_vocal = self.client.get("/api/songs?page=1&pageSize=50&trackFilter=vocal").json()
        self.assertTrue(all(s["melody"] != "inst" for s in r_vocal["songs"]))
        r_inst = self.client.get("/api/songs?page=1&pageSize=50&trackFilter=inst").json()
        self.assertTrue(all(s["melody"] == "inst" for s in r_inst["songs"]))

        # 5. Recent sort puts newly practiced song #1 on page 1
        self.client.post(
            "/api/sessions",
            json={
                "songId": "s_page_05",
                "durationSec": 60,
                "barStart": 0,
                "barEnd": 4,
                "tempoPct": 90,
                "accuracy": 88.0,
                "hit": 8,
            },
        )
        r_recent = self.client.get("/api/songs?page=1&pageSize=5&sort=recent").json()
        self.assertEqual(r_recent["songs"][0]["id"], "s_page_05")
        self.assertEqual(r_recent["songs"][0]["sessions"], 1)

    def test_v2_media_160k_webp_covers_etag_304_and_no_raw_flac(self) -> None:
        import math
        import struct
        import wave
        import zlib
        from mutagen.mp3 import MP3

        from backend.analysis.mix import MP3_BITRATE, encode_mp3_320

        # 1. Default bitrate is 160k
        self.assertEqual(MP3_BITRATE, "160k")

        # 2. Create a valid 1-second 44.1kHz stereo WAV file
        real_wav = self.music_dir / "Real Artist - Real Track.wav"
        sr = 44100
        n_frames = sr
        pcm = bytearray()
        for i in range(n_frames):
            val = int(16000 * math.sin(2.0 * math.pi * 440.0 * i / sr))
            pcm.extend(struct.pack("<hh", val, val))
        with wave.open(str(real_wav), "wb") as wf:
            wf.setnchannels(2)
            wf.setsampwidth(2)
            wf.setframerate(sr)
            wf.writeframes(bytes(pcm))

        # Backward-compatible alias encode_mp3_320 encodes at 160kbps
        alias_mp3 = self.tmp_root / "alias_test.mp3"
        self.assertTrue(encode_mp3_320(real_wav, alias_mp3))
        alias_kbps = MP3(str(alias_mp3)).info.bitrate / 1000.0
        self.assertGreaterEqual(alias_kbps, 128.0)
        self.assertLessEqual(alias_kbps, 192.0)

        # Register song pointing to real WAV with NO local audio/original.mp3
        now = int(time.time())
        with db.connect(config.db_path(self.data_dir)) as conn:
            conn.execute(
                """
                INSERT INTO song (
                    id, rel_path, audio_path, file_name, ext, size_bytes,
                    title, artist, duration, has_cover, genre, status, hue, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 'wav', ?, 'Real Track', 'Real Artist', 1.0, 1, 'Pop', 'queued', 12, ?, ?)
                """,
                ("s_real_wav", real_wav.name, str(real_wav), real_wav.name, real_wav.stat().st_size, now, now),
            )

        # GET /media/{id}/original must transcode to local 160kbps MP3 before streaming 206
        r_orig = self.client.get("/media/s_real_wav/original", headers={"Range": "bytes=0-127"})
        self.assertEqual(r_orig.status_code, 206)
        self.assertEqual(r_orig.headers.get("content-type"), "audio/mpeg")
        self.assertEqual(r_orig.headers.get("accept-ranges"), "bytes")
        self.assertIn("max-age=86400", r_orig.headers.get("cache-control", ""))
        self.assertTrue(r_orig.headers.get("etag"))
        self.assertTrue(r_orig.headers.get("last-modified"))
        local_mp3 = config.song_dir("s_real_wav", self.data_dir) / "audio" / "original.mp3"
        self.assertTrue(local_mp3.is_file())
        orig_kbps = MP3(str(local_mp3)).info.bitrate / 1000.0
        self.assertLessEqual(orig_kbps, 192.0)

        # ETag / If-None-Match -> 304 Not Modified on audio
        r_full = self.client.get("/media/s_real_wav/original")
        self.assertEqual(r_full.status_code, 200)
        audio_etag = r_full.headers["etag"]
        r_304 = self.client.get("/media/s_real_wav/original", headers={"If-None-Match": audio_etag})
        self.assertEqual(r_304.status_code, 304)
        self.assertEqual(r_304.content, b"")

        # Large corrupt lossless FLAC (>1 MB) must NEVER be raw-streamed to browser (returns 503)
        big_flac = self.music_dir / "Big Corrupt.flac"
        big_flac.write_bytes(b"fLaC" + b"\x00" * (1200 * 1024))
        with db.connect(config.db_path(self.data_dir)) as conn:
            conn.execute(
                """
                INSERT INTO song (
                    id, rel_path, audio_path, file_name, ext, size_bytes,
                    title, artist, duration, genre, status, hue, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 'flac', ?, 'Big Corrupt', 'NAS', 10.0, 'Pop', 'queued', 12, ?, ?)
                """,
                ("s_big_flac", big_flac.name, str(big_flac), big_flac.name, big_flac.stat().st_size, now, now),
            )
        r_big = self.client.get("/media/s_big_flac/original")
        self.assertEqual(r_big.status_code, 503)

        # 3. Valid PNG written as cover.jpg -> on-demand WebP cover_sm.webp & cover_md.webp + ETag/304 + ?v= immutable
        def _make_png(w: int, h: int) -> bytes:
            def _chunk(tag: bytes, data: bytes) -> bytes:
                crc = zlib.crc32(tag + data) & 0xFFFFFFFF
                return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

            ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
            row = b"\x00" + bytes([i % 256 for i in range(w * 3)])
            raw = row * h
            return (
                b"\x89PNG\r\n\x1a\n"
                + _chunk(b"IHDR", ihdr)
                + _chunk(b"IDAT", zlib.compress(raw, level=1))
                + _chunk(b"IEND", b"")
            )

        sdir = config.song_dir("s_real_wav", self.data_dir)
        sdir.mkdir(parents=True, exist_ok=True)
        orig_cover_bytes = _make_png(320, 320)
        (sdir / "cover.jpg").write_bytes(orig_cover_bytes)

        # coverUrl in song list & detail includes ?v={updated_at}
        detail = self.client.get("/api/songs/s_real_wav").json()
        self.assertEqual(detail["coverUrl"], f"/media/s_real_wav/cover?v={now}")
        self.assertEqual(detail["mediaUrls"]["cover"], f"/media/s_real_wav/cover?v={now}")

        # Default /media/{id}/cover generates & returns cover_sm.webp (image/webp, 7d cache)
        r_sm = self.client.get("/media/s_real_wav/cover")
        self.assertEqual(r_sm.status_code, 200)
        self.assertEqual(r_sm.headers.get("content-type"), "image/webp")
        self.assertEqual(r_sm.content[:4], b"RIFF")
        self.assertEqual(r_sm.content[8:12], b"WEBP")
        self.assertIn("max-age=604800", r_sm.headers.get("cache-control", ""))
        self.assertTrue((sdir / "cover_sm.webp").is_file())

        # ETag / 304 with both exact and weak ETag
        sm_etag = r_sm.headers["etag"]
        self.assertEqual(
            self.client.get("/media/s_real_wav/cover", headers={"If-None-Match": sm_etag}).status_code,
            304,
        )
        self.assertEqual(
            self.client.get("/media/s_real_wav/cover", headers={"If-None-Match": f"W/{sm_etag}"}).status_code,
            304,
        )

        # ?size=md&v=... generates cover_md.webp with immutable cache
        r_md = self.client.get(f"/media/s_real_wav/cover?v={now}&size=md")
        self.assertEqual(r_md.status_code, 200)
        self.assertEqual(r_md.headers.get("content-type"), "image/webp")
        self.assertEqual(r_md.content[8:12], b"WEBP")
        self.assertIn("immutable", r_md.headers.get("cache-control", ""))
        self.assertIn("max-age=31536000", r_md.headers.get("cache-control", ""))
        self.assertTrue((sdir / "cover_md.webp").is_file())

        # ?size=orig returns original cover file bytes
        r_orig_cov = self.client.get("/media/s_real_wav/cover?size=orig")
        self.assertEqual(r_orig_cov.status_code, 200)
        self.assertEqual(r_orig_cov.content, orig_cover_bytes)

    def test_v2_density_difficulty_decoupled_from_bpm_and_syncopation(self) -> None:
        from backend.analysis.difficulty import (
            compute_density_metrics,
            compute_segment_features,
            evaluate_song_difficulty,
        )

        # 1. High BPM (200) sparse ballad with 6s interlude rest & pure 8th-note grid (s % 4 in (0, 2))
        sparse_notes = []
        # Phrase 1: 8 notes over ~8.4s (1 note every 1.2s)
        for i in range(8):
            t = 1.0 + i * 1.2
            sparse_notes.append(
                {"s": i * 2, "d": 2, "p": 64 + (i % 4), "t": t, "tEnd": t + 0.9, "tr": 0, "confidence": 0.9}
            )
        # 6s silence gap (10.3s -> 16.3s), then Phrase 2: 8 notes over ~8.4s
        for i in range(8):
            t = 16.5 + i * 1.2
            sparse_notes.append(
                {"s": 32 + i * 2, "d": 2, "p": 67 + (i % 3), "t": t, "tEnd": t + 0.9, "tr": 0, "confidence": 0.9}
            )

        # Same notes WITHOUT the 6s rest (continuous) -> activeNps must match closely (rest > 2.5s excluded!)
        sparse_no_gap = []
        for i in range(16):
            t = 1.0 + i * 1.2
            sparse_no_gap.append(
                {"s": i * 2, "d": 2, "p": 64 + (i % 4), "t": t, "tEnd": t + 0.9, "tr": 0, "confidence": 0.9}
            )

        a_gap, p_gap, e_gap = compute_density_metrics(sparse_notes, 0.0, 40.0)
        a_nogap, p_nogap, e_nogap = compute_density_metrics(sparse_no_gap, 0.0, 22.0)
        self.assertAlmostEqual(a_gap, a_nogap, delta=0.15)
        self.assertLess(e_gap, 1.5)

        # 2. Low BPM (90) dense virtuosic passage (~6 notes/sec) with 16th-note offbeats (s % 4 in (1, 3))
        dense_notes = []
        for i in range(72):
            t = 0.5 + i * (1.0 / 6.0)
            dense_notes.append(
                {"s": i, "d": 1, "p": 60 + (i % 12), "t": t, "tEnd": t + 0.14, "tr": 1, "confidence": 0.92}
            )

        feat_sparse_fast_bpm = compute_segment_features(sparse_notes, 0.0, 40.0, bpm=200.0, concert_key="C")
        feat_sparse_slow_bpm = compute_segment_features(sparse_notes, 0.0, 40.0, bpm=70.0, concert_key="C")
        feat_dense_slow_bpm = compute_segment_features(dense_notes, 0.0, 14.0, bpm=90.0, concert_key="C")

        # Complete BPM decoupling: identical notes at BPM 70 vs BPM 200 give identical difficulty & speed radar
        self.assertEqual(feat_sparse_fast_bpm["difficulty"], feat_sparse_slow_bpm["difficulty"])
        self.assertEqual(feat_sparse_fast_bpm["notesPerSec"], feat_sparse_slow_bpm["notesPerSec"])
        self.assertEqual(feat_sparse_fast_bpm["peakNotesPerSec"], feat_sparse_slow_bpm["peakNotesPerSec"])
        self.assertEqual(feat_sparse_fast_bpm["effectiveNps"], feat_sparse_slow_bpm["effectiveNps"])
        self.assertEqual(feat_sparse_fast_bpm["radar"][0], feat_sparse_slow_bpm["radar"][0])

        # High BPM sparse must be easy (1-2), low BPM dense must be hard (9-10)
        self.assertLessEqual(feat_sparse_fast_bpm["difficulty"], 2)
        self.assertGreaterEqual(feat_dense_slow_bpm["difficulty"], 9)
        self.assertGreaterEqual(feat_dense_slow_bpm["difficulty"] - feat_sparse_fast_bpm["difficulty"], 7)

        # Syncopation bugfix: pure 8th-note grid (s % 4 in (0, 2)) has syncopation == 0.0,
        # while 16th-note grid (half of notes on s % 4 in (1, 3)) has syncopation == 0.5
        self.assertEqual(feat_sparse_fast_bpm["syncopation"], 0.0)
        self.assertAlmostEqual(feat_dense_slow_bpm["syncopation"], 0.5, delta=0.02)

        # Song-level evaluation exposes activeNps / peakNps / effectiveNps and reflects density order
        song_sparse = evaluate_song_difficulty({"melody": sparse_notes, "bpm": 200.0, "key": "C", "duration": 40.0})
        song_dense = evaluate_song_difficulty({"melody": dense_notes, "bpm": 90.0, "key": "C", "duration": 14.0})
        self.assertLessEqual(song_sparse["difficulty"], 2)
        self.assertGreaterEqual(song_dense["difficulty"], 9)
        self.assertGreater(song_dense["effectiveNps"], song_sparse["effectiveNps"] * 4)

    def test_v2_segments_pagination_length_modes_combos_and_sort(self) -> None:
        from backend.analysis.segments import build_combos

        # 1. Verify build_combos generates 12..32 bar combo segments from adjacent playable sections
        steps_per_bar = 16
        # 5 contiguous 8-bar sections (bars 0..40) at 120 BPM (2s per bar -> 16s per section)
        melody = []
        for bar in range(40):
            for k in range(4):
                s = bar * steps_per_bar + k * 4
                t = bar * 2.0 + k * 0.5
                melody.append(
                    {
                        "s": s,
                        "d": 3,
                        "p": 62 + ((bar + k) % 10),
                        "t": round(t, 3),
                        "tEnd": round(t + 0.42, 3),
                        "tr": 0,
                        "confidence": 0.9,
                    }
                )
        score_mock = {"bpm": 120.0, "key": "C", "meter": [4, 4], "stepsPerBar": steps_per_bar, "melody": melody}
        sec_defs = [
            ("Intro", "intro", 0, 8),
            ("Verse", "verse", 8, 16),
            ("Pre-Chorus", "pre", 16, 24),
            ("Chorus", "chorus", 24, 32),
            ("Chorus 2", "chorus", 32, 40),
        ]
        sections = [
            {
                "id": f"combo-demo-s{idx}",
                "songId": "combo-demo",
                "level": "section",
                "label": lbl,
                "kind": knd,
                "bar0": b0,
                "bar1": b1,
                "bars": b1 - b0,
                "tickStart": b0 * steps_per_bar * 120,
                "tickEnd": b1 * steps_per_bar * 120,
                "tStart": b0 * 2.0,
                "tEnd": b1 * 2.0,
                "bpm": 120,
                "noteCount": 32,
                "avgConfidence": 0.9,
                "melodyCoverage": 0.75,
            }
            for idx, (lbl, knd, b0, b1) in enumerate(sec_defs)
        ]
        combos = build_combos("combo-demo", score_mock, sections, inst_id="alto")
        self.assertGreater(len(combos), 0)
        for c in combos:
            self.assertEqual(c["level"], "combo")
            self.assertGreaterEqual(c["bars"], 12)
            self.assertLessEqual(c["bars"], 32)
            self.assertIn("+", c["label"])
            self.assertNotIn("Intro", c["label"])
            self.assertGreaterEqual(c["melodyCoverage"], 0.50)

        # 2. Seed 30 curated segments across short (4-8), standard (8-16), and long/combo (12-32) into SQLite
        now = int(time.time())
        with db.connect(config.db_path(self.data_dir)) as conn:
            conn.execute(
                """
                INSERT INTO song (
                    id, rel_path, audio_path, file_name, ext, size_bytes,
                    title, artist, duration, genre, bpm, key_name, difficulty, best_key_difficulty,
                    melody_source, status, has_score, has_stems, has_mix, has_midi, instrument, hue, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 'mp3', 1024, ?, ?, 180.0, 'Jazz', 120.0, 'C', 5, 5, 'vocal', 'full_ready', 1, 1, 1, 1, 'alto', 20, ?, ?)
                """,
                ("seg-test-song", "seg_test.mp3", str(self.audio_file), "seg_test.mp3", "Combo Test Song", "Test Band", now, now),
            )
            seg_rows = []
            # 10 short sections (4..6 bars), 10 standard sections (8..12 bars), 10 long combos (16..24 bars)
            for i in range(10):
                b_cnt = 4 + (i % 3)
                diff = (i % 5) + 1
                nps = round(1.2 + i * 0.25, 2)
                seg_rows.append(
                    (
                        f"seg-short-{i}", "seg-test-song", "section", f"Verse {i+1}", "verse",
                        i * 8, i * 8 + b_cnt, b_cnt, 0, b_cnt * 1920, 0.0, float(b_cnt * 2),
                        "vocal", 110 + i * 2, nps, 5, 0.1, 2.0, 62, 74, "C", 0.9, 20, 0.9, 0.8,
                        diff, "[0.3,0.3,0.1,0.3,0.1,0.2]", '["长音"]',
                        json.dumps({"notesPerSec": nps, "peakNotesPerSec": nps + 0.5, "effectiveNps": nps + 0.2}),
                        "[]",
                    )
                )
            for i in range(10):
                b_cnt = 8 + (i % 5)  # 8..12
                diff = (i % 6) + 3
                nps = round(2.2 + i * 0.3, 2)
                seg_rows.append(
                    (
                        f"seg-std-{i}", "seg-test-song", "section", f"Chorus {i+1}", "chorus",
                        100 + i * 16, 100 + i * 16 + b_cnt, b_cnt, 0, b_cnt * 1920, 10.0, 10.0 + float(b_cnt * 2),
                        "vocal", 120 + i * 3, nps, 7, 0.2, 3.0, 60, 76, "C", 0.92, 36, 0.92, 0.85,
                        diff, "[0.5,0.4,0.2,0.4,0.1,0.3]", '["大跳"]',
                        json.dumps({"notesPerSec": nps, "peakNotesPerSec": nps + 0.6, "effectiveNps": nps + 0.3}),
                        "[]",
                    )
                )
            for i in range(10):
                b_cnt = 16 + (i % 5) * 2  # 16..24
                diff = (i % 5) + 5
                nps = round(3.0 + i * 0.35, 2)
                # Make last 2 out-of-range for alto (pitch 36..96) to test fitOnly pagination
                p_lo, p_hi = (36, 96) if i >= 8 else (60, 76)
                seg_rows.append(
                    (
                        f"seg-combo-{i}", "seg-test-song", "combo", f"Pre-Chorus {i+1} + Chorus {i+1}", "chorus",
                        300 + i * 32, 300 + i * 32 + b_cnt, b_cnt, 0, b_cnt * 1920, 20.0, 20.0 + float(b_cnt * 2),
                        "vocal", 128 + i * 2, nps, 9, 0.25, 4.0, p_lo, p_hi, "C", 0.93, 64, 0.93, 0.88,
                        diff, "[0.6,0.5,0.3,0.5,0.1,0.4]", '["快速经过句","大跳"]',
                        json.dumps({"notesPerSec": nps, "peakNotesPerSec": nps + 0.8, "effectiveNps": nps + 0.4}),
                        "[]",
                    )
                )
            conn.executemany(
                """
                INSERT INTO segment (
                    id, song_id, level, label, kind, bar_start, bar_end, bars,
                    tick_start, tick_end, t_start, t_end, melody_source,
                    bpm_median, notes_per_sec, max_leap, syncopation, longest_breath_sec,
                    pitch_min, pitch_max, key_name, confidence, note_count, avg_confidence, melody_coverage,
                    difficulty, radar_json, tags_json, features_json, preview_notes_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                seg_rows,
            )

        # 3. Server pagination across lengthMode=all (q="Combo Test Song" -> 30 segments, pageSize=12 -> 3 pages: 12+12+6)
        p1 = self.client.get("/api/segments?q=Combo%20Test%20Song&lengthMode=all&page=1&pageSize=12&sort=diff_asc").json()
        p2 = self.client.get("/api/segments?q=Combo%20Test%20Song&lengthMode=all&page=2&pageSize=12&sort=diff_asc").json()
        p3 = self.client.get("/api/segments?q=Combo%20Test%20Song&lengthMode=all&page=3&pageSize=12&sort=diff_asc").json()
        self.assertTrue(p1["paginated"])
        self.assertEqual(p1["filteredTotal"], 30)
        self.assertEqual(p1["page"], 1)
        self.assertEqual(p1["pageSize"], 12)
        self.assertEqual(p1["totalPages"], 3)
        self.assertEqual([len(p1["segments"]), len(p2["segments"]), len(p3["segments"])], [12, 12, 6])
        all_paged = p1["segments"] + p2["segments"] + p3["segments"]
        self.assertEqual(len({s["id"] for s in all_paged}), 30)

        # Check new DTO fields
        sample = all_paged[0]
        self.assertIsInstance(sample["bars"], list)
        self.assertEqual(len(sample["bars"]), 2)
        self.assertIsInstance(sample["barCount"], int)
        self.assertGreater(sample["durationSec"], 0)
        self.assertGreater(sample["notesPerSec"], 0)
        self.assertGreater(sample["peakNotesPerSec"], 0)
        self.assertIn(sample["level"], ("section", "combo", "phrase"))

        # Check sort orders
        diffs_asc = [s["difficulty"] for s in all_paged]
        self.assertEqual(diffs_asc, sorted(diffs_asc))

        r_desc = self.client.get("/api/segments?q=Combo%20Test%20Song&lengthMode=all&page=1&pageSize=30&sort=diff_desc").json()
        diffs_desc = [s["difficulty"] for s in r_desc["segments"]]
        self.assertEqual(diffs_desc, sorted(diffs_desc, reverse=True))

        r_bars = self.client.get("/api/segments?q=Combo%20Test%20Song&lengthMode=all&page=1&pageSize=30&sort=bars_desc").json()
        bars_desc = [s["barCount"] for s in r_bars["segments"]]
        self.assertEqual(bars_desc, sorted(bars_desc, reverse=True))

        r_nps = self.client.get("/api/segments?q=Combo%20Test%20Song&lengthMode=all&page=1&pageSize=30&sort=nps_asc").json()
        nps_asc = [s["notesPerSec"] for s in r_nps["segments"]]
        self.assertEqual(nps_asc, sorted(nps_asc))

        # 4. Length mode filtering: short (4..8), standard (8..16), long (12..32 with combos)
        r_short = self.client.get("/api/segments?q=Combo%20Test%20Song&lengthMode=short&page=1&pageSize=50").json()
        self.assertGreater(r_short["filteredTotal"], 0)
        self.assertTrue(all(4 <= s["barCount"] <= 8 for s in r_short["segments"]))

        r_std = self.client.get("/api/segments?q=Combo%20Test%20Song&lengthMode=standard&page=1&pageSize=50").json()
        self.assertGreater(r_std["filteredTotal"], 0)
        self.assertTrue(all(8 <= s["barCount"] <= 16 for s in r_std["segments"]))

        r_long = self.client.get("/api/segments?q=Combo%20Test%20Song&lengthMode=long&page=1&pageSize=50").json()
        self.assertGreater(r_long["filteredTotal"], 0)
        self.assertTrue(all(12 <= s["barCount"] <= 32 for s in r_long["segments"]))
        self.assertTrue(any(s["level"] == "combo" for s in r_long["segments"]))

        # 5. fitOnly + tags dynamic filter pagination
        r_fit = self.client.get(
            "/api/segments?q=Combo%20Test%20Song&lengthMode=long&instrument=alto&fitOnly=true&page=1&pageSize=50"
        ).json()
        self.assertEqual(r_fit["filteredTotal"], r_long["filteredTotal"] - 2)
        self.assertTrue(all(s["fit"] for s in r_fit["segments"]))

        # Literal '%' in q must not match everything
        r_pct = self.client.get("/api/segments?q=%25&page=1&pageSize=24").json()
        self.assertEqual(r_pct["filteredTotal"], 0)

    def test_strict_unified_pipeline_forbids_half_processed_songs(self) -> None:
        """Strictly verify that half-processed (score-only, no stems/mix/midi) songs can NEVER be ready."""
        now = int(time.time())
        half_id = "half-done-song"
        half_audio = self.music_dir / "Artist - Half Done.wav"
        half_audio.write_bytes(b"RIFF" + b"\x00" * 4096)

        with db.connect(config.db_path(self.data_dir)) as conn:
            conn.execute(
                """
                INSERT INTO song (
                    id, rel_path, audio_path, file_name, ext, size_bytes,
                    title, artist, duration, genre, status, hue, created_at, updated_at
                ) VALUES (?, ?, ?, ?, 'wav', 4100, 'Half Done', 'Artist', 40.0, 'Pop', 'queued', 15, ?, ?)
                """,
                (half_id, half_audio.name, str(half_audio), half_audio.name, now, now),
            )

        # 1. Running only process_score_stage MUST NOT mark status as 'ready' or 'score_ready'
        sdir = config.song_dir(half_id, self.data_dir)
        (sdir / "analysis").mkdir(parents=True, exist_ok=True)
        (sdir / "analysis" / "sheetsage.json").write_text(json.dumps(_make_fake_sheetsage()), encoding="utf-8")
        res_score = process_score_stage(half_id, data_dir=self.data_dir)
        self.assertEqual(res_score["status"], "queued")

        # 2. Strict process_full_stage MUST raise RuntimeError when stems/mix/midi are missing
        with self.assertRaises(RuntimeError):
            process_full_stage(half_id, data_dir=self.data_dir, strict=True)

        # 3. Even if a legacy DB row has status='score_ready', API MUST NOT treat it as ready or expose its segments
        with db.connect(config.db_path(self.data_dir)) as conn:
            conn.execute(
                "UPDATE song SET status = 'score_ready', has_score = 1, has_stems = 0, has_mix = 0, has_midi = 0 WHERE id = ?",
                (half_id,),
            )

        dto = self.client.get(f"/api/songs/{half_id}").json()
        self.assertEqual(dto["status"], "queued")
        self.assertNotEqual(dto["status"], "ready")

        ready_list = self.client.get("/api/songs?status=ready").json()
        ready_ids = [s["id"] for s in ready_list["songs"]]
        self.assertIn("omens-of-love", ready_ids)
        self.assertNotIn(half_id, ready_ids)
        self.assertEqual(ready_list["counts"]["ready"], 1)
        self.assertEqual(ready_list["counts"]["queued"], 1)

        seg_res = self.client.get(f"/api/segments?q=Half%20Done&curated=0").json()
        self.assertEqual(len(seg_res["segments"]), 0)

        # 4. Scan strictly normalizes legacy 'score_ready' -> 'queued' and enqueues unified 'full_pipeline'
        #    even if a legacy client passes includeFull=False
        scan_res = self.client.post("/api/songs/scan", json={"enqueue": True, "includeFull": False}).json()
        self.assertEqual(scan_res["queued"], 1)
        with db.connect(config.db_path(self.data_dir)) as conn:
            row = conn.execute("SELECT status FROM song WHERE id = ?", (half_id,)).fetchone()
            self.assertEqual(row["status"], "queued")
            job = conn.execute(
                "SELECT stage, status FROM job WHERE song_id = ? AND status = 'queued'", (half_id,)
            ).fetchone()
            self.assertIsNotNone(job)
            self.assertEqual(job["stage"], "full_pipeline")

        # 5. Starring an incomplete song also keeps/bumps unified full_pipeline job
        star_res = self.client.post(f"/api/songs/{half_id}/repertoire", json={"inRepertoire": True}).json()
        self.assertIsNotNone(star_res["queuedFullStemsJobId"])

        # 6. Upload enqueues a single unified full_pipeline job
        up = self.client.post(
            "/api/songs/upload",
            files={"file": ("New Track.wav", b"RIFF" + b"\x00" * 4096, "audio/wav")},
        )
        self.assertEqual(up.status_code, 200)
        up_id = up.json()["id"]
        with db.connect(config.db_path(self.data_dir)) as conn:
            jobs = conn.execute("SELECT stage, status FROM job WHERE song_id = ?", (up_id,)).fetchall()
            self.assertEqual(len(jobs), 1)
            self.assertEqual(jobs[0]["stage"], "full_pipeline")


if __name__ == "__main__":
    unittest.main()
