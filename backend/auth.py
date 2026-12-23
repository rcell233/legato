"""Optional shared-password gate. Only a verifier and session digests live on disk."""
from __future__ import annotations

import asyncio
from collections import deque
from contextlib import closing
import getpass
import hashlib
import hmac
import html
import os
from pathlib import Path
import re
import secrets
import sqlite3
import time
from urllib.parse import parse_qs, urlsplit

from fastapi import FastAPI, Request
from starlette.datastructures import MutableHeaders
from starlette.requests import HTTPConnection
from starlette.responses import HTMLResponse, JSONResponse, RedirectResponse, Response

from backend import config


def _derive(password: str, salt: bytes) -> bytes:
    return hashlib.scrypt(password.encode(), salt=salt, n=2**15, r=8, p=3, dklen=32, maxmem=64 << 20)


def password_hash(password: str) -> str:
    salt = secrets.token_bytes(16)
    return f"scrypt1:{salt.hex()}:{_derive(password, salt).hex()}"


def _destination(value: str) -> str:
    # Return only to SPA routes, never to another origin or an auth endpoint.
    if not re.match(r"^/(?!/)", value) or re.search(r"[\\\x00-\x20\x7f]", value):
        return "/"
    if value.startswith(("/api/", "/ws/", "/media/")):
        return "/"
    return value


class SiteAccess:
    def __init__(self, verifier: str, directory: Path, secure: bool, origin: str):
        self.enabled = bool(verifier)
        self.secure = secure
        self.cookie = "__Host-legato" if secure else "legato_session"
        self.origin = origin.rstrip("/") if self.enabled else ""
        self.attempts: deque[float] = deque()
        self.verifying = asyncio.Semaphore(2)
        if not self.enabled:
            return
        if not re.fullmatch(r"scrypt1:[0-9a-f]{32}:[0-9a-f]{64}", verifier):
            raise ValueError("Invalid LEGATO_PASSWORD_HASH. Run python -m backend.auth")
        if self.origin:
            url = urlsplit(self.origin)
            if (not url.hostname or url.username is not None or url.path or url.query or url.fragment
                    or url.scheme not in (("https",) if secure else ("http", "https"))):
                raise ValueError("Invalid LEGATO_PUBLIC_ORIGIN")
        _, salt, key = verifier.split(":")
        self.salt, self.key = bytes.fromhex(salt), bytes.fromhex(key)
        directory.mkdir(parents=True, exist_ok=True)
        self.path = directory / "access.sqlite"
        with closing(sqlite3.connect(self.path)) as db:
            db.execute("CREATE TABLE IF NOT EXISTS sessions (digest BLOB PRIMARY KEY, salt BLOB NOT NULL)")
            db.execute("DELETE FROM sessions WHERE salt != ?", (self.salt,))
            db.commit()

    def digest(self, conn: HTTPConnection) -> bytes | None:
        token = conn.cookies.get(self.cookie, "")
        if not self.enabled or not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
            return None
        return hmac.digest(self.key, token.encode(), "sha256")

    def valid(self, conn: HTTPConnection) -> bool:
        if not self.enabled:
            return True
        digest = self.digest(conn)
        if digest is None:
            return False
        with closing(sqlite3.connect(self.path)) as db:
            return db.execute("SELECT 1 FROM sessions WHERE digest=?", (digest,)).fetchone() is not None

    def remember(self, response: Response, token: str) -> None:
        # No server expiry. Refresh the browser's maximum persistent lifetime on visits.
        response.set_cookie(self.cookie, token, max_age=400 * 86400, httponly=True,
                            secure=self.secure, samesite="lax", path="/")

    async def session(self, request: Request):
        valid = self.valid(request)
        response = JSONResponse({"enabled": self.enabled, "authenticated": valid, "origin": self.origin},
                                headers={"Cache-Control": "no-store"})
        if self.enabled and valid:
            self.remember(response, request.cookies[self.cookie])
        return response

    def form(self, target: str, error: str = "", status: int = 200):
        template = Path(__file__).with_name("login.html").read_text(encoding="utf-8")
        nonce = secrets.token_urlsafe(20)
        body = (template.replace("{{nonce}}", nonce).replace("{{error}}", html.escape(error))
                .replace("{{origin}}", html.escape(self.origin)).replace("{{next}}", html.escape(target)))
        response = HTMLResponse(body, status_code=status, headers={
            "Content-Security-Policy": f"default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-{nonce}'; "
                                       "base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
            "Referrer-Policy": "same-origin",
        })
        if status == 429:
            response.headers["Retry-After"] = "60"
        return response

    async def login(self, request: Request):
        if not self.enabled:
            return RedirectResponse("/", 303)
        if request.method == "GET":
            target = _destination(request.query_params.get("next", "/"))
            return RedirectResponse(target, 303) if self.valid(request) else self.form(target)
        if request.headers.get("content-type", "").split(";")[0] != "application/x-www-form-urlencoded":
            return Response(status_code=415)
        data = bytearray()
        async for chunk in request.stream():
            data.extend(chunk)
            if len(data) > 8192:
                return Response(status_code=413)
        fields = parse_qs(data.decode("utf-8", "replace"))
        target = _destination(fields.get("next", ["/"])[0])
        password = fields.get("password", [""])[0]
        now = time.monotonic()
        while self.attempts and self.attempts[0] <= now - 60:
            self.attempts.popleft()
        if len(self.attempts) >= 12:
            return self.form(target, "尝试次数过多，请一分钟后再试。", 429)
        self.attempts.append(now)
        async with self.verifying:
            candidate = await asyncio.to_thread(_derive, password, self.salt)
        if not hmac.compare_digest(self.key, candidate):
            return self.form(target, "访问密码不正确，请再试一次。", 401)
        if now in self.attempts:
            self.attempts.remove(now)
        token = secrets.token_urlsafe(32)
        with closing(sqlite3.connect(self.path)) as db:
            db.execute("DELETE FROM sessions WHERE digest=?", (self.digest(request),))
            db.execute("INSERT INTO sessions VALUES (?, ?)", (hmac.digest(self.key, token.encode(), "sha256"), self.salt))
            db.commit()
        response = RedirectResponse(target, 303)
        self.remember(response, token)
        return response

    async def logout(self, request: Request):
        response = RedirectResponse("/", 303)
        if self.enabled:
            with closing(sqlite3.connect(self.path)) as db:
                db.execute("DELETE FROM sessions WHERE digest=?", (self.digest(request),))
                db.commit()
            response.delete_cookie(self.cookie, path="/", httponly=True, secure=self.secure, samesite="lax")
            response.headers["Clear-Site-Data"] = '"cache"'
        return response


class AccessGate:
    def __init__(self, app, access: SiteAccess):
        self.app, self.access = app, access

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        conn = HTTPConnection(scope)
        ws = scope["type"] == "websocket"
        path = scope["path"]
        # The optional GPU callback has its own signature / API key check.
        if (not ws and path == "/api/internal/gpu-webhook" and scope["method"] == "POST"
                and (config.GPU_WEBHOOK_SECRET or config.GPU_API_KEY)):
            return await self.app(scope, receive, send)
        if ws or scope["method"] not in ("GET", "HEAD", "OPTIONS"):
            origin = conn.headers.get("origin")
            expected = self.access.origin or ("https://" if self.access.secure else "http://") + conn.headers.get("host", "")
            if (origin and origin != expected) or conn.headers.get("sec-fetch-site") == "cross-site":
                if ws:
                    return await send({"type": "websocket.close", "code": 1008})
                return await Response(status_code=403)(scope, receive, send)
        public = not ws and path in ("/api/auth/session", "/api/auth/login")
        if not public and not self.access.valid(conn):
            if ws:
                return await send({"type": "websocket.close", "code": 1008})
            return await JSONResponse({"detail": "Login required"}, status_code=401, headers={
                "Cache-Control": "no-store", "X-Legato-Auth": "required",
            })(scope, receive, send)

        async def private_send(message):
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers["cache-control"] = "private, no-store"
                headers["x-frame-options"] = "DENY"
                if self.access.secure:
                    headers["strict-transport-security"] = "max-age=31536000"
            elif message["type"] == "websocket.send" and not self.access.valid(conn):
                await send({"type": "websocket.close", "code": 1008})
                raise OSError("Session revoked")
            await send(message)

        await self.app(scope, receive, private_send)


def install(app: FastAPI) -> SiteAccess:
    access = SiteAccess(os.environ.get("LEGATO_PASSWORD_HASH", ""), config.DATA_DIR,
                        os.environ.get("LEGATO_COOKIE_SECURE", "1") != "0",
                        os.environ.get("LEGATO_PUBLIC_ORIGIN", "").strip())
    app.state.access = access
    app.add_api_route("/api/auth/session", access.session, methods=["GET"], include_in_schema=False)
    app.add_api_route("/api/auth/login", access.login, methods=["GET", "POST"], include_in_schema=False)
    app.add_api_route("/api/auth/logout", access.logout, methods=["POST"], include_in_schema=False)
    if access.enabled:
        app.add_middleware(AccessGate, access=access)
    return access


if __name__ == "__main__":
    password = getpass.getpass("New Legato password (12+ characters): ")
    if len(password) < 12 or password != getpass.getpass("Repeat password: "):
        raise SystemExit("Passwords do not match or are too short.")
    print("LEGATO_PASSWORD_HASH=" + password_hash(password))
