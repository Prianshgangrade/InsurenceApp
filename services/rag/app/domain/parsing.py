"""Source bytes -> text (04 §6.1 step 1). PDFs are read page by page; everything else must be UTF-8 text."""

import io

from pypdf import PdfReader
from pypdf.errors import PyPdfError


def to_text(blob_name: str, data: bytes) -> str:
    """Raises ValueError (with a message fit for a validation detail) when the file cannot be read as text."""
    if blob_name.lower().endswith(".pdf") or data[:5] == b"%PDF-":
        try:
            pages = [(page.extract_text() or "").strip() for page in PdfReader(io.BytesIO(data)).pages]
        except (PyPdfError, ValueError, KeyError, OSError):
            raise ValueError("not a readable PDF file") from None
        text = "\n\n".join(p for p in pages if p)
        if not text.strip():
            raise ValueError("the PDF has no extractable text (scanned images need OCR first)")
        return text
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        raise ValueError("not a UTF-8 text or PDF file") from None
