"""Chat attachment upload/download. Files follow the chat database unless a deployment configures upload storage."""

import base64
import io
import logging
import os
import time
import uuid
from typing import Optional

import httpx
import openpyxl
from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import Response
from openai import OpenAI

from lambda_erp.database import get_db
from lambda_erp.utils import now
from api.auth import require_role, get_current_user
from api.llm_provider import client_kwargs
from api.demo_limits import demo_max_attachment_bytes, is_demo_role

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/chat", tags=["chat-attachments"])

MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024  # 10 MB
MAX_ATTACHMENTS_PER_SESSION = 100  # sanity cap

# Binary Office / OpenDocument formats. The chat model reads these directly via
# the OpenAI `file` content part (the same mechanism PDFs use) — the endpoint
# accepts the raw bytes and reasons about them, so there is NO server-side
# conversion/parsing here. Keep this set authoritative: the upload gate, the
# extension map, and build_multimodal_content all read from it.
OFFICE_MIME_TYPES = {
    # Spreadsheets
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",          # xlsx
    "application/vnd.ms-excel",                                                   # xls
    "application/vnd.oasis.opendocument.spreadsheet",                             # ods
    # Word-processing documents
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",    # docx
    "application/msword",                                                         # doc
    "application/vnd.oasis.opendocument.text",                                    # odt
    # Presentations
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",  # pptx
    "application/vnd.ms-powerpoint",                                              # ppt
    "application/vnd.oasis.opendocument.presentation",                           # odp
}

# Plain-text formats — inlined into the prompt as text (no file part needed).
TEXT_MIME_TYPES = {"text/csv", "text/plain"}
TEXT_ATTACHMENT_LIMIT = 50_000

# Structured bank uploads are retained as ordinary chat attachments, but are
# never dumped wholesale into the LLM context. Dedicated deterministic tools
# parse them and return a compact preview instead.
STRUCTURED_TOOL_MIME_TYPES = {
    "application/xml", "text/xml", "application/zip", "application/x-zip-compressed",
}

# Font files, for PDF templates (add_attachment_to_pdf_template). The model gets
# a one-line description, never the bytes.
FONT_MIME_TYPES = {"font/ttf", "font/otf", "font/woff", "font/woff2"}

# E-mail files (.eml). The model gets the headers, the readable text and the
# list of attached files, never the raw MIME source with its encoded parts.
EMAIL_MIME_TYPES = {"message/rfc822"}
EMAIL_TEXT_LIMIT = 50_000

ALLOWED_MIME_TYPES = {
    "image/png", "image/jpeg", "image/gif", "image/webp",
    "application/pdf",
} | OFFICE_MIME_TYPES | TEXT_MIME_TYPES | STRUCTURED_TOOL_MIME_TYPES | FONT_MIME_TYPES | EMAIL_MIME_TYPES

# Extension -> canonical mime, so a correctly-named file still uploads when the
# browser/OS mislabels its type (Office files are frequently sent as
# application/octet-stream, and CSV as application/vnd.ms-excel).
_EXT_TO_MIME = {
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "xls": "application/vnd.ms-excel",
    "ods": "application/vnd.oasis.opendocument.spreadsheet",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "doc": "application/msword",
    "odt": "application/vnd.oasis.opendocument.text",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "ppt": "application/vnd.ms-powerpoint",
    "odp": "application/vnd.oasis.opendocument.presentation",
    "csv": "text/csv",
    "txt": "text/plain",
    "xml": "application/xml",
    "zip": "application/zip",
    "pdf": "application/pdf",
    "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
    "gif": "image/gif", "webp": "image/webp",
    "ttf": "font/ttf", "otf": "font/otf", "woff": "font/woff", "woff2": "font/woff2",
    "eml": "message/rfc822",
}
_MIME_TO_EXT = {m: e for e, m in _EXT_TO_MIME.items()}


# --- OpenAI Files API (Office documents) -----------------------------------
#
# The chat model can't read Office bytes from an inline base64 `file_data` (that
# path is PDF-only), but it CAN read them when uploaded to the Files API and
# referenced by file_id. We upload each Office attachment once, cache the id on
# its row, and reuse it across turns. Every upload carries a 30-day
# `expires_after` so OpenAI reclaims the file on its own (users rarely delete
# chats and lambda-erp has no scheduler) — if a stale id is ever referenced we
# simply re-upload, since the bytes stay in our own storage. The per-use cost is
# the file's tokens on the completion, already billed via providers.py; there's
# no separate file fee to book.
_OPENAI_FILE_TTL_SECONDS = 30 * 24 * 3600      # 30 days
_OPENAI_FILE_REUSE_MARGIN = 300               # re-upload if within 5 min of expiry
SPREADSHEET_ROW_WARN_LIMIT = 1000             # OpenAI augments ~1000 rows/sheet

_expires_after_supported = True               # flips off if the API rejects it once

# The single Office spreadsheet mime we can cheaply row-count (openpyxl).
_XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def _openai_client() -> OpenAI:
    """An OpenAI client for Files uploads (a separate call from the chat
    turn; same provider and key, see api/llm_provider.py)."""
    return OpenAI(**client_kwargs(httpx.Timeout(60.0, connect=10.0)))


def _create_openai_file(att: dict):
    """Upload the attachment's bytes to the Files API. Tries once with a 30-day
    `expires_after`; if the SDK/API rejects it (older SDK, or the purpose doesn't
    honor it) we disable it process-wide and fall back to a plain upload so
    attachments keep working (accumulation is then unbounded until a sweep)."""
    global _expires_after_supported
    client = _openai_client()
    file_tuple = (att["filename"], att["data"], att["mime_type"])
    if _expires_after_supported:
        try:
            return client.files.create(
                file=file_tuple,
                purpose="user_data",
                expires_after={"anchor": "created_at", "seconds": _OPENAI_FILE_TTL_SECONDS},
            )
        except Exception as e:  # noqa: BLE001 — unsupported param/purpose -> fall back
            _expires_after_supported = False
            logger.warning("Files API expires_after unsupported (%s); using plain uploads", e)
    return client.files.create(file=file_tuple, purpose="user_data")


def ensure_openai_file(att: dict) -> Optional[str]:
    """Return a currently-valid OpenAI file_id for an Office attachment, uploading
    it (once) when there's no cached id or the cached one is at/near expiry.
    Mutates `att` and persists the id + expiry on the Chat Attachment row.
    Returns None on failure (caller degrades to a text note). Blocking — both
    call sites run it in a worker thread, off the event loop."""
    fid = att.get("openai_file_id")
    exp = att.get("openai_file_expires_at")
    if fid and (not exp or time.time() < int(exp) - _OPENAI_FILE_REUSE_MARGIN):
        return fid
    try:
        uploaded = _create_openai_file(att)
    except Exception as e:  # noqa: BLE001 — surface as "couldn't load", not a 500
        logger.warning("OpenAI file upload failed for %s: %s", att.get("id"), e)
        return None

    new_id = uploaded.id
    new_exp = getattr(uploaded, "expires_at", None)
    att["openai_file_id"] = new_id
    att["openai_file_expires_at"] = new_exp
    try:
        db = get_db()
        db.sql(
            'UPDATE "Chat Attachment" SET openai_file_id = ?, openai_file_expires_at = ? WHERE id = ?',
            [new_id, new_exp, att.get("id")],
        )
        db.conn.commit()
    except Exception as e:  # persistence is best-effort — the id still works this turn
        logger.warning("Could not persist openai_file_id for %s: %s", att.get("id"), e)
    return new_id


def spreadsheet_row_warning(data: bytes, mime: str, filename: str) -> Optional[str]:
    """If an .xlsx has a sheet over the model's ~1000-row augmentation limit,
    return a short user-facing warning (else None). Only .xlsx is inspected —
    openpyxl read-only, dimensions only (NOT a content extraction); other
    spreadsheet formats upload without a row check."""
    if mime != _XLSX_MIME:
        return None
    try:
        wb = openpyxl.load_workbook(io.BytesIO(data), read_only=True)
        worst, worst_sheet = 0, None
        for ws in wb.worksheets:
            rows = ws.max_row or 0
            if rows > worst:
                worst, worst_sheet = rows, ws.title
        wb.close()
    except Exception as e:  # a warning is best-effort — never block the upload
        logger.info("Row-count check skipped for %s: %s", filename, e)
        return None
    if worst > SPREADSHEET_ROW_WARN_LIMIT:
        return (f"Sheet “{worst_sheet}” has {worst:,} rows — the assistant reads about "
                f"{SPREADSHEET_ROW_WARN_LIMIT:,} rows per sheet, so results may be partial. "
                "Split the file or ask about a specific range.")
    return None

# Explicitly configured volumes retain their existing filesystem storage mode.
# Otherwise keep the bytes in the same database transaction as their metadata.
UPLOAD_ROOT = os.environ.get("LAMBDA_ERP_UPLOAD_DIR")


def _ensure_upload_dir(user_id: str) -> str:
    """Create and return the upload directory for a user."""
    path = os.path.join(UPLOAD_ROOT, user_id or "anonymous")
    os.makedirs(path, exist_ok=True)
    return path


def _format_bytes(n: int) -> str:
    """Human-friendly byte count for user-facing error messages."""
    if n >= 1024 * 1024:
        return f"{n / (1024 * 1024):.1f} MB"
    if n >= 1024:
        return f"{n / 1024:.0f} KB"
    return f"{n} B"


def _safe_ext(filename: str, mime: str) -> str:
    """Return a safe file extension based on filename or mime."""
    if filename and "." in filename:
        ext = filename.rsplit(".", 1)[1].lower()
        if len(ext) <= 5 and ext.isalnum():
            return ext
    return _MIME_TO_EXT.get(mime, "bin")


@router.post("/attachments")
async def upload_attachment(
    file: UploadFile = File(...),
    session_id: str = Form(...),
    user: dict = Depends(require_role("viewer")),
):
    """Upload a chat attachment. Returns metadata the client uses to attach it to a message."""
    db = get_db()
    sessions = db.sql('SELECT user_id FROM "Chat Session" WHERE id = ?', [session_id])
    if not sessions or sessions[0].get("user_id") != user.get("name"):
        # Keep foreign session IDs indistinguishable from nonexistent ones.
        raise HTTPException(status_code=404, detail="Chat session not found")

    mime = (file.content_type or "application/octet-stream").lower()
    if mime not in ALLOWED_MIME_TYPES:
        # Browsers/OSes often mislabel Office files (e.g. octet-stream) — fall
        # back to the filename extension so a correctly-named file still uploads.
        ext = file.filename.rsplit(".", 1)[-1].lower() if file.filename and "." in file.filename else ""
        if ext in _EXT_TO_MIME:
            mime = _EXT_TO_MIME[ext]
        else:
            raise HTTPException(
                status_code=400,
                detail=(f"Unsupported file type: {mime or ext or 'unknown'}. Allowed: images, PDF, "
                        "spreadsheets (Excel/CSV/ODS), documents (Word/OpenDocument), "
                        "structured bank files (XML/ZIP) and fonts (TTF/OTF/WOFF/WOFF2)."),
            )

    chunks: list[bytes] = []
    size = 0
    while chunk := await file.read(1024 * 1024):
        size += len(chunk)
        if size > MAX_ATTACHMENT_SIZE:
            raise HTTPException(status_code=413, detail=f"File too large. Maximum {MAX_ATTACHMENT_SIZE // (1024 * 1024)} MB.")
        chunks.append(chunk)
    data = b"".join(chunks)
    if not data:
        raise HTTPException(status_code=400, detail="Empty file.")

    # Tighter cap for public demo visitors: base64-encoded attachments get
    # streamed to the LLM as prompt tokens, so a 10 MB image alone would
    # blow the hourly budget in one call. Reject with a message the
    # frontend surfaces as-is so the visitor can shrink and retry.
    if is_demo_role(user.get("role")):
        demo_cap = demo_max_attachment_bytes()
        if len(data) > demo_cap:
            raise HTTPException(
                status_code=413,
                detail=(
                    f"Demo attachments are limited to {_format_bytes(demo_cap)} "
                    f"(your file is {_format_bytes(len(data))}). "
                    "Please upload a smaller image or PDF."
                ),
            )

    # Sanity-cap the number of attachments per session
    cnt = db.sql('SELECT COUNT(*) as c FROM "Chat Attachment" WHERE session_id = ?', [session_id])
    if cnt and cnt[0]["c"] >= MAX_ATTACHMENTS_PER_SESSION:
        raise HTTPException(status_code=409, detail="Too many attachments in this chat.")

    att_id = uuid.uuid4().hex
    ext = _safe_ext(file.filename or "", mime)
    user_id = user["name"]
    file_path = ""
    if UPLOAD_ROOT:
        upload_dir = _ensure_upload_dir(user_id)
        file_path = os.path.join(upload_dir, f"{att_id}.{ext}")

    try:
        if file_path:
            with open(file_path, "wb") as f:
                f.write(data)
        db.sql(
            'INSERT INTO "Chat Attachment" (id, session_id, user_id, filename, mime_type, size_bytes, file_path, data, created_at) '
            'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [att_id, session_id, user_id, file.filename or f"file.{ext}", mime, len(data), file_path,
             None if file_path else data, now()],
        )
        db.conn.commit()
    except Exception:
        db.conn.rollback()
        if file_path and os.path.isfile(file_path):
            os.remove(file_path)
        raise

    resp = {
        "id": att_id,
        "filename": file.filename or f"file.{ext}",
        "mime_type": mime,
        "size_bytes": len(data),
        "created_at": now(),
    }
    # Advisory (non-blocking): warn if a spreadsheet exceeds the model's
    # per-sheet augmentation limit, so the user knows results may be partial.
    warning = spreadsheet_row_warning(data, mime, file.filename or "")
    if warning:
        resp["warning"] = warning
    return resp


def _attachment_bytes(row: dict) -> bytes | None:
    if row["data"] is not None:
        return bytes(row["data"])
    try:
        with open(row["file_path"], "rb") as f:
            return f.read()
    except FileNotFoundError:
        return None


@router.get("/attachments/{attachment_id}")
def download_attachment(
    attachment_id: str,
    user: dict = Depends(get_current_user),
):
    """Download a chat attachment. Scoped to the owning user."""
    db = get_db()
    rows = db.sql(
        'SELECT filename, mime_type, file_path, data, user_id FROM "Chat Attachment" WHERE id = ?',
        [attachment_id],
    )
    if not rows:
        raise HTTPException(status_code=404, detail="Attachment not found")
    row = rows[0]

    # Owner or admin (public_manager also allowed if it owns the attachment)
    if row["user_id"] != user["name"] and user.get("role") != "admin":
        raise HTTPException(status_code=403, detail="Not authorized")

    data = _attachment_bytes(row)
    if data is None:
        raise HTTPException(status_code=404, detail="File missing on disk")

    return Response(
        content=data,
        media_type=row["mime_type"],
        headers={"Content-Disposition": f'inline; filename="{row["filename"]}"'},
    )


# ---------------------------------------------------------------------------
# Helpers used by the chat thinking loop
# ---------------------------------------------------------------------------


def get_attachments_by_ids(attachment_ids: list[str], user_id: str) -> list[dict]:
    """Fetch attachment metadata + binary data for a list of IDs, scoped to user."""
    if not attachment_ids:
        return []
    db = get_db()
    placeholders = ",".join(["?"] * len(attachment_ids))
    rows = db.sql(
        f'SELECT id, filename, mime_type, file_path, data, size_bytes, '
        f'openai_file_id, openai_file_expires_at FROM "Chat Attachment" '
        f'WHERE id IN ({placeholders}) AND user_id = ?',
        list(attachment_ids) + [user_id],
    )
    result = []
    for row in rows:
        data = _attachment_bytes(row)
        if data is not None:
            result.append({
                "id": row["id"],
                "filename": row["filename"],
                "mime_type": row["mime_type"],
                "size_bytes": row["size_bytes"],
                "openai_file_id": row.get("openai_file_id"),
                "openai_file_expires_at": row.get("openai_file_expires_at"),
                "data": data,
            })
    return result


def build_multimodal_content(attachment: dict) -> dict:
    """Convert an attachment dict (with raw data) into an OpenAI multimodal content part.

    Images go as `image_url`; plain-text files (CSV/TXT) inline as text; PDFs go
    as an inline base64 `file` part; binary Office/OpenDocument files are uploaded
    to the Files API (once, cached) and referenced by `file_id` — OpenAI only
    accepts PDF via inline base64, but reads Office bytes fine by file_id.

    May upload to the Files API (blocking) for an Office file, so both call sites
    run it in a worker thread, off the event loop.
    """
    mime = attachment["mime_type"]
    filename = attachment["filename"]
    if mime.startswith("image/"):
        data_b64 = base64.b64encode(attachment["data"]).decode("ascii")
        return {
            "type": "image_url",
            "image_url": {"url": f"data:{mime};base64,{data_b64}"},
        }
    if mime in STRUCTURED_TOOL_MIME_TYPES:
        return {
            "type": "text",
            "text": (
                f"[Structured attachment: {filename}. Do not retrieve or parse its raw contents in "
                "the conversation; use the dedicated bank-statement preview tool.]"
            ),
        }
    if mime in FONT_MIME_TYPES:
        from api.pdf_fonts import font_file_info
        try:
            font = font_file_info(attachment["data"])
            what = f'family "{font["family"]}", style {font["style"]}, embedding: {font["embedding"]}'
        except ValueError as exc:
            what = str(exc)
        return {"type": "text", "text": (
            f"[Font file: {filename} ({what}; id {attachment['id']}). To print a PDF template with it, "
            "call add_attachment_to_pdf_template with this attachment id.]")}
    if mime in EMAIL_MIME_TYPES:
        return {"type": "text", "text": email_summary(attachment)}
    if mime in TEXT_MIME_TYPES or mime.startswith("text/"):
        text = attachment["data"].decode("utf-8", errors="replace")
        if len(text) > TEXT_ATTACHMENT_LIMIT:
            total_chars = len(text)
            text = (
                text[:TEXT_ATTACHMENT_LIMIT]
                + f"\n[… truncated: showing first {TEXT_ATTACHMENT_LIMIT:,} of {total_chars:,} characters]"
            )
        return {"type": "text", "text": f"[File: {filename}]\n{text}"}
    if mime == "application/pdf":
        data_b64 = base64.b64encode(attachment["data"]).decode("ascii")
        return {
            "type": "file",
            "file": {
                "filename": filename,
                "file_data": f"data:{mime};base64,{data_b64}",
            },
        }
    if mime in OFFICE_MIME_TYPES:
        # Office bytes are read via the Files API (file_id) — but ONLY the
        # Responses API accepts non-PDF file inputs. The Responses path is the
        # default; only degrade gracefully (no hard 400) if someone has pinned
        # the legacy Chat Completions backend via ERP_CHAT_API=chat.
        if os.environ.get("ERP_CHAT_API", "responses").strip().lower() == "chat":
            return {"type": "text",
                    "text": (f"[Attachment “{filename}” is an Office document; the current chat "
                             "backend can only read PDFs and images. Convert it to PDF, or ask an "
                             "admin to enable the Responses backend.]")}
        file_id = ensure_openai_file(attachment)
        if file_id:
            return {"type": "file", "file": {"file_id": file_id}}
        return {"type": "text",
                "text": f"[Attachment “{filename}” couldn’t be loaded for analysis — please re-upload it.]"}
    return {"type": "text", "text": f"[Unsupported attachment: {filename}]"}


def email_summary(attachment: dict) -> str:
    """Readable form of an .eml attachment: headers, text body and attached files."""
    import html as html_module
    import re
    from email import policy
    from email.parser import BytesParser

    message = BytesParser(policy=policy.default).parsebytes(attachment["data"])
    head = [f"{key}: {message[key]}" for key in ("From", "To", "Cc", "Date", "Subject", "Message-ID") if message[key]]
    body = message.get_body(preferencelist=("plain", "html"))
    text = ""
    if body is not None:
        try:
            text = body.get_content()
        except (LookupError, ValueError):
            text = body.get_payload(decode=True).decode("utf-8", errors="replace") if body.get_payload(decode=True) else ""
        if body.get_content_subtype() == "html":
            text = re.sub(r"(?is)<(script|style)[^>]*>.*?</\1>", " ", text)
            text = html_module.unescape(re.sub(r"(?s)<[^>]+>", " ", text))
            text = re.sub(r"[ \t]+", " ", text)
    files = []
    for part in message.iter_attachments():
        payload = part.get_payload(decode=True) or b""
        files.append(f"- {part.get_filename() or '(ohne Namen)'} ({part.get_content_type()}, {len(payload)} Bytes"
                     + (", inline" if part.get_content_disposition() == "inline" else "") + ")")
    text = text.strip()
    if len(text) > EMAIL_TEXT_LIMIT:
        text = text[:EMAIL_TEXT_LIMIT] + "\n[… gekürzt]"
    return (f"[E-mail file: {attachment['filename']} (attachment id {attachment.get('id', '?')})]\n"
            + "\n".join(head) + "\n\n" + (text or "(kein Text)")
            + ("\n\nAttached files (not shown here):\n" + "\n".join(files) if files else ""))


def list_session_attachments(session_id: str, user_id: str) -> list[dict]:
    """Return metadata (no data) for all attachments in a session."""
    db = get_db()
    rows = db.sql(
        'SELECT id, filename, mime_type, size_bytes, created_at FROM "Chat Attachment" '
        'WHERE session_id = ? AND user_id = ? ORDER BY created_at DESC',
        [session_id, user_id],
    )
    return [dict(r) for r in rows]


def delete_session_attachments(session_id: str) -> None:
    """Delete all attachments (DB + files) for a session. Used on chat clear/delete."""
    db = get_db()
    rows = db.sql('SELECT file_path FROM "Chat Attachment" WHERE session_id = ? AND length(file_path) > 0', [session_id])
    for r in rows:
        try:
            os.remove(r["file_path"])
        except OSError:
            pass
    db.sql('DELETE FROM "Chat Attachment" WHERE session_id = ?', [session_id])
    db.conn.commit()
