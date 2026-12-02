# Free-Tier Cost Optimization & Guardrails

## Zero / Minimal Recurring Infrastructure Design
- **Supabase PostgreSQL + Storage (Existing Project)**: Uses the existing project cleanly for relational invoices, `document_pages`, `extraction_cache`, `processing_jobs`, `pg_trgm` fuzzy vendor lookup, and private `documents` / `invoices` buckets without creating extra paid databases.
- **No Paid Managed Redis**: `QUEUE_PROVIDER=postgres` and `REDIS_ENABLED=false` run out of the box on Supabase Postgres. Local Docker Compose uses open-source `valkey/valkey:8.0-alpine`.
- **Gemini Cost Protection (`costControlService.ts`)**:
  - Clean digital PDFs (**Route A**) and clear scanned GST invoices (**Route B**) use **0 Gemini API calls**.
  - Duplicate uploads are stopped on the client (`/check-hash`) and server (`file_hash`) **before** OCR or Gemini runs.
  - `GEMINI_DAILY_MAX_REQUESTS` and `GEMINI_MONTHLY_MAX_REQUESTS` enforce hard caps tracked in `ai_usage_counters`.
  - Free-tier privacy toggle `GEMINI_ALLOW_SENSITIVE_DOCUMENTS=false` blocks real confidential invoices from leaving local infrastructure unless explicitly enabled on an authorized tier.
- **Storage Hygiene**:
  - Content-addressed deduplication (`{org_id}/{sha256}-{filename}`) prevents duplicate bytes in Storage.
  - Rendered page derivatives are processed transiently in memory/temp buffers and never uploaded permanently to Storage.

## Provider Limit Verification Checklist
Configure exact caps in `.env` after verifying current official quotas in:
- Google AI Studio / Gemini API rate-limit console (RPM / RPD / TPM limits per model).
- Supabase Project Usage dashboard (Database size, Storage GB, Storage egress GB).
- Azure Cost Management + Subscriptions credits page (before setting `AZURE_DEPLOYMENT_ENABLED=true`).
