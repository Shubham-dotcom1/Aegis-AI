import { Router, Request, Response } from 'express';
import { supabase } from '../config/supabase';

const router = Router();

// GET /api/v1/public/dashboard-stats
router.get('/dashboard-stats', async (req: Request, res: Response) => {
  try {
    const [invRes, cliRes, docRes] = await Promise.all([
      supabase.from('invoices').select('id, vendor_name, invoice_number, total_amount, status, ai_confidence, created_at').order('created_at', { ascending: false }).limit(25),
      supabase.from('clients').select('id', { count: 'exact', head: true }),
      supabase.from('documents').select('id', { count: 'exact', head: true })
    ]);

    const invoices = invRes.data || [];
    const totalRevenueNum = invoices.reduce((sum, i) => sum + (Number(i.total_amount) || 0), 0);
    const pendingReviews = invoices.filter(i => i.status === 'review' || i.status === 'needs_review').length;
    const autoMatched = invoices.filter(i => i.ai_confidence && Number(i.ai_confidence) >= 80).length;
    const automationRate = invoices.length > 0 ? `${Math.round((autoMatched / invoices.length) * 100)}%` : '0%';

    const recentDocs = invoices.slice(0, 5).map(inv => ({
      client: inv.vendor_name,
      type: inv.invoice_number || 'Invoice',
      amount: inv.total_amount,
      confidence: inv.ai_confidence,
      status: inv.status === 'review' ? 'Needs Review' : 'Verified'
    }));

    res.json({
      success: true,
      data: {
        stats: {
          totalRevenue: `$${totalRevenueNum.toFixed(2)}`,
          automationRate,
          activeClients: cliRes.count || 0,
          processedDocs: invoices.length + (docRes.count || 0),
          pendingReviews
        },
        recentDocs
      }
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;
