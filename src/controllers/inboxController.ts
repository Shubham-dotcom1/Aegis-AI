import { Request, Response } from 'express';
import { supabase } from '../config/supabase';

export const getInbox = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { data, error } = await supabase
      .from('inbox_emails')
      .select('*')
      .eq('org_id', orgId)
      .order('created_at', { ascending: false });

    if (error) throw error;
    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const createEmail = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { sender_email, subject, sender, body, date } = req.body;

    if (!sender_email) {
      res.status(400).json({ error: 'sender_email is required' });
      return;
    }

    const { data, error } = await supabase
      .from('inbox_emails')
      .insert([{
        org_id: orgId,
        sender: sender || req.user!.email,
        sender_email,
        subject: subject || '(No subject)',
        body: body || '',
        date: date || new Date().toLocaleDateString(),
        is_read: true,
        ai_status: 'processed',
        webhook_status: 'delivered'
      }])
      .select()
      .single();

    if (error) throw error;
    res.status(201).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
