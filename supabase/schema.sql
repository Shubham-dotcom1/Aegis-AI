-- Aegis AI Database Schema v1.1

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- Organizations
CREATE TABLE IF NOT EXISTS public.organizations (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name TEXT NOT NULL,
    plan TEXT DEFAULT 'Enterprise',
    storage_used NUMERIC DEFAULT 0,
    storage_total NUMERIC DEFAULT 100,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Users (Linked to Supabase Auth conceptually, or just internal mapping)
CREATE TABLE IF NOT EXISTS public.users (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    org_id UUID REFERENCES public.organizations(id) ON DELETE CASCADE,
    email TEXT UNIQUE NOT NULL,
    role TEXT NOT NULL DEFAULT 'accountant',
    auth_id UUID, -- Reference to auth.users if needed
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Clients
CREATE TABLE IF NOT EXISTS public.clients (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    org_id UUID REFERENCES public.organizations(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    industry TEXT,
    email TEXT NOT NULL,
    phone TEXT,
    location TEXT,
    status TEXT DEFAULT 'active',
    risk_score TEXT DEFAULT 'low',
    total_billed NUMERIC DEFAULT 0,
    onboarded_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Invoices
CREATE TABLE IF NOT EXISTS public.invoices (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    org_id UUID REFERENCES public.organizations(id) ON DELETE CASCADE,
    client_id UUID REFERENCES public.clients(id) ON DELETE SET NULL,
    invoice_number TEXT NOT NULL,
    vendor_name TEXT NOT NULL,
    invoice_date DATE,
    due_date DATE,
    gst_amount NUMERIC DEFAULT 0,
    total_amount NUMERIC NOT NULL,
    status TEXT DEFAULT 'unpaid',
    ai_confidence NUMERIC,
    risk_score TEXT DEFAULT 'low',
    flags TEXT[] DEFAULT '{}',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Notifications
CREATE TABLE IF NOT EXISTS public.notifications (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    org_id UUID REFERENCES public.organizations(id) ON DELETE CASCADE,
    user_id UUID REFERENCES public.users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    "desc" TEXT,
    time TEXT,
    "group" TEXT DEFAULT 'Today',
    type TEXT DEFAULT 'info',
    is_read BOOLEAN DEFAULT FALSE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- AI Command History
CREATE TABLE IF NOT EXISTS public.ai_command_history (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    org_id UUID REFERENCES public.organizations(id) ON DELETE CASCADE,
    user_id UUID REFERENCES public.users(id) ON DELETE CASCADE,
    prompt TEXT NOT NULL,
    response TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Inbox Emails
CREATE TABLE IF NOT EXISTS public.inbox_emails (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    org_id UUID REFERENCES public.organizations(id) ON DELETE CASCADE,
    sender TEXT NOT NULL,
    sender_email TEXT NOT NULL,
    subject TEXT,
    body TEXT,
    date TEXT,
    is_read BOOLEAN DEFAULT FALSE,
    ai_status TEXT DEFAULT 'pending',
    webhook_status TEXT DEFAULT 'pending',
    attachments JSONB DEFAULT '[]'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Org Settings
CREATE TABLE IF NOT EXISTS public.org_settings (
    org_id UUID PRIMARY KEY REFERENCES public.organizations(id) ON DELETE CASCADE,
    timezone TEXT DEFAULT 'Asia/Kolkata (IST)',
    support_email TEXT,
    production_api_key TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Webhook Endpoints
CREATE TABLE IF NOT EXISTS public.webhook_endpoints (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    org_id UUID REFERENCES public.organizations(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    events TEXT[] DEFAULT '{}',
    status TEXT DEFAULT 'active',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Document Requests (The workflow instance)
CREATE TABLE IF NOT EXISTS public.document_requests (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    client_id UUID REFERENCES public.clients(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending', -- pending, processing, needs_review, completed
    due_date TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Requested Items (Individual items requested within a workflow)
CREATE TABLE IF NOT EXISTS public.requested_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    request_id UUID REFERENCES public.document_requests(id) ON DELETE CASCADE,
    item_type TEXT NOT NULL, -- e.g., 'Bank Statement', 'Invoice'
    is_provided BOOLEAN DEFAULT FALSE,
    document_id UUID, -- Reference to the uploaded document satisfying this item
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Documents (Uploaded files)
CREATE TABLE IF NOT EXISTS public.documents (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    client_id UUID REFERENCES public.clients(id) ON DELETE CASCADE,
    storage_path TEXT NOT NULL,
    document_type TEXT, -- AI classified type
    ai_confidence_score NUMERIC,
    uploaded_by TEXT DEFAULT 'client', -- 'client' or 'ai' (via email)
    status TEXT DEFAULT 'processing',
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Foreign key for Requested Items to Documents
ALTER TABLE public.requested_items DROP CONSTRAINT IF EXISTS fk_document;

ALTER TABLE public.requested_items
ADD CONSTRAINT fk_document
FOREIGN KEY (document_id)
REFERENCES public.documents(id)
ON DELETE SET NULL;

-- AI Workflows
CREATE TABLE IF NOT EXISTS public.workflows (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    org_id UUID NOT NULL,
    name TEXT NOT NULL,
    "desc" TEXT,
    icon TEXT DEFAULT 'Zap',
    status TEXT DEFAULT 'active',
    runs INTEGER DEFAULT 0,
    success_rate NUMERIC DEFAULT 100.0,
    last_run TEXT DEFAULT 'Never',
    steps JSONB DEFAULT '[]'::jsonb,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Ledgers / ERP Integrations
CREATE TABLE IF NOT EXISTS public.integrations (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    org_id UUID NOT NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT DEFAULT 'idle',
    last_sync TEXT DEFAULT 'Never',
    entities TEXT DEFAULT '0 entries',
    icon TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Compliance Audit Logs
CREATE TABLE IF NOT EXISTS public.audit_logs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    org_id UUID NOT NULL,
    action TEXT NOT NULL,
    "user" TEXT NOT NULL,
    entity TEXT NOT NULL,
    risk TEXT DEFAULT 'low',
    timestamp TEXT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Dummy Data Inserts
INSERT INTO public.workflows (org_id, name, "desc", icon, status, runs, success_rate, last_run, steps)
VALUES 
('00000000-0000-0000-0000-000000000000', 'Email Ingestion Pipeline', 'Auto-fetch client emails, extract attachments', 'Mail', 'active', 1284, 99.6, '2 min ago', '["Fetch Inbox", "Extract Attachments", "Classify", "Route"]'),
('00000000-0000-0000-0000-000000000000', 'Document OCR', 'AI-powered extraction of fields', 'FileSearch', 'active', 892, 98.2, '5 min ago', '["Scan", "Extract", "Score", "Human-in-Loop"]')
ON CONFLICT DO NOTHING;

INSERT INTO public.integrations (org_id, name, type, status, last_sync, entities, icon)
VALUES
('00000000-0000-0000-0000-000000000000', 'QuickBooks Online', 'Accounting ERP', 'connected', '2 min ago', '4,821 entries', '📗'),
('00000000-0000-0000-0000-000000000000', 'Stripe', 'Payment Gateway', 'connected', '1 min ago', '12,450 transactions', '💳')
ON CONFLICT DO NOTHING;

INSERT INTO public.audit_logs (org_id, action, "user", entity, risk, timestamp)
VALUES
('00000000-0000-0000-0000-000000000000', 'Invoice Auto-Matched', 'System', 'AWS Invoice #8842', 'low', 'Aug 4, 2026 12:40 PM'),
('00000000-0000-0000-0000-000000000000', 'Permission Change', 'Admin', 'Role: Junior Accountant', 'high', 'Aug 4, 2026 10:00 AM')
ON CONFLICT DO NOTHING;

-- Create Storage Bucket for Invoices
INSERT INTO storage.buckets (id, name, public) 
VALUES ('invoices', 'invoices', true) 
ON CONFLICT (id) DO NOTHING;

-- Create Public Access Policy for Invoices Bucket
CREATE POLICY "Public Access" 
ON storage.objects FOR SELECT 
USING (bucket_id = 'invoices');

CREATE POLICY "Authenticated Insert" 
ON storage.objects FOR INSERT 
TO authenticated
WITH CHECK (bucket_id = 'invoices');

-- Create Storage Bucket for Documents
INSERT INTO storage.buckets (id, name, public) 
VALUES ('documents', 'documents', true) 
ON CONFLICT (id) DO NOTHING;

-- Create Public Access Policy for Documents Bucket
CREATE POLICY "Public Access for Documents" 
ON storage.objects FOR SELECT 
USING (bucket_id = 'documents');

CREATE POLICY "Authenticated Insert for Documents" 
ON storage.objects FOR INSERT 
TO authenticated
WITH CHECK (bucket_id = 'documents');
