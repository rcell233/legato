#!/usr/bin/env python3
"""CPU-side batch transcription CLI for Legato.

Supports two pure-CPU modes (zero torch / CUDA / SQLite coupling):
  1. `server` (default): Triggers library scan/requeue on the Legato CPU Server
     (`/api/library/scan` & `/api/jobs`) and monitors queue progress live until drained.
  2. `direct`: Submits one or more local audio files directly to a Standalone Remote GPU
     Inference Service (`/v1/health`, `HEAD /v1/blobs/{sha256}`, `POST /v1/jobs`,
     `GET /v1/jobs/{id}`, `GET /v1/jobs/{id}/result`, `DELETE /v1/jobs/{id}`) and saves
     verified ZIP bundles locally.

Usage:
  # Trigger scan + monitor CPU server queue
  python tools/batch_remote.py server --api-url http://127.0.0.1:8780 --scan --watch

  # Direct batch test against a Remote GCP GPU VM
  python tools/batch_remote.py direct --gpu-url https://gpu.example.com --gpu-key "$GPU_API_KEY" \
      --out-dir ./bundles song1.mp3 song2.mp3
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import time
from pathlib import Path
from typing import Any

import httpx


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _slugify(name: str) -> str:
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", name).strip("-").lower()
    return slug[:96] or "song"


def run_server_mode(args: argparse.Namespace) -> int:
    base = args.api_url.rstrip("/")
    with httpx.Client(base_url=base, timeout=httpx.Timeout(connect=10.0, read=60.0, write=30.0, pool=10.0)) as client:
        health = client.get("/api/health").raise_for_status().json()
        gpu_mode = health.get("gpuMode", "unknown")
        gpu_online = health.get("gpuOnline", health.get("workerAlive", False))
        print(
            f"[server] ok={health.get('ok')} songs={health.get('songsTotal', 0)} "
            f"fullReady={health.get('fullReady', 0)} gpuMode={gpu_mode} gpuOnline={gpu_online}"
        )

        if args.scan:
            payload = {
                "enqueue": True,
                "includeFull": True,
                "recursive": True,
                "requeueFailed": bool(args.requeue_failed),
                "fullRescan": True,
            }
            print("[server] Triggering library scan & enqueue...")
            scan_res = client.post("/api/library/scan", json=payload, timeout=180.0).raise_for_status().json()
            print(
                f"[server] Scan done: total={scan_res.get('total', scan_res.get('totalSongs', 0))} "
                f"added={scan_res.get('added', 0)} queued={scan_res.get('queued', scan_res.get('queuedJobs', 0))}"
            )

        if not args.watch:
            jobs_res = client.get("/api/jobs").raise_for_status().json()
            print(
                f"[server] Queue: running={len(jobs_res.get('running', []))} "
                f"queued={jobs_res.get('queuedCount', 0)} "
                f"gpuOnline={jobs_res.get('gpuOnline', jobs_res.get('workerAlive'))}"
            )
            return 0

        print(f"[server] Watching transcription queue every {args.interval:.1f}s (Ctrl-C to stop)...")
        last_line = ""
        while True:
            jobs_res = client.get("/api/jobs").raise_for_status().json()
            running = jobs_res.get("running") or []
            queued_cnt = int(jobs_res.get("queuedCount") or 0)
            online = jobs_res.get("gpuOnline", jobs_res.get("workerAlive", False))
            detail = jobs_res.get("gpuDetail") or ""

            if running:
                cur = running[0]
                line = (
                    f"[queue] running={len(running)} queued={queued_cnt} | "
                    f"{cur.get('songTitle') or cur.get('songId')} "
                    f"{cur.get('progress', 0):.1f}% ({cur.get('label') or cur.get('step') or cur.get('stage')})"
                )
            elif queued_cnt > 0:
                status = "online" if online else f"offline ({detail or 'waiting for GPU'})"
                line = f"[queue] running=0 queued={queued_cnt} | gpu={status}"
            else:
                print("[queue] All queued transcription jobs completed.")
                return 0

            if line != last_line:
                print(line, flush=True)
                last_line = line
            time.sleep(max(0.5, args.interval))


def _submit_direct_file(
    client: httpx.Client,
    audio_path: Path,
    out_dir: Path,
    bitrate: str,
    poll_interval: float,
    job_timeout: float,
    keep_remote: bool,
) -> bool:
    song_id = _slugify(audio_path.stem)
    audio_sha = _sha256_file(audio_path)
    idem_key = f"{song_id}:{audio_sha}:full_pipeline:v1"

    head_resp = client.head(f"/v1/blobs/{audio_sha}")
    blob_cached = head_resp.status_code == 200

    meta: dict[str, Any] = {
        "songId": song_id,
        "audioSha256": audio_sha,
        "filename": audio_path.name,
        "stage": "full_pipeline",
        "options": {
            "mp3Bitrate": bitrate,
            "peakBins": 60,
            "includeStems": False,
            "skipScore": False,
        },
    }

    headers = {"Idempotency-Key": idem_key}
    if blob_cached:
        print(f"[direct] {audio_path.name}: blob dedup hit ({audio_sha[:12]}), submitting JSON...")
        resp = client.post("/v1/jobs", json=meta, headers=headers)
    else:
        size_mb = audio_path.stat().st_size / (1024 * 1024)
        print(f"[direct] {audio_path.name}: uploading {size_mb:.2f} MB ({audio_sha[:12]})...")
        with audio_path.open("rb") as fh:
            resp = client.post(
                "/v1/jobs",
                files={"audio": (audio_path.name, fh, "application/octet-stream")},
                data={"meta": json.dumps(meta)},
                headers=headers,
                timeout=httpx.Timeout(connect=10.0, write=180.0, read=60.0, pool=10.0),
            )
    resp.raise_for_status()
    job_data = resp.json()
    job_id = job_data["jobId"]
    print(f"[direct] {audio_path.name}: accepted jobId={job_id} status={job_data.get('status')}")

    deadline = time.monotonic() + job_timeout
    transient_errors = 0
    while True:
        if time.monotonic() > deadline:
            print(f"[direct] {audio_path.name}: timed out after {job_timeout:.0f}s", file=sys.stderr)
            return False
        try:
            st = client.get(f"/v1/jobs/{job_id}", timeout=15.0).raise_for_status().json()
            transient_errors = 0
        except httpx.HTTPError as exc:
            transient_errors += 1
            if transient_errors >= 5:
                print(f"[direct] {audio_path.name}: polling aborted after 5 errors: {exc}", file=sys.stderr)
                return False
            time.sleep(poll_interval)
            continue

        status = st.get("status")
        prog = float(st.get("progress") or 0.0)
        label = st.get("label") or st.get("step") or ""
        print(f"  [{job_id}] {status:9s} {prog:5.1f}% {label}", flush=True)

        if status == "done":
            break
        if status in ("failed", "cancelled"):
            print(f"[direct] {audio_path.name}: job {status}: {st.get('error')}", file=sys.stderr)
            return False
        time.sleep(poll_interval)

    out_dir.mkdir(parents=True, exist_ok=True)
    dest_zip = out_dir / f"{song_id}.bundle.zip"
    tmp_zip = out_dir / f"{song_id}.bundle.zip.part"

    h = hashlib.sha256()
    expected_sha = ""
    with client.stream(
        "GET",
        f"/v1/jobs/{job_id}/result",
        timeout=httpx.Timeout(connect=10.0, read=180.0, write=30.0, pool=10.0),
    ) as r:
        r.raise_for_status()
        expected_sha = (r.headers.get("X-Bundle-SHA256") or "").strip().lower()
        with tmp_zip.open("wb") as out_f:
            for chunk in r.iter_bytes(chunk_size=256 * 1024):
                out_f.write(chunk)
                h.update(chunk)

    actual_sha = h.hexdigest().lower()
    if expected_sha and actual_sha != expected_sha:
        tmp_zip.unlink(missing_ok=True)
        print(
            f"[direct] {audio_path.name}: bundle SHA-256 mismatch (expected {expected_sha[:12]}, got {actual_sha[:12]})",
            file=sys.stderr,
        )
        return False

    tmp_zip.replace(dest_zip)
    print(f"[direct] {audio_path.name}: saved {dest_zip} ({dest_zip.stat().st_size / 1048576:.2f} MB, sha256 verified)")

    if not keep_remote:
        try:
            client.delete(f"/v1/jobs/{job_id}", timeout=15.0)
        except httpx.HTTPError:
            pass
    return True


def run_direct_mode(args: argparse.Namespace) -> int:
    gpu_url = (args.gpu_url or os.environ.get("GPU_API_URL") or "").rstrip("/")
    gpu_key = args.gpu_key or os.environ.get("GPU_API_KEY") or ""
    if not gpu_url:
        print("Error: --gpu-url or GPU_API_URL is required in direct mode.", file=sys.stderr)
        return 2

    headers: dict[str, str] = {}
    if gpu_key:
        headers["Authorization"] = f"Bearer {gpu_key}"

    files: list[Path] = []
    for raw in args.files:
        p = Path(raw)
        if p.is_dir():
            for ext in ("*.mp3", "*.flac", "*.wav", "*.m4a", "*.ogg", "*.opus"):
                files.extend(sorted(p.rglob(ext)))
        elif p.is_file():
            files.append(p)
        else:
            print(f"Warning: path not found, skipping: {p}", file=sys.stderr)

    if not files:
        print("No audio files to submit.", file=sys.stderr)
        return 1

    with httpx.Client(base_url=gpu_url, headers=headers, timeout=30.0) as client:
        health = client.get("/v1/health").raise_for_status().json()
        gpu_info = health.get("gpu") or {}
        print(
            f"[direct] Connected to {gpu_url} | gpu={gpu_info.get('name', 'unknown')} "
            f"available={gpu_info.get('available')} diskFreeGB={health.get('diskFreeGB')}"
        )

        ok_count = 0
        fail_count = 0
        for audio_path in files:
            try:
                if _submit_direct_file(
                    client,
                    audio_path=audio_path,
                    out_dir=args.out_dir,
                    bitrate=args.bitrate,
                    poll_interval=args.interval,
                    job_timeout=args.timeout,
                    keep_remote=args.keep_remote,
                ):
                    ok_count += 1
                else:
                    fail_count += 1
            except Exception as exc:
                print(f"[direct] {audio_path.name}: error: {exc}", file=sys.stderr)
                fail_count += 1

        print(f"[direct] Batch complete: ok={ok_count} failed={fail_count}")
        return 0 if fail_count == 0 else 1


def main() -> int:
    parser = argparse.ArgumentParser(description="Legato CPU-side remote transcription batch CLI.")
    sub = parser.add_subparsers(dest="mode", required=True)

    p_srv = sub.add_parser("server", help="Trigger/monitor batch queue on the Legato CPU server.")
    p_srv.add_argument("--api-url", default=os.environ.get("API_TARGET", "http://127.0.0.1:8780"))
    p_srv.add_argument("--scan", action="store_true", help="Trigger full library scan & enqueue missing songs")
    p_srv.add_argument("--requeue-failed", action="store_true", help="Requeue previously failed jobs during scan")
    p_srv.add_argument("--watch", action="store_true", help="Poll queue progress until all jobs finish")
    p_srv.add_argument("--interval", type=float, default=2.5, help="Poll interval in seconds (default: 2.5)")

    p_dir = sub.add_parser("direct", help="Submit audio files directly to the Standalone Remote GPU /v1 API.")
    p_dir.add_argument("files", nargs="+", help="Audio files or directories to transcribe")
    p_dir.add_argument("--gpu-url", default=os.environ.get("GPU_API_URL", ""), help="Remote GPU base URL")
    p_dir.add_argument("--gpu-key", default=os.environ.get("GPU_API_KEY", ""), help="Remote GPU API key")
    p_dir.add_argument("--out-dir", type=Path, default=Path("./bundles"), help="Directory to save downloaded ZIP bundles")
    p_dir.add_argument("--bitrate", default=os.environ.get("GPU_MP3_BITRATE", "160k"), help="Mix MP3 bitrate")
    p_dir.add_argument("--interval", type=float, default=2.5, help="Poll interval in seconds")
    p_dir.add_argument("--timeout", type=float, default=900.0, help="Per-song wall-clock timeout in seconds")
    p_dir.add_argument("--keep-remote", action="store_true", help="Do not DELETE completed job on remote GPU VM")

    args = parser.parse_args()
    if args.mode == "server":
        return run_server_mode(args)
    return run_direct_mode(args)


if __name__ == "__main__":
    raise SystemExit(main())
