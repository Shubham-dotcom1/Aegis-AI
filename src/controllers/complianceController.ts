import { Request, Response } from 'express';
import { supabase } from '../config/supabase';

export const getAuditLogs = async (req: Request, res: Response): Promise<void> => {
  try {
    const { org_id } = req.query;
    
    let query = supabase.from('audit_logs').select('*');
    if (org_id) query = query.eq('org_id', org_id);
    
    const { data, error } = await query.order('created_at', { ascending: false });

    if (error) throw error;

    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
