import { Request, Response } from 'express';
import { supabase } from '../config/supabase';

export const createOrganization = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, email, auth_id } = req.body;
    
    if (!name) {
      res.status(400).json({ error: 'Organization name is required' });
      return;
    }

    const { data: orgData, error: orgError } = await supabase
      .from('organizations')
      .insert([{ name }])
      .select()
      .single();

    if (orgError) throw orgError;

    // If email and auth_id are provided during signup, map user as OWNER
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
    const { data, error } = await supabase
      .from('organizations')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) throw error;

    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const deleteOrganization = async (req: Request, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    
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
    
    const { data, error } = await supabase
      .from('organizations')
      .update(req.body)
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;

    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
