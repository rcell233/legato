import os
from pathlib import Path
import secrets
import tempfile
import unittest
from unittest.mock import patch

from fastapi import FastAPI, WebSocket
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from backend import auth, config


class SiteAuthTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.password = secrets.token_urlsafe(18)
        cls.verifier = auth.password_hash(cls.password)

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)

    def client(self, verifier=None):
        app = FastAPI()
        values = {
            "LEGATO_PASSWORD_HASH": self.verifier if verifier is None else verifier,
            "LEGATO_PUBLIC_ORIGIN": "https://example.org",
            "LEGATO_COOKIE_SECURE": "1",
        }
        with patch.dict(os.environ, values), patch.object(config, "DATA_DIR", self.root):
            auth.install(app)

        @app.get("/media/demo")
        def media():
            return {"ok": True}

        @app.websocket("/ws/jobs")
        async def jobs(ws: WebSocket):
            await ws.accept()
            await ws.send_text("ok")
            await ws.close()

        client = TestClient(app, base_url="https://example.org", follow_redirects=False)
        self.addCleanup(client.close)
        return client

    def login(self, client, target="/settings?tab=midi"):
        return client.post("/api/auth/login", data={"password": self.password, "next": target})

    def test_opt_in_and_invalid_configuration(self):
        client = self.client("")
        self.assertFalse(client.get("/api/auth/session").json()["enabled"])
        self.assertEqual(client.get("/media/demo").status_code, 200)
        self.assertFalse((self.root / "access.sqlite").exists())
        with self.assertRaises(ValueError):
            self.client("invalid")

    def test_unauthenticated_and_wrong_password(self):
        client = self.client()
        for path in ["/api/health", "/media/demo", "/docs", "/openapi.json"]:
            self.assertEqual(client.get(path).status_code, 401)
        self.assertEqual(client.post("/api/songs/upload").status_code, 401)
        self.assertEqual(client.post("/api/scan").status_code, 401)
        with self.assertRaises(WebSocketDisconnect):
            with client.websocket_connect("/ws/jobs"):
                self.fail("Unauthenticated connection accepted")
        page = client.get("/api/auth/login", params={"next": '/"><script>bad</script>'})
        self.assertNotIn("<script>bad", page.text)
        self.assertIn('autocomplete="username"', page.text)
        self.assertIn('autocomplete="current-password"', page.text)
        self.assertEqual(client.post("/api/auth/login", data={"password": "wrong"}).status_code, 401)
        self.assertFalse(client.get("/api/auth/session").json()["authenticated"])
        self.assertEqual(client.post("/api/auth/login", data={"password": "x" * 9000}).status_code, 413)

    def test_persistence_renewal_and_revocation(self):
        client = self.client()
        r = self.login(client)
        self.assertEqual(r.status_code, 303)
        self.assertEqual(r.headers["location"], "/settings?tab=midi")
        for attr in ["HttpOnly", "Secure", "SameSite=lax", "Path=/", "Max-Age=34560000"]:
            self.assertIn(attr, r.headers["set-cookie"])
        token = client.cookies["__Host-legato"]
        self.assertNotIn(token.encode(), (self.root / "access.sqlite").read_bytes())
        restarted = self.client()
        restarted.cookies.update(client.cookies)
        session = restarted.get("/api/auth/session")
        self.assertTrue(session.json()["authenticated"])
        self.assertIn("Max-Age=34560000", session.headers["set-cookie"])
        self.assertEqual(restarted.get("/api/auth/login").status_code, 303)
        self.assertIn("no-store", restarted.get("/media/demo").headers["cache-control"])
        self.assertEqual(restarted.post("/api/auth/logout").status_code, 303)
        self.assertEqual(client.get("/media/demo").status_code, 401)

    def test_password_rotation_and_cross_origin(self):
        client = self.client()
        self.assertEqual(self.login(client, "//other.example").headers["location"], "/")
        self.assertEqual(client.post("/api/auth/logout", headers={"Origin": "https://other.example"}).status_code, 403)
        with self.assertRaises(WebSocketDisconnect):
            with client.websocket_connect("wss://example.org/ws/jobs", headers={"Origin": "https://other.example"}):
                self.fail("Cross-site connection accepted")
        with client.websocket_connect("wss://example.org/ws/jobs", headers={"Origin": "https://example.org"}) as ws:
            self.assertEqual(ws.receive_text(), "ok")
        rotated = self.client(auth.password_hash(secrets.token_urlsafe(16)))
        rotated.cookies.update(client.cookies)
        self.assertEqual(rotated.get("/media/demo").status_code, 401)
