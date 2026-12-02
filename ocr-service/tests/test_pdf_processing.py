import fitz
import numpy as np
import cv2
from fastapi.testclient import TestClient
from app.main import app


def _make_digital_pdf_two_invoices() -> bytes:
    doc = fitz.open()
    p1 = doc.new_page()
    p1.insert_text(
        (50, 72),
        "TAX INVOICE\nAcme Cloud India Pvt Ltd\nGSTIN: 27AABCU9603R1ZM\n"
        "Invoice No: INV-DIG-101\nInvoice Date: 10-11-2026\n"
        "Taxable Value: 1000.00\nCGST: 90.00\nSGST: 90.00\nGrand Total: 1180.00",
        fontsize=12,
    )
    p2 = doc.new_page()
    p2.insert_text(
        (50, 72),
        "TAX INVOICE\nBeta Logistics LLP\nGSTIN: 29ABCDE1234F1Z5\n"
        "Invoice No: INV-DIG-202\nInvoice Date: 12-11-2026\n"
        "Taxable Value: 2000.00\nIGST: 360.00\nGrand Total: 2360.00",
        fontsize=12,
    )
    return doc.tobytes()


def _make_scanned_pdf() -> bytes:
    img = np.full((420, 820, 3), 255, dtype=np.uint8)
    cv2.putText(img, "TAX INVOICE", (40, 80), cv2.FONT_HERSHEY_SIMPLEX, 1.0, (0, 0, 0), 2)
    cv2.putText(img, "Invoice No: SCN-2026-88", (40, 150), cv2.FONT_HERSHEY_SIMPLEX, 0.9, (0, 0, 0), 2)
    cv2.putText(img, "Grand Total: 590.00", (40, 220), cv2.FONT_HERSHEY_SIMPLEX, 0.9, (0, 0, 0), 2)
    ok, buf = cv2.imencode(".png", img)
    assert ok

    doc = fitz.open()
    page = doc.new_page()
    page.insert_image(page.rect, stream=buf.tobytes())
    return doc.tobytes()


def test_digital_pdf_skips_paddleocr_and_splits_invoices():
    pdf_bytes = _make_digital_pdf_two_invoices()
    headers = {"X-API-Key": "change-me-local-ocr-key"}

    with TestClient(app) as client:
        res = client.post(
            "/v1/extract",
            headers=headers,
            data={"document_id": "TEST-PDF-DIG"},
            files={"file": ("multi.pdf", pdf_bytes, "application/pdf")},
        )
        assert res.status_code == 200
        body = res.json()
        assert body["engine"] == "pymupdf"
        assert body["page_count"] == 2
        assert all(p["source_engine"] == "pymupdf" for p in body["pages"])
        assert len(body["document_groups"]) == 2
        assert body["document_groups"][0]["page_numbers"] == [1]
        assert body["document_groups"][1]["page_numbers"] == [2]


def test_scanned_pdf_triggers_paddleocr():
    pdf_bytes = _make_scanned_pdf()
    headers = {"X-API-Key": "change-me-local-ocr-key"}

    with TestClient(app) as client:
        res = client.post(
            "/v1/extract",
            headers=headers,
            data={"document_id": "TEST-PDF-SCAN"},
            files={"file": ("scanned.pdf", pdf_bytes, "application/pdf")},
        )
        assert res.status_code == 200
        body = res.json()
        assert body["engine"] == "paddleocr"
        assert body["pages"][0]["source_engine"] == "paddleocr"
        assert "SCN-2026-88" in body["pages"][0]["full_text"]
