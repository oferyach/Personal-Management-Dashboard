"use server";

import { redirect } from "next/navigation";

import { ActionError, type NoticeCode } from "@/lib/actionError";
import { mustAllow } from "@/lib/actionGuard";
import { createEvent, deleteEvent, updateEvent } from "@/lib/events";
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
 * Convert a `datetime-local` value (e.g. `2026-11-29T16:46`) to an ISO-8601
 * instant in the user's timezone.  The HTML input sends local time without a
 * timezone offset, so we must attach one before the service layer's
 * `INSTANT_SHAPE` regex will accept it.
 */
function localToIso(local: string, timezone: string): string {
  const [datePart, timePart] = local.split("T");
  // Create a Date that represents the local time in the target timezone.
  // We do this by constructing a UTC Date and then adjusting for the offset.
  const utcDate = new Date(`${datePart}T${timePart}Z`);
  // Get the offset using Intl.DateTimeFormat.
  const offsetFormatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    timeZoneName: "longOffset",
  });
  const parts = offsetFormatter.formatToParts(utcDate);
  const offsetPart = parts.find((p) => p.type === "timeZoneName");
  let offset = offsetPart?.value ?? "+00:00";
  // Normalize: "UTC" → "+00:00", "GMT+0" → "+00:00", "GMT+02:00" → "+02:00", etc.
  if (offset === "UTC" || offset === "GMT" || offset === "GMT+0" || offset === "GMT-0") {
    offset = "+00:00";
  } else if (offset.startsWith("GMT")) {
    // Remove "GMT" prefix, keep the sign and offset
    offset = offset.replace("GMT", "");
    // Ensure the offset has the correct format (e.g., "+2:00" → "+02:00")
    const match = offset.match(/^([+-])(\d{1,2}):?(\d{2})$/);
    if (match) {
      offset = `${match[1]}${match[2].padStart(2, "0")}:${match[3]}`;
    }
  }
  return `${datePart}T${timePart}${offset}`;
}

/**
 * Runs one action, then redirects with the outcome. `ActionError` carries a user-safe
 * notice code; anything unexpected is reported as the generic failure.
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

    const rawStart = formData.get("start");
    const rawEnd = formData.get("end");
    const rawTimezone = formData.get("timezone") || undefined;
    const timezone =
      rawTimezone === undefined || rawTimezone === "" ? readPreferences(ctx.user.id).timezone : rawTimezone;

    // Convert datetime-local values (no timezone) to ISO-8601 with offset.
    const start = typeof rawStart === "string" ? localToIso(rawStart, timezone) : rawStart;
    const end = typeof rawEnd === "string" ? localToIso(rawEnd, timezone) : rawEnd;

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
    };

    // Validate shape before calling the service
    const parsed = createEventBody.safeParse(body);
    if (!parsed.success) {
      throw new ActionError("invalid_input", "Event body is malformed.");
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

    const rawStart = formData.get("start");
    const rawEnd = formData.get("end");
    const rawTimezone = formData.get("timezone") || undefined;
    const timezone =
      rawTimezone === undefined || rawTimezone === "" ? readPreferences(ctx.user.id).timezone : rawTimezone;

    // Convert datetime-local values (no timezone) to ISO-8601 with offset.
    const start = typeof rawStart === "string" ? localToIso(rawStart, timezone) : rawStart;
    const end = typeof rawEnd === "string" ? localToIso(rawEnd, timezone) : rawEnd;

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
