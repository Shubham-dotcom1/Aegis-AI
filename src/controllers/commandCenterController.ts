import { Request, Response } from 'express';
import { supabase } from '../config/supabase';
import { processCommand } from '../services/aiService';

export const handleCommand = async (req: Request, res: Response): Promise<void> => {
  try {
    const { org_id, user_id, prompt } = req.body;
    
    if (!org_id || !user_id || !prompt) {
      res.status(400).json({ error: 'org_id, user_id, and prompt are required' });
      return;
    }

    // Process the command via Gemini AI Service
    const aiResponse = await processCommand(prompt);

    // Save to history
    const { data, error } = await supabase
      .from('ai_command_history')
      .insert([{ org_id, user_id, prompt, response: aiResponse }])
      .select()
      .single();

    if (error) {
      console.error('Failed to save AI command history:', error);
      // We don't fail the request if history save fails, just return the AI response
      res.status(200).json({ response: aiResponse });
      return;
    }

    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const getHistory = async (req: Request, res: Response): Promise<void> => {
  try {
    const { org_id, user_id } = req.query;
    
    let query = supabase.from('ai_command_history').select('*');
    if (org_id) query = query.eq('org_id', org_id);
    if (user_id) query = query.eq('user_id', user_id);
    
    const { data, error } = await query.order('created_at', { ascending: false });

    if (error) throw error;

    res.status(200).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
