from app.schemas import ExtractResponse, TextBlock


def test_schema_validation():
    sample = ExtractResponse(
        document_id="DOC-1001",
        file_hash="a" * 64,
        mime_type="application/pdf",
        engine="paddleocr",
        engine_version="paddleocr-3.7.0",
        preprocessing_version="preproc-v1",
        status="completed",
        page_count=1,
        classification={"document_type": "Invoice", "confidence": 0.95, "matched_rules": ["tax_invoice_header"]},
        document_groups=[
            {
                "group_index": 1,
                "start_page": 1,
                "end_page": 1,
                "document_type": "Invoice",
                "confidence": 0.95,
                "page_numbers": [1],
            }
        ],
        pages=[
            {
                "page_number": 1,
                "page_hash": "b" * 64,
                "page_kind": "scanned",
                "boundary_role": "standalone",
                "source_engine": "paddleocr",
                "text_blocks": [
                    TextBlock(text="Invoice No: INV-2026-001", confidence=0.98, bbox=[0.12, 0.10, 0.45, 0.15])
                ],
                "full_text": "Invoice No: INV-2026-001",
                "avg_confidence": 0.98,
            }
        ],
        processing_ms=12,
        warnings=[],
    )
    assert sample.pages[0].text_blocks[0].bbox == [0.12, 0.10, 0.45, 0.15]
