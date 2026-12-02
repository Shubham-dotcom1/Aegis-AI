import hmac
import hashlib
from typing import Tuple
from fastapi import Header, HTTPException, Request, status

from .config import get_settings

SUPPORTED_MIME_TYPES = {
    "application/pdf",
    "image/png",
    "image/jpeg",
    "image/jpg",
    "image/webp",
    "image/tiff",
}


def compute_sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def verify_api_key(x_api_key: str | None = Header(default=None, alias="X-API-Key")) -> None:
    settings = get_settings()
    if settings.allow_insecure_local_dev and not x_api_key:
        return
    expected = (settings.ocr_api_key or "").encode("utf-8")
    provided = (x_api_key or "").encode("utf-8")
    if not expected or not provided or not hmac.compare_digest(expected, provided):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or missing service credentials.",
        )


def sniff_magic_mime(data: bytes) -> str | None:
    if len(data) < 8:
        return None
    if data[:5] == b"%PDF-":
        return "application/pdf"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:4] in (b"II*\x00", b"MM\x00*"):
        return "image/tiff"
    return None


def validate_upload_bytes(data: bytes, declared_mime: str | None = None) -> Tuple[str, str]:
    settings = get_settings()
    max_bytes = settings.max_upload_size_mb * 1024 * 1024

    if not data:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Uploaded file is empty.")
    if len(data) > max_bytes:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=f"File exceeds {settings.max_upload_size_mb} MB limit.",
        )

    detected_mime = sniff_magic_mime(data)
    if not detected_mime or detected_mime not in SUPPORTED_MIME_TYPES:
        raise HTTPException(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            detail="Unsupported or unrecognized file format. Allowed: PDF, PNG, JPEG, WEBP, TIFF.",
        )

    if declared_mime:
        normalized_declared = declared_mime.split(";")[0].strip().lower()
        if normalized_declared == "image/jpg":
            normalized_declared = "image/jpeg"
        if normalized_declared in SUPPORTED_MIME_TYPES and normalized_declared != detected_mime:
            # Trust actual magic bytes, but surface warning only on mismatch
            pass

    return detected_mime, compute_sha256(data)


async def enforce_content_length(request: Request) -> None:
    settings = get_settings()
    content_length = request.headers.get("content-length")
    if content_length and content_length.isdigit():
        max_bytes = (settings.max_upload_size_mb + 2) * 1024 * 1024
        if int(content_length) > max_bytes:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail="Request payload exceeds allowed size.",
            )
