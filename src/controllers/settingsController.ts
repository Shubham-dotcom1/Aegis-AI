import { Request, Response } from 'express';
import { supabase } from '../config/supabase';

export const getSettings = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { data, error } = await supabase
      .from('org_settings')
      .select('*')
      .eq('org_id', orgId)
      .maybeSingle();

    if (error) throw error;
    res.status(200).json({ data: data || {} });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const updateSettings = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { timezone, support_email, production_api_key } = req.body;

    const { data, error } = await supabase
      .from('org_settings')
      .upsert({
        org_id: orgId,
        timezone: timezone || 'Asia/Kolkata (IST)',
        support_email: support_email || null,
        production_api_key: production_api_key || null
      })
      .select()
      .single();

    if (error) throw error;
    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
