import { Request, Response } from 'express';
import { supabase } from '../config/supabase';

export const getIntegrations = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { data, error } = await supabase
      .from('integrations')
      .select('*')
      .eq('org_id', orgId)
      .order('created_at', { ascending: false });

    if (error) throw error;

    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const createIntegration = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { name, type, icon, status, entities } = req.body;

    if (!name) {
      res.status(400).json({ error: 'name is required' });
      return;
    }

    const { data: existing } = await supabase
      .from('integrations')
      .select('*')
      .eq('org_id', orgId)
      .eq('name', name)
      .maybeSingle();

    if (existing) {
      const nextStatus = status || (existing.status === 'connected' ? 'idle' : 'connected');
      const { data, error } = await supabase
        .from('integrations')
        .update({
          status: nextStatus,
          last_sync: nextStatus === 'connected' ? 'Just now' : 'Disconnected',
          entities: entities || existing.entities
        })
        .eq('id', existing.id)
        .eq('org_id', orgId)
        .select()
        .single();

      if (error) throw error;
      res.status(200).json({ data });
      return;
    }

    const { data, error } = await supabase
      .from('integrations')
      .insert([{
        org_id: orgId,
        name,
        type: type || 'Accounting ERP',
        icon: icon || '',
        status: status || 'connected',
        last_sync: 'Just now',
        entities: entities || '0 entries'
      }])
      .select()
      .single();

    if (error) throw error;

    res.status(201).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
