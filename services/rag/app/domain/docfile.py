"""Claim-document files (04 §6.9.3): type detection from the bytes and PDF text extraction. Pure."""

import io

from pypdf import PdfReader
from pypdf.errors import PyPdfError

MAX_FILE_BYTES = 5 * 1024 * 1024
MIN_PDF_TEXT_CHARS = 20


def detect_type(data: bytes) -> tuple[str, str] | None:
    """(content_type, extension) from the magic bytes; the client's Content-Type header is never trusted."""
    if data.startswith(b"%PDF-"):
        return "application/pdf", "pdf"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg", "jpg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png", "png"
    return None


def pdf_text(data: bytes) -> str:
    """Text of every page, joined by blank lines. Raises ValueError for a file pypdf cannot read."""
    try:
        pages = [(page.extract_text() or "").strip() for page in PdfReader(io.BytesIO(data)).pages]
    except (PyPdfError, ValueError, KeyError, OSError, RecursionError):
        raise ValueError("not a readable PDF file") from None
    return "\n\n".join(p for p in pages if p)
