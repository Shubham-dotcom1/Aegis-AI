import { Request, Response } from 'express';
import { supabase } from '../config/supabase';
import {
  persistInvoiceDetails,
  persistPageRecords,
  runTieredExtractionPipeline,
} from '../services/extraction/documentRouter';
import { findExistingByFileHash } from '../services/extraction/duplicateDetection';
import { sha256Hex } from '../services/extraction/hashService';
import { resolveReadableSignedUrl } from '../services/extraction/storageService';
import {
  extractStoragePathFromUrl,
  removeStorageObject,
  uploadDeduplicatedFile,
} from '../utils/storageHelper';
import { bumpOrgDataVersion } from '../ai/cache';

const ALLOWED_INVOICE_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/tiff',
]);

const sanitizePgDate = (value: unknown, fallback: string | null = null): string | null => {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed || /^(null|undefined|n\/a|na|none|unknown|invoice_date|due_date|yyyy-mm-dd)$/i.test(trimmed)) {
    return fallback;
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const parsed = new Date(`${trimmed}T00:00:00Z`);
    return Number.isNaN(parsed.getTime()) ? fallback : trimmed;
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) return fallback;
  const year = parsed.getUTCFullYear();
  if (year < 1970 || year > 2100) return fallback;
  return parsed.toISOString().split('T')[0];
};

const toSafeNumber = (value: unknown): number => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') {
    const cleaned = value.replace(/[^0-9.-]/g, '');
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
};

export const getInvoices = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;

    const { data, error } = await supabase
      .from('invoices')
      .select('*')
      .eq('org_id', orgId)
      .order('created_at', { ascending: false });

    if (error) throw error;

    const hydrated = await Promise.all(
      (data || []).map(async (inv: any) => {
        const flags = Array.isArray(inv.flags) ? [...inv.flags] : [];
        const storageFlagIdx = flags.findIndex(
          (f) => typeof f === 'string' && f.startsWith('storage_url:')
        );
        const rawRef =
          inv.storage_key ||
          (storageFlagIdx !== -1 ? flags[storageFlagIdx].slice('storage_url:'.length) : null);

        if (rawRef) {
          const signed = await resolveReadableSignedUrl('invoices', rawRef);
          if (signed) {
            if (storageFlagIdx !== -1) flags[storageFlagIdx] = `storage_url:${signed}`;
            else flags.push(`storage_url:${signed}`);
            return { ...inv, flags, storage_url: signed };
          }
        }
        return inv;
      })
    );

    res.status(200).json({ data: hydrated });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const createInvoice = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const {
      invoice_number,
      vendor_name,
      client_name,
      total_amount,
      amount,
      invoice_date,
      due_date,
      gst_amount,
      status,
      client_id,
    } = req.body;
    const resolvedVendor = vendor_name || client_name;
    const resolvedAmount = total_amount ?? amount;

    if (!invoice_number || !resolvedVendor || resolvedAmount === undefined) {
      res.status(400).json({ error: 'invoice_number, vendor_name, and total_amount are required' });
      return;
    }

    const todayIso = new Date().toISOString().split('T')[0];

    const { data, error } = await supabase
      .from('invoices')
      .insert([
        {
          org_id: orgId,
          client_id: client_id || null,
          invoice_number,
          vendor_name: resolvedVendor,
          invoice_date: sanitizePgDate(invoice_date, todayIso),
          due_date: sanitizePgDate(due_date, null),
          gst_amount: toSafeNumber(gst_amount),
          total_amount: toSafeNumber(resolvedAmount),
          status: status || 'unpaid',
        },
      ])
      .select()
      .single();

    if (error) throw error;

    await bumpOrgDataVersion(orgId, 'ws');
    res.status(201).json({ data });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const reviewInvoice = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { id } = req.params;
    const { corrections, status, reason } = req.body || {};

    const { data: existing, error: fetchErr } = await supabase
      .from('invoices')
      .select('*')
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();

    if (fetchErr) throw fetchErr;
    if (!existing) {
      res.status(404).json({ error: 'Invoice not found' });
      return;
    }

    const patch: Record<string, any> = {};
    const editableFields = [
      'invoice_number',
      'vendor_name',
      'vendor_gstin',
      'customer_gstin',
      'invoice_date',
      'due_date',
      'taxable_amount',
      'cgst_amount',
      'sgst_amount',
      'igst_amount',
      'cess_amount',
      'gst_amount',
      'total_amount',
    ];

    const auditEntries: any[] = [];
    if (corrections && typeof corrections === 'object') {
      for (const field of editableFields) {
        if (corrections[field] !== undefined && corrections[field] !== existing[field]) {
          patch[field] = corrections[field];
          auditEntries.push({
            org_id: orgId,
            invoice_id: id,
            field_name: field,
            original_value: existing[field] !== null && existing[field] !== undefined ? String(existing[field]) : null,
            corrected_value: String(corrections[field]),
            original_source: existing.extraction_evidence?.route || 'unknown',
            reason: reason || 'manual_review_correction',
            corrected_by: req.user!.email || req.user!.id,
          });
        }
      }
    }

    if (status && ['review', 'review_required', 'unpaid', 'paid'].includes(String(status))) {
      patch.status = String(status);
    }

    if (auditEntries.length > 0) {
      await supabase.from('invoice_corrections').insert(auditEntries);
    }

    const { data: updated, error: updErr } = await supabase
      .from('invoices')
      .update(patch)
      .eq('id', id)
      .eq('org_id', orgId)
      .select()
      .single();

    if (updErr) throw updErr;
    await bumpOrgDataVersion(orgId, 'ws');
    res.status(200).json({ data: updated, corrections_logged: auditEntries.length });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const deleteInvoice = async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = req.user!.orgId;
    const { id } = req.params;

    const { data: existingInv } = await supabase
      .from('invoices')
      .select('id, flags, storage_key')
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();

    const { error } = await supabase.from('invoices').delete().eq('id', id).eq('org_id', orgId);

    if (error) throw error;
    await bumpOrgDataVersion(orgId, 'ws');

    const flags = Array.isArray(existingInv?.flags) ? existingInv.flags : [];
    const keysToCheck = new Set<string>();
    if (existingInv?.storage_key) keysToCheck.add(existingInv.storage_key);
    for (const flag of flags) {
      if (typeof flag === 'string' && flag.startsWith('storage_url:')) {
        const key = extractStoragePathFromUrl(flag.slice('storage_url:'.length), 'invoices');
        if (key) keysToCheck.add(key);
      }
    }

    for (const storageKey of keysToCheck) {
      const { data: remainingRefs } = await supabase
        .from('invoices')
        .select('id')
        .eq('org_id', orgId)
        .ilike('storage_key', storageKey)
        .limit(1);

      if (!remainingRefs || remainingRefs.length === 0) {
        await removeStorageObject('invoices', storageKey);
      }
    }

    res.status(200).json({ message: 'Invoice deleted successfully' });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
};

export const uploadInvoice = async (req: Request, res: Response): Promise<void> => {
  let uploadedNewStoragePath: string | null = null;

  try {
    const orgId = req.user!.orgId;

    if (!req.file) {
      res.status(400).json({ error: 'No file uploaded' });
      return;
    }

    if (!ALLOWED_INVOICE_MIMES.has(req.file.mimetype.toLowerCase())) {
      res.status(415).json({ error: `Unsupported file type: ${req.file.mimetype}` });
      return;
    }

    // Steps 1-4: Compute server SHA-256 BEFORE any OCR or Gemini call
    const fileBuffer = req.file.buffer;
    const fileHash = sha256Hex(fileBuffer);
    const existingDup = await findExistingByFileHash(orgId, fileHash);

    if (
      existingDup.exists &&
      existingDup.invoice &&
      !/^REVIEW-/i.test(existingDup.invoice.invoice_number)
    ) {
      res.status(200).json({
        data: existingDup.invoice,
        deduplicated: true,
        route_taken: 'CACHE',
        message: 'Exact same invoice file already processed (reused cached invoice record).',
      });
      return;
    }

    // Step 5: Upload original bytes cleanly to private Storage
    const upload = await uploadDeduplicatedFile({
      bucket: 'invoices',
      orgId,
      buffer: fileBuffer,
      originalname: req.file.originalname,
      mimeType: req.file.mimetype,
    });
    if (!upload.reused) uploadedNewStoragePath = upload.storagePath;

    // Create linked document record cleanly (provision default client if org has none)
    let linkedDocId: string | null = existingDup.document?.id || null;
    if (!linkedDocId) {
      let { data: cli } = await supabase
        .from('clients')
        .select('id')
        .eq('org_id', orgId)
        .limit(1)
        .maybeSingle();

      if (!cli?.id) {
        const { data: createdCli } = await supabase
          .from('clients')
          .insert([{ org_id: orgId, name: 'General Workspace', email: 'records@aegis.ai' }])
          .select('id')
          .maybeSingle();
        cli = createdCli;
      }

      if (cli?.id) {
        const { data: createdDoc } = await supabase
          .from('documents')
          .insert([
            {
              org_id: orgId,
              client_id: cli.id,
              storage_path: upload.publicUrl,
              storage_key: upload.storagePath,
              file_hash: fileHash,
              document_type: 'Invoice',
              status: 'OCR_PROCESSING',
              uploaded_by: req.user!.email || 'user',
            },
          ])
          .select('id')
          .maybeSingle();
        linkedDocId = createdDoc?.id || null;
      }
    }

    // Steps 6-18: Tiered Pipeline (PyMuPDF -> PaddleOCR -> Deterministic Parser & GST Validation -> Conditional Gemini -> Reconciliation)
    let pipelineResult;
    try {
      pipelineResult = await runTieredExtractionPipeline({
        orgId,
        documentId: linkedDocId || fileHash.slice(0, 16),
        fileHash,
        buffer: fileBuffer,
        filename: req.file.originalname,
        mimeType: req.file.mimetype,
        hintedDocumentType: 'Invoice',
        isInvoiceFlow: true,
      });
    } catch (pipelineErr: any) {
      // If OCR service is unreachable, fail safely into manual review rather than calling Gemini unconditionally or fabricating fields
      const todayIso = new Date().toISOString().split('T')[0];
      const fallbackInsert = {
        org_id: orgId,
        invoice_number: `REVIEW-${Date.now()}`,
        vendor_name: req.file.originalname.replace(/\.[^/.]+$/, '') || 'Needs Manual Entry',
        invoice_date: todayIso,
        due_date: null,
        gst_amount: 0,
        total_amount: 0,
        status: 'needs_manual_entry',
        ai_confidence: 0,
        flags: [`storage_url:${upload.publicUrl}`],
      };

      const { data: fallbackRow, error: fbErr } = await supabase
        .from('invoices')
        .insert([fallbackInsert])
        .select()
        .single();
      if (fbErr) throw fbErr;

      res.status(201).json({
        data: fallbackRow,
        deduplicated: upload.reused,
        warnings: [pipelineErr?.message || 'OCR service unreachable'],
        message: 'Uploaded file saved. OCR service unavailable; marked for manual review.',
      });
      return;
    }

    if (linkedDocId && pipelineResult.ocr_result) {
      await persistPageRecords({
        orgId,
        documentId: linkedDocId,
        ocrResult: pipelineResult.ocr_result,
      });
      await supabase
        .from('documents')
        .update({ status: pipelineResult.final_status, page_count: pipelineResult.ocr_result.page_count })
        .eq('id', linkedDocId);
    }

    const savedInvoice = await persistInvoiceDetails({
      orgId,
      documentId: linkedDocId || fileHash.slice(0, 16),
      fileHash,
      storageKey: upload.storagePath,
      storageUrlForLegacyFlags: upload.publicUrl,
      pipeline: pipelineResult,
    });
    await bumpOrgDataVersion(orgId, 'ws');

    res.status(201).json({
      data: savedInvoice,
      deduplicated: upload.reused,
      route_taken: pipelineResult.route_taken,
      final_status: pipelineResult.final_status,
      gemini_called: pipelineResult.gemini_called,
      gemini_model: pipelineResult.gemini_model,
      validation_summary: pipelineResult.validation_report,
      conflicts: pipelineResult.conflicts,
      duplicate_candidates: pipelineResult.duplicate_candidates,
      vendor_candidates: pipelineResult.vendor_candidates,
      warnings: pipelineResult.warnings,
      stage_timings_ms: pipelineResult.stage_timings_ms,
      message:
        pipelineResult.final_status === 'VERIFIED_DRAFT'
          ? `Invoice extracted & GST validated via ${pipelineResult.route_taken}`
          : `Invoice saved for manual review (${pipelineResult.validation_report?.issues?.length || 1} check(s) flagged)`,
    });
  } catch (error: any) {
    if (uploadedNewStoragePath) {
      await removeStorageObject('invoices', uploadedNewStoragePath);
    }
    console.error('Invoice upload error:', error);
    res.status(500).json({ error: error.message });
  }
};
