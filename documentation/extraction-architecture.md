# Aegis AI Document Intelligence Architecture

## Overview
Aegis AI uses a **strict two-model tiered architecture** separating cheap local deterministic / OCR processing from selective cloud semantic understanding:

1. **Model 1 — Local PaddleOCR (`ocr-service/`)**: FastAPI microservice loading official lightweight `PP-OCRv5_mobile_det` and `PP-OCRv5_mobile_rec` once at startup. Handled via `PyMuPDF` + `OpenCV` + `PaddleOCR`.
2. **Model 2 — Cloud Gemini (`geminiExtractor.ts`)**: Configurable `GEMINI_MODEL_FAST` (`gemini-2.5-flash-lite`) for text-only OCR structuring and `GEMINI_MODEL_EXTRACT` (`gemini-2.5-flash`) for targeted single-page/crop visual verification when deterministic checks fail.

## Key Design Boundaries
- **Cache & Deduplication First**: SHA-256 (`org_id + file_hash`) and versioned `extraction_cache` lookups occur **before** OCR or Gemini.
- **No Unnecessary AI Models**: Zero docTR, RapidOCR, Tesseract, EasyOCR, Surya, or extra embedding models. Approximate vendor lookup uses PostgreSQL `pg_trgm`.
- **Two-Model Reconciliation**: Outputs unify into `ExtractedField<T>` preserving source engine, page, normalized `[x1, y1, x2, y2]` bbox, raw printed string, and validation status. Critical disagreements flag `REVIEW_REQUIRED` rather than silently overwriting or averaging values.
- **Zero-Cost Default Queue**: PostgreSQL-backed `processing_jobs` (`ocr-interactive` and `ocr-bulk` lanes) works out of the box without paid Redis hosting, with optional local Valkey via `docker compose --profile valkey up`.
