import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

const {
  buildMonthGrid,
  endOfLocalDay,
  exclusiveEndSeconds,
  formatDateTimeLocal,
  formatRangeInput,
  parseDateTimeLocal,
  parseRangeInput,
  presetRange,
  rangesEqual,
} = await import(
  pathToFileURL(path.join(frontendDir, "src/lib/date-time-range.ts")).href
);

test("formatDateTimeLocal & formatRangeInput match lambda.dev/usage format", () => {
  const start = new Date(2026, 11, 1, 9, 5, 0);
  const end = new Date(2026, 11, 15, 18, 30, 0);
  assert.equal(formatDateTimeLocal(start), "2026-12-01 09:05");
  assert.equal(
    formatRangeInput(start, end),
    "2026-12-01 09:05 – 2026-12-15 18:30",
  );
});

test("parseRangeInput accepts all lambda.dev/usage separators and date-time forms", () => {
  const samples = [
    "2026-12-01 09:00 – 2026-12-15 17:30",
    "2026-12-01 09:00 — 2026-12-15 17:30",
    "2026-12-01 09:00 -> 2026-12-15 17:30",
    "2026-12-01 09:00 → 2026-12-15 17:30",
    "2026-12-01T09:00 to 2026-12-15T17:30",
    "2026-12-01 09:00:00 TO 2026-12-15 17:30:00",
  ];
  for (const s of samples) {
    const parsed = parseRangeInput(s);
    assert.ok(parsed, `should parse: ${s}`);
    assert.equal(formatRangeInput(parsed[0], parsed[1]), "2026-12-01 09:00 – 2026-12-15 17:30");
  }
});

test("parseRangeInput supports bare dates and same-day bare dates", () => {
  const parsed = parseRangeInput("2026-12-10 -> 2026-12-10");
  assert.ok(parsed);
  assert.equal(formatRangeInput(parsed[0], parsed[1]), "2026-12-10 00:00 – 2026-12-10 23:59");
  assert.equal(parsed[1].getSeconds(), 59);
  assert.equal(parsed[1].getMilliseconds(), 999);
});

test("parseRangeInput rejects invalid dates, reversed ranges, and junk", () => {
  assert.equal(parseDateTimeLocal("2026-02-30 12:00"), null);
  assert.equal(parseDateTimeLocal("2026-12-15 25:00"), null);
  assert.equal(parseRangeInput("2026-12-15 12:00 – 2026-12-10 12:00"), null);
  assert.equal(parseRangeInput("2026-12-15 12:00 – 2026-12-15 12:00"), null);
  assert.equal(parseRangeInput("not a range"), null);
});

test("presetRange & rangesEqual compute expected bounds", () => {
  const now = new Date(2026, 11, 15, 18, 0, 0);
  const r = presetRange(3600_000, now);
  assert.equal(formatRangeInput(r[0], r[1]), "2026-12-15 17:00 – 2026-12-15 18:00");
  assert.equal(rangesEqual(r, [new Date(2026, 11, 15, 17, 0, 0), new Date(2026, 11, 15, 18, 0, 0)]), true);
  assert.equal(rangesEqual(r, [new Date(2026, 11, 15, 16, 0, 0), new Date(2026, 11, 15, 18, 0, 0)]), false);
});

test("buildMonthGrid starts on Monday and has 42 days", () => {
  // Dec 2026 starts on Tuesday (2026-12-01), so grid starts Mon 2026-11-30.
  const grid = buildMonthGrid(2026, 11);
  assert.equal(grid.length, 42);
  assert.equal(grid[0].getDay(), 1); // Monday
  assert.equal(grid[0].getFullYear(), 2026);
  assert.equal(grid[0].getMonth(), 10); // Nov
  assert.equal(grid[0].getDate(), 30);
  assert.equal(grid[1].getMonth(), 11); // Dec 1
  assert.equal(grid[1].getDate(), 1);
});


test("a whole-day end is sent as the next midnight (exclusive), so the last second counts", () => {
  const end = endOfLocalDay(new Date(2026, 11, 10, 12, 0));
  assert.equal(exclusiveEndSeconds(end), new Date(2026, 11, 11, 0, 0, 0, 0).getTime() / 1000);
  // A typed minute ("17:30") stays exactly that minute's start, plus the exclusive millisecond.
  const typed = parseDateTimeLocal("2026-12-10 17:30");
  assert.equal(typed.getMilliseconds(), 0);
});
