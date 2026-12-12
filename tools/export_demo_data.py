#!/usr/bin/env python3
"""Export compact demo JSON files from precomputed SheetSage + Tsumugi run folders.

Usage:
    python tools/export_demo_data.py --runs-dir /path/to/runs --out-dir ./demo_out
    SCORE_LIB_PRECOMPUTED_RUNS_DIR=/path/to/runs python tools/export_demo_data.py --out-dir ./demo_out
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

import mido
import numpy as np
import pretty_midi


def _slugify(text: str) -> str:
    slug = re.sub(r"[^A-Za-z0-9]+", "-", text).strip("-").lower()
    return slug or "song"


def chords_from_midi(path: Path) -> list[tuple[float, str]]:
    mf = mido.MidiFile(path)
    pm = pretty_midi.PrettyMIDI(str(path))
    out: list[tuple[float, str]] = []
    for tr in mf.tracks:
        tick = 0
        for msg in tr:
            tick += msg.time
            if msg.is_meta and msg.type == "marker":
                out.append((pm.tick_to_time(tick), msg.text))
    return out


def chord_label(text: str) -> str | None:
    if text in ("N", "X"):
        return None
    root, _, rest = text.partition(":")
    qual, _, bass = rest.partition("/")
    if "/" in root:
        root, bass = root.split("/")
    q = {
        "": "",
        "maj": "",
        "min": "m",
        "m": "m",
        "7": "7",
        "maj7": "maj7",
        "min7": "m7",
        "m7": "m7",
        "dim": "dim",
        "aug": "aug",
        "sus4": "sus4",
        "sus2": "sus2",
        "m7-5": "m7♭5",
        "hdim7": "m7♭5",
        "add9": "add9",
        "6": "6",
        "min6": "m6",
        "9": "9",
        "dim7": "dim7",
    }.get(qual, qual)
    lab = root.replace("b", "♭").replace("#", "♯") + q
    if bass:
        lab += "/" + bass.replace("b", "♭").replace("#", "♯")
    return lab


def export_run(run_dir: Path, out_dir: Path) -> bool:
    sheetsage_files = sorted(run_dir.glob("*.sheetsage.json"))
    midi_path = run_dir / "source.mid"
    if not sheetsage_files or not midi_path.is_file():
        return False

    name = run_dir.name
    slug = _slugify(name)
    d = json.loads(sheetsage_files[0].read_text(encoding="utf-8"))
    beats = np.array(d["beats"])
    idx = np.arange(len(beats), dtype=float)
    first_db = d["downbeats"][0]
    db_index = int(np.argmin(np.abs(beats - first_db)))

    def t2b(t: float) -> float:
        return (
            float(
                np.interp(
                    t,
                    beats,
                    idx,
                    left=(t - beats[0]) / (beats[1] - beats[0]),
                    right=idx[-1] + (t - beats[-1]) / (beats[-1] - beats[-2]),
                )
            )
            - db_index
        )

    notes = []
    for i, n in enumerate(d["melody"]):
        b = t2b(n["start"])
        q = round(b * 4)
        dur = max(1, int(n["steps"]))
        notes.append(
            dict(
                id=f"n{i}",
                s=q,
                d=dur,
                p=n["pitch"],
                tr=n["track"],
                t=round(n["start"], 3),
                te=round(n["end"], 3),
            )
        )
    notes.sort(key=lambda n: n["s"])
    clean = []
    for n in notes:
        if clean and n["s"] <= clean[-1]["s"]:
            continue
        if clean and clean[-1]["s"] + clean[-1]["d"] > n["s"]:
            clean[-1]["d"] = n["s"] - clean[-1]["s"]
        clean.append(n)

    chords = []
    for t, text in chords_from_midi(midi_path):
        lab = chord_label(text)
        b = t2b(t)
        s = round(b * 2) * 2
        if lab and (not chords or chords[-1]["l"] != lab):
            chords.append(dict(s=s, l=lab))

    pm = pretty_midi.PrettyMIDI(str(midi_path))
    tracks = []
    for inst in pm.instruments:
        if not inst.notes:
            continue
        tracks.append(
            dict(
                name=inst.name,
                program=inst.program,
                drum=inst.is_drum,
                notes=[
                    [round(x.start, 3), round(x.end - x.start, 3), x.pitch, x.velocity]
                    for x in inst.notes
                ],
            )
        )

    ks = pm.key_signature_changes
    key = pretty_midi.key_number_to_key_name(ks[0].key_number) if ks else "C Major"
    artist, _, title = name.partition(" - ")
    if not title:
        title, artist = name, "Unknown"

    out = dict(
        slug=slug,
        title=title,
        artist=artist,
        duration=d["duration"],
        beats=[round(x, 4) for x in d["beats"]],
        firstDownbeatIndex=db_index,
        meter=[4, 4],
        key=key,
        melody=clean,
        chords=chords,
        tracks=tracks,
    )
    out = json.loads(json.dumps(out, default=int))
    (out_dir / f"{slug}.json").write_text(
        json.dumps(out, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    print(f"{slug}: {len(clean)} notes, {len(chords)} chords, {len(tracks)} tracks, key={key}")
    return True


def main() -> int:
    parser = argparse.ArgumentParser(description="Export demo JSON files from precomputed transcription runs.")
    parser.add_argument(
        "--runs-dir",
        type=Path,
        default=Path(os.environ.get("SCORE_LIB_PRECOMPUTED_RUNS_DIR", "")) if os.environ.get("SCORE_LIB_PRECOMPUTED_RUNS_DIR") else None,
        help="Directory containing per-song run folders (*.sheetsage.json + source.mid)",
    )
    parser.add_argument("--out-dir", type=Path, required=True, help="Output directory for exported JSON files")
    args = parser.parse_args()

    if not args.runs_dir or not args.runs_dir.is_dir():
        print("Error: provide a valid --runs-dir or set SCORE_LIB_PRECOMPUTED_RUNS_DIR.", file=sys.stderr)
        return 1

    args.out_dir.mkdir(parents=True, exist_ok=True)
    exported = 0
    for child in sorted(p for p in args.runs_dir.iterdir() if p.is_dir()):
        if export_run(child, args.out_dir):
            exported += 1
    print(f"Exported {exported} run(s) to {args.out_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
