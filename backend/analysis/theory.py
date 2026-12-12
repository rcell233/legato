"""Music theory helpers, pitch spelling, instrument definitions & Decision D2 auto-fit."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable, Sequence

# Circle of fifths major keys: (name, pitch_class, fifths)
KEYS_MAJOR = [
    ("C", 0, 0),
    ("G", 7, 1),
    ("D", 2, 2),
    ("A", 9, 3),
    ("E", 4, 4),
    ("B", 11, 5),
    ("F#", 6, 6),
    ("Db", 1, -5),
    ("Ab", 8, -4),
    ("Eb", 3, -3),
    ("Bb", 10, -2),
    ("F", 5, -1),
]

NAME_TO_PC: dict[str, int] = {
    "C": 0, "B#": 0,
    "C#": 1, "Db": 1, "DB": 1,
    "D": 2,
    "D#": 3, "Eb": 3, "EB": 3,
    "E": 4, "Fb": 4,
    "F": 5, "E#": 5,
    "F#": 6, "Gb": 6, "GB": 6,
    "G": 7,
    "G#": 8, "Ab": 8, "AB": 8,
    "A": 9,
    "A#": 10, "Bb": 10, "BB": 10,
    "B": 11, "Cb": 11,
}

PC_TO_KEY = {pc: (name, fifths) for name, pc, fifths in KEYS_MAJOR}

SHARP_SPELLING = [
    ("C", 0), ("C", 1), ("D", 0), ("D", 1), ("E", 0), ("F", 0),
    ("F", 1), ("G", 0), ("G", 1), ("A", 0), ("A", 1), ("B", 0),
]
FLAT_SPELLING = [
    ("C", 0), ("D", -1), ("D", 0), ("E", -1), ("E", 0), ("F", 0),
    ("G", -1), ("G", 0), ("A", -1), ("A", 0), ("B", -1), ("B", 0),
]


@dataclass(frozen=True)
class InstrumentDef:
    id: str
    name: str
    short: str
    transpose: int  # written = concert + transpose
    low: int  # comfortable written MIDI low
    high: int  # comfortable written MIDI high


INSTRUMENTS: list[InstrumentDef] = [
    InstrumentDef("concert", "实际音高 (C)", "Concert", 0, 48, 96),
    InstrumentDef("soprano", "高音萨克斯 B♭", "Soprano", 2, 58, 89),
    InstrumentDef("alto", "中音萨克斯 E♭", "Alto", 9, 58, 89),
    InstrumentDef("tenor", "次中音萨克斯 B♭", "Tenor", 14, 58, 89),
    InstrumentDef("bari", "上低音萨克斯 E♭", "Bari", 21, 58, 89),
]
SAX_IDS = ("soprano", "alto", "tenor", "bari")
INST_MAP = {i.id: i for i in INSTRUMENTS}


def inst_by_id(inst_id: str) -> InstrumentDef:
    return INST_MAP.get(inst_id, INST_MAP["alto"])


def parse_key_name(raw: str | None) -> tuple[str, int, int, str]:
    """Parse key strings like 'C Major', 'F# minor', 'Eb:maj', 'A:minor', 'Bb'.
    Returns (major_key_name_for_signature, major_pc, fifths, mode).
    """
    if not raw:
        return ("C", 0, 0, "major")
    s = str(raw).strip().replace("♭", "b").replace("♯", "#")
    mode = "major"
    lower = s.lower()
    if "min" in lower or (len(s) >= 2 and s.endswith("m") and not lower.endswith("dim")):
        mode = "minor"
    root = s.split(":")[0].split()[0]
    if root.endswith("m") and len(root) > 1 and root not in ("Am", "Bm", "Cm", "Dm", "Em", "Fm", "Gm"):
        pass
    if len(root) >= 2 and root[-1] == "m":
        root = root[:-1]
        mode = "minor"
    # Normalize capitalization: first char upper, second char b/#
    if not root:
        return ("C", 0, 0, "major")
    norm = root[0].upper() + (root[1:].lower() if len(root) > 1 else "")
    pc = NAME_TO_PC.get(norm, 0)
    # Relative major for key signature
    rel_major_pc = (pc + 3) % 12 if mode == "minor" else pc
    name, fifths = PC_TO_KEY[rel_major_pc]
    return (name, rel_major_pc, fifths, mode)


def key_for_pc(pc: int) -> tuple[str, int]:
    return PC_TO_KEY[pc % 12]


def transpose_key(key_name: str, semitones: int) -> tuple[str, int]:
    _, pc, _, _ = parse_key_name(key_name)
    return key_for_pc(pc + semitones)


def spell_pitch(midi: int, fifths: int) -> tuple[str, int, int]:
    """Return (step, alter, octave) for a MIDI pitch in a given key signature (fifths)."""
    pc = midi % 12
    octave = midi // 12 - 1
    table = FLAT_SPELLING if fifths < 0 else SHARP_SPELLING
    step, alter = table[pc]
    return (step, alter, octave)


def estimate_key_from_pitches(pitches: Sequence[int]) -> str:
    """Krumhansl-Schmuckler major key fallback when model doesn't emit a key."""
    if not pitches:
        return "C"
    # Major key profile
    prof = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
    hist = [0.0] * 12
    for p in pitches:
        hist[int(p) % 12] += 1.0
    best_pc = 0
    best_score = -1e9
    for pc in range(12):
        score = sum(hist[(pc + i) % 12] * prof[i] for i in range(12))
        if score > best_score:
            best_score = score
            best_pc = pc
    name, _ = key_for_pc(best_pc)
    return name


def format_chord_label(text: str | None) -> str | None:
    if not text:
        return None
    t = str(text).strip()
    if t in ("N", "X", "none", "None", ""):
        return None
    root, _, rest = t.partition(":")
    qual, _, bass = rest.partition("/")
    if "/" in root:
        root, bass = root.split("/", 1)
    q_map = {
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
        "maj6": "6",
        "maj9": "maj9",
        "min9": "m9",
    }
    q = q_map.get(qual, qual)
    # Keep readable accidental symbols
    lab = root.replace("b", "♭").replace("#", "♯") + q
    if bass:
        lab += "/" + bass.replace("b", "♭").replace("#", "♯")
    return lab


@dataclass
class InstrumentFit:
    inst_id: str
    octave: int
    out_of_range: float
    palm: float
    low_stack: float
    score: float


def fit_instrument(pitches: Sequence[int], inst: InstrumentDef, extra_semitones: int = 0) -> InstrumentFit:
    if not pitches:
        return InstrumentFit(inst.id, 0, 0.0, 0.0, 0.0, 0.0)
    best: InstrumentFit | None = None
    n = float(len(pitches))
    for octave in (0, -12, 12):
        out = 0
        palm = 0
        low = 0
        ledger = 0
        s = 0
        shift = inst.transpose + octave + extra_semitones
        for p in pitches:
            w = p + shift
            s += w
            if w < inst.low or w > inst.high:
                out += 1
            if w >= 86:
                palm += 1
            if w <= 61:
                low += 1
            if w > 81 or w < 60:
                ledger += 1
        score = (
            (out / n) * 10.0
            + (palm / n) * 2.0
            + (low / n) * 1.2
            + (ledger / n) * 1.5
            + abs(s / n - 71.0) / 12.0
            + (0.4 if octave != 0 else 0.0)
        )
        cand = InstrumentFit(inst.id, octave, out / n, palm / n, low / n, score)
        if best is None or cand.score < best.score:
            best = cand
    assert best is not None
    return best


def auto_instrument(pitches: Sequence[int]) -> InstrumentFit:
    fits = [fit_instrument(pitches, INST_MAP[sid]) for sid in SAX_IDS]
    fits.sort(key=lambda f: f.score)
    return fits[0]


def best_transpose_for_instrument(
    pitches: Sequence[int], concert_key: str, inst_id: str
) -> tuple[int, InstrumentFit, int]:
    """Evaluate transpositions -6..+5 semitones for an instrument.
    Returns (best_offset, best_fit, written_fifths).
    """
    inst = inst_by_id(inst_id)
    _, base_pc, _, _ = parse_key_name(concert_key)
    best_off = 0
    best_cost = 1e9
    best_fit = fit_instrument(pitches, inst, 0)
    best_fifths = key_for_pc(base_pc + inst.transpose)[1]
    for off in range(-6, 6):
        f = fit_instrument(pitches, inst, off)
        _, fifths = key_for_pc(base_pc + inst.transpose + off)
        # Prefer fewer accidentals + comfortable range + slight preference for 0 offset when tied
        key_pen = max(0, abs(fifths) - 2) * 0.45
        cost = f.score + key_pen + (0.0 if off == 0 else 0.15)
        if cost < best_cost:
            best_cost = cost
            best_off = off
            best_fit = f
            best_fifths = fifths
    return best_off, best_fit, best_fifths


def key_accidentals_for_instrument(concert_key: str, inst_id: str, key_offset: int = 0) -> int:
    inst = inst_by_id(inst_id)
    _, pc, _, _ = parse_key_name(concert_key)
    _, fifths = key_for_pc(pc + inst.transpose + key_offset)
    return abs(fifths)
