import { HOURS_24, MINUTES_60, wallParts } from "@/lib/dateFormat";

/**
 * A date-and-time picker that is always 24-hour and always DD/MM/YYYY.
 *
 * `<input type="datetime-local">` is the obvious control and it is not usable here: it
 * has no attribute for its clock format, only `value`, `min`, `max` and `step`, so it is
 * drawn in whatever system the browser's own language settings imply. A reader on an
 * AM/PM system sees an AM/PM system, and "14:00" typed as "2:00" is a two-hour error that
 * nothing in this codebase can see. Five selects have no such setting to inherit.
 *
 * They are also `<select>` elements rather than text inputs so the whole form still works
 * with JavaScript disabled — which is the standing rule for these screens. The parts are
 * submitted under their own names and re-assembled on the server by `readDateTime`,
 * because a hidden field carrying the composed value would only be as current as the
 * last script run, and there is no script here.
 *
 * The list is `dir="ltr"` on purpose: DD/MM/YYYY and HH:mm are read left to right even in
 * a right-to-left interface, and mixing the two is how a day and a month get swapped.
 */
export function DateTimeField({
  name,
  value,
  timeZone,
  id,
  minYear,
  maxYear,
}: {
  /** Base name; the parts are submitted as `${name}__day` and so on. */
  name: string;
  /** The instant to open on, or null for an empty field. */
  value: string | Date | null | undefined;
  /** The reader's zone. The picker shows and submits this zone's wall clock. */
  timeZone: string;
  id?: string;
  minYear?: number;
  maxYear?: number;
}) {
  const now = new Date().getUTCFullYear();
  const low = minYear ?? now - 2;
  const high = maxYear ?? now + 10;

  const parts = wallParts(value, timeZone);
  const year = Number(parts?.year ?? "");
  // A stored year outside the offered range is still offered, rather than being quietly
  // snapped to the nearest one: silently moving a date is worse than a longer list.
  const years =
    parts !== null && (year < low || year > high) ? [year, ...range(low, high)] : range(low, high);

  const select =
    "border-border bg-background mt-1 rounded-(--radius-card) border px-2 py-2 text-sm";

  return (
    <div className="flex flex-wrap items-end gap-1" dir="ltr">
      <Field label="DD">
        <select
          id={id ? `${id}-day` : undefined}
          name={`${name}__day`}
          defaultValue={parts?.day ?? ""}
          className={select}
        >
          <option value="" />
          {range(1, 31).map((day) => (
            <option key={day} value={day}>
              {day}
            </option>
          ))}
        </select>
      </Field>
      <Field label="MM">
        <select
          id={id ? `${id}-month` : undefined}
          name={`${name}__month`}
          defaultValue={parts?.month ?? ""}
          className={select}
        >
          <option value="" />
          {range(1, 12).map((month) => (
            <option key={month} value={month}>
              {month}
            </option>
          ))}
        </select>
      </Field>
      <Field label="YYYY">
        <select
          id={id ? `${id}-year` : undefined}
          name={`${name}__year`}
          defaultValue={parts?.year ?? ""}
          className={select}
        >
          <option value="" />
          {years.map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
      </Field>
      <Field label="HH">
        <select
          id={id ? `${id}-hour` : undefined}
          name={`${name}__hour`}
          defaultValue={parts?.hour ?? ""}
          className={select}
        >
          <option value="" />
          {HOURS_24.map((hour) => (
            <option key={hour} value={hour}>
              {hour}
            </option>
          ))}
        </select>
      </Field>
      <Field label="mm">
        <select
          id={id ? `${id}-minute` : undefined}
          name={`${name}__minute`}
          defaultValue={parts?.minute ?? ""}
          className={select}
        >
          <option value="" />
          {MINUTES_60.map((minute) => (
            <option key={minute} value={minute}>
              {minute}
            </option>
          ))}
        </select>
      </Field>
    </div>
  );
}

/** The DD/MM/YYYY and HH:mm captions above the selects; machine values, not words. */
function Field({ label, children }: { label: string; children: React.ReactNode }) {
  // The caption wraps the select, so the association needs no `for` and the group needs
  // no extra markup: this is a picker of five numbers, and the caption says which is which.
  return (
    <label className="flex flex-col text-xs">
      <span className="text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

function range(low: number, high: number): number[] {
  const out: number[] = [];
  for (let n = low; n <= high; n += 1) out.push(n);
  return out;
}
