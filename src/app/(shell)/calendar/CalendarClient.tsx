"use client";

import { useState, useCallback, useMemo } from "react";
import { createEventAction, deleteEventAction } from "./actions";
import type { EventRecord } from "@/lib/events";
import { clockOf, dayOf, formatInstant } from "@/lib/dateFormat";
import { NO_REMINDER_VALUE, type ReminderChoice } from "@/lib/reminderOptions";
import { DateTimeField } from "@/components/DateTimeField";
import type { Holiday } from "@/lib/holidays";

// ─── Types ───────────────────────────────────────────────────────────────────

type ViewMode = "month" | "week" | "day";

interface CalendarEvent extends EventRecord {
  _startMs: number;
  _endMs: number;
  _startD: Date;
  _endD: Date;
}

interface QuickAddState {
  mode: "day" | "time";
  date: string; // YYYY-MM-DD
  startTime?: string; // HH:mm
  endTime?: string; // HH:mm
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const HOUR_MS = 3_600_000;

function pad(n: number): string {
  return n.toString().padStart(2, "0");
}

function toLocalDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function toTimeStr(h: number, m: number): string {
  return `${pad(h)}:${pad(m)}`;
}

function dayOfWeek(date: Date): number {
  const dow = date.getDay();
  // Convert to ISO: Mon=0 … Sun=6 (Sunday becomes last column)
  return dow === 0 ? 6 : dow - 1;
}

function startOfWeek(date: Date): Date {
  const d = new Date(date);
  d.setDate(d.getDate() - dayOfWeek(d));
  d.setHours(0, 0, 0, 0);
  return d;
}

function monthGrid(year: number, month: number): Date[] {
  const first = new Date(year, month, 1);
  const start = startOfWeek(first);
  const days: Date[] = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    days.push(d);
  }
  return days;
}

function weekDays(date: Date): Date[] {
  const s = startOfWeek(date);
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date(s);
    d.setDate(s.getDate() + i);
    return d;
  });
}

function hoursInDay(): number[] {
  return Array.from({ length: 24 }, (_, i) => i);
}

function isSameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function isToday(d: Date): boolean {
  const now = new Date();
  return isSameDay(d, now);
}

/**
 * A day heading: the weekday stays a word in the reader's language, the date is
 * `DD/MM/YYYY`. Mixing them here is deliberate — "Monday, 14/12/2026" reads as a
 * named day with an unambiguous date, where an all-spelled-out version does not
 * survive a locale that orders month first.
 */
function dayHeading(date: string | Date, locale: string): string {
  const day = date instanceof Date ? date : new Date(`${date}T00:00:00`);
  return `${day.toLocaleDateString(locale, { weekday: "long" })}, ${dayOf(day)}`;
}

function formatHour(h: number): string {
  return new Date(2000, 0, 1, h, 0).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    hourCycle: "h23",
  });
}

function holidayDisplayName(holiday: Holiday, locale: string): string {
  return locale.startsWith("he") ? holiday.nameHe : holiday.name;
}

// ─── Month View ──────────────────────────────────────────────────────────────

function MonthView({
  year,
  month,
  events,
  locale,
  getHolidays,
  holidayColors,
  onDayClick,
  onEventClick,
}: {
  year: number;
  month: number;
  events: CalendarEvent[];
  locale: string;
  getHolidays: (dateStr: string) => Holiday[];
  holidayColors: Record<string, string>;
  onDayClick: (date: string) => void;
  onEventClick: (evt: CalendarEvent) => void;
}) {
  const grid = useMemo(() => monthGrid(year, month), [year, month]);
  const dayLabels = useMemo(() => {
    const base = new Date(2024, 0, 1); // Monday
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(base);
      d.setDate(base.getDate() + i);
      return d.toLocaleDateString(locale, { weekday: "short" });
    });
  }, [locale]);

  // Group events by date
  const eventsByDate = useMemo(() => {
    const map = new Map<string, CalendarEvent[]>();
    for (const evt of events) {
      const key = toLocalDate(evt._startD);
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(evt);
    }
    return map;
  }, [events]);

  return (
    <div className="flex h-full flex-col">
      {/* Day headers */}
      <div className="border-border grid grid-cols-7 border-b">
        {dayLabels.map((key) => (
          <div key={key} className="text-muted-foreground py-2 text-center text-xs font-medium">
            {key}
          </div>
        ))}
      </div>
      {/* Grid */}
      <div className="grid flex-1 auto-rows-fr grid-cols-7">
        {grid.map((d, i) => {
          const dateStr = toLocalDate(d);
          const dayEvents = eventsByDate.get(dateStr) ?? [];
          const isOtherMonth = d.getMonth() !== month;
          const isTodayCell = isToday(d);

          return (
            <button
              key={i}
              type="button"
              onClick={() => onDayClick(dateStr)}
              className={`border-border hover:bg-accent/10 min-h-[80px] p-1 text-start transition-colors ${
                isOtherMonth ? "bg-muted/30 text-muted-foreground" : ""
              }`}
              style={{
                borderRight: i % 7 !== 6 ? "1px solid" : undefined,
                borderBottom: i < 35 ? "1px solid" : undefined,
                borderLeft: i % 7 !== 0 ? "1px solid" : undefined,
                borderColor: "var(--border)",
              }}
            >
              {/* Holiday indicators above date */}
              <div className="space-y-0.5">
                {getHolidays(dateStr).map((holiday, idx) => (
                  <div
                    key={idx}
                    className="truncate rounded px-1 text-[11px] font-medium text-white"
                    style={{ backgroundColor: holidayColors[holiday.category] || holiday.color }}
                    title={holidayDisplayName(holiday, locale)}
                  >
                    {holidayDisplayName(holiday, locale)}
                  </div>
                ))}
              </div>
              <span
                className={`inline-flex h-6 w-6 items-center justify-center rounded-full text-xs ${
                  isTodayCell ? "bg-accent text-accent-foreground font-semibold" : ""
                }`}
              >
                {d.getDate()}
              </span>
              <div className="mt-0.5 space-y-0.5 overflow-hidden">
                {dayEvents.slice(0, 3).map((evt) => (
                  <div
                    key={evt.id}
                    onClick={(e) => {
                      e.stopPropagation();
                      onEventClick(evt);
                    }}
                    className="truncate rounded px-1 text-[11px] font-medium text-white"
                    style={{ backgroundColor: evt.color || "#6366f1" }}
                    title={`${evt.title}${evt.isAllDay ? " (all day)" : ""}`}
                  >
                    {evt.title}
                  </div>
                ))}
                {dayEvents.length > 3 && (
                  <div className="text-muted-foreground text-[10px]">
                    +{dayEvents.length - 3} more
                  </div>
                )}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ─── Week View ───────────────────────────────────────────────────────────────

function WeekView({
  events,
  locale,
  getHolidays,
  holidayColors,
  onTimeClick,
  onEventClick,
}: {
  events: CalendarEvent[];
  locale: string;
  getHolidays: (dateStr: string) => Holiday[];
  holidayColors: Record<string, string>;
  onTimeClick: (date: string, time: string) => void;
  onEventClick: (evt: CalendarEvent) => void;
}) {
  const days = useMemo(() => weekDays(new Date()), []);
  const hours = useMemo(() => hoursInDay(), []);

  // Group events by day
  const eventsByDay = useMemo(() => {
    const map = new Map<string, CalendarEvent[]>();
    for (const evt of events) {
      const key = toLocalDate(evt._startD);
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(evt);
    }
    return map;
  }, [events]);

  return (
    <div className="flex h-full flex-col overflow-auto">
      {/* Header row */}
      <div className="border-border bg-card sticky top-0 z-10 grid grid-cols-8 border-b">
        <div className="py-2" />
        {days.map((d, i) => (
          <div key={i} className="py-2 text-center">
            <div className="text-muted-foreground text-xs">
              {d.toLocaleDateString(locale, { weekday: "short" })}
            </div>
            <div className={`text-lg font-semibold ${isToday(d) ? "text-accent" : ""}`}>
              {d.getDate()}
            </div>
          </div>
        ))}
      </div>
      {/* Time grid */}
      <div className="flex flex-1">
        {/* Time labels column */}
        <div className="w-16 flex-shrink-0">
          {hours.map((h) => (
            <div key={h} className="text-muted-foreground -mt-2 h-12 pr-2 text-right text-xs">
              {formatHour(h)}
            </div>
          ))}
        </div>
        {/* Day columns */}
        <div className="flex grid flex-1 grid-cols-7">
          {days.map((d, di) => {
            const dateStr = toLocalDate(d);
            const dayEvents = eventsByDay.get(dateStr) ?? [];

            return (
              <div key={di} className="border-border relative border-l">
                {hours.map((h) => (
                  <div
                    key={h}
                    className="border-border/50 hover:bg-accent/5 h-12 cursor-pointer border-b transition-colors"
                    onClick={() => onTimeClick(dateStr, toTimeStr(h, 0))}
                  />
                ))}
                {/* Event overlays */}
                {dayEvents.map((evt) => {
                  const startH = evt._startD.getHours() + evt._startD.getMinutes() / 60;
                  const duration = (evt._endMs - evt._startMs) / HOUR_MS;
                  const top = startH * 48; // 48px per hour
                  const height = Math.max(duration * 48, 20);

                  return (
                    <div
                      key={evt.id}
                      onClick={(e) => {
                        e.stopPropagation();
                        onEventClick(evt);
                      }}
                      className="absolute inset-x-1 cursor-pointer overflow-hidden rounded px-1 text-xs font-medium text-white transition-opacity hover:opacity-90"
                      style={{
                        top: `${top}px`,
                        height: `${height}px`,
                        backgroundColor: evt.color || "#6366f1",
                      }}
                      title={evt.title}
                    >
                      {height > 28 && (
                        <>
                          <div className="truncate font-semibold">{evt.title}</div>
                          {!evt.isAllDay && (
                            <div className="truncate opacity-80">
                              {clockOf(evt._startD)}
                              {" – "}
                              {clockOf(evt._endD)}
                            </div>
                          )}
                        </>
                      )}
                      {height <= 28 && <div className="truncate px-0.5">{evt.title}</div>}
                    </div>
                  );
                })}
                {/* Holiday indicator */}
                {getHolidays(dateStr).map((holiday, idx) => (
                  <div
                    key={idx}
                    className="absolute inset-x-1 top-0 h-1.5 rounded-full"
                    style={{ backgroundColor: holidayColors[holiday.category] || holiday.color }}
                    title={holidayDisplayName(holiday, locale)}
                  />
                ))}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ─── Day View ────────────────────────────────────────────────────────────────

function DayView({
  date,
  events,
  locale,
  getHolidays,
  holidayColors,
  onTimeClick,
  onEventClick,
}: {
  date: string; // YYYY-MM-DD
  events: CalendarEvent[];
  locale: string;
  getHolidays: (dateStr: string) => Holiday[];
  holidayColors: Record<string, string>;
  onTimeClick: (date: string, time: string) => void;
  onEventClick: (evt: CalendarEvent) => void;
}) {
  const hours = useMemo(() => hoursInDay(), []);
  const dayEvents = useMemo(
    () => events.filter((e) => toLocalDate(e._startD) === date),
    [events, date],
  );

  return (
    <div className="flex h-full flex-col overflow-auto">
      {/* Header */}
      <div className="border-border bg-card sticky top-0 z-10 grid grid-cols-2 border-b">
        <div />
        <div className="py-2 text-center">
          <div className="text-sm font-semibold">{dayHeading(date, locale)}</div>
        </div>
      </div>
      {/* Time grid */}
      <div className="flex flex-1">
        {/* Time labels column */}
        <div className="w-16 flex-shrink-0">
          {hours.map((h) => (
            <div
              key={`label-${h}`}
              className="text-muted-foreground -mt-2 h-12 pr-2 text-right text-xs"
            >
              {formatHour(h)}
            </div>
          ))}
        </div>
        {/* Day slot column */}
        <div className="relative flex-1">
          {hours.map((h) => (
            <div
              key={`slot-${h}`}
              className="border-border/50 hover:bg-accent/5 h-12 cursor-pointer border-b transition-colors"
              onClick={() => onTimeClick(date, toTimeStr(h, 0))}
            />
          ))}
          {/* Holiday indicators */}
          {getHolidays(date).map((holiday, idx) => (
            <div
              key={idx}
              className="absolute inset-x-4 top-0 h-2 rounded-full"
              style={{ backgroundColor: holidayColors[holiday.category] || holiday.color }}
              title={holidayDisplayName(holiday, locale)}
            />
          ))}
          {/* Event overlays */}
          {dayEvents.map((evt) => {
            const startH = evt._startD.getHours() + evt._startD.getMinutes() / 60;
            const duration = (evt._endMs - evt._startMs) / HOUR_MS;
            const top = startH * 48;
            const height = Math.max(duration * 48, 28);

            return (
              <div
                key={evt.id}
                onClick={(e) => {
                  e.stopPropagation();
                  onEventClick(evt);
                }}
                className="absolute inset-x-4 cursor-pointer rounded-lg px-3 py-2 text-sm font-medium text-white shadow-sm transition-opacity hover:opacity-90"
                style={{
                  top: `${top}px`,
                  height: `${height}px`,
                  backgroundColor: evt.color || "#6366f1",
                }}
              >
                <div className="font-semibold">{evt.title}</div>
                {!evt.isAllDay && (
                  <div className="text-xs opacity-80">
                    {clockOf(evt._startD)}
                    {" – "}
                    {clockOf(evt._endD)}
                  </div>
                )}
                {evt.location && <div className="mt-0.5 text-xs opacity-70">📍 {evt.location}</div>}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ─── Quick Add Form ──────────────────────────────────────────────────────────

function QuickAddForm({
  state,
  dict,
  onClose,
  reminderChoices,
  reminderLabel,
  timeZone,
}: {
  state: QuickAddState;
  dict: Record<string, unknown>;
  onClose: () => void;
  reminderChoices: ReminderChoice[];
  reminderLabel: string;
  /** The reader's zone; the picker shows and submits this zone's wall clock. */
  timeZone: string;
}) {
  const t = (key: string): string => {
    const parts = key.split(".");
    let val: unknown = dict;
    for (const part of parts) {
      if (val && typeof val === "object" && part in (val as Record<string, unknown>)) {
        val = (val as Record<string, unknown>)[part];
      } else {
        val = undefined;
        break;
      }
    }
    return typeof val === "string" ? val : key;
  };

  const defaultStart = state.startTime ? `${state.date}T${state.startTime}` : `${state.date}T09:00`;
  const defaultEnd = state.endTime ? `${state.date}T${state.endTime}` : `${state.date}T10:00`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
      onClick={onClose}
    >
      <div
        className="bg-card border-border mx-4 w-full max-w-md rounded-xl border p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="mb-4 text-lg font-semibold">{t("quickAddTitle")}</h3>
        <form action={createEventAction} className="flex flex-col gap-3">
          <div>
            <label htmlFor="qa-title" className="text-muted-foreground block text-sm">
              {t("formTitleLabel")} <span className="text-danger">*</span>
            </label>
            <input
              id="qa-title"
              name="title"
              type="text"
              required
              autoFocus
              placeholder={t("formTitlePlaceholder") as string}
              className="border-border bg-background mt-1 w-full rounded-lg border px-3 py-2 text-sm"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label htmlFor="qa-start" className="text-muted-foreground block text-sm">
                {t("formStartLabel")}
              </label>
              <DateTimeField id="qa-start" name="start" value={defaultStart} timeZone={timeZone} />
            </div>
            <div>
              <label htmlFor="qa-end" className="text-muted-foreground block text-sm">
                {t("formEndLabel")}
              </label>
              <DateTimeField id="qa-end" name="end" value={defaultEnd} timeZone={timeZone} />
            </div>
          </div>

          <div>
            <label htmlFor="qa-reminder" className="text-muted-foreground block text-sm">
              {reminderLabel}
            </label>
            <select
              id="qa-reminder"
              name="reminderMinutes"
              defaultValue={NO_REMINDER_VALUE}
              className="border-border bg-background mt-1 w-full rounded-lg border px-3 py-2 text-sm"
            >
              {reminderChoices.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="qa-location" className="text-muted-foreground block text-sm">
              {t("formLocationLabel")}
            </label>
            <input
              id="qa-location"
              name="location"
              type="text"
              placeholder={t("formLocationPlaceholder") as string}
              className="border-border bg-background mt-1 w-full rounded-lg border px-3 py-2 text-sm"
            />
          </div>

          <div>
            <label htmlFor="qa-color" className="text-muted-foreground block text-sm">
              {t("formColorLabel")}
            </label>
            <input
              id="qa-color"
              name="color"
              type="color"
              defaultValue="#6366f1"
              className="border-border mt-1 h-8 w-full cursor-pointer rounded-lg border"
            />
          </div>

          <div className="flex items-center gap-2 text-sm">
            <label className="flex items-center gap-2">
              <input type="checkbox" name="allDay" value="on" />
              <span>{t("formAllDayLabel")}</span>
            </label>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="border-border rounded-lg border px-4 py-2 text-sm"
            >
              {t("quickAddCancel")}
            </button>
            <button
              type="submit"
              className="bg-accent text-accent-foreground rounded-lg px-4 py-2 text-sm font-semibold"
            >
              {t("quickAddSubmit")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ─── Event Detail Modal ──────────────────────────────────────────────────────

function EventDetailModal({
  evt,
  dict,
  onClose,
}: {
  evt: CalendarEvent;
  dict: Record<string, unknown>;
  onClose: () => void;
}) {
  const t = (key: string): string => {
    const parts = key.split(".");
    let val: unknown = dict;
    for (const part of parts) {
      if (val && typeof val === "object" && part in (val as Record<string, unknown>)) {
        val = (val as Record<string, unknown>)[part];
      } else {
        val = undefined;
        break;
      }
    }
    return typeof val === "string" ? val : key;
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
      onClick={onClose}
    >
      <div
        className="bg-card border-border mx-4 w-full max-w-md rounded-xl border p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between">
          <div className="flex-1">
            <h3 className="text-lg font-semibold">{evt.title}</h3>
            {evt.category && <span className="text-muted-foreground text-xs">{evt.category}</span>}
          </div>
          <button
            onClick={onClose}
            className="text-muted-foreground hover:text-foreground text-xl"
            aria-label="Close"
          >
            ×
          </button>
        </div>

        <div className="mt-4 space-y-2 text-sm">
          <div className="flex gap-2">
            <span className="text-muted-foreground w-20">{t("detailStart")}:</span>
            <span dir="ltr" className="font-mono text-xs">
              {formatInstant(evt._startD, null)}
            </span>
          </div>
          <div className="flex gap-2">
            <span className="text-muted-foreground w-20">{t("detailEnd")}:</span>
            <span dir="ltr" className="font-mono text-xs">
              {formatInstant(evt._endD, null)}
            </span>
          </div>
          {evt.location && (
            <div className="flex gap-2">
              <span className="text-muted-foreground w-20">{t("detailLocation")}:</span>
              <span>{evt.location}</span>
            </div>
          )}
          <div className="flex gap-2">
            <span className="text-muted-foreground w-20">{t("detailStatus")}:</span>
            <span
              className={`text-xs font-medium ${evt.status === "confirmed" ? "text-success" : evt.status === "cancelled" ? "text-danger" : "text-muted-foreground"}`}
            >
              {t(`status.${evt.status}` as string) ?? evt.status}
            </span>
          </div>
          {evt.description && (
            <div className="flex gap-2">
              <span className="text-muted-foreground w-20">{t("detailDescription")}:</span>
              <span className="text-muted-foreground">{evt.description}</span>
            </div>
          )}
        </div>

        <div className="border-border mt-4 flex justify-end gap-2 border-t pt-4">
          <a
            href={`/calendar?edit=${evt.id}`}
            className="border-border hover:bg-accent/10 rounded-lg border px-3 py-1.5 text-xs"
          >
            {t("detailEdit")}
          </a>
          <form action={deleteEventAction}>
            <input type="hidden" name="eventId" value={evt.id} />
            <input type="hidden" name="expectedUpdatedAt" value={evt.updatedAt} />
            <button
              type="submit"
              className="text-danger hover:bg-danger/10 rounded-lg px-3 py-1.5 text-xs"
            >
              {t("detailDelete")}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}

// ─── Main Client Component ───────────────────────────────────────────────────

export default function CalendarClient({
  events: rawEvents,
  locale,
  dict,
  initialView,
  initialDate,
  holidayCategories,
  holidayColors,
  holidays,
  reminderChoices,
  reminderLabel,
  timeZone,
}: {
  events: EventRecord[];
  timeZone: string;
  locale: string;
  dict: Record<string, unknown>;
  initialView: ViewMode;
  initialDate: string; // YYYY-MM-DD
  holidayCategories: string[];
  holidayColors: Record<string, string>;
  holidays: Holiday[];
  /**
   * The reminder choices, built on the server.
   *
   * Passed pre-rendered rather than derived here because the copy lives in the tasks
   * dictionary and this component only receives the calendar's. Building the options
   * server-side keeps one translation path instead of a second, weaker one.
   */
  reminderChoices: ReminderChoice[];
  reminderLabel: string;
}) {
  const [view, setView] = useState<ViewMode>(initialView);
  const [currentDate, setCurrentDate] = useState(new Date(initialDate + "T00:00:00"));
  const [quickAdd, setQuickAdd] = useState<QuickAddState | null>(null);
  const [selectedEvent, setSelectedEvent] = useState<CalendarEvent | null>(null);
  const [holidaySettingsOpen, setHolidaySettingsOpen] = useState(false);
  const [activeHolidayCategories, setActiveHolidayCategories] =
    useState<string[]>(holidayCategories);

  // Enrich events with Date objects
  const events = useMemo<CalendarEvent[]>(
    () =>
      rawEvents.map((e) => ({
        ...e,
        _startMs: Date.parse(e.startAt),
        _endMs: Date.parse(e.endAt),
        _startD: new Date(e.startAt),
        _endD: new Date(e.endAt),
      })),
    [rawEvents],
  );

  // Use pre-computed holidays from server (hebcal doesn't work in browser)
  const getHolidays = useCallback(
    (dateStr: string): Holiday[] => {
      return holidays.filter(
        (h) => h.date === dateStr && activeHolidayCategories.includes(h.category),
      );
    },
    [holidays, activeHolidayCategories],
  );

  // Filter events by current view window
  const visibleEvents = useMemo(() => {
    if (view === "month") {
      const year = currentDate.getFullYear();
      const month = currentDate.getMonth();
      const from = new Date(year, month, 1).toISOString();
      const to = new Date(year, month + 1, 0, 23, 59, 59).toISOString();
      return events.filter((e) => e.startAt >= from && e.startAt < to);
    }
    if (view === "week") {
      const start = startOfWeek(currentDate);
      const end = new Date(start);
      end.setDate(start.getDate() + 7);
      const from = start.toISOString();
      const to = end.toISOString();
      return events.filter((e) => e.startAt >= from && e.startAt < to);
    }
    // day
    const dayStr = toLocalDate(currentDate);
    return events.filter((e) => toLocalDate(e._startD) === dayStr);
  }, [events, view, currentDate]);

  // Navigation
  const goToday = useCallback(() => setCurrentDate(new Date()), []);

  const goPrev = useCallback(() => {
    setCurrentDate((d) => {
      const next = new Date(d);
      if (view === "month") next.setMonth(next.getMonth() - 1);
      else if (view === "week") next.setDate(next.getDate() - 7);
      else next.setDate(next.getDate() - 1);
      return next;
    });
  }, [view]);

  const goNext = useCallback(() => {
    setCurrentDate((d) => {
      const next = new Date(d);
      if (view === "month") next.setMonth(next.getMonth() + 1);
      else if (view === "week") next.setDate(next.getDate() + 7);
      else next.setDate(next.getDate() + 1);
      return next;
    });
  }, [view]);

  const t = (key: string): string => {
    const parts = key.split(".");
    let val: unknown = dict;
    for (const part of parts) {
      if (val && typeof val === "object" && part in (val as Record<string, unknown>)) {
        val = (val as Record<string, unknown>)[part];
      } else {
        val = undefined;
        break;
      }
    }
    return typeof val === "string" ? val : key;
  };

  const viewLabel =
    view === "month" ? t("viewMonth") : view === "week" ? t("viewWeek") : t("viewDay");
  const dateLabel =
    view === "month"
      ? currentDate.toLocaleDateString(locale, { year: "numeric", month: "long" })
      : // A month is a range, not a date, so it stays spelled out; the week and day
        // labels name a date and use the same DD/MM/YYYY as everywhere else.
        view === "week"
        ? dayOf(currentDate)
        : dayHeading(currentDate, locale);

  return (
    <div className="flex flex-col gap-4">
      {/* Header with view switcher and navigation */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-xl font-semibold">{dateLabel}</h2>
          <p className="text-muted-foreground text-xs">{viewLabel}</p>
        </div>

        <div className="flex items-center gap-2">
          {/* View switcher */}
          <div className="border-border flex rounded-lg border p-0.5">
            {(["month", "week", "day"] as ViewMode[]).map((v) => (
              <button
                key={v}
                onClick={() => setView(v)}
                className={`rounded-md px-3 py-1 text-xs font-medium transition-colors ${
                  view === v
                    ? "bg-accent text-accent-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {v === "month" ? t("viewMonth") : v === "week" ? t("viewWeek") : t("viewDay")}
              </button>
            ))}
          </div>

          {/* Navigation */}
          <div className="flex items-center gap-1">
            <button
              onClick={goPrev}
              className="border-border hover:bg-accent/10 rounded-lg border p-1.5"
              aria-label={t("prevLabel") as string}
            >
              {t("prev")}
            </button>
            <button
              onClick={goToday}
              className="border-border hover:bg-accent/10 rounded-lg border px-2 py-1.5 text-xs font-medium"
            >
              {t("today")}
            </button>
            <button
              onClick={goNext}
              className="border-border hover:bg-accent/10 rounded-lg border p-1.5"
              aria-label={t("nextLabel") as string}
            >
              {t("next")}
            </button>
            {/* Holiday settings button */}
            <div className="relative">
              <button
                onClick={() => setHolidaySettingsOpen(!holidaySettingsOpen)}
                className="border-border hover:bg-accent/10 rounded-lg border p-1.5"
                title={t("holidaySettings") as string}
              >
                <svg
                  xmlns="http://www.w3.org/2000/svg"
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <circle cx="12" cy="12" r="3" />
                  <path d="M12 1v6m0 6v6m11-7h-6m-6 0H1m20.07-4.93l-4.24 4.24M7.17 16.83l-4.24 4.24m0-12.14l4.24 4.24m11.31 11.31l4.24 4.24" />
                </svg>
              </button>
              {holidaySettingsOpen && (
                <div className="bg-card border-border absolute top-full right-0 z-50 mt-1 w-64 rounded-lg border p-3 shadow-lg">
                  <h4 className="mb-2 text-sm font-semibold">{t("holidaySettings") as string}</h4>
                  <div className="max-h-48 space-y-1.5 overflow-y-auto">
                    {holidayCategories.map((cat) => (
                      <label key={cat} className="flex cursor-pointer items-center gap-2 text-xs">
                        <input
                          type="checkbox"
                          checked={activeHolidayCategories.includes(cat)}
                          onChange={(e) => {
                            setActiveHolidayCategories((prev) =>
                              e.target.checked ? [...prev, cat] : prev.filter((c) => c !== cat),
                            );
                          }}
                          className="border-border rounded"
                        />
                        <span className="flex items-center gap-1">
                          <span
                            className="inline-block h-3 w-3 rounded-full"
                            style={{ backgroundColor: holidayColors[cat] || "#ccc" }}
                          />
                          {cat}
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Calendar grid */}
      <div
        className="border-border flex-1 overflow-hidden rounded-xl border"
        style={{ minHeight: "500px" }}
      >
        {view === "month" && (
          <MonthView
            year={currentDate.getFullYear()}
            month={currentDate.getMonth()}
            events={visibleEvents}
            locale={locale}
            getHolidays={getHolidays}
            holidayColors={holidayColors}
            onDayClick={(date) => setQuickAdd({ mode: "day", date })}
            onEventClick={setSelectedEvent}
          />
        )}
        {view === "week" && (
          <WeekView
            events={visibleEvents}
            locale={locale}
            getHolidays={getHolidays}
            holidayColors={holidayColors}
            onTimeClick={(date, time) => setQuickAdd({ mode: "time", date, startTime: time })}
            onEventClick={setSelectedEvent}
          />
        )}
        {view === "day" && (
          <DayView
            date={toLocalDate(currentDate)}
            events={visibleEvents}
            locale={locale}
            getHolidays={getHolidays}
            holidayColors={holidayColors}
            onTimeClick={(date, time) => setQuickAdd({ mode: "time", date, startTime: time })}
            onEventClick={setSelectedEvent}
          />
        )}
      </div>

      {/* Quick add form */}
      {quickAdd && (
        <QuickAddForm
          state={quickAdd}
          dict={dict}
          onClose={() => setQuickAdd(null)}
          reminderChoices={reminderChoices}
          reminderLabel={reminderLabel}
          timeZone={timeZone}
        />
      )}

      {/* Event detail modal */}
      {selectedEvent && (
        <EventDetailModal evt={selectedEvent} dict={dict} onClose={() => setSelectedEvent(null)} />
      )}
    </div>
  );
}
