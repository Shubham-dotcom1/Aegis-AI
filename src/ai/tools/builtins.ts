import { supabase } from '../../config/supabase';
import { bumpOrgDataVersion } from '../cache';
import { ToolDefinition } from './types';

export const searchDocumentsTool: ToolDefinition<{ query?: string; limit?: number }> = {
  name: 'search_documents',
  description: 'List or search uploaded documents within the authenticated organization.',
  requiredPermission: 'documents.read',
  riskLevel: 'READ',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Optional keyword matched against document_type or storage_key' },
      limit: { type: 'number', description: 'Maximum documents to return (1-20)' },
    },
  },
  validateInput: (raw) => {
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, any>) : {};
    const query = obj.query !== undefined ? String(obj.query).trim().slice(0, 120) : undefined;
    const limit = obj.limit !== undefined ? Number(obj.limit) : 10;
    if (!Number.isFinite(limit) || limit < 1 || limit > 20) {
      return { ok: false, error: 'limit must be between 1 and 20' };
    }
    return { ok: true, data: { query, limit: Math.floor(limit) } };
  },
  handler: async (input, ctx) => {
    let q = supabase
      .from('documents')
      .select('id, document_type, status, page_count, ai_confidence_score, created_at')
      .eq('org_id', ctx.orgId)
      .order('created_at', { ascending: false })
      .limit(input.limit || 10);

    if (input.query) {
      q = q.ilike('document_type', `%${input.query}%`);
    }

    const { data, error } = await q;
    if (error) throw error;
    return { documents: data || [], count: (data || []).length };
  },
};

export const getInvoiceTool: ToolDefinition<{ invoice_id?: string; invoice_number?: string }> = {
  name: 'get_invoice',
  description: 'Fetch verified invoice details by invoice ID or invoice number for the current organization.',
  requiredPermission: 'invoices.read',
  riskLevel: 'READ',
  inputSchema: {
    type: 'object',
    properties: {
      invoice_id: { type: 'string', description: 'Invoice UUID' },
      invoice_number: { type: 'string', description: 'Printed invoice number' },
    },
  },
  validateInput: (raw) => {
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, any>) : {};
    const invoice_id = typeof obj.invoice_id === 'string' ? obj.invoice_id.trim() : undefined;
    const invoice_number = typeof obj.invoice_number === 'string' ? obj.invoice_number.trim() : undefined;
    if (!invoice_id && !invoice_number) {
      return { ok: false, error: 'Either invoice_id or invoice_number is required' };
    }
    return { ok: true, data: { invoice_id, invoice_number } };
  },
  handler: async (input, ctx) => {
    let q = supabase
      .from('invoices')
      .select('id, invoice_number, vendor_name, vendor_gstin, invoice_date, due_date, taxable_amount, gst_amount, total_amount, status')
      .eq('org_id', ctx.orgId);

    if (input.invoice_id) {
      q = q.eq('id', input.invoice_id);
    } else if (input.invoice_number) {
      q = q.ilike('invoice_number', input.invoice_number);
    }

    const { data, error } = await q.limit(1).maybeSingle();
    if (error) throw error;
    return { found: Boolean(data), invoice: data || null };
  },
};

export const getWorkspaceMetricsTool: ToolDefinition<Record<string, never>> = {
  name: 'get_workspace_metrics',
  description: 'Retrieve live billed revenue, invoice count, pending reviews, and client totals for the workspace.',
  requiredPermission: 'financial_data.read',
  riskLevel: 'READ',
  inputSchema: {
    type: 'object',
    properties: {},
  },
  validateInput: () => ({ ok: true, data: {} }),
  handler: async (_input, ctx) => {
    const [invRes, cliRes, docRes] = await Promise.all([
      supabase.from('invoices').select('total_amount, status').eq('org_id', ctx.orgId),
      supabase.from('clients').select('id').eq('org_id', ctx.orgId),
      supabase.from('documents').select('id').eq('org_id', ctx.orgId),
    ]);

    const invoices = invRes.data || [];
    const totalRevenue = invoices.reduce((sum, inv) => sum + (Number(inv.total_amount) || 0), 0);
    const pendingReviews = invoices.filter((i) =>
      ['pending', 'review', 'review_required', 'needs_manual_entry', 'unpaid'].includes(String(i.status || '').toLowerCase())
    ).length;

    return {
      total_invoices: invoices.length,
      total_revenue: Number(totalRevenue.toFixed(2)),
      pending_reviews: pendingReviews,
      total_clients: (cliRes.data || []).length,
      total_documents: (docRes.data || []).length,
    };
  },
};

export interface CreateInvoiceDraftInput {
  vendor_name: string;
  invoice_number: string;
  total_amount: number;
  gst_amount?: number;
  due_date?: string;
}

export const createInvoiceDraftTool: ToolDefinition<CreateInvoiceDraftInput> = {
  name: 'create_invoice_draft',
  description: 'Create an unpaid draft invoice record inside the organization ledger (requires confirmation).',
  requiredPermission: 'invoices.create',
  riskLevel: 'WRITE_SENSITIVE',
  inputSchema: {
    type: 'object',
    properties: {
      vendor_name: { type: 'string', description: 'Vendor or counterparty name', required: true },
      invoice_number: { type: 'string', description: 'Unique invoice reference number', required: true },
      total_amount: { type: 'number', description: 'Positive total invoice amount', required: true },
      gst_amount: { type: 'number', description: 'Optional tax/GST amount' },
      due_date: { type: 'string', description: 'Optional ISO date YYYY-MM-DD' },
    },
    required: ['vendor_name', 'invoice_number', 'total_amount'],
  },
  validateInput: (raw) => {
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, any>) : {};
    const vendor_name = typeof obj.vendor_name === 'string' ? obj.vendor_name.trim() : '';
    const invoice_number = typeof obj.invoice_number === 'string' ? obj.invoice_number.trim() : '';
    const total_amount = Number(obj.total_amount);
    const gst_amount = obj.gst_amount !== undefined ? Number(obj.gst_amount) : 0;
    const due_date = typeof obj.due_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(obj.due_date.trim())
      ? obj.due_date.trim()
      : undefined;

    if (!vendor_name || vendor_name.length > 160) {
      return { ok: false, error: 'vendor_name is required (max 160 chars)' };
    }
    if (!invoice_number || invoice_number.length > 80) {
      return { ok: false, error: 'invoice_number is required (max 80 chars)' };
    }
    if (!Number.isFinite(total_amount) || total_amount <= 0) {
      return { ok: false, error: 'total_amount must be a positive number' };
    }
    if (!Number.isFinite(gst_amount) || gst_amount < 0 || gst_amount > total_amount) {
      return { ok: false, error: 'gst_amount must be between 0 and total_amount' };
    }

    return {
      ok: true,
      data: { vendor_name, invoice_number, total_amount, gst_amount, due_date },
    };
  },
  buildConfirmationSummary: (input) =>
    `Create draft invoice ${input.invoice_number} for vendor "${input.vendor_name}" totaling ${input.total_amount} (tax ${input.gst_amount ?? 0}).`,
  handler: async (input, ctx) => {
    const { data, error } = await supabase
      .from('invoices')
      .insert([
        {
          org_id: ctx.orgId,
          vendor_name: input.vendor_name,
          invoice_number: input.invoice_number,
          total_amount: input.total_amount,
          gst_amount: input.gst_amount ?? 0,
          due_date: input.due_date || null,
          invoice_date: new Date().toISOString().split('T')[0],
          status: 'unpaid',
        },
      ])
      .select('id, invoice_number, vendor_name, total_amount, gst_amount, status')
      .single();

    if (error) throw error;
    await bumpOrgDataVersion(ctx.orgId, 'ws');
    return { created: true, invoice: data };
  },
};

export const BUILTIN_AI_TOOLS: ToolDefinition<any, any>[] = [
  searchDocumentsTool,
  getInvoiceTool,
  getWorkspaceMetricsTool,
  createInvoiceDraftTool,
];
