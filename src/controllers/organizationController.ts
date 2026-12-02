import { Request, Response } from 'express';
import { supabase } from '../config/supabase';

export const createOrganization = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, email, auth_id, plan, storage_total } = req.body;

    if (!name) {
      res.status(400).json({ error: 'Organization name is required' });
      return;
    }

    const { data: orgData, error: orgError } = await supabase
      .from('organizations')
      .insert([{
        name,
        plan: plan || 'Enterprise',
        storage_total: Number(storage_total) || 100
      }])
      .select()
      .single();

    if (orgError) throw orgError;

    if (email && auth_id) {
      const { error: userError } = await supabase
        .from('users')
        .insert([{
          auth_id,
          org_id: orgData.id,
          email,
          role: 'OWNER'
        }]);

      if (userError) throw userError;
    }

    res.status(201).json({ data: orgData });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const getOrganizations = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user?.orgId;
    let query = supabase.from('organizations').select('*');
    if (orgId) {
      query = query.eq('id', orgId);
    }

    const { data, error } = await query.order('created_at', { ascending: false });
    if (error) throw error;

    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const deleteOrganization = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    if (req.user && req.user.orgId !== id) {
      res.status(403).json({ error: 'Cannot delete an external organization' });
      return;
    }

    const { error } = await supabase
      .from('organizations')
      .delete()
      .eq('id', id);

    if (error) throw error;

    res.status(200).json({ message: 'Organization deleted successfully' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const updateOrganization = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    if (req.user && req.user.orgId !== id) {
      res.status(403).json({ error: 'Cannot update an external organization' });
      return;
    }

    const { name, plan, storage_total } = req.body;
    const updates: Record<string, any> = {};
    if (name !== undefined) updates.name = name;
    if (plan !== undefined) updates.plan = plan;
    if (storage_total !== undefined) updates.storage_total = storage_total;

    const { data, error } = await supabase
      .from('organizations')
      .update(updates)
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;

    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
