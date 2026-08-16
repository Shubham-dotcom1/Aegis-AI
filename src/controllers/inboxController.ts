import { Request, Response } from 'express';
import { supabase } from '../config/supabase';

export const getInbox = async (req: Request, res: Response): Promise<void> => {
  try {
    const { org_id } = req.query;
    
    let query = supabase.from('inbox_emails').select('*');
    if (org_id) {
      query = query.eq('org_id', org_id);
    }
    
    const { data, error } = await query.order('created_at', { ascending: false });

    if (error) throw error;

    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const createEmail = async (req: Request, res: Response): Promise<void> => {
  try {
    const { org_id, sender_email, subject } = req.body;
    
    if (!org_id || !sender_email) {
      res.status(400).json({ error: 'org_id and sender_email are required' });
      return;
    }

    const { data, error } = await supabase
      .from('inbox_emails')
      .insert([req.body])
      .select()
      .single();

    if (error) throw error;

    res.status(201).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
