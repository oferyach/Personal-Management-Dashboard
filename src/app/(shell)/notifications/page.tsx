import Link from "next/link";

import { Feedback, SubmitButton } from "@/components/forms";
import { getI18n } from "@/i18n/requestLocale";
import type { Dictionary } from "@/i18n/dictionaries/types";
import { interpolate } from "@/lib/emailTemplates";
import { listNotifications, failedDeliveries, type NotificationRecord } from "@/lib/notifications";
import { PRIVILEGED_ROLES } from "@/lib/rbac";
import { readPreferences } from "@/lib/preferences";
import { formatInstant } from "@/lib/dateFormat";
import { requirePageUser } from "@/lib/requestAuth";
import { deleteNotificationAction, markAllReadAction, markReadAction } from "./actions";

export const dynamic = "force-dynamic";

/**
 * The notification centre (3H).
 *
 * No client script: the filter is a GET form, the pager is a set of links, and
 * mark-read/delete are server actions. That matches the rest of the shell and means
 * the page works before any JavaScript arrives.
 *
 * The service puts the reader's own id in every query, so this screen cannot show
 * anybody else's notifications even with a hand-edited id in a form.
 */

const PAGE_SIZE = 20;

/** Where a notification links to, when it links anywhere. */
function hrefFor(notification: NotificationRecord): string | null {
  if (!notification.subjectType || !notification.subjectId) return null;
  const query = new URLSearchParams();
  switch (notification.subjectType) {
    case "event":
      query.set("event", notification.subjectId);
      return `/calendar?${query.toString()}`;
    case "task":
      query.set("task", notification.subjectId);
      return `/tasks?${query.toString()}`;
    case "project":
      query.set("project", notification.subjectId);
      return `/projects?${query.toString()}`;
    case "asset":
      return `/assets/${notification.subjectId}`;
    default:
      return null;
  }
}

export default async function NotificationsPage({
  searchParams,
}: {
  searchParams: Promise<{ filter?: string; page?: string; notice?: string; done?: string }>;
}) {
  const { user } = await requirePageUser();
  const { dict } = await getI18n();
  const params = await searchParams;
  const t = dict.notificationsPage;

  const filter = params.filter === "unread" || params.filter === "read" ? params.filter : "all";
  const page = Math.max(1, Number.parseInt(params.page ?? "1", 10) || 1);
  const listing = listNotifications({ userId: user.id, filter, page, pageSize: PAGE_SIZE });
  const timezone = readPreferences(user.id).timezone;
  const privileged = PRIVILEGED_ROLES.includes(user.role);

  const messages = t.messages as unknown as Record<string, string>;
  const render = (record: NotificationRecord): string => {
    const template = messages[record.titleKey];
    if (template === undefined) return record.titleKey;
    return interpolate(template, record.params as Record<string, unknown>);
  };

  const href = (target: number): string => {
    const query = new URLSearchParams();
    if (filter !== "all") query.set("filter", filter);
    if (target > 1) query.set("page", String(target));
    const suffix = query.toString();
    return suffix === "" ? "/notifications" : `/notifications?${suffix}`;
  };

  return (
    <>
      <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t.title}</h1>
          <p className="text-muted-foreground mt-1 max-w-2xl text-sm">{t.subtitle}</p>
        </div>
        {listing.unread > 0 ? (
          <form action={markAllReadAction}>
            <SubmitButton label={`${t.markAllRead} (${listing.unread})`} variant="secondary" />
          </form>
        ) : null}
      </header>

      <Feedback dict={dict} notice={params.notice} done={params.done} />

      <form method="get" action="/notifications" className="mt-4 flex items-center gap-2">
        <span className="text-muted-foreground text-sm">{t.filterLabel}</span>
        {(["all", "unread", "read"] as const).map((value) => (
          <button
            key={value}
            type="submit"
            name="filter"
            value={value}
            className={`rounded-lg border px-3 py-1.5 text-sm ${
              filter === value
                ? "border-accent bg-accent text-accent-foreground"
                : "border-border hover:bg-muted"
            }`}
          >
            {value === "all" ? t.filterAll : value === "unread" ? t.filterUnread : t.filterRead}
          </button>
        ))}
      </form>

      <section className="border-border bg-card mt-4 rounded-(--radius-card) border p-3 shadow-sm sm:p-5">
        {listing.items.length === 0 ? (
          <p className="text-muted-foreground py-8 text-center text-sm">{t.empty}</p>
        ) : (
          <ul className="space-y-1">
            {listing.items.map((notification) => {
              const target = hrefFor(notification);
              const unread = notification.readAt === null;
              return (
                <li
                  key={notification.id}
                  className="border-border flex items-start justify-between gap-3 border-b py-3 last:border-0"
                >
                  <div className="min-w-0">
                    <p className={`text-sm ${unread ? "font-semibold" : ""}`}>
                      {render(notification)}
                    </p>
                    <p className="text-muted-foreground mt-0.5 text-xs">
                      {formatInstant(notification.createdAt, timezone)}
                      {target ? (
                        <>
                          {" · "}
                          <Link className="text-accent hover:underline" href={target}>
                            →
                          </Link>
                        </>
                      ) : null}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {unread ? (
                      <form action={markReadAction}>
                        <input type="hidden" name="id" value={notification.id} />
                        <button
                          type="submit"
                          className="border-border hover:bg-muted rounded-lg border px-2 py-1 text-xs"
                        >
                          {t.markRead}
                        </button>
                      </form>
                    ) : null}
                    <form action={deleteNotificationAction}>
                      <input type="hidden" name="id" value={notification.id} />
                      <button
                        type="submit"
                        className="border-danger text-danger hover:bg-muted rounded-(--radius-card) border px-2 py-1 text-xs"
                      >
                        {t.deleteLabel}
                      </button>
                    </form>
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {listing.totalPages > 1 ? (
          <nav
            className="mt-5 flex items-center justify-between gap-3"
            aria-label={t.paginationLabel}
          >
            {listing.page > 1 ? (
              <Link
                className="border-border hover:bg-muted rounded-lg border px-3 py-2 text-sm"
                href={href(listing.page - 1)}
              >
                {t.previousPage}
              </Link>
            ) : (
              <span />
            )}
            <span className="text-muted-foreground text-sm">
              {t.pageLabel} {listing.page} {t.pageOf} {listing.totalPages}
            </span>
            {listing.page < listing.totalPages ? (
              <Link
                className="border-border hover:bg-muted rounded-lg border px-3 py-2 text-sm"
                href={href(listing.page + 1)}
              >
                {t.nextPage}
              </Link>
            ) : (
              <span />
            )}
          </nav>
        ) : null}
      </section>

      {privileged ? <DeliveryFailures dict={dict} timezone={timezone} /> : null}
    </>
  );
}

/**
 * Delivery failures, for operators only.
 *
 * These are raw infrastructure facts — an address, a subject line, a driver error
 * string — so they are rendered untranslated and left-to-right inside Hebrew text.
 */
function DeliveryFailures({ dict, timezone }: { dict: Dictionary; timezone: string }) {
  const t = dict.notificationsPage.deliveryAdmin;
  const rows = failedDeliveries(20);

  return (
    <section className="mt-8" aria-label={t.heading}>
      <h2 className="text-lg font-semibold tracking-tight">{t.heading}</h2>
      <p className="text-muted-foreground mt-1 text-sm">{t.subtitle}</p>
      {rows.length === 0 ? (
        <p className="text-muted-foreground mt-3 text-sm">{t.empty}</p>
      ) : (
        <ul className="mt-3 space-y-2">
          {rows.map((row) => (
            <li key={row.id} className="border-border bg-card rounded-(--radius-card) border p-3">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <span className="text-sm font-medium">{t.recipient}</span>
                <span className="text-muted-foreground text-xs" dir="ltr">
                  {formatInstant(row.createdAt, timezone)}
                </span>
              </div>
              <dl className="mt-1 space-y-1 text-sm">
                <div className="flex gap-2">
                  <dt className="text-muted-foreground shrink-0">{t.subject}</dt>
                  <dd className="ltr-island break-all" dir="ltr">
                    {row.subject}
                  </dd>
                </div>
                <div className="flex gap-2">
                  <dt className="text-muted-foreground shrink-0">{t.recipient}</dt>
                  <dd className="ltr-island break-all" dir="ltr">
                    {row.recipient}
                  </dd>
                </div>
                {row.error ? (
                  <div className="flex gap-2">
                    <dt className="text-muted-foreground shrink-0">{t.error}</dt>
                    <dd className="text-destructive ltr-island break-all" dir="ltr">
                      {row.error}
                    </dd>
                  </div>
                ) : null}
              </dl>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export type NotificationsCopy = Dictionary["notificationsPage"];
