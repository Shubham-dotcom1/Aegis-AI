import { Request, Response } from 'express';
import { supabase } from '../config/supabase';
import { classifyDocument } from '../services/aiService';
import { runTieredExtractionPipeline } from '../services/extraction/documentRouter';
import { sha256Hex } from '../services/extraction/hashService';
import { uploadDeduplicatedFile } from '../utils/storageHelper';

export const handleIncomingEmail = async (req: Request, res: Response): Promise<void> => {
  try {
    const webhookSecret = process.env.WEBHOOK_SECRET;
    if (webhookSecret && req.headers['x-webhook-secret'] !== webhookSecret) {
      res.status(401).json({ error: 'Invalid webhook signature' });
      return;
    }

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

    const { data: client, error: clientError } = await supabase
      .from('clients')
      .select('id, org_id')
      .eq('email', senderEmail)
      .single();

    if (clientError || !client) {
      res.status(404).json({ error: 'Client not found for this email' });
      return;
    }

    const clientId = client.id;
    const fileHash = sha256Hex(file.buffer);
    const upload = await uploadDeduplicatedFile({
      bucket: 'documents',
      orgId: client.org_id,
      buffer: file.buffer,
      originalname: file.originalname,
      mimeType: file.mimetype,
    });

    let resolvedType = 'Unknown';
    let confidenceScore = 25;
    try {
      const pipeline = await runTieredExtractionPipeline({
        orgId: client.org_id,
        documentId: fileHash.slice(0, 16),
        fileHash,
        buffer: file.buffer,
        filename: file.originalname,
        mimeType: file.mimetype,
        isInvoiceFlow: false,
      });
      resolvedType = pipeline.classification.document_type || 'Unknown';
      confidenceScore = Math.round((pipeline.classification.confidence || 0.7) * 100);
    } catch {
      const classification = await classifyDocument(file.buffer.toString('base64'), file.mimetype, client.org_id);
      resolvedType = classification.documentType;
      confidenceScore = Math.round((classification.confidence || 0.25) * 100);
    }

    const { data: document, error: docError } = await supabase
      .from('documents')
      .insert([{
        org_id: client.org_id,
        client_id: clientId,
        storage_path: upload.publicUrl,
        storage_key: upload.storagePath,
        file_hash: fileHash,
        document_type: resolvedType,
        ai_confidence_score: confidenceScore,
        uploaded_by: 'ai'
      }])
      .select()
      .single();

    if (docError) throw docError;

    const { data: pendingRequests } = await supabase
      .from('document_requests')
      .select('id')
      .eq('client_id', clientId)
      .neq('status', 'completed');

    if (pendingRequests && pendingRequests.length > 0) {
      for (const reqRecord of pendingRequests) {
        const { data: items } = await supabase
          .from('requested_items')
          .select('id')
          .eq('request_id', reqRecord.id)
          .eq('item_type', resolvedType)
          .eq('is_provided', false);

        if (items && items.length > 0) {
          await supabase
            .from('requested_items')
            .update({ is_provided: true, document_id: document.id })
            .eq('id', items[0].id);
          break;
        }
      }
    }

    res.status(200).json({
      message: 'Email processed successfully',
      classification: { documentType: resolvedType, confidence: confidenceScore / 100 },
      documentId: document.id
    });
  } catch (error: any) {
    console.error('Webhook error:', error);
    res.status(500).json({ error: error.message });
  }
};
