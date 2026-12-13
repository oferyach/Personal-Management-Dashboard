"use client";

/**
 * AG Grid hosts the task table: sticky headers, sortable columns with the
 * native sort arrows, and one control per cell.
 *
 * The row's Save button still posts exactly the field names the `/tasks/update`
 * handler validates. A `<form>` element cannot span grid cells, so the inputs
 * live in their own cells and associate with the row's form by `form` id.
 */

import { AgGridReact } from "ag-grid-react";
import type { CustomCellRendererProps } from "ag-grid-react";
import { AllCommunityModule, themeQuartz } from "ag-grid-community";
import type { ColDef } from "ag-grid-community";
import { useState, type ReactElement } from "react";

import { SubmitButton } from "@/components/forms";
import { updateTaskAction } from "./actions";

const ROW_ACTION_CLASS =
  "rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground";

export type TaskGridOption = { value: string; label: string };

export type TaskGridRow = {
  id: string;
  title: string;
  status: string;
  statusOptions: TaskGridOption[];
  priority: string;
  priorityOptions: TaskGridOption[];
  projectId: string;
  projectOptions: TaskGridOption[];
  /** `DD/MM/YYYY HH:mm` in the reader's zone, never a date-only string. */
  due: string;
  /** Raw UTC instant behind `due`; the column sorts on this, empty string when no due date. */
  dueISO: string;
  /** Localized human-readable value used as the input tooltip. */
  dueDisplay: string;
  progress: string;
  /** Short display label, e.g. "3 days ago". */
  updatedLabel: string;
  /** ISO instant behind that label; the column sorts on this, not the label. */
  updatedISO: string;
  /**
   * What this row's reminder will do, already localised.
   *
   * Read-only and derived on the server: the three states (muted, following the profile,
   * a fixed offset) collapse into one line of copy, and the profile behind "my default"
   * is not per-row data. Sorting happens on this string, which is the same text the
   * reader sees.
   */
  reminderLabel: string;
  /** Row id, carried so the server action can be addressed by the client. */
  taskId: string;
};

export type TaskGridLabels = {
  colTitle: string;
  colStatus: string;
  colPriority: string;
  colProject: string;
  colDue: string;
  colReminder: string;
  /** Button label that opens the row's calendar popover. */
  rowCalendar: string;
  colProgress: string;
  colUpdated: string;
  colActions: string;
  save: string;
  editRow: string;
  deleteRow: string;
};

const INPUT_CLASS =
  "task-cell-control w-full cursor-text rounded-md border border-transparent bg-transparent px-2 py-1.5 text-inherit transition-colors hover:border-border hover:bg-background focus:border-accent focus:bg-background";

/**
 * One cell input: styled text entry plus its visually hidden label.
 *
 * `rowKey` is part of the element id: AG Grid renders one component per cell,
 * so several cells of the same column exist at once and a name-only id would be
 * duplicated across the grid.
 */
function Field({
  name,
  label,
  form,
  rowKey,
  defaultValue,
  type = "text",
  machine,
  required,
}: {
  name: string;
  label: string;
  form: string;
  rowKey: string;
  defaultValue: string;
  type?: "text" | "number" | "datetime-local";
  machine?: boolean;
  required?: boolean;
}) {
  return (
    <div className="flex w-full min-w-0 items-center gap-1">
      <label className="sr-only" htmlFor={`task-field-${rowKey}-${name}`}>
        {label}
      </label>
      <input
        className={`${INPUT_CLASS} min-w-0${machine ? "ltr-island font-mono" : ""}`}
        id={`task-field-${rowKey}-${name}`}
        name={name}
        form={form}
        type={type}
        defaultValue={defaultValue}
        required={required || undefined}
      />
    </div>
  );
}

/**
 * One cell choice control: a `<select>` whose change posts through the row form.
 * React 19 requires the selected option to come from the `<select>` itself
 * (`selected` on `<option>` is ignored with a warning) and treats a `value`
 * without an `onChange` as a read-only control, so both are present: the server
 * action stays the owner of the value, the handler only makes the control
 * mutable and lets the user's choice reach the row form.
 */
function Choice({
  name,
  label,
  form,
  rowKey,
  value,
  options,
}: {
  name: string;
  label: string;
  form: string;
  rowKey: string;
  value: string;
  options: TaskGridOption[];
}) {
  return (
    <div className="flex w-full items-center">
      <label className="sr-only" htmlFor={`task-select-${rowKey}-${name}`}>
        {label}
      </label>
      <select
        className="task-cell-control hover:border-border hover:bg-background focus:border-accent focus:bg-background w-full cursor-pointer rounded-md border border-transparent bg-transparent px-2 py-1.5 transition-colors"
        id={`task-select-${rowKey}-${name}`}
        name={name}
        form={form}
        defaultValue={value}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

/**
 * Cell renderers are React components to AG Grid, so each one receives the
 * whole row and returns the same control the `<td>` used to hold. `field`
 * still drives sorting, which is why `updated` sorts on its ISO value while
 * the cell shows a human label.
 */
function rowForm(data?: TaskGridRow) {
  return `task-row-${data?.id ?? ""}`;
}

function titleCell(label: string) {
  return function TitleCell({ data }: CustomCellRendererProps<TaskGridRow>) {
    if (!data) return null;
    return (
      <Field
        name="title"
        label={label}
        form={rowForm(data)}
        rowKey={data.id}
        defaultValue={data.title}
        required
      />
    );
  };
}

function choiceCell(label: string, pick: "status" | "priority" | "projectId") {
  return function ChoiceCell({ data }: CustomCellRendererProps<TaskGridRow>) {
    if (!data) return null;
    if (pick === "status") {
      return (
        <Choice
          name="status"
          label={label}
          form={rowForm(data)}
          rowKey={data.id}
          value={data.status}
          options={data.statusOptions}
        />
      );
    }
    if (pick === "priority") {
      return (
        <Choice
          name="priority"
          label={label}
          form={rowForm(data)}
          rowKey={data.id}
          value={data.priority}
          options={data.priorityOptions}
        />
      );
    }
    return (
      <Choice
        name="projectId"
        label={label}
        form={rowForm(data)}
        rowKey={data.id}
        value={data.projectId}
        options={data.projectOptions}
      />
    );
  };
}

/**
 * The row's calendar popover: a small month grid toggled by the cell's button.
 * Picking a day writes that day into the controlled input as `DD/MM/YYYY`, keeping the
 * input's existing `HH:mm`, so the field always holds the `DD/MM/YYYY HH:mm` wall text
 * `wallTextToIsoShape` parses back on the server.
 */
function DuePopover({
  cursor,
  onCursor,
  onPick,
  monthLabel,
}: {
  cursor: Date;
  onCursor: (next: Date) => void;
  onPick: (day: number) => void;
  monthLabel: string;
}) {
  const daysInMonth = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0).getDate();
  const dayButtons: ReactElement[] = [];
  for (let day = 1; day <= daysInMonth; day++) {
    dayButtons.push(
      <button
        key={day}
        type="button"
        className="hover:bg-muted rounded-md px-1 py-0.5 text-xs"
        onClick={() => onPick(day)}
      >
        {day}
      </button>,
    );
  }
  return (
    <div
      className="task-due-popover bg-background absolute top-full right-0 z-10 mt-1 w-56 rounded-lg border p-2 shadow-sm"
      role="dialog"
      aria-label={monthLabel}
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          className="hover:bg-muted rounded-md px-1 text-xs"
          aria-label="Previous month"
          onClick={() => onCursor(new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1))}
        >
          ‏◀
        </button>
        <span className="text-xs font-medium">{monthLabel}</span>
        <button
          type="button"
          className="hover:bg-muted rounded-md px-1 text-xs"
          aria-label="Next month"
          onClick={() => onCursor(new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1))}
        >
          ▶‏
        </button>
      </div>
      <div className="mt-2 flex flex-wrap gap-1">{dayButtons}</div>
    </div>
  );
}

function dueCell(label: string, calendarLabel: string) {
  return function DueCell({ data }: CustomCellRendererProps<TaskGridRow>) {
    const [open, setOpen] = useState(false);
    const [value, setValue] = useState(data?.due ?? "");
    const [cursor, setCursor] = useState(() => {
      // `data.due` is `DD/MM/YYYY HH:mm` (or empty), a shape `new Date` cannot be trusted
      // to parse, so the parts are read explicitly. Empty means "no due date yet": open the
      // popover on the current month.
      const matched = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})$/.exec(data?.due ?? "");
      if (!matched) return new Date();
      const [, day = "", month = "", year = "", hour = "", minute = ""] = matched;
      return new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute));
    });
    if (!data) return null;
    const monthLabel = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, "0")}`;
    const pick = (day: number) => {
      // Keep the input's time-of-day; only the date part changes.
      const time = /(\d{2}:\d{2})$/.exec(value)?.[1] ?? ""; // trailing `HH:mm`, if any.
      const dd = String(day).padStart(2, "0");
      const mm = String(cursor.getMonth() + 1).padStart(2, "0");
      setValue(`${dd}/${mm}/${cursor.getFullYear()} ${time || "00:00"}`);
      setOpen(false);
    };
    return (
      <div className="relative flex w-full items-center gap-1">
        <label className="sr-only" htmlFor={`task-field-${data.id}-due`}>
          {label}
        </label>
        {/*
          A text field rather than the popup `DateTimeField` renders: this cell is
          one row of a dense grid and cannot hold it. The value is `DD/MM/YYYY HH:mm`,
          which no browser locale reorders and no clock system converts, and which
          `wallTextToIsoShape` parses straight back. An empty field reads as `None`, so a
          task without a due date never shows a bare or default date. The same instant is
          shown as a title, so the reader can check before saving.
        */}
        <input
          className="task-cell-control ltr-island hover:border-border hover:bg-background focus:border-accent focus:bg-background w-full min-w-0 cursor-text rounded-md border border-transparent bg-transparent px-2 py-1.5 text-inherit transition-colors"
          id={`task-field-${data.id}-due`}
          name="due"
          form={rowForm(data)}
          type="text"
          inputMode="numeric"
          dir="ltr"
          placeholder="None"
          value={value}
          title={data.dueDisplay}
          aria-label={label}
          onChange={(event) => setValue(event.currentTarget.value)}
        />
        <button
          type="button"
          className="hover:bg-muted inline-flex size-8 shrink-0 items-center justify-center rounded-md border text-sm"
          aria-label={calendarLabel}
          aria-expanded={open}
          title={calendarLabel}
          onClick={() => setOpen((shown) => !shown)}
        >
          <span aria-hidden="true">📅</span>
        </button>
        {open ? (
          <DuePopover cursor={cursor} onCursor={setCursor} onPick={pick} monthLabel={monthLabel} />
        ) : null}
      </div>
    );
  };
}

function progressCell(label: string) {
  return function ProgressCell({ data }: CustomCellRendererProps<TaskGridRow>) {
    const [value, setValue] = useState(Number(data?.progress ?? 0));
    if (!data) return null;
    return (
      <div className="flex w-full min-w-0 items-center gap-2">
        <label className="sr-only" htmlFor={`task-field-${data.id}-progress`}>
          {label}
        </label>
        <input
          className="task-progress-range min-w-0 flex-1"
          id={`task-field-${data.id}-progress`}
          name="progress"
          form={rowForm(data)}
          type="range"
          value={value}
          onChange={(event) => setValue(Number(event.currentTarget.value))}
          min={0}
          max={99}
          step={1}
        />
        <output
          className="text-muted-foreground ltr-island w-8 text-end font-mono text-xs tabular-nums"
          htmlFor={`task-field-${data.id}-progress`}
        >
          {value}%
        </output>
      </div>
    );
  };
}

function updatedCell() {
  return function UpdatedCell({ data }: CustomCellRendererProps<TaskGridRow>) {
    if (!data) return null;
    return (
      <time dir="ltr" className="ltr-island" dateTime={data.updatedISO}>
        {data.updatedLabel}
      </time>
    );
  };
}

function reminderCell() {
  return function ReminderCell({ data }: CustomCellRendererProps<TaskGridRow>) {
    if (!data) return null;
    return <span className="text-muted-foreground text-xs">{data.reminderLabel}</span>;
  };
}

function actionCell(labels: TaskGridLabels) {
  return function ActionCell({ data }: CustomCellRendererProps<TaskGridRow>) {
    if (!data) return null;
    return (
      <div className="flex w-full items-center justify-end gap-1">
        <form id={rowForm(data)} action={updateTaskAction} className="flex items-center">
          {/* Server actions carry the id in their own hidden input, because the
              action receives a plain form-data object with no access to the row. */}
          <input type="hidden" name="taskId" value={data.taskId} />
          <SubmitButton label={labels.save} variant="secondary" />
        </form>
        <div className="flex items-center">
          <a className={ROW_ACTION_CLASS} href={`/tasks?edit=${encodeURIComponent(data.id)}`}>
            {labels.editRow}
          </a>
          <a className={ROW_ACTION_CLASS} href={`/tasks?delete=${encodeURIComponent(data.id)}`}>
            {labels.deleteRow}
          </a>
        </div>
      </div>
    );
  };
}

type CellRenderer = (props: CustomCellRendererProps<TaskGridRow>) => ReactElement | null;

/**
 * `field` gives AG Grid the value to sort on, `cellRenderer` the control the
 * cell shows. The assertion is local to this helper: `ag-grid-react` renders
 * React components from `cellRenderer`, a shape the generated Core `ColDef`
 * types do not describe.
 */
function column(def: {
  field: string;
  headerName: string;
  cellRenderer: CellRenderer;
  minWidth?: number;
  maxWidth?: number;
  width?: number;
  flex?: number;
  pinned?: "left" | "right";
  sortable?: boolean;
}): ColDef {
  return {
    sortable: true,
    autoHeight: true,
    ...def,
  } as unknown as ColDef;
}

export function TaskGrid({ rows, labels }: { rows: TaskGridRow[]; labels: TaskGridLabels }) {
  const columnDefs = [
    column({
      field: "title",
      headerName: labels.colTitle,
      cellRenderer: titleCell(labels.colTitle),
      minWidth: 180,
      flex: 1.7,
    }),
    column({
      field: "status",
      headerName: labels.colStatus,
      cellRenderer: choiceCell(labels.colStatus, "status"),
      minWidth: 128,
      flex: 0.8,
    }),
    column({
      field: "priority",
      headerName: labels.colPriority,
      cellRenderer: choiceCell(labels.colPriority, "priority"),
      minWidth: 112,
      flex: 0.7,
    }),
    column({
      field: "projectId",
      headerName: labels.colProject,
      cellRenderer: choiceCell(labels.colProject, "projectId"),
      minWidth: 160,
      flex: 1,
    }),
    column({
      field: "dueISO",
      headerName: labels.colDue,
      cellRenderer: dueCell(labels.colDue, labels.rowCalendar),
      minWidth: 246,
      flex: 1.25,
    }),
    column({
      field: "reminderLabel",
      headerName: labels.colReminder,
      cellRenderer: reminderCell(),
      minWidth: 132,
      maxWidth: 176,
      flex: 0.7,
    }),
    column({
      field: "progress",
      headerName: labels.colProgress,
      cellRenderer: progressCell(labels.colProgress),
      width: 142,
      minWidth: 142,
      maxWidth: 142,
    }),
    column({
      field: "updatedISO",
      headerName: labels.colUpdated,
      cellRenderer: updatedCell(),
      minWidth: 112,
      maxWidth: 142,
      flex: 0.7,
    }),
    column({
      field: "taskId",
      headerName: labels.colActions,
      cellRenderer: actionCell(labels),
      width: 180,
      minWidth: 180,
      maxWidth: 180,
      pinned: "right",
      sortable: false,
    }),
  ];

  return (
    <div className="tasks-ag-grid w-full" data-testid="task-grid">
      <AgGridReact
        modules={[AllCommunityModule]}
        theme={themeQuartz}
        rowData={rows}
        columnDefs={columnDefs}
        defaultColDef={{ resizable: true, suppressMovable: true }}
        domLayout="autoHeight"
        headerHeight={42}
        rowHeight={62}
        suppressRowVirtualisation={rows.length <= 200}
      />
    </div>
  );
}
