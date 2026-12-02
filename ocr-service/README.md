# Aegis OCR Service (`ocr-service/`)

Standalone **FastAPI + PyMuPDF + OpenCV + Official PaddleOCR (`3.7.0`)** microservice returning text, normalized `[x1, y1, x2, y2]` bounding boxes, confidence scores, page kinds (`digital`, `scanned`, `mixed`, `blank`), boundary hints, and deterministic document classification.

## Endpoints
- `GET /health` — Liveness & RAM/CPU diagnostics
- `GET /ready` — Readiness after PaddleOCR startup warmup
- `POST /v1/extract` — Multipart file upload (PDF/PNG/JPEG/WEBP/TIFF) protected by `X-API-Key`
- `POST /v1/extract/crop` — Targeted region verification (`page_number` + `x1,y1,x2,y2`) protected by `X-API-Key`

## Run Locally (Docker)
```bash
docker build -t aegis-ocr-service ./ocr-service
docker run -p 8000:8000 -e OCR_API_KEY=change-me-local-ocr-key aegis-ocr-service
```

## Run Locally (Python Virtualenv)
```powershell
cd ocr-service
.\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000
```

## Run Tests
```powershell
.\.venv\Scripts\python.exe -m pytest -v
```
