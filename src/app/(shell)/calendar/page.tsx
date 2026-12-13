import { redirect } from "next/navigation";
import { DateTimeField } from "@/components/DateTimeField";

import { Feedback, SectionCard, SubmitButton } from "@/components/forms";
import { getI18n } from "@/i18n/requestLocale";
import { requirePageUser } from "@/lib/requestAuth";
import { listEvents, readEvent } from "@/lib/events";
import { getHolidaysRange, getDefaultHolidayColors } from "@/lib/holidays";
import { reminderOptions, reminderStatusLabel, selectedReminderValue } from "@/lib/reminderOptions";
import { formatDate, formatInstant } from "@/lib/dateFormat";
import { readPreferences } from "@/lib/preferences";
import { deleteEventAction, updateEventAction } from "./actions";
import CalendarClient from "./CalendarClient";

export const dynamic = "force-dynamic";

const DAY_MS = 86_400_000;

/** Default window: from 7 days ago to 31 days ahead. */
function defaultWindow(): { from: string; to: string } {
  const now = Date.now();
  return {
    from: new Date(now - 7 * DAY_MS).toISOString(),
    to: new Date(now + 31 * DAY_MS).toISOString(),
  };
}

/** Status badge color based on event status. */
function statusColor(status: string): string {
  switch (status) {
    case "confirmed":
      return "text-success";
    case "cancelled":
      return "text-danger";
    default:
      return "text-muted-foreground";
  }
}

/** Status label from dictionary. */
function statusLabel(status: string, dict: { calendar: Record<string, unknown> }): string {
  const t = dict.calendar as Record<string, Record<string, string>>;
  return t.status?.[status] ?? status;
}

export default async function CalendarPage({
  searchParams,
}: {
  searchParams: Promise<{
    from?: string;
    to?: string;
    notice?: string;
    done?: string;
    edit?: string;
    delete?: string;
    view?: "month" | "week" | "day";
    date?: string;
  }>;
}) {
  const { user } = await requirePageUser();
  const { dict, locale } = await getI18n();
  const t = dict.calendar as Record<string, unknown>;
  // The reader's own zone. These lines used to call `toLocaleString` with no time
  // zone at all, so every event time on this page was drawn in the server's zone.
  const timeZone = readPreferences(user.id).timezone;
  const params = await searchParams;

  // Determine view mode and date
  const view = (params.view ?? "month") as "month" | "week" | "day";
  const paramDate = params.date ?? new Date().toISOString().slice(0, 10);

  // Parse query params for the event window
  const from = params.from ?? defaultWindow().from;
  const to = params.to ?? defaultWindow().to;

  // Fetch events
  let events: Awaited<ReturnType<typeof listEvents>>["items"] = [];
  let error: string | null = null;
  try {
    const page = await listEvents(user.actor, {
      window: { from, to },
      limit: 100,
    });
    events = page.items;
  } catch {
    error = typeof t.agendaFailed === "string" ? t.agendaFailed : "Could not load events.";
  }

  // If editing or deleting, fetch the event
  const showEdit = !!params.edit;
  const showDelete = !!params.delete;

  let editEvent = null;
  let deleteEventRow = null;
  if (showEdit || showDelete) {
    const eventId = (showEdit ? params.edit : params.delete) ?? "";
    try {
      const evt = await readEvent(user.actor, eventId);
      if (showEdit) editEvent = evt;
      if (showDelete) deleteEventRow = evt;
    } catch {
      return redirect("/calendar");
    }
  }

  // Build a plain-object dict for the client (avoid serializing functions)
  const clientDict: Record<string, unknown> = dict.calendar as Record<string, unknown>;

  // Pre-compute holidays for a range of years (server-side only, hebcal doesn't work in browser)
  const currentYear = new Date().getFullYear();
  const allHolidays = getHolidaysRange(currentYear - 1, currentYear + 50);
  const holidayCategories = Array.from(new Set(allHolidays.map((h) => h.category)));
  const holidayColors = getDefaultHolidayColors();

  return (
    <>
      <header className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {typeof t.agendaTitle === "string" ? t.agendaTitle : dict.nav.calendar}
          </h1>
          <p className="text-muted-foreground mt-1 text-sm">
            {typeof t.agendaSubtitle === "string" ? t.agendaSubtitle : dict.calendar.subtitle}
          </p>
        </div>
      </header>

      {/* Feedback messages */}
      <Feedback dict={dict} notice={params.notice} done={params.done} />

      {/* Calendar grid (client component) */}
      <CalendarClient
        events={events}
        locale={locale}
        dict={clientDict}
        initialView={view}
        initialDate={paramDate}
        holidayCategories={holidayCategories}
        holidayColors={holidayColors}
        holidays={allHolidays}
        reminderChoices={reminderOptions(null, dict.tasks)}
        reminderLabel={dict.tasks.createReminder}
        timeZone={timeZone}
      />

      {/* Edit form (server-rendered, shown when ?edit= is present) */}
      {showEdit && editEvent && (
        <SectionCard title={typeof t.formEditTitle === "string" ? t.formEditTitle : "Edit event"}>
          <form action={updateEventAction} className="flex flex-col gap-4">
            <input type="hidden" name="eventId" value={editEvent.id} />
            <input type="hidden" name="expectedUpdatedAt" value={editEvent.updatedAt} />

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <label htmlFor="edit-title" className="text-muted-foreground block text-sm">
                  {typeof t.formTitleLabel === "string" ? t.formTitleLabel : "Title"}{" "}
                  <span className="text-danger" aria-hidden="true">
                    *
                  </span>
                </label>
                <input
                  id="edit-title"
                  name="title"
                  type="text"
                  required
                  defaultValue={editEvent.title}
                  className="border-border bg-background mt-1 w-full rounded-(--radius-card) border px-3 py-2 text-sm"
                  autoFocus
                />
              </div>

              <div>
                <label htmlFor="edit-start" className="text-muted-foreground block text-sm">
                  {typeof t.formStartLabel === "string" ? t.formStartLabel : "Start"}{" "}
                  <span className="text-danger" aria-hidden="true">
                    *
                  </span>
                </label>
                <DateTimeField
                  id="edit-start"
                  name="start"
                  value={editEvent.startAt}
                  timeZone={timeZone}
                />
              </div>

              <div>
                <label htmlFor="edit-end" className="text-muted-foreground block text-sm">
                  {typeof t.formEndLabel === "string" ? t.formEndLabel : "End"}{" "}
                  <span className="text-danger" aria-hidden="true">
                    *
                  </span>
                </label>
                <DateTimeField
                  id="edit-end"
                  name="end"
                  value={editEvent.endAt}
                  timeZone={timeZone}
                />
              </div>

              <div>
                <label htmlFor="edit-status" className="text-muted-foreground block text-sm">
                  {typeof t.formStatusLabel === "string" ? t.formStatusLabel : "Status"}
                </label>
                <select
                  id="edit-status"
                  name="status"
                  defaultValue={editEvent.status}
                  className="border-border bg-background mt-1 w-full rounded-(--radius-card) border px-3 py-2 text-sm"
                >
                  <option value="tentative">
                    {typeof t.formStatusTentative === "string"
                      ? t.formStatusTentative
                      : "Tentative"}
                  </option>
                  <option value="confirmed">
                    {typeof t.formStatusConfirmed === "string"
                      ? t.formStatusConfirmed
                      : "Confirmed"}
                  </option>
                  <option value="cancelled">
                    {typeof t.formStatusCancelled === "string"
                      ? t.formStatusCancelled
                      : "Cancelled"}
                  </option>
                </select>
              </div>

              <div>
                <label htmlFor="edit-timezone" className="text-muted-foreground block text-sm">
                  {typeof t.formTimezoneLabel === "string" ? t.formTimezoneLabel : "Time zone"}
                </label>
                <input
                  id="edit-timezone"
                  name="timezone"
                  type="text"
                  defaultValue={editEvent.timezone}
                  className="border-border bg-background ltr-island mt-1 w-full rounded-(--radius-card) border px-3 py-2 font-mono text-sm"
                  dir="ltr"
                />
              </div>

              <div className="sm:col-span-2">
                <label htmlFor="edit-location" className="text-muted-foreground block text-sm">
                  {typeof t.formLocationLabel === "string" ? t.formLocationLabel : "Location"}
                </label>
                <input
                  id="edit-location"
                  name="location"
                  type="text"
                  defaultValue={editEvent.location ?? ""}
                  placeholder={
                    typeof t.formLocationPlaceholder === "string"
                      ? t.formLocationPlaceholder
                      : "Location (optional)"
                  }
                  className="border-border bg-background mt-1 w-full rounded-(--radius-card) border px-3 py-2 text-sm"
                />
              </div>

              <div>
                <label htmlFor="edit-reminder" className="text-muted-foreground block text-sm">
                  {typeof t.formReminderLabel === "string"
                    ? t.formReminderLabel
                    : dict.calendar.formReminderLabel}
                </label>
                <select
                  id="edit-reminder"
                  name="reminderMinutes"
                  defaultValue={selectedReminderValue(
                    editEvent.reminderMinutes,
                    editEvent.reminderDisabled,
                  )}
                  className="border-border bg-background mt-1 w-full rounded-(--radius-card) border px-3 py-2 text-sm"
                >
                  {reminderOptions(editEvent.reminderMinutes, dict.tasks).map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="sm:col-span-2">
                <label htmlFor="edit-description" className="text-muted-foreground block text-sm">
                  {typeof t.formDescriptionLabel === "string"
                    ? t.formDescriptionLabel
                    : "Description"}
                </label>
                <textarea
                  id="edit-description"
                  name="description"
                  rows={3}
                  defaultValue={editEvent.description ?? ""}
                  placeholder={
                    typeof t.formDescriptionPlaceholder === "string"
                      ? t.formDescriptionPlaceholder
                      : "Additional details (optional)"
                  }
                  className="border-border bg-background mt-1 w-full resize-y rounded-(--radius-card) border px-3 py-2 text-sm"
                />
              </div>

              <div className="flex items-center gap-4 sm:col-span-2">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    name="allDay"
                    value="on"
                    defaultChecked={editEvent.isAllDay}
                  />
                  <span>
                    {typeof t.formAllDayLabel === "string" ? t.formAllDayLabel : "All day"}
                  </span>
                </label>

                <label
                  htmlFor="edit-color"
                  className="text-muted-foreground flex items-center gap-2 text-sm"
                >
                  {typeof t.formColorLabel === "string" ? t.formColorLabel : "Color"}
                  <input
                    id="edit-color"
                    name="color"
                    type="color"
                    defaultValue={editEvent.color ?? "#3b82f6"}
                    className="border-border h-8 w-8 cursor-pointer rounded border"
                    aria-label={typeof t.formColorLabel === "string" ? t.formColorLabel : "Color"}
                  />
                </label>

                <div className="flex-1" />

                <a
                  href="/calendar"
                  className="border-border bg-card text-foreground rounded-(--radius-card) border px-4 py-2 text-sm"
                >
                  {typeof t.formCancel === "string" ? t.formCancel : "Cancel"}
                </a>

                <SubmitButton
                  label={
                    typeof t.formSubmitUpdate === "string" ? t.formSubmitUpdate : "Update event"
                  }
                  variant="primary"
                />
              </div>
            </div>
          </form>
        </SectionCard>
      )}

      {/* Delete confirmation */}
      {showDelete && deleteEventRow && (
        <SectionCard
          title={typeof t.deleteTitle === "string" ? t.deleteTitle : "Delete event"}
          body={typeof t.deleteConfirm === "string" ? t.deleteConfirm : undefined}
        >
          <form action={deleteEventAction} className="flex flex-col gap-4">
            <input type="hidden" name="eventId" value={deleteEventRow.id} />
            <input type="hidden" name="expectedUpdatedAt" value={deleteEventRow.updatedAt} />

            <div className="flex flex-wrap gap-3">
              <a
                href="/calendar"
                className="border-border bg-card text-foreground rounded-(--radius-card) border px-4 py-2 text-sm"
              >
                {typeof t.deleteCancel === "string" ? t.deleteCancel : "Cancel"}
              </a>
              <SubmitButton
                label={typeof t.deleteButton === "string" ? t.deleteButton : "Delete"}
                variant="danger"
              />
            </div>
          </form>
        </SectionCard>
      )}

      {/* Agenda for the current view window: the events in the window, or an
          empty-state note when the window holds nothing. Always rendered so the
          empty window says so instead of showing a bare grid. */}
      <SectionCard title={typeof t.agendaTitle === "string" ? t.agendaTitle : dict.nav.calendar}>
        {error ? (
          <p className="text-danger text-sm" role="alert">
            {error}
          </p>
        ) : events.length === 0 ? (
          <p className="text-muted-foreground text-sm" data-testid="calendar-empty">
            {typeof t.agendaEmpty === "string" ? t.agendaEmpty : "No events in this period."}
          </p>
        ) : (
          <div className="overflow-x-auto">
            {/* No min-width: a hard min-width larger than the viewport expands the
                  mobile layout viewport (the whole page shifts and the month grid
                  becomes unclickable). Cells wrap instead — see tests/e2e/calendar.spec.ts. */}
            <table className="w-full text-sm" aria-label={dict.calendar.agendaTitle as string}>
              <thead className="text-muted-foreground">
                <tr>
                  <th className="py-2 pr-4 text-start">
                    {typeof t.agendaTime === "string" ? t.agendaTime : "Time"}
                  </th>
                  <th className="py-2 pr-4 text-start">
                    {typeof t.formTitleLabel === "string" ? t.formTitleLabel : "Title"}
                  </th>
                  <th className="hidden py-2 pr-4 text-start sm:table-cell">
                    {typeof t.formStatusLabel === "string" ? t.formStatusLabel : "Status"}
                  </th>
                  <th className="hidden py-2 pr-4 text-start md:table-cell">
                    {typeof t.formLocationLabel === "string" ? t.formLocationLabel : "Location"}
                  </th>
                  <th className="py-2 text-end" colSpan={3} aria-label="Actions">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {events.map((evt) => (
                  <tr key={evt.id} className="border-border hover:bg-accent/5 border-t">
                    <td className="py-3 pr-4">
                      <div className="ltr-island font-mono text-xs" dir="ltr">
                        {evt.isAllDay
                          ? formatDate(evt.startAt, timeZone)
                          : formatInstant(evt.startAt, timeZone)}
                      </div>
                      {evt.isAllDay ? (
                        <span className="text-muted-foreground text-xs">
                          {typeof t.agendaAllDay === "string" ? t.agendaAllDay : "All day"}
                        </span>
                      ) : (
                        <span className="text-muted-foreground ltr-island text-xs" dir="ltr">
                          → {formatInstant(evt.endAt, timeZone)}
                        </span>
                      )}
                    </td>
                    <td className="py-3 pr-4">
                      <div className="font-medium">{evt.title}</div>
                      {evt.category && (
                        <span className="text-muted-foreground text-xs">{evt.category}</span>
                      )}
                    </td>
                    <td className="hidden py-3 pr-4 sm:table-cell">
                      <span className="text-muted-foreground text-xs">
                        {reminderStatusLabel(
                          {
                            reminderMinutes: evt.reminderMinutes,
                            reminderDisabled: evt.reminderDisabled,
                          },
                          dict.tasks,
                        )}
                      </span>
                    </td>
                    <td className="hidden py-3 pr-4 sm:table-cell">
                      <span className={`text-xs font-medium ${statusColor(evt.status)}`}>
                        {statusLabel(evt.status, dict)}
                      </span>
                    </td>
                    <td className="hidden py-3 pr-4 md:table-cell">
                      {evt.location ? (
                        <span className="text-muted-foreground text-xs">{evt.location}</span>
                      ) : (
                        <span className="text-muted-foreground text-xs">—</span>
                      )}
                    </td>
                    <td className="py-3 text-end">
                      <div className="inline-flex gap-2">
                        <a
                          href={`/calendar?edit=${evt.id}`}
                          className="text-accent text-xs hover:underline"
                          aria-label={`${typeof t.detailEdit === "string" ? t.detailEdit : "Edit"} ${evt.title}`}
                        >
                          {typeof t.detailEdit === "string" ? t.detailEdit : "Edit"}
                        </a>
                        <a
                          href={`/calendar?delete=${evt.id}`}
                          className="text-danger text-xs hover:underline"
                          aria-label={`${typeof t.deleteButton === "string" ? t.deleteButton : "Delete"} ${evt.title}`}
                        >
                          {typeof t.deleteButton === "string" ? t.deleteButton : "Delete"}
                        </a>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>
    </>
  );
}
