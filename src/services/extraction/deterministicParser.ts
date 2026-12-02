import {
  ExtractedField,
  ExtractionSource,
  InvoiceLineItemExtracted,
  NormalizedInvoicePayload,
  OcrPagePayload,
  OcrTextBlock,
} from '../../types/extraction';

const GSTIN_GLOBAL_REGEX = /\b([0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z])\b/g;

const MONTHS: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

export const normalizeDateString = (raw: string | null | undefined): string | null => {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/,/g, ' ');

  // YYYY-MM-DD or YYYY/MM/DD
  const isoMatch = cleaned.match(/\b((?:19|20)\d{2})[-/](0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])\b/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2].padStart(2, '0')}-${isoMatch[3].padStart(2, '0')}`;
  }

  // DD/MM/YYYY or DD-MM-YYYY (Indian convention default)
  const dmyMatch = cleaned.match(/\b(0?[1-9]|[12]\d|3[01])[-/.](0?[1-9]|1[0-2])[-/.]((?:19|20)\d{2})\b/);
  if (dmyMatch) {
    return `${dmyMatch[3]}-${dmyMatch[2].padStart(2, '0')}-${dmyMatch[1].padStart(2, '0')}`;
  }

  // DD Mon YYYY or DD-Mon-YYYY
  const textDmy = cleaned.match(/\b(0?[1-9]|[12]\d|3[01])[\s\-]+([A-Za-z]{3,9})[\s\-]+((?:19|20)\d{2})\b/);
  if (textDmy) {
    const mon = MONTHS[textDmy[2].toLowerCase()];
    if (mon) {
      return `${textDmy[3]}-${String(mon).padStart(2, '0')}-${textDmy[1].padStart(2, '0')}`;
    }
  }

  // Mon DD YYYY
  const textMdy = cleaned.match(/\b([A-Za-z]{3,9})[\s\-]+(0?[1-9]|[12]\d|3[01])[\s,]+((?:19|20)\d{2})\b/);
  if (textMdy) {
    const mon = MONTHS[textMdy[1].toLowerCase()];
    if (mon) {
      return `${textMdy[3]}-${String(mon).padStart(2, '0')}-${textMdy[2].padStart(2, '0')}`;
    }
  }

  return null;
};

export const parsePrintedAmount = (raw: string | null | undefined): number | null => {
  if (raw === null || raw === undefined) return null;
  const str = String(raw).trim();
  if (!str) return null;

  const cleaned = str
    .replace(/[₹$€£,\s]/g, '')
    .replace(/(?:INR|USD|EUR|GBP|Rs\.?)/gi, '')
    .trim();

  if (!/^-?\d+(?:\.\d{1,4})?$/.test(cleaned)) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? Number(num.toFixed(2)) : null;
};

const makeField = <T>(
  value: T | null,
  rawText: string | null,
  source: ExtractionSource,
  page: number | null,
  bbox: [number, number, number, number] | null,
  confidence: number | null,
  engineVersion?: string
): ExtractedField<T> => ({
  value,
  raw_text: rawText,
  source,
  page,
  bbox,
  confidence,
  validation: 'skipped',
  validation_errors: [],
  engine_version: engineVersion,
  schema_version: 'gst-schema-v1',
});

const findBlockEvidence = (
  pages: OcrPagePayload[],
  needle: string | null
): { page: number | null; bbox: [number, number, number, number] | null; confidence: number | null } => {
  if (!needle) return { page: null, bbox: null, confidence: null };
  const lowerNeedle = needle.trim().toLowerCase();
  for (const page of pages) {
    for (const blk of page.text_blocks || []) {
      if (blk.text && blk.text.toLowerCase().includes(lowerNeedle)) {
        return {
          page: page.page_number,
          bbox: blk.bbox || null,
          confidence: blk.confidence ?? page.avg_confidence ?? null,
        };
      }
    }
  }
  return {
    page: pages[0]?.page_number ?? null,
    bbox: null,
    confidence: pages[0]?.avg_confidence ?? null,
  };
};

const extractFirstMatch = (
  text: string,
  patterns: RegExp[]
): { value: string; rawText: string } | null => {
  for (const regex of patterns) {
    const m = text.match(regex);
    if (m && m[1]) {
      const val = m[1].trim().replace(/[,;:\s]+$/, '');
      if (val) return { value: val, rawText: m[0].trim() };
    }
  }
  return null;
};

const extractAmountByLabels = (
  lines: string[],
  patterns: RegExp[]
): { value: number; rawText: string } | null => {
  for (const line of lines) {
    for (const pat of patterns) {
      const m = line.match(pat);
      if (m && m[1]) {
        const parsed = parsePrintedAmount(m[1]);
        if (parsed !== null) {
          return { value: parsed, rawText: m[0].trim() };
        }
      }
    }
  }
  return null;
};

export const detectCurrency = (text: string): string => {
  if (/₹|\bINR\b|\bRs\.?\b|\bCGST\b|\bSGST\b|\bIGST\b|\bGSTIN\b/i.test(text)) return 'INR';
  if (/\$\s*\d|\bUSD\b/i.test(text)) return 'USD';
  if (/€|\bEUR\b/i.test(text)) return 'EUR';
  if (/£|\bGBP\b/i.test(text)) return 'GBP';
  return 'INR';
};

const extractLineItemsFromLines = (
  lines: string[],
  pages: OcrPagePayload[]
): InvoiceLineItemExtracted[] => {
  const items: InvoiceLineItemExtracted[] = [];
  // Matches tabular rows like: "1  Cloud Hosting Services  998315  2  5000.00  10000.00"
  const rowRegex =
    /^(?:(\d{1,3})[.)]?\s+)?([A-Za-z][A-Za-z0-9\s\-/&(),.]{2,60}?)\s+(?:(\d{4,8})\s+)?(\d+(?:\.\d{1,3})?)\s+(?:[₹$]?\s*)?([\d,]+(?:\.\d{1,2})?)\s+(?:(\d{1,2}(?:\.\d+)?%)\s+)?(?:[₹$]?\s*)?([\d,]+(?:\.\d{1,2}))$/;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(?:sl|sr|item|description|total|subtotal|cgst|sgst|igst|grand\s+total)/i.test(trimmed)) {
      continue;
    }
    const m = trimmed.match(rowRegex);
    if (!m) continue;

    const desc = m[2].trim();
    if (/^(?:cgst|sgst|igst|cess|total|subtotal|taxable|discount|round)/i.test(desc)) continue;

    const qty = parsePrintedAmount(m[4]);
    const unitPrice = parsePrintedAmount(m[5]);
    const gstRate = m[6] ? parsePrintedAmount(m[6].replace('%', '')) : null;
    const lineTotal = parsePrintedAmount(m[7]);
    const ev = findBlockEvidence(pages, desc);

    items.push({
      line_number: items.length + 1,
      description: desc,
      hsn_sac: m[3] || null,
      quantity: qty,
      unit_price: unitPrice,
      discount_amount: null,
      taxable_value: qty !== null && unitPrice !== null ? Number((qty * unitPrice).toFixed(2)) : null,
      gst_rate: gstRate,
      cgst_amount: null,
      sgst_amount: null,
      igst_amount: null,
      cess_amount: null,
      line_total: lineTotal,
      raw_text: trimmed,
      page: ev.page,
      bbox: ev.bbox,
    });
  }

  return items;
};

export const parseInvoiceDeterministically = (params: {
  pages: OcrPagePayload[];
  source: 'pymupdf' | 'paddleocr';
  engineVersion?: string;
}): NormalizedInvoicePayload => {
  const { pages, source, engineVersion } = params;
  const fullText = pages.map((p) => p.full_text || '').join('\n');
  const lines = fullText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // 1. Invoice Number
  const invMatch = extractFirstMatch(fullText, [
    /(?:tax\s+invoice\s*(?:no|number|#)|invoice\s*(?:no|number|#)|inv\s*(?:no|#))[:\s\-]*([A-Z0-9][A-Z0-9\-\/]{1,30})/i,
    /(?:bill\s*(?:no|number|#))[:\s\-]*([A-Z0-9][A-Z0-9\-\/]{1,30})/i,
  ]);
  const invEv = findBlockEvidence(pages, invMatch?.value || null);

  // 2. GSTINs (Supplier vs Customer using context proximity)
  const gstinsFound = Array.from(fullText.toUpperCase().matchAll(GSTIN_GLOBAL_REGEX)).map((m) => m[1]);
  const uniqueGstins = Array.from(new Set(gstinsFound));

  let vendorGstinRaw: string | null = null;
  let customerGstinRaw: string | null = null;

  const billToIdx = fullText.search(/\b(?:bill\s*to|buyer|customer|ship\s*to|recipient)\b/i);
  for (const g of uniqueGstins) {
    const pos = fullText.toUpperCase().indexOf(g);
    const snippet = fullText.slice(Math.max(0, pos - 60), pos).toLowerCase();
    if (/(?:buyer|customer|recipient|bill\s*to|ship\s*to|consignee)/.test(snippet) && !customerGstinRaw) {
      customerGstinRaw = g;
    } else if (!vendorGstinRaw && (billToIdx === -1 || pos < billToIdx + 30)) {
      vendorGstinRaw = g;
    } else if (!customerGstinRaw) {
      customerGstinRaw = g;
    }
  }

  const vendorGstinEv = findBlockEvidence(pages, vendorGstinRaw);
  const custGstinEv = findBlockEvidence(pages, customerGstinRaw);

  // 3. Vendor Name (explicit label OR clean top organization line before GSTIN / Invoice header)
  let vendorNameMatch = extractFirstMatch(fullText, [
    /(?:supplier|vendor|seller|issued\s+by|from)\s*(?:name)?[:\s\-]+([A-Za-z0-9&.,'\-\s]{3,70})/i,
  ]);
  if (!vendorNameMatch && lines.length > 0) {
    const candidate = lines.find(
      (l) =>
        l.length >= 3 &&
        l.length <= 75 &&
        !/^(?:tax\s+invoice|invoice|original|duplicate|page\s+\d|gstin|bill\s+to|ship\s+to|date|sl\.?\s*no)/i.test(l) &&
        !/^\d+$/.test(l)
    );
    if (candidate) {
      vendorNameMatch = { value: candidate.replace(/\s{2,}/g, ' ').trim(), rawText: candidate };
    }
  }
  const vendorEv = findBlockEvidence(pages, vendorNameMatch?.value || null);

  // 4. Customer Name
  const customerNameMatch = extractFirstMatch(fullText, [
    /(?:bill\s*to|buyer|customer\s*name|billed\s*to)[:\s\-\n]+([A-Za-z0-9&.,'\-\s]{3,70})/i,
  ]);
  const customerEv = findBlockEvidence(pages, customerNameMatch?.value || null);

  // 5. Invoice Date & Due Date
  const invDateMatch = extractFirstMatch(fullText, [
    /(?:invoice\s*date|inv\.?\s*date|dated|bill\s*date)[:\s\-]*([0-9A-Za-z\-/,\s]{6,22})/i,
  ]);
  const normalizedInvDate = normalizeDateString(invDateMatch?.value);
  const invDateEv = findBlockEvidence(pages, invDateMatch?.value || null);

  const dueDateMatch = extractFirstMatch(fullText, [
    /(?:due\s*date|payment\s*due|pay\s*by)[:\s\-]*([0-9A-Za-z\-/,\s]{6,22})/i,
  ]);
  const normalizedDueDate = normalizeDateString(dueDateMatch?.value);
  const dueDateEv = findBlockEvidence(pages, dueDateMatch?.value || null);

  // 6. Financial Amounts (preserves printed 0 as 0, missing as null)
  const taxableMatch = extractAmountByLabels(lines, [
    /(?:taxable\s*(?:value|amount|total)|sub\s*total|subtotal)[:\s\-]*(?:[₹$]|INR|Rs\.?)?\s*(-?[\d,]+(?:\.\d{1,2})?)/i,
  ]);
  const cgstMatch = extractAmountByLabels(lines, [
    /\bcgst\b(?:\s*@?\s*\d+(?:\.\d+)?%?)?[:\s\-]*(?:[₹$]|INR|Rs\.?)?\s*(-?[\d,]+(?:\.\d{1,2})?)/i,
  ]);
  const sgstMatch = extractAmountByLabels(lines, [
    /\b(?:sgst|utgst)\b(?:\s*@?\s*\d+(?:\.\d+)?%?)?[:\s\-]*(?:[₹$]|INR|Rs\.?)?\s*(-?[\d,]+(?:\.\d{1,2})?)/i,
  ]);
  const igstMatch = extractAmountByLabels(lines, [
    /\bigst\b(?:\s*@?\s*\d+(?:\.\d+)?%?)?[:\s\-]*(?:[₹$]|INR|Rs\.?)?\s*(-?[\d,]+(?:\.\d{1,2})?)/i,
  ]);
  const cessMatch = extractAmountByLabels(lines, [
    /\b(?:gst\s*)?cess\b(?:\s*@?\s*\d+(?:\.\d+)?%?)?[:\s\-]*(?:[₹$]|INR|Rs\.?)?\s*(-?[\d,]+(?:\.\d{1,2})?)/i,
  ]);
  const discountMatch = extractAmountByLabels(lines, [
    /\b(?:total\s*)?discount\b[:\s\-]*(?:[₹$]|INR|Rs\.?)?\s*(-?[\d,]+(?:\.\d{1,2})?)/i,
  ]);
  const otherChargesMatch = extractAmountByLabels(lines, [
    /\b(?:freight|shipping|packing|other\s*charges|round\s*off)\b[:\s\-]*(?:[₹$]|INR|Rs\.?)?\s*(-?[\d,]+(?:\.\d{1,2})?)/i,
  ]);
  const totalMatch = extractAmountByLabels(lines, [
    /(?:grand\s*total|total\s*invoice\s*(?:amount|value)|invoice\s*total|net\s*payable|amount\s*payable|total\s*amount)[:\s\-]*(?:[₹$]|INR|Rs\.?)?\s*(-?[\d,]+(?:\.\d{1,2})?)/i,
    /\btotal\b[:\s\-]+(?:[₹$]|INR|Rs\.?)\s*(-?[\d,]+(?:\.\d{1,2})?)/i,
  ]);

  const reverseCharge = /\breverse\s*charge[:\s\-]*(?:yes|y|applicable)\b/i.test(fullText);
  const currency = detectCurrency(fullText);
  const lineItems = extractLineItemsFromLines(lines, pages);

  const amountField = (m: { value: number; rawText: string } | null) => {
    const ev = findBlockEvidence(pages, m?.rawText || null);
    return makeField<number>(
      m ? m.value : null,
      m ? m.rawText : null,
      source,
      m ? ev.page : null,
      m ? ev.bbox : null,
      m ? ev.confidence : null,
      engineVersion
    );
  };

  return {
    invoice_number: makeField(
      invMatch?.value || null,
      invMatch?.rawText || null,
      source,
      invMatch ? invEv.page : null,
      invMatch ? invEv.bbox : null,
      invMatch ? invEv.confidence : null,
      engineVersion
    ),
    vendor_name: makeField(
      vendorNameMatch?.value || null,
      vendorNameMatch?.rawText || null,
      source,
      vendorNameMatch ? vendorEv.page : null,
      vendorNameMatch ? vendorEv.bbox : null,
      vendorNameMatch ? vendorEv.confidence : null,
      engineVersion
    ),
    vendor_gstin: makeField(
      vendorGstinRaw,
      vendorGstinRaw,
      source,
      vendorGstinRaw ? vendorGstinEv.page : null,
      vendorGstinRaw ? vendorGstinEv.bbox : null,
      vendorGstinRaw ? vendorGstinEv.confidence : null,
      engineVersion
    ),
    customer_name: makeField(
      customerNameMatch?.value || null,
      customerNameMatch?.rawText || null,
      source,
      customerNameMatch ? customerEv.page : null,
      customerNameMatch ? customerEv.bbox : null,
      customerNameMatch ? customerEv.confidence : null,
      engineVersion
    ),
    customer_gstin: makeField(
      customerGstinRaw,
      customerGstinRaw,
      source,
      customerGstinRaw ? custGstinEv.page : null,
      customerGstinRaw ? custGstinEv.bbox : null,
      customerGstinRaw ? custGstinEv.confidence : null,
      engineVersion
    ),
    invoice_date: makeField(
      normalizedInvDate,
      invDateMatch?.rawText || null,
      source,
      normalizedInvDate ? invDateEv.page : null,
      normalizedInvDate ? invDateEv.bbox : null,
      normalizedInvDate ? invDateEv.confidence : null,
      engineVersion
    ),
    due_date: makeField(
      normalizedDueDate,
      dueDateMatch?.rawText || null,
      source,
      normalizedDueDate ? dueDateEv.page : null,
      normalizedDueDate ? dueDateEv.bbox : null,
      normalizedDueDate ? dueDateEv.confidence : null,
      engineVersion
    ),
    currency: makeField(currency, currency, source, 1, null, 1.0, engineVersion),
    taxable_amount: amountField(taxableMatch),
    cgst_amount: amountField(cgstMatch),
    sgst_amount: amountField(sgstMatch),
    igst_amount: amountField(igstMatch),
    cess_amount: amountField(cessMatch),
    discount_amount: amountField(discountMatch),
    other_charges: amountField(otherChargesMatch),
    total_amount: amountField(totalMatch),
    reverse_charge: makeField(reverseCharge, reverseCharge ? 'Reverse Charge: Yes' : null, source, 1, null, 1.0, engineVersion),
    line_items: lineItems,
  };
};
