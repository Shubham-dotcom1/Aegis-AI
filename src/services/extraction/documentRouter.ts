import { supabase } from '../../config/supabase';
import {
  ExtractionStatus,
  NormalizedInvoicePayload,
  OcrServiceExtractResult,
  ValidationReport,
} from '../../types/extraction';
import {
  acquireInFlightExtractionLock,
  lookupExtractionCache,
  releaseInFlightExtractionLock,
  saveExtractionCache,
} from './cacheService';
import { parseInvoiceDeterministically } from './deterministicParser';
import {
  findInvoiceDuplicateCandidates,
  findVendorCandidates,
  InvoiceDuplicateCandidate,
  VendorMatchCandidate,
} from './duplicateDetection';
import { classifyDocument } from '../aiService';
import {
  extractInvoiceFromOcrTextWithGemini,
  extractInvoiceVisualWithGemini,
  makeEmptyInvoicePayload,
  toNormalizedPayloadFromPartial,
} from './geminiExtractor';
import { buildVersionedCacheKey, normalizeInvoiceNumber, PIPELINE_VERSIONS } from './hashService';
import { extractViaOcrService } from './ocrClient';
import { ConflictRecord, reconcileExtractions } from './reconciliationService';
import { validateInvoiceExtraction } from './validationEngine';

export interface ExtractionPipelineResult {
  document_id: string;
  file_hash: string;
  route_taken:
    | 'CACHE'
    | 'ROUTE_A_DIGITAL'
    | 'ROUTE_B_OCR'
    | 'ROUTE_C_GEMINI_TEXT'
    | 'ROUTE_D_GEMINI_VISUAL'
    | 'ROUTE_E_GEMINI_FAILOVER'
    | 'MANUAL_FALLBACK';
  final_status: ExtractionStatus;
  classification: {
    document_type: string;
    confidence: number;
    matched_rules: string[];
  };
  ocr_result: OcrServiceExtractResult | null;
  invoice_payload: NormalizedInvoicePayload | null;
  validation_report: ValidationReport | null;
  conflicts: ConflictRecord[];
  duplicate_candidates: InvoiceDuplicateCandidate[];
  vendor_candidates: VendorMatchCandidate[];
  warnings: string[];
  stage_timings_ms: Record<string, number>;
  gemini_called: boolean;
  gemini_model: string | null;
}

const mapStatusToLegacyInvoiceStatus = (status: ExtractionStatus): string => {
  if (status === 'VERIFIED_DRAFT') return 'review';
  if (status === 'REVIEW_REQUIRED') return 'review_required';
  if (status === 'APPROVED') return 'paid';
  if (status === 'FAILED') return 'needs_manual_entry';
  return 'review';
};

export const emitRealtimeProgress = async (params: {
  orgId: string;
  documentId: string;
  jobId?: string;
  status: ExtractionStatus;
  progress: number;
}): Promise<void> => {
  try {
    const channel = supabase.channel(`org:${params.orgId}:extraction`);
    await channel.httpSend('status_update', {
      document_id: params.documentId,
      job_id: params.jobId || null,
      status: params.status,
      progress: params.progress,
    });
    await supabase.removeChannel(channel);
  } catch {
    // Realtime broadcast is best-effort
  }
};

export interface TieredPipelineParams {
  orgId: string;
  documentId: string;
  fileHash: string;
  buffer: Buffer;
  filename: string;
  mimeType: string;
  hintedDocumentType?: string | null;
  isInvoiceFlow: boolean;
  jobId?: string;
}

export const runTieredExtractionPipeline = async (
  params: TieredPipelineParams
): Promise<ExtractionPipelineResult> => {
  const locked = await acquireInFlightExtractionLock(params.orgId, params.fileHash);
  if (!locked) {
    // Brief wait so concurrent duplicate upload hits cache cleanly once first finishes
    await new Promise((r) => setTimeout(r, 900));
  }
  try {
    return await executePipelineCore(params);
  } finally {
    if (locked) {
      await releaseInFlightExtractionLock(params.orgId, params.fileHash);
    }
  }
};

const executePipelineCore = async (
  params: TieredPipelineParams
): Promise<ExtractionPipelineResult> => {
  const timings: Record<string, number> = {};
  const warnings: string[] = [];
  const docTypeKey = params.hintedDocumentType || (params.isInvoiceFlow ? 'Invoice' : 'Auto');

  // Step 4: Version-aware extraction cache lookup BEFORE any OCR or Gemini call
  const tCache = Date.now();
  const cacheEntry = await lookupExtractionCache<ExtractionPipelineResult>({
    orgId: params.orgId,
    contentHash: params.fileHash,
    documentType: docTypeKey,
  });
  timings.cache_lookup = Date.now() - tCache;

  if (cacheEntry?.result_json) {
    return {
      ...cacheEntry.result_json,
      document_id: params.documentId,
      route_taken: 'CACHE',
      warnings: [...(cacheEntry.result_json.warnings || []), 'Served from version-aware extraction cache.'],
      stage_timings_ms: { ...timings, cache_hit: 1 },
      gemini_called: false,
    };
  }

  await emitRealtimeProgress({
    orgId: params.orgId,
    documentId: params.documentId,
    jobId: params.jobId,
    status: 'OCR_PROCESSING',
    progress: 25,
  });

  // Steps 6-11: PyMuPDF digital inspection, selective rendering, preprocessing, and PaddleOCR (inside ocr-service)
  const tOcr = Date.now();
  let ocrResult: OcrServiceExtractResult | null = null;
  let ocrUnavailableReason: string | null = null;

  try {
    ocrResult = await extractViaOcrService({
      buffer: params.buffer,
      filename: params.filename,
      mimeType: params.mimeType,
      documentId: params.documentId,
      preprocessingMode: 'auto',
    });
    timings.ocr_service = Date.now() - tOcr;
    warnings.push(...(ocrResult.warnings || []));
  } catch (ocrErr: any) {
    timings.ocr_service = Date.now() - tOcr;
    ocrUnavailableReason = ocrErr?.message || 'Local OCR service unreachable';
    warnings.push(`Local OCR unavailable (${ocrUnavailableReason}); failing over to Gemini.`);
  }

  // Bidirectional Failover Case B: Local OCR is DOWN -> fall back cleanly to Gemini (or safe REVIEW_REQUIRED if both down)
  if (!ocrResult) {
    await emitRealtimeProgress({
      orgId: params.orgId,
      documentId: params.documentId,
      jobId: params.jobId,
      status: 'GEMINI_PROCESSING',
      progress: 55,
    });

    if (!params.isInvoiceFlow) {
      const cls = await classifyDocument(params.buffer.toString('base64'), params.mimeType, params.orgId);
      const docType = params.hintedDocumentType || cls.documentType || 'Unknown';
      const failoverDoc: ExtractionPipelineResult = {
        document_id: params.documentId,
        file_hash: params.fileHash,
        route_taken: docType === 'Unknown' ? 'MANUAL_FALLBACK' : 'ROUTE_E_GEMINI_FAILOVER',
        final_status: docType === 'Unknown' ? 'REVIEW_REQUIRED' : 'VERIFIED_DRAFT',
        classification: {
          document_type: docType,
          confidence: cls.confidence || 0.25,
          matched_rules: [docType === 'Unknown' ? 'both_engines_unavailable' : 'gemini_failover'],
        },
        ocr_result: null,
        invoice_payload: null,
        validation_report: null,
        conflicts: [],
        duplicate_candidates: [],
        vendor_candidates: [],
        warnings,
        stage_timings_ms: timings,
        gemini_called: docType !== 'Unknown',
        gemini_model: docType !== 'Unknown' ? (process.env.GEMINI_MODEL_FAST || 'gemini-2.5-flash-lite') : null,
      };
      if (failoverDoc.gemini_called) {
        await saveExtractionCache(
          { orgId: params.orgId, contentHash: params.fileHash, documentType: docTypeKey },
          failoverDoc,
          failoverDoc.route_taken
        );
      }
      return failoverDoc;
    }

    const tGemFailover = Date.now();
    const geminiFailover = await extractInvoiceVisualWithGemini({
      orgId: params.orgId,
      imageBuffer: params.buffer,
      mimeType: params.mimeType,
      pageNumber: 1,
    });
    timings.gemini_failover = Date.now() - tGemFailover;
    warnings.push(...(geminiFailover.warnings || []));

    const payload =
      geminiFailover.executed && geminiFailover.fields
        ? toNormalizedPayloadFromPartial(geminiFailover.fields, geminiFailover.modelUsed || 'gemini')
        : makeEmptyInvoicePayload('gemini', 'unavailable');

    const validationReport = validateInvoiceExtraction(payload);
    const duplicateCandidates = await findInvoiceDuplicateCandidates({
      orgId: params.orgId,
      vendorGstin: payload.vendor_gstin.value,
      invoiceNumber: payload.invoice_number.value,
    });
    const vendorCandidates = await findVendorCandidates(params.orgId, payload.vendor_name.value);

    const finalStatus: ExtractionStatus =
      geminiFailover.executed &&
      validationReport.passed &&
      !validationReport.requires_review &&
      duplicateCandidates.length === 0
        ? 'VERIFIED_DRAFT'
        : 'REVIEW_REQUIRED';

    await emitRealtimeProgress({
      orgId: params.orgId,
      documentId: params.documentId,
      jobId: params.jobId,
      status: finalStatus,
      progress: 100,
    });

    const failoverResult: ExtractionPipelineResult = {
      document_id: params.documentId,
      file_hash: params.fileHash,
      route_taken: geminiFailover.executed ? 'ROUTE_E_GEMINI_FAILOVER' : 'MANUAL_FALLBACK',
      final_status: finalStatus,
      classification: {
        document_type: params.hintedDocumentType || 'Invoice',
        confidence: geminiFailover.executed ? 0.9 : 0.1,
        matched_rules: [geminiFailover.executed ? 'gemini_failover' : 'manual_fallback'],
      },
      ocr_result: null,
      invoice_payload: payload,
      validation_report: validationReport,
      conflicts: [],
      duplicate_candidates: duplicateCandidates,
      vendor_candidates: vendorCandidates,
      warnings,
      stage_timings_ms: timings,
      gemini_called: geminiFailover.executed,
      gemini_model: geminiFailover.modelUsed || null,
    };

    // Only cache when Gemini failover actually ran cleanly (never cache dual-engine outage)
    if (geminiFailover.executed) {
      await saveExtractionCache(
        { orgId: params.orgId, contentHash: params.fileHash, documentType: docTypeKey },
        failoverResult,
        failoverResult.route_taken
      );
    }

    return failoverResult;
  }

  const resolvedDocType = params.hintedDocumentType || ocrResult.classification?.document_type || 'Unknown';
  const isAllDigital = ocrResult.pages.every((p) => p.source_engine === 'pymupdf' || p.page_kind === 'blank');

  // Document Vault classification flow: skip Gemini when rules succeeded, call Gemini only if classification is uncertain
  if (!params.isInvoiceFlow) {
    let finalCls = params.hintedDocumentType
      ? { document_type: params.hintedDocumentType, confidence: 1.0, matched_rules: ['caller_provided'] }
      : ocrResult.classification;
    let docRoute: ExtractionPipelineResult['route_taken'] = isAllDigital ? 'ROUTE_A_DIGITAL' : 'ROUTE_B_OCR';
    let docGeminiCalled = false;
    let docGeminiModel: string | null = null;

    if (!params.hintedDocumentType && (resolvedDocType === 'Unknown' || (ocrResult.classification?.confidence || 0) < 0.4)) {
      const gemCls = await classifyDocument(params.buffer.toString('base64'), params.mimeType, params.orgId);
      if (gemCls.documentType && gemCls.documentType !== 'Unknown') {
        finalCls = {
          document_type: gemCls.documentType,
          confidence: gemCls.confidence,
          matched_rules: ['gemini_semantic_classification'],
        };
        docRoute = 'ROUTE_D_GEMINI_VISUAL';
        docGeminiCalled = true;
        docGeminiModel = process.env.GEMINI_MODEL_FAST || 'gemini-2.5-flash-lite';
      }
    }

    const docOnlyResult: ExtractionPipelineResult = {
      document_id: params.documentId,
      file_hash: params.fileHash,
      route_taken: docRoute,
      final_status: finalCls.document_type === 'Unknown' ? 'REVIEW_REQUIRED' : 'VERIFIED_DRAFT',
      classification: finalCls,
      ocr_result: ocrResult,
      invoice_payload: null,
      validation_report: null,
      conflicts: [],
      duplicate_candidates: [],
      vendor_candidates: [],
      warnings,
      stage_timings_ms: timings,
      gemini_called: docGeminiCalled,
      gemini_model: docGeminiModel,
    };

    await saveExtractionCache(
      { orgId: params.orgId, contentHash: params.fileHash, documentType: docTypeKey },
      docOnlyResult,
      docOnlyResult.route_taken
    );
    return docOnlyResult;
  }

  // Step 12: Deterministic parsing over PyMuPDF / PaddleOCR text & bounding boxes
  const primarySource: 'pymupdf' | 'paddleocr' = isAllDigital ? 'pymupdf' : 'paddleocr';
  const tParse = Date.now();
  let payload = parseInvoiceDeterministically({
    pages: ocrResult.pages,
    source: primarySource,
    engineVersion: ocrResult.engine_version,
  });
  timings.deterministic_parse = Date.now() - tParse;

  // Step 13: Deterministic GST validation
  const tVal1 = Date.now();
  let validationReport = validateInvoiceExtraction(payload);
  timings.validation_initial = Date.now() - tVal1;

  let routeTaken: ExtractionPipelineResult['route_taken'] = isAllDigital
    ? 'ROUTE_A_DIGITAL'
    : 'ROUTE_B_OCR';
  let conflicts: ConflictRecord[] = [];
  let geminiCalled = false;
  let geminiModel: string | null = null;

  // Step 14: Conditional Gemini ONLY if deterministic extraction missed required fields or validation failed
  const criticalMissingOrFailed =
    !validationReport.passed ||
    !payload.invoice_number.value ||
    !payload.vendor_name.value ||
    payload.total_amount.value === null;

  if (criticalMissingOrFailed) {
    await emitRealtimeProgress({
      orgId: params.orgId,
      documentId: params.documentId,
      jobId: params.jobId,
      status: 'GEMINI_PROCESSING',
      progress: 65,
    });

    const combinedText = ocrResult.pages.map((p) => p.full_text || '').join('\n').trim();
    const avgOcrConfidence =
      ocrResult.pages
        .map((p) => p.avg_confidence)
        .filter((v): v is number => typeof v === 'number')
        .reduce((acc, v, _, arr) => acc + v / arr.length, 0) || 0;

    // Route D (visual) only for single image with sparse OCR text or low OCR confidence; Route C (text-only) otherwise
    const useVisualGemini =
      params.mimeType.startsWith('image/') && (combinedText.length < 60 || avgOcrConfidence < 0.72);

    const tGem = Date.now();
    const geminiOutcome = useVisualGemini
      ? await extractInvoiceVisualWithGemini({
          orgId: params.orgId,
          imageBuffer: params.buffer,
          mimeType: params.mimeType,
          pageNumber: 1,
          targetFields: validationReport.issues.map((i) => i.field),
        })
      : await extractInvoiceFromOcrTextWithGemini({
          orgId: params.orgId,
          ocrText: combinedText,
          pageNumber: 1,
        });
    timings.gemini = Date.now() - tGem;
    warnings.push(...(geminiOutcome.warnings || []));

    if (geminiOutcome.executed && geminiOutcome.fields) {
      geminiCalled = true;
      geminiModel = geminiOutcome.modelUsed || null;
      routeTaken = useVisualGemini ? 'ROUTE_D_GEMINI_VISUAL' : 'ROUTE_C_GEMINI_TEXT';

      // Step 15: Two-Model Reconciliation
      const reconciledOutcome = reconcileExtractions(payload, geminiOutcome.fields);
      payload = reconciledOutcome.reconciled;
      conflicts = reconciledOutcome.conflicts;
      warnings.push(...reconciledOutcome.provenance_notes);

      // Step 16: Final Deterministic Validation after Reconciliation
      validationReport = validateInvoiceExtraction(payload);
    }
  }

  // Invoice-level duplicate candidates & vendor matching (non-destructive)
  const duplicateCandidates = await findInvoiceDuplicateCandidates({
    orgId: params.orgId,
    vendorGstin: payload.vendor_gstin.value,
    invoiceNumber: payload.invoice_number.value,
  });
  if (duplicateCandidates.length > 0) {
    warnings.push(
      `Possible duplicate invoice detected (${duplicateCandidates[0].invoice_number} — ${duplicateCandidates[0].match_reason}).`
    );
  }

  const vendorCandidates = await findVendorCandidates(params.orgId, payload.vendor_name.value);

  // Step 17: Explicit Status Determination (never auto-approve financial ledgers)
  const finalStatus: ExtractionStatus =
    validationReport.passed &&
    !validationReport.requires_review &&
    conflicts.length === 0 &&
    duplicateCandidates.length === 0
      ? 'VERIFIED_DRAFT'
      : 'REVIEW_REQUIRED';

  await emitRealtimeProgress({
    orgId: params.orgId,
    documentId: params.documentId,
    jobId: params.jobId,
    status: finalStatus,
    progress: 100,
  });

  const finalResult: ExtractionPipelineResult = {
    document_id: params.documentId,
    file_hash: params.fileHash,
    route_taken: routeTaken,
    final_status: finalStatus,
    classification: ocrResult.classification,
    ocr_result: ocrResult,
    invoice_payload: payload,
    validation_report: validationReport,
    conflicts,
    duplicate_candidates: duplicateCandidates,
    vendor_candidates: vendorCandidates,
    warnings,
    stage_timings_ms: timings,
    gemini_called: geminiCalled,
    gemini_model: geminiModel,
  };

  // Cache completed result under versioned key
  void buildVersionedCacheKey({
    orgId: params.orgId,
    contentHash: params.fileHash,
    documentType: docTypeKey,
  });
  await saveExtractionCache(
    {
      orgId: params.orgId,
      contentHash: params.fileHash,
      documentType: docTypeKey,
      engineVersion: ocrResult.engine_version || PIPELINE_VERSIONS.engineVersion,
      preprocessingVersion: ocrResult.preprocessing_version || PIPELINE_VERSIONS.preprocessingVersion,
    },
    finalResult,
    routeTaken
  );

  return finalResult;
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const asUuidOrNull = (val: string | null | undefined): string | null =>
  val && UUID_REGEX.test(val) ? val : null;

export const persistPageRecords = async (params: {
  orgId: string;
  documentId: string;
  ocrResult: OcrServiceExtractResult;
}): Promise<void> => {
  const validDocId = asUuidOrNull(params.documentId);
  if (!validDocId) return;
  try {
    const groupByPage = new Map<number, number>();
    for (const grp of params.ocrResult.document_groups || []) {
      for (const pn of grp.page_numbers || []) {
        groupByPage.set(pn, grp.group_index);
      }
    }

    const rows = params.ocrResult.pages.map((p) => ({
      org_id: params.orgId,
      document_id: validDocId,
      page_number: p.page_number,
      page_hash: p.page_hash,
      page_kind: p.page_kind,
      boundary_role: p.boundary_role,
      document_group_index: groupByPage.get(p.page_number) || 1,
      classified_type: p.classification?.document_type || null,
      source_engine: p.source_engine,
      engine_version: params.ocrResult.engine_version,
      avg_confidence: p.avg_confidence,
      full_text: p.full_text,
      text_blocks: p.text_blocks,
    }));

    if (rows.length > 0) {
      await supabase
        .from('document_pages')
        .upsert(rows, { onConflict: 'document_id,page_number' });
    }
  } catch {
    // Non-fatal if document_pages migration hasn't been applied yet
  }
};

export const persistInvoiceDetails = async (params: {
  orgId: string;
  documentId: string | null;
  fileHash: string;
  storageKey: string;
  storageUrlForLegacyFlags: string;
  pipeline: ExtractionPipelineResult;
}): Promise<any> => {
  const { orgId, documentId, fileHash, storageKey, storageUrlForLegacyFlags, pipeline } = params;
  const p = pipeline.invoice_payload!;
  const val = pipeline.validation_report;

  const gstTotal =
    Number(
      (
        (p.cgst_amount.value || 0) +
        (p.sgst_amount.value || 0) +
        (p.igst_amount.value || 0) +
        (p.cess_amount.value || 0)
      ).toFixed(2)
    ) || 0;

  const todayIso = new Date().toISOString().split('T')[0];
  const rawInvNo = p.invoice_number.value || `REVIEW-${Date.now()}`;
  const legacyStatus = mapStatusToLegacyInvoiceStatus(pipeline.final_status);

  const fullInsertRow: Record<string, any> = {
    org_id: orgId,
    document_id: asUuidOrNull(documentId),
    file_hash: fileHash,
    storage_key: storageKey,
    invoice_number: rawInvNo,
    normalized_invoice_number: normalizeInvoiceNumber(rawInvNo),
    vendor_name: p.vendor_name.value || 'Needs Manual Review',
    vendor_gstin: p.vendor_gstin.value,
    customer_name: p.customer_name.value,
    customer_gstin: p.customer_gstin.value,
    invoice_date: p.invoice_date.value || todayIso,
    due_date: p.due_date.value,
    currency: p.currency.value || 'INR',
    taxable_amount: p.taxable_amount.value,
    cgst_amount: p.cgst_amount.value,
    sgst_amount: p.sgst_amount.value,
    igst_amount: p.igst_amount.value,
    cess_amount: p.cess_amount.value,
    discount_amount: p.discount_amount.value,
    other_charges: p.other_charges.value,
    gst_amount: gstTotal,
    total_amount: p.total_amount.value ?? 0,
    reverse_charge: Boolean(p.reverse_charge.value),
    status: legacyStatus,
    ai_confidence: val?.passed ? 95 : 65,
    risk_score:
      pipeline.conflicts.length > 0 || pipeline.duplicate_candidates.length > 0
        ? 'high'
        : val?.passed
          ? 'low'
          : 'medium',
    flags: [`storage_url:${storageUrlForLegacyFlags}`],
    duplicate_candidate_of: pipeline.duplicate_candidates[0]?.id || null,
    extraction_evidence: {
      route: pipeline.route_taken,
      final_status: pipeline.final_status,
      fields: p,
      conflicts: pipeline.conflicts,
      gemini_model: pipeline.gemini_model,
      warnings: pipeline.warnings,
    },
    validation_summary: val || {},
  };

  let { data, error } = await supabase
    .from('invoices')
    .insert([fullInsertRow])
    .select()
    .single();

  // Backward compatibility if SQL migration 003 hasn't been executed in Supabase yet
  if (error && /column .* does not exist/i.test(error.message)) {
    const legacyRow = {
      org_id: orgId,
      invoice_number: rawInvNo,
      vendor_name: p.vendor_name.value || 'Needs Manual Review',
      invoice_date: p.invoice_date.value || todayIso,
      due_date: p.due_date.value,
      gst_amount: gstTotal,
      total_amount: p.total_amount.value ?? 0,
      status: legacyStatus,
      ai_confidence: val?.passed ? 95 : 65,
      flags: [`storage_url:${storageUrlForLegacyFlags}`],
    };
    const fallbackRes = await supabase.from('invoices').insert([legacyRow]).select().single();
    data = fallbackRes.data;
    error = fallbackRes.error;
  }

  if (error || !data) {
    throw new Error(error?.message || 'Failed to save extracted invoice.');
  }

  // Persist line items if table exists
  if (p.line_items && p.line_items.length > 0) {
    try {
      await supabase.from('invoice_line_items').insert(
        p.line_items.map((item) => ({
          org_id: orgId,
          invoice_id: data.id,
          line_number: item.line_number,
          description: item.description,
          hsn_sac: item.hsn_sac,
          quantity: item.quantity,
          unit_price: item.unit_price,
          discount_amount: item.discount_amount ?? 0,
          taxable_value: item.taxable_value,
          gst_rate: item.gst_rate,
          cgst_amount: item.cgst_amount,
          sgst_amount: item.sgst_amount,
          igst_amount: item.igst_amount,
          cess_amount: item.cess_amount,
          line_total: item.line_total,
          raw_text: item.raw_text,
          page_number: item.page,
          bbox: item.bbox,
        }))
      );
    } catch {
      // Non-fatal pre-migration
    }
  }

  return data;
};
