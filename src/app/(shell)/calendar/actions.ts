"use server";

import { redirect } from "next/navigation";

import {
  ActionError,
  isProductivityError,
  noticeForProductivityError,
  type NoticeCode,
} from "@/lib/actionError";
import { mustAllow } from "@/lib/actionGuard";
import { parseReminderSelection } from "@/lib/reminderOptions";
import { readDateTimeField } from "@/lib/localInput";
import {
  createEvent,
  deleteEvent,
  updateEvent,
  editRecurrence,
  deleteRecurrence,
} from "@/lib/events";
import { createEventBody, updateEventBody } from "@/lib/eventsApi";
import { actionContext, type ActionContext } from "@/lib/requestAuth";
import { readPreferences } from "@/lib/preferences";

/**
 * Server actions for the calendar page (packet 2D).
 *
 * All mutations go through the service layer which enforces RBAC, validation,
 * and activity logging. The actions redirect back to the calendar page with a
 * `?done=` code on success or `?notice=` on failure.
 */

const CALENDAR_PATH = "/calendar";

/**
 * The per-item reminder choice from a form, as the two columns the service stores.
 *
 * `undefined` when the field was not submitted at all, so a patch that never mentions
 * reminders cannot clear them. One control covers three states, so the mapping from
 * that control to the pair of columns lives in `parseReminderSelection` rather than
 * being rebuilt per action.
 */
function reminderChoiceOf(formData: FormData):
  | {
      reminderMinutes: number | null;
      reminderDisabled: boolean;
    }
  | undefined {
  return parseReminderSelection(formData.get("reminderMinutes")) ?? undefined;
}

/**
/**
 * Runs one action, then redirects with the outcome. `ActionError` carries a user-safe
 * notice code; a `ProductivityError` from the service layer carries a reason that
 * maps to one. Anything else is a bug rather than a rejected input, so it is logged
 * with its stack before being reported as the generic failure: a notice on screen
 * cannot be debugged from afterwards.
 */
async function run(
  work: (ctx: ActionContext) => Promise<{ done: string } | { notice: NoticeCode }>,
): Promise<never> {
  let outcome: { done: string } | { notice: NoticeCode } = { notice: "failed" };
  try {
    const ctx = await actionContext();
    outcome = await work(ctx);
  } catch (error) {
    if (error instanceof ActionError) {
      outcome = { notice: error.notice };
    } else if (isProductivityError(error)) {
      const mapped = noticeForProductivityError(error);
      console.error("calendar action rejected", { reason: mapped.machineCode });
      outcome = { notice: mapped.notice };
    } else {
      console.error("calendar action failed", error);
    }
  }
  const query = new URLSearchParams();
  if ("done" in outcome) query.set("done", outcome.done);
  if ("notice" in outcome) query.set("notice", outcome.notice);
  redirect(`${CALENDAR_PATH}?${query.toString()}`);
}

/**
 * POST /calendar — create a new event.
 */
export async function createEventAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "calendar.create");

    const rawTimezone = formData.get("timezone");
    const timezone =
      typeof rawTimezone === "string" && rawTimezone !== ""
        ? rawTimezone
        : readPreferences(ctx.user.id).timezone;

    // Convert the picker's wall clock (no timezone) to an ISO-8601 instant.
    const start = readDateTimeField(formData, "start", timezone);
    const end = readDateTimeField(formData, "end", timezone);

    const body = {
      title: formData.get("title"),
      start,
      end,
      description: formData.get("description") || undefined,
      timezone,
      allDay: formData.get("allDay") === "on",
      status: formData.get("status") || undefined,
      category: formData.get("category") || undefined,
      color: formData.get("color") || undefined,
      location: formData.get("location") || undefined,
      ...reminderChoiceOf(formData),
    };

    // Validate shape before calling the service
    const parsed = createEventBody.safeParse(body);
    if (!parsed.success) {
      throw new ActionError("invalid_input", "Event body is malformed.");
    }

    // A start that has already gone by can never notify anybody. `planRowsFor` skips a
    // reminder whose fire time is in the past, so such an event saved, showed up on the
    // calendar as scheduled, and silently emailed nobody — which looks exactly like a
    // broken reminder rather than an impossible one. Refused here, while the reader can
    // still change it, rather than in the service: the service is also how a past event
    // gets recorded after the fact, and that stays allowed.
    if (parsed.data.start !== undefined && parsed.data.start < new Date().toISOString()) {
      throw new ActionError("start_in_past", "EVENT_START_IN_PAST");
    }

    await createEvent(ctx.user.actor, {
      actor: ctx.user.actor,
      title: parsed.data.title,
      start: parsed.data.start,
      end: parsed.data.end,
      description: parsed.data.description,
      timezone: parsed.data.timezone,
      allDay: parsed.data.allDay,
      status: parsed.data.status,
      category: parsed.data.category,
      color: parsed.data.color,
      location: parsed.data.location,
      reminderMinutes: parsed.data.reminderMinutes,
      reminderDisabled: parsed.data.reminderDisabled,
    });

    return { done: "eventCreated" };
  });
}

/**
 * PATCH /calendar/{id} — update an existing event.
 */
export async function updateEventAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "calendar.edit.own");

    const eventId = formData.get("eventId");
    const expectedUpdatedAt = formData.get("expectedUpdatedAt");

    if (typeof eventId !== "string" || eventId.length === 0) {
      throw new ActionError("invalid_input", "Event ID is required.");
    }
    if (typeof expectedUpdatedAt !== "string" || expectedUpdatedAt.length === 0) {
      throw new ActionError("invalid_input", "Expected updated_at is required.");
    }

    const rawTimezone = formData.get("timezone");
    const timezone =
      typeof rawTimezone === "string" && rawTimezone !== ""
        ? rawTimezone
        : readPreferences(ctx.user.id).timezone;

    // Convert the picker's wall clock (no timezone) to an ISO-8601 instant.
    const start = readDateTimeField(formData, "start", timezone);
    const end = readDateTimeField(formData, "end", timezone);

    const body = {
      expectedUpdatedAt,
      title: formData.get("title"),
      start,
      end,
      description: formData.get("description") || undefined,
      timezone,
      allDay: formData.get("allDay") === "on",
      status: formData.get("status") || undefined,
      category: formData.get("category") || undefined,
      color: formData.get("color") || undefined,
      location: formData.get("location") || undefined,
      ...reminderChoiceOf(formData),
    };

    // Validate shape before calling the service
    const parsed = updateEventBody.safeParse(body);
    if (!parsed.success) {
      throw new ActionError("invalid_input", "Event body is malformed.");
    }

    await updateEvent(ctx.user.actor, {
      actor: ctx.user.actor,
      eventId,
      expectedUpdatedAt: parsed.data.expectedUpdatedAt,
      title: parsed.data.title,
      start: parsed.data.start,
      end: parsed.data.end,
      description: parsed.data.description,
      timezone: parsed.data.timezone,
      allDay: parsed.data.allDay,
      status: parsed.data.status,
      category: parsed.data.category,
      color: parsed.data.color,
      location: parsed.data.location,
      reminderMinutes: parsed.data.reminderMinutes,
      reminderDisabled: parsed.data.reminderDisabled,
    });

    return { done: "eventUpdated" };
  });
}

/**
 * DELETE /calendar/{id} — delete an event.
 */
export async function deleteEventAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "calendar.edit.own");

    const eventId = formData.get("eventId");
    const expectedUpdatedAt = formData.get("expectedUpdatedAt");

    if (typeof eventId !== "string" || eventId.length === 0) {
      throw new ActionError("invalid_input", "Event ID is required.");
    }

    const input: Parameters<typeof deleteEvent>[1] = {
      actor: ctx.user.actor,
      eventId,
    };
    if (typeof expectedUpdatedAt === "string" && expectedUpdatedAt.length > 0) {
      input.expectedUpdatedAt = expectedUpdatedAt;
    }

    await deleteEvent(ctx.user.actor, input);

    return { done: "eventDeleted" };
  });
}

/**
 * PATCH /calendar/{id}/recurrence — edit a recurring series occurrence.
 */
export async function editRecurrenceAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "calendar.edit.own");

    const eventId = formData.get("eventId");
    const mode = formData.get("mode");
    const wall = formData.get("wall");

    if (typeof eventId !== "string" || eventId.length === 0) {
      throw new ActionError("invalid_input", "Event ID is required.");
    }
    if (typeof mode !== "string" || !["one", "thisAndFuture", "entireSeries"].includes(mode)) {
      throw new ActionError("invalid_input", "Invalid edit mode.");
    }
    if ((mode === "one" || mode === "thisAndFuture") && typeof wall !== "string") {
      throw new ActionError("invalid_input", "Wall stamp is required for this mode.");
    }

    const rawTimezone = formData.get("timezone");
    const timezone =
      typeof rawTimezone === "string" && rawTimezone !== ""
        ? rawTimezone
        : readPreferences(ctx.user.id).timezone;

    const start = readDateTimeField(formData, "start", timezone);
    const end = readDateTimeField(formData, "end", timezone);

    await editRecurrence(ctx.user.actor, {
      eventId,
      mode: mode as "one" | "thisAndFuture" | "entireSeries",
      wall: mode === "one" || mode === "thisAndFuture" ? wall : undefined,
      title: formData.get("title"),
      description: formData.get("description") || undefined,
      start,
      end,
      timezone,
      allDay: formData.get("allDay") === "on",
      status: formData.get("status") || undefined,
      category: formData.get("category") || undefined,
      color: formData.get("color") || undefined,
      location: formData.get("location") || undefined,
    });

    return { done: "recurrenceEdited" };
  });
}

/**
 * DELETE /calendar/{id}/recurrence — delete occurrences of a recurring series.
 */
export async function deleteRecurrenceAction(formData: FormData): Promise<never> {
  return run(async (ctx) => {
    await mustAllow(ctx, "calendar.edit.own");

    const eventId = formData.get("eventId");
    const mode = formData.get("mode");
    const wall = formData.get("wall");

    if (typeof eventId !== "string" || eventId.length === 0) {
      throw new ActionError("invalid_input", "Event ID is required.");
    }
    if (typeof mode !== "string" || !["one", "thisAndFuture", "entireSeries"].includes(mode)) {
      throw new ActionError("invalid_input", "Invalid delete mode.");
    }
    if ((mode === "one" || mode === "thisAndFuture") && typeof wall !== "string") {
      throw new ActionError("invalid_input", "Wall stamp is required for this mode.");
    }

    await deleteRecurrence(ctx.user.actor, {
      eventId,
      mode: mode as "one" | "thisAndFuture" | "entireSeries",
      wall: mode === "one" || mode === "thisAndFuture" ? wall : undefined,
    });

    return { done: "recurrenceDeleted" };
  });
}
