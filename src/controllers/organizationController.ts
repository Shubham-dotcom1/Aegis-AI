import { Request, Response } from 'express';
import { supabase } from '../config/supabase';

export const createOrganization = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name } = req.body;
    
    if (!name) {
      res.status(400).json({ error: 'Organization name is required' });
      return;
    }

    const { data, error } = await supabase
      .from('organizations')
      .insert([{ name }])
      .select()
      .single();

    if (error) throw error;

    res.status(201).json({ data });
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
