import { Request, Response } from 'express';
import { supabase } from '../config/supabase';

export const getNotifications = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { data, error } = await supabase
      .from('notifications')
      .select('*')
      .eq('org_id', orgId)
      .order('created_at', { ascending: false });

    if (error) throw error;
    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const createNotification = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { title, desc, time, group, type } = req.body;

    if (!title) {
      res.status(400).json({ error: 'title is required' });
      return;
    }

    const { data, error } = await supabase
      .from('notifications')
      .insert([{
        org_id: orgId,
        user_id: req.user!.id,
        title,
        desc: desc || '',
        time: time || 'Just now',
        group: group || 'Today',
        type: type || 'info'
      }])
      .select()
      .single();

    if (error) throw error;
    res.status(201).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
