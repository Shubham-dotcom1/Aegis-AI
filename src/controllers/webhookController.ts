import { Request, Response } from 'express';
import { supabase } from '../config/supabase';
import { classifyDocument } from '../services/aiService';

export const handleIncomingEmail = async (req: Request, res: Response): Promise<void> => {
  try {
    // In a real webhook (e.g. SendGrid Inbound Parse), fields might be in req.body
    const senderEmail = req.body.sender || req.body.from;
    const file = req.file;

    if (!senderEmail) {
      res.status(400).json({ error: 'Sender email is required' });
      return;
    }

    if (!file) {
      res.status(400).json({ error: 'No attachment found' });
      return;
    }

    // 1. Look up client by email
    const { data: client, error: clientError } = await supabase
      .from('clients')
      .select('id, org_id')
      .eq('email', senderEmail)
      .single();

    if (clientError || !client) {
      // If client not found, maybe it's not a registered client. Just ignore or log.
      res.status(404).json({ error: 'Client not found for this email' });
      return;
    }

    const clientId = client.id;

    // 2. Classify Document via Gemini
    const base64Data = file.buffer.toString('base64');
    const classification = await classifyDocument(base64Data, file.mimetype);

    // 3. Upload to Supabase Storage (Mocking path for now, but usually it would use supabase.storage)
    const storagePath = `clients/${clientId}/${Date.now()}_${file.originalname}`;
    
    // Actually uploading (optional for MVP, but good practice if bucket exists)
    // const { error: uploadError } = await supabase.storage.from('documents').upload(storagePath, file.buffer, { contentType: file.mimetype });

    // 4. Insert into documents table
    const { data: document, error: docError } = await supabase
      .from('documents')
      .insert([{
        client_id: clientId,
        storage_path: storagePath,
        document_type: classification.documentType,
        ai_confidence_score: classification.confidence,
        uploaded_by: 'ai'
      }])
      .select()
      .single();

    if (docError) throw docError;

    // 5. Update requested items if there's a match
    // Find a pending request for this client
    const { data: pendingRequests } = await supabase
      .from('document_requests')
      .select('id')
      .eq('client_id', clientId)
      .neq('status', 'completed');

    if (pendingRequests && pendingRequests.length > 0) {
      for (const reqRecord of pendingRequests) {
        // Try to find a matching item
        const { data: items } = await supabase
          .from('requested_items')
          .select('id')
          .eq('request_id', reqRecord.id)
          .eq('item_type', classification.documentType)
          .eq('is_provided', false);

        if (items && items.length > 0) {
          // Mark the first match as provided
          await supabase
            .from('requested_items')
            .update({ is_provided: true, document_id: document.id })
            .eq('id', items[0].id);

          // Note: In a full system we might update the request status here to 'needs_review' or 'processing'
          // if all items are provided.
          break; // Only fulfill one item per document upload
        }
      }
    }

    res.status(200).json({ 
      message: 'Email processed successfully',
      classification,
      documentId: document.id
    });
  } catch (error: any) {
    console.error('Webhook error:', error);
    res.status(500).json({ error: error.message });
  }
};
