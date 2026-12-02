# Aegis AI — Backend & Document Intelligence Engine

AI-powered Finance, Accounting, and CRM operating backend built with **Node.js (Express + TypeScript)**, **Supabase (PostgreSQL + Private Storage + Auth)**, **FastAPI + PaddleOCR (`ocr-service/`)**, **Google Gemini (`@google/genai`)**, and **Upstash Redis (`@upstash/redis` + `@upstash/ratelimit`)**.

---

## Core Architecture

- **Multi-Tenant CRM & Auth (`src/controllers/`, `src/routes/`)**
  - Strict organization isolation (`org_id` scoping + PostgreSQL RLS).
  - Public normal-user auth (`/api/v1/auth/*`): Email+Password (`scrypt` salted hashing + `JWT_SECRET` HMAC-SHA256 tokens) and Social OAuth (`google`, `github`, `azure`).
  - Single Admin operational gate mounted separately under `/api/v1/sys-9x7k/*` (`requireAdmin` returns `404` to non-admins).
- **Two-Model Document & Invoice Intelligence (`src/services/extraction/`, `ocr-service/`)**
  1. **Cache & Deduplication First**: SHA-256 verification (`org_id + file_hash`), version-aware cache (`extraction_cache` + Upstash Redis `src/lib/redis.ts`), and candidate duplicate invoice detection (`org_id + vendor_gstin + normalized_invoice_number`).
  2. **Model 1 — Local OCR (`ocr-service/`)**: Standalone Python FastAPI microservice with `PyMuPDF` digital text inspection (skips OCR on clean digital PDFs), derivative OpenCV preprocessing, deterministic classification & multi-page invoice grouping, and official `PaddleOCR 3.7.0` (`PP-OCRv5_mobile_det` / `PP-OCRv5_mobile_rec`).
  3. **Deterministic Extraction & Indian GST Engine**: Regex/proximity extraction (`deterministicParser.ts`), official mod-36 GSTIN checksum & state mapping, and minor-unit arithmetic (`validationEngine.ts`).
  4. **Model 2 — Conditional Gemini (`geminiExtractor.ts`)**: Used only when deterministic parsing/validation fails, or as automatic failover if local OCR is unavailable (`costControlService.ts` + `@upstash/ratelimit`).
  5. **Resilient Failover & Queue**: Bidirectional fallback between local OCR and Gemini, plus PostgreSQL-backed idempotent job queue (`src/queues/jobQueue.ts`, `src/workers/extractionWorker.ts`).
- **Private Storage Buckets**: `documents` and `invoices` buckets serve time-limited signed URLs (`resolveReadableSignedUrl`).

---

## Folder Structure

- `src/controllers/` — Express handlers (`auth`, `documents`, `invoices`, `clients`, `ledgers`, `analytics`, `webhooks`, etc.)
- `src/services/extraction/` — Cache, SHA-256, storage, OCR client, deterministic parser, GST validation, reconciliation, Gemini extractor, cost controls, and routing
- `src/lib/redis.ts` & `src/config/redis.ts` — Upstash REST (`@upstash/redis` + `@upstash/ratelimit`) and `ioredis` / Valkey fallback
- `src/queues/` & `src/workers/` — PostgreSQL `processing_jobs` background worker (`ocr-interactive` / `ocr-bulk`)
- `ocr-service/` — Standalone Python FastAPI + PyMuPDF + OpenCV + PaddleOCR microservice + `Dockerfile`
- `supabase/` — SQL schema (`schema.sql`) and migrations (`002_tenant_isolation.sql`, `003_document_intelligence.sql`)
- `infrastructure/` — `docker-compose.yml` (OCR + Backend + optional `valkey` profile)
- `documentation/` — Architecture, flow, cost optimization, deployment guide, and measured benchmark report
- `tests/` — Unit, GST validation, failover, and benchmark scripts

---

## Setup & Local Development

### 1. Environment Configuration
Copy `.env.example` to `.env` and fill in your credentials *(never commit `.env`)*:
- **Supabase**: `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `SUPABASE_ANON_KEY`
- **Auth Secrets**: `JWT_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD_HASH`
- **OCR Service**: `OCR_SERVICE_URL=http://127.0.0.1:8000`, `OCR_API_KEY`
- **Gemini AI**: `GEMINI_API_KEY`, `GEMINI_MODEL_FAST`, `GEMINI_MODEL_EXTRACT`, `GEMINI_ENABLED`, `GEMINI_FREE_TIER_MODE`, `GEMINI_ALLOW_SENSITIVE_DOCUMENTS`
- **Upstash Redis**: `REDIS_ENABLED`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `QUEUE_PROVIDER=postgres`

### 2. Supabase SQL Migrations
Run in **Supabase Dashboard -> SQL Editor** in order:
1. `supabase/schema.sql`
2. `supabase/migrations/002_tenant_isolation.sql`
3. `supabase/migrations/003_document_intelligence.sql`

### 3. Run Locally
1. **OCR Service** *(Terminal 1)*:
   ```powershell
   cd ocr-service
   .\.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000
   ```
2. **Backend API** *(Terminal 2)*:
   ```powershell
   npm install
   npm run build
   npm run dev
   ```
   *(Server listens on `http://localhost:3000`; health check at `GET /health`.)*

---

## Testing & Documentation
- **Backend TypeScript Check**: `npm run build`
- **Unit, GST Validation & Failover Suite**: `node tests/run-all-tests.cjs`
- **OCR Microservice Tests**: `cd ocr-service && .\.venv\Scripts\python.exe -m pytest -v`
- **Benchmark Suite**: `node tests/benchmark.cjs` (results saved in [benchmark-report.md](documentation/benchmark-report.md))
- **Cloud Deployment (Azure Container Apps + Upstash Free Tier)**: See [deployment-guide.md](documentation/deployment-guide.md) and [cost-optimization.md](documentation/cost-optimization.md).
