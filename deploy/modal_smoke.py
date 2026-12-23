"""Exercise the same /v1 client as the CPU backend with generated stereo audio."""
from __future__ import annotations

import math
import secrets
import struct
import tempfile
import time
import wave
from pathlib import Path


def make_clip(path: Path) -> None:
    # 16 seconds of a repeating scale, low accompaniment and a pulse every 500 ms.
    sr = 22050
    audio = bytearray()
    for i in range(16 * sr):
        t = i / sr
        u = t % 0.5
        f = (330, 392, 440, 494, 523, 494, 440, 392)[int(t * 2) % 8]
        lead = 8000 * math.sin(math.tau * f * u) * math.exp(-4 * u)
        beat = 10000 * math.sin(math.tau * 70 * u) * math.exp(-30 * u)
        bass = 4000 * math.sin(math.tau * (110 if int(t) % 4 < 2 else 98) * t)
        audio.extend(struct.pack("<hh", int(lead + beat + bass), int(lead * 0.75 + beat + bass)))
    with wave.open(str(path), "wb") as stream:
        stream.setparams((2, 2, sr, 0, "NONE", ""))
        stream.writeframes(audio)


def check(url: str, key: str) -> None:
    from backend.gpu_client import RemoteGpuClient, extract_result_bundle

    client = RemoteGpuClient(url, key)
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)
        audio = folder / "test.wav"
        make_clip(audio)
        song = f"smoke-{secrets.token_hex(6)}"
        job_id = None
        try:
            job_id = client.submit_job(song_id=song, audio_path=audio)["jobId"]
            deadline = time.monotonic() + 2000
            last_step = None
            while time.monotonic() < deadline:
                job = client.get_job(job_id)
                if job["step"] != last_step:
                    print(job["step"], flush=True)
                    last_step = job["step"]
                if job["status"] in ("failed", "cancelled"):
                    raise RuntimeError(job["error"] or job["status"])
                if job["status"] == "done":
                    bundle = client.download_result(job_id, folder / "out.zip", expected_sha256=job["bundleSha256"])
                    manifest = extract_result_bundle(bundle, folder / "song")
                    if manifest.get("models", {}).get("chords") != "Tsumugi-Chords":
                        raise RuntimeError("Tsumugi-Chords did not load")
                    for name in ("analysis/sheetsage.json", "analysis/tsumugi.mid",
                                 "analysis/stem_peaks.json", "mix/lead.mp3", "mix/backing.mp3"):
                        if not (folder / "song" / name).stat().st_size:
                            raise RuntimeError(f"Empty output: {name}")
                    print(f"Verified {job['bundleBytes']} bytes in {job['elapsedSec']}s")
                    return
                time.sleep(3)
            raise TimeoutError("Modal inference did not finish")
        finally:
            if job_id:
                client.delete_job(job_id)
            client.close()
