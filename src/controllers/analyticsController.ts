import { Request, Response } from 'express';
import { supabase } from '../config/supabase';

export const getAnalytics = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user?.orgId || (req.query.org_id as string);
    if (!orgId) {
      res.status(400).json({ error: 'org_id is required' });
      return;
    }

    const [invRes, cliRes, docRes, wfRes] = await Promise.all([
      supabase.from('invoices').select('id, vendor_name, total_amount, status, ai_confidence, created_at').eq('org_id', orgId),
      supabase.from('clients').select('id, name, status, total_billed').eq('org_id', orgId),
      supabase.from('documents').select('id, document_type, status, clients!inner(org_id)').eq('clients.org_id', orgId),
      supabase.from('workflows').select('id, name, status, runs').eq('org_id', orgId)
    ]);

    const invoices = invRes.data || [];
    const clients = cliRes.data || [];
    const documents = docRes.data || [];
    const workflows = wfRes.data || [];

    const totalRevenueNum = invoices.reduce((sum, inv) => sum + (Number(inv.total_amount) || 0), 0);
    const activeClients = clients.filter(c => c.status === 'active').length;
    const processedDocs = invoices.length + documents.length;
    const autoClassified = invoices.filter(i => i.ai_confidence && Number(i.ai_confidence) >= 80).length;
    const automationRate = invoices.length > 0 ? `${Math.round((autoClassified / invoices.length) * 100)}%` : '0%';

    // Top vendors by billed total
    const vendorMap = new Map<string, number>();
    for (const inv of invoices) {
      const name = inv.vendor_name || 'Unknown';
      vendorMap.set(name, (vendorMap.get(name) || 0) + (Number(inv.total_amount) || 0));
    }
    const topVendors = Array.from(vendorMap.entries())
      .map(([name, total]) => ({ name, total }))
      .sort((a, b) => b.total - a.total)
      .slice(0, 5);

    res.status(200).json({
      data: {
        totalRevenue: `$${totalRevenueNum.toFixed(2)}`,
        totalRevenueRaw: totalRevenueNum,
        activeClients,
        totalClients: clients.length,
        totalInvoices: invoices.length,
        documentsProcessed: processedDocs,
        activeWorkflows: workflows.filter(w => w.status === 'active').length,
        automationRate,
        topClients: clients.slice(0, 5),
        topVendors,
        recentActivity: invoices.slice(0, 5)
      }
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
