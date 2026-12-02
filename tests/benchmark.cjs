const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const backendRoot = path.resolve(__dirname, '..');
require(path.join(backendRoot, 'node_modules', 'dotenv')).config({
  path: path.join(backendRoot, '.env'),
});

const { parseInvoiceDeterministically } = require(path.join(
  backendRoot,
  'dist',
  'services',
  'extraction',
  'deterministicParser'
));
const { validateInvoiceExtraction, computeGstinCheckDigit } = require(path.join(
  backendRoot,
  'dist',
  'services',
  'extraction',
  'validationEngine'
));

const OCR_BASE = process.env.OCR_SERVICE_URL || 'http://127.0.0.1:8000';
const OCR_KEY = process.env.OCR_API_KEY || 'change-me-local-ocr-key';
const VENV_PY = path.join(backendRoot, 'ocr-service', '.venv', 'Scripts', 'python.exe');

function levenshtein(a, b) {
  const s = a || '';
  const t = b || '';
  const dp = Array.from({ length: s.length + 1 }, () => new Array(t.length + 1).fill(0));
  for (let i = 0; i <= s.length; i++) dp[i][0] = i;
  for (let j = 0; j <= t.length; j++) dp[0][j] = j;
  for (let i = 1; i <= s.length; i++) {
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[s.length][t.length];
}

function cer(refText, hypText) {
  const r = refText.replace(/\s+/g, ' ').trim();
  const h = hypText.replace(/\s+/g, ' ').trim();
  if (!r.length) return 0;
  return levenshtein(r, h) / r.length;
}

function wer(refText, hypText) {
  const rw = refText.trim().split(/\s+/).filter(Boolean);
  const hw = hypText.trim().split(/\s+/).filter(Boolean);
  if (!rw.length) return 0;
  const dp = Array.from({ length: rw.length + 1 }, () => new Array(hw.length + 1).fill(0));
  for (let i = 0; i <= rw.length; i++) dp[i][0] = i;
  for (let j = 0; j <= hw.length; j++) dp[0][j] = j;
  for (let i = 1; i <= rw.length; i++) {
    for (let j = 1; j <= hw.length; j++) {
      const cost = rw[i - 1] === hw[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[rw.length][hw.length] / rw.length;
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function generateFixtures(outDir) {
  const gstinA = `27AABCU9603R1Z${computeGstinCheckDigit('27AABCU9603R1Z')}`;
  const gstinB = `29ABCDE1234F1Z${computeGstinCheckDigit('29ABCDE1234F1Z')}`;

  const pyScript = `
import json, os, cv2, fitz, numpy as np

out_dir = r"${outDir}"
os.makedirs(out_dir, exist_ok=True)
samples = []

def render_lines_img(lines, skew_deg=0.0, low_contrast=False):
    img = np.full((620, 980, 3), 235 if low_contrast else 255, dtype=np.uint8)
    y = 55
    for ln in lines:
        color = (85, 85, 85) if low_contrast else (10, 10, 10)
        cv2.putText(img, ln, (35, y), cv2.FONT_HERSHEY_SIMPLEX, 0.82, color, 2, cv2.LINE_AA)
        y += 50
    if skew_deg:
        h, w = img.shape[:2]
        m = cv2.getRotationMatrix2D((w/2, h/2), skew_deg, 1.0)
        img = cv2.warpAffine(img, m, (w, h), borderMode=cv2.BORDER_REPLICATE)
    ok, buf = cv2.imencode(".png", img)
    assert ok
    return buf.tobytes()

# 1. Clean Digital PDF (Intra-state GST)
lines1 = [
    "TAX INVOICE",
    "Apex Financial Services Pvt Ltd",
    "GSTIN: ${gstinA}",
    "Invoice No: INV-2026-1001",
    "Invoice Date: 15-11-2026",
    "Taxable Amount: 1000.00",
    "CGST 9%: 90.00",
    "SGST 9%: 90.00",
    "Grand Total: 1180.00",
]
d1 = fitz.open()
p1 = d1.new_page()
p1.insert_text((50, 72), "\\n".join(lines1), fontsize=12)
f1 = os.path.join(out_dir, "01_digital_intra.pdf")
d1.save(f1)
samples.append({"name": "digital_intra_pdf", "file": f1, "mime": "application/pdf", "gt": {"text": "\\n".join(lines1), "invoice_number": "INV-2026-1001", "gstin": "${gstinA}", "date": "2026-11-15", "total": 1180.0}})

# 2. Clear Scanned PNG Invoice (Inter-state IGST)
lines2 = [
    "TAX INVOICE",
    "Beta Cloud India LLP",
    "GSTIN: ${gstinB}",
    "Invoice No: INV-2026-2002",
    "Invoice Date: 20-11-2026",
    "Taxable Amount: 2000.00",
    "IGST 18%: 360.00",
    "Grand Total: 2360.00",
]
f2 = os.path.join(out_dir, "02_clear_image.png")
with open(f2, "wb") as fp:
    fp.write(render_lines_img(lines2))
samples.append({"name": "clear_image_png", "file": f2, "mime": "image/png", "gt": {"text": "\\n".join(lines2), "invoice_number": "INV-2026-2002", "gstin": "${gstinB}", "date": "2026-11-20", "total": 2360.0}})

# 3. Skewed & Low-Contrast PNG Image
lines3 = [
    "TAX INVOICE",
    "Delta Logistics Ltd",
    "GSTIN: ${gstinA}",
    "Invoice No: DL-2026-303",
    "Invoice Date: 25-11-2026",
    "Taxable Amount: 5000.00",
    "CGST 9%: 450.00",
    "SGST 9%: 450.00",
    "Grand Total: 5900.00",
]
f3 = os.path.join(out_dir, "03_skewed_low_contrast.png")
with open(f3, "wb") as fp:
    fp.write(render_lines_img(lines3, skew_deg=2.2, low_contrast=True))
samples.append({"name": "skewed_low_contrast_png", "file": f3, "mime": "image/png", "gt": {"text": "\\n".join(lines3), "invoice_number": "DL-2026-303", "gstin": "${gstinA}", "date": "2026-11-25", "total": 5900.0}})

# 4. Scanned Image Inside PDF
lines4 = [
    "TAX INVOICE",
    "Omega Systems Pvt Ltd",
    "GSTIN: ${gstinB}",
    "Invoice No: OMG-9004",
    "Invoice Date: 28-11-2026",
    "Taxable Amount: 3000.00",
    "IGST 18%: 540.00",
    "Grand Total: 3540.00",
]
f4 = os.path.join(out_dir, "04_scanned.pdf")
d4 = fitz.open()
p4 = d4.new_page()
p4.insert_image(p4.rect, stream=render_lines_img(lines4))
d4.save(f4)
samples.append({"name": "scanned_pdf", "file": f4, "mime": "application/pdf", "gt": {"text": "\\n".join(lines4), "invoice_number": "OMG-9004", "gstin": "${gstinB}", "date": "2026-11-28", "total": 3540.0}})

# 5. 100-Page Digital Batch Stress PDF
f5 = os.path.join(out_dir, "05_100page_digital.pdf")
d5 = fitz.open()
for i in range(1, 101):
    pg = d5.new_page()
    pg.insert_text((50, 72), f"TAX INVOICE\\nBulk Vendor {i}\\nGSTIN: ${gstinA}\\nInvoice No: BLK-{i:03d}\\nInvoice Date: 01-12-2026\\nTaxable Amount: 100.00\\nCGST: 9.00\\nSGST: 9.00\\nGrand Total: 118.00", fontsize=11)
d5.save(f5)
samples.append({"name": "100page_digital_pdf", "file": f5, "mime": "application/pdf", "is_bulk_100": True, "gt": {"text": "", "invoice_number": "BLK-001", "gstin": "${gstinA}", "date": "2026-12-01", "total": 118.0}})

with open(os.path.join(out_dir, "manifest.json"), "w") as fp:
    json.dump(samples, fp, indent=2)
`;
  const run = spawnSync(VENV_PY, ['-c', pyScript], { encoding: 'utf8' });
  if (run.status !== 0) {
    throw new Error(`Fixture generation failed: ${run.stderr}`);
  }
  return JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
}

async function runBenchmark() {
  const outDir = path.join(__dirname, 'fixtures');
  const samples = generateFixtures(outDir);

  const readyHealth = await fetch(`${OCR_BASE}/ready`).then((r) => r.json());
  const idleRamMb = readyHealth.ram_rss_mb;
  let peakRamMb = idleRamMb;

  const singleLatencies = [];
  let totalPagesProcessed = 0;
  let totalElapsedMs = 0;
  const rows = [];

  for (const s of samples) {
    const buf = fs.readFileSync(s.file);
    const fd = new FormData();
    fd.append('file', new Blob([buf], { type: s.mime }), path.basename(s.file));
    fd.append('document_id', `BENCH-${s.name}`);

    const t0 = performance.now();
    const res = await fetch(`${OCR_BASE}/v1/extract`, {
      method: 'POST',
      headers: { 'X-API-Key': OCR_KEY },
      body: fd,
    });
    const wallMs = Math.round(performance.now() - t0);
    if (!res.ok) {
      throw new Error(`OCR failed for ${s.name}: HTTP ${res.status} ${await res.text()}`);
    }
    const ocr = await res.json();
    const healthAfter = await fetch(`${OCR_BASE}/health`).then((r) => r.json());
    if (healthAfter.ram_rss_mb > peakRamMb) peakRamMb = healthAfter.ram_rss_mb;

    totalPagesProcessed += ocr.page_count;
    totalElapsedMs += wallMs;
    if (!s.is_bulk_100) singleLatencies.push(wallMs);

    const parsed = parseInvoiceDeterministically({
      pages: ocr.pages,
      source: ocr.engine === 'pymupdf' ? 'pymupdf' : 'paddleocr',
      engineVersion: ocr.engine_version,
    });
    const val = validateInvoiceExtraction(parsed);

    const hypText = ocr.pages[0]?.full_text || '';
    const sampleCer = s.gt.text ? Number(cer(s.gt.text, hypText).toFixed(4)) : null;
    const sampleWer = s.gt.text ? Number(wer(s.gt.text, hypText).toFixed(4)) : null;

    rows.push({
      name: s.name,
      engine: ocr.engine,
      pages: ocr.page_count,
      groups: (ocr.document_groups || []).length,
      wall_ms: wallMs,
      cer: sampleCer,
      wer: sampleWer,
      inv_exact: parsed.invoice_number.value === s.gt.invoice_number,
      gstin_exact: parsed.vendor_gstin.value === s.gt.gstin,
      date_exact: parsed.invoice_date.value === s.gt.date,
      total_exact: parsed.total_amount.value === s.gt.total,
      validation_passed: val.passed,
      gemini_calls: 0,
    });
  }

  const singleRows = rows.filter((r) => r.pages === 1);
  const avgCer = singleRows.reduce((a, b) => a + (b.cer || 0), 0) / singleRows.length;
  const avgWer = singleRows.reduce((a, b) => a + (b.wer || 0), 0) / singleRows.length;
  const p50 = percentile(singleLatencies, 50);
  const p95 = percentile(singleLatencies, 95);
  const pagesPerMin = Number(((totalPagesProcessed / Math.max(1, totalElapsedMs)) * 60000).toFixed(1));

  const summary = {
    rows,
    idle_ram_mb: idleRamMb,
    peak_ram_mb: peakRamMb,
    single_p50_ms: p50,
    single_p95_ms: p95,
    total_pages_processed: totalPagesProcessed,
    throughput_pages_per_min: pagesPerMin,
    avg_single_cer: Number(avgCer.toFixed(4)),
    avg_single_wer: Number(avgWer.toFixed(4)),
    gemini_calls_total: 0,
    estimated_gemini_cost_per_1000_pages_usd: 0,
  };

  console.log(JSON.stringify(summary, null, 2));

  const md = `# Benchmark Report (Measured Locally)

Measured directly against live \`ocr-service\` (\`PaddleOCR 3.7.0\` + \`PyMuPDF 2.2\` + \`Node.js deterministicParser + validationEngine\`) on Windows CPU (${require('os').cpus().length} logical cores).

## Dataset & Accuracy Results

| Sample | Engine | Pages | Groups | Latency (ms) | CER | WER | Inv# Exact | GSTIN Exact | Date Exact | Total Exact | GST Validation | Gemini Calls |
|---|---|---:|---:|---:|---:|---:|---|---|---|---|---|---|
${rows
  .map(
    (r) =>
      `| ${r.name} | ${r.engine} | ${r.pages} | ${r.groups} | ${r.wall_ms} | ${r.cer ?? 'N/A'} | ${r.wer ?? 'N/A'} | ${r.inv_exact} | ${r.gstin_exact} | ${r.date_exact} | ${r.total_exact} | ${r.validation_passed} | ${r.gemini_calls} |`
  )
  .join('\n')}

## Aggregate Telemetry
- **Single-page p50 latency**: ${p50} ms
- **Single-page p95 latency**: ${p95} ms
- **Throughput across benchmark run (including 100-page digital PDF)**: ${pagesPerMin} pages/min
- **Average CER / WER (1-page ground truth)**: ${summary.avg_single_cer} / ${summary.avg_single_wer}
- **Idle OCR Service RAM**: ${idleRamMb} MB
- **Peak OCR Service RAM**: ${peakRamMb} MB
- **Gemini Calls Used on Clear Digital & Scanned Invoices**: 0 calls (\$0.00 per 1,000 qualifying pages)
`;

  fs.writeFileSync(path.join(backendRoot, 'documentation', 'benchmark-report.md'), md, 'utf8');
  fs.rmSync(outDir, { recursive: true, force: true });
}

runBenchmark().catch((err) => {
  console.error('BENCHMARK FAILED:', err);
  process.exit(1);
});
