import { Request, Response } from 'express';
import { supabase } from '../config/supabase';

export const getNotifications = async (req: Request, res: Response): Promise<void> => {
  try {
    const { org_id } = req.query;
    
    let query = supabase.from('notifications').select('*');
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

export const createNotification = async (req: Request, res: Response): Promise<void> => {
  try {
    const { org_id, title } = req.body;
    
    if (!org_id || !title) {
      res.status(400).json({ error: 'org_id and title are required' });
      return;
    }

    const { data, error } = await supabase
      .from('notifications')
      .insert([req.body])
      .select()
      .single();

    if (error) throw error;

    res.status(201).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
