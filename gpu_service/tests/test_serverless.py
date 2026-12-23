"""Test the Modal orchestration without a Modal token, network or CUDA."""
import hashlib
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock

from fastapi.testclient import TestClient

from gpu_service.app import create_app
from gpu_service.config import GpuServiceConfig
from gpu_service.serverless import Gateway, InferenceWorker


class GatewayTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.cfg = GpuServiceConfig(api_key="test", storage_dir=Path(tmp.name), mock_mode=True)
        self.volume = Mock()
        self.volume.commit.aio = AsyncMock()
        self.progress = {}
        self.call = Mock(object_id="fc-example")
        self.call.get.side_effect = TimeoutError
        self.worker = Mock()
        self.worker.spawn.return_value = self.call
        self.lookup = Mock(return_value=self.call)
        self.audio = b"ID3" + bytes(1024)
        self.sha = hashlib.sha256(self.audio).hexdigest()

    def client(self):
        gateway = Gateway(self.cfg, self.volume, self.worker, self.lookup, self.progress)
        return TestClient(create_app(manager=gateway), headers={"Authorization": "Bearer test"})

    def submit(self, client):
        response = client.post("/v1/jobs", files={"audio": ("example.mp3", self.audio)},
                               data={"meta": '{"songId":"song"}'}, headers={"Idempotency-Key": "test"})
        self.assertEqual(response.status_code, 202)
        return response.json()["jobId"]

    def test_cold_gateway_reattaches_and_serves_authenticated_result(self):
        with self.client() as client:
            self.assertEqual(client.get("/v1/health", headers={"Authorization": ""}).status_code, 401)
            self.assertTrue(client.get("/v1/health").json()["ok"])
            self.worker.spawn.assert_not_called()
            jid = self.submit(client)
            self.volume.commit.aio.assert_awaited_once()
            self.assertEqual(self.submit(client), jid)
            self.worker.spawn.assert_called_once()
        self.call.cancel.assert_not_called()
        with self.client() as client:
            endpoint = f"/v1/jobs/{jid}"
            self.lookup.assert_called_with("fc-example")
            self.progress[jid] = {"status": "running", "progress": 33}
            self.assertEqual(client.get(endpoint).json()["progress"], 33)
            self.assertEqual(client.get(endpoint + "/result").status_code, 409)
            worker = InferenceWorker(self.cfg, self.volume, self.progress)
            self.call.get.side_effect = None
            self.call.get.return_value = worker.run(self.worker.spawn.call_args.args[0])
            job = client.get(endpoint).json()
            self.assertEqual(job["status"], "done")
            result = client.get(endpoint + "/result")
            self.assertEqual(hashlib.sha256(result.content).hexdigest(), job["bundleSha256"])
            self.assertEqual(client.get(endpoint + "/result", headers={"Range": "bytes=3-"}).content,
                             result.content[3:])
            self.assertEqual(client.delete(endpoint).status_code, 204)
            self.assertEqual(client.get(endpoint).status_code, 404)
            self.worker.spawn.assert_called_once()

    def test_cancel_call_and_keep_blob_on_restart(self):
        with self.client() as client:
            self.assertEqual(client.put(f"/v1/blobs/{self.sha}", content=self.audio).status_code, 201)
        with self.client() as client:
            payload = {"audioSha256": self.sha, "songId": "test"}
            jid = client.post("/v1/jobs", json=payload).json()["jobId"]
            response = client.delete(f"/v1/jobs/{jid}")
            self.assertEqual(response.json()["status"], "cancelled")
            self.call.cancel.assert_called_once()
        with self.client() as client:
            self.assertEqual(client.get(f"/v1/jobs/{jid}").json()["status"], "cancelled")
            self.assertEqual(client.get("/v1/health").json()["queue"]["queued"], 0)
