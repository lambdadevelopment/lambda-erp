/**
 * Pure date-time range parsing, formatting, and calendar grid helpers for the
 * Token Spend period selector (matching the lambda.dev/usage UX).
 */

const RANGE_SPLIT_RE = /\s+(?:–|—|→|->|to)\s+/i;
const DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Format a Date in local time as `yyyy-mm-dd HH:MM`. */
export function formatDateTimeLocal(date: Date): string {
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  );
}

/** Format a `[start, end]` range as `yyyy-mm-dd HH:MM – yyyy-mm-dd HH:MM`. */
export function formatRangeInput(start: Date, end: Date): string {
  return `${formatDateTimeLocal(start)} – ${formatDateTimeLocal(end)}`;
}

/**
 * Parse a local `yyyy-mm-dd HH:MM[:SS]` or bare `yyyy-mm-dd` string.
 * Rejects invalid calendar dates (e.g. `2026-02-30`) and out-of-range times.
 */
export function parseDateTimeLocal(
  raw: string,
  fallbackTime: [number, number, number, number?] = [0, 0, 0],
): Date | null {
  const m = raw.trim().match(DATE_TIME_RE);
  if (!m) return null;

  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hasTime = m[4] !== undefined;
  const hour = hasTime ? Number(m[4]) : fallbackTime[0];
  const minute = hasTime ? Number(m[5]) : fallbackTime[1];
  const second = m[6] !== undefined ? Number(m[6]) : hasTime ? 0 : fallbackTime[2];

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }

  // A bare date as range end means the whole day, through its last millisecond.
  const millisecond = hasTime ? 0 : fallbackTime[3] ?? 0;
  const d = new Date(year, month - 1, day, hour, minute, second, millisecond);
  // Guard against JS Date silently rolling over e.g. Feb 30 -> Mar 2.
  if (
    d.getFullYear() !== year ||
    d.getMonth() !== month - 1 ||
    d.getDate() !== day
  ) {
    return null;
  }
  return d;
}

/**
 * Parse a typed date-time range such as:
 *   - `2026-12-01 09:00 – 2026-12-15 17:30`
 *   - `2026-12-01 -> 2026-12-15`
 *   - `2026-12-01T00:00 to 2026-12-02T12:00`
 *
 * Bare dates default to `00:00:00` for start and `23:59:59.999` for end (the
 * whole day; see `exclusiveEndSeconds` for what is sent to the server).
 * Returns `null` if syntax is invalid or `end <= start`.
 */
export function parseRangeInput(text: string): [Date, Date] | null {
  const parts = text.trim().split(RANGE_SPLIT_RE);
  if (parts.length !== 2) return null;

  const start = parseDateTimeLocal(parts[0], [0, 0, 0]);
  const end = parseDateTimeLocal(parts[1], [23, 59, 59, 999]);
  if (!start || !end) return null;
  if (end.getTime() <= start.getTime()) return null;

  return [start, end];
}

/** Compute `[now - durationMs, now]`. */
export function presetRange(durationMs: number, now: Date = new Date()): [Date, Date] {
  const end = new Date(now.getTime());
  const start = new Date(end.getTime() - durationMs);
  return [start, end];
}

/** Compare two `[start, end]` ranges at second resolution. */
export function rangesEqual(a: [Date, Date], b: [Date, Date]): boolean {
  return (
    Math.floor(a[0].getTime() / 1000) === Math.floor(b[0].getTime() / 1000) &&
    Math.floor(a[1].getTime() / 1000) === Math.floor(b[1].getTime() / 1000)
  );
}

/** Local midnight for a Date. */
export function startOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

/** Local 23:59:59.999 for a Date: the last moment of the day. */
export function endOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
}

/**
 * The server treats a custom range end as exclusive. A range end shown as
 * "23:59" (really 23:59:59.999) is sent as the next midnight, so the last
 * second of the day is counted and nothing of the next day.
 */
export function exclusiveEndSeconds(end: Date): number {
  return (end.getTime() + 1) / 1000;
}

export function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/**
 * Build a 42-day (6 rows x 7 columns) Monday-first calendar grid for a month.
 * `month` is 0-indexed (0 = January).
 */
export function buildMonthGrid(year: number, month: number): Date[] {
  const firstOfMonth = new Date(year, month, 1);
  // Convert JS Sun=0..Sat=6 into Mon=0..Sun=6.
  const leadingDays = (firstOfMonth.getDay() + 6) % 7;
  const gridStart = new Date(year, month, 1 - leadingDays);
  const days: Date[] = [];
  for (let i = 0; i < 42; i++) {
    days.push(
      new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i),
    );
  }
  return days;
}
