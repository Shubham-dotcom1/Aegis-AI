from dataclasses import dataclass
from typing import List, Tuple
import cv2
import numpy as np


@dataclass
class PreprocessedImage:
    image_bgr: np.ndarray
    width: int
    height: int
    applied_ops: List[str]
    warnings: List[str]


def decode_image_bytes(image_bytes: bytes) -> np.ndarray:
    arr = np.frombuffer(image_bytes, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if img is None or img.size == 0:
        raise ValueError("Unable to decode image payload.")
    return img


def estimate_blur_score(gray: np.ndarray) -> float:
    return float(cv2.Laplacian(gray, cv2.CV_64F).var())


def estimate_skew_angle(gray: np.ndarray) -> float:
    inverted = cv2.bitwise_not(gray)
    _, thresh = cv2.threshold(inverted, 0, 255, cv2.THRESH_BINARY | cv2.THRESH_OTSU)
    coords = np.column_stack(np.where(thresh > 0))
    if len(coords) < 200:
        return 0.0
    angle = cv2.minAreaRect(coords)[-1]
    if angle < -45:
        angle = -(90 + angle)
    else:
        angle = -angle
    # Ignore negligible sub-degree noise or extreme false 45-degree triggers
    if abs(angle) < 0.75 or abs(angle) > 15.0:
        return 0.0
    return float(angle)


def rotate_bound(image: np.ndarray, angle_deg: float) -> np.ndarray:
    h, w = image.shape[:2]
    center = (w / 2.0, h / 2.0)
    matrix = cv2.getRotationMatrix2D(center, angle_deg, 1.0)
    return cv2.warpAffine(
        image,
        matrix,
        (w, h),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_REPLICATE,
    )


def preprocess_for_ocr(
    image_bgr: np.ndarray,
    mode: str = "auto",
    min_dim_px: int = 900,
    max_dim_px: int = 3200,
) -> PreprocessedImage:
    """
    Produces a temporary derivative image array without mutating the source image.
    Preserves small printed text (GSTINs, HSN tables) by avoiding naive downscaling.
    """
    applied: List[str] = []
    warnings: List[str] = []
    work = image_bgr.copy()
    h, w = work.shape[:2]

    if mode == "off":
        return PreprocessedImage(image_bgr=work, width=w, height=h, applied_ops=["none"], warnings=warnings)

    # 1. Resolution assessment & careful adaptive resizing
    largest_dim = max(w, h)
    smallest_dim = min(w, h)
    if smallest_dim < min_dim_px and largest_dim < max_dim_px:
        scale = min(2.0, min_dim_px / max(1, smallest_dim))
        if scale > 1.08:
            work = cv2.resize(work, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
            applied.append(f"upscale_{scale:.2f}x")
    elif largest_dim > max_dim_px:
        scale = max_dim_px / float(largest_dim)
        work = cv2.resize(work, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA)
        applied.append(f"downscale_{scale:.2f}x")

    gray = cv2.cvtColor(work, cv2.COLOR_BGR2GRAY)
    blur_var = estimate_blur_score(gray)
    if blur_var < 60.0:
        warnings.append(f"low_sharpness_detected(var={blur_var:.1f})")

    # 2. Deskew only when slight tilt is detected
    skew = estimate_skew_angle(gray)
    if abs(skew) >= 0.75:
        work = rotate_bound(work, skew)
        gray = cv2.cvtColor(work, cv2.COLOR_BGR2GRAY)
        applied.append(f"deskew_{skew:.2f}deg")

    # 3. Contrast & noise adjustment only when lighting / contrast looks weak or aggressive mode is active
    std_contrast = float(np.std(gray))
    mean_luma = float(np.mean(gray))
    needs_contrast = mode == "aggressive" or std_contrast < 42.0 or mean_luma < 120.0

    if needs_contrast:
        clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
        enhanced_gray = clahe.apply(gray)
        applied.append("clahe_contrast")
        if mode == "aggressive":
            enhanced_gray = cv2.fastNlMeansDenoising(enhanced_gray, None, h=7, templateWindowSize=7, searchWindowSize=21)
            applied.append("nlm_denoise")
        work = cv2.cvtColor(enhanced_gray, cv2.COLOR_GRAY2BGR)
    elif mode == "aggressive":
        work = cv2.bilateralFilter(work, 5, 45, 45)
        applied.append("bilateral_denoise")

    final_h, final_w = work.shape[:2]
    if not applied:
        applied.append("passthrough_high_quality")

    return PreprocessedImage(
        image_bgr=work,
        width=final_w,
        height=final_h,
        applied_ops=applied,
        warnings=warnings,
    )


def extract_normalized_crop(
    image_bgr: np.ndarray,
    bbox_norm: Tuple[float, float, float, float],
    padding_ratio: float = 0.02,
) -> np.ndarray:
    h, w = image_bgr.shape[:2]
    x1, y1, x2, y2 = bbox_norm
    px1 = max(0, int((x1 - padding_ratio) * w))
    py1 = max(0, int((y1 - padding_ratio) * h))
    px2 = min(w, int((x2 + padding_ratio) * w))
    py2 = min(h, int((y2 + padding_ratio) * h))
    if px2 <= px1 or py2 <= py1:
        raise ValueError("Invalid crop coordinates.")
    return image_bgr[py1:py2, px1:px2].copy()
