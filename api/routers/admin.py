"""Admin-only observability endpoints.

Currently exposes the demo spend overview. Add future admin-only
reports here to keep `require_admin`-gated routes together.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import math
import time

from fastapi import APIRouter, Depends, HTTPException, Query

from api.auth import require_admin
from api.demo_limits import init_schema, limiter
from lambda_erp.database import get_db


router = APIRouter(prefix="/admin", tags=["admin"])


# Fixed windows the UI offers. Ordered for display.
_WINDOWS = [
    ("5m", 5 * 60),
    ("1h", 3600),
    ("2h", 2 * 3600),
    ("4h", 4 * 3600),
    ("12h", 12 * 3600),
    ("24h", 24 * 3600),
    ("7d", 7 * 24 * 3600),
    ("30d", 30 * 24 * 3600),
    ("1y", 365 * 24 * 3600),
]


def _parse_date_bound(raw: str, *, end_of_day: bool = False) -> float:
    """Parse YYYY-MM-DD or ISO-8601 datetime into a UTC Unix timestamp."""
    text = raw.strip()
    if len(text) == 10 and text[4] == "-" and text[7] == "-":
        dt = datetime.strptime(text, "%Y-%m-%d").replace(tzinfo=timezone.utc)
        if end_of_day:
            dt = dt + timedelta(days=1)
        return dt.timestamp()
    iso = text[:-1] + "+00:00" if text.endswith("Z") else text
    dt = datetime.fromisoformat(iso)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def _range_totals(start_ts: float, end_ts: float | None = None, *, inclusive_start: bool = False) -> dict:
    db = get_db()
    if end_ts is None:
        where = "ts >= ?" if inclusive_start else "ts > ?"
        params: tuple = (start_ts,)
    else:
        # A custom period ends exclusively: `to_date` 2026-12-15 counts everything before
        # 2026-12-16 00:00, including the last second of the day, and nothing after it.
        where = "ts >= ? AND ts < ?" if inclusive_start else "ts > ? AND ts < ?"
        params = (start_ts, end_ts)

    totals = db.conn.execute(
        'SELECT '
        '  COALESCE(SUM(cost_usd), 0) AS total_usd, '
        '  COALESCE(SUM(CASE WHEN role = \'public_manager\' THEN cost_usd ELSE 0 END), 0) AS demo_usd, '
        '  COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens, '
        '  COALESCE(SUM(completion_tokens), 0) AS completion_tokens, '
        '  COUNT(*) AS call_count, '
        '  COUNT(DISTINCT ip) AS unique_ips '
        f'FROM "Demo Spend Log" WHERE {where}',
        params,
    ).fetchone()

    by_provider_rows = db.conn.execute(
        'SELECT provider, '
        '  COALESCE(SUM(cost_usd), 0) AS cost_usd, '
        '  COUNT(*) AS call_count, '
        '  COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens, '
        '  COALESCE(SUM(completion_tokens), 0) AS completion_tokens '
        f'FROM "Demo Spend Log" WHERE {where} GROUP BY provider',
        params,
    ).fetchall()

    by_provider = {
        (row["provider"] or "unknown"): {
            "cost_usd": round(row["cost_usd"], 6),
            "call_count": int(row["call_count"]),
            "prompt_tokens": int(row["prompt_tokens"]),
            "completion_tokens": int(row["completion_tokens"]),
        }
        for row in by_provider_rows
    }

    return {
        "total_usd": round(totals["total_usd"], 6),
        "demo_usd": round(totals["demo_usd"], 6),
        "prompt_tokens": int(totals["prompt_tokens"]),
        "completion_tokens": int(totals["completion_tokens"]),
        "call_count": int(totals["call_count"]),
        "unique_ips": int(totals["unique_ips"] or 0),
        "by_provider": by_provider,
    }


def _window_totals(now: float, seconds: int) -> dict:
    return _range_totals(now - seconds)


@router.get("/demo-spend")
def demo_spend_overview(
    from_ts: float | None = Query(None),
    to_ts: float | None = Query(None),
    from_date: str | None = Query(None),
    to_date: str | None = Query(None),
    _user: dict = Depends(require_admin),
):
    """Per-window spend breakdown, optional custom period, caps, and top-10 IPs over 24h.

    Only `public_manager` spend counts against the demo cap — `demo_usd`
    in each window is the number the global cap compares against. Non-
    demo calls (your own admin/manager sessions) are included in
    `total_usd` so you can see the full model bill from this deployment,
    including historical provider rows recorded before a provider change.

    Pass ``from_ts``/``to_ts`` (Unix epoch seconds) or ``from_date``/``to_date``
    (YYYY-MM-DD or ISO-8601) to also compute a ``custom`` spend window. The start
    is inclusive and the end exclusive; a bare ``to_date`` includes that whole day.
    """
    init_schema()
    now = time.time()

    custom = None
    if any(v is not None for v in (from_ts, to_ts, from_date, to_date)):
        try:
            start_ts = float(from_ts) if from_ts is not None else (
                _parse_date_bound(from_date, end_of_day=False) if from_date else None
            )
            end_ts = float(to_ts) if to_ts is not None else (
                _parse_date_bound(to_date, end_of_day=True) if to_date else now
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=f"Invalid custom range: {exc}") from exc
        if start_ts is None:
            raise HTTPException(status_code=422, detail="from_ts or from_date is required for a custom range.")
        if not (math.isfinite(start_ts) and math.isfinite(end_ts)):
            raise HTTPException(status_code=422, detail="Custom range bounds must be finite numbers.")
        if end_ts <= start_ts:
            raise HTTPException(status_code=422, detail="End of range must be after start of range.")
        custom = {
            **_range_totals(start_ts, end_ts, inclusive_start=True),
            "start_ts": start_ts,
            "end_ts": end_ts,
            "hours": max((end_ts - start_ts) / 3600.0, 1.0 / 3600.0),
        }

    windows = {name: _window_totals(now, seconds) for name, seconds in _WINDOWS}

    db = get_db()
    top_ip_rows = db.conn.execute(
        'SELECT ip, role, '
        '  COALESCE(SUM(cost_usd), 0) AS cost_usd, '
        '  COUNT(*) AS call_count '
        'FROM "Demo Spend Log" WHERE ts > ? '
        'GROUP BY ip, role '
        'ORDER BY cost_usd DESC '
        'LIMIT 10',
        (now - 24 * 3600,),
    ).fetchall()
    top_ips_24h = [
        {
            "ip": row["ip"] or "unknown",
            "role": row["role"],
            "cost_usd": round(row["cost_usd"], 6),
            "call_count": int(row["call_count"]),
        }
        for row in top_ip_rows
    ]

    result = {
        "caps": {
            "global_hourly_usd": limiter.global_hourly_usd,
            "per_ip_hourly_usd": limiter.per_ip_hourly_usd,
        },
        "windows": windows,
        "top_ips_24h": top_ips_24h,
    }
    if custom is not None:
        result["custom"] = custom
    return result
