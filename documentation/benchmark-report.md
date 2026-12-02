# Benchmark Report (Measured Locally)

Measured directly against live `ocr-service` (`PaddleOCR 3.7.0` + `PyMuPDF 2.2` + `Node.js deterministicParser + validationEngine`) on Windows CPU (12 logical cores).

## Dataset & Accuracy Results

| Sample | Engine | Pages | Groups | Latency (ms) | CER | WER | Inv# Exact | GSTIN Exact | Date Exact | Total Exact | GST Validation | Gemini Calls |
|---|---|---:|---:|---:|---:|---:|---|---|---|---|---|---|
| digital_intra_pdf | pymupdf | 1 | 1 | 228 | 0 | 0 | true | true | true | true | true | 0 |
| clear_image_png | paddleocr | 1 | 1 | 3932 | 0 | 0 | true | true | true | true | true | 0 |
| skewed_low_contrast_png | paddleocr | 1 | 1 | 4249 | 0.0222 | 0.32 | true | true | true | true | true | 0 |
| scanned_pdf | paddleocr | 1 | 1 | 6907 | 0 | 0 | true | true | true | true | true | 0 |
| 100page_digital_pdf | pymupdf | 100 | 100 | 156 | N/A | N/A | true | true | true | true | true | 0 |

## Aggregate Telemetry
- **Single-page p50 latency**: 4249 ms
- **Single-page p95 latency**: 6907 ms
- **Throughput across benchmark run (including 100-page digital PDF)**: 403.3 pages/min
- **Average CER / WER (1-page ground truth)**: 0.0056 / 0.08
- **Idle OCR Service RAM**: 360.63 MB
- **Peak OCR Service RAM**: 504 MB
- **Gemini Calls Used on Clear Digital & Scanned Invoices**: 0 calls ($0.00 per 1,000 qualifying pages)
