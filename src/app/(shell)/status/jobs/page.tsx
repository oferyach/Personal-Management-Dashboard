import Link from "next/link";

import { Feedback, SubmitButton } from "@/components/forms";
import { LanguageToggle } from "@/i18n/LanguageToggle";
import { getI18n } from "@/i18n/requestLocale";
import { formatInstant } from "@/lib/dateFormat";
import { can } from "@/lib/rbac";
import { requirePageUser } from "@/lib/requestAuth";
import { readWorkerAdminSnapshot } from "@/lib/workerAdmin";

import { retryJobAction } from "./actions";

export const dynamic = "force-dynamic";

/**
 * Worker administration (Phase 3I): queue counts, schedules, worker heartbeat,
 * recent jobs and attempts, and the effective mail configuration.
 *
 * The privacy rules live in the read model (`@/lib/workerAdmin`), not here:
 * job payloads are never selected, and every diagnostic string is redacted on
 * the way out. This page shows *that* work failed and *why* in sanitized form,
 * never message content.
 */

/** A raw machine value (id, enum code, timestamp): never translated, never reflowed. */
function Machine({ children }: { children: React.ReactNode }) {
  return (
    <span className="ltr-island font-mono text-xs" dir="ltr">
      {children}
    </span>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section
      className="border-border bg-card rounded-(--radius-card) border p-5"
      aria-label={title}
    >
      <h2 className="text-muted-foreground text-sm font-semibold tracking-wide uppercase">
        {title}
      </h2>
      <div className="mt-4">{children}</div>
    </section>
  );
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <dt className="text-muted-foreground">{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function Table({ head, children }: { head: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-175 text-sm">
        <thead className="text-muted-foreground text-left">
          <tr>{head}</tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

const Th = ({ children }: { children: React.ReactNode }) => (
  <th className="text-start font-medium">{children}</th>
);
const Td = ({ children }: { children?: React.ReactNode }) => (
  <td className="py-2 align-top">{children}</td>
);

export default async function WorkerJobsPage({
  searchParams,
}: {
  searchParams: Promise<{ notice?: string; done?: string }>;
}) {
  const { user } = await requirePageUser();
  const mayView = await can(user.actor, "system.jobs.view");
  const mayManage = await can(user.actor, "system.jobs.manage");
  const mayEditSmtp = await can(user.actor, "settings.integrations.view");
  const { locale, dict } = await getI18n();
  const t = dict.pages.jobs;
  const s = dict.states;
  const params = await searchParams;

  if (!mayView) {
    return (
      <>
        <h1 className="text-2xl font-semibold tracking-tight">{t.title}</h1>
        <p
          className="border-warning bg-warning/10 mt-4 rounded-(--radius-card) border px-4 py-3 text-sm"
          role="alert"
        >
          {dict.notices.forbidden}
        </p>
      </>
    );
  }

  const snapshot = readWorkerAdminSnapshot();
  const workerState = snapshot.worker.alive
    ? "online"
    : snapshot.worker.heartbeatAt === null
      ? "not_installed"
      : "stale";
  const time = (value: string | null): string => (value ? formatInstant(value) : "—");
  const jobStateLabel = (state: string): string =>
    s.jobState[state as keyof typeof s.jobState] ?? state;

  return (
    <>
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t.title}</h1>
          <p className="text-muted-foreground mt-1 text-sm">{t.subtitle}</p>
        </div>
        <div className="flex items-center gap-3">
          <LanguageToggle locale={locale} dict={dict} nextPath="/status/jobs" />
        </div>
      </header>

      <div className="mt-4">
        <Feedback dict={dict} notice={params.notice} done={params.done} />
      </div>

      <div className="mt-6 grid gap-4 sm:grid-cols-2">
        <Section title={t.cards.worker}>
          <dl className="space-y-2 text-sm">
            <Row
              label={dict.status.labels.state}
              value={
                <span
                  className={`rounded-full px-2.5 py-1 text-xs font-medium ${
                    workerState === "online"
                      ? "bg-success/15 text-success"
                      : "bg-muted text-muted-foreground"
                  }`}
                >
                  {s.worker[workerState as keyof typeof s.worker]}
                </span>
              }
            />
            {snapshot.worker.workerId !== null ? (
              <Row
                label={t.labels.workerId}
                value={
                  <Machine>
                    {snapshot.worker.workerId}
                    {snapshot.worker.pid !== null ? ` (pid ${snapshot.worker.pid})` : ""}
                  </Machine>
                }
              />
            ) : null}
            {snapshot.worker.startedAt !== null ? (
              <Row label={t.labels.startedAt} value={time(snapshot.worker.startedAt)} />
            ) : null}
            <Row
              label={t.labels.heartbeatAge}
              value={
                snapshot.worker.heartbeatAgeSeconds === null
                  ? "—"
                  : `${snapshot.worker.heartbeatAgeSeconds} ${dict.units.seconds}`
              }
            />
          </dl>
          <p className="text-muted-foreground mt-3 text-xs">
            {s.workerDetail[workerState as keyof typeof s.workerDetail]}
          </p>
        </Section>

        <Section title={t.cards.queue}>
          <dl className="space-y-2 text-sm">
            <Row label={t.labels.queued} value={snapshot.stats.queued} />
            <Row label={t.labels.running} value={snapshot.stats.running} />
            <Row label={t.labels.failed} value={snapshot.stats.failed} />
            <Row label={t.labels.stale} value={snapshot.stats.stale} />
          </dl>
        </Section>
      </div>

      <div className="mt-6 space-y-6">
        <Section title={t.cards.schedules}>
          {snapshot.schedules.length === 0 ? (
            <p className="text-muted-foreground text-sm">{t.empty.schedules}</p>
          ) : (
            <Table
              head={
                <>
                  <Th>{t.labels.name}</Th>
                  <Th>{t.labels.jobType}</Th>
                  <Th>{t.labels.interval}</Th>
                  <Th>{t.labels.enabled}</Th>
                  <Th>{t.labels.nextRunAt}</Th>
                  <Th>{t.labels.lastRunAt}</Th>
                  <Th>{t.labels.lastError}</Th>
                </>
              }
            >
              {snapshot.schedules.map((schedule) => (
                <tr key={schedule.id} className="border-border border-t align-top">
                  <Td>
                    <Machine>{schedule.name}</Machine>
                  </Td>
                  <Td>
                    <Machine>{schedule.jobType}</Machine>
                  </Td>
                  <Td>{schedule.intervalSeconds}</Td>
                  <Td>{schedule.enabled ? dict.common.yes : dict.common.no}</Td>
                  <Td>{time(schedule.nextRunAt)}</Td>
                  <Td>{time(schedule.lastRunAt)}</Td>
                  <Td>{schedule.lastError ? <Machine>{schedule.lastError}</Machine> : "—"}</Td>
                </tr>
              ))}
            </Table>
          )}
        </Section>

        <Section title={t.cards.jobs}>
          {snapshot.jobs.length === 0 ? (
            <p className="text-muted-foreground text-sm">{t.empty.jobs}</p>
          ) : (
            <Table
              head={
                <>
                  <Th>{t.labels.type}</Th>
                  <Th>{t.labels.state}</Th>
                  <Th>{t.labels.attempts}</Th>
                  <Th>{t.labels.runAfter}</Th>
                  <Th>{t.labels.updatedAt}</Th>
                  <Th>{t.labels.dedupeKey}</Th>
                  <Th>{t.labels.lastError}</Th>
                  <Th>{t.labels.actions}</Th>
                </>
              }
            >
              {snapshot.jobs.map((job) => (
                <tr key={job.id} className="border-border border-t align-top">
                  <Td>
                    <Machine>{job.type}</Machine>
                  </Td>
                  <Td>
                    <span
                      className={`rounded-full px-2.5 py-1 text-xs font-medium ${
                        job.state === "succeeded"
                          ? "bg-success/15 text-success"
                          : job.state === "failed" || job.state === "running"
                            ? "bg-warning/15 text-warning"
                            : "bg-muted text-muted-foreground"
                      }`}
                      data-value={job.state}
                    >
                      {jobStateLabel(job.state)}
                    </span>
                  </Td>
                  <Td>
                    {job.attempts}/{job.maxAttempts}
                  </Td>
                  <Td>{time(job.runAfter)}</Td>
                  <Td>{time(job.updatedAt)}</Td>
                  <Td>{job.dedupeKey ? <Machine>{job.dedupeKey}</Machine> : "—"}</Td>
                  <Td>{job.lastError ? <Machine>{job.lastError}</Machine> : "—"}</Td>
                  <Td>
                    {job.state === "failed" && mayManage ? (
                      <form action={retryJobAction}>
                        <input type="hidden" name="jobId" value={job.id} />
                        <SubmitButton label={t.labels.retry} variant="secondary" />
                      </form>
                    ) : null}
                  </Td>
                </tr>
              ))}
            </Table>
          )}
        </Section>

        <Section title={t.cards.runs}>
          {snapshot.runs.length === 0 ? (
            <p className="text-muted-foreground text-sm">{t.empty.runs}</p>
          ) : (
            <Table
              head={
                <>
                  <Th>{t.labels.jobType}</Th>
                  <Th>{t.labels.attempt}</Th>
                  <Th>{t.labels.state}</Th>
                  <Th>{t.labels.worker}</Th>
                  <Th>{t.labels.started}</Th>
                  <Th>{t.labels.finished}</Th>
                  <Th>{t.labels.error}</Th>
                </>
              }
            >
              {snapshot.runs.map((run) => (
                <tr key={run.id} className="border-border border-t align-top">
                  <Td>
                    <Machine>{run.jobType}</Machine>
                  </Td>
                  <Td>{run.attempt}</Td>
                  <Td>{jobStateLabel(run.state)}</Td>
                  <Td>{run.workerId ? <Machine>{run.workerId}</Machine> : "—"}</Td>
                  <Td>{time(run.startedAt)}</Td>
                  <Td>{time(run.finishedAt)}</Td>
                  <Td>{run.error ? <Machine>{run.error}</Machine> : "—"}</Td>
                </tr>
              ))}
            </Table>
          )}
        </Section>

        <Section title={t.cards.smtp}>
          <dl className="space-y-2 text-sm">
            <Row
              label={t.labels.source}
              value={
                <span
                  className={`rounded-full px-2.5 py-1 text-xs font-medium ${
                    snapshot.smtp.source === "none"
                      ? "bg-muted text-muted-foreground"
                      : "bg-success/15 text-success"
                  }`}
                  data-value={snapshot.smtp.source}
                >
                  {t.sources[snapshot.smtp.source]}
                </span>
              }
            />
            {snapshot.smtp.settings !== null ? (
              <>
                <Row
                  label={t.labels.host}
                  value={
                    <Machine>
                      {snapshot.smtp.settings.host}:{snapshot.smtp.settings.port}
                    </Machine>
                  }
                />
                <Row label={t.labels.security} value={<Machine>{snapshot.smtp.settings.security}</Machine>} />
                <Row label={t.labels.user} value={<Machine>{snapshot.smtp.settings.user}</Machine>} />
                <Row label={t.labels.from} value={<Machine>{snapshot.smtp.settings.from}</Machine>} />
                <Row label={t.labels.fromName} value={snapshot.smtp.settings.fromName} />
                <Row
                  label={t.labels.passwordStored}
                  value={snapshot.smtp.settings.hasPassword ? dict.common.yes : dict.common.no}
                />
              </>
            ) : null}
            {mayEditSmtp ? (
              <Row
                label={t.manageLink}
                value={
                  <Link className="text-accent underline underline-offset-4" href="/settings/integrations">
                    {t.manageLink}
                  </Link>
                }
              />
            ) : null}
          </dl>
        </Section>
      </div>

      <footer className="text-muted-foreground mt-10 flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
        <Link className="text-accent underline underline-offset-4" href="/status">
          {t.backToStatus}
        </Link>
      </footer>
    </>
  );
}
