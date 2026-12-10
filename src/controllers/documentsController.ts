import { Request, Response } from 'express';
import { supabase } from '../config/supabase';
import { classifyDocument } from '../services/aiService';
import { enqueueExtractionJob, getJobStatusById } from '../queues/jobQueue';
import {
  persistPageRecords,
  runTieredExtractionPipeline,
} from '../services/extraction/documentRouter';
import { findExistingByFileHash } from '../services/extraction/duplicateDetection';
import { isValidSha256Hex, sha256Hex } from '../services/extraction/hashService';
import {
  createSignedUploadTarget,
  downloadAndVerifyStorageObject,
  resolveReadableSignedUrl,
} from '../services/extraction/storageService';
import {
  extractStoragePathFromUrl,
  removeStorageObject,
  uploadDeduplicatedFile,
} from '../utils/storageHelper';
import { deleteDocumentRagIndex, enqueueRagIndexingJob } from '../ai/rag/indexer';
import { bumpOrgDataVersion } from '../ai/cache';

const ALLOWED_UPLOAD_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/tiff',
]);

async function resolveTargetClientId(orgId: string, clientId?: string): Promise<string> {
  if (clientId) {
    const { data: ownedClient } = await supabase
      .from('clients')
      .select('id')
      .eq('id', clientId)
      .eq('org_id', orgId)
      .maybeSingle();
    if (!ownedClient) {
      const err: any = new Error('Client not found in your organization');
      err.statusCode = 404;
      throw err;
    }
    return ownedClient.id;
  }

  const { data: clients } = await supabase
    .from('clients')
    .select('id')
    .eq('org_id', orgId)
    .limit(1);

  if (clients && clients.length > 0) return clients[0].id;

  const { data: newClient } = await supabase
    .from('clients')
    .insert([{ org_id: orgId, name: 'General Workspace', email: 'records@aegis.ai' }])
    .select('id')
    .single();

  if (!newClient) throw new Error('Could not create a default client for this organization.');
  return newClient.id;
}

export const checkDocumentHash = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { file_hash } = req.body || {};

    if (!isValidSha256Hex(file_hash)) {
      res.status(400).json({ error: 'Valid 64-character hex SHA-256 file_hash is required.' });
      return;
    }

    const match = await findExistingByFileHash(orgId, file_hash);
    if (!match.exists || !match.document) {
      res.status(200).json({ exists: false, cached: false });
      return;
    }

    const hasExtractedInvoice = Boolean(
      match.invoice && !/^REVIEW-/i.test(String(match.invoice.invoice_number || ''))
    );

    // Return only non-sensitive metadata scoped strictly to authenticated org
    res.status(200).json({
      exists: true,
      cached: true,
      has_invoice: hasExtractedInvoice,
      document_id: match.document.id,
      document_type: match.document.document_type,
      status: match.document.status,
      page_count: match.document.page_count ?? 1,
      created_at: match.document.created_at,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const createSignedDocumentUpload = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { file_hash, filename, mime_type } = req.body || {};
    const bucket = req.body?.bucket === 'invoices' ? 'invoices' : 'documents';

    if (!isValidSha256Hex(file_hash) || !filename) {
      res.status(400).json({ error: 'file_hash (SHA-256) and filename are required.' });
      return;
    }

    if (mime_type && !ALLOWED_UPLOAD_MIMES.has(String(mime_type).toLowerCase())) {
      res.status(415).json({ error: 'Unsupported document MIME type.' });
      return;
    }

    const target = await createSignedUploadTarget({
      bucket,
      orgId,
      fileHash: file_hash.toLowerCase(),
      filename: String(filename),
    });

    res.status(200).json({ data: target });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const finalizeSignedUpload = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { object_key, bucket: rawBucket, file_hash, filename, mime_type, document_type, client_id, is_invoice } =
      req.body || {};

    const bucket = rawBucket === 'invoices' ? 'invoices' : 'documents';
    if (!object_key || !String(object_key).startsWith(`${orgId}/`)) {
      res.status(403).json({ error: 'Invalid or unauthorized storage object key.' });
      return;
    }

    const { buffer, actualSha256, sizeBytes } = await downloadAndVerifyStorageObject({
      bucket,
      objectKey: String(object_key),
      expectedSha256: isValidSha256Hex(file_hash) ? file_hash : undefined,
    });

    const targetClientId = await resolveTargetClientId(orgId, client_id);
    const signedUrl = (await resolveReadableSignedUrl(bucket, String(object_key))) || String(object_key);

    const { data: docRow, error: docErr } = await supabase
      .from('documents')
      .insert([
        {
          org_id: orgId,
          client_id: targetClientId,
          storage_path: signedUrl,
          storage_key: String(object_key),
          file_hash: actualSha256,
          mime_type: mime_type || 'application/pdf',
          file_size_bytes: sizeBytes,
          document_type: document_type || 'Queued',
          status: 'QUEUED',
          uploaded_by: req.user!.email || 'user',
        },
      ])
      .select()
      .single();

    if (docErr || !docRow) throw docErr || new Error('Failed to create document record.');

    const isLarge = sizeBytes > 4 * 1024 * 1024;
    const queued = await enqueueExtractionJob({
      orgId,
      documentId: docRow.id,
      queueName: isLarge ? 'ocr-bulk' : 'ocr-interactive',
      idempotencyKey: `doc:${orgId}:${actualSha256}:${Boolean(is_invoice) ? 'inv' : 'doc'}`,
      payload: {
        bucket,
        objectKey: String(object_key),
        fileHash: actualSha256,
        filename: filename || 'document',
        mimeType: mime_type || 'application/pdf',
        hintedDocumentType: document_type || null,
        isInvoiceFlow: Boolean(is_invoice),
      },
    });

    res.status(202).json({
      data: docRow,
      job: queued.job,
      deduplicated: queued.deduplicated,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const getDocumentJobStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const job = await getJobStatusById(req.user!.orgId, String(req.params.jobId));
    if (!job) {
      res.status(404).json({ error: 'Processing job not found.' });
      return;
    }
    res.status(200).json({ data: job });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const getSignedDocumentUrl = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { id } = req.params;

    const { data: doc } = await supabase
      .from('documents')
      .select('id, org_id, storage_key, storage_path')
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();

    if (!doc) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    const signedUrl = await resolveReadableSignedUrl('documents', doc.storage_key || doc.storage_path);
    res.status(200).json({ url: signedUrl });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const getDocuments = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;

    const { data: orgClients, error: cliError } = await supabase
      .from('clients')
      .select('id, name')
      .eq('org_id', orgId);

    if (cliError) throw cliError;

    const clientIds = (orgClients || []).map((c) => c.id);
    const { data: directDocs, error } = await supabase
      .from('documents')
      .select('*')
      .eq('org_id', orgId)
      .order('created_at', { ascending: false });

    let docsList = directDocs || [];
    if ((error || docsList.length === 0) && clientIds.length > 0) {
      const fallback = await supabase
        .from('documents')
        .select('*')
        .in('client_id', clientIds)
        .order('created_at', { ascending: false });
      if (fallback.error) throw fallback.error;
      docsList = fallback.data || [];
    } else if (error) {
      throw error;
    }

    const clientMap = new Map((orgClients || []).map((c) => [c.id, c.name]));
    const enriched = await Promise.all(
      docsList.map(async (d: any) => ({
        ...d,
        storage_path:
          (await resolveReadableSignedUrl('documents', d.storage_key || d.storage_path)) || d.storage_path,
        client_name: clientMap.get(d.client_id) || 'Workspace Client',
      }))
    );

    res.status(200).json({ data: enriched });
  } catch (error: any) {
    console.error('[GET DOCUMENTS ERROR]:', error);
    res.status(500).json({ error: error.message });
  }
};

export const uploadDocument = async (req: Request, res: Response): Promise<void> => {
  let uploadedNewStoragePath: string | null = null;

  try {
    const orgId = req.user!.orgId;
    const { client_id, document_type } = req.body || {};
    const file = req.file;

    if (!file) {
      res.status(400).json({ error: 'File upload is required' });
      return;
    }

    if (!ALLOWED_UPLOAD_MIMES.has(file.mimetype.toLowerCase())) {
      res.status(415).json({ error: `Unsupported file type: ${file.mimetype}` });
      return;
    }

    // Steps 1-3: Compute SHA-256 BEFORE any OCR or Gemini call
    const fileHash = sha256Hex(file.buffer);
    const existing = await findExistingByFileHash(orgId, fileHash);
    if (existing.exists && existing.document) {
      const signed =
        (await resolveReadableSignedUrl(
          'documents',
          existing.document.storage_key || existing.document.storage_path
        )) || existing.document.storage_path;

      res.status(200).json({
        data: { ...existing.document, storage_path: signed },
        deduplicated: true,
        route_taken: 'CACHE',
        message: 'Reused existing deduplicated document record.',
      });
      return;
    }

    const targetClientId = await resolveTargetClientId(orgId, client_id);

    // Step 5: Upload original bytes to private Storage (reused if bytes match)
    const upload = await uploadDeduplicatedFile({
      bucket: 'documents',
      orgId,
      buffer: file.buffer,
      originalname: file.originalname,
      mimeType: file.mimetype,
    });
    if (!upload.reused) uploadedNewStoragePath = upload.storagePath;

    let resolvedType = document_type || 'Unknown';
    let confidenceScore = document_type ? 100 : 25;
    let pageCount = 1;
    let routeTaken = 'LOCAL';
    let finalStatus = 'VERIFIED_DRAFT';
    let extractionMeta: Record<string, any> = {};
    let ocrResultForPages = null;

    if (!document_type) {
      try {
        const pipeline = await runTieredExtractionPipeline({
          orgId,
          documentId: fileHash.slice(0, 16),
          fileHash,
          buffer: file.buffer,
          filename: file.originalname,
          mimeType: file.mimetype,
          hintedDocumentType: null,
          isInvoiceFlow: false,
        });
        resolvedType = pipeline.classification.document_type || 'Unknown';
        confidenceScore = Math.round((pipeline.classification.confidence || 0.7) * 100);
        pageCount = pipeline.ocr_result?.page_count || 1;
        routeTaken = pipeline.route_taken;
        finalStatus = pipeline.final_status;
        ocrResultForPages = pipeline.ocr_result;
        extractionMeta = {
          route: pipeline.route_taken,
          gemini_called: pipeline.gemini_called,
          warnings: pipeline.warnings,
          document_groups: pipeline.ocr_result?.document_groups || [],
        };
      } catch (ocrErr: any) {
        // Safe fallback if local OCR service is temporarily offline: use cost-controlled classifyDocument
        const fallbackCls = await classifyDocument(file.buffer.toString('base64'), file.mimetype, orgId);
        resolvedType = fallbackCls.documentType;
        confidenceScore = Math.round((fallbackCls.confidence || 0.25) * 100);
        routeTaken = 'FALLBACK_OFFLINE_OCR';
        finalStatus = resolvedType === 'Unknown' ? 'REVIEW_REQUIRED' : 'VERIFIED_DRAFT';
        extractionMeta = { warning: ocrErr?.message || 'OCR service offline' };
      }
    }

    const fullRow: Record<string, any> = {
      org_id: orgId,
      client_id: targetClientId,
      storage_path: upload.publicUrl,
      storage_key: upload.storagePath,
      file_hash: fileHash,
      mime_type: file.mimetype,
      file_size_bytes: file.size,
      page_count: pageCount,
      document_type: resolvedType,
      ai_confidence_score: confidenceScore,
      status: finalStatus,
      uploaded_by: req.user!.email || 'user',
      extraction_metadata: extractionMeta,
    };

    let { data, error } = await supabase.from('documents').insert([fullRow]).select().single();

    if (error && /column .* does not exist/i.test(error.message)) {
      const legacyInsert = {
        org_id: orgId,
        client_id: targetClientId,
        storage_path: upload.publicUrl,
        document_type: resolvedType,
        ai_confidence_score: confidenceScore,
        uploaded_by: req.user!.email || 'user',
      };
      const fb = await supabase.from('documents').insert([legacyInsert]).select().single();
      data = fb.data;
      error = fb.error;
    }

    if (error || !data) {
      if (uploadedNewStoragePath) await removeStorageObject('documents', uploadedNewStoragePath);
      throw error || new Error('Failed to persist document.');
    }

    if (ocrResultForPages) {
      await persistPageRecords({
        orgId,
        documentId: data.id,
        ocrResult: ocrResultForPages,
      });
      await enqueueRagIndexingJob({
        orgId,
        documentId: data.id,
        contentHash: fileHash,
        documentName: file.originalname,
      });
    }
    await bumpOrgDataVersion(orgId, 'doc');

    res.status(201).json({
      data,
      deduplicated: upload.reused,
      route_taken: routeTaken,
    });
  } catch (error: any) {
    if (uploadedNewStoragePath) {
      await removeStorageObject('documents', uploadedNewStoragePath);
    }
    res.status(error.statusCode || 500).json({ error: error.message });
  }
};

export const deleteDocument = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { id } = req.params;

    const { data: doc } = await supabase
      .from('documents')
      .select('id, client_id, org_id, storage_path, storage_key')
      .eq('id', id)
      .maybeSingle();

    if (!doc) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    let authorized = doc.org_id === orgId;
    if (!authorized && doc.client_id) {
      const { data: client } = await supabase
        .from('clients')
        .select('id')
        .eq('id', doc.client_id)
        .eq('org_id', orgId)
        .maybeSingle();
      authorized = Boolean(client);
    }

    if (!authorized) {
      res.status(403).json({ error: 'Document does not belong to your organization' });
      return;
    }

    const { error } = await supabase.from('documents').delete().eq('id', String(id));
    if (error) throw error;

    await deleteDocumentRagIndex({ orgId, documentId: String(id) });

    const storageRef = doc.storage_key || doc.storage_path;
    if (storageRef) {
      const { data: remainingRefs } = await supabase
        .from('documents')
        .select('id')
        .or(`storage_key.eq.${storageRef},storage_path.eq.${doc.storage_path || storageRef}`)
        .limit(1);

      if (!remainingRefs || remainingRefs.length === 0) {
        const storageKey = extractStoragePathFromUrl(storageRef, 'documents') || storageRef;
        await removeStorageObject('documents', storageKey);
      }
    }

    res.status(200).json({ message: 'Document deleted successfully' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};
