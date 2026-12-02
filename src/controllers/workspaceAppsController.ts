import { Request, Response, Router } from 'express';
import { supabase } from '../config/supabase';
import { requireAuth } from '../middleware/auth';

/**
 * Parameterized CRUD router factory for org-scoped Odoo business tables
 * (crm_leads, projects, calendar_events, notes).
 */
export function createOrgResourceRouter(table: string, requiredField: string): Router {
  const router = Router();
  router.use(requireAuth);

  router.get('/', async (req: Request, res: Response): Promise<void> => {
    try {
      const { data, error } = await supabase
        .from(table)
        .select('*')
        .eq('org_id', req.user!.orgId)
        .order('created_at', { ascending: false });

      if (error) throw error;
      res.status(200).json({ data: data || [] });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  router.post('/', async (req: Request, res: Response): Promise<void> => {
    try {
      const { org_id: _ignored, ...payload } = req.body || {};
      if (!payload[requiredField]) {
        res.status(400).json({ error: `${requiredField} is required` });
        return;
      }

      const { data, error } = await supabase
        .from(table)
        .insert([{ ...payload, org_id: req.user!.orgId }])
        .select()
        .single();

      if (error) throw error;
      res.status(201).json({ data });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  router.put('/:id', async (req: Request, res: Response): Promise<void> => {
    try {
      const { org_id: _ignored, id: _id, ...updates } = req.body || {};
      const { data, error } = await supabase
        .from(table)
        .update(updates)
        .eq('id', req.params.id)
        .eq('org_id', req.user!.orgId)
        .select()
        .single();

      if (error) throw error;
      res.status(200).json({ data });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  router.delete('/:id', async (req: Request, res: Response): Promise<void> => {
    try {
      const { error } = await supabase
        .from(table)
        .delete()
        .eq('id', req.params.id)
        .eq('org_id', req.user!.orgId);

      if (error) throw error;
      res.status(200).json({ message: 'Deleted successfully' });
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  });

  return router;
}
