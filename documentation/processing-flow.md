# Document Processing Flow & Status Transitions

## Processing Pipeline (Routes A–E)
1. **Validation**: Verify size (`MAX_UPLOAD_SIZE_MB`), MIME type, and actual magic bytes (`%PDF-`, PNG, JPEG, WEBP, TIFF).
2. **Client & Server SHA-256**: Frontend computes optional `crypto.subtle.digest('SHA-256')` -> `POST /api/v1/documents/check-hash`. Backend authoritatively verifies SHA-256 of uploaded bytes.
3. **Deduplication & Versioned Cache**:
   - File duplicate: `(org_id, file_hash)` on `documents` / `invoices`.
   - Versioned cache key: `org_id + content_hash + document_type + engine_version + preprocessing_version + schema_version + prompt_version`.
4. **Private Storage Upload**: Original untouched bytes stored once per hash inside private `documents` / `invoices` buckets; short-lived signed URLs minted per request.
5. **PyMuPDF Inspection (`Route A`)**: Extracts digital text per page first; renders only scanned/mixed pages up to `MAX_PDF_PAGES=100` without holding all pages in RAM.
6. **PaddleOCR (`Route B`)**: Runs only on non-digital pages after derivative OpenCV preprocessing (`upscale_small`, `deskew`, `clahe_contrast`).
7. **Deterministic Parser & GST Validation**: Multi-layout regex/proximity extraction + GSTIN mod-36 checksum + decimal-safe minor-unit math (`Taxable + CGST + SGST + IGST + Cess + Other - Discount`).
8. **Conditional Gemini (`Route C / D / E`)**: Invoked only when critical fields fail or conflict, gated by `GEMINI_ENABLED`, `GEMINI_FREE_TIER_MODE`, `GEMINI_ALLOW_SENSITIVE_DOCUMENTS`, and daily/monthly caps.
9. **Reconciliation & Persistence**: Writes `documents`, `document_pages`, `invoices`, `invoice_line_items`, `extraction_cache`, and emits minimal Realtime progress `{ document_id, job_id, status, progress }`.

## Status Machine
- `UPLOADED` -> `QUEUED` -> `PREPROCESSING` -> `CLASSIFYING` -> `OCR_PROCESSING` -> `GEMINI_PROCESSING` -> `VALIDATING` -> `VERIFIED_DRAFT` | `REVIEW_REQUIRED` -> `APPROVED`
- Any unrecoverable failure transitions to `FAILED` (eligible for retry back to `QUEUED` via dead-letter policy).
- `VERIFIED_DRAFT` means all required fields and GST rules passed; it **never** auto-approves ledger payments without user confirmation.
