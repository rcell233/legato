"""API key authentication and HMAC-SHA256 webhook signing for the GPU inference service."""

from __future__ import annotations

import hashlib
import hmac

from fastapi import Header, HTTPException, Request

from .config import GpuServiceConfig


def extract_api_key(
    authorization: str | None = None,
    x_api_key: str | None = None,
) -> str | None:
    """Extract bearer token from Authorization header or fall back to X-API-Key."""
    if authorization:
        parts = authorization.strip().split(None, 1)
        if len(parts) == 2 and parts[0].lower() == "bearer":
            token = parts[1].strip()
            if token:
                return token
    if x_api_key:
        token = x_api_key.strip()
        if token:
            return token
    return None


def verify_api_key(
    provided: str | None,
    expected: str,
    allow_unauthenticated: bool = False,
) -> tuple[bool, str]:
    """Constant-time verification of API key against configured secret."""
    expected_clean = (expected or "").strip()
    if not expected_clean:
        if allow_unauthenticated:
            return True, ""
        return (
            False,
            "Authentication required: GPU_API_KEY is not configured "
            "(set GPU_API_KEY or GPU_ALLOW_UNAUTHENTICATED=1 for local dev)",
        )

    if not provided:
        return False, "Missing API key (provide Authorization: Bearer <key> or X-API-Key)"

    ok = hmac.compare_digest(provided.encode("utf-8"), expected_clean.encode("utf-8"))
    if not ok:
        return False, "Invalid API key"
    return True, ""


def require_api_key(
    request: Request,
    authorization: str | None = Header(default=None),
    x_api_key: str | None = Header(default=None, alias="X-API-Key"),
) -> None:
    """FastAPI dependency enforcing Bearer / X-API-Key auth on /v1/* routes."""
    cfg: GpuServiceConfig = request.app.state.config
    provided = extract_api_key(authorization=authorization, x_api_key=x_api_key)
    ok, reason = verify_api_key(
        provided=provided,
        expected=cfg.api_key,
        allow_unauthenticated=cfg.allow_unauthenticated,
    )
    if not ok:
        raise HTTPException(
            status_code=401,
            detail=reason,
            headers={"WWW-Authenticate": "Bearer"},
        )


def sign_webhook_payload(raw_body: bytes, secret: str) -> str:
    """Sign raw webhook JSON bytes using HMAC-SHA256 -> 'sha256=<hex>'."""
    digest = hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    return f"sha256={digest}"


def verify_webhook_signature(raw_body: bytes, signature: str | None, secret: str) -> bool:
    """Verify an incoming 'X-Legato-Signature: sha256=<hex>' header in constant time."""
    if not signature or not secret:
        return False
    expected = sign_webhook_payload(raw_body, secret)
    return hmac.compare_digest(signature.strip().encode("utf-8"), expected.encode("utf-8"))
