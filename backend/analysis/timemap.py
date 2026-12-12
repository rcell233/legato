"""Beat grid -> piecewise-linear TimeMap construction (docs/03)."""
from __future__ import annotations

from bisect import bisect_right
from typing import Any

PPQ = 480


class TimeMap:
    """Piecewise-linear bijection between audio seconds (t) and score ticks (PPQ=480)."""

    def __init__(
        self,
        anchors: list[tuple[float, int]],
        bars: list[dict[str, Any]],
        beats: list[float],
        first_downbeat_index: int,
        pickup_ticks: int,
        bpm: float,
        meter: list[int],
        source: dict[str, Any] | None = None,
    ) -> None:
        self.anchors = anchors  # sorted [(t_sec, tick)]
        self.bars = bars
        self.beats = beats
        self.first_downbeat_index = first_downbeat_index
        self.pickup_ticks = pickup_ticks
        self.bpm = bpm
        self.meter = meter
        self.source = source or {"beats": "sheetsage2-refined", "edited": False}
        self._ts = [a[0] for a in anchors]
        self._qs = [a[1] for a in anchors]

    def t2tick(self, t: float) -> float:
        ts, qs = self._ts, self._qs
        n = len(ts)
        if n == 0:
            return t * (self.bpm / 60.0) * PPQ
        if n == 1:
            return qs[0] + (t - ts[0]) * (self.bpm / 60.0) * PPQ
        if t <= ts[0]:
            dt = max(1e-6, ts[1] - ts[0])
            return qs[0] + (t - ts[0]) / dt * (qs[1] - qs[0])
        if t >= ts[-1]:
            dt = max(1e-6, ts[-1] - ts[-2])
            return qs[-1] + (t - ts[-1]) / dt * (qs[-1] - qs[-2])
        i = bisect_right(ts, t) - 1
        i = max(0, min(n - 2, i))
        dt = max(1e-6, ts[i + 1] - ts[i])
        return qs[i] + (t - ts[i]) / dt * (qs[i + 1] - qs[i])

    def t2q(self, t: float) -> float:
        """Audio seconds -> quarter notes."""
        return self.t2tick(t) / PPQ

    def tick2t(self, tick: float) -> float:
        ts, qs = self._ts, self._qs
        n = len(ts)
        if n == 0:
            return tick / PPQ / (self.bpm / 60.0)
        if n == 1:
            return ts[0] + (tick - qs[0]) / PPQ / (self.bpm / 60.0)
        if tick <= qs[0]:
            dq = max(1e-6, qs[1] - qs[0])
            return ts[0] + (tick - qs[0]) / dq * (ts[1] - ts[0])
        if tick >= qs[-1]:
            dq = max(1e-6, qs[-1] - qs[-2])
            return ts[-1] + (tick - qs[-1]) / dq * (ts[-1] - ts[-2])
        i = bisect_right(qs, tick) - 1
        i = max(0, min(n - 2, i))
        dq = max(1e-6, qs[i + 1] - qs[i])
        return ts[i] + (tick - qs[i]) / dq * (ts[i + 1] - ts[i])

    def q2t(self, q: float) -> float:
        """Quarter notes -> audio seconds."""
        return self.tick2t(q * PPQ)

    def t2sixteenth(self, t: float) -> float:
        """Audio seconds -> sixteenth-note steps (4 per quarter)."""
        return self.t2tick(t) / (PPQ / 4)

    def sixteenth2t(self, s: float) -> float:
        """Sixteenth-note steps -> audio seconds."""
        return self.tick2t(s * (PPQ / 4))

    def to_dict(self) -> dict[str, Any]:
        return {
            "version": 1,
            "ppq": PPQ,
            "bpm": round(self.bpm, 2),
            "meter": self.meter,
            "firstDownbeatIndex": self.first_downbeat_index,
            "pickupTicks": self.pickup_ticks,
            "beats": [round(b, 4) for b in self.beats],
            "anchors": [[round(t, 4), int(q)] for t, q in self.anchors],
            "bars": self.bars,
            "source": self.source,
        }

    @classmethod
    def from_dict(cls, d: dict[str, Any]) -> "TimeMap":
        return cls(
            anchors=[(float(a[0]), int(a[1])) for a in d.get("anchors", [])],
            bars=list(d.get("bars", [])),
            beats=[float(b) for b in d.get("beats", [])],
            first_downbeat_index=int(d.get("firstDownbeatIndex", 0)),
            pickup_ticks=int(d.get("pickupTicks", 0)),
            bpm=float(d.get("bpm", 120.0)),
            meter=list(d.get("meter", [4, 4])),
            source=d.get("source"),
        )


def _parse_meter(raw_meter: Any) -> list[int]:
    if isinstance(raw_meter, (list, tuple)) and len(raw_meter) == 2:
        return [max(1, int(raw_meter[0])), max(1, int(raw_meter[1]))]
    if isinstance(raw_meter, str) and "/" in raw_meter:
        a, b = raw_meter.split("/", 1)
        try:
            return [max(1, int(a)), max(1, int(b))]
        except ValueError:
            pass
    return [4, 4]


def build_timemap(sheetsage: dict[str, Any], edited: bool = False) -> TimeMap:
    """Build a strictly monotonic TimeMap from SheetSage output."""
    raw_beats = [float(b) for b in (sheetsage.get("beats") or [])]
    # Deduplicate and sort strictly increasing beats
    beats: list[float] = []
    for b in sorted(raw_beats):
        if not beats or b > beats[-1] + 0.05:
            beats.append(b)

    duration = float(sheetsage.get("duration") or (beats[-1] + 1.0 if beats else 180.0))
    if len(beats) < 2:
        # Synthetic 120 BPM fallback when beat tracker failed
        step = 0.5
        beats = [round(i * step, 4) for i in range(max(4, int(duration / step)))]

    # Determine meter
    raw_bars = sheetsage.get("bars") or []
    raw_meters = sheetsage.get("meters") or []
    if raw_bars and isinstance(raw_bars[0], dict):
        meter = _parse_meter(raw_bars[0].get("meter") or [raw_bars[0].get("beats", 4), raw_bars[0].get("unit", 4)])
    elif raw_meters:
        m0 = raw_meters[0]
        if isinstance(m0, dict):
            meter = _parse_meter(m0.get("meter") or [m0.get("beats", 4), m0.get("unit", 4)])
        else:
            meter = _parse_meter(m0)
    else:
        meter = [4, 4]

    # Determine first downbeat index
    raw_downbeats = [float(x) for x in (sheetsage.get("downbeats") or [])]
    if not raw_downbeats and raw_bars:
        raw_downbeats = [float(b["start"]) for b in raw_bars if isinstance(b, dict) and "start" in b]
    if raw_downbeats:
        first_db = raw_downbeats[0]
        db_idx = min(range(len(beats)), key=lambda i: abs(beats[i] - first_db))
    else:
        db_idx = 0

    # Median BPM from beat intervals — if raw_beat_bpm > 215, thin beats (every 2nd beat
    # preserving firstDownbeatIndex alignment) and rebuild anchors/bars so notation & BPM match.
    intervals = sorted(beats[i + 1] - beats[i] for i in range(len(beats) - 1) if beats[i + 1] > beats[i])
    med_dt = intervals[len(intervals) // 2] if intervals else 0.5
    raw_beat_bpm = 60.0 / max(0.1, med_dt)

    thinned = False
    while raw_beat_bpm > 215.0 and len(beats) >= 4:
        parity = db_idx % 2
        beats = [b for i, b in enumerate(beats) if i % 2 == parity]
        db_idx = db_idx // 2
        thinned = True
        intervals = sorted(beats[i + 1] - beats[i] for i in range(len(beats) - 1) if beats[i + 1] > beats[i])
        med_dt = intervals[len(intervals) // 2] if intervals else 0.5
        raw_beat_bpm = 60.0 / max(0.1, med_dt)

    # Tick duration per beat: 4 / unit * PPQ (for 4/4 -> 480; for 6/8 -> 240 if unit=8)
    beat_ticks = int(round(PPQ * (4.0 / max(1, meter[1]))))
    # Map bar start times to beat indices to support meter changes (skip raw_bars when thinned
    # since raw_bars were indexed to double-time beats; rebuild bars cleanly from thinned beats)
    bar_beat_map: dict[int, list[int]] = {}
    if not thinned:
        for b in raw_bars:
            if isinstance(b, dict) and "start" in b:
                bi = min(range(len(beats)), key=lambda i: abs(beats[i] - float(b["start"])))
                bar_beat_map[bi] = _parse_meter(b.get("meter") or [b.get("beats", meter[0]), b.get("unit", meter[1])])

    # Build anchors relative to db_idx -> tick 0
    anchors: list[tuple[float, int]] = []
    # Backward from db_idx for pickup beats
    cur_tick = 0
    pre_ticks: dict[int, int] = {db_idx: 0}
    for i in range(db_idx - 1, -1, -1):
        cur_tick -= beat_ticks
        pre_ticks[i] = cur_tick
    for i in range(0, db_idx):
        anchors.append((beats[i], pre_ticks[i]))

    # Forward from db_idx
    cur_tick = 0
    cur_meter = list(meter)
    cur_beat_ticks = int(round(PPQ * (4.0 / max(1, cur_meter[1]))))
    bars: list[dict[str, Any]] = []
    bar_idx = 1
    beats_since_bar = 0
    for i in range(db_idx, len(beats)):
        if i in bar_beat_map:
            cur_meter = bar_beat_map[i]
            cur_beat_ticks = int(round(PPQ * (4.0 / max(1, cur_meter[1]))))
            bars.append(
                {
                    "index": bar_idx,
                    "tick": cur_tick,
                    "t": round(beats[i], 4),
                    "meter": list(cur_meter),
                }
            )
            bar_idx += 1
            beats_since_bar = 0
        elif not bar_beat_map and beats_since_bar % max(1, cur_meter[0]) == 0:
            bars.append(
                {
                    "index": bar_idx,
                    "tick": cur_tick,
                    "t": round(beats[i], 4),
                    "meter": list(cur_meter),
                }
            )
            bar_idx += 1
            beats_since_bar = 0

        anchors.append((beats[i], cur_tick))
        cur_tick += cur_beat_ticks
        beats_since_bar += 1

    pickup_ticks = abs(pre_ticks.get(0, 0))

    bpm = raw_beat_bpm
    if bpm < 45:
        bpm *= 2.0

    return TimeMap(
        anchors=anchors,
        bars=bars,
        beats=beats,
        first_downbeat_index=db_idx,
        pickup_ticks=pickup_ticks,
        bpm=round(bpm, 2),
        meter=meter,
        source={"beats": "sheetsage2-refined", "edited": edited},
    )
