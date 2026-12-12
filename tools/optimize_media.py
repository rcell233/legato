#!/usr/bin/env python3
"""Batch, idempotent, multi-process media optimizer for Score Library SSD cache.

1. Generates cover_sm.webp (160x160, q=78) and cover_md.webp (480x480, q=82) from cover.jpg/png.
2. Re-encodes >192kbps audio/original.mp3, mix/backing.mp3, mix/lead.mp3 to streaming-friendly
   160kbps CBR MP3 (44.1kHz, Xing/Info header) using atomic temp-file + os.replace.

Usage:
    python tools/optimize_media.py
    python tools/optimize_media.py --covers-only
    python tools/optimize_media.py --audio-only --workers 8
"""
from __future__ import annotations

import argparse
import concurrent.futures
import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DATA_DIR = Path(os.environ.get("SCORE_LIB_DATA_DIR") or (REPO_ROOT / "data"))


def _probe_mp3_bitrate_kbps(path: Path) -> float | None:
    """Fast MP3 bitrate check (kbps) via mutagen header read with ffprobe fallback."""
    try:
        from mutagen.mp3 import MP3

        info = MP3(str(path)).info
        if info and getattr(info, "bitrate", 0) > 0:
            return float(info.bitrate) / 1000.0
    except Exception:
        pass

    try:
        res = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-select_streams",
                "a:0",
                "-show_entries",
                "stream=bit_rate",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                str(path),
            ],
            capture_output=True,
            text=True,
            timeout=15,
        )
        raw = res.stdout.strip()
        if res.returncode == 0 and raw and raw.isdigit():
            return float(int(raw)) / 1000.0
    except Exception:
        pass
    return None


def _find_original_cover(song_dir: Path) -> Path | None:
    for name in ("cover.jpg", "cover.png", "cover.jpeg"):
        p = song_dir / name
        try:
            if p.is_file() and p.stat().st_size > 0:
                return p
        except OSError:
            continue
    return None


def _optimize_cover_song(args: tuple[str, bool, bool]) -> dict[str, Any]:
    song_dir_s, force, dry_run = args
    song_dir = Path(song_dir_s)
    src = _find_original_cover(song_dir)
    if src is None:
        return {"status": "none"}

    orig_size = src.stat().st_size
    sm_path = song_dir / "cover_sm.webp"
    md_path = song_dir / "cover_md.webp"

    need_sm = force or not (sm_path.is_file() and sm_path.stat().st_size > 0)
    need_md = force or not (md_path.is_file() and md_path.stat().st_size > 0)

    if not need_sm and not need_md:
        return {
            "status": "skipped",
            "orig_bytes": orig_size,
            "sm_bytes": sm_path.stat().st_size,
            "md_bytes": md_path.stat().st_size,
        }

    if dry_run:
        return {"status": "would_convert", "orig_bytes": orig_size, "sm_bytes": 0, "md_bytes": 0}

    pid = os.getpid()
    tmp_sm = song_dir / f"cover_sm.{pid}.tmp.webp"
    tmp_md = song_dir / f"cover_md.{pid}.tmp.webp"

    try:
        if need_sm and need_md:
            cmd = [
                "ffmpeg",
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                str(src),
                "-filter_complex",
                (
                    "split=2[a][b];"
                    "[a]scale=160:160:force_original_aspect_ratio=increase:flags=lanczos,crop=160:160[sm];"
                    "[b]scale=480:480:force_original_aspect_ratio=increase:flags=lanczos,crop=480:480[md]"
                ),
                "-map",
                "[sm]",
                "-frames:v",
                "1",
                "-c:v",
                "libwebp",
                "-quality",
                "78",
                "-compression_level",
                "4",
                "-f",
                "webp",
                str(tmp_sm),
                "-map",
                "[md]",
                "-frames:v",
                "1",
                "-c:v",
                "libwebp",
                "-quality",
                "82",
                "-compression_level",
                "4",
                "-f",
                "webp",
                str(tmp_md),
            ]
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
            if (
                res.returncode == 0
                and tmp_sm.is_file()
                and tmp_sm.stat().st_size > 0
                and tmp_md.is_file()
                and tmp_md.stat().st_size > 0
            ):
                os.replace(tmp_sm, sm_path)
                os.replace(tmp_md, md_path)
                return {
                    "status": "converted",
                    "orig_bytes": orig_size,
                    "sm_bytes": sm_path.stat().st_size,
                    "md_bytes": md_path.stat().st_size,
                }
            return {"status": "failed", "song": song_dir.name, "error": res.stderr.strip()[:200]}

        # Generate only the missing one
        targets = []
        if need_sm:
            targets.append((sm_path, tmp_sm, 160, 78))
        if need_md:
            targets.append((md_path, tmp_md, 480, 82))
        for dst, tmp, dim, q in targets:
            cmd = [
                "ffmpeg",
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                str(src),
                "-frames:v",
                "1",
                "-vf",
                f"scale={dim}:{dim}:force_original_aspect_ratio=increase:flags=lanczos,crop={dim}:{dim}",
                "-c:v",
                "libwebp",
                "-quality",
                str(q),
                "-compression_level",
                "4",
                "-f",
                "webp",
                str(tmp),
            ]
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
            if res.returncode != 0 or not tmp.is_file() or tmp.stat().st_size <= 0:
                return {"status": "failed", "song": song_dir.name, "error": res.stderr.strip()[:200]}
            os.replace(tmp, dst)

        return {
            "status": "converted",
            "orig_bytes": orig_size,
            "sm_bytes": sm_path.stat().st_size,
            "md_bytes": md_path.stat().st_size,
        }
    except Exception as exc:
        return {"status": "failed", "song": song_dir.name, "error": str(exc)[:200]}
    finally:
        for t in (tmp_sm, tmp_md):
            if t.exists():
                try:
                    t.unlink()
                except OSError:
                    pass


def _optimize_audio_file(args: tuple[str, str, str, float, bool, bool]) -> dict[str, Any]:
    path_s, kind, bitrate, threshold_kbps, force, dry_run = args
    path = Path(path_s)
    try:
        before_bytes = path.stat().st_size
    except OSError:
        return {"status": "failed", "kind": kind, "path": path_s, "error": "stat failed"}

    kbps = _probe_mp3_bitrate_kbps(path)
    if not force and kbps is not None and kbps <= threshold_kbps:
        return {
            "status": "skipped",
            "kind": kind,
            "before_bytes": before_bytes,
            "after_bytes": before_bytes,
            "kbps": kbps,
        }

    if dry_run:
        return {
            "status": "would_convert",
            "kind": kind,
            "before_bytes": before_bytes,
            "after_bytes": before_bytes,
            "kbps": kbps,
        }

    tmp = path.with_name(f"{path.stem}.{os.getpid()}.tmp.mp3")
    cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(path),
        "-vn",
        "-c:a",
        "libmp3lame",
        "-b:a",
        bitrate,
        "-ar",
        "44100",
        "-compression_level",
        "5",
        "-write_xing",
        "1",
        "-f",
        "mp3",
        str(tmp),
    ]
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
        if res.returncode != 0 or not tmp.is_file() or tmp.stat().st_size <= 0:
            return {
                "status": "failed",
                "kind": kind,
                "path": path_s,
                "before_bytes": before_bytes,
                "after_bytes": before_bytes,
                "error": res.stderr.strip()[:200],
            }
        after_bytes = tmp.stat().st_size
        os.replace(tmp, path)
        return {
            "status": "converted",
            "kind": kind,
            "before_bytes": before_bytes,
            "after_bytes": after_bytes,
            "kbps": kbps,
        }
    except Exception as exc:
        return {
            "status": "failed",
            "kind": kind,
            "path": path_s,
            "before_bytes": before_bytes,
            "after_bytes": before_bytes,
            "error": str(exc)[:200],
        }
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def optimize_covers(songs_dir: Path, workers: int, force: bool, dry_run: bool) -> dict[str, Any]:
    t0 = time.monotonic()
    song_dirs = sorted(p for p in songs_dir.iterdir() if p.is_dir())
    tasks = [(str(d), force, dry_run) for d in song_dirs]

    converted = skipped = failed = 0
    orig_total = sm_total = md_total = 0
    errors: list[str] = []

    with concurrent.futures.ProcessPoolExecutor(max_workers=workers) as pool:
        for res in pool.map(_optimize_cover_song, tasks, chunksize=8):
            st = res["status"]
            if st == "none":
                continue
            if st == "converted":
                converted += 1
                orig_total += res["orig_bytes"]
                sm_total += res["sm_bytes"]
                md_total += res["md_bytes"]
            elif st == "skipped":
                skipped += 1
                orig_total += res["orig_bytes"]
                sm_total += res["sm_bytes"]
                md_total += res["md_bytes"]
            elif st == "would_convert":
                converted += 1
                orig_total += res["orig_bytes"]
            else:
                failed += 1
                errors.append(f"{res.get('song')}: {res.get('error')}")

    elapsed = time.monotonic() - t0
    total_with_cover = converted + skipped
    print(
        f"[COVERS] done in {elapsed:.1f}s | total={total_with_cover} converted={converted} skipped={skipped} failed={failed}"
    )
    if total_with_cover > 0 and not dry_run:
        print(
            f"  orig : {orig_total / 1048576:8.2f} MB (avg {orig_total / total_with_cover / 1024:6.1f} KB)\n"
            f"  sm   : {sm_total / 1048576:8.2f} MB (avg {sm_total / total_with_cover / 1024:6.1f} KB, "
            f"{orig_total / max(1, sm_total):.1f}x smaller)\n"
            f"  md   : {md_total / 1048576:8.2f} MB (avg {md_total / total_with_cover / 1024:6.1f} KB, "
            f"{orig_total / max(1, md_total):.1f}x smaller)"
        )
    for err in errors[:10]:
        print(f"  [ERROR] {err}", file=sys.stderr)
    return {
        "converted": converted,
        "skipped": skipped,
        "failed": failed,
        "orig_bytes": orig_total,
        "sm_bytes": sm_total,
        "md_bytes": md_total,
        "elapsed_sec": round(elapsed, 2),
    }


def optimize_audio(
    songs_dir: Path,
    workers: int,
    bitrate: str,
    threshold_kbps: float,
    include_stems: bool,
    force: bool,
    dry_run: bool,
) -> dict[str, Any]:
    t0 = time.monotonic()
    tasks: list[tuple[str, str, str, float, bool, bool]] = []
    for song_dir in sorted(p for p in songs_dir.iterdir() if p.is_dir()):
        orig = song_dir / "audio" / "original.mp3"
        if orig.is_file() and orig.stat().st_size > 0:
            tasks.append((str(orig), "original", bitrate, threshold_kbps, force, dry_run))
        for kind in ("backing", "lead"):
            mix_p = song_dir / "mix" / f"{kind}.mp3"
            if mix_p.is_file() and mix_p.stat().st_size > 0:
                tasks.append((str(mix_p), kind, bitrate, threshold_kbps, force, dry_run))
        if include_stems:
            stems_dir = song_dir / "stems"
            if stems_dir.is_dir():
                for st_p in sorted(stems_dir.glob("*.mp3")):
                    if st_p.is_file() and st_p.stat().st_size > 0:
                        tasks.append((str(st_p), "stem", bitrate, threshold_kbps, force, dry_run))

    total = len(tasks)
    print(
        f"[AUDIO] scanning & optimizing {total} MP3 files (workers={workers}, target={bitrate}, skip<={threshold_kbps:.0f}kbps)..."
    )

    stats: dict[str, dict[str, int]] = {}
    done_cnt = 0
    errors: list[str] = []

    with concurrent.futures.ProcessPoolExecutor(max_workers=workers) as pool:
        for res in pool.map(_optimize_audio_file, tasks, chunksize=4):
            done_cnt += 1
            kind = res["kind"]
            bucket = stats.setdefault(
                kind,
                {"converted": 0, "skipped": 0, "failed": 0, "before_bytes": 0, "after_bytes": 0},
            )
            st = res["status"]
            bucket["before_bytes"] += int(res.get("before_bytes", 0))
            bucket["after_bytes"] += int(res.get("after_bytes", 0))
            if st in ("converted", "would_convert"):
                bucket["converted"] += 1
            elif st == "skipped":
                bucket["skipped"] += 1
            else:
                bucket["failed"] += 1
                errors.append(f"{res.get('path')}: {res.get('error')}")

            if done_cnt % 100 == 0 or done_cnt == total:
                elapsed_so_far = time.monotonic() - t0
                tot_b = sum(b["before_bytes"] for b in stats.values())
                tot_a = sum(b["after_bytes"] for b in stats.values())
                print(
                    f"  progress {done_cnt}/{total} ({elapsed_so_far:.1f}s) | "
                    f"{tot_b / 1048576:.1f} MB -> {tot_a / 1048576:.1f} MB",
                    flush=True,
                )

    elapsed = time.monotonic() - t0
    tot_before = sum(b["before_bytes"] for b in stats.values())
    tot_after = sum(b["after_bytes"] for b in stats.values())
    tot_conv = sum(b["converted"] for b in stats.values())
    tot_skip = sum(b["skipped"] for b in stats.values())
    tot_fail = sum(b["failed"] for b in stats.values())
    print(
        f"[AUDIO] done in {elapsed:.1f}s | total={total} converted={tot_conv} skipped={tot_skip} failed={tot_fail} | "
        f"{tot_before / 1048576:.2f} MB -> {tot_after / 1048576:.2f} MB "
        f"(saved {(tot_before - tot_after) / 1048576:.2f} MB, "
        f"{(1.0 - tot_after / max(1, tot_before)) * 100:.1f}%)"
    )
    for kind, b in sorted(stats.items()):
        cnt = b["converted"] + b["skipped"] + b["failed"]
        if cnt == 0:
            continue
        print(
            f"  {kind:10s}: count={cnt:4d} conv={b['converted']:4d} skip={b['skipped']:4d} fail={b['failed']:2d} | "
            f"{b['before_bytes'] / 1048576:8.2f} MB (avg {b['before_bytes'] / cnt / 1048576:.2f} MB) -> "
            f"{b['after_bytes'] / 1048576:8.2f} MB (avg {b['after_bytes'] / cnt / 1048576:.2f} MB)"
        )
    for err in errors[:10]:
        print(f"  [ERROR] {err}", file=sys.stderr)
    return {
        "total": total,
        "converted": tot_conv,
        "skipped": tot_skip,
        "failed": tot_fail,
        "before_bytes": tot_before,
        "after_bytes": tot_after,
        "by_kind": stats,
        "elapsed_sec": round(elapsed, 2),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Optimize Score Library covers (WebP) and audio (160kbps MP3).")
    parser.add_argument("--data-dir", type=Path, default=DEFAULT_DATA_DIR, help="Score Library data directory")
    parser.add_argument("--workers", type=int, default=min(8, os.cpu_count() or 4), help="Worker process count")
    parser.add_argument("--covers-only", action="store_true", help="Only generate WebP cover thumbnails")
    parser.add_argument("--audio-only", action="store_true", help="Only optimize MP3 audio files")
    parser.add_argument("--include-stems", action="store_true", help="Also optimize stems/*.mp3")
    parser.add_argument("--bitrate", default="160k", help="Target MP3 bitrate (default: 160k)")
    parser.add_argument("--threshold-kbps", type=float, default=192.0, help="Skip MP3s <= this bitrate (kbps)")
    parser.add_argument("--force", action="store_true", help="Re-generate even if already optimized")
    parser.add_argument("--dry-run", action="store_true", help="Scan and report without modifying files")
    args = parser.parse_args()

    songs_dir = args.data_dir / "songs"
    if not songs_dir.is_dir():
        print(f"Songs directory not found: {songs_dir}", file=sys.stderr)
        return 1

    workers = max(1, int(args.workers))
    if not args.audio_only:
        optimize_covers(songs_dir, workers=workers, force=args.force, dry_run=args.dry_run)
    if not args.covers_only:
        optimize_audio(
            songs_dir,
            workers=workers,
            bitrate=args.bitrate,
            threshold_kbps=args.threshold_kbps,
            include_stems=args.include_stems,
            force=args.force,
            dry_run=args.dry_run,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
