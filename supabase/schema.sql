-- Aegis AI Database Schema v1.0

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- Organizations
CREATE TABLE IF NOT EXISTS public.organizations (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name TEXT NOT NULL,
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
    email TEXT NOT NULL,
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
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

-- Foreign key for Requested Items to Documents
ALTER TABLE public.requested_items
ADD CONSTRAINT fk_document
FOREIGN KEY (document_id)
REFERENCES public.documents(id)
ON DELETE SET NULL;
