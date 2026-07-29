-- 002_tenant_isolation.sql
-- Fixes: document_requests / requested_items / documents have NO org_id today.
-- Backend currently trusts client_id from query params with zero auth check —
-- this migration closes that hole at the DB layer (defense in depth, not just app code).

-- 1. Add org_id to tables that are missing it, backfilled from clients.org_id
ALTER TABLE public.document_requests ADD COLUMN IF NOT EXISTS org_id UUID REFERENCES public.organizations(id);
ALTER TABLE public.documents        ADD COLUMN IF NOT EXISTS org_id UUID REFERENCES public.organizations(id);

UPDATE public.document_requests dr
SET org_id = c.org_id
FROM public.clients c
WHERE dr.client_id = c.id AND dr.org_id IS NULL;

UPDATE public.documents d
SET org_id = c.org_id
FROM public.clients c
WHERE d.client_id = c.id AND d.org_id IS NULL;

ALTER TABLE public.document_requests ALTER COLUMN org_id SET NOT NULL;
ALTER TABLE public.documents        ALTER COLUMN org_id SET NOT NULL;

-- requested_items has no direct org_id; it's scoped via request_id -> document_requests.org_id.
-- Enforce via join in RLS policy below rather than denormalizing (keeps it in sync automatically).

-- 2. Users table: link auth.users -> organizations properly (needed for auth middleware + RLS)
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'VIEWER';
-- Constrain to the roles defined in the RBAC plan
ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE public.users ADD CONSTRAINT users_role_check
  CHECK (role IN ('OWNER', 'ADMIN', 'ACCOUNTANT', 'REVIEWER', 'VIEWER'));

-- 3. Indexes for the columns every query will now filter by
CREATE INDEX IF NOT EXISTS idx_document_requests_org_id ON public.document_requests(org_id);
CREATE INDEX IF NOT EXISTS idx_documents_org_id ON public.documents(org_id);
CREATE INDEX IF NOT EXISTS idx_clients_org_id ON public.clients(org_id);
CREATE INDEX IF NOT EXISTS idx_users_org_id ON public.users(org_id);

-- 4. Enable RLS. Backend still uses the service-role key (which bypasses RLS by design),
-- so RLS here is the safety net for any future path that uses the anon/user key
-- (e.g. if you ever expose Supabase directly to a client app or Edge Function).
ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.requested_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_clients ON public.clients
  USING (org_id = (SELECT org_id FROM public.users WHERE auth_id = auth.uid()));

CREATE POLICY tenant_isolation_document_requests ON public.document_requests
  USING (org_id = (SELECT org_id FROM public.users WHERE auth_id = auth.uid()));

CREATE POLICY tenant_isolation_documents ON public.documents
  USING (org_id = (SELECT org_id FROM public.users WHERE auth_id = auth.uid()));

CREATE POLICY tenant_isolation_requested_items ON public.requested_items
  USING (
    request_id IN (
      SELECT id FROM public.document_requests
      WHERE org_id = (SELECT org_id FROM public.users WHERE auth_id = auth.uid())
    )
  );

CREATE POLICY self_org_users ON public.users
  USING (org_id = (SELECT org_id FROM public.users WHERE auth_id = auth.uid()));
