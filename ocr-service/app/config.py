import os
from functools import lru_cache
from pydantic_settings import BaseSettings, SettingsConfigDict


def _default_cpu_threads() -> int:
    physical = os.cpu_count() or 2
    return max(1, min(4, physical // 2 if physical >= 4 else physical))


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    service_name: str = "aegis-ocr-service"
    engine_version: str = "paddleocr-3.7.0"
    preprocessing_version: str = "preproc-v1"
    host: str = "0.0.0.0"
    port: int = 8000

    # Security
    ocr_api_key: str = "change-me-local-ocr-key"
    allow_insecure_local_dev: bool = False

    # Limits & Concurrency
    max_upload_size_mb: int = 25
    max_pdf_pages: int = 100
    max_concurrent_ocr_jobs: int = 1
    cpu_threads: int = _default_cpu_threads()
    pdf_render_dpi: int = 200
    min_digital_text_chars: int = 45

    # PaddleOCR configuration (environment-driven; lightweight mobile defaults)
    ocr_lang: str = "en"
    ocr_version: str = "PP-OCRv5"
    det_model_name: str = "PP-OCRv5_mobile_det"
    rec_model_name: str = "PP-OCRv5_mobile_rec"
    enable_doc_orientation: bool = False
    enable_doc_unwarping: bool = False
    enable_textline_orientation: bool = False
    enable_mkldnn: bool = False
    ocr_device: str = "cpu"
    warmup_on_startup: bool = True

    # Preprocessing toggles
    preprocessing_mode: str = "auto"  # off | auto | aggressive
    min_image_dim_px: int = 900
    max_image_dim_px: int = 3200


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    settings = Settings()
    threads = str(max(1, settings.cpu_threads))
    os.environ.setdefault("OMP_NUM_THREADS", threads)
    os.environ.setdefault("MKL_NUM_THREADS", threads)
    os.environ.setdefault("OPENBLAS_NUM_THREADS", threads)
    os.environ.setdefault("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK", "True")
    return settings
