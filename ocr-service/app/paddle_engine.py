import os
import threading
import numpy as np

from .config import get_settings
from .schemas import TextBlock


class PaddleOcrEngine:
    """Singleton wrapper around official PaddleOCR 3.7.0 loaded once at startup."""

    def __init__(self) -> None:
        self._ocr = None
        self._lock = threading.Lock()
        self._loaded = False

    @property
    def is_loaded(self) -> bool:
        return self._loaded and self._ocr is not None

    def load(self) -> None:
        if self.is_loaded:
            return
        with self._lock:
            if self.is_loaded:
                return
            settings = get_settings()
            os.environ["FLAGS_use_mkldnn"] = "1" if settings.enable_mkldnn else "0"
            from paddleocr import PaddleOCR

            self._ocr = PaddleOCR(
                text_detection_model_name=settings.det_model_name,
                text_recognition_model_name=settings.rec_model_name,
                use_doc_orientation_classify=settings.enable_doc_orientation,
                use_doc_unwarping=settings.enable_doc_unwarping,
                use_textline_orientation=settings.enable_textline_orientation,
                lang=settings.ocr_lang,
                ocr_version=settings.ocr_version,
                device=settings.ocr_device,
                cpu_threads=settings.cpu_threads,
                enable_mkldnn=settings.enable_mkldnn,
            )

            if settings.warmup_on_startup:
                dummy = np.full((96, 256, 3), 255, dtype=np.uint8)
                list(self._ocr.predict(dummy))

            self._loaded = True

    def run_bgr(self, image_bgr: np.ndarray) -> tuple[list[TextBlock], str, float | None]:
        if not self.is_loaded:
            self.load()

        h, w = image_bgr.shape[:2]
        pw = float(max(1, w))
        ph = float(max(1, h))

        with self._lock:
            results = list(self._ocr.predict(image_bgr))

        if not results:
            return [], "", None

        first = results[0]
        rec_texts = first.get("rec_texts") if hasattr(first, "get") else getattr(first, "rec_texts", [])
        rec_scores = first.get("rec_scores") if hasattr(first, "get") else getattr(first, "rec_scores", [])
        rec_boxes = first.get("rec_boxes") if hasattr(first, "get") else getattr(first, "rec_boxes", [])

        rec_texts = list(rec_texts or [])
        rec_scores = list(rec_scores or [])
        rec_boxes = list(rec_boxes) if rec_boxes is not None else []

        blocks: list[TextBlock] = []
        lines: list[str] = []
        scores_sum = 0.0
        scores_count = 0

        for idx, raw_text in enumerate(rec_texts):
            text = str(raw_text or "").strip()
            if not text:
                continue

            conf: float | None = None
            if idx < len(rec_scores) and rec_scores[idx] is not None:
                c = float(rec_scores[idx])
                conf = round(max(0.0, min(1.0, c)), 4)
                scores_sum += conf
                scores_count += 1

            bbox: list[float] | None = None
            if idx < len(rec_boxes) and len(rec_boxes[idx]) == 4:
                x1, y1, x2, y2 = [float(v) for v in rec_boxes[idx]]
                if x2 > x1 and y2 > y1:
                    bbox = [
                        round(max(0.0, min(1.0, x1 / pw)), 4),
                        round(max(0.0, min(1.0, y1 / ph)), 4),
                        round(max(0.0, min(1.0, x2 / pw)), 4),
                        round(max(0.0, min(1.0, y2 / ph)), 4),
                    ]

            blocks.append(TextBlock(text=text, confidence=conf, bbox=bbox))
            lines.append(text)

        avg_conf = round(scores_sum / scores_count, 4) if scores_count > 0 else None
        return blocks, "\n".join(lines), avg_conf


engine_singleton = PaddleOcrEngine()
