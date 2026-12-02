import cv2
import numpy as np
from fastapi.testclient import TestClient
from app.main import app


def _make_synthetic_invoice_png() -> bytes:
    img = np.full((520, 960, 3), 255, dtype=np.uint8)
    lines = [
        "TAX INVOICE",
        "Apex Financial Services Pvt Ltd",
        "GSTIN: 27AABCU9603R1ZM",
        "Invoice No: INV-2026-101",
        "Invoice Date: 15-11-2026",
        "Taxable Amount: 1000.00",
        "CGST 9%: 90.00",
        "SGST 9%: 90.00",
        "Grand Total: 1180.00",
    ]
    y = 55
    for line in lines:
        cv2.putText(img, line, (40, y), cv2.FONT_HERSHEY_SIMPLEX, 0.85, (15, 15, 15), 2, cv2.LINE_AA)
        y += 50
    ok, buf = cv2.imencode(".png", img)
    assert ok
    return buf.tobytes()


def test_image_ocr_and_crop():
    png_bytes = _make_synthetic_invoice_png()
    headers = {"X-API-Key": "change-me-local-ocr-key"}

    with TestClient(app) as client:
        res = client.post(
            "/v1/extract",
            headers=headers,
            data={"document_id": "TEST-IMG-1"},
            files={"file": ("invoice.png", png_bytes, "image/png")},
        )
        assert res.status_code == 200
        body = res.json()
        assert body["engine"] == "paddleocr"
        assert body["page_count"] == 1
        assert body["classification"]["document_type"] == "Invoice"
        page = body["pages"][0]
        assert page["source_engine"] == "paddleocr"
        assert "INV-2026-101" in page["full_text"]
        assert "1180" in page["full_text"]

        # Verify normalized bbox convention [x1, y1, x2, y2] in [0, 1]
        for blk in page["text_blocks"]:
            if blk["bbox"] is not None:
                x1, y1, x2, y2 = blk["bbox"]
                assert 0.0 <= x1 < x2 <= 1.0
                assert 0.0 <= y1 < y2 <= 1.0

        crop_res = client.post(
            "/v1/extract/crop",
            headers=headers,
            data={"document_id": "TEST-IMG-1", "page_number": "1", "bbox": "0.0,0.75,1.0,1.0"},
            files={"file": ("invoice.png", png_bytes, "image/png")},
        )
        assert crop_res.status_code == 200
        assert "1180" in crop_res.json()["full_text"]
