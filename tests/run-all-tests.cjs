const assert = require('assert');
const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
require(path.join(backendRoot, 'node_modules', 'dotenv')).config({
  path: path.join(backendRoot, '.env'),
});

const {
  computeGstinCheckDigit,
  validateIndianGstin,
  validateInvoiceExtraction,
} = require(path.join(backendRoot, 'dist', 'services', 'extraction', 'validationEngine'));
const {
  parseInvoiceDeterministically,
  normalizeDateString,
  parsePrintedAmount,
} = require(path.join(backendRoot, 'dist', 'services', 'extraction', 'deterministicParser'));
const {
  reconcileExtractions,
} = require(path.join(backendRoot, 'dist', 'services', 'extraction', 'reconciliationService'));
const {
  buildVersionedCacheKey,
  normalizeInvoiceNumber,
  sha256Hex,
} = require(path.join(backendRoot, 'dist', 'services', 'extraction', 'hashService'));
const {
  checkGeminiPermit,
} = require(path.join(backendRoot, 'dist', 'services', 'extraction', 'costControlService'));
const {
  isRedisEnabled,
  redisGetJson,
  redisAcquireLock,
} = require(path.join(backendRoot, 'dist', 'config', 'redis'));
const {
  runTieredExtractionPipeline,
} = require(path.join(backendRoot, 'dist', 'services', 'extraction', 'documentRouter'));
const { ai } = require(path.join(backendRoot, 'dist', 'config', 'ai'));

function buildSampleGstin(first14) {
  const check = computeGstinCheckDigit(first14);
  return `${first14}${check}`;
}

async function runTests() {
  // 1. GSTIN Validation & Checksum
  const validGstin1 = buildSampleGstin('27AABCU9603R1Z');
  const validGstin2 = buildSampleGstin('29ABCDE1234F1Z');
  assert.strictEqual(validateIndianGstin(validGstin1).status, 'valid', 'Computed GSTIN 1 must validate');
  assert.strictEqual(validateIndianGstin(validGstin2).status, 'valid', 'Computed GSTIN 2 must validate');
  assert.strictEqual(validateIndianGstin(null).status, 'null', 'Null GSTIN must remain null');

  const badCheck = validGstin1.slice(0, 14) + (validGstin1[14] === 'A' ? 'B' : 'A');
  assert.strictEqual(validateIndianGstin(badCheck).status, 'invalid', 'Corrupted check digit must fail');
  assert.strictEqual(validateIndianGstin(buildSampleGstin('00AABCU9603R1Z')).status, 'invalid', 'Invalid state 00 must fail');
  console.log('[PASS] Indian GSTIN checksum & state mapping tests');

  // 2. Date & Amount Parsing (including printed 0 vs null)
  assert.strictEqual(normalizeDateString('15-11-2026'), '2026-11-15');
  assert.strictEqual(normalizeDateString('05 Nov 2026'), '2026-11-05');
  assert.strictEqual(parsePrintedAmount('₹ 1,180.50'), 1180.5);
  assert.strictEqual(parsePrintedAmount('0.00'), 0);
  assert.strictEqual(parsePrintedAmount(''), null);
  console.log('[PASS] Deterministic date and amount normalization tests');

  // 3. Deterministic Parser + GST Tax Validation (Intra-state & Inter-state)
  const intraPages = [
    {
      page_number: 1,
      page_hash: 'h1',
      page_kind: 'digital',
      boundary_role: 'standalone',
      classification: { document_type: 'Invoice', confidence: 0.99, matched_rules: [] },
      source_engine: 'pymupdf',
      preprocessing_applied: [],
      text_blocks: [],
      avg_confidence: 1.0,
      full_text: [
        'TAX INVOICE',
        'Vendor: Apex Financial Services Pvt Ltd',
        `GSTIN: ${validGstin1}`,
        'Bill To: Beta Retail LLP',
        `Customer GSTIN: ${buildSampleGstin('27BBBBB1111B1Z')}`,
        'Invoice No: INV-2026/0091',
        'Invoice Date: 18-11-2026',
        'Due Date: 18-12-2026',
        'Taxable Value: 1000.00',
        'CGST 9%: 90.00',
        'SGST 9%: 90.00',
        'Grand Total: 1180.00',
      ].join('\n'),
    },
  ];
  const parsedIntra = parseInvoiceDeterministically({ pages: intraPages, source: 'pymupdf' });
  const valIntra = validateInvoiceExtraction(parsedIntra);
  assert.strictEqual(valIntra.passed, true, `Expected intra-state pass, got: ${JSON.stringify(valIntra.issues)}`);
  assert.strictEqual(valIntra.gst_mode, 'intra_state');
  assert.strictEqual(valIntra.expected_total, 1180);
  assert.strictEqual(parsedIntra.vendor_gstin.value, validGstin1);

  // Inter-state GST with Discount & Other Charges
  const interPages = [
    {
      ...intraPages[0],
      full_text: [
        'TAX INVOICE',
        'Supplier: CloudOps Solutions',
        `GSTIN: ${validGstin2}`,
        'Invoice No: CO-8842',
        'Invoice Date: 2026-11-20',
        'Taxable Amount: 2000.00',
        'IGST 18%: 360.00',
        'Other Charges: 50.00',
        'Discount: 100.00',
        'Grand Total: 2310.00',
      ].join('\n'),
    },
  ];
  const parsedInter = parseInvoiceDeterministically({ pages: interPages, source: 'pymupdf' });
  const valInter = validateInvoiceExtraction(parsedInter);
  assert.strictEqual(valInter.passed, true, `Expected inter-state pass, got: ${JSON.stringify(valInter.issues)}`);
  assert.strictEqual(valInter.gst_mode, 'inter_state');
  assert.strictEqual(valInter.expected_total, 2310);

  // Mismatched total must fail validation & trigger review
  const badTotalPages = [
    {
      ...intraPages[0],
      full_text: [
        'TAX INVOICE',
        'Supplier: Broken Math Ltd',
        `GSTIN: ${validGstin1}`,
        'Invoice No: ERR-01',
        'Invoice Date: 2026-11-20',
        'Taxable Amount: 1000.00',
        'CGST: 90.00',
        'SGST: 90.00',
        'Grand Total: 1500.00',
      ].join('\n'),
    },
  ];
  const parsedBad = parseInvoiceDeterministically({ pages: badTotalPages, source: 'pymupdf' });
  const valBad = validateInvoiceExtraction(parsedBad);
  assert.strictEqual(valBad.passed, false);
  assert.strictEqual(valBad.requires_review, true);
  assert(valBad.issues.some((i) => i.code === 'TOTAL_RECONCILIATION_MISMATCH'));
  console.log('[PASS] Deterministic parser & Layer A-D GST validation tests');

  // 4. Two-Model Reconciliation Rules
  const geminiCandidate = {
    total_amount: {
      value: 1999.0, // disagrees with parsedIntra 1180.00
      raw_text: '1999.00',
      source: 'gemini',
      page: 1,
      bbox: null,
      confidence: 0.9,
      validation: 'skipped',
      validation_errors: [],
    },
    invoice_number: {
      value: 'INV-2026/0091', // matches!
      raw_text: 'INV-2026/0091',
      source: 'gemini',
      page: 1,
      bbox: null,
      confidence: 0.99,
      validation: 'skipped',
      validation_errors: [],
    },
  };
  const rec = reconcileExtractions(parsedIntra, geminiCandidate);
  assert.strictEqual(rec.reconciled.invoice_number.source, 'reconciled');
  assert.strictEqual(rec.conflicts.length, 1);
  assert.strictEqual(rec.conflicts[0].field, 'total_amount');
  assert.strictEqual(rec.reconciled.total_amount.validation, 'failed');
  console.log('[PASS] Two-model reconciliation conflict & agreement rules');

  // 5. Hashing, Versioned Cache Key & Privacy Guards
  const k1 = buildVersionedCacheKey({ orgId: 'org1', contentHash: sha256Hex('abc'), documentType: 'Invoice' });
  assert(k1.includes('gst-schema-v1') && k1.includes('gemini-prompt-v1'));
  assert.strictEqual(normalizeInvoiceNumber('#inv-2026/01'), 'INV202601');

  const prevSens = process.env.GEMINI_ALLOW_SENSITIVE_DOCUMENTS;
  process.env.GEMINI_ALLOW_SENSITIVE_DOCUMENTS = 'false';
  const permit = await checkGeminiPermit({ orgId: 'org1', containsSensitiveInvoiceData: true });
  assert.strictEqual(permit.allowed, false);
  process.env.GEMINI_ALLOW_SENSITIVE_DOCUMENTS = prevSens ?? 'true';
  console.log('[PASS] Versioned cache keys & Gemini free-tier privacy guards');

  // 5b. Redis graceful degradation when disabled
  const prevRedisEnabled = process.env.REDIS_ENABLED;
  const prevRedisUrl = process.env.REDIS_URL;
  const prevUpstashUrl = process.env.UPSTASH_REDIS_REST_URL;
  const prevUpstashTok = process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.REDIS_ENABLED;
  delete process.env.REDIS_URL;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  try {
    assert.strictEqual(isRedisEnabled(), false);
    assert.strictEqual(await redisGetJson('ocr:file:missing'), null);
    assert.strictEqual(await redisAcquireLock('ocr:lock:missing', 10), true);
  } finally {
    if (prevRedisEnabled !== undefined) process.env.REDIS_ENABLED = prevRedisEnabled;
    if (prevRedisUrl !== undefined) process.env.REDIS_URL = prevRedisUrl;
    if (prevUpstashUrl !== undefined) process.env.UPSTASH_REDIS_REST_URL = prevUpstashUrl;
    if (prevUpstashTok !== undefined) process.env.UPSTASH_REDIS_REST_TOKEN = prevUpstashTok;
  }
  console.log('[PASS] Redis/Upstash client degrades cleanly to Postgres when disabled');

  // 6. Bidirectional Failover Test (OCR down -> Gemini failover, & dual-outage safe fallback)
  const prevOcrUrl = process.env.OCR_SERVICE_URL;
  const prevCache = process.env.OCR_CACHE_ENABLED;
  const prevGemEnabled = process.env.GEMINI_ENABLED;
  process.env.OCR_SERVICE_URL = 'http://127.0.0.1:59999'; // unreachable port
  process.env.OCR_CACHE_ENABLED = 'false';

  const origGenContent = ai.models.generateContent.bind(ai.models);
  ai.models.generateContent = async () => ({
    text: JSON.stringify({
      invoice_number: 'FAILOVER-001',
      vendor_name: 'Resilient Cloud Co',
      vendor_gstin: validGstin1,
      invoice_date: '2026-12-01',
      taxable_amount: 1000,
      cgst_amount: 90,
      sgst_amount: 90,
      total_amount: 1180,
      confidence_self_reported: 0.96,
    }),
  });

  try {
    process.env.GEMINI_ENABLED = 'true';
    process.env.GEMINI_ALLOW_SENSITIVE_DOCUMENTS = 'true';
    const gemFailoverRes = await runTieredExtractionPipeline({
      orgId: '00000000-0000-0000-0000-000000000001',
      documentId: 'FAILOVER-TEST-1',
      fileHash: sha256Hex('failover-test-1'),
      buffer: Buffer.from('fake-image-bytes'),
      filename: 'test.png',
      mimeType: 'image/png',
      isInvoiceFlow: true,
    });
    assert.strictEqual(gemFailoverRes.route_taken, 'ROUTE_E_GEMINI_FAILOVER');
    assert.strictEqual(gemFailoverRes.gemini_called, true);
    assert.strictEqual(gemFailoverRes.invoice_payload.invoice_number.value, 'FAILOVER-001');
    assert.strictEqual(gemFailoverRes.validation_report.passed, true);

    process.env.GEMINI_ENABLED = 'false';
    const dualOutageRes = await runTieredExtractionPipeline({
      orgId: '00000000-0000-0000-0000-000000000001',
      documentId: 'FAILOVER-TEST-2',
      fileHash: sha256Hex('failover-test-2'),
      buffer: Buffer.from('fake-image-bytes'),
      filename: 'test.png',
      mimeType: 'image/png',
      isInvoiceFlow: true,
    });
    assert.strictEqual(dualOutageRes.route_taken, 'MANUAL_FALLBACK');
    assert.strictEqual(dualOutageRes.final_status, 'REVIEW_REQUIRED');
    assert.strictEqual(dualOutageRes.gemini_called, false);
    assert.strictEqual(dualOutageRes.invoice_payload.total_amount.value, null);
    console.log('[PASS] Bidirectional failover (OCR down -> Gemini failover & dual-outage safe fallback)');
  } finally {
    ai.models.generateContent = origGenContent;
    if (prevOcrUrl !== undefined) process.env.OCR_SERVICE_URL = prevOcrUrl;
    if (prevCache !== undefined) process.env.OCR_CACHE_ENABLED = prevCache;
    if (prevGemEnabled !== undefined) process.env.GEMINI_ENABLED = prevGemEnabled;
    process.env.GEMINI_ALLOW_SENSITIVE_DOCUMENTS = prevSens ?? 'true';
  }

  console.log('\nALL NODE EXTRACTION UNIT & VALIDATION TESTS PASSED.');
}

runTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('NODE TESTS FAILED:', err);
    process.exit(1);
  });
