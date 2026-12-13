import { toLocalInputValue } from "@/lib/dateFormat";

/**
 * A date-and-time field: one `datetime-local` control that opens the browser's standard
 * popup picker — a single popup for the whole date and time, not separate dropdowns for
 * day, month, year and time.
 *
 * Being a native control the form still works with JavaScript disabled: the input submits
 * its own value. That value is always the reader's zone wall clock `YYYY-MM-DDTHH:mm`,
 * which the server re-reads as an instant (`readDateTimeField`), and every date-time the
 * app renders (`dateFormat.ts`) is 24-hour DD/MM/YYYY — so the stored instant cannot drift
 * whatever the control's on-screen clock does.
 *
 * The on-screen clock follows the browser's language: a 24-hour locale shows 24-hour, an
 * AM/PM locale shows AM/PM. No HTML attribute forces 24-hour on a native control; what is
 * guaranteed is the value (a 24-hour wall clock) and every rendered date-time the app
 * shows (DD/MM/YYYY, 24-hour).
 *
 * `dir="ltr"` on purpose: DD/MM/YYYY and HH:mm are read left to right even in a
 * right-to-left interface, and mixing the two is how a day and a month get swapped.
 */
export function DateTimeField({
  name,
  value,
  timeZone,
  id,
}: {
  /** The form field name. Submitted as one `datetime-local` value. */
  name: string;
  /** The instant to open on, or null for an empty field. */
  value: string | Date | null | undefined;
  /** The reader's zone. The picker shows and submits this zone's wall clock. */
  timeZone: string;
  id?: string;
}) {
  return (
    <input
      type="datetime-local"
      id={id}
      name={name}
      defaultValue={toLocalInputValue(value, timeZone)}
      dir="ltr"
      className="border-border bg-background mt-1 w-full rounded-(--radius-card) border px-3 py-2 text-sm"
    />
  );
}
