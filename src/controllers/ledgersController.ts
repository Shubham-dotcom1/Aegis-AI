import { Request, Response } from 'express';
import { supabase } from '../config/supabase';

export const getIntegrations = async (req: Request, res: Response): Promise<void> => {
  try {
    const { org_id } = req.query;
    
    let query = supabase.from('integrations').select('*');
    if (org_id) query = query.eq('org_id', org_id);
    
    const { data, error } = await query.order('created_at', { ascending: false });

    if (error) throw error;

    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const createIntegration = async (req: Request, res: Response): Promise<void> => {
  try {
    const { org_id, name, type, icon } = req.body;
    
    if (!org_id || !name) {
      res.status(400).json({ error: 'org_id and name are required' });
      return;
    }

    const { data, error } = await supabase
      .from('integrations')
      .insert([{ org_id, name, type, icon, status: 'connected', last_sync: 'Just now' }])
      .select()
      .single();

    if (error) throw error;

    res.status(201).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
