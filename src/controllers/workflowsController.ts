import { Request, Response } from 'express';
import { supabase } from '../config/supabase';

export const getWorkflows = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { data, error } = await supabase
      .from('workflows')
      .select('*')
      .eq('org_id', orgId)
      .order('created_at', { ascending: false });

    if (error) throw error;

    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const createWorkflow = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { name, desc, icon, steps, status } = req.body;

    if (!name) {
      res.status(400).json({ error: 'name is required' });
      return;
    }

    const { data, error } = await supabase
      .from('workflows')
      .insert([{
        org_id: orgId,
        name,
        desc: desc || '',
        icon: icon || 'Zap',
        status: status || 'active',
        steps: Array.isArray(steps) ? steps : []
      }])
      .select()
      .single();

    if (error) throw error;

    res.status(201).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const updateWorkflow = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { id } = req.params;
    const { org_id: _ignored, ...updates } = req.body;

    const { data, error } = await supabase
      .from('workflows')
      .update(updates)
      .eq('id', id)
      .eq('org_id', orgId)
      .select()
      .single();

    if (error) throw error;
    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
