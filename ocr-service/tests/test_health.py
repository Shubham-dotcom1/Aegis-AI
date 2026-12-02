import io
from fastapi.testclient import TestClient
from app.main import app


def test_health_and_ready():
    with TestClient(app) as client:
        root = client.get("/")
        assert root.status_code == 200
        assert root.json()["status"] == "ok"

        h = client.get("/health")
        assert h.status_code == 200
        body = h.json()
        assert body["status"] == "ok"
        assert body["model_loaded"] is True
        assert body["cpu_threads"] >= 1

        r = client.get("/ready")
        assert r.status_code == 200


def test_security_rejects_missing_api_key_and_bad_mime():
    with TestClient(app) as client:
        unauth = client.post(
            "/v1/extract",
            files={"file": ("test.png", b"\x89PNG\r\n\x1a\n1234", "image/png")},
        )
        assert unauth.status_code == 401

        bad_mime = client.post(
            "/v1/extract",
            headers={"X-API-Key": "change-me-local-ocr-key"},
            files={"file": ("malware.exe", b"MZ\x90\x00\x03\x00\x00\x00", "application/octet-stream")},
        )
        assert bad_mime.status_code == 415
