import { Request, Response } from 'express';
import { supabase } from '../config/supabase';

export const getAuditLogs = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { data, error } = await supabase
      .from('audit_logs')
      .select('*')
      .eq('org_id', orgId)
      .order('created_at', { ascending: false });

    if (error) throw error;

    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
