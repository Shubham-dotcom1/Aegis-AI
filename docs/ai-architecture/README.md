# Aegis AI — Backend Production Architecture & Audit

## 1. Phase 0 Audit (Verified Codebase Reality)

- **Runtime**: Modular monolith in TypeScript (`src/index.ts`, Express 5, compiled to `dist/`).
- **Authentication**:
  - Regular users: Supabase Auth (Email/Password + Google & Microsoft OAuth; GitHub OAuth intentionally removed).
  - Admin portal: Hidden endpoint `/api/v1/sys-9x7k/session` using custom HMAC-SHA256 JWT + `scrypt` password hashing (`src/utils/security.ts`, `src/middleware/auth.ts`).
- **Chat AI Engine (`/api/v1/command-center`)**:
  - `gemini-3.5-flash-lite` (standard requests) & `gemini-3.5-flash` (complex/fallback) via `@google/genai` (`src/config/ai.ts`).
  - Workspace context built from Supabase Postgres (`organizations`, `invoices`, `clients`, `documents`, `workflows`) in `src/controllers/commandCenterController.ts`.
  - Conversation persistence in `public.ai_command_history`.
- **Document Extraction Pipeline**:
  - Private Supabase Storage (`documents`, `invoices`) + SHA-256 content deduplication.
  - Azure Container Apps (`eastasia`, scale-to-zero) FastAPI `PaddleOCR 3.7.0` + `PyMuPDF` (`ocr-service/`).
  - Deterministic parser & GST validation (`src/services/extraction/*`), conditional Gemini fallback, `document_pages` text store.
- **Redis & Queue**:
  - Upstash Redis (`src/lib/redis.ts`, `src/config/redis.ts`): extraction caching, distributed locks, sliding-window rate limits (`GEMINI_RPM_LIMIT`, `UPLOAD_RPM_LIMIT`).
  - Background queue: PostgreSQL `processing_jobs` (`QUEUE_PROVIDER=postgres`) to preserve Upstash free-tier limits.

## 2. Target Modular Architecture (`src/ai/` + Existing Services)

```
API Request (/api/v1/*)
  └─> Authentication Resolver (requireAuth: Admin HMAC JWT | Supabase Auth)
        └─> Unified Authorization (src/middleware/rbac.ts -> Role + Permission Check)
              └─> Correlation ID + Structured Redacted Logger (src/ai/logger.ts)
                    └─> Input Guardrails (src/ai/guardrails.ts)
                          └─> Central Orchestrator (src/ai/orchestrator.ts)
                                ├─> Workspace Data Adapter (existing DB telemetry)
                                ├─> [Phase 2] pgvector RAG (reusing document_pages)
                                └─> [Phase 4] Internal Tool Registry (MCP-ready)
                                      └─> Versioned Task Prompts (src/ai/prompts.ts)
                                            └─> Deterministic Model Router (Flash-Lite vs Flash)
                                                  └─> AIProvider Abstraction (src/ai/provider.ts)
                                                        └─> Output Guardrails -> Existing API JSON
```

## 3. Pragmatic Scope Decisions (Best Fit for Project)

- Keep **Google + Microsoft OAuth** only; do not re-add GitHub.
- Avoid heavy telemetry stacks (OpenTelemetry + Langfuse + Prometheus) on Render; use zero-dependency redacted JSON logging + additive Postgres audit traces.
- Reuse `document_pages.full_text` and `processing_jobs` Postgres queue for Phase 2 `pgvector` RAG (avoid external vector DBs, LangChain, or BullMQ).
- Map RBAC permissions directly onto Aegis AI's existing 6 roles (`OWNER`, `ADMIN`, `ACCOUNTANT`, `REVIEWER`, `USER`, `VIEWER`) rather than inventing incompatible roles.
- Keep external MCP servers deferred until a real Drive/Gmail/ERP OAuth connector is needed; build the internal typed tool registry first.

## 4. Rollback & Phased Delivery Status

- **Phase 1 (Implemented & Verified)**: `src/ai/{logger,guardrails,prompts,provider,orchestrator}.ts`, `src/middleware/rbac.ts`, `src/utils/security.ts` key rotation (`JWT_SECRET_PREVIOUS`), `analyticsController.ts` strict tenant scoping, RBAC route guards on `/command-center`, `/analytics`, `/documents`, `/invoices`. Zero DB migrations required.
- **Phase 2 (Implemented & Ready for Migration)**:
  - SQL migration: `supabase/migrations/004_ai_rag_and_observability.sql` (`vector` extension, `ai_document_index`, `ai_document_chunks` with HNSW index + RLS, `match_ai_document_chunks` tenant-scoped RPC, `ai_audit_traces`).
  - Modules: `src/ai/rag/{config,chunker,embeddings,indexer,retriever}.ts`, wired into `orchestrator.ts`, `commandCenterController.ts`, `documentsController.ts` (sync upload enqueue + delete cleanup), and `extractionWorker.ts` (`rag-indexing` Postgres queue consumer).
  - Controlled by `RAG_ENABLED=false` feature flag until `004_ai_rag_and_observability.sql` is applied in Supabase SQL Editor.
- **Phase 3 (Implemented & Verified)**:
  - Versioned + permission-scoped Redis cache (`src/ai/cache.ts`) for RAG retrieval (`aegis:rag:ret:*`) and stateless AI replies (`aegis:ai:resp:*`).
  - O(1) cache epoch invalidation (`bumpOrgDataVersion`) triggered on invoice (`ws`) and document (`doc`) mutations.
  - Per-model circuit breaker (`src/ai/circuitBreaker.ts`) integrated into `orchestrator.ts` so open circuits skip unhealthy models immediately and `4xx` errors never trip the breaker.
- **Phase 4 (Implemented & Verified)**:
  - Internal typed tool registry (`src/ai/tools/registry.ts`, `builtins.ts`, `confirmationStore.ts`, `types.ts`) with MCP-compatible tool descriptors (`listMcpDescriptors()`).
  - Read tools: `search_documents`, `get_invoice`, `get_workspace_metrics`. Gated write tool: `create_invoice_draft` requiring `invoices.create` + short-lived user/org-bound confirmation token + idempotency key.
  - Endpoints: `GET /api/v1/command-center/tools`, `POST /api/v1/command-center/tools/execute`. External MCP server deployment intentionally deferred.
- **Phase 5 (Implemented & Verified)**:
  - Lightweight audit trace persistence (`src/ai/observability.ts` → `public.ai_audit_traces`, non-blocking, secret-redacted) + `GET /api/v1/command-center/observability` (`reports.read`).
- **Phase 4 (Planned)**: Internal typed tool registry (`search_documents`, `get_invoice`, `get_workspace_metrics`, gated `create_invoice_draft`) with explicit confirmation tokens.
- **Phase 5 (Planned)**: `ai_audit_traces` persistence + integration/security hardening.
