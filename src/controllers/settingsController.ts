import { Request, Response } from 'express';
import { supabase } from '../config/supabase';

export const getSettings = async (req: Request, res: Response): Promise<void> => {
  try {
    const { org_id } = req.params;
    
    if (!org_id) {
      res.status(400).json({ error: 'org_id is required' });
      return;
    }

    const { data, error } = await supabase
      .from('org_settings')
      .select('*')
      .eq('org_id', org_id)
      .single();

    if (error && error.code !== 'PGRST116') throw error; // PGRST116 is not found

    res.status(200).json({ data: data || {} });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const updateSettings = async (req: Request, res: Response): Promise<void> => {
  try {
    const { org_id } = req.params;
    
    if (!org_id) {
      res.status(400).json({ error: 'org_id is required' });
      return;
    }

    const { data, error } = await supabase
      .from('org_settings')
      .upsert({ org_id, ...req.body })
      .select()
      .single();

    if (error) throw error;

    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
