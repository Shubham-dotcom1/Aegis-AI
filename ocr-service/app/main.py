import asyncio
import gc
import time
from contextlib import asynccontextmanager
from typing import Optional
import psutil
from fastapi import Depends, FastAPI, File, Form, HTTPException, UploadFile, status

from .classification import classify_text, detect_page_boundary_role, group_pages_into_documents
from .config import get_settings
from .paddle_engine import engine_singleton
from .pdf_processor import iter_pdf_pages, render_single_pdf_page
from .preprocessing import decode_image_bytes, extract_normalized_crop, preprocess_for_ocr
from .schemas import (
    ClassificationHint,
    CropExtractResponse,
    ExtractResponse,
    HealthResponse,
    PageResult,
)
from .security import enforce_content_length, validate_upload_bytes, verify_api_key

settings = get_settings()
_ocr_semaphore = asyncio.Semaphore(max(1, settings.max_concurrent_ocr_jobs))


@asynccontextmanager
async def lifespan(_app: FastAPI):
    await asyncio.to_thread(engine_singleton.load)
    yield


app = FastAPI(
    title="Aegis OCR Service",
    version="1.0.0",
    docs_url=None,
    redoc_url=None,
    lifespan=lifespan,
)


def _current_rss_mb() -> float:
    proc = psutil.Process()
    return round(proc.memory_info().rss / (1024 * 1024), 2)


@app.get("/", response_model=HealthResponse)
async def root() -> HealthResponse:
    return await health()


@app.get("/health", response_model=HealthResponse)
async def health() -> HealthResponse:
    return HealthResponse(
        status="ok",
        service=settings.service_name,
        engine_version=settings.engine_version,
        model_loaded=engine_singleton.is_loaded,
        cpu_threads=settings.cpu_threads,
        ram_rss_mb=_current_rss_mb(),
    )


@app.get("/ready", response_model=HealthResponse)
async def ready() -> HealthResponse:
    if not engine_singleton.is_loaded:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="OCR model warming up")
    return await health()


@app.post(
    "/v1/extract",
    response_model=ExtractResponse,
    dependencies=[Depends(verify_api_key), Depends(enforce_content_length)],
)
async def extract_document(
    file: UploadFile = File(...),
    document_id: str = Form(default="DOC-UNKNOWN"),
    preprocessing_mode: Optional[str] = Form(default=None),
) -> ExtractResponse:
    t0 = time.perf_counter()
    raw_bytes = await file.read()
    detected_mime, file_hash = validate_upload_bytes(raw_bytes, file.content_type)
    preproc_mode = (preprocessing_mode or settings.preprocessing_mode or "auto").lower()
    if preproc_mode not in ("off", "auto", "aggressive"):
        preproc_mode = "auto"

    pages_out: list[PageResult] = []
    warnings: list[str] = []
    engines_used: set[str] = set()

    async with _ocr_semaphore:
        if detected_mime == "application/pdf":
            try:
                for page in iter_pdf_pages(
                    raw_bytes,
                    max_pages=settings.max_pdf_pages,
                    render_dpi=settings.pdf_render_dpi,
                    min_digital_text_chars=settings.min_digital_text_chars,
                ):
                    if page.page_kind == "blank":
                        pages_out.append(
                            PageResult(
                                page_number=page.page_number,
                                page_hash=page.page_hash,
                                page_kind="blank",
                                boundary_role="blank",
                                classification=ClassificationHint(document_type="Blank", confidence=1.0),
                                source_engine="none",
                                width_px=page.width_px,
                                height_px=page.height_px,
                            )
                        )
                        continue

                    if page.rendered_bgr is None:
                        engines_used.add("pymupdf")
                        cls = classify_text(page.full_text)
                        role = detect_page_boundary_role(page.full_text, page.page_kind)
                        pages_out.append(
                            PageResult(
                                page_number=page.page_number,
                                page_hash=page.page_hash,
                                page_kind=page.page_kind,
                                boundary_role=role,
                                classification=cls,
                                source_engine="pymupdf",
                                width_px=page.width_px,
                                height_px=page.height_px,
                                text_blocks=page.text_blocks,
                                full_text=page.full_text,
                                avg_confidence=1.0,
                            )
                        )
                    else:
                        pre = preprocess_for_ocr(
                            page.rendered_bgr,
                            mode=preproc_mode,
                            min_dim_px=settings.min_image_dim_px,
                            max_dim_px=settings.max_image_dim_px,
                        )
                        blocks, ocr_text, avg_conf = await asyncio.to_thread(engine_singleton.run_bgr, pre.image_bgr)
                        engines_used.add("paddleocr")
                        merged_text = ocr_text if ocr_text.strip() else page.full_text
                        cls = classify_text(merged_text)
                        role = detect_page_boundary_role(merged_text, page.page_kind)
                        warnings.extend(pre.warnings)
                        pages_out.append(
                            PageResult(
                                page_number=page.page_number,
                                page_hash=page.page_hash,
                                page_kind=page.page_kind,
                                boundary_role=role,
                                classification=cls,
                                source_engine="paddleocr",
                                width_px=pre.width,
                                height_px=pre.height,
                                preprocessing_applied=pre.applied_ops,
                                text_blocks=blocks if blocks else page.text_blocks,
                                full_text=merged_text,
                                avg_confidence=avg_conf,
                            )
                        )
                        # Explicitly release rendered page bitmaps before next page
                        page.rendered_bgr = None
                        del pre
            except ValueError as err:
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(err))
        else:
            try:
                img_bgr = decode_image_bytes(raw_bytes)
            except ValueError as err:
                raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(err))

            pre = preprocess_for_ocr(
                img_bgr,
                mode=preproc_mode,
                min_dim_px=settings.min_image_dim_px,
                max_dim_px=settings.max_image_dim_px,
            )
            blocks, full_text, avg_conf = await asyncio.to_thread(engine_singleton.run_bgr, pre.image_bgr)
            engines_used.add("paddleocr")
            warnings.extend(pre.warnings)
            cls = classify_text(full_text)
            role = detect_page_boundary_role(full_text, "scanned")
            pages_out.append(
                PageResult(
                    page_number=1,
                    page_hash=file_hash,
                    page_kind="scanned",
                    boundary_role=role,
                    classification=cls,
                    source_engine="paddleocr",
                    width_px=pre.width,
                    height_px=pre.height,
                    preprocessing_applied=pre.applied_ops,
                    text_blocks=blocks,
                    full_text=full_text,
                    avg_confidence=avg_conf,
                )
            )
            del img_bgr, pre

    gc.collect()

    groups = group_pages_into_documents(
        [(p.page_number, p.full_text, p.boundary_role, p.classification or ClassificationHint(document_type="Unknown", confidence=0.1)) for p in pages_out]
    )

    combined_text = "\n".join(p.full_text for p in pages_out if p.full_text)
    overall_cls = classify_text(combined_text)
    if engines_used == {"pymupdf"}:
        engine_label = "pymupdf"
    elif engines_used == {"paddleocr"} or not engines_used:
        engine_label = "paddleocr"
    else:
        engine_label = "hybrid"

    elapsed_ms = max(0, int((time.perf_counter() - t0) * 1000))
    return ExtractResponse(
        document_id=document_id,
        file_hash=file_hash,
        mime_type=detected_mime,
        engine=engine_label,
        engine_version=settings.engine_version,
        preprocessing_version=settings.preprocessing_version,
        status="completed",
        page_count=len(pages_out),
        classification=overall_cls,
        document_groups=groups,
        pages=pages_out,
        processing_ms=elapsed_ms,
        warnings=list(dict.fromkeys(warnings)),
    )


@app.post(
    "/v1/extract/crop",
    response_model=CropExtractResponse,
    dependencies=[Depends(verify_api_key), Depends(enforce_content_length)],
)
async def extract_crop(
    file: UploadFile = File(...),
    document_id: str = Form(default="DOC-CROP"),
    page_number: int = Form(default=1),
    bbox: str = Form(...),
) -> CropExtractResponse:
    t0 = time.perf_counter()
    raw_bytes = await file.read()
    detected_mime, _ = validate_upload_bytes(raw_bytes, file.content_type)

    try:
        coords = [float(x.strip()) for x in bbox.split(",")]
        if len(coords) != 4 or any(c < 0.0 or c > 1.0 for c in coords):
            raise ValueError("bbox must contain 4 normalized coordinates x1,y1,x2,y2 in [0,1].")
        x1, y1, x2, y2 = coords
        if x2 <= x1 or y2 <= y1:
            raise ValueError("bbox x2>x1 and y2>y1 required.")
    except ValueError as err:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(err))

    async with _ocr_semaphore:
        try:
            if detected_mime == "application/pdf":
                base_bgr = render_single_pdf_page(raw_bytes, page_number, dpi=settings.pdf_render_dpi)
            else:
                base_bgr = decode_image_bytes(raw_bytes)
            crop_bgr = extract_normalized_crop(base_bgr, (x1, y1, x2, y2), padding_ratio=0.02)
            pre = preprocess_for_ocr(crop_bgr, mode="aggressive", min_dim_px=640, max_dim_px=2400)
            blocks, full_text, _ = await asyncio.to_thread(engine_singleton.run_bgr, pre.image_bgr)
        except ValueError as err:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(err))

    elapsed_ms = max(0, int((time.perf_counter() - t0) * 1000))
    return CropExtractResponse(
        document_id=document_id,
        page_number=page_number,
        crop_bbox=coords,
        engine="paddleocr",
        engine_version=settings.engine_version,
        text_blocks=blocks,
        full_text=full_text,
        processing_ms=elapsed_ms,
        warnings=pre.warnings,
    )
