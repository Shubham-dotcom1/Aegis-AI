from dataclasses import dataclass
from typing import Iterator, List, Optional
import hashlib
import fitz  # PyMuPDF
import numpy as np

from .schemas import PageKind, TextBlock


@dataclass
class InspectedPdfPage:
    page_number: int
    page_hash: str
    page_kind: PageKind
    text_blocks: List[TextBlock]
    full_text: str
    width_px: int
    height_px: int
    rendered_bgr: Optional[np.ndarray] = None


def _is_usable_digital_text(text: str, min_chars: int, image_coverage: float) -> tuple[bool, PageKind]:
    cleaned = (text or "").strip()
    if not cleaned:
        if image_coverage > 0.05:
            return False, "scanned"
        return False, "blank"

    alnum_count = sum(1 for ch in cleaned if ch.isalnum())
    bad_glyph_count = cleaned.count("\ufffd")
    ratio_bad = bad_glyph_count / max(1, len(cleaned))

    if ratio_bad > 0.05:
        return False, "mixed"
    if alnum_count >= min_chars and image_coverage < 0.70:
        return True, "digital"
    if alnum_count >= 15 and image_coverage >= 0.35:
        return False, "mixed"
    if image_coverage > 0.15:
        return False, "scanned"
    return alnum_count >= 8, "digital" if alnum_count >= 8 else "blank"


def _compute_image_coverage(page: fitz.Page) -> float:
    rect = page.rect
    page_area = max(1.0, abs(rect.width * rect.height))
    covered = 0.0
    try:
        for img_info in page.get_image_info(xrefs=False):
            bbox = img_info.get("bbox")
            if bbox and len(bbox) == 4:
                iw = max(0.0, bbox[2] - bbox[0])
                ih = max(0.0, bbox[3] - bbox[1])
                covered += iw * ih
    except Exception:
        return 0.0
    return min(1.0, covered / page_area)


def _extract_digital_blocks(page: fitz.Page) -> tuple[List[TextBlock], str]:
    rect = page.rect
    pw = max(1.0, float(rect.width))
    ph = max(1.0, float(rect.height))
    blocks_out: List[TextBlock] = []
    text_lines: List[str] = []

    raw_blocks = page.get_text("blocks") or []
    # Sort top-to-bottom, left-to-right
    raw_blocks.sort(key=lambda b: (round(b[1], 1), round(b[0], 1)))
    for b in raw_blocks:
        if len(b) < 5:
            continue
        x0, y0, x1, y1, txt = b[0], b[1], b[2], b[3], (b[4] or "").strip()
        if not txt:
            continue
        norm_bbox = [
            round(max(0.0, min(1.0, x0 / pw)), 4),
            round(max(0.0, min(1.0, y0 / ph)), 4),
            round(max(0.0, min(1.0, x1 / pw)), 4),
            round(max(0.0, min(1.0, y1 / ph)), 4),
        ]
        blocks_out.append(TextBlock(text=txt, confidence=1.0, bbox=norm_bbox))
        text_lines.append(txt)

    return blocks_out, "\n".join(text_lines)


def _render_page_bgr(page: fitz.Page, dpi: int) -> np.ndarray:
    zoom = dpi / 72.0
    pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False)
    try:
        arr = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, pix.n)
        if pix.n == 3:
            # PyMuPDF pixmap samples are RGB; convert to OpenCV BGR
            return arr[:, :, ::-1].copy()
        if pix.n == 1:
            return np.repeat(arr, 3, axis=2).copy()
        return arr[:, :, :3][:, :, ::-1].copy()
    finally:
        pix = None


def iter_pdf_pages(
    pdf_bytes: bytes,
    max_pages: int = 100,
    render_dpi: int = 200,
    min_digital_text_chars: int = 45,
) -> Iterator[InspectedPdfPage]:
    """
    Inspects PDF pages one at a time without loading all rendered page bitmaps into RAM.
    Only pages requiring visual OCR are rendered to BGR bitmaps.
    """
    with fitz.open(stream=pdf_bytes, filetype="pdf") as doc:
        total_pages = doc.page_count
        if total_pages == 0:
            raise ValueError("PDF contains zero pages.")
        if total_pages > max_pages:
            raise ValueError(f"PDF has {total_pages} pages, exceeding limit of {max_pages}.")

        for idx in range(total_pages):
            page = doc.load_page(idx)
            page_num = idx + 1
            blocks, full_text = _extract_digital_blocks(page)
            coverage = _compute_image_coverage(page)
            usable, page_kind = _is_usable_digital_text(full_text, min_digital_text_chars, coverage)

            pw = int(round(page.rect.width))
            ph = int(round(page.rect.height))

            if usable:
                page_hash = hashlib.sha256(f"digital:{page_num}:{full_text}".encode("utf-8")).hexdigest()
                yield InspectedPdfPage(
                    page_number=page_num,
                    page_hash=page_hash,
                    page_kind=page_kind,
                    text_blocks=blocks,
                    full_text=full_text,
                    width_px=pw,
                    height_px=ph,
                    rendered_bgr=None,
                )
            elif page_kind == "blank":
                page_hash = hashlib.sha256(f"blank:{page_num}".encode("utf-8")).hexdigest()
                yield InspectedPdfPage(
                    page_number=page_num,
                    page_hash=page_hash,
                    page_kind="blank",
                    text_blocks=[],
                    full_text="",
                    width_px=pw,
                    height_px=ph,
                    rendered_bgr=None,
                )
            else:
                rendered = _render_page_bgr(page, dpi=render_dpi)
                rh, rw = rendered.shape[:2]
                page_hash = hashlib.sha256(rendered.tobytes()).hexdigest()
                yield InspectedPdfPage(
                    page_number=page_num,
                    page_hash=page_hash,
                    page_kind=page_kind,
                    text_blocks=blocks,
                    full_text=full_text,
                    width_px=rw,
                    height_px=rh,
                    rendered_bgr=rendered,
                )


def render_single_pdf_page(pdf_bytes: bytes, page_number: int, dpi: int = 200) -> np.ndarray:
    with fitz.open(stream=pdf_bytes, filetype="pdf") as doc:
        if page_number < 1 or page_number > doc.page_count:
            raise ValueError(f"Page {page_number} out of bounds (1..{doc.page_count}).")
        page = doc.load_page(page_number - 1)
        return _render_page_bgr(page, dpi=dpi)
