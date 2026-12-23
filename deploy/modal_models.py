"""Stage the inference packages and pinned weights on a CPU-only Modal function."""
from __future__ import annotations

from pathlib import Path

import modal

MODEL_VOLUME = "legato-models-v1"
MODELS = {
    "sheetsage": (
        "SheetSage2-Refined", "5e9c494941b8c0bb322d9f17f365a6f886d5e562",
        ["config.json", "sheetsage2/model.safetensors", "heads/beat-v7u.safetensors",
         "heads/melody-m4.safetensors", "heads/section-s3.safetensors",
         "heads/key-k10.safetensors", "heads/chord-detail-c3.safetensors"],
    ),
    "tsumugi-chords-weights": (
        "Tsumugi-Chords", "a6731e1eea7353773188421702ff67049a84ce7a",
        ["config.json", "chord-model.safetensors", "chord_lm.npz", "semi_tables.npz"],
    ),
    "stem": ("stem-splitter", "8cf8a201016f76a23db793f4781e436d2bd450b6", ["stem_splitter.pt"]),
    "vendor/tsumugi/checkpoints": (
        "instrument_agnostic_amt", "c6ee8a22626cd7185031ee71ce7cea27ec862781",
        ["best_model.pth", "best_model_bass_v2.pth", "best_model_drums_v1_5.pth",
         "best_model_guitar_v1_5.pth", "best_model_other_v1_5.pth",
         "best_model_vocal_harmony_v1_5.pth", "best_velocity_model.pth",
         "best_instrument_refinement.pth", "best_beat_chord_key.pth"],
    ),
}


def vendor_files(root: Path) -> dict[str, bytes]:
    """Only application code, licenses and taxonomy. Never copy the whole model workspace."""
    files = {}
    for src, dest, package in (
        ("vendor/SheetSage2-Refined", "vendor/SheetSage2-Refined", "sheetsage2_refined"),
        ("vendor/tsumugi", "vendor/tsumugi", "instrument_agnostic_amt"),
        (".runtime/tsumugi-chords-reference", "tsumugi-chords", "tsumugi_chords"),
    ):
        base = root / src
        folder = base / package
        if not (folder / "__init__.py").is_file():
            raise FileNotFoundError(f"Missing vendor package: {folder}")
        for path in [base / "LICENSE", *folder.rglob("*.py"), *folder.glob("taxonomy/*.json")]:
            if path.is_symlink() or not path.resolve().is_relative_to(base.resolve()):
                raise ValueError(f"Unexpected link in vendor package: {path}")
            files[f"{dest}/{path.relative_to(base).as_posix()}"] = path.read_bytes()
    return files


app = modal.App("legato-prepare")
models = modal.Volume.from_name(MODEL_VOLUME, create_if_missing=True, version=2)


@app.function(
    image=modal.Image.debian_slim(python_version="3.11").pip_install("huggingface_hub==1.29.0"),
    volumes={"/models": models}, timeout=1800, cpu=1, memory=2048, scaledown_window=2,
)
def prepare(files: dict[str, bytes]) -> int:
    from huggingface_hub import snapshot_download

    # Modal may expose the mount through a symlink.
    root = Path("/models").resolve()
    total = 0
    for dest, (repo, revision, names) in MODELS.items():
        print(f"Preparing {repo} @ {revision[:10]}", flush=True)
        # Both our score pipeline and Tsumugi's own beat tracker resolve
        # this repo via HF_HOME. Keep the offline snapshot self-contained.
        folder = root / dest
        if dest == "sheetsage":
            cache = root / "hf/hub" / f"models--anime-song--{repo}"
            folder = cache / "snapshots" / revision
        snapshot_download(
            f"anime-song/{repo}", revision=revision, local_dir=folder,
            allow_patterns=names, max_workers=3,
        )
        for name in names:
            size = (folder / name).stat().st_size
            if size < 256:
                raise ValueError(f"Incomplete model file: {name}")
            total += size
        if dest == "sheetsage":
            (cache / "refs").mkdir(exist_ok=True)
            (cache / "refs/main").write_text(revision, encoding="ascii")
        models.commit()
    for name, content in files.items():
        path = (root / name).resolve()
        if not path.is_relative_to(root):
            raise ValueError(name)
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_bytes(content)
    models.commit()
    return total
