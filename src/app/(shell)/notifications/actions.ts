"use server";

import { redirect } from "next/navigation";

import { ActionError, type NoticeCode } from "@/lib/actionError";
import { getLogger } from "@/lib/log";
import { actionContext } from "@/lib/requestAuth";
import {
  deleteNotification,
  markAllNotificationsRead,
  markNotificationRead,
} from "@/lib/notifications";

/**
 * Server actions for the notification centre (3H).
 *
 * Reading is a GET form in the page; these are the three writes. Every one takes the
 * user id from the session and puts it in the statement itself, so there is no path
 * by which one reader marks, reads or deletes another reader's notifications.
 *
 * A notification that is not the caller's reports success anyway. Distinguishing
 * "not yours" from "already read" would confirm that an id exists, and the reader
 * has no action to take either way — the same reasoning `deleteNotification`
 * uses in the service.
 */
const NOTIFICATIONS_PATH = "/notifications";

const log = getLogger("notifications.actions");

async function run(
  work: (
    userId: string,
  ) =>
    { done: string } | { notice: NoticeCode } | Promise<{ done: string } | { notice: NoticeCode }>,
): Promise<never> {
  let outcome: { done: string } | { notice: NoticeCode } = { notice: "failed" };
  try {
    const ctx = await actionContext();
    outcome = await work(ctx.user.id);
  } catch (error) {
    const notice: NoticeCode = error instanceof ActionError ? error.notice : "failed";
    if (notice === "failed") log.error("notification action failed", { message: String(error) });
    outcome = { notice };
  }
  const query = new URLSearchParams();
  if ("done" in outcome) query.set("done", outcome.done);
  if ("notice" in outcome) query.set("notice", outcome.notice);
  redirect(`${NOTIFICATIONS_PATH}?${query.toString()}`);
}

function requireId(raw: unknown): string {
  const id = typeof raw === "string" ? raw.trim() : "";
  if (id === "") throw new ActionError("invalid_input", "MISSING_NOTIFICATION_ID");
  return id;
}

export async function markReadAction(formData: FormData): Promise<never> {
  return run((userId) => {
    markNotificationRead(userId, requireId(formData.get("id")));
    return { done: "notificationRead" };
  });
}

export async function markAllReadAction(): Promise<never> {
  return run((userId) => {
    markAllNotificationsRead(userId);
    return { done: "notificationsRead" };
  });
}

export async function deleteNotificationAction(formData: FormData): Promise<never> {
  return run((userId) => {
    deleteNotification(userId, requireId(formData.get("id")));
    return { done: "notificationDeleted" };
  });
}
