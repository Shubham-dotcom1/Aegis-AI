import {
  ExtractedField,
  NormalizedInvoicePayload,
} from '../../types/extraction';
import { validateIndianGstin } from './validationEngine';

export interface ConflictRecord {
  field: string;
  primary_value: unknown;
  gemini_value: unknown;
  primary_source: string;
  reason: string;
}

export interface ReconciliationResult {
  reconciled: NormalizedInvoicePayload;
  conflicts: ConflictRecord[];
  provenance_notes: string[];
}

const normalizeComparable = (field: string, val: unknown): string | null => {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number') return Number(val).toFixed(2);
  if (typeof val === 'boolean') return String(val);
  const str = String(val).trim();
  if (!str) return null;
  if (field === 'invoice_number') return str.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (field.includes('gstin')) return str.toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (field === 'vendor_name' || field === 'customer_name') {
    return str.toLowerCase().replace(/[^a-z0-9]/g, '');
  }
  return str;
};

const reconcileField = <T>(
  fieldName: string,
  primary: ExtractedField<T>,
  secondary: ExtractedField<T> | undefined,
  conflicts: ConflictRecord[],
  notes: string[],
  isCritical: boolean
): ExtractedField<T> => {
  if (!secondary || secondary.value === null) {
    return primary;
  }

  // Case 1: Primary missing while secondary extracted a candidate -> keep candidate marked for validation/review
  if (primary.value === null) {
    notes.push(`${fieldName}: filled from ${secondary.source} (primary was null)`);
    return {
      ...secondary,
      validation: isCritical ? 'warning' : 'skipped',
      validation_errors: isCritical
        ? [`Missing in ${primary.source}; populated via ${secondary.source} — verify before approval`]
        : [],
    };
  }

  const pNorm = normalizeComparable(fieldName, primary.value);
  const sNorm = normalizeComparable(fieldName, secondary.value);

  // Case 2: Both engines agree after safe normalization
  if (pNorm !== null && pNorm === sNorm) {
    return {
      ...primary,
      source: 'reconciled',
      validation: 'passed',
      validation_errors: [],
    };
  }

  // Case 3: GSTIN-specific deterministic tie-breaker (valid checksum wins over invalid checksum)
  if (fieldName.includes('gstin')) {
    const pCheck = validateIndianGstin(String(primary.value));
    const sCheck = validateIndianGstin(String(secondary.value));
    if (pCheck.status === 'valid' && sCheck.status === 'invalid') {
      notes.push(`${fieldName}: retained ${primary.source} GSTIN (passed mod-36 checksum) over invalid ${secondary.source}`);
      return primary;
    }
    if (sCheck.status === 'valid' && pCheck.status === 'invalid') {
      notes.push(`${fieldName}: selected ${secondary.source} GSTIN (passed mod-36 checksum) over invalid ${primary.source}`);
      return secondary;
    }
  }

  // Case 4: Critical disagreement — never average numbers or silently overwrite! Flag conflict explicitly.
  conflicts.push({
    field: fieldName,
    primary_value: primary.value,
    gemini_value: secondary.value,
    primary_source: primary.source,
    reason: `${primary.source} (${String(primary.value)}) disagrees with ${secondary.source} (${String(secondary.value)})`,
  });

  if (isCritical) {
    return {
      ...primary,
      validation: 'failed',
      validation_errors: [
        `Engine conflict: ${primary.source}="${String(primary.value)}" vs ${secondary.source}="${String(secondary.value)}"`,
      ],
    };
  }

  notes.push(`${fieldName}: non-critical discrepancy kept ${primary.source}`);
  return primary;
};

export const reconcileExtractions = (
  primary: NormalizedInvoicePayload,
  geminiCandidate: Partial<NormalizedInvoicePayload> | null
): ReconciliationResult => {
  if (!geminiCandidate) {
    return { reconciled: primary, conflicts: [], provenance_notes: [] };
  }

  const conflicts: ConflictRecord[] = [];
  const notes: string[] = [];

  const reconciled: NormalizedInvoicePayload = {
    invoice_number: reconcileField('invoice_number', primary.invoice_number, geminiCandidate.invoice_number, conflicts, notes, true),
    vendor_name: reconcileField('vendor_name', primary.vendor_name, geminiCandidate.vendor_name, conflicts, notes, true),
    vendor_gstin: reconcileField('vendor_gstin', primary.vendor_gstin, geminiCandidate.vendor_gstin, conflicts, notes, true),
    customer_name: reconcileField('customer_name', primary.customer_name, geminiCandidate.customer_name, conflicts, notes, false),
    customer_gstin: reconcileField('customer_gstin', primary.customer_gstin, geminiCandidate.customer_gstin, conflicts, notes, false),
    invoice_date: reconcileField('invoice_date', primary.invoice_date, geminiCandidate.invoice_date, conflicts, notes, true),
    due_date: reconcileField('due_date', primary.due_date, geminiCandidate.due_date, conflicts, notes, false),
    currency: reconcileField('currency', primary.currency, geminiCandidate.currency, conflicts, notes, false),
    taxable_amount: reconcileField('taxable_amount', primary.taxable_amount, geminiCandidate.taxable_amount, conflicts, notes, true),
    cgst_amount: reconcileField('cgst_amount', primary.cgst_amount, geminiCandidate.cgst_amount, conflicts, notes, false),
    sgst_amount: reconcileField('sgst_amount', primary.sgst_amount, geminiCandidate.sgst_amount, conflicts, notes, false),
    igst_amount: reconcileField('igst_amount', primary.igst_amount, geminiCandidate.igst_amount, conflicts, notes, false),
    cess_amount: reconcileField('cess_amount', primary.cess_amount, geminiCandidate.cess_amount, conflicts, notes, false),
    discount_amount: reconcileField('discount_amount', primary.discount_amount, geminiCandidate.discount_amount, conflicts, notes, false),
    other_charges: reconcileField('other_charges', primary.other_charges, geminiCandidate.other_charges, conflicts, notes, false),
    total_amount: reconcileField('total_amount', primary.total_amount, geminiCandidate.total_amount, conflicts, notes, true),
    reverse_charge: reconcileField('reverse_charge', primary.reverse_charge, geminiCandidate.reverse_charge, conflicts, notes, false),
    line_items: primary.line_items.length > 0 ? primary.line_items : (geminiCandidate.line_items || []),
  };

  return { reconciled, conflicts, provenance_notes: notes };
};
