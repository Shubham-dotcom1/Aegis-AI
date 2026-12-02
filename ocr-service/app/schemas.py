from typing import List, Literal, Optional
from pydantic import BaseModel, Field


PageKind = Literal["digital", "scanned", "mixed", "blank"]
PageBoundaryRole = Literal["start", "continuation", "end", "standalone", "blank", "attachment"]


class TextBlock(BaseModel):
    text: str
    confidence: Optional[float] = Field(default=None, ge=0.0, le=1.0)
    # Fixed normalized [x1, y1, x2, y2] in [0.0, 1.0]; omitted/null when unavailable
    bbox: Optional[List[float]] = None


class ClassificationHint(BaseModel):
    document_type: str
    confidence: float = Field(ge=0.0, le=1.0)
    matched_rules: List[str] = Field(default_factory=list)


class PageResult(BaseModel):
    page_number: int = Field(ge=1)
    page_hash: str
    page_kind: PageKind
    boundary_role: PageBoundaryRole = "standalone"
    classification: Optional[ClassificationHint] = None
    source_engine: Literal["pymupdf", "paddleocr", "none"]
    width_px: Optional[int] = None
    height_px: Optional[int] = None
    preprocessing_applied: List[str] = Field(default_factory=list)
    text_blocks: List[TextBlock] = Field(default_factory=list)
    full_text: str = ""
    avg_confidence: Optional[float] = Field(default=None, ge=0.0, le=1.0)


class DocumentGroup(BaseModel):
    group_index: int = Field(ge=1)
    start_page: int = Field(ge=1)
    end_page: int = Field(ge=1)
    document_type: str
    confidence: float = Field(ge=0.0, le=1.0)
    page_numbers: List[int] = Field(default_factory=list)


class ExtractResponse(BaseModel):
    document_id: str
    file_hash: str
    mime_type: str
    engine: Literal["paddleocr", "pymupdf", "hybrid"]
    engine_version: str
    preprocessing_version: str
    status: Literal["completed", "partial"]
    page_count: int = Field(ge=1)
    classification: ClassificationHint
    document_groups: List[DocumentGroup] = Field(default_factory=list)
    pages: List[PageResult]
    processing_ms: int = Field(ge=0)
    warnings: List[str] = Field(default_factory=list)


class CropExtractResponse(BaseModel):
    document_id: str
    page_number: int = Field(ge=1)
    crop_bbox: List[float]
    engine: Literal["paddleocr"]
    engine_version: str
    text_blocks: List[TextBlock]
    full_text: str
    processing_ms: int = Field(ge=0)
    warnings: List[str] = Field(default_factory=list)


class HealthResponse(BaseModel):
    status: str
    service: str
    engine_version: str
    model_loaded: bool
    cpu_threads: int
    ram_rss_mb: float
