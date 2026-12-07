import { Feedback, SectionCard, SelectField, SubmitButton, TextField } from "@/components/forms";
import { getI18n } from "@/i18n/requestLocale";
import type { Dictionary } from "@/i18n/dictionaries/types";
import { AuthorizationError } from "@/lib/rbac";
import { listDirectory, type DirectoryUser } from "@/lib/rbac";
import { readPreferences } from "@/lib/preferences";
import { ProductivityError } from "@/lib/productivity";
import { requirePageUser } from "@/lib/requestAuth";
import {
  activeFilterCount,
  buildProjectConsoleQuery,
  consoleHref,
  FILTER_STATUS_KEYS,
  type ProjectConsoleChoice,
  type ProjectConsoleParams,
} from "@/lib/projectConsoleQuery";
import {
  getProject,
  getProjectStats,
  listMembers,
  listProjects,
  type ProjectMemberRecord,
  type ProjectRecord,
  type ProjectStats,
} from "@/lib/projects";
import { listTasks, type TaskRecord } from "@/lib/tasks";
import {
  addMemberAction,
  assignTaskAction,
  createProjectAction,
  deleteProjectAction,
  removeMemberAction,
  unassignTaskAction,
  updateProjectAction,
} from "./actions";

/**
 * The projects console (work item 1.8). Read-only grid plus the forms that name
 * one project by id, exactly as the tasks console works: filtering, sorting and
 * paging live in the address, so the whole console survives without client
 * script.
 */

/** Rows per page. The service clamps whatever it is given; this is the console's own choice. */
const PAGE_SIZE = 10;

/** Display an ISO instant in the reader's locale; the code stays machine-shaped. */
function formatInstant(iso: string | null, locale: string, timeZone: string): string {
  if (iso === null) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(locale, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZone,
  });
}

/** Start and target read as dates, not instants; both are stored UTC. */
function formatDay(iso: string | null, locale: string, timeZone: string): string {
  if (iso === null) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString(locale, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    timeZone,
  });
}

/** Convert a stored UTC instant into the reader's `datetime-local` wall time. */
function localDateTimeValue(iso: string | null, timeZone: string): string {
  if (iso === null) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}`;
}

/** One label set, either the dictionary's or this file's. A missing key is a bug. */
type ProjectCopy = Dictionary["projectsPage"];

/**
 * What the console renders for one address. The grid is authoritative only for
 * the page in view: `total` counts every match, and `totalPages` decides whether
 * the pager offers another page.
 */
type ProjectConsoleView = {
  title: string;
  intro: string;
  forbidden: boolean;
  notice: string | null;
  done: string | null;
  rows: ProjectRecord[];
  stats: ProjectStats[];
  total: number;
  page: number;
  totalPages: number;
  pageSize: number;
  /** The project named by `?project=`, or null when the forms have no target. */
  detail: ProjectRecord | null;
  detailStats: ProjectStats | null;
  members: ProjectMemberRecord[];
  directory: DirectoryUser[];
  availableTasks: TaskRecord[];
  projectTasks: TaskRecord[];
  choice: ProjectConsoleChoice;
  locale: string;
  timeZone: string;
  showCreate: boolean;
  showDelete: boolean;
};

function emptyView(
  copy: ProjectCopy,
  choice: ProjectConsoleChoice,
  locale: string,
  timeZone: string,
): ProjectConsoleView {
  return {
    title: copy.title,
    intro: copy.subtitle,
    forbidden: false,
    notice: null,
    done: null,
    rows: [],
    stats: [],
    total: 0,
    page: 1,
    totalPages: 1,
    pageSize: PAGE_SIZE,
    detail: null,
    detailStats: null,
    members: [],
    directory: [],
    availableTasks: [],
    projectTasks: [],
    choice,
    locale,
    timeZone,
    showCreate: false,
    showDelete: false,
  };
}

async function viewProjects(
  searchParams: ProjectConsoleParams & {
    project?: string;
    notice?: string;
    done?: string;
    create?: string;
    delete?: string;
  },
  dict: Dictionary,
  locale: string,
): Promise<ProjectConsoleView> {
  const { user } = await requirePageUser();
  const copy = dict.projectsPage;
  const { query, choice } = buildProjectConsoleQuery(searchParams);
  const timeZone = readPreferences(user.id).timezone;
  const view = emptyView(copy, choice, locale, timeZone);
  view.notice = searchParams.notice ?? null;
  view.done = searchParams.done ?? null;
  view.showCreate = searchParams.create !== undefined;
  view.showDelete = searchParams.delete !== undefined;

  try {
    const list = await listProjects({
      actor: user.actor,
      pageSize: PAGE_SIZE,
      ...query,
    });
    view.total = list.total;
    view.page = list.page;
    view.totalPages = list.totalPages;
    view.rows = list.projects;
    view.stats = await Promise.all(list.projects.map((row) => getProjectStats(user.actor, row.id)));
    if (searchParams.project === undefined) return view;

    const [detail, detailStats, members, directory, taskList] = await Promise.all([
      getProject(user.actor, searchParams.project),
      getProjectStats(user.actor, searchParams.project),
      listMembers(user.actor, searchParams.project),
      listDirectory(),
      listTasks({ actor: user.actor, pageSize: 200, sortBy: "title" }),
    ]);
    view.detail = detail;
    view.detailStats = detailStats;
    view.members = members;
    view.directory = directory;
    view.availableTasks = taskList.tasks.filter((task) => task.projectId === null);
    view.projectTasks = taskList.tasks.filter((task) => task.projectId === detail.id);
    return view;
  } catch (error) {
    // A reader whose role holds no project grant still gets the destination, not
    // a server error: the reason stays in the machine code.
    if (error instanceof AuthorizationError) {
      return { ...view, forbidden: true, intro: copy.denied };
    }
    // The named project is not one this account can open. The grid stays.
    if (error instanceof ProductivityError && error.reason === "not_found") {
      return { ...view, notice: "not_found" };
    }
    throw error;
  }
}

export const dynamic = "force-dynamic";

export default async function ProjectsPage({
  searchParams,
}: {
  searchParams: Promise<
    ProjectConsoleParams & {
      project?: string;
      notice?: string;
      done?: string;
      create?: string;
      delete?: string;
    }
  >;
}) {
  const { dict, locale } = await getI18n();
  const view = await viewProjects(await searchParams, dict, locale);
  return <ConsoleView dict={dict} view={view} />;
}

function ConsoleView({ dict, view }: { dict: Dictionary; view: ProjectConsoleView }) {
  const t = dict.projectsPage;

  return (
    <>
      <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{view.title}</h1>
          <p className="text-muted-foreground mt-1 max-w-2xl text-sm">{view.intro}</p>
        </div>
        <a
          className="bg-accent text-accent-foreground inline-flex min-h-10 items-center justify-center rounded-lg px-4 py-2 text-sm font-semibold shadow-sm hover:opacity-90"
          href="/projects?create=1"
        >
          <span aria-hidden="true" className="me-2 text-lg leading-none">
            +
          </span>
          {t.createFormTitle}
        </a>
      </header>

      <Feedback dict={dict} notice={view.notice ?? undefined} done={view.done ?? undefined} />

      {view.forbidden ? (
        <SectionCard title={t.filterTitle} body={t.denied}>
          <p className="text-muted-foreground mt-4 font-mono text-xs">{t.filterHint}</p>
        </SectionCard>
      ) : (
        <>
          <ProjectFilterForm dict={t} choice={view.choice} />
          <section className="border-border bg-card rounded-(--radius-card) border p-3 shadow-sm sm:p-5">
            <div className="mb-4 flex items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-semibold">{t.title}</h2>
                <p className="text-muted-foreground text-sm">
                  {view.total} {t.matchCount}
                </p>
              </div>
              {activeFilterCount(view.choice) > 0 ? (
                <a className="text-accent text-sm font-medium hover:underline" href="/projects">
                  {t.clearFilters}
                </a>
              ) : null}
            </div>
            {view.rows.length === 0 ? (
              <p className="text-muted-foreground py-8 text-center text-sm">{t.empty}</p>
            ) : (
              <ProjectTable
                rows={view.rows}
                stats={view.stats}
                labels={t}
                locale={view.locale}
                timeZone={view.timeZone}
              />
            )}
            <Pager
              current={view.page}
              totalPages={view.totalPages}
              total={view.total}
              choice={view.choice}
              dict={t}
            />
          </section>
        </>
      )}

      {view.showCreate ? <CreateProjectForm dict={t} /> : null}

      {view.detail && view.detailStats ? <ProjectDetail dict={t} view={view} /> : null}
    </>
  );
}

/**
 * The GET form that rewrites the console address. A page choice is only offered
 * when there is more than one page of results, so the box never offers a no-op.
 */
function ProjectFilterForm({ dict, choice }: { dict: ProjectCopy; choice: ProjectConsoleChoice }) {
  const advanced = choice.status !== null || choice.sort !== null || choice.dir !== null;
  return (
    <section className="border-border bg-card rounded-(--radius-card) border p-3 shadow-sm sm:p-4">
      <form action="/projects" method="get" aria-label={dict.filterTitle}>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <label className="text-muted-foreground block min-w-0 flex-1 text-xs font-medium">
            {dict.filterSearch}
            <input
              name="q"
              type="search"
              defaultValue={choice.search}
              placeholder={dict.filterPlaceholder}
              className="border-border bg-background text-foreground mt-1 min-h-10 w-full rounded-lg border px-3 py-2 text-sm"
            />
          </label>
          <button
            type="submit"
            className="bg-foreground text-background min-h-10 rounded-lg px-5 py-2 text-sm font-semibold hover:opacity-90"
          >
            {dict.filterApply}
          </button>
        </div>
        <details className="mt-3" open={advanced || undefined}>
          <summary className="text-muted-foreground hover:text-foreground cursor-pointer text-sm font-medium">
            {dict.filterTitle}
          </summary>
          <div className="mt-3 grid gap-3 sm:grid-cols-3">
            <SelectField
              name="status"
              label={dict.filterStatus}
              value={choice.status ?? ""}
              options={[
                { value: "", label: dict.filterAll },
                ...FILTER_STATUS_KEYS.map((value) => ({
                  value,
                  label: dict.statuses[value],
                })),
              ]}
            />
            <SelectField
              name="sort"
              label={dict.filterSort}
              value={choice.sort ?? "name"}
              options={[
                { value: "name", label: dict.sortName },
                { value: "status", label: dict.sortStatus },
                { value: "target_at", label: dict.sortTarget },
                { value: "created_at", label: dict.sortCreated },
              ]}
            />
            <SelectField
              name="dir"
              label={dict.filterDir}
              value={choice.dir ?? "asc"}
              options={[
                { value: "asc", label: dict.dirAsc },
                { value: "desc", label: dict.dirDesc },
              ]}
            />
          </div>
        </details>
        <input type="hidden" name="page" value="1" />
      </form>
    </section>
  );
}

function Pager({
  current,
  totalPages,
  total,
  choice,
  dict,
}: {
  current: number;
  totalPages: number;
  total: number;
  choice: ProjectConsoleChoice;
  dict: ProjectCopy;
}) {
  if (totalPages <= 1) return null;
  const linkClass = "border-border rounded-lg border px-3 py-2 text-sm hover:bg-muted";
  return (
    <nav className="mt-5 flex items-center justify-between gap-3" aria-label={dict.paginationLabel}>
      {current > 1 ? (
        <a href={consoleHref(choice, current - 1)} className={linkClass}>
          {dict.previousPage}
        </a>
      ) : (
        <span />
      )}
      <span className="text-muted-foreground text-sm">
        {dict.pageLabel} {current} {dict.pageOf} {totalPages} · {total} {dict.matchCount}
      </span>
      {current < totalPages ? (
        <a href={consoleHref(choice, current + 1)} className={linkClass}>
          {dict.nextPage}
        </a>
      ) : (
        <span />
      )}
    </nav>
  );
}

/**
 * The read-only grid. Sorting, paging and filtering happen in the address, which
 * is why no cell here holds a control.
 */
function ProjectTable({
  rows,
  stats,
  labels,
  locale,
  timeZone,
}: {
  rows: ProjectRecord[];
  stats: ProjectStats[];
  labels: ProjectCopy;
  locale: string;
  timeZone: string;
}) {
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      {rows.map((row, index) => {
        const overview = stats[index];
        const progress = overview?.effectiveProgress ?? row.manualProgress;
        return (
          <article
            key={row.id}
            className="border-border bg-background rounded-xl border p-4 transition-shadow hover:shadow-md"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="truncate text-base font-semibold">{row.name}</h3>
                <p className="text-muted-foreground mt-1 line-clamp-2 min-h-10 text-sm">
                  {row.description || labels.noDescription}
                </p>
              </div>
              <span className={`project-status project-status-${row.status}`}>
                {labels.statuses[row.status]}
              </span>
            </div>

            <div className="mt-4">
              <div className="mb-1 flex items-center justify-between text-xs">
                <span className="text-muted-foreground">
                  {labels.progressLabel} · {labels.modes[row.progressMode]}
                </span>
                <span className="font-semibold tabular-nums">{progress}%</span>
              </div>
              <div className="bg-muted h-2 overflow-hidden rounded-full">
                <div className="bg-accent h-full rounded-full" style={{ width: `${progress}%` }} />
              </div>
            </div>

            <dl className="mt-4 grid grid-cols-3 gap-2 text-center">
              <StatItem label={labels.statsCompleted} value={overview?.completedTasks ?? 0} />
              <StatItem label={labels.statsOutstanding} value={overview?.remainingTasks ?? 0} />
              <StatItem label={labels.statsOverdue} value={overview?.overdueTasks ?? 0} danger />
            </dl>

            <div className="border-border mt-4 flex items-center justify-between gap-3 border-t pt-3 text-sm">
              <span className="text-muted-foreground">
                {labels.createTarget}:{" "}
                {row.targetAt ? formatDay(row.targetAt, locale, timeZone) : labels.unsetDate}
              </span>
              <a
                className="text-accent font-semibold hover:underline"
                href={`/projects?project=${encodeURIComponent(row.id)}`}
              >
                {labels.openProject}
              </a>
            </div>
          </article>
        );
      })}
    </div>
  );
}

function StatItem({ label, value, danger }: { label: string; value: number; danger?: boolean }) {
  return (
    <div className="bg-muted/60 rounded-lg px-2 py-2">
      <dd className={danger && value > 0 ? "text-danger font-semibold" : "font-semibold"}>
        {value}
      </dd>
      <dt className="text-muted-foreground text-xs">{label}</dt>
    </div>
  );
}

function ProjectDetail({ dict, view }: { dict: ProjectCopy; view: ProjectConsoleView }) {
  const row = view.detail!;
  const stats = view.detailStats!;
  return (
    <section id="project-detail" className="scroll-mt-6 space-y-4">
      <div className="border-border bg-card rounded-(--radius-card) border p-4 shadow-sm sm:p-6">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <a className="text-muted-foreground hover:text-foreground text-sm" href="/projects">
              ← {dict.backToProjects}
            </a>
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <h2 className="text-2xl font-semibold tracking-tight">{row.name}</h2>
              <span className={`project-status project-status-${row.status}`}>
                {dict.statuses[row.status]}
              </span>
            </div>
            <p className="text-muted-foreground mt-2 max-w-2xl text-sm">
              {row.description || dict.noDescription}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <a
              className="hover:bg-muted rounded-lg border px-3 py-2 text-sm font-medium"
              href="#project-edit"
            >
              {dict.editFormTitle}
            </a>
            <a
              className="text-danger border-danger/40 hover:bg-danger/10 rounded-lg border px-3 py-2 text-sm font-medium"
              href={`/projects?project=${encodeURIComponent(row.id)}&delete=1#project-delete`}
            >
              {dict.deleteFormTitle}
            </a>
          </div>
        </div>

        <div className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <StatItem label={dict.columns.tasks} value={stats.totalTasks} />
          <StatItem label={dict.statsCompleted} value={stats.completedTasks} />
          <StatItem label={dict.statsOutstanding} value={stats.remainingTasks} />
          <StatItem label={dict.statsOverdue} value={stats.overdueTasks} danger />
        </div>

        <div className="mt-6 grid gap-4 sm:grid-cols-3">
          <ProjectMeta
            label={dict.createStart}
            value={
              row.startAt ? formatDay(row.startAt, view.locale, view.timeZone) : dict.unsetDate
            }
          />
          <ProjectMeta
            label={dict.createTarget}
            value={
              row.targetAt ? formatDay(row.targetAt, view.locale, view.timeZone) : dict.unsetDate
            }
          />
          <ProjectMeta
            label={dict.nextDeadline}
            value={
              stats.nextDeadline
                ? formatInstant(stats.nextDeadline, view.locale, view.timeZone)
                : dict.unsetDate
            }
          />
        </div>

        <div className="mt-6">
          <div className="mb-1 flex justify-between text-sm">
            <span>
              {dict.progressLabel} · {dict.modes[row.progressMode]}
            </span>
            <strong>{stats.effectiveProgress}%</strong>
          </div>
          <div className="bg-muted h-2.5 overflow-hidden rounded-full">
            <div
              className="bg-accent h-full rounded-full"
              style={{ width: `${stats.effectiveProgress}%` }}
            />
          </div>
        </div>
      </div>

      <EditProjectForm dict={dict} row={row} timeZone={view.timeZone} />
      <div className="grid gap-4 lg:grid-cols-2">
        <MemberForms dict={dict} row={row} members={view.members} directory={view.directory} />
        <AssignForms
          dict={dict}
          row={row}
          availableTasks={view.availableTasks}
          projectTasks={view.projectTasks}
        />
      </div>
      {view.showDelete ? <DeleteProjectForm dict={dict} row={row} stats={stats} /> : null}
    </section>
  );
}

function ProjectMeta({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-muted-foreground text-xs font-medium">{label}</p>
      <p className="mt-1 text-sm">{value}</p>
    </div>
  );
}

function TextAreaField({
  name,
  label,
  value = "",
}: {
  name: string;
  label: string;
  value?: string;
}) {
  return (
    <label className="text-muted-foreground block text-sm">
      {label}
      <textarea
        name={name}
        defaultValue={value}
        rows={3}
        className="border-border bg-background text-foreground mt-1 w-full resize-y rounded-lg border px-3 py-2"
      />
    </label>
  );
}

function DateTimeField({
  name,
  label,
  value = "",
}: {
  name: string;
  label: string;
  value?: string;
}) {
  return (
    <label className="text-muted-foreground block text-sm">
      {label}
      <input
        name={name}
        type="datetime-local"
        defaultValue={value}
        className="border-border bg-background ltr-island mt-1 w-full rounded-lg border px-3 py-2"
      />
    </label>
  );
}

function ProgressField({ label, value }: { label: string; value: number }) {
  return (
    <label className="text-muted-foreground block text-sm">
      {label}
      <input
        name="progress"
        type="number"
        min={0}
        max={100}
        step={1}
        defaultValue={value}
        className="border-border bg-background ltr-island mt-1 w-full rounded-lg border px-3 py-2"
      />
    </label>
  );
}

/**
 * Create is allowed whenever the role holds `projects.create`: the service stamps
 * the owner from the session, so no identity is chosen in the form.
 */
function CreateProjectForm({ dict }: { dict: ProjectCopy }) {
  return (
    <SectionCard title={dict.createFormTitle} body={dict.createNote}>
      <form action={createProjectAction} className="grid gap-4 sm:grid-cols-2">
        <div className="sm:col-span-2">
          <TextField
            name="name"
            label={dict.createName}
            type="text"
            required
            hint={dict.createNameRequired}
          />
        </div>
        <div className="sm:col-span-2">
          <TextAreaField name="description" label={dict.createDescription} />
        </div>
        <SelectField
          name="status"
          label={dict.createStatus}
          value="active"
          options={(["active", "paused", "completed", "cancelled"] as const).map((value) => ({
            value,
            label: dict.statuses[value],
          }))}
        />
        <SelectField
          name="mode"
          label={dict.createMode}
          value="manual"
          options={[
            { value: "manual", label: dict.modes.manual },
            { value: "computed", label: dict.modes.computed },
          ]}
        />
        <ProgressField label={dict.createProgress} value={0} />
        <div className="hidden sm:block" />
        <DateTimeField name="start" label={dict.createStart} />
        <DateTimeField name="target" label={dict.createTarget} />
        <p className="text-muted-foreground text-xs sm:col-span-2">{dict.progressAutoNote}</p>
        <div className="sm:col-span-2">
          <SubmitButton label={dict.createSubmit} />
        </div>
      </form>
    </SectionCard>
  );
}

/**
 * The edit form carries the `updated_at` it was drawn with; the service compares
 * it before writing, so a project changed elsewhere answers as a conflict rather
 * than overwriting that edit.
 */
function EditProjectForm({
  dict,
  row,
  timeZone,
}: {
  dict: ProjectCopy;
  row: ProjectRecord;
  timeZone: string;
}) {
  return (
    <details
      id="project-edit"
      className="border-border bg-card rounded-(--radius-card) border shadow-sm"
    >
      <summary className="cursor-pointer px-4 py-4 text-lg font-semibold sm:px-6">
        {dict.editFormTitle}
      </summary>
      <form action={updateProjectAction} className="grid gap-4 border-t p-4 sm:grid-cols-2 sm:p-6">
        <input type="hidden" name="projectId" value={row.id} />
        <input type="hidden" name="updatedAt" value={row.updatedAt} />
        <div className="sm:col-span-2">
          <TextField name="name" label={dict.createName} type="text" value={row.name} required />
        </div>
        <div className="sm:col-span-2">
          <TextAreaField
            name="description"
            label={dict.createDescription}
            value={row.description ?? ""}
          />
        </div>
        <SelectField
          name="status"
          label={dict.createStatus}
          value={row.status}
          options={(["active", "paused", "completed", "cancelled"] as const).map((value) => ({
            value,
            label: dict.statuses[value],
          }))}
        />
        <SelectField
          name="mode"
          label={dict.createMode}
          value={row.progressMode}
          options={[
            { value: "manual", label: dict.modes.manual },
            { value: "computed", label: dict.modes.computed },
          ]}
        />
        <ProgressField label={dict.createProgress} value={row.manualProgress} />
        <p className="text-muted-foreground self-end pb-2 text-xs">{dict.progressAutoNote}</p>
        <DateTimeField
          name="start"
          label={dict.createStart}
          value={localDateTimeValue(row.startAt, timeZone)}
        />
        <DateTimeField
          name="target"
          label={dict.createTarget}
          value={localDateTimeValue(row.targetAt, timeZone)}
        />
        <div className="sm:col-span-2">
          <SubmitButton label={dict.editFormTitle} />
        </div>
      </form>
    </details>
  );
}

/**
 * Deletion is irreversible and the service refuses while tasks remain attached,
 * which is why the detach forms sit below this one rather than beside it.
 */
function DeleteProjectForm({
  dict,
  row,
  stats,
}: {
  dict: ProjectCopy;
  row: ProjectRecord;
  stats: ProjectStats;
}) {
  return (
    <div id="project-delete">
      <SectionCard title={dict.deleteFormTitle} body={dict.deleteBody}>
        {stats.totalTasks > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-danger text-sm font-medium">{dict.deleteBlocked}</p>
            <a
              className="hover:bg-muted rounded-lg border px-3 py-2 text-sm"
              href={`/projects?project=${encodeURIComponent(row.id)}`}
            >
              {dict.cancelAction}
            </a>
          </div>
        ) : (
          <form
            action={deleteProjectAction}
            className="flex flex-wrap items-center justify-between gap-4"
          >
            <input type="hidden" name="projectId" value={row.id} />
            <p className="text-sm">
              {dict.deleteConfirmMessage} <strong>{row.name}</strong>
            </p>
            <div className="flex gap-2">
              <a
                className="hover:bg-muted rounded-lg border px-3 py-2 text-sm"
                href={`/projects?project=${encodeURIComponent(row.id)}`}
              >
                {dict.cancelAction}
              </a>
              <SubmitButton label={dict.deleteSubmit} variant="danger" />
            </div>
          </form>
        )}
      </SectionCard>
    </div>
  );
}

/**
 * Two forms, because joining and leaving are separate grants. Account ids are
 * machine values the operator copies from the accounts console; the owner cannot
 * leave while members remain, and that refusal comes from the service.
 */
function MemberForms({
  dict,
  row,
  members,
  directory,
}: {
  dict: ProjectCopy;
  row: ProjectRecord;
  members: ProjectMemberRecord[];
  directory: DirectoryUser[];
}) {
  const byId = new Map(directory.map((user) => [user.id, user]));
  const currentIds = new Set(members.map((member) => member.userId));
  currentIds.add(row.ownerUserId);
  const addable = directory.filter((user) => !user.banned && !currentIds.has(user.id));
  const owner = byId.get(row.ownerUserId);
  return (
    <SectionCard title={dict.membersFormTitle} body={dict.membersNote}>
      <div className="space-y-2">
        <div className="bg-muted/60 flex items-center justify-between gap-3 rounded-lg px-3 py-2">
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">
              {owner ? `${owner.name || owner.email} · ${owner.email}` : row.ownerUserId}
            </p>
            <p className="text-muted-foreground text-xs">{dict.ownerLabel}</p>
          </div>
        </div>
        {members
          .filter((member) => member.userId !== row.ownerUserId)
          .map((member) => {
            const account = byId.get(member.userId);
            const label = account
              ? `${account.name || account.email} · ${account.email}`
              : member.userId;
            return (
              <div
                key={member.id}
                className="bg-muted/60 flex items-center justify-between gap-3 rounded-lg px-3 py-2"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{label}</p>
                </div>
                <form action={removeMemberAction}>
                  <input type="hidden" name="projectId" value={row.id} />
                  <input type="hidden" name="userId" value={member.userId} />
                  <SubmitButton label={dict.memberRemoveSubmit} variant="secondary" />
                </form>
              </div>
            );
          })}
      </div>

      <div className="border-border mt-4 border-t pt-4">
        <form action={addMemberAction} className="flex flex-col gap-3">
          <input type="hidden" name="projectId" value={row.id} />
          <SelectField
            name="userId"
            label={dict.addMemberLabel}
            value={addable[0]?.id ?? ""}
            options={addable.map((user) => ({
              value: user.id,
              label: `${user.name || user.email} · ${user.email}`,
            }))}
            disabled={addable.length === 0}
          />
          <SubmitButton label={dict.memberAddSubmit} disabled={addable.length === 0} />
        </form>
      </div>
    </SectionCard>
  );
}

/** Attach unassigned tasks by name and detach tasks already in this project. */
function AssignForms({
  dict,
  row,
  availableTasks,
  projectTasks,
}: {
  dict: ProjectCopy;
  row: ProjectRecord;
  availableTasks: TaskRecord[];
  projectTasks: TaskRecord[];
}) {
  return (
    <SectionCard title={dict.assignFormTitle} body={dict.assignNote}>
      <div className="space-y-2">
        {projectTasks.length === 0 ? (
          <p className="text-muted-foreground py-2 text-sm">{dict.noTasks}</p>
        ) : (
          projectTasks.map((task) => (
            <div
              key={task.id}
              className="bg-muted/60 flex items-center justify-between gap-3 rounded-lg px-3 py-2"
            >
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">{task.title}</p>
                <p className="text-muted-foreground text-xs">
                  {dict.taskStatusLabel}: {dict.taskStatuses[task.status]}
                </p>
              </div>
              <form action={unassignTaskAction}>
                <input type="hidden" name="projectId" value={row.id} />
                <input type="hidden" name="taskId" value={task.id} />
                <SubmitButton label={dict.taskUnassignSubmit} variant="secondary" />
              </form>
            </div>
          ))
        )}
      </div>

      <div className="border-border mt-4 border-t pt-4">
        <form action={assignTaskAction} className="flex flex-col gap-3">
          <input type="hidden" name="projectId" value={row.id} />
          <SelectField
            name="taskId"
            label={dict.addTaskLabel}
            value={availableTasks[0]?.id ?? ""}
            options={availableTasks.map((task) => ({ value: task.id, label: task.title }))}
            disabled={availableTasks.length === 0}
          />
          <SubmitButton label={dict.taskAssignSubmit} disabled={availableTasks.length === 0} />
        </form>
      </div>
    </SectionCard>
  );
}
