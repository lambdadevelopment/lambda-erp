import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Calendar, ChevronLeft, ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import {
  buildMonthGrid,
  endOfLocalDay,
  formatRangeInput,
  isSameLocalDay,
  parseRangeInput,
  rangesEqual,
  startOfLocalDay,
} from "@/lib/date-time-range";

export interface DateTimeRangePickerProps {
  label?: string;
  start: Date;
  end: Date;
  onCommit: (start: Date, end: Date) => void;
  disabled?: boolean;
  className?: string;
}

const INPUT_FORMAT = "yyyy-mm-dd HH:MM – yyyy-mm-dd HH:MM";

/** Monday-first short weekday names and month names in the app language. */
function calendarNames(language: string) {
  const weekday = new Intl.DateTimeFormat(language, { weekday: "short" });
  const month = new Intl.DateTimeFormat(language, { month: "long" });
  // 2024-01-01 was a Monday.
  const weekdays = Array.from({ length: 7 }, (_, i) => weekday.format(new Date(2024, 0, 1 + i)).replace(/\.$/, ""));
  const months = Array.from({ length: 12 }, (_, i) => month.format(new Date(2024, i, 1)));
  return { weekdays, months };
}

/**
 * Always-visible date-time range input with an interactive Monday-first
 * calendar range popover and direct keyboard editing (matching lambda.dev/usage).
 *
 * - Clicking/focusing opens the calendar popover to pick a start & end day.
 * - Typing `yyyy-mm-dd HH:MM – yyyy-mm-dd HH:MM` (or bare `yyyy-mm-dd` dates
 *   separated by `–`, `—`, `->`, `→`, or `to`) commits on Enter or blur.
 * - Invalid edits or Escape revert cleanly to the last committed range.
 */
export function DateTimeRangePicker({
  label,
  start,
  end,
  onCommit,
  disabled,
  className,
}: DateTimeRangePickerProps) {
  const inputId = useId();
  const { t, i18n } = useTranslation();
  const { weekdays: WEEKDAYS, months: MONTH_NAMES } = useMemo(() => calendarNames(i18n.language || "en"), [i18n.language]);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const formattedProp = useMemo(() => formatRangeInput(start, end), [start, end]);
  const [text, setText] = useState(formattedProp);
  // Whether the text holds an uncommitted edit. Kept in a ref as well: Enter commits and
  // then blurs, and the blur handler must see the commit at once (state would be stale
  // in that same event), otherwise the range is committed twice.
  const [, setDirtyState] = useState(false);
  const dirtyRef = useRef(false);
  const setDirty = (value: boolean) => {
    dirtyRef.current = value;
    setDirtyState(value);
  };
  const [open, setOpen] = useState(false);

  // Calendar view month (year, 0-indexed month), anchored to the end date.
  const [viewYear, setViewYear] = useState(() => end.getFullYear());
  const [viewMonth, setViewMonth] = useState(() => end.getMonth());

  // First click in the calendar sets `draftStart`; second click commits.
  const [draftStart, setDraftStart] = useState<Date | null>(null);
  const [hoverDay, setHoverDay] = useState<Date | null>(null);

  // Keep input text synced when parent changes the range (e.g. preset change or Refresh).
  useEffect(() => {
    setText(formattedProp);
    setDirty(false);
  }, [formattedProp]);

  // Close popover on click outside.
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
        setDraftStart(null);
        setHoverDay(null);
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [open]);

  const openPopover = () => {
    if (disabled) return;
    setViewYear(end.getFullYear());
    setViewMonth(end.getMonth());
    setDraftStart(null);
    setHoverDay(null);
    setOpen(true);
  };

  const commitTypedText = () => {
    if (!dirtyRef.current) return;
    const parsed = parseRangeInput(text);
    if (parsed) {
      const [nextStart, nextEnd] = parsed;
      setText(formatRangeInput(nextStart, nextEnd));
      setDirty(false);
      if (!rangesEqual([start, end], [nextStart, nextEnd])) {
        onCommit(nextStart, nextEnd);
      }
    } else {
      // Revert invalid edit to last valid range.
      setText(formattedProp);
      setDirty(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commitTypedText();
      setOpen(false);
      setDraftStart(null);
      inputRef.current?.blur();
    } else if (e.key === "Escape") {
      e.preventDefault();
      setText(formattedProp);
      setDirty(false);
      setOpen(false);
      setDraftStart(null);
      inputRef.current?.blur();
    }
  };

  const handleContainerBlur = (e: React.FocusEvent<HTMLDivElement>) => {
    // Only commit/close when focus leaves the entire picker (input + popover).
    if (!containerRef.current?.contains(e.relatedTarget as Node | null)) {
      commitTypedText();
      setOpen(false);
      setDraftStart(null);
      setHoverDay(null);
    }
  };

  const handleDayClick = (day: Date) => {
    if (!draftStart) {
      setDraftStart(startOfLocalDay(day));
      return;
    }

    const a = startOfLocalDay(draftStart);
    const b = startOfLocalDay(day);
    const [first, second] = a.getTime() <= b.getTime() ? [a, b] : [b, a];
    const nextStart = startOfLocalDay(first);
    const nextEnd = endOfLocalDay(second);

    setDraftStart(null);
    setHoverDay(null);
    setOpen(false);
    setText(formatRangeInput(nextStart, nextEnd));
    setDirty(false);
    if (!rangesEqual([start, end], [nextStart, nextEnd])) {
      onCommit(nextStart, nextEnd);
    }
  };

  const shiftMonth = (delta: number) => {
    const next = new Date(viewYear, viewMonth + delta, 1);
    setViewYear(next.getFullYear());
    setViewMonth(next.getMonth());
  };

  const jumpToToday = () => {
    const today = new Date();
    setViewYear(today.getFullYear());
    setViewMonth(today.getMonth());
  };

  const days = useMemo(() => buildMonthGrid(viewYear, viewMonth), [viewYear, viewMonth]);
  const today = useMemo(() => startOfLocalDay(new Date()), []);

  // Visual highlight bounds (either live draft+hover or committed range).
  const [hlStart, hlEnd] = useMemo<[Date, Date]>(() => {
    if (draftStart) {
      const target = hoverDay ? startOfLocalDay(hoverDay) : draftStart;
      return draftStart.getTime() <= target.getTime()
        ? [draftStart, target]
        : [target, draftStart];
    }
    return [startOfLocalDay(start), startOfLocalDay(end)];
  }, [draftStart, hoverDay, start, end]);

  return (
    <div
      ref={containerRef}
      onBlur={handleContainerBlur}
      className={cn("relative", className)}
    >
      {label && (
        <label
          htmlFor={inputId}
          className="mb-1.5 block text-sm font-medium text-fg"
        >
          {label}
        </label>
      )}
      <div className="relative">
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          value={text}
          disabled={disabled}
          autoComplete="off"
          spellCheck={false}
          placeholder={INPUT_FORMAT}
          title={t("dateRangePicker.hint", { format: INPUT_FORMAT })}
          onFocus={openPopover}
          onClick={() => {
            if (!open) openPopover();
          }}
          onChange={(e) => {
            setText(e.target.value);
            setDirty(true);
          }}
          onKeyDown={handleKeyDown}
          className={cn(
            "block h-10 w-full min-w-[280px] rounded-lg bg-surface pl-3 pr-9 text-sm tabular-nums text-fg",
            "ring-1 ring-line transition-all",
            "placeholder:text-fg-muted/70",
            "focus:outline-none focus:ring-2 focus:ring-brand/30",
            "disabled:cursor-not-allowed disabled:bg-surface-subtle disabled:text-fg-muted",
          )}
        />
        <button
          type="button"
          tabIndex={-1}
          disabled={disabled}
          aria-label={t("dateRangePicker.toggle")}
          onMouseDown={(e) => {
            // Prevent input blur before toggling.
            e.preventDefault();
          }}
          onClick={() => {
            if (open) {
              setOpen(false);
              setDraftStart(null);
            } else {
              openPopover();
              inputRef.current?.focus();
            }
          }}
          className="absolute inset-y-0 right-0 flex items-center px-2.5 text-fg-muted hover:text-fg disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Calendar className="h-4 w-4" />
        </button>
      </div>

      {open && (
        <div
          role="dialog"
          aria-label={t("dateRangePicker.select")}
          onMouseDown={(e) => {
            // Keep focus inside the picker while interacting with calendar buttons.
            e.preventDefault();
          }}
          className="absolute right-0 z-30 mt-1.5 w-[276px] rounded-xl border border-line bg-surface p-3 shadow-card-hover"
        >
          {/* Month navigation */}
          <div className="mb-2 flex items-center justify-between">
            <button
              type="button"
              onClick={() => shiftMonth(-1)}
              aria-label={t("dateRangePicker.previousMonth")}
              className="flex h-7 w-7 items-center justify-center rounded-md text-fg-muted hover:bg-surface-subtle hover:text-fg"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <div className="text-sm font-medium text-fg">
              {MONTH_NAMES[viewMonth]} {viewYear}
            </div>
            <button
              type="button"
              onClick={() => shiftMonth(1)}
              aria-label={t("dateRangePicker.nextMonth")}
              className="flex h-7 w-7 items-center justify-center rounded-md text-fg-muted hover:bg-surface-subtle hover:text-fg"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>

          {/* Monday-first neutral weekday headers (matching lambda.dev/usage) */}
          <div className="mb-1 grid grid-cols-7 text-center">
            {WEEKDAYS.map((wd) => (
              <div
                key={wd}
                className="py-1 text-[11px] font-medium uppercase tracking-wide text-fg-muted"
              >
                {wd}
              </div>
            ))}
          </div>

          {/* 6x7 day grid */}
          <div
            className="grid grid-cols-7 gap-y-0.5 text-center"
            onMouseLeave={() => setHoverDay(null)}
          >
            {days.map((day) => {
              const inViewMonth = day.getMonth() === viewMonth;
              const dayMs = day.getTime();
              const isStart = isSameLocalDay(day, hlStart);
              const isEnd = isSameLocalDay(day, hlEnd);
              const isEndpoint = isStart || isEnd;
              const isInRange = dayMs > hlStart.getTime() && dayMs < hlEnd.getTime();
              const isToday = isSameLocalDay(day, today);

              return (
                <button
                  key={`${day.getFullYear()}-${day.getMonth()}-${day.getDate()}`}
                  type="button"
                  onClick={() => handleDayClick(day)}
                  onMouseEnter={() => {
                    if (draftStart) setHoverDay(day);
                  }}
                  className={cn(
                    "relative flex h-8 w-full items-center justify-center text-xs tabular-nums transition-colors",
                    isEndpoint &&
                      "z-10 rounded-md bg-brand font-semibold text-brand-fg",
                    isInRange && "bg-brand/10 text-fg",
                    !isEndpoint &&
                      !isInRange &&
                      (inViewMonth
                        ? "rounded-md text-fg hover:bg-surface-subtle"
                        : "rounded-md text-fg-muted/40 hover:bg-surface-subtle"),
                    isToday && !isEndpoint && "font-semibold ring-1 ring-inset ring-brand/40",
                  )}
                >
                  {day.getDate()}
                </button>
              );
            })}
          </div>

          {/* Footer helper */}
          <div className="mt-2.5 flex items-center justify-between border-t border-line pt-2 text-[11px] text-fg-muted">
            <span>
              {draftStart ? t("dateRangePicker.selectEnd") : t("dateRangePicker.instructions")}
            </span>
            <button
              type="button"
              onClick={jumpToToday}
              className="font-medium text-brand hover:underline"
            >
              {t("dateRangePicker.today")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
