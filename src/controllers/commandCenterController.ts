import { Request, Response } from 'express';
import { supabase } from '../config/supabase';
import { processCommand, WorkspaceContext } from '../services/aiService';

const buildWorkspaceContext = async (orgId: string, activeModule?: string): Promise<WorkspaceContext> => {
  try {
    const [orgRes, invRes, cliRes, docRes, wfRes] = await Promise.all([
      supabase.from('organizations').select('name').eq('id', orgId).maybeSingle(),
      supabase.from('invoices').select('invoice_number, vendor_name, total_amount, status, invoice_date').eq('org_id', orgId).order('created_at', { ascending: false }).limit(20),
      supabase.from('clients').select('name, status, industry').eq('org_id', orgId).order('created_at', { ascending: false }).limit(15),
      supabase.from('documents').select('id, clients!inner(org_id)').eq('clients.org_id', orgId),
      supabase.from('workflows').select('name, status').eq('org_id', orgId).order('created_at', { ascending: false }).limit(10)
    ]);

    const invoices = invRes.data || [];
    const clients = cliRes.data || [];
    const documents = docRes.data || [];
    const workflows = wfRes.data || [];

    const totalRevenue = invoices.reduce((sum, inv) => sum + (Number(inv.total_amount) || 0), 0);
    const pendingInvoices = invoices.filter((inv) =>
      ['pending', 'unpaid', 'review', 'needs_manual_entry'].includes(String(inv.status || '').toLowerCase())
    ).length;

    return {
      orgName: orgRes.data?.name || 'Active Workspace',
      orgPlan: 'Standard',
      activeModule: activeModule || 'Workspace Dashboard',
      totalInvoices: invoices.length,
      totalRevenue,
      pendingInvoices,
      totalClients: clients.length,
      documentsCount: documents.length,
      activeWorkflows: workflows.filter((w) => w.status === 'active').length,
      recentInvoices: invoices.slice(0, 8),
      recentClients: clients.slice(0, 8),
      recentWorkflows: workflows.slice(0, 6)
    };
  } catch (err) {
    console.warn('Workspace context fetch fallback triggered:', (err as Error).message);
    return { activeModule: activeModule || 'Workspace Dashboard' };
  }
};

export const handleCommand = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const userId = req.user!.id;
    const { prompt, active_module } = req.body;

    if (!prompt) {
      res.status(400).json({ error: 'prompt is required' });
      return;
    }

    const context = await buildWorkspaceContext(orgId, typeof active_module === 'string' ? active_module : undefined);
    const aiResponse = await processCommand(prompt, context);

    const { data, error } = await supabase
      .from('ai_command_history')
      .insert([{ org_id: orgId, user_id: userId, prompt, response: aiResponse }])
      .select()
      .single();

    if (error) {
      console.error('Failed to save AI command history:', error);
      res.status(200).json({ response: aiResponse });
      return;
    }

    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const getHistory = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { data, error } = await supabase
      .from('ai_command_history')
      .select('*')
      .eq('org_id', orgId)
      .order('created_at', { ascending: false });

    if (error) throw error;
    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
