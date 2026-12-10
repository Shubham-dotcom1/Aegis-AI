-- Aegis AI Phase 2 & 5 Migration (004): pgvector Document RAG + AI Audit Traces
-- Strictly additive migration. Run in Supabase Dashboard -> SQL Editor before setting RAG_ENABLED=true.

-- 1. Enable pgvector extension
CREATE EXTENSION IF NOT EXISTS vector;

-- 2. Track per-document RAG indexing status & versioned content hash
CREATE TABLE IF NOT EXISTS public.ai_document_index (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  document_id UUID NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
  indexing_status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | INDEXING | INDEXED | FAILED
  content_hash TEXT NOT NULL,
  extraction_version TEXT NOT NULL DEFAULT 'paddleocr-3.7.0',
  embedding_model TEXT NOT NULL DEFAULT 'gemini-embedding-001',
  embedding_version TEXT NOT NULL DEFAULT 'rag-v1',
  chunk_count INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE (document_id)
);

CREATE INDEX IF NOT EXISTS idx_ai_document_index_org_status
  ON public.ai_document_index (org_id, indexing_status, updated_at DESC);

-- 3. Store document chunks & 768-d embeddings strictly scoped by org_id & document_id
CREATE TABLE IF NOT EXISTS public.ai_document_chunks (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  document_id UUID NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
  page_number INTEGER,
  section_title TEXT,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  embedding vector(768) NOT NULL,
  embedding_model TEXT NOT NULL DEFAULT 'gemini-embedding-001',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE (document_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_ai_chunks_org_doc
  ON public.ai_document_chunks (org_id, document_id, chunk_index);

CREATE INDEX IF NOT EXISTS idx_ai_chunks_org_hash
  ON public.ai_document_chunks (org_id, content_hash);

-- HNSW cosine index works immediately even on empty tables without a training step
CREATE INDEX IF NOT EXISTS idx_ai_chunks_embedding_hnsw
  ON public.ai_document_chunks USING hnsw (embedding vector_cosine_ops);

-- 4. Lightweight AI Observability Audit Traces (zero raw secrets/prompts stored)
CREATE TABLE IF NOT EXISTS public.ai_audit_traces (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  correlation_id TEXT NOT NULL,
  org_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  intent TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  model_used TEXT NOT NULL,
  rag_used BOOLEAN NOT NULL DEFAULT FALSE,
  cache_hit BOOLEAN NOT NULL DEFAULT FALSE,
  tool_calls JSONB NOT NULL DEFAULT '[]'::jsonb,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'OK',
  error_summary TEXT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_audit_traces_org_created
  ON public.ai_audit_traces (org_id, created_at DESC);

-- 5. Enable RLS & Tenant Isolation Policies on New Tables
ALTER TABLE public.ai_document_index ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_document_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_audit_traces ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'ai_document_index', 'ai_document_chunks', 'ai_audit_traces'
  ]
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON public.%I;', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON public.%I FOR ALL USING (org_id = public.current_user_org_id()) WITH CHECK (org_id = public.current_user_org_id());',
      tbl
    );
  END LOOP;
END $$;

-- 6. Tenant-isolated vector similarity RPC (enforces org_id on both chunks and documents)
CREATE OR REPLACE FUNCTION public.match_ai_document_chunks(
  p_org_id UUID,
  p_query_embedding vector(768),
  p_match_count INTEGER DEFAULT 5,
  p_min_similarity FLOAT DEFAULT 0.35
)
RETURNS TABLE (
  chunk_id UUID,
  document_id UUID,
  document_type TEXT,
  storage_key TEXT,
  page_number INTEGER,
  section_title TEXT,
  content TEXT,
  metadata JSONB,
  similarity FLOAT
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    c.id AS chunk_id,
    c.document_id,
    COALESCE(d.document_type, 'Document') AS document_type,
    d.storage_key,
    c.page_number,
    c.section_title,
    c.content,
    c.metadata,
    (1 - (c.embedding <=> p_query_embedding))::FLOAT AS similarity
  FROM public.ai_document_chunks c
  INNER JOIN public.documents d
    ON d.id = c.document_id
   AND d.org_id = p_org_id
  WHERE c.org_id = p_org_id
    AND (1 - (c.embedding <=> p_query_embedding)) >= p_min_similarity
  ORDER BY c.embedding <=> p_query_embedding ASC
  LIMIT LEAST(GREATEST(p_match_count, 1), 15);
$$;
