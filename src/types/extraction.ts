export type ExtractionSource = 'pymupdf' | 'paddleocr' | 'gemini' | 'reconciled';

export type FieldValidationStatus = 'passed' | 'failed' | 'warning' | 'skipped';

export type ExtractionStatus =
  | 'UPLOADED'
  | 'QUEUED'
  | 'PREPROCESSING'
  | 'CLASSIFYING'
  | 'OCR_PROCESSING'
  | 'GEMINI_PROCESSING'
  | 'VALIDATING'
  | 'VERIFIED_DRAFT'
  | 'REVIEW_REQUIRED'
  | 'APPROVED'
  | 'FAILED';

export const ALLOWED_STATUS_TRANSITIONS: Record<ExtractionStatus, ExtractionStatus[]> = {
  UPLOADED: ['QUEUED', 'PREPROCESSING', 'CLASSIFYING', 'FAILED'],
  QUEUED: ['PREPROCESSING', 'CLASSIFYING', 'OCR_PROCESSING', 'FAILED'],
  PREPROCESSING: ['CLASSIFYING', 'OCR_PROCESSING', 'FAILED'],
  CLASSIFYING: ['OCR_PROCESSING', 'VALIDATING', 'GEMINI_PROCESSING', 'FAILED'],
  OCR_PROCESSING: ['VALIDATING', 'GEMINI_PROCESSING', 'REVIEW_REQUIRED', 'FAILED'],
  GEMINI_PROCESSING: ['VALIDATING', 'REVIEW_REQUIRED', 'FAILED'],
  VALIDATING: ['VERIFIED_DRAFT', 'REVIEW_REQUIRED', 'FAILED'],
  VERIFIED_DRAFT: ['REVIEW_REQUIRED', 'APPROVED'],
  REVIEW_REQUIRED: ['VERIFIED_DRAFT', 'APPROVED', 'FAILED'],
  APPROVED: [],
  FAILED: ['QUEUED'],
};

export interface ExtractedField<T> {
  value: T | null;
  raw_text: string | null;
  source: ExtractionSource;
  page: number | null;
  bbox: [number, number, number, number] | null;
  confidence: number | null;
  validation: FieldValidationStatus;
  validation_errors: string[];
  engine_version?: string;
  schema_version?: string;
}

export interface InvoiceLineItemExtracted {
  line_number: number;
  description: string;
  hsn_sac: string | null;
  quantity: number | null;
  unit_price: number | null;
  discount_amount: number | null;
  taxable_value: number | null;
  gst_rate: number | null;
  cgst_amount: number | null;
  sgst_amount: number | null;
  igst_amount: number | null;
  cess_amount: number | null;
  line_total: number | null;
  raw_text: string | null;
  page: number | null;
  bbox: [number, number, number, number] | null;
}

export interface NormalizedInvoicePayload {
  invoice_number: ExtractedField<string>;
  vendor_name: ExtractedField<string>;
  vendor_gstin: ExtractedField<string>;
  customer_name: ExtractedField<string>;
  customer_gstin: ExtractedField<string>;
  invoice_date: ExtractedField<string>;
  due_date: ExtractedField<string>;
  currency: ExtractedField<string>;
  taxable_amount: ExtractedField<number>;
  cgst_amount: ExtractedField<number>;
  sgst_amount: ExtractedField<number>;
  igst_amount: ExtractedField<number>;
  cess_amount: ExtractedField<number>;
  discount_amount: ExtractedField<number>;
  other_charges: ExtractedField<number>;
  total_amount: ExtractedField<number>;
  reverse_charge: ExtractedField<boolean>;
  line_items: InvoiceLineItemExtracted[];
}

export interface OcrTextBlock {
  text: string;
  confidence: number | null;
  bbox: [number, number, number, number] | null;
}

export interface OcrPagePayload {
  page_number: number;
  page_hash: string;
  page_kind: 'digital' | 'scanned' | 'mixed' | 'blank';
  boundary_role: 'start' | 'continuation' | 'end' | 'standalone' | 'blank' | 'attachment';
  classification: {
    document_type: string;
    confidence: number;
    matched_rules: string[];
  } | null;
  source_engine: 'pymupdf' | 'paddleocr' | 'none';
  width_px?: number | null;
  height_px?: number | null;
  preprocessing_applied: string[];
  text_blocks: OcrTextBlock[];
  full_text: string;
  avg_confidence: number | null;
}

export interface OcrDocumentGroup {
  group_index: number;
  start_page: number;
  end_page: number;
  document_type: string;
  confidence: number;
  page_numbers: number[];
}

export interface OcrServiceExtractResult {
  document_id: string;
  file_hash: string;
  mime_type: string;
  engine: 'paddleocr' | 'pymupdf' | 'hybrid';
  engine_version: string;
  preprocessing_version: string;
  status: 'completed' | 'partial';
  page_count: number;
  classification: {
    document_type: string;
    confidence: number;
    matched_rules: string[];
  };
  document_groups: OcrDocumentGroup[];
  pages: OcrPagePayload[];
  processing_ms: number;
  warnings: string[];
}

export interface ValidationIssue {
  layer: 'document' | 'field' | 'gstin' | 'tax_math';
  field: string;
  severity: 'error' | 'warning';
  code: string;
  message: string;
}

export interface ValidationReport {
  passed: boolean;
  requires_review: boolean;
  expected_total: number | null;
  printed_total: number | null;
  total_difference: number | null;
  gst_mode: 'intra_state' | 'inter_state' | 'mixed' | 'exempt_or_zero' | 'unknown';
  issues: ValidationIssue[];
}
