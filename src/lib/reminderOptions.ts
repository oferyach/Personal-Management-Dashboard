import type { Dictionary } from "@/i18n/dictionaries/types";

/**
 * The "remind me before" choices, shared by the task and calendar forms.
 *
 * There are three states to express and the list used to offer two. "No reminder"
 * silences the item outright; "use my default" hands the decision to the offsets in the
 * account profile, which very often means reminders *do* arrive; and each standard
 * offset names its own time. The labels are phrased in the reader's own units — minutes,
 * hours, a day — because a form that said `1440` next to `15` would turn the difference
 * between an hour and a day into a unit conversion in the reader's head.
 *
 * "No reminder" is the first entry, and a new item starts on it: turning up to be
 * surprised by a reminder is worse than turning up to find nothing.
 */
/**
 * The offsets the forms offer, in minutes.
 *
 * Defined here rather than beside the planner because this module is the one a client
 * component may import, and `@/lib/reminders` reaches the database — a constant living
 * in a DB-backed module drags `better-sqlite3` into the browser bundle, which is a build
 * error rather than a warning. `@/lib/reminders` imports it from here, so there is still
 * one list.
 */
export const STANDARD_OFFSETS = [0, 15, 30, 60, 1440, 10080] as const;

export type ReminderChoice = { value: string; label: string };

type Copy = Dictionary["tasks"];

/** Sentinel for "never remind me about this one". Not a number: it is a third state. */
export const NO_REMINDER_VALUE = "none";
/** Empty means "no per-item offset" — follow the profile, which is not "no reminder". */
export const DEFAULT_REMINDER_VALUE = "";

/** The label for one offset, in the units that read best for its size. */
export function offsetLabel(minutes: number, t: Copy): string {
  if (minutes === 0) return t.atTime;
  if (minutes % 1440 === 0)
    return minutes === 1440
      ? t.reminderDay
      : t.reminderDays.replace("{count}", String(minutes / 1440));
  if (minutes % 60 === 0) return t.reminderHours.replace("{count}", String(minutes / 60));
  return t.reminderMinutes.replace("{count}", String(minutes));
}

/**
 * The option list for a per-item offset.
 *
 * The stored value is included even when it is not one of the standard offsets, so a row
 * set to, say, 45 minutes does not silently appear to be on the default: a `<select>`
 * with no matching option falls back to its first entry — which used to be the option
 * that quietly changed the meaning of the row.
 */
export function reminderOptions(current: number | null, t: Copy): ReminderChoice[] {
  const options: ReminderChoice[] = [
    { value: NO_REMINDER_VALUE, label: t.neverRemind },
    { value: DEFAULT_REMINDER_VALUE, label: t.useDefaultReminders },
  ];
  for (const minutes of STANDARD_OFFSETS) {
    options.push({ value: String(minutes), label: offsetLabel(minutes, t) });
  }
  if (
    current !== null &&
    !STANDARD_OFFSETS.includes(current as (typeof STANDARD_OFFSETS)[number])
  ) {
    options.push({ value: String(current), label: offsetLabel(current, t) });
  }
  return options;
}

/**
 * Which option a stored row should open on.
 *
 * A muted item opens on "No reminder" rather than on the offset it still has stored,
 * because that is the state in force; the offset itself is kept so that switching back
 * to "use my default" restores what was there instead of dropping to nothing.
 */
export function selectedReminderValue(current: number | null, disabled: boolean): string {
  if (disabled) return NO_REMINDER_VALUE;
  return current === null ? DEFAULT_REMINDER_VALUE : String(current);
}

/**
 * Reads one `<select>` back into the two values the service stores.
 *
 * The form has a single control but the row has two columns: a mute cannot live in
 * `reminder_minutes`, whose NULL already means "follow my profile" and whose 0 is a real
 * answer. Returning both keeps that mapping in one place instead of repeated, and
 * slightly different, times in every action module.
 */
export function parseReminderSelection(raw: FormDataEntryValue | null): {
  reminderMinutes: number | null;
  reminderDisabled: boolean;
} | null {
  // `null` means the field was not in the form at all — a partial patch must not clear
  // a reminder the caller never mentioned.
  if (raw === null) return null;
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value === NO_REMINDER_VALUE) return { reminderMinutes: null, reminderDisabled: true };
  if (value === "") return { reminderMinutes: null, reminderDisabled: false };
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || !Number.isInteger(minutes) || minutes < 0) return null;
  return { reminderMinutes: minutes, reminderDisabled: false };
}

/**
 * One line describing what an item's reminder will do, for the lists.
 *
 * The three states are worth telling apart on screen precisely because they behave
 * differently and look alike in a form: a muted item will never notify, one on "my
 * default" follows offsets the reader set somewhere else entirely, and one with a fixed
 * offset always reminds. Labelling a muted row "15 minutes before" would be a lie.
 */
export function reminderStatusLabel(
  row: { reminderMinutes: number | null; reminderDisabled: boolean },
  t: Copy,
): string {
  if (row.reminderDisabled) return t.reminderNone;
  if (row.reminderMinutes === null) return t.reminderDefault;
  return offsetLabel(row.reminderMinutes, t);
}
