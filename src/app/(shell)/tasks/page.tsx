import {
  Feedback,
  MachineValue,
  SectionCard,
  SelectField,
  SubmitButton,
  TextField,
} from "@/components/forms";
import { DateTimeField } from "@/components/DateTimeField";
import {
  completeTaskAction,
  createTaskAction,
  deleteTaskAction,
  updateTaskAction,
} from "./actions";
import { TaskGrid } from "./gridTable";
import { getI18n } from "@/i18n/requestLocale";
import type { Dictionary } from "@/i18n/dictionaries/types";
import { isFreshAnnouncement } from "@/lib/announcements";
import { getLogger } from "@/lib/log";
import { readPreferences } from "@/lib/preferences";
import { listProjects } from "@/lib/projects";
import type { ProjectRecord } from "@/lib/projects";
import { AuthorizationError, type Actor } from "@/lib/rbac";
import { requirePageUser } from "@/lib/requestAuth";
import { getTask, listAssignees, listTasks } from "@/lib/tasks";
import type { AssigneeChoice, TaskListResult, TaskRecord } from "@/lib/tasks";
import {
  FILTER_DIR_KEYS,
  FILTER_DUE_KEYS,
  FILTER_PRIORITY_KEYS,
  FILTER_PROGRESS_KEYS,
  FILTER_SORT_KEYS,
  FILTER_STATUS_KEYS,
  buildTaskConsoleQuery,
} from "@/lib/taskConsoleQuery";
import type { TaskConsoleChoice } from "@/lib/taskConsoleQuery";
import { TASK_PRIORITIES, TASK_TRANSITIONS } from "@/lib/productivity";
import {
  NO_REMINDER_VALUE,
  reminderOptions,
  reminderStatusLabel,
  selectedReminderValue,
} from "@/lib/reminderOptions";
import { formatInstant, formatWallText } from "@/lib/dateFormat";

export const dynamic = "force-dynamic";

/** Load every project this actor may attach a task to, in stable name order. */
async function projectChoicesFor(actor: Actor): Promise<ProjectRecord[]> {
  const first = await listProjects({ actor, sortBy: "name", sortOrder: "asc", pageSize: 100 });
  if (first.totalPages <= 1) return first.projects;
  const rest = await Promise.all(
    Array.from({ length: first.totalPages - 1 }, (_, index) =>
      listProjects({
        actor,
        sortBy: "name",
        sortOrder: "asc",
        pageSize: 100,
        page: index + 2,
      }),
    ),
  );
  return [first, ...rest].flatMap((page) => page.projects);
}

export default async function TasksPage({
  searchParams,
}: {
  searchParams: Promise<{
    notice?: string;
    done?: string;
    q?: string;
    status?: string;
    priority?: string;
    due?: string;
    progress?: string;
    sort?: string;
    dir?: string;
    page?: string;
    create?: string;
    edit?: string;
    complete?: string;
    delete?: string;
  }>;
}) {
  const { user } = await requirePageUser();
  const { dict } = await getI18n();
  const t = dict.tasks;
  const params = await searchParams;
  const timeZone = readPreferences(user.id).timezone;

  // A refused view (no `tasks.list` right) and a bad filter collapse into one
  // state: telling them apart would reveal whether the account can see tasks at
  // all, which is itself a permission fact.
  // Filter and sort tokens arrive from the URL; the mapper rejects anything outside
  // the service vocabulary, so a crafted query string can only ever narrow the
  // result set. A refused view (no `tasks.list` right) and a bad filter collapse
  // into one state: telling them apart would reveal whether the account can see
  // tasks at all, which is itself a permission fact.
  const { query, choice } = buildTaskConsoleQuery(params, new Date());

  // The address a save hands back stays in the location bar, so reloading it
  // re-asks for the same confirmation. The claim is taken once per change — the
  // newest change this account owns — so a re-read announces nothing. The list
  // still reports the change through its updated column, so no saved state
  // disappears with the confirmation.
  const done =
    params.done !== undefined && (await isFreshAnnouncement(user.actor, params.done))
      ? params.done
      : undefined;

  // A refused view and a failed read are one answer on the screen, but they are
  // not one thing in the log: an unreadable view is a policy decision worth
  // recording, so it is logged before it collapses into the same notice.
  let result: TaskListResult | null = null;
  let projects: ProjectRecord[] = [];
  let assignees: AssigneeChoice[] = [];
  // Both pickers are auxiliary: a refusal to read one must not take the task list
  // down with it, so each degrades to an empty list and logs why.
  const projectsPromise = projectChoicesFor(user.actor).catch((error: unknown) => {
    getLogger("tasks").warn("project choices unavailable", { message: String(error) });
    return [];
  });
  const assigneesPromise = listAssignees(user.actor).catch((error: unknown) => {
    getLogger("tasks").warn("assignee choices unavailable", { message: String(error) });
    return [];
  });
  try {
    [result, projects, assignees] = await Promise.all([
      listTasks({ actor: user.actor, ...query }),
      projectsPromise,
      assigneesPromise,
    ]);
  } catch (error) {
    if (error instanceof AuthorizationError)
      getLogger("tasks").warn("task list view refused", {
        role: user.actor.role,
        reason: error.reason,
      });
    else getLogger("tasks").error("task list read failed", { message: String(error) });
    result = null;
    projects = [];
    assignees = [];
  }

  const rows = result ? result.tasks : [];
  const totalPages = result ? result.totalPages : 1;

  // Edit, complete and delete name a row explicitly. The row is read back so the
  // form shows the same values the list shows; a row the account cannot reach
  // reads as absent, which is the answer the service itself gives.
  const targetId = (params.edit ?? params.complete ?? params.delete ?? "").trim();
  let target: TaskRecord | null = null;
  if (targetId !== "") {
    try {
      target = await getTask(user.actor, targetId);
    } catch {
      target = null;
    }
  }

  return (
    <>
      <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t.listTitle}</h1>
          <p className="text-muted-foreground mt-1 text-sm">{t.pageHint}</p>
        </div>
        <a
          className="bg-accent text-accent-foreground inline-flex min-h-10 items-center justify-center rounded-lg px-4 py-2 text-sm font-semibold shadow-sm transition-opacity hover:opacity-90"
          href="/tasks?create=1"
        >
          <span aria-hidden="true" className="me-2 text-lg leading-none">
            +
          </span>
          {t.formCreateTitle}
        </a>
      </header>

      <TaskFilterForm dict={dict} choice={choice} />

      <Feedback dict={dict} notice={params.notice} done={done} />

      <CreateTaskForm
        dict={dict}
        visible={params.create !== undefined}
        projects={projects}
        assignees={assignees}
        timeZone={timeZone}
      />

      {result === null ? (
        <p
          className="border-warning bg-warning/10 rounded-(--radius-card) border px-4 py-3 text-sm"
          role="alert"
        >
          {dict.notices.invalid_input} <MachineValue value="tasks.list" />
        </p>
      ) : null}

      <section className="border-border bg-card rounded-(--radius-card) border p-3 shadow-sm sm:p-5">
        <div className="mb-4 flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-lg font-semibold">{t.listTitle}</h2>
            <p className="text-muted-foreground text-sm">
              {result?.total ?? 0} {t.matchCount}
            </p>
          </div>
          {activeFilterCount(choice) > 0 ? (
            <a
              className="text-accent text-sm font-medium underline-offset-4 hover:underline"
              href="/tasks"
            >
              {t.clearFilters} ({activeFilterCount(choice)})
            </a>
          ) : null}
        </div>

        {rows.length > 0 ? (
          <p className="text-muted-foreground mb-3 text-sm">{t.gridIntro}</p>
        ) : null}

        {rows.length === 0 ? (
          <p className="text-muted-foreground text-sm">
            {result === null ? dict.notices.invalid_input : t.empty}
          </p>
        ) : (
          <TaskGrid
            rows={rows.map((row) => ({
              id: row.id,
              title: row.title,
              status: row.status,
              statusOptions: statusOptions(row.status, t),
              priority: row.priority,
              priorityOptions: priorityOptions(t),
              projectId: row.projectId ?? "",
              projectOptions: projectOptions(projects, t),
              due: formatWallText(row.dueAt, timeZone),
              dueISO: row.dueAt ?? "",
              dueDisplay: row.dueAt ? formatInstant(row.dueAt, timeZone) : t.dueUnset,
              progress: progressInputValue(row),
              updatedLabel: formatInstant(row.updatedAt, timeZone),
              reminderLabel: reminderStatusLabel(row, dict.tasks),
              reminderValue: selectedReminderValue(row.reminderMinutes, row.reminderDisabled),
              reminderChoices: reminderOptions(row.reminderMinutes, dict.tasks),
              updatedISO: row.updatedAt,
              taskId: row.id,
            }))}
            labels={{
              colTitle: t.colTitle,
              colStatus: t.colStatus,
              colPriority: t.colPriority,
              colProject: t.colProject,
              colDue: t.colDue,
              colReminder: t.colReminder,
              rowCalendar: t.rowCalendar,
              colProgress: t.colProgress,
              colUpdated: t.colUpdated,
              colActions: t.gridColAction,
              save: t.gridSave,
              editRow: t.actionEdit,
              deleteRow: t.actionDelete,
            }}
          />
        )}

        {totalPages > 1 ? (
          <nav
            aria-label={t.paginationLabel}
            className="mt-4 flex items-center justify-between gap-3 text-sm"
          >
            {(result?.page ?? 1) > 1 ? (
              <a
                className="hover:bg-muted rounded-lg border px-3 py-2"
                href={consoleHref(choice, (result?.page ?? 1) - 1)}
              >
                {t.previousPage}
              </a>
            ) : (
              <span />
            )}
            <span className="text-muted-foreground">
              {t.pageLabel} {result?.page ?? 1} {t.pageOf} {totalPages}
            </span>
            {(result?.page ?? 1) < totalPages ? (
              <a
                className="hover:bg-muted rounded-lg border px-3 py-2"
                href={consoleHref(choice, (result?.page ?? 1) + 1)}
              >
                {t.nextPage}
              </a>
            ) : (
              <span />
            )}
          </nav>
        ) : null}
      </section>

      {target !== null ? (
        <>
          <EditTaskForm
            dict={dict}
            visible={params.edit !== undefined}
            row={target}
            projects={projects}
            assignees={assignees}
            timeZone={timeZone}
          />
          <CompleteTaskForm dict={dict} visible={params.complete !== undefined} row={target} />
          <DeleteTaskForm dict={dict} visible={params.delete !== undefined} row={target} />
        </>
      ) : null}
    </>
  );
}

/** Number of accepted search/filter/sort choices currently in force. */
function activeFilterCount(choice: TaskConsoleChoice): number {
  return [
    choice.search || null,
    choice.status,
    choice.priority,
    choice.due,
    choice.progress,
    choice.sort,
    choice.dir,
  ].filter((token) => token !== null).length;
}

/** Re-serializes the accepted filters so the next page keeps the same query. */
function consoleHref(choice: TaskConsoleChoice, page: number): string {
  const parts = [`page=${page}`];
  if (choice.search !== "") parts.push(`q=${encodeURIComponent(choice.search)}`);
  ("status priority due progress sort dir".split(" ") as Array<keyof TaskConsoleChoice>).forEach(
    (key) => {
      const value = choice[key];
      if (typeof value === "string" && value !== "") {
        parts.push(`${key}=${encodeURIComponent(value)}`);
      }
    },
  );
  return `/tasks?${parts.join("&")}`;
}

/** Status and priority options come from the service vocabulary, never a copy. */
/**
 * The grid edits a row in place, so the status dropdown must only offer
 * transitions the service will accept (`TASK_TRANSITIONS`); offering the whole
 * vocabulary turns legal-looking edits into "action failed" save errors. The
 * row's current status is kept first so the preselected option is always valid.
 */
function statusOptions(
  current: TaskRecord["status"],
  t: Dictionary["tasks"],
): Array<{ value: string; label: string }> {
  const allowed = TASK_TRANSITIONS[current] ?? [];
  return [current, ...allowed].map((status) => ({
    value: status,
    label: statusLabel(t, status),
  }));
}

/**
 * Progress prefilled with what a save of this row can accept: reopening a
 * completed task requires progress below 100 (the service caps it at 99), so a
 * done row starts at 99 rather than 100.
 */
function progressInputValue(row: TaskRecord): string {
  return row.status === "done" ? String(Math.min(row.progress, 99)) : String(row.progress);
}

function priorityOptions(t: Dictionary["tasks"]): Array<{ value: string; label: string }> {
  return TASK_PRIORITIES.map((priority) => ({
    value: priority,
    label: priorityLabel(t, priority),
  }));
}

function projectOptions(
  projects: ProjectRecord[],
  t: Dictionary["tasks"],
): Array<{ value: string; label: string }> {
  return [
    { value: "", label: t.noProject },
    ...projects.map((project) => ({ value: project.id, label: project.name })),
  ];
}

/**
 * Assignee choices for the picker. The empty option unassigns, which is why the
 * edit form can preselect a real assignee and still offer a way back out.
 */
function assigneeOptions(
  assignees: AssigneeChoice[],
  t: Dictionary["tasks"],
): Array<{ value: string; label: string }> {
  return [
    { value: "", label: t.noAssignee },
    ...assignees.map((assignee) => ({ value: assignee.id, label: assignee.label })),
  ];
}

/** Whether the edit form may offer an assignee picker for this row. */
function assigneeSelectable(row: TaskRecord, assignees: AssigneeChoice[]): boolean {
  if (row.assigneeId === null) return assignees.length > 0;
  return assignees.some((assignee) => assignee.id === row.assigneeId);
}

function statusLabel(t: Dictionary["tasks"], status: string): string {
  const labels: Record<string, string> = {
    backlog: t.statusBacklog,
    todo: t.statusTodo,
    in_progress: t.statusInProgress,
    review: t.statusReview,
    done: t.statusDone,
    cancelled: t.statusCancelled,
  };
  return labels[status] ?? status;
}

function priorityLabel(t: Dictionary["tasks"], priority: string): string {
  const labels: Record<string, string> = {
    low: t.priorityLow,
    medium: t.priorityMedium,
    high: t.priorityHigh,
    urgent: t.priorityUrgent,
  };
  return labels[priority] ?? priority;
}

/**
 * Create form. Only rendered while the create link is in force (`?create`), so
 * the list keeps its own space instead of carrying a permanent form. Field names
 * are the ones `createTaskAction` reads; the due field is a native
 * `datetime-local`, whose offset-less value the action resolves against the
 * account's stored timezone.
 */
/**
 * Filtering and sorting is a plain GET form: it works without JavaScript, the
 * chosen tokens come back through searchParams, and a token the mapper rejects
 * reads as "no filter", so the form can only ever ask for fewer rows. The page
 * number is carried in a hidden field so paging keeps the same query.
 */
function TaskFilterForm({ dict, choice }: { dict: Dictionary; choice: TaskConsoleChoice }) {
  const t = dict.tasks;
  const labelClass = "text-muted-foreground block min-w-0 text-xs font-medium";
  const controlClass =
    "border-border bg-background text-foreground mt-1 block min-h-10 w-full rounded-lg border px-3 py-2 text-sm";
  const hasAdvancedFilters = [
    choice.status,
    choice.priority,
    choice.due,
    choice.progress,
    choice.sort,
    choice.dir,
  ].some((value) => value !== null);

  const dueLabels: Record<string, string> = {
    past: t.duePast,
    today: t.dueToday,
    future: t.dueFuture,
    unset: t.dueUnset,
  };
  const progressLabels: Record<string, string> = {
    none: t.progressNone,
    partial: t.progressPartial,
    complete: t.progressComplete,
  };
  const sortLabels: Record<string, string> = {
    due_at: t.sortDue,
    created_at: t.sortCreated,
    title: t.sortTitle,
    priority: t.sortPriority,
    status: t.sortStatus,
    progress: t.sortProgress,
  };
  const statusLabels: Record<string, string> = Object.fromEntries(
    FILTER_STATUS_KEYS.map((token) => [token, statusLabel(t, token)]),
  );
  const priorityLabels: Record<string, string> = Object.fromEntries(
    FILTER_PRIORITY_KEYS.map((token) => [token, priorityLabel(t, token)]),
  );

  const control = (
    label: string,
    name: string,
    value: string,
    values: readonly string[],
    optionLabel: (token: string) => string,
    noneLabel: string,
  ) => (
    <label className={labelClass} htmlFor={`tasks-filter-${name}`}>
      {label}
      <select id={`tasks-filter-${name}`} name={name} defaultValue={value} className={controlClass}>
        <option value="">{noneLabel}</option>
        {values.map((token) => (
          <option key={token} value={token}>
            {optionLabel(token)}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <section className="border-border bg-card rounded-(--radius-card) border p-3 shadow-sm sm:p-4">
      <form method="get" aria-label={t.filterTitle} className="text-sm">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <label className={`${labelClass} flex-1`} htmlFor="tasks-filter-q">
            {t.filterSearch}
            <input
              id="tasks-filter-q"
              name="q"
              type="search"
              defaultValue={choice.search}
              placeholder={t.searchPlaceholder}
              className={controlClass}
            />
          </label>
          <button
            type="submit"
            className="bg-foreground text-background min-h-10 rounded-lg px-5 py-2 font-semibold transition-opacity hover:opacity-90"
          >
            {t.filterApply}
          </button>
          {activeFilterCount(choice) > 0 ? (
            <a
              className="text-muted-foreground hover:bg-muted hover:text-foreground inline-flex min-h-10 items-center justify-center rounded-lg px-3 py-2 font-medium"
              href="/tasks"
            >
              {t.clearFilters}
            </a>
          ) : null}
        </div>

        <details className="group mt-3" open={hasAdvancedFilters || undefined}>
          <summary className="text-muted-foreground hover:text-foreground cursor-pointer text-sm font-medium select-none">
            {t.advancedFilters}
          </summary>
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {control(
              t.filterStatus,
              "status",
              choice.status ?? "",
              FILTER_STATUS_KEYS,
              (token) => statusLabels[token] ?? token,
              t.filterAll,
            )}
            {control(
              t.filterPriority,
              "priority",
              choice.priority ?? "",
              FILTER_PRIORITY_KEYS,
              (token) => priorityLabels[token] ?? token,
              t.filterAll,
            )}
            {control(
              t.filterDue,
              "due",
              choice.due ?? "",
              FILTER_DUE_KEYS,
              (token) => dueLabels[token] ?? token,
              t.filterAll,
            )}
            {control(
              t.filterProgress,
              "progress",
              choice.progress ?? "",
              FILTER_PROGRESS_KEYS,
              (token) => progressLabels[token] ?? token,
              t.filterAll,
            )}
            {control(
              t.filterSort,
              "sort",
              choice.sort ?? "",
              FILTER_SORT_KEYS,
              (token) => sortLabels[token] ?? token,
              t.sortDue,
            )}
            {control(
              t.filterDir,
              "dir",
              choice.dir ?? "",
              FILTER_DIR_KEYS,
              (token) => (token === "asc" ? t.dirAsc : t.dirDesc),
              t.dirAsc,
            )}
          </div>
        </details>
        <input type="hidden" name="page" value="1" />
      </form>
    </section>
  );
}

function CreateTaskForm({
  dict,
  visible,
  projects,
  assignees,
  timeZone,
}: {
  dict: Dictionary;
  visible: boolean;
  projects: ProjectRecord[];
  assignees: AssigneeChoice[];
  /** The reader's zone: the picker shows and submits this zone's wall clock. */
  timeZone: string;
}) {
  if (!visible) return null;
  const t = dict.tasks;
  return (
    <SectionCard title={t.formCreateTitle}>
      <form action={createTaskAction} className="flex flex-col gap-4">
        <TextField label={t.createTitle} name="title" required hint={t.noticeMissingTitle} />
        <TextField label={t.createDescription} name="description" />
        <SelectField
          label={t.createStatus}
          name="status"
          value="todo"
          options={statusOptions("todo", t)}
        />
        <SelectField
          label={t.createPriority}
          name="priority"
          value="medium"
          options={priorityOptions(t)}
        />
        <SelectField
          label={t.createProject}
          name="projectId"
          value=""
          options={projectOptions(projects, t)}
        />
        {assignees.length > 0 ? (
          <SelectField
            label={t.createAssignee}
            name="assigneeId"
            value=""
            options={assigneeOptions(assignees, t)}
            hint={t.assigneeHint}
          />
        ) : null}
        <SelectField
          label={t.createReminder}
          name="reminderMinutes"
          value={NO_REMINDER_VALUE}
          options={reminderOptions(null, t)}
          hint={t.reminderHint}
        />
        <label htmlFor="due" className="text-muted-foreground block text-sm">
          {t.createDue}
        </label>
        <DateTimeField id="due" name="due" value={null} timeZone={timeZone} />
        <TextField label={t.createProgress} name="progress" type="number" />
        <SubmitButton label={t.createSubmit} />
      </form>
    </SectionCard>
  );
}

/**
 * Edit form for one named row. Prefilled with what the row holds, so a patch
 * of the fields the user changes is what the action receives; `taskId` is
 * carried as a hidden field because it identifies the row rather than a value
 * to edit.
 */

function EditTaskForm({
  dict,
  visible,
  row,
  projects,
  assignees,
  timeZone,
}: {
  dict: Dictionary;
  visible: boolean;
  row: TaskRecord;
  projects: ProjectRecord[];
  assignees: AssigneeChoice[];
  timeZone: string;
}) {
  if (!visible) return null;
  const t = dict.tasks;
  return (
    <SectionCard title={t.formUpdateTitle}>
      <form action={updateTaskAction} className="flex flex-col gap-4">
        <input type="hidden" name="taskId" value={row.id} />
        <p className="text-muted-foreground text-sm">
          {t.updateId} <MachineValue value={row.id} />
        </p>
        <TextField
          label={t.createTitle}
          name="title"
          value={row.title}
          required
          hint={t.noticeMissingTitle}
        />
        <TextField label={t.createDescription} name="description" value={row.description ?? ""} />
        <SelectField
          label={t.updateStatus}
          name="status"
          value={row.status}
          options={statusOptions(row.status, t)}
        />
        <SelectField
          label={t.updatePriority}
          name="priority"
          value={row.priority}
          options={priorityOptions(t)}
        />
        <SelectField
          label={t.createProject}
          name="projectId"
          value={row.projectId ?? ""}
          options={projectOptions(projects, t)}
        />
        {/*
          The picker is only rendered when the row's current assignee is among the
          choices. A `<select>` whose stored value has no matching option falls back
          to its first option, which here means "Unassigned" — so rendering it with
          a missing value would turn an unrelated refusal into a silent unassign.
          Omitting the field omits it from the patch, which leaves the value alone.
        */}
        {assigneeSelectable(row, assignees) ? (
          <SelectField
            label={t.createAssignee}
            name="assigneeId"
            value={row.assigneeId ?? ""}
            options={assigneeOptions(assignees, t)}
            hint={t.assigneeHint}
          />
        ) : null}
        <SelectField
          label={t.createReminder}
          name="reminderMinutes"
          value={selectedReminderValue(row.reminderMinutes, row.reminderDisabled)}
          options={reminderOptions(row.reminderMinutes, t)}
          hint={t.reminderHint}
        />
        <label htmlFor="due" className="text-muted-foreground block text-sm">
          {t.updateDue}
        </label>
        <DateTimeField id="due" name="due" value={row.dueAt} timeZone={timeZone} />
        <TextField
          label={t.createProgress}
          name="progress"
          type="number"
          value={String(row.progress)}
        />
        <SubmitButton label={t.updateSubmit} />
      </form>
    </SectionCard>
  );
}

/**
 * Complete form: the only field is the row's id, because completing is a
 * transition rather than an edit of values.
 */
function CompleteTaskForm({
  dict,
  visible,
  row,
}: {
  dict: Dictionary;
  visible: boolean;
  row: TaskRecord;
}) {
  if (!visible) return null;
  const t = dict.tasks;
  return (
    <SectionCard title={t.formCompleteTitle}>
      <form action={completeTaskAction} className="flex flex-col gap-4">
        <input type="hidden" name="taskId" value={row.id} />
        <p className="text-muted-foreground text-sm">
          {row.title} {t.completeId} <MachineValue value={row.id} />
        </p>
        <SubmitButton label={t.completeSubmit} />
      </form>
    </SectionCard>
  );
}

/**
 * Delete form. This is the service's soft delete: the row is retained so links
 * to it stay resolvable, which the hint says rather than hiding.
 */
function DeleteTaskForm({
  dict,
  visible,
  row,
}: {
  dict: Dictionary;
  visible: boolean;
  row: TaskRecord;
}) {
  if (!visible) return null;
  const t = dict.tasks;
  return (
    <SectionCard title={t.formDeleteTitle}>
      <form action={deleteTaskAction} className="flex flex-col gap-4">
        <input type="hidden" name="taskId" value={row.id} />
        <p className="text-muted-foreground text-sm">
          {row.title} {t.deleteId} <MachineValue value={row.id} />
        </p>
        <SubmitButton label={t.deleteSubmit} variant="danger" />
      </form>
    </SectionCard>
  );
}
