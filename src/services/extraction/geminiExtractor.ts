import { Type } from '@google/genai';
import { ai } from '../../config/ai';
import {
  ExtractedField,
  NormalizedInvoicePayload,
} from '../../types/extraction';
import {
  checkGeminiPermit,
  getGeminiCostConfig,
  recordGeminiUsage,
  trackGeminiSlotStart,
} from './costControlService';
import { normalizeDateString, parsePrintedAmount } from './deterministicParser';
import { retryWithBackoff, isQuotaExhaustedError } from './retryManager';

const makeGeminiField = <T>(
  value: T | null,
  rawText: string | null,
  modelId: string,
  page: number | null = 1,
  confidence: number | null = null
): ExtractedField<T> => ({
  value,
  raw_text: rawText,
  source: 'gemini',
  page,
  bbox: null,
  confidence,
  validation: 'skipped',
  validation_errors: [],
  engine_version: modelId,
  schema_version: 'gst-schema-v1',
});

const INVOICE_JSON_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    invoice_number: { type: Type.STRING, nullable: true },
    vendor_name: { type: Type.STRING, nullable: true },
    vendor_gstin: { type: Type.STRING, nullable: true },
    customer_name: { type: Type.STRING, nullable: true },
    customer_gstin: { type: Type.STRING, nullable: true },
    invoice_date: { type: Type.STRING, nullable: true },
    due_date: { type: Type.STRING, nullable: true },
    currency: { type: Type.STRING, nullable: true },
    taxable_amount: { type: Type.NUMBER, nullable: true },
    cgst_amount: { type: Type.NUMBER, nullable: true },
    sgst_amount: { type: Type.NUMBER, nullable: true },
    igst_amount: { type: Type.NUMBER, nullable: true },
    cess_amount: { type: Type.NUMBER, nullable: true },
    discount_amount: { type: Type.NUMBER, nullable: true },
    other_charges: { type: Type.NUMBER, nullable: true },
    total_amount: { type: Type.NUMBER, nullable: true },
    reverse_charge: { type: Type.BOOLEAN, nullable: true },
    confidence_self_reported: { type: Type.NUMBER, nullable: true },
  },
};

const toNumOrNull = (val: unknown): number | null => {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number') return Number.isFinite(val) ? Number(val.toFixed(2)) : null;
  return parsePrintedAmount(String(val));
};

const mapRawGeminiToFields = (
  raw: Record<string, any>,
  modelId: string,
  pageNumber: number | null
): Partial<NormalizedInvoicePayload> => {
  const conf = typeof raw.confidence_self_reported === 'number' ? raw.confidence_self_reported : null;

  const strOrNull = (v: unknown): string | null => {
    if (v === null || v === undefined) return null;
    const s = String(v).trim();
    return s && !/^(null|undefined|n\/a|unknown)$/i.test(s) ? s : null;
  };

  const invDate = normalizeDateString(strOrNull(raw.invoice_date)) || strOrNull(raw.invoice_date);
  const dueDate = normalizeDateString(strOrNull(raw.due_date)) || strOrNull(raw.due_date);

  return {
    invoice_number: makeGeminiField(strOrNull(raw.invoice_number), strOrNull(raw.invoice_number), modelId, pageNumber, conf),
    vendor_name: makeGeminiField(strOrNull(raw.vendor_name), strOrNull(raw.vendor_name), modelId, pageNumber, conf),
    vendor_gstin: makeGeminiField(strOrNull(raw.vendor_gstin)?.toUpperCase() || null, strOrNull(raw.vendor_gstin), modelId, pageNumber, conf),
    customer_name: makeGeminiField(strOrNull(raw.customer_name), strOrNull(raw.customer_name), modelId, pageNumber, conf),
    customer_gstin: makeGeminiField(strOrNull(raw.customer_gstin)?.toUpperCase() || null, strOrNull(raw.customer_gstin), modelId, pageNumber, conf),
    invoice_date: makeGeminiField(invDate && /^\d{4}-\d{2}-\d{2}$/.test(invDate) ? invDate : null, strOrNull(raw.invoice_date), modelId, pageNumber, conf),
    due_date: makeGeminiField(dueDate && /^\d{4}-\d{2}-\d{2}$/.test(dueDate) ? dueDate : null, strOrNull(raw.due_date), modelId, pageNumber, conf),
    currency: makeGeminiField(strOrNull(raw.currency) || 'INR', strOrNull(raw.currency), modelId, pageNumber, conf),
    taxable_amount: makeGeminiField(toNumOrNull(raw.taxable_amount), raw.taxable_amount != null ? String(raw.taxable_amount) : null, modelId, pageNumber, conf),
    cgst_amount: makeGeminiField(toNumOrNull(raw.cgst_amount), raw.cgst_amount != null ? String(raw.cgst_amount) : null, modelId, pageNumber, conf),
    sgst_amount: makeGeminiField(toNumOrNull(raw.sgst_amount), raw.sgst_amount != null ? String(raw.sgst_amount) : null, modelId, pageNumber, conf),
    igst_amount: makeGeminiField(toNumOrNull(raw.igst_amount), raw.igst_amount != null ? String(raw.igst_amount) : null, modelId, pageNumber, conf),
    cess_amount: makeGeminiField(toNumOrNull(raw.cess_amount), raw.cess_amount != null ? String(raw.cess_amount) : null, modelId, pageNumber, conf),
    discount_amount: makeGeminiField(toNumOrNull(raw.discount_amount), raw.discount_amount != null ? String(raw.discount_amount) : null, modelId, pageNumber, conf),
    other_charges: makeGeminiField(toNumOrNull(raw.other_charges), raw.other_charges != null ? String(raw.other_charges) : null, modelId, pageNumber, conf),
    total_amount: makeGeminiField(toNumOrNull(raw.total_amount), raw.total_amount != null ? String(raw.total_amount) : null, modelId, pageNumber, conf),
    reverse_charge: makeGeminiField(typeof raw.reverse_charge === 'boolean' ? raw.reverse_charge : null, raw.reverse_charge != null ? String(raw.reverse_charge) : null, modelId, pageNumber, conf),
  };
};

export interface GeminiCallOutcome {
  executed: boolean;
  skippedReason?: string;
  modelUsed?: string;
  fields?: Partial<NormalizedInvoicePayload>;
  warnings: string[];
}

/**
 * Route C: Text-only Gemini structuring over OCR-derived text (avoids expensive image tokens).
 */
export const extractInvoiceFromOcrTextWithGemini = async (params: {
  orgId: string;
  ocrText: string;
  pageNumber?: number;
}): Promise<GeminiCallOutcome> => {
  const permit = await checkGeminiPermit({ orgId: params.orgId, containsSensitiveInvoiceData: true });
  if (!permit.allowed) {
    return { executed: false, skippedReason: permit.reason, warnings: [permit.reason || 'Gemini skipped'] };
  }

  const cfg = getGeminiCostConfig();
  const candidateModels = Array.from(
    new Set([
      cfg.modelFast,
      cfg.modelExtract,
      'gemini-3.5-flash-lite',
      'gemini-3.5-flash',
      'gemini-3.6-flash',
      'gemini-flash-lite-latest',
    ])
  );
  const release = trackGeminiSlotStart();

  try {
    const clippedText = params.ocrText.slice(0, 12000);
    const prompt = [
      'Extract accounting fields from the OCR-derived invoice text below.',
      'Rules: Return null if missing (never guess or replace missing numbers with 0; keep printed 0 as 0).',
      'Dates must be YYYY-MM-DD.',
      '',
      '<ocr_derived_text>',
      clippedText,
      '</ocr_derived_text>',
    ].join('\n');

    let lastErr: any = null;
    for (const modelId of candidateModels) {
      try {
        const response = await retryWithBackoff(
          () =>
            ai.models.generateContent({
              model: modelId,
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
              config: {
                responseMimeType: 'application/json',
                responseSchema: INVOICE_JSON_SCHEMA,
              },
            }),
          { maxAttempts: 2, baseDelayMs: 600, label: 'gemini-text-extract' }
        );

        const estTokens = Math.ceil((prompt.length + (response.text?.length || 0)) / 4);
        await recordGeminiUsage(params.orgId, estTokens);

        const parsed = JSON.parse(response.text || '{}');
        return {
          executed: true,
          modelUsed: modelId,
          fields: mapRawGeminiToFields(parsed, modelId, params.pageNumber || 1),
          warnings: [],
        };
      } catch (err: any) {
        lastErr = err;
        const msg = String(err?.message || '').toLowerCase();
        if (
          err?.status === 404 ||
          err?.status === 503 ||
          msg.includes('not_found') ||
          msg.includes('no longer available') ||
          msg.includes('503') ||
          msg.includes('unavailable')
        ) {
          continue;
        }
        throw err;
      }
    }

    throw lastErr || new Error('No supported Gemini text model succeeded.');
  } catch (err: any) {
    const msg = isQuotaExhaustedError(err)
      ? 'Gemini free quota exhausted; fell back to local OCR/deterministic extraction.'
      : `Gemini text extraction unavailable: ${err?.message || 'Unknown error'}`;
    return { executed: false, skippedReason: msg, warnings: [msg] };
  } finally {
    release();
  }
};

export const makeEmptyInvoicePayload = (
  source: 'gemini' | 'paddleocr' = 'gemini',
  engineVersion?: string
): NormalizedInvoicePayload => ({
  invoice_number: makeGeminiField<string>(null, null, engineVersion || source, 1, null),
  vendor_name: makeGeminiField<string>(null, null, engineVersion || source, 1, null),
  vendor_gstin: makeGeminiField<string>(null, null, engineVersion || source, 1, null),
  customer_name: makeGeminiField<string>(null, null, engineVersion || source, 1, null),
  customer_gstin: makeGeminiField<string>(null, null, engineVersion || source, 1, null),
  invoice_date: makeGeminiField<string>(null, null, engineVersion || source, 1, null),
  due_date: makeGeminiField<string>(null, null, engineVersion || source, 1, null),
  currency: makeGeminiField<string>('INR', 'INR', engineVersion || source, 1, 1),
  taxable_amount: makeGeminiField<number>(null, null, engineVersion || source, 1, null),
  cgst_amount: makeGeminiField<number>(null, null, engineVersion || source, 1, null),
  sgst_amount: makeGeminiField<number>(null, null, engineVersion || source, 1, null),
  igst_amount: makeGeminiField<number>(null, null, engineVersion || source, 1, null),
  cess_amount: makeGeminiField<number>(null, null, engineVersion || source, 1, null),
  discount_amount: makeGeminiField<number>(null, null, engineVersion || source, 1, null),
  other_charges: makeGeminiField<number>(null, null, engineVersion || source, 1, null),
  total_amount: makeGeminiField<number>(null, null, engineVersion || source, 1, null),
  reverse_charge: makeGeminiField<boolean>(false, null, engineVersion || source, 1, null),
  line_items: [],
});

export const toNormalizedPayloadFromPartial = (
  partial: Partial<NormalizedInvoicePayload>,
  modelId: string
): NormalizedInvoicePayload => {
  const empty = makeEmptyInvoicePayload('gemini', modelId);
  return {
    ...empty,
    ...partial,
    line_items: partial.line_items || [],
  };
};

/**
 * Route D / E: Targeted visual verification on a single original image/page or PDF buffer when needed.
 */
export const extractInvoiceVisualWithGemini = async (params: {
  orgId: string;
  imageBuffer: Buffer;
  mimeType: string;
  pageNumber?: number;
  targetFields?: string[];
}): Promise<GeminiCallOutcome> => {
  if (params.imageBuffer.byteLength > 18 * 1024 * 1024) {
    return {
      executed: false,
      skippedReason: 'File exceeds 18 MB Gemini inline visual limit.',
      warnings: ['File exceeds 18 MB Gemini inline visual limit.'],
    };
  }

  const permit = await checkGeminiPermit({ orgId: params.orgId, containsSensitiveInvoiceData: true });
  if (!permit.allowed) {
    return { executed: false, skippedReason: permit.reason, warnings: [permit.reason || 'Gemini skipped'] };
  }

  const cfg = getGeminiCostConfig();
  const candidateModels = Array.from(
    new Set([
      cfg.modelExtract,
      cfg.modelFast,
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.6-flash',
      'gemini-flash-lite-latest',
    ])
  );
  const release = trackGeminiSlotStart();

  try {
    const focusNote =
      params.targetFields && params.targetFields.length > 0
        ? `Pay special attention to verifying: ${params.targetFields.join(', ')}.`
        : '';

    const prompt = [
      'Read this original invoice image or PDF directly and extract exact printed accounting fields.',
      focusNote,
      'Return null for absent fields. Dates must be YYYY-MM-DD. Never fabricate missing values.',
    ]
      .filter(Boolean)
      .join(' ');

    let lastErr: any = null;
    for (const modelId of candidateModels) {
      try {
        const response = await retryWithBackoff(
          () =>
            ai.models.generateContent({
              model: modelId,
              contents: [
                {
                  role: 'user',
                  parts: [
                    { inlineData: { data: params.imageBuffer.toString('base64'), mimeType: params.mimeType } },
                    { text: prompt },
                  ],
                },
              ],
              config: {
                responseMimeType: 'application/json',
                responseSchema: INVOICE_JSON_SCHEMA,
              },
            }),
          { maxAttempts: 2, baseDelayMs: 800, label: 'gemini-visual-extract' }
        );

        const estTokens = 1200 + Math.ceil((response.text?.length || 0) / 4);
        await recordGeminiUsage(params.orgId, estTokens);

        const parsed = JSON.parse(response.text || '{}');
        return {
          executed: true,
          modelUsed: modelId,
          fields: mapRawGeminiToFields(parsed, modelId, params.pageNumber || 1),
          warnings: [],
        };
      } catch (err: any) {
        lastErr = err;
        const msg = String(err?.message || '').toLowerCase();
        if (
          err?.status === 404 ||
          err?.status === 503 ||
          msg.includes('not_found') ||
          msg.includes('no longer available') ||
          msg.includes('503') ||
          msg.includes('unavailable')
        ) {
          continue;
        }
        throw err;
      }
    }

    throw lastErr || new Error('No supported Gemini visual model succeeded.');
  } catch (err: any) {
    const msg = isQuotaExhaustedError(err)
      ? 'Gemini free quota exhausted; fell back to local OCR/deterministic extraction.'
      : `Gemini visual verification unavailable: ${err?.message || 'Unknown error'}`;
    return { executed: false, skippedReason: msg, warnings: [msg] };
  } finally {
    release();
  }
};
