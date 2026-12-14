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
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type Ref,
} from "react";
import { createPortal } from "react-dom";

import { SubmitButton } from "@/components/forms";
import { updateTaskAction } from "./actions";

const ROW_ACTION_CLASS =
  "rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground";

const pad = (n: number): string => String(n).padStart(2, "0");

/** The 24-hour options the due popover's hour dropdown offers. */
const HOURS = Array.from({ length: 24 }, (_, i) => pad(i));
/** The 00-59 options the due popover's minute dropdown offers. */
const MINUTES = Array.from({ length: 60 }, (_, i) => pad(i));

/**
 * The field's own `DD/MM/YYYY HH:mm` shape, split into the numbers the popover
 * edits; null when the field holds something else, or nothing. Day and month
 * accept one or two digits — the same leniency the stamp's server-side parser
 * has — so a hand-typed "4/3/2026 9:05" seeds the popover instead of being
 * ignored by it.
 */
function parseStamp(text: string): {
  day: number;
  month: number;
  year: number;
  hour: number;
  minute: number;
} | null {
  const matched = /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2})$/.exec(text.trim());
  if (matched === null) return null;
  return {
    day: Number(matched[1]),
    month: Number(matched[2]),
    year: Number(matched[3]),
    hour: Number(matched[4]),
    minute: Number(matched[5]),
  };
}

/** The time part of a stamp, or the current clock when the field holds no stamp. */
function timeOf(text: string): { hour: number; minute: number } {
  const stamp = parseStamp(text);
  if (stamp !== null) return { hour: stamp.hour, minute: stamp.minute };
  const now = new Date();
  return { hour: now.getHours(), minute: now.getMinutes() };
}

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
   * The sort key for the reminder column: the cell shows the dropdown built
   * from the choices below, and the column still sorts on this one line of
   * copy, which summarises the three states (muted, following the profile, a
   * fixed offset) exactly the same way.
   */
  reminderLabel: string;
  /** The reminder choice the row's dropdown opens on, from the same mapping the edit form uses. */
  reminderValue: string;
  /** The reminder choices the row's dropdown offers, already localised. */
  reminderChoices: TaskGridOption[];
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
 * Where the portaled popover hangs for a button rect: right edge aligned with
 * the button's right edge, clamped on-screen (the button itself can sit past
 * the edge of a wide grid), and flipped above the button when there is no
 * room for it below.
 */
function placeAnchor(rect: DOMRect): { top: number; right: number } {
  const width = 224; // w-56
  const height = 232; // the popover's approximate rendered height
  const right = Math.min(
    Math.max(window.innerWidth - rect.right, 8),
    window.innerWidth - width - 8,
  );
  const top =
    rect.bottom + 4 + height <= window.innerHeight
      ? rect.bottom + 4
      : Math.max(8, rect.top - height - 4);
  return { top, right };
}

/**
 * The row's calendar popover: a small month grid plus a 24-hour time row,
 * toggled by the cell's button. Picking a day writes that day into the field,
 * the dropdowns write the hour and minute, and either way the field always
 * holds the `DD/MM/YYYY HH:mm` wall text `wallTextToIsoShape` parses back on
 * the server. The time row is the same one the field's own popup offers:
 * constrained values are picked from dropdowns, never typed.
 *
 * The popover renders through a portal, fixed to the viewport: AG Grid clips
 * everything that leaves a cell, so a popover living inside the grid would be
 * cut off - and unclickable - by the grid's scroll viewports as soon as it
 * reached past the row. The portal target is the app shell's `.pmd-theme-root`
 * rather than `document.body`, because the theme tokens and `color-scheme`
 * live on that element: portalled to the body, the popover would fall back to
 * the OS color preference instead of following the in-app theme.
 */
function DuePopover({
  cursor,
  onCursor,
  onPick,
  time,
  onTime,
  monthLabel,
  style,
  rootRef,
}: {
  cursor: Date;
  onCursor: (next: Date) => void;
  onPick: (day: number) => void;
  time: { hour: number; minute: number };
  onTime: (next: { hour: number; minute: number }) => void;
  monthLabel: string;
  style?: CSSProperties;
  /** The popover's own root, so its controls do not count as an outside click. */
  rootRef: Ref<HTMLDivElement>;
}) {
  const daysInMonth = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 0).getDate();
  const dayButtons: ReactElement[] = [];
  for (let day = 1; day <= daysInMonth; day++) {
    dayButtons.push(
      <button
        key={day}
        type="button"
        className="hover:bg-muted cursor-pointer rounded-md px-1 py-0.5 text-xs"
        onClick={() => onPick(day)}
      >
        {day}
      </button>,
    );
  }
  return (
    <div
      ref={rootRef}
      className="task-due-popover bg-background fixed z-50 w-56 rounded-lg border p-2 shadow-sm"
      style={style}
      role="dialog"
      aria-label={monthLabel}
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          className="hover:bg-muted cursor-pointer rounded-md px-1 text-xs"
          aria-label="Previous month"
          onClick={() => onCursor(new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1))}
        >
          ‏◀
        </button>
        <span className="text-xs font-medium">{monthLabel}</span>
        <button
          type="button"
          className="hover:bg-muted cursor-pointer rounded-md px-1 text-xs"
          aria-label="Next month"
          onClick={() => onCursor(new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1))}
        >
          ▶‏
        </button>
      </div>
      <div className="mt-2 flex flex-wrap gap-1">{dayButtons}</div>
      <div className="mt-2 flex items-center justify-between gap-2 border-t pt-2">
        <span className="text-muted-foreground text-xs">Time (24h)</span>
        <span className="flex items-center gap-1">
          <select
            value={pad(time.hour)}
            aria-label="Hour (24-hour)"
            onChange={(event) => onTime({ ...time, hour: Number(event.currentTarget.value) })}
            className="border-border bg-background w-14 rounded-md border px-1 py-0.5 text-center text-xs"
          >
            {HOURS.map((hour) => (
              <option key={hour} value={hour}>
                {hour}
              </option>
            ))}
          </select>
          <span className="text-xs">:</span>
          <select
            value={pad(time.minute)}
            aria-label="Minute"
            onChange={(event) => onTime({ ...time, minute: Number(event.currentTarget.value) })}
            className="border-border bg-background w-14 rounded-md border px-1 py-0.5 text-center text-xs"
          >
            {MINUTES.map((minute) => (
              <option key={minute} value={minute}>
                {minute}
              </option>
            ))}
          </select>
        </span>
      </div>
    </div>
  );
}

function dueCell(label: string, calendarLabel: string) {
  return function DueCell({ data }: CustomCellRendererProps<TaskGridRow>) {
    const [open, setOpen] = useState(false);
    const [value, setValue] = useState(data?.due ?? "");
    // The wall clock the time dropdowns edit, kept apart from the typed text so
    // the dropdowns always show a valid pair. The field itself stays the single
    // source for what submits.
    const [time, setTime] = useState(() => timeOf(data?.due ?? ""));
    const [cursor, setCursor] = useState(() => {
      // `data.due` is `DD/MM/YYYY HH:mm` (or empty), a shape `new Date` cannot be trusted
      // to parse, so the parts are read explicitly. Empty means "no due date yet": open the
      // popover on the current month.
      const stamp = parseStamp(data?.due ?? "");
      return stamp === null ? new Date() : new Date(stamp.year, stamp.month - 1, stamp.day);
    });
    const buttonRef = useRef<HTMLButtonElement>(null);
    // The cell wrapper and the portaled popover both count as inside, so the
    // controls there do not dismiss the popover as an outside click.
    const cellRef = useRef<HTMLDivElement>(null);
    const popoverRef = useRef<HTMLDivElement>(null);
    // Where the portaled popover hangs, in viewport coordinates, measured from
    // the button when it opens.
    const [anchor, setAnchor] = useState<{ top: number; right: number } | null>(null);
    // The popover is fixed to the viewport while the grid scrolls underneath
    // it - and AG Grid scrolls the row's own cell into view right after the
    // calendar button is clicked - so every scroll or resize re-measures the
    // button and moves the popover along with it, instead of stranding it
    // over the wrong row or closing it under the user's finger. Capture
    // phase: scroll does not bubble, and the grid scrolls inner viewports of
    // its own.
    useEffect(() => {
      if (!open) return;
      const reposition = () => {
        const rect = buttonRef.current?.getBoundingClientRect();
        if (rect !== undefined) setAnchor(placeAnchor(rect));
      };
      window.addEventListener("scroll", reposition, true);
      window.addEventListener("resize", reposition);
      return () => {
        window.removeEventListener("scroll", reposition, true);
        window.removeEventListener("resize", reposition);
      };
    }, [open]);
    // Escape and a click outside both close the popover, so it can never trap
    // the reader - the same contract the `DateTimeField` popup keeps. The cell
    // wrapper and the portaled popover count as inside, so the calendar
    // button's own mousedown does not close it before its click toggles it.
    useEffect(() => {
      if (!open) return;
      const onKey = (event: KeyboardEvent) => {
        if (event.key === "Escape") setOpen(false);
      };
      const onDown = (event: MouseEvent) => {
        const target = event.target as Node;
        if (cellRef.current !== null && cellRef.current.contains(target)) return;
        if (popoverRef.current !== null && popoverRef.current.contains(target)) return;
        setOpen(false);
      };
      document.addEventListener("keydown", onKey);
      document.addEventListener("mousedown", onDown);
      return () => {
        document.removeEventListener("keydown", onKey);
        document.removeEventListener("mousedown", onDown);
      };
    }, [open]);
    if (!data) return null;
    const monthLabel = `${cursor.getFullYear()}-${pad(cursor.getMonth() + 1)}`;
    const toggle = () => {
      if (!open) {
        // Re-seed from whatever the field holds now, so a value typed by hand is
        // what the grid and the dropdowns show, not a stale default.
        const stamp = parseStamp(value);
        setCursor(stamp === null ? new Date() : new Date(stamp.year, stamp.month - 1, stamp.day));
        setTime(timeOf(value));
        const rect = buttonRef.current?.getBoundingClientRect();
        if (rect !== undefined) setAnchor(placeAnchor(rect));
      }
      setOpen((shown) => !shown);
    };
    const pick = (day: number) => {
      // The date part changes; the time comes from the field when it holds a
      // stamp (a hand-typed time survives) and from the dropdowns otherwise.
      const stamp = parseStamp(value);
      const hour = stamp?.hour ?? time.hour;
      const minute = stamp?.minute ?? time.minute;
      const date = `${pad(day)}/${pad(cursor.getMonth() + 1)}/${cursor.getFullYear()}`;
      setValue(`${date} ${pad(hour)}:${pad(minute)}`);
      setOpen(false);
    };
    const changeTime = (next: { hour: number; minute: number }) => {
      setTime(next);
      // The dropdowns write through the field like every other control: the
      // stamp's own date survives when there is one, and a field that held
      // nothing opens on today's date, the way the empty popover opens on the
      // current month.
      const stamp = parseStamp(value);
      const today = new Date();
      const date =
        stamp === null
          ? `${pad(today.getDate())}/${pad(today.getMonth() + 1)}/${today.getFullYear()}`
          : `${pad(stamp.day)}/${pad(stamp.month)}/${stamp.year}`;
      setValue(`${date} ${pad(next.hour)}:${pad(next.minute)}`);
    };
    return (
      <div ref={cellRef} className="relative flex w-full items-center gap-1">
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
          ref={buttonRef}
          type="button"
          className="hover:bg-muted inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md border text-sm"
          aria-label={calendarLabel}
          aria-expanded={open}
          title={calendarLabel}
          onClick={toggle}
        >
          <span aria-hidden="true">📅</span>
        </button>
        {open && anchor
          ? createPortal(
              <DuePopover
                cursor={cursor}
                onCursor={setCursor}
                onPick={pick}
                time={time}
                onTime={changeTime}
                monthLabel={monthLabel}
                style={{ top: anchor.top, right: anchor.right }}
                rootRef={popoverRef}
              />,
              // The theme root carries the theme tokens and `color-scheme`;
              // the body is only the fallback.
              document.querySelector<HTMLElement>(".pmd-theme-root") ?? document.body,
            )
          : null}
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

/**
 * The reminder cell: the same choices the edit form offers, one dropdown per
 * row. The three states (muted, following the profile, a fixed offset) are
 * exactly what `reminderOptions` enumerates, so the cell can never disagree
 * with the form about what a reminder means.
 */
function reminderCell(label: string) {
  return function ReminderCell({ data }: CustomCellRendererProps<TaskGridRow>) {
    if (!data) return null;
    return (
      <Choice
        name="reminderMinutes"
        label={label}
        form={rowForm(data)}
        rowKey={data.id}
        value={data.reminderValue}
        options={data.reminderChoices}
      />
    );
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
      cellRenderer: reminderCell(labels.colReminder),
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
