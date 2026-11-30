"""E-mail files (.eml) as chat attachments: accepted, and shown to the model as
headers, readable text and a list of attached files (never the raw MIME source).

Synthetic data only. Run:
    python -m tests.test_chat_email_attachment
"""
import os
from email import policy
from email.message import EmailMessage


def _mail(html=False):
    message = EmailMessage()
    message["From"] = "Praxis Synthetic <praxis@example.test>"
    message["To"] = "Orders <orders@example.test>"
    message["Date"] = "Thu, 26 Nov 2026 08:15:00 +0100"
    message["Subject"] = "Materialbestellung"
    if html:
        message.set_content("<html><style>p{}</style><body><p>Bitte 1 Box Handschuhe M</p>"
                            "<script>alert(1)</script></body></html>", subtype="html")
    else:
        message.set_content("Guten Tag\nBitte 1 Box Handschuhe M.\nNormale Wochenlieferung am Dienstag.\n")
    message.add_attachment(b"\x89PNG" + b"x" * 5000, maintype="image", subtype="png", filename="logo.png")
    return message.as_bytes(policy=policy.SMTP)


def main():
    os.environ.setdefault("JWT_SECRET_KEY", "test-secret-not-for-prod")
    from api.attachments import ALLOWED_MIME_TYPES, _EXT_TO_MIME, build_multimodal_content, email_summary

    assert "message/rfc822" in ALLOWED_MIME_TYPES and _EXT_TO_MIME["eml"] == "message/rfc822"
    raw = _mail()
    text = email_summary({"id": "att-1", "filename": "bestellung.eml", "data": raw})
    for expected in ("From: Praxis Synthetic <praxis@example.test>", "Subject: Materialbestellung",
                     "Normale Wochenlieferung am Dienstag", "logo.png (image/png", "attachment id att-1"):
        assert expected in text, (expected, text)
    assert "iVBOR" not in text and "base64" not in text.lower(), text  # no encoded attachment bytes
    part = build_multimodal_content({"id": "att-1", "filename": "bestellung.eml", "data": raw, "mime_type": "message/rfc822"})
    assert part["type"] == "text" and "Wochenlieferung" in part["text"]

    html = email_summary({"id": "att-2", "filename": "html.eml", "data": _mail(html=True)})
    assert "Bitte 1 Box Handschuhe M" in html and "alert(1)" not in html and "<p>" not in html, html

    broken = email_summary({"id": "att-3", "filename": "leer.eml", "data": b"Subject: nur Kopf\r\n\r\n"})
    assert "Subject: nur Kopf" in broken
    print("chat e-mail attachments: OK")


if __name__ == "__main__":
    main()
