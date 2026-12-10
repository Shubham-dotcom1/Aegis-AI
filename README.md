# Aegis AI — Backend, AI Orchestration & Document Intelligence Engine

AI-powered Finance, Accounting, Document Intelligence, and CRM operating backend built with **Node.js (Express 5 + TypeScript)**, **Supabase (PostgreSQL + `pgvector` + Private Storage + Auth)**, **FastAPI + PaddleOCR (`ocr-service/`)**, **Google Gemini (`@google/genai`)**, and **Upstash Redis (`@upstash/redis` + `@upstash/ratelimit`)**.

---

## Core Architecture

- **Multi-Tenant Auth & Unified RBAC (`src/controllers/`, `src/middleware/`, `src/utils/security.ts`)**
  - Strict organization isolation (`org_id` scoping from verified auth claims + PostgreSQL RLS).
  - Public normal-user auth (`/api/v1/auth/*`): Email + Password (`scrypt` salted hashing) and Social OAuth (`google`, `azure` / Microsoft with explicit `email` scope).
  - Isolated Admin operational gate mounted at `/api/v1/sys-9x7k/*` (`requireAdmin` returns `404` to non-admins) with HMAC-SHA256 JWTs, `kid` header support, and zero-downtime key rotation (`JWT_SECRET_PREVIOUS`).
  - Explicit role-permission matrix (`src/middleware/rbac.ts`) mapped onto `OWNER`, `ADMIN`, `ACCOUNTANT`, `REVIEWER`, `USER`, and `VIEWER`.

- **Centralized AI Orchestration, Guardrails & Routing (`src/ai/`)**
  - **Single Orchestrator (`src/ai/orchestrator.ts`) & Provider Abstraction (`src/ai/provider.ts`)**: Deterministic routing between `gemini-3.5-flash-lite` (standard queries) and `gemini-3.5-flash` (complex analytical/compliance queries), bounded retries, and per-model circuit breakers (`src/ai/circuitBreaker.ts`).
  - **Versioned Prompts & Guardrails (`src/ai/prompts.ts`, `src/ai/guardrails.ts`)**: Task-specific prompt registry (`v2.0`), prompt-injection, secret-extraction, cross-user probe & cross-tenant storage URL defense, untrusted XML delimiter escaping, and output/signed-URL `?token=` scrubbing.
  - **User & Permission-Scoped Upstash Cache (`src/ai/cache.ts`)**: Caches embeddings, RAG results (`aegis:rag:ret:*`), and safe stateless replies (`aegis:ai:resp:*` scoped by `orgId + userId + role`) with O(1) org epoch invalidation (`ws`/`doc` versions).
  - **Semantic `pgvector` RAG (`src/ai/rag/`)**: Structure-aware page chunking reusing `document_pages.full_text` (no duplicate OCR), batch embeddings (`gemini-embedding-001`), Postgres queue background indexing (`rag-indexing`), and tenant-locked `match_ai_document_chunks` RPC (controlled by `RAG_ENABLED` feature flag).
  - **Internal Tool Registry & Observability (`src/ai/tools/`, `src/ai/observability.ts`, `src/ai/logger.ts`)**: Allowlisted business tools (`search_documents`, `get_invoice`, `get_workspace_metrics`, confirmation-gated `create_invoice_draft`) with MCP-compatible descriptors, idempotency, correlation IDs, redacted JSON logs, and `ai_audit_traces` persistence.
  - **Command Center Endpoints (`/api/v1/command-center/*`)**: Chat (`POST /`), per-user & per-org isolated history (`GET/DELETE /history`), tools (`GET /tools`, `POST /tools/execute`), and tenant metrics (`GET /observability`).

- **Two-Model Document & Invoice Intelligence (`src/services/extraction/`, `ocr-service/`)**
  1. **Cache & Deduplication First**: SHA-256 verification (`org_id + file_hash`), version-aware cache (`extraction_cache` + Upstash Redis), and candidate duplicate invoice detection.
  2. **Model 1 — Local / Azure OCR (`ocr-service/`)**: Standalone Python FastAPI microservice with `PyMuPDF` text extraction, OpenCV preprocessing, deterministic classification, and `PaddleOCR 3.7.0` (`PP-OCRv5_mobile_det` / `PP-OCRv5_mobile_rec`), deployed scale-to-zero on Azure Container Apps (`eastasia`).
  3. **Deterministic Validation & Tax Engine**: Proximity/regex extraction (`deterministicParser.ts`), GSTIN checksum/state mapping, and minor-unit math validation (`validationEngine.ts`).
  4. **Model 2 — Conditional AI Reconciliation & Failover**: Bidirectional fallback between OCR and Gemini (`costControlService.ts` + `@upstash/ratelimit`) with PostgreSQL-backed idempotent job queue (`src/queues/jobQueue.ts`, `src/workers/extractionWorker.ts`).
  5. **Private Storage Buckets**: `documents` and `invoices` buckets serve time-limited signed URLs (`resolveReadableSignedUrl`).

---

## Folder Structure

- `src/ai/` — Central orchestrator, Gemini provider, versioned prompts, guardrails, circuit breaker, cache, logger, observability, `rag/`, and `tools/`
- `src/controllers/` & `src/routes/` — Express handlers & RBAC-protected routes
- `src/middleware/` — Dual-domain `auth.ts` (`requireAuth`, `requireAdmin`) and `rbac.ts` (`requirePermission`)
- `src/services/extraction/` — SHA-256, storage, OCR client, deterministic parser, tax validation, reconciliation, Gemini extractor, cost controls, and routing
- `src/lib/redis.ts` & `src/config/redis.ts` — Upstash REST (`@upstash/redis` + `@upstash/ratelimit`) and `ioredis` fallback
- `src/queues/` & `src/workers/` — PostgreSQL `processing_jobs` background worker (`ocr-interactive`, `ocr-bulk`, `rag-indexing`)
- `ocr-service/` — Standalone Python FastAPI + PyMuPDF + OpenCV + PaddleOCR microservice + `Dockerfile`
- `supabase/` — SQL schema (`schema.sql`) and migrations (`002`–`004`)
- `docs/ai-architecture/` & `documentation/` — Architecture audit, frontend-preservation contract, deployment guide, and benchmarks
- `tests/` — AI Phase 1–5 verification suites, extraction/GST/failover tests, and benchmarks

---

## Setup & Local Development

### 1. Environment Configuration
Copy `.env.example` to `.env` and fill in your credentials *(never commit `.env`)*:
- **Supabase**: `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `SUPABASE_ANON_KEY`
- **Auth Secrets**: `JWT_SECRET`, `JWT_KEY_ID`, `JWT_SECRET_PREVIOUS` *(optional for rotation)*, `ADMIN_EMAIL`, `ADMIN_PASSWORD_HASH`
- **OCR Service**: `OCR_SERVICE_URL=http://127.0.0.1:8000`, `OCR_API_KEY`
- **Gemini AI & Cost Controls**: `GEMINI_API_KEY`, `GEMINI_MODEL_FAST`, `GEMINI_MODEL_EXTRACT`, `GEMINI_ENABLED`, `GEMINI_FREE_TIER_MODE`, `GEMINI_ALLOW_SENSITIVE_DOCUMENTS`
- **Upstash Redis & Queue**: `REDIS_ENABLED`, `REDIS_URL`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `QUEUE_PROVIDER=postgres`
- **AI RAG & Cache Flags**: `RAG_ENABLED=false` *(enable after running migration `004`)*, `RAG_EMBEDDING_MODEL=gemini-embedding-001`, `AI_RESPONSE_CACHE_ENABLED=true`

### 2. Supabase SQL Migrations
Run in **Supabase Dashboard -> SQL Editor** in order:
1. `supabase/schema.sql`
2. `supabase/migrations/002_tenant_isolation.sql`
3. `supabase/migrations/003_document_intelligence.sql`
4. `supabase/migrations/004_ai_rag_and_observability.sql` *(enables `pgvector` RAG tables/RPC + `ai_audit_traces`)*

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
- **Backend TypeScript Check**: `npm run build` *(on Render with `NODE_ENV=production`, use `npm install --include=dev && npm run build`)*
- **Phase 1 (Orchestration, RBAC, Guardrails, JWT Rotation)**: `node tests/test-ai-phase1.cjs`
- **Phase 2 (Chunking, `pgvector` RAG & Tenant Isolation)**: `node tests/test-ai-phase2.cjs`
- **Phase 3 (Redis Cache, Epoch Invalidation & Circuit Breaker)**: `node tests/test-ai-phase3.cjs`
- **Phase 4–5 (Tool Registry, Confirmations & Observability)**: `node tests/test-ai-phase4-5.cjs`
- **Extraction, GST Validation & Failover Suite**: `node tests/run-all-tests.cjs`
- **OCR Microservice Tests**: `cd ocr-service && .\.venv\Scripts\python.exe -m pytest -v`
- **Architecture & Cloud Guides**: See [docs/ai-architecture/README.md](docs/ai-architecture/README.md), [deployment-guide.md](documentation/deployment-guide.md), and [cost-optimization.md](documentation/cost-optimization.md).
