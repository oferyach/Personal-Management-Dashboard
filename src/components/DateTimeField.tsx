"use client";

import { useEffect, useRef, useState } from "react";

import { wallParts } from "@/lib/dateFormat";

/**
 * A date-and-time field drawn as a plain `DD/MM/YYYY HH:mm` stamp plus a popup picker
 * this component renders itself.
 *
 * The browser's native `datetime-local` control was replaced because neither its
 * on-screen value nor its popup can be pinned to 24-hour: both follow the browser's
 * language, and no HTML attribute overrides that, so an AM/PM locale shows AM/PM and
 * month-before-day no matter what the app promises. The requirement is 24-hour
 * `DD/MM/YYYY` everywhere, so the control is drawn here instead. The field is a text
 * input holding `DD/MM/YYYY HH:mm` — a shape no locale reorders and no clock converts,
 * and exactly what `wallTextToIsoShape` (localInput.ts) parses back — and the calendar
 * button opens a month grid with a 24-hour time row. One popup for the whole date and
 * time, never separate dropdowns for day, month, year and time.
 *
 * The text input is controlled and typeable, and server-rendered with its value, so the
 * form still submits with JavaScript disabled (spec §4); the popup is the enhancement on
 * top. `dir="ltr"` on purpose: DD/MM/YYYY and HH:mm read left to right even in a
 * right-to-left interface, and mixing the two is how a day and a month get swapped.
 */

/** One wall clock, split into numbers the popup can edit. */
interface Wall {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

const pad = (n: number): string => String(n).padStart(2, "0");

const clamp = (n: number, low: number, high: number): number =>
  Number.isNaN(n) ? low : Math.max(low, Math.min(high, Math.round(n)));

/** Parses the field's own `DD/MM/YYYY HH:mm` shape; null when it is not that. */
function parseWall(text: string): Wall | null {
  const matched = /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2})$/.exec(text.trim());
  if (matched === null) return null;
  return {
    day: Number(matched[1]),
    month: Number(matched[2]),
    year: Number(matched[3]),
    hour: Number(matched[4]),
    minute: Number(matched[5]),
  };
}

/**
 * The `DD/MM/YYYY HH:mm` stamp for a value, in the reader's zone.
 *
 * Built from `wallParts`, not `formatWallText`, on purpose: `wallParts` reads a value
 * that is already a wall clock - the calendar grid prefills `2026-12-13T09:00`, with no
 * offset - field by field, while `formatWallText` would push it through `new Date` and
 * re-convert it from the browser's zone, shifting the hour for any reader whose browser
 * is not already in that zone. A real instant is converted to `timeZone` either way, so
 * this is the one shape that is correct for both.
 */
function stampOf(value: string | Date | null | undefined, timeZone: string): string {
  const parts = wallParts(value, timeZone);
  if (parts === null) return "";
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}`;
}

/** The wall clock the popup opens on: the value's own parts, or now when the field is empty. */
function toWall(value: string | Date | null | undefined, timeZone: string): Wall {
  const seed = value === null || value === undefined || value === "" ? new Date() : value;
  const parts = wallParts(seed, timeZone);
  if (parts !== null) {
    return {
      year: Number(parts.year),
      month: Number(parts.month),
      day: Number(parts.day),
      hour: Number(parts.hour),
      minute: Number(parts.minute),
    };
  }
  const now = new Date();
  return {
    year: now.getFullYear(),
    month: now.getMonth() + 1,
    day: now.getDate(),
    hour: now.getHours(),
    minute: now.getMinutes(),
  };
}

/** Renders a wall clock back to the field's stamp shape. */
function wallStamp(wall: Wall): string {
  return `${pad(wall.day)}/${pad(wall.month)}/${wall.year} ${pad(wall.hour)}:${pad(wall.minute)}`;
}

export function DateTimeField({
  name,
  value,
  timeZone,
  id,
}: {
  /** The form field name. Submitted as one `DD/MM/YYYY HH:mm` text value. */
  name: string;
  /** The instant to open on, or null for an empty field. */
  value: string | Date | null | undefined;
  /** The reader's zone. The picker shows and submits this zone's wall clock. */
  timeZone: string;
  id?: string;
}) {
  const [open, setOpen] = useState(false);
  const [wall, setWall] = useState<Wall>(() => toWall(value, timeZone));
  // The box is controlled by this string, so free typing is preserved verbatim and the
  // popup writes back through it. `wall` is the structured clock the grid and time row
  // read; the two are kept in step by `applyWall` and by the input's own change handler.
  const [text, setText] = useState(() => stampOf(value, timeZone));
  const [cursor, setCursor] = useState(() => new Date(wall.year, wall.month - 1, 1));
  // Digits the reader is mid-way through typing in the time row, kept separate from the
  // committed clock so a half-typed hour is not reformatted under them.
  const [hourDraft, setHourDraft] = useState<string | null>(null);
  const [minuteDraft, setMinuteDraft] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  // The one way the value changes: set the structured clock and the visible stamp
  // together, so what the reader sees in the box is always what submits.
  const applyWall = (next: Wall) => {
    setWall(next);
    setText(wallStamp(next));
  };

  // Re-seed the popup from whatever the box holds when it opens, so a value typed by
  // hand is what the grid and clock show, not a stale default.
  const toggle = () => {
    if (!open) {
      const typed = parseWall(text);
      if (typed !== null) {
        setWall(typed);
        setCursor(new Date(typed.year, typed.month - 1, 1));
      }
    }
    setOpen((shown) => !shown);
  };

  // Escape and a click outside both close the popup, so it can never trap the reader.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const onDown = (event: MouseEvent) => {
      if (wrapRef.current !== null && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onDown);
    };
  }, [open]);

  const daysInMonth = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0).getDate();
  const leadingBlanks = new Date(cursor.getFullYear(), cursor.getMonth(), 1).getDay();
  const monthLabel = `${cursor.getFullYear()}-${pad(cursor.getMonth() + 1)}`;
  const cells: (number | null)[] = [];
  for (let i = 0; i < leadingBlanks; i++) cells.push(null);
  for (let day = 1; day <= daysInMonth; day++) cells.push(day);

  const isSelectedDay = (day: number): boolean =>
    wall.year === cursor.getFullYear() && wall.month === cursor.getMonth() + 1 && wall.day === day;

  return (
    <div className="relative mt-1" dir="ltr" ref={wrapRef}>
      <div className="flex items-center gap-1">
        <input
          type="text"
          id={id}
          name={name}
          value={text}
          onChange={(event) => {
            const typed = event.currentTarget.value;
            setText(typed);
            const parsed = parseWall(typed);
            if (parsed !== null) setWall(parsed);
          }}
          dir="ltr"
          inputMode="numeric"
          placeholder="DD/MM/YYYY HH:mm"
          autoComplete="off"
          className="border-border bg-background min-w-0 flex-1 rounded-(--radius-card) border px-3 py-2 text-sm"
        />
        <button
          type="button"
          onClick={toggle}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label="Open date and time picker"
          className="border-border bg-background hover:bg-muted inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-(--radius-card) border text-sm"
        >
          <span aria-hidden="true">📅</span>
        </button>
      </div>

      {open ? (
        <div
          role="dialog"
          aria-label={monthLabel}
          className="bg-background absolute top-full left-0 z-20 mt-1 w-64 rounded-lg border p-2 shadow-sm"
        >
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              className="hover:bg-muted rounded-md px-1 text-xs"
              aria-label="Previous month"
              onClick={() => setCursor(new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1))}
            >
              ◀
            </button>
            <span className="text-xs font-medium">{monthLabel}</span>
            <button
              type="button"
              className="hover:bg-muted rounded-md px-1 text-xs"
              aria-label="Next month"
              onClick={() => setCursor(new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1))}
            >
              ▶
            </button>
          </div>

          <div className="text-muted-foreground mt-2 grid grid-cols-7 gap-0.5 text-center text-[10px]">
            {WEEKDAYS.map((label) => (
              <span key={label}>{label}</span>
            ))}
          </div>
          <div className="mt-0.5 grid grid-cols-7 gap-0.5 text-center">
            {cells.map((day, index) =>
              day === null ? (
                <span key={`blank-${index}`} />
              ) : (
                <button
                  key={day}
                  type="button"
                  aria-pressed={isSelectedDay(day)}
                  className={
                    isSelectedDay(day)
                      ? "bg-accent text-accent-foreground rounded-md py-0.5 text-xs"
                      : "hover:bg-muted rounded-md py-0.5 text-xs"
                  }
                  onClick={() =>
                    applyWall({
                      ...wall,
                      year: cursor.getFullYear(),
                      month: cursor.getMonth() + 1,
                      day,
                    })
                  }
                >
                  {day}
                </button>
              ),
            )}
          </div>

          <div className="mt-2 flex items-center justify-between gap-2 border-t pt-2">
            <span className="text-muted-foreground text-xs">Time (24h)</span>
            <span className="flex items-center gap-1">
              <input
                type="text"
                inputMode="numeric"
                maxLength={2}
                value={hourDraft ?? pad(wall.hour)}
                aria-label="Hour (24-hour)"
                onChange={(event) => {
                  const digits = event.currentTarget.value.replace(/\D/g, "").slice(0, 2);
                  setHourDraft(digits);
                  if (digits !== "") applyWall({ ...wall, hour: clamp(Number(digits), 0, 23) });
                }}
                onBlur={() => setHourDraft(null)}
                className="border-border bg-background w-11 rounded-md border px-1 py-0.5 text-center text-xs"
              />
              <span className="text-xs">:</span>
              <input
                type="text"
                inputMode="numeric"
                maxLength={2}
                value={minuteDraft ?? pad(wall.minute)}
                aria-label="Minute"
                onChange={(event) => {
                  const digits = event.currentTarget.value.replace(/\D/g, "").slice(0, 2);
                  setMinuteDraft(digits);
                  if (digits !== "") applyWall({ ...wall, minute: clamp(Number(digits), 0, 59) });
                }}
                onBlur={() => setMinuteDraft(null)}
                className="border-border bg-background w-11 rounded-md border px-1 py-0.5 text-center text-xs"
              />
            </span>
          </div>

          <div className="mt-2 flex justify-end">
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="bg-accent text-accent-foreground rounded-md px-3 py-1 text-xs"
            >
              Done
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
