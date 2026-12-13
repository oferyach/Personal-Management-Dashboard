import { MachineValue } from "@/components/forms";
import { getI18n } from "@/i18n/requestLocale";
import { listActivity } from "@/lib/activity";
import { AUDIT_ACTIONS, readAudit, type AuditAction, type AuditOutcome } from "@/lib/audit";
import { ACTIVITY_RESOURCE_KINDS } from "@/lib/productivity";
import { can, listDirectory } from "@/lib/rbac";
import { requirePageUser } from "@/lib/requestAuth";
import { redirect } from "next/navigation";

const FORBIDDEN_PATH = "/forbidden";

export const dynamic = "force-dynamic";

const LIMITS = [25, 100, 250] as const;

function isAuditAction(value: string | undefined): value is AuditAction {
  return !!value && (AUDIT_ACTIONS as readonly string[]).includes(value);
}

function isResourceKind(value: string | undefined) {
  return !!value && (ACTIVITY_RESOURCE_KINDS as readonly string[]).includes(value);
}

const OUTCOME_TONE: Record<AuditOutcome, string> = {
  success: "text-success",
  failure: "text-danger",
  denied: "text-warning",
  info: "text-muted-foreground",
};

/**
 * Work item 1.11 — the audit trail made readable, and the work feed beside it.
 *
 * Two different trails live in two tables and were being conflated. `audit_logs` is the
 * operator's security record — sign-ins, permission changes — and is admin-only.
 * `activity_log` is what people did to their own work — creating an event, completing a
 * task — and is scoped by `activity.view.*`, which every role holds. Showing only the
 * first meant a reader asking "what happened to this event?" found nothing but
 * sign-ins, so the two are rendered separately and each is gated on its own
 * permission. The filter is a plain GET form so the screen works without JavaScript,
 * and machine values are shown as stored beside their localized label.
 */
export default async function ActivityPage({
  searchParams,
}: {
  searchParams: Promise<{ action?: string; limit?: string; resource?: string }>;
}) {
  const { user } = await requirePageUser();
  const { dict } = await getI18n();
  const t = dict.activityPage;
  const params = await searchParams;

  const mayAudit = await can(user.actor, "audit.view");
  const mayWork = await can(user.actor, "activity.view.own");
  if (!mayAudit && !mayWork) redirect(FORBIDDEN_PATH);

  const action = isAuditAction(params.action) ? params.action : undefined;
  const limit = LIMITS.includes(Number(params.limit) as (typeof LIMITS)[number])
    ? Number(params.limit)
    : 100;
  const resource = isResourceKind(params.resource) ? params.resource : undefined;

  const rows = mayAudit ? readAudit({ action, limit }) : [];
  const work = mayWork
    ? (await listActivity(user.actor, { limit: Math.min(limit, 200) })).items.filter(
        (entry) => resource === undefined || entry.resourceType === resource,
      )
    : [];
  const names = new Map((await listDirectory()).map((row) => [row.id, row.name || row.email]));
  const labelForActor = (id: string | null) => (id ? (names.get(id) ?? null) : null);

  return (
    <>
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">{t.title}</h1>
        <p className="text-muted-foreground mt-1 text-sm">{t.subtitle}</p>
      </header>

      {mayWork ? (
        <section className="border-border bg-card mt-5 rounded-(--radius-card) border p-5">
          <h2 className="text-lg font-semibold tracking-tight">{t.workTitle}</h2>
          <p className="text-muted-foreground mt-1 text-sm">{t.workSubtitle}</p>

          <form method="get" className="mt-4 flex flex-wrap items-end gap-3 text-sm">
            <label className="text-muted-foreground" htmlFor="resource">
              {t.resourceFilterLabel}
              <select
                id="resource"
                name="resource"
                defaultValue={resource ?? ""}
                className="border-border bg-background mt-1 block rounded-(--radius-card) border px-3 py-2"
              >
                <option value="">{t.resourceFilterAll}</option>
                {ACTIVITY_RESOURCE_KINDS.map((kind) => (
                  <option key={kind} value={kind}>
                    {t.resource[kind]}
                  </option>
                ))}
              </select>
            </label>
            {action ? <input type="hidden" name="action" value={action} /> : null}
            <input type="hidden" name="limit" value={String(limit)} />
            <button
              type="submit"
              className="border-border bg-card text-foreground rounded-(--radius-card) border px-4 py-2"
            >
              {dict.common.refresh}
            </button>
          </form>

          {work.length === 0 ? (
            <p className="text-muted-foreground mt-4 text-sm">{t.workEmpty}</p>
          ) : (
            <ul className="mt-4 space-y-2">
              {work.map((entry) => (
                <li key={entry.id} className="border-border border-t pt-2 text-sm first:border-0">
                  <span className="ltr-island font-mono text-xs" dir="ltr">
                    {entry.createdAt}
                  </span>{" "}
                  <strong>{t.resource[entry.resourceType]}</strong>{" "}
                  {t.actions[entry.action as keyof typeof t.actions] ?? entry.action}{" "}
                  <span className="text-muted-foreground">
                    {t.by} {labelForActor(entry.actorUserId) ?? dict.common.unknown}
                  </span>
                  <MachineValue value={`${entry.resourceType}:${entry.resourceId}`} />
                  {entry.detail ? (
                    <span
                      className="ltr-island text-muted-foreground block font-mono text-xs break-all"
                      dir="ltr"
                    >
                      {JSON.stringify(entry.detail)}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}

      {mayAudit ? (
        <>
          <section className="border-border bg-card mt-5 rounded-(--radius-card) border p-5">
            <h2 className="text-lg font-semibold tracking-tight">{t.auditTitle}</h2>
            <p className="text-muted-foreground mt-1 text-sm">{t.auditSubtitle}</p>
          </section>
          <form method="get" className="mt-4 flex flex-wrap items-end gap-3 text-sm">
            {resource ? <input type="hidden" name="resource" value={resource} /> : null}
            <label className="text-muted-foreground" htmlFor="action">
              {t.filterLabel}
              <select
                id="action"
                name="action"
                defaultValue={action ?? ""}
                className="border-border bg-background mt-1 block rounded-(--radius-card) border px-3 py-2"
              >
                <option value="">{t.filterAll}</option>
                {AUDIT_ACTIONS.map((key) => (
                  <option key={key} value={key}>
                    {dict.auditActions[key]}
                  </option>
                ))}
              </select>
            </label>

            <label className="text-muted-foreground" htmlFor="limit">
              {t.limitLabel}
              <select
                id="limit"
                name="limit"
                defaultValue={String(limit)}
                className="border-border bg-background mt-1 block rounded-(--radius-card) border px-3 py-2"
              >
                {LIMITS.map((value) => (
                  <option key={value} value={String(value)}>
                    {value}
                  </option>
                ))}
              </select>
            </label>

            <button
              type="submit"
              className="border-border bg-card text-foreground rounded-(--radius-card) border px-4 py-2"
            >
              {dict.common.refresh}
            </button>
          </form>

          <section className="border-border bg-card mt-5 rounded-(--radius-card) border p-5">
            {rows.length === 0 ? (
              <p className="text-muted-foreground text-sm">{t.empty}</p>
            ) : (
              <div className="overflow-x-auto">
                {/* No min-width: it expands the mobile layout viewport (same fix as the calendar agenda). */}
                <table className="w-full text-sm">
                  <thead className="text-muted-foreground text-left">
                    <tr>
                      <th className="text-start">{t.columns.time}</th>
                      <th className="text-start">{t.columns.action}</th>
                      <th className="text-start">{t.columns.actor}</th>
                      <th className="text-start">{t.columns.target}</th>
                      <th className="text-start">{t.columns.outcome}</th>
                      <th className="text-start">{t.columns.ip}</th>
                      <th className="text-start">{t.columns.detail}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.id} className="border-border border-t align-top">
                        <td className="py-2">
                          <span className="ltr-island font-mono text-xs" dir="ltr">
                            {row.createdAt}
                          </span>
                        </td>
                        <td className="py-2">
                          {dict.auditActions[row.action]} <MachineValue value={row.action} />
                        </td>
                        <td className="py-2">
                          {labelForActor(row.actorUserId) ?? dict.common.unknown}{" "}
                          {row.actorUserId ? <MachineValue value={row.actorUserId} /> : null}
                        </td>
                        <td className="py-2">
                          {row.targetKind ? (
                            <>
                              {row.targetKind}{" "}
                              {row.targetUserId ? (
                                <MachineValue value={row.targetUserId} />
                              ) : row.targetId ? (
                                <MachineValue value={row.targetId} />
                              ) : null}
                            </>
                          ) : (
                            dict.common.none
                          )}
                        </td>
                        <td className={`py-2 ${OUTCOME_TONE[row.outcome]}`}>
                          {t.outcomes[row.outcome]} <MachineValue value={row.outcome} />
                        </td>
                        <td className="py-2">
                          <span className="ltr-island font-mono text-xs" dir="ltr">
                            {row.ipAddress ?? dict.common.none}
                          </span>
                        </td>
                        <td className="py-2">
                          <span className="ltr-island font-mono text-xs break-all" dir="ltr">
                            {row.detail ?? dict.common.none}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <p className="text-muted-foreground mt-4 text-xs">
              {t.note} {dict.shell.signedInAs}: {user.email}
            </p>
          </section>
        </>
      ) : null}
    </>
  );
}
