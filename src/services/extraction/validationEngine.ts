import {
  ExtractedField,
  InvoiceLineItemExtracted,
  NormalizedInvoicePayload,
  ValidationIssue,
  ValidationReport,
} from '../../types/extraction';

/** Official Indian GST State / UT Code Mapping */
export const INDIAN_GST_STATE_CODES: Record<string, string> = {
  '01': 'Jammu and Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
  '97': 'Other Territory',
  '99': 'Centre Jurisdiction',
};

const GSTIN_CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const STANDARD_GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
// UN / Embassy UIN or special non-resident OIDAR / TDS formats may differ from standard 14th='Z'
const SPECIAL_GSTIN_REGEX = /^[0-9]{2}[0-9A-Z]{10}[1-9A-Z]{1}[A-Z0-9]{2}$/;
const PAN_4TH_CHAR_VALID = new Set(['C', 'P', 'H', 'F', 'A', 'T', 'B', 'L', 'J', 'G']);

export interface GstinValidationResult {
  status: 'null' | 'valid' | 'special_valid' | 'invalid';
  normalized: string | null;
  stateCode: string | null;
  stateName: string | null;
  errors: string[];
}

/**
 * Computes the official GSTN mod-36 check character over the first 14 GSTIN characters.
 */
export const computeGstinCheckDigit = (first14Chars: string): string | null => {
  if (!first14Chars || first14Chars.length !== 14) return null;
  let factor = 1;
  let sum = 0;

  for (let i = 0; i < 14; i++) {
    const codePoint = GSTIN_CHARSET.indexOf(first14Chars[i]);
    if (codePoint === -1) return null;

    const product = codePoint * factor;
    const digit = Math.floor(product / 36) + (product % 36);
    sum += digit;
    factor = factor === 2 ? 1 : 2;
  }

  const remainder = sum % 36;
  const checkCodePoint = (36 - remainder) % 36;
  return GSTIN_CHARSET[checkCodePoint] || null;
};

export const validateIndianGstin = (rawGstin: string | null | undefined): GstinValidationResult => {
  if (rawGstin === null || rawGstin === undefined || String(rawGstin).trim() === '') {
    return { status: 'null', normalized: null, stateCode: null, stateName: null, errors: [] };
  }

  const cleaned = String(rawGstin).toUpperCase().replace(/[^0-9A-Z]/g, '');
  const errors: string[] = [];

  if (cleaned.length !== 15) {
    errors.push(`GSTIN must be 15 characters (found ${cleaned.length})`);
    return { status: 'invalid', normalized: cleaned, stateCode: null, stateName: null, errors };
  }

  const stateCode = cleaned.slice(0, 2);
  const stateName = INDIAN_GST_STATE_CODES[stateCode] || null;
  if (!stateName) {
    errors.push(`Unrecognized GST state code "${stateCode}"`);
  }

  const isStandard = STANDARD_GSTIN_REGEX.test(cleaned);
  const isSpecial = !isStandard && SPECIAL_GSTIN_REGEX.test(cleaned);

  if (!isStandard && !isSpecial) {
    errors.push('GSTIN does not match standard or special structural format');
    return { status: 'invalid', normalized: cleaned, stateCode, stateName, errors };
  }

  if (isStandard) {
    const panHolderType = cleaned[5]; // 4th char of embedded 10-char PAN (index 2..11)
    if (!PAN_4TH_CHAR_VALID.has(panHolderType)) {
      errors.push(`PAN entity code "${panHolderType}" is unusual`);
    }
  }

  const expectedCheck = computeGstinCheckDigit(cleaned.slice(0, 14));
  const actualCheck = cleaned[14];
  if (!expectedCheck || expectedCheck !== actualCheck) {
    errors.push(`GSTIN checksum mismatch (expected "${expectedCheck || '?'}", got "${actualCheck}")`);
    return { status: 'invalid', normalized: cleaned, stateCode, stateName, errors };
  }

  if (errors.length > 0 && !stateName) {
    return { status: 'invalid', normalized: cleaned, stateCode, stateName, errors };
  }

  return {
    status: isSpecial ? 'special_valid' : 'valid',
    normalized: cleaned,
    stateCode,
    stateName,
    errors,
  };
};

/**
 * Decimal-safe arithmetic helper converting numeric amounts to integer minor units (1/100ths).
 */
export const toMinorUnits = (val: number | null | undefined): number => {
  if (val === null || val === undefined || !Number.isFinite(val)) return 0;
  return Math.round(val * 100);
};

export const fromMinorUnits = (minor: number): number => Number((minor / 100).toFixed(2));

const getToleranceMinor = (currency: string | null | undefined): number => {
  const configured = Number(process.env.INVOICE_ROUNDING_TOLERANCE || '1.00');
  const safeBase = Number.isFinite(configured) && configured >= 0 ? configured : 1.0;
  const upper = (currency || 'INR').toUpperCase();
  if (upper === 'INR') return Math.round(safeBase * 100); // default ₹1.00 rounding allowance
  return Math.round(Math.min(safeBase, 0.5) * 100);
};

const markField = <T>(
  field: ExtractedField<T>,
  status: ExtractedField<T>['validation'],
  err?: string
): void => {
  field.validation = status;
  if (err && !field.validation_errors.includes(err)) {
    field.validation_errors.push(err);
  }
};

export const validateInvoiceExtraction = (
  payload: NormalizedInvoicePayload
): ValidationReport => {
  const issues: ValidationIssue[] = [];
  const currency = payload.currency.value || 'INR';

  // Layer B: Core Field Presence & Date Sanity
  if (!payload.invoice_number.value) {
    markField(payload.invoice_number, 'failed', 'Missing invoice number');
    issues.push({
      layer: 'field',
      field: 'invoice_number',
      severity: 'error',
      code: 'MISSING_INVOICE_NUMBER',
      message: 'Invoice number could not be extracted reliably.',
    });
  } else {
    markField(payload.invoice_number, 'passed');
  }

  if (!payload.vendor_name.value) {
    markField(payload.vendor_name, 'failed', 'Missing vendor name');
    issues.push({
      layer: 'field',
      field: 'vendor_name',
      severity: 'error',
      code: 'MISSING_VENDOR_NAME',
      message: 'Vendor / supplier name is missing.',
    });
  } else {
    markField(payload.vendor_name, 'passed');
  }

  if (!payload.invoice_date.value) {
    markField(payload.invoice_date, 'warning', 'Missing invoice date');
    issues.push({
      layer: 'field',
      field: 'invoice_date',
      severity: 'warning',
      code: 'MISSING_INVOICE_DATE',
      message: 'Invoice date was not detected.',
    });
  } else {
    markField(payload.invoice_date, 'passed');
  }

  if (payload.invoice_date.value && payload.due_date.value && payload.due_date.value < payload.invoice_date.value) {
    markField(payload.due_date, 'warning', 'Due date precedes invoice date');
    issues.push({
      layer: 'field',
      field: 'due_date',
      severity: 'warning',
      code: 'DUE_BEFORE_INVOICE_DATE',
      message: `Due date (${payload.due_date.value}) is earlier than invoice date (${payload.invoice_date.value}).`,
    });
  } else if (payload.due_date.value) {
    markField(payload.due_date, 'passed');
  }

  // Note: 0 printed total is preserved as 0, while null means absent
  if (payload.total_amount.value === null) {
    markField(payload.total_amount, 'failed', 'Missing grand total amount');
    issues.push({
      layer: 'field',
      field: 'total_amount',
      severity: 'error',
      code: 'MISSING_TOTAL_AMOUNT',
      message: 'Total invoice amount is missing.',
    });
  } else if (payload.total_amount.value < 0) {
    markField(payload.total_amount, 'failed', 'Negative grand total amount');
    issues.push({
      layer: 'field',
      field: 'total_amount',
      severity: 'error',
      code: 'NEGATIVE_TOTAL',
      message: 'Grand total cannot be negative on a standard tax invoice.',
    });
  } else {
    markField(payload.total_amount, 'passed');
  }

  // Layer C: GSTIN Checks (Vendor + Customer)
  const vendorGstinCheck = validateIndianGstin(payload.vendor_gstin.value);
  if (vendorGstinCheck.status === 'invalid') {
    markField(payload.vendor_gstin, 'failed', vendorGstinCheck.errors.join('; '));
    issues.push({
      layer: 'gstin',
      field: 'vendor_gstin',
      severity: 'error',
      code: 'INVALID_VENDOR_GSTIN',
      message: vendorGstinCheck.errors.join('; '),
    });
  } else if (vendorGstinCheck.status === 'valid' || vendorGstinCheck.status === 'special_valid') {
    payload.vendor_gstin.value = vendorGstinCheck.normalized;
    markField(payload.vendor_gstin, 'passed');
  } else {
    markField(payload.vendor_gstin, 'skipped');
  }

  const custGstinCheck = validateIndianGstin(payload.customer_gstin.value);
  if (custGstinCheck.status === 'invalid') {
    markField(payload.customer_gstin, 'warning', custGstinCheck.errors.join('; '));
    issues.push({
      layer: 'gstin',
      field: 'customer_gstin',
      severity: 'warning',
      code: 'INVALID_CUSTOMER_GSTIN',
      message: custGstinCheck.errors.join('; '),
    });
  } else if (custGstinCheck.status === 'valid' || custGstinCheck.status === 'special_valid') {
    payload.customer_gstin.value = custGstinCheck.normalized;
    markField(payload.customer_gstin, 'passed');
  } else {
    markField(payload.customer_gstin, 'skipped');
  }

  // Layer D: Decimal-Safe GST & Total Calculation
  const cgst = toMinorUnits(payload.cgst_amount.value);
  const sgst = toMinorUnits(payload.sgst_amount.value);
  const igst = toMinorUnits(payload.igst_amount.value);
  const cess = toMinorUnits(payload.cess_amount.value);
  const discount = toMinorUnits(payload.discount_amount.value);
  const other = toMinorUnits(payload.other_charges.value);
  const taxable = payload.taxable_amount.value !== null ? toMinorUnits(payload.taxable_amount.value) : null;
  const printedTotal = payload.total_amount.value !== null ? toMinorUnits(payload.total_amount.value) : null;

  let gstMode: ValidationReport['gst_mode'] = 'unknown';
  const hasIntra = cgst > 0 || sgst > 0;
  const hasInter = igst > 0;
  if (hasIntra && hasInter) {
    gstMode = 'mixed';
    issues.push({
      layer: 'tax_math',
      field: 'igst_amount',
      severity: 'warning',
      code: 'MIXED_INTRA_AND_INTER_GST',
      message: 'Both CGST/SGST and IGST are non-zero on the same invoice; verify multi-supply billing.',
    });
  } else if (hasIntra) {
    gstMode = 'intra_state';
    if (cgst !== sgst && Math.abs(cgst - sgst) > 1) {
      issues.push({
        layer: 'tax_math',
        field: 'sgst_amount',
        severity: 'error',
        code: 'CGST_SGST_MISMATCH',
        message: `CGST (${fromMinorUnits(cgst)}) does not equal SGST (${fromMinorUnits(sgst)}).`,
      });
      markField(payload.cgst_amount, 'failed', 'CGST/SGST imbalance');
      markField(payload.sgst_amount, 'failed', 'CGST/SGST imbalance');
    } else {
      markField(payload.cgst_amount, 'passed');
      markField(payload.sgst_amount, 'passed');
    }
  } else if (hasInter) {
    gstMode = 'inter_state';
    markField(payload.igst_amount, 'passed');
  } else if (taxable !== null && printedTotal !== null && taxable === printedTotal) {
    gstMode = 'exempt_or_zero';
  }

  // Cross-check supplier & customer state codes vs IGST / CGST+SGST when both GSTINs are valid
  if (
    vendorGstinCheck.stateCode &&
    custGstinCheck.stateCode &&
    (hasIntra || hasInter) &&
    !hasIntra !== !hasInter
  ) {
    const sameState = vendorGstinCheck.stateCode === custGstinCheck.stateCode;
    if (sameState && hasInter) {
      issues.push({
        layer: 'tax_math',
        field: 'igst_amount',
        severity: 'warning',
        code: 'STATE_TAX_MODE_NOTE',
        message: 'Vendor and Customer state codes match while IGST is charged (verify SEZ/Place of Supply).',
      });
    } else if (!sameState && hasIntra) {
      issues.push({
        layer: 'tax_math',
        field: 'cgst_amount',
        severity: 'warning',
        code: 'STATE_TAX_MODE_NOTE',
        message: 'Vendor and Customer state codes differ while CGST/SGST is charged (verify Place of Supply).',
      });
    }
  }

  // Validate line items sum if line items exist
  if (payload.line_items.length > 0) {
    validateLineItems(payload.line_items, taxable, printedTotal, getToleranceMinor(currency), issues);
  }

  // Validate invoice total = taxable + cgst + sgst + igst + cess + other - discount
  let expectedTotalMinor: number | null = null;
  let totalDiffMinor: number | null = null;
  const toleranceMinor = getToleranceMinor(currency);

  if (taxable !== null) {
    expectedTotalMinor = taxable + cgst + sgst + igst + cess + other - discount;
    if (printedTotal !== null) {
      totalDiffMinor = printedTotal - expectedTotalMinor;
      if (Math.abs(totalDiffMinor) > toleranceMinor) {
        markField(
          payload.total_amount,
          'failed',
          `Printed total (${fromMinorUnits(printedTotal)}) differs from calculated total (${fromMinorUnits(expectedTotalMinor)}) by ${fromMinorUnits(Math.abs(totalDiffMinor))}`
        );
        issues.push({
          layer: 'tax_math',
          field: 'total_amount',
          severity: 'error',
          code: 'TOTAL_RECONCILIATION_MISMATCH',
          message: `Calculated total ${fromMinorUnits(expectedTotalMinor)} ${currency} != printed ${fromMinorUnits(printedTotal)} ${currency}.`,
        });
      }
    }
  }

  const hasErrors = issues.some((i) => i.severity === 'error');
  const hasCriticalConflict = [
    payload.invoice_number,
    payload.vendor_name,
    payload.vendor_gstin,
    payload.total_amount,
  ].some((f) => f.validation === 'failed');

  return {
    passed: !hasErrors && !hasCriticalConflict,
    requires_review: hasErrors || hasCriticalConflict || issues.some((i) => i.severity === 'warning'),
    expected_total: expectedTotalMinor !== null ? fromMinorUnits(expectedTotalMinor) : null,
    printed_total: printedTotal !== null ? fromMinorUnits(printedTotal) : null,
    total_difference: totalDiffMinor !== null ? fromMinorUnits(totalDiffMinor) : null,
    gst_mode: gstMode,
    issues,
  };
};

function validateLineItems(
  items: InvoiceLineItemExtracted[],
  taxableMinor: number | null,
  printedTotalMinor: number | null,
  toleranceMinor: number,
  issues: ValidationIssue[]
): void {
  let sumTaxable = 0;
  let sumTotal = 0;
  let hasLineTotals = false;

  for (const item of items) {
    if (item.quantity !== null && item.unit_price !== null && item.taxable_value !== null) {
      const calcBase = Math.round(item.quantity * item.unit_price * 100) - toMinorUnits(item.discount_amount);
      const actualBase = toMinorUnits(item.taxable_value);
      if (Math.abs(calcBase - actualBase) > Math.max(toleranceMinor, 200)) {
        issues.push({
          layer: 'tax_math',
          field: `line_items[${item.line_number - 1}]`,
          severity: 'warning',
          code: 'LINE_ITEM_MATH_MISMATCH',
          message: `Line ${item.line_number} qty*price (${fromMinorUnits(calcBase)}) differs from line taxable (${item.taxable_value}).`,
        });
      }
    }

    if (item.taxable_value !== null) sumTaxable += toMinorUnits(item.taxable_value);
    if (item.line_total !== null) {
      hasLineTotals = true;
      sumTotal += toMinorUnits(item.line_total);
    }
  }

  if (taxableMinor !== null && sumTaxable > 0 && Math.abs(sumTaxable - taxableMinor) > toleranceMinor * Math.max(1, items.length)) {
    issues.push({
      layer: 'tax_math',
      field: 'line_items',
      severity: 'warning',
      code: 'LINE_ITEMS_TAXABLE_SUM_DIFF',
      message: `Sum of line-item taxable values (${fromMinorUnits(sumTaxable)}) differs from invoice taxable amount (${fromMinorUnits(taxableMinor)}).`,
    });
  } else if (!taxableMinor && hasLineTotals && printedTotalMinor !== null && Math.abs(sumTotal - printedTotalMinor) > toleranceMinor * Math.max(1, items.length)) {
    issues.push({
      layer: 'tax_math',
      field: 'line_items',
      severity: 'warning',
      code: 'LINE_ITEMS_TOTAL_SUM_DIFF',
      message: `Sum of line totals (${fromMinorUnits(sumTotal)}) differs from invoice total (${fromMinorUnits(printedTotalMinor)}).`,
    });
  }
}
