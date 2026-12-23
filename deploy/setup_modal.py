"""Run from the repository root using python -m deploy.setup_modal."""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import secrets
import subprocess
import sys

import httpx
from dotenv import dotenv_values, set_key

from deploy.modal_models import vendor_files


ROOT = Path(__file__).resolve().parents[1]
ENV = ROOT / ".env"


def source_root() -> Path:
    if os.getenv("PIANO_COVER_ROOT"):
        return Path(os.environ["PIANO_COVER_ROOT"]).expanduser()
    if sys.platform == "win32":
        home = subprocess.check_output(
            ["wsl.exe", "-d", "Ubuntu-Imported", "--", "printenv", "HOME"], text=True
        ).strip()
        return Path(r"\\wsl.localhost\Ubuntu-Imported") / home.lstrip("/") / "code/piano-cover"
    return Path.home() / "code/piano-cover"


def local_key() -> str:
    settings = dotenv_values(ENV)
    url = settings.get("GPU_API_URL") or ""
    if url and not url.rstrip("/").endswith(".modal.run"):
        raise SystemExit("Existing GPU_API_URL points to another service. Leaving .env unchanged.")
    key = settings.get("GPU_API_KEY")
    if not key:
        key = secrets.token_hex(32)
        ENV.touch(mode=0o600, exist_ok=True)
        set_key(ENV, "GPU_API_KEY", key, quote_mode="never")
    if len(key) < 32:
        raise SystemExit("GPU_API_KEY in .env is too short for a public deployment.")
    return key


def configure_cpu(url: str) -> None:
    for name, value in {
        "GPU_API_URL": url, "GPU_ON_DEMAND": "1", "SCORE_LIB_GPU_MODE": "remote",
        "GPU_JOB_TIMEOUT_SEC": "2100",
    }.items():
        set_key(ENV, name, value, quote_mode="never")


def verify_gateway(url: str, key: str) -> None:
    with httpx.Client(base_url=url, timeout=90) as client:
        if client.get("/v1/health").status_code != 401:
            raise RuntimeError("Unauthenticated health request did not return 401")
        resp = client.get("/v1/health", headers={"Authorization": f"Bearer {key}"})
        if resp.status_code == 401:
            raise RuntimeError("The existing Modal Secret does not match .env. No secrets were overwritten.")
        resp.raise_for_status()
        info = resp.json()
        if not info.get("ok") or info.get("mockMode"):
            raise RuntimeError("Gateway unhealthy or running in mock mode")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, help="piano-cover checkout with its .runtime directory")
    parser.add_argument("--check", action="store_true", help="Only check local files and prepare the API key")
    parser.add_argument("--smoke", action="store_true", help="Run one billable GPU test using a synthetic clip")
    parser.add_argument("--skip-models", action="store_true", help="Reuse an already populated model volume")
    args = parser.parse_args()

    files = None if args.skip_models else vendor_files(args.source or source_root())
    if files:
        print(f"Vendor packages: {len(files)} files, {sum(map(len, files.values())):,} bytes")
    key = local_key()
    print("Local API key ready in the ignored .env file.")
    if args.check:
        return

    import modal
    try:
        modal.Workspace.from_context().hydrate()
    except modal.exception.AuthError:
        subprocess.run([sys.executable, "-m", "modal", "token", "new", "--expires-in", "24h"], check=True)
        # The SDK reads the active profile at import time.
        subprocess.run([sys.executable, "-m", "deploy.setup_modal", *sys.argv[1:]], check=True)
        return

    from deploy import modal_app, modal_models

    with modal.enable_output():
        if files:
            with modal_models.app.run():
                total = modal_models.prepare.remote(files)
                print(f"Model weights ready: {total:,} bytes")
        modal.Secret.objects.create(modal_app.SECRET_NAME, {"GPU_API_KEY": key}, allow_existing=True)
        modal_app.app.deploy()
    url = modal.Function.from_name(modal_app.APP_NAME, "api").get_web_url()
    if not url or not url.startswith("https://"):
        raise RuntimeError("Could not retrieve an HTTPS endpoint from Modal")
    url = url.rstrip("/")
    print(f"Deployed {url}")
    verify_gateway(url, key)
    if args.smoke:
        from deploy.modal_smoke import check
        check(url, key)
    configure_cpu(url)
    print("Gateway verified. CPU settings saved to .env.")


if __name__ == "__main__":
    main()
