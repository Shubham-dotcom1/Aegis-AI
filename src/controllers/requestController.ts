import { Request, Response } from 'express';
import { supabase } from '../config/supabase';

export const createRequest = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId; // set by requireAuth — never trust org_id from req.body
    const { client_id, due_date, items } = req.body;

    if (!client_id || !items || !Array.isArray(items)) {
      res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'client_id and items array are required' } });
      return;
    }

    // Verify the client actually belongs to this org BEFORE creating anything under it.
    // Without this check, a caller can pass any client_id and write into another firm's data.
    const { data: client, error: clientError } = await supabase
      .from('clients')
      .select('id')
      .eq('id', client_id)
      .eq('org_id', orgId)
      .single();

    if (clientError || !client) {
      res.status(404).json({ success: false, error: { code: 'CLIENT_NOT_FOUND', message: 'Client not found in your organization' } });
      return;
    }

    const { data: request, error: requestError } = await supabase
      .from('document_requests')
      .insert([{ client_id, due_date, org_id: orgId }])
      .select()
      .single();

    if (requestError) throw requestError;

    const requestedItems = items.map((item_type: string) => ({
      request_id: request.id,
      item_type,
    }));

    const { error: itemsError } = await supabase
      .from('requested_items')
      .insert(requestedItems);

    if (itemsError) throw itemsError;

    // TODO: Send email to client notifying them of the request (P1 #16)

    res.status(201).json({ success: true, data: request });
  } catch (error: any) {
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: error.message } });
  }
};

export const getRequests = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { client_id, status, limit = '50', cursor } = req.query;

    let query = supabase
      .from('document_requests')
      .select(`*, requested_items (*), clients (name, email)`)
      .eq('org_id', orgId); // <-- the fix: every list query is now hard-scoped to the caller's org

    if (client_id) query = query.eq('client_id', client_id as string);
    if (status) query = query.eq('status', status as string);
    if (cursor) query = query.lt('created_at', cursor as string);

    const { data, error } = await query
      .order('created_at', { ascending: false })
      .limit(Math.min(parseInt(limit as string, 10) || 50, 200));

    if (error) throw error;

    res.status(200).json({ success: true, data });
  } catch (error: any) {
    res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: error.message } });
  }
};
