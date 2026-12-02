-- Aegis AI Document Intelligence, Two-Model Extraction & Private Storage Migration (003)
-- Idempotent migration tailored to Aegis AI's existing schema.sql & 002_tenant_isolation.sql.
-- Run in Supabase Dashboard -> SQL Editor.

-- 1. Extensions for trigram vendor matching
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 2. Extend public.documents for hash deduplication, page tracking & extraction provenance
ALTER TABLE public.documents
  ADD COLUMN IF NOT EXISTS file_hash TEXT,
  ADD COLUMN IF NOT EXISTS storage_key TEXT,
  ADD COLUMN IF NOT EXISTS mime_type TEXT,
  ADD COLUMN IF NOT EXISTS file_size_bytes BIGINT,
  ADD COLUMN IF NOT EXISTS page_count INTEGER DEFAULT 1,
  ADD COLUMN IF NOT EXISTS engine_version TEXT,
  ADD COLUMN IF NOT EXISTS preprocessing_version TEXT,
  ADD COLUMN IF NOT EXISTS extraction_metadata JSONB DEFAULT '{}'::jsonb;

-- Backfill org_id if any rows missed it
UPDATE public.documents d
SET org_id = c.org_id
FROM public.clients c
WHERE d.client_id = c.id AND d.org_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_documents_org_hash
  ON public.documents (org_id, file_hash)
  WHERE file_hash IS NOT NULL AND org_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_documents_org_status_created
  ON public.documents (org_id, status, created_at DESC);

-- 3. Extend public.invoices for full GST breakdown, evidence JSONB & deduplication
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS file_hash TEXT,
  ADD COLUMN IF NOT EXISTS document_id UUID REFERENCES public.documents(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS storage_key TEXT,
  ADD COLUMN IF NOT EXISTS vendor_gstin TEXT,
  ADD COLUMN IF NOT EXISTS customer_name TEXT,
  ADD COLUMN IF NOT EXISTS customer_gstin TEXT,
  ADD COLUMN IF NOT EXISTS normalized_invoice_number TEXT,
  ADD COLUMN IF NOT EXISTS currency TEXT DEFAULT 'INR',
  ADD COLUMN IF NOT EXISTS taxable_amount NUMERIC(14,2),
  ADD COLUMN IF NOT EXISTS cgst_amount NUMERIC(14,2),
  ADD COLUMN IF NOT EXISTS sgst_amount NUMERIC(14,2),
  ADD COLUMN IF NOT EXISTS igst_amount NUMERIC(14,2),
  ADD COLUMN IF NOT EXISTS cess_amount NUMERIC(14,2),
  ADD COLUMN IF NOT EXISTS discount_amount NUMERIC(14,2),
  ADD COLUMN IF NOT EXISTS other_charges NUMERIC(14,2),
  ADD COLUMN IF NOT EXISTS reverse_charge BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS extraction_evidence JSONB DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS validation_summary JSONB DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS duplicate_candidate_of UUID REFERENCES public.invoices(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_invoice_review_queue
  ON public.invoices (org_id, created_at DESC)
  WHERE status IN ('review', 'review_required', 'needs_manual_entry');

CREATE INDEX IF NOT EXISTS idx_invoices_gst_fingerprint
  ON public.invoices (org_id, vendor_gstin, normalized_invoice_number)
  WHERE vendor_gstin IS NOT NULL AND normalized_invoice_number IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_invoices_org_file_hash
  ON public.invoices (org_id, file_hash)
  WHERE file_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_invoices_vendor_trgm
  ON public.invoices USING gin (vendor_name gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_clients_name_trgm
  ON public.clients USING gin (name gin_trgm_ops);

-- 4. Page-level OCR & Digital PDF Text Records
CREATE TABLE IF NOT EXISTS public.document_pages (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  document_id UUID NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
  page_number INTEGER NOT NULL CHECK (page_number >= 1),
  page_hash TEXT NOT NULL,
  page_kind TEXT NOT NULL DEFAULT 'digital', -- digital | scanned | mixed | blank
  boundary_role TEXT DEFAULT 'standalone', -- start | continuation | end | standalone | blank | attachment
  document_group_index INTEGER DEFAULT 1,
  classified_type TEXT,
  source_engine TEXT NOT NULL DEFAULT 'pymupdf', -- pymupdf | paddleocr | none
  engine_version TEXT,
  avg_confidence NUMERIC(5,4),
  full_text TEXT DEFAULT '',
  text_blocks JSONB DEFAULT '[]'::jsonb,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE (document_id, page_number)
);

CREATE INDEX IF NOT EXISTS idx_document_pages_org_hash
  ON public.document_pages (org_id, page_hash);

-- 5. Version-Aware Extraction Result Cache (PostgreSQL source of truth)
CREATE TABLE IF NOT EXISTS public.extraction_cache (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  content_hash TEXT NOT NULL,
  document_type TEXT NOT NULL DEFAULT 'Unknown',
  engine_version TEXT NOT NULL,
  preprocessing_version TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  source_summary TEXT DEFAULT 'deterministic',
  result_json JSONB NOT NULL,
  hit_count INTEGER DEFAULT 0,
  last_accessed_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE (org_id, content_hash, document_type, engine_version, preprocessing_version, schema_version, prompt_version)
);

CREATE INDEX IF NOT EXISTS idx_extraction_cache_lookup
  ON public.extraction_cache (org_id, content_hash, schema_version);

-- 6. PostgreSQL-Backed Idempotent Job Queue (Free-Tier Default)
CREATE TABLE IF NOT EXISTS public.processing_jobs (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  document_id UUID REFERENCES public.documents(id) ON DELETE CASCADE,
  invoice_id UUID REFERENCES public.invoices(id) ON DELETE SET NULL,
  queue_name TEXT NOT NULL DEFAULT 'ocr-interactive', -- ocr-interactive | ocr-bulk | gemini-extraction
  status TEXT NOT NULL DEFAULT 'QUEUED',
  progress INTEGER NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 100),
  idempotency_key TEXT UNIQUE NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_summary JSONB DEFAULT '{}'::jsonb,
  stage_timings JSONB DEFAULT '{}'::jsonb,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_retry_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  locked_at TIMESTAMP WITH TIME ZONE,
  locked_by TEXT,
  error_message TEXT,
  dead_lettered BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_jobs_org_status_created
  ON public.processing_jobs (org_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_jobs_worker_poll
  ON public.processing_jobs (queue_name, status, next_retry_at)
  WHERE dead_lettered = FALSE;

-- 7. Invoice Line Items (Preserves multi-rate GST item breakdown)
CREATE TABLE IF NOT EXISTS public.invoice_line_items (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  invoice_id UUID NOT NULL REFERENCES public.invoices(id) ON DELETE CASCADE,
  line_number INTEGER NOT NULL CHECK (line_number >= 1),
  description TEXT NOT NULL,
  hsn_sac TEXT,
  quantity NUMERIC(14,4),
  unit_price NUMERIC(14,4),
  discount_amount NUMERIC(14,2) DEFAULT 0,
  taxable_value NUMERIC(14,2),
  gst_rate NUMERIC(6,2),
  cgst_amount NUMERIC(14,2),
  sgst_amount NUMERIC(14,2),
  igst_amount NUMERIC(14,2),
  cess_amount NUMERIC(14,2),
  line_total NUMERIC(14,2),
  raw_text TEXT,
  page_number INTEGER,
  bbox JSONB,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_invoice_line_items_invoice
  ON public.invoice_line_items (invoice_id, line_number);

-- 8. Human Correction & Audit Events (Never erases original AI/OCR evidence)
CREATE TABLE IF NOT EXISTS public.invoice_corrections (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  invoice_id UUID NOT NULL REFERENCES public.invoices(id) ON DELETE CASCADE,
  field_name TEXT NOT NULL,
  original_value TEXT,
  corrected_value TEXT,
  original_source TEXT,
  reason TEXT,
  corrected_by TEXT NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_invoice_corrections_invoice
  ON public.invoice_corrections (invoice_id, created_at DESC);

-- 9. Gemini Quota & Cost Control Counter Table
CREATE TABLE IF NOT EXISTS public.ai_usage_counters (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  scope_key TEXT NOT NULL, -- 'global' or org UUID
  period_type TEXT NOT NULL, -- 'daily' | 'monthly'
  period_key TEXT NOT NULL, -- 'YYYY-MM-DD' or 'YYYY-MM'
  request_count INTEGER NOT NULL DEFAULT 0,
  estimated_tokens BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE (scope_key, period_type, period_key)
);

-- 10. Enable RLS & Tenant Isolation Policies on New Tables
ALTER TABLE public.document_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.extraction_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.processing_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invoice_line_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invoice_corrections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_usage_counters ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'document_pages', 'extraction_cache', 'processing_jobs',
    'invoice_line_items', 'invoice_corrections'
  ]
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON public.%I;', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON public.%I FOR ALL USING (org_id = public.current_user_org_id()) WITH CHECK (org_id = public.current_user_org_id());',
      tbl
    );
  END LOOP;
END $$;

-- 11. Flip Supabase Storage Buckets Private (backend serves short-lived signed URLs via service_role)
UPDATE storage.buckets
SET public = FALSE
WHERE id IN ('documents', 'invoices');

DROP POLICY IF EXISTS "Public Access" ON storage.objects;
DROP POLICY IF EXISTS "Public Access for Documents" ON storage.objects;

DROP POLICY IF EXISTS "Tenant Read Documents" ON storage.objects;
CREATE POLICY "Tenant Read Documents"
ON storage.objects FOR SELECT
TO authenticated
USING (
  bucket_id IN ('documents', 'invoices')
  AND (storage.foldername(name))[1] = public.current_user_org_id()::text
);
