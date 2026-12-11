import { describe, expect, it } from "vitest";

import {
  DEFAULT_REMINDER_VALUE,
  NO_REMINDER_VALUE,
  parseReminderSelection,
  reminderOptions,
  selectedReminderValue,
} from "@/lib/reminderOptions";
import { en } from "@/i18n/dictionaries/en";
import { he } from "@/i18n/dictionaries/he";

/**
 * The three reminder states and the one control that expresses them.
 *
 * A `<select>` can only submit strings, but a row has two columns: a mute cannot live in
 * `reminder_minutes`, whose NULL already means "follow my profile" and whose 0 is a real
 * answer ("at the time"). These tests pin the mapping in both directions, because getting
 * it backwards is silent — the form still submits, the row still saves, and the reader
 * gets either unwanted reminders or none.
 */
describe("parseReminderSelection", () => {
  it("treats an absent field as 'not part of this patch'", () => {
    // Not the same as the default: a patch that never mentions reminders must not clear
    // them, and returning null here would be indistinguishable from "no reminder".
    expect(parseReminderSelection(null)).toBeNull();
  });

  it("reads the sentinel as a mute with no offset", () => {
    expect(parseReminderSelection(NO_REMINDER_VALUE)).toEqual({
      reminderMinutes: null,
      reminderDisabled: true,
    });
  });

  it("reads the empty option as 'follow my profile', and unmutes", () => {
    expect(parseReminderSelection(DEFAULT_REMINDER_VALUE)).toEqual({
      reminderMinutes: null,
      reminderDisabled: false,
    });
  });

  it("reads an offset as an offset, and unmutes", () => {
    for (const value of ["0", "15", "60", "10080"]) {
      expect(parseReminderSelection(value)).toEqual({
        reminderMinutes: Number(value),
        reminderDisabled: false,
      });
    }
  });

  it("refuses a value that is not an offset rather than guessing", () => {
    // Including 0, which must not be confused with an unset field.
    expect(parseReminderSelection("abc")).toBeNull();
    expect(parseReminderSelection("-5")).toBeNull();
    expect(parseReminderSelection("1.5")).toBeNull();
  });
});

describe("selectedReminderValue", () => {
  it("opens a muted row on 'no reminder', not on the offset it still stores", () => {
    expect(selectedReminderValue(45, true)).toBe(NO_REMINDER_VALUE);
    expect(selectedReminderValue(null, true)).toBe(NO_REMINDER_VALUE);
  });

  it("opens an unmuted row on its offset, or on the default when it has none", () => {
    expect(selectedReminderValue(45, false)).toBe("45");
    expect(selectedReminderValue(0, false)).toBe("0");
    expect(selectedReminderValue(null, false)).toBe(DEFAULT_REMINDER_VALUE);
  });
});

describe("reminderOptions", () => {
  it("offers 'no reminder' first, so a new item starts there", () => {
    for (const t of [en.tasks, he.tasks]) {
      expect(reminderOptions(null, t)[0]).toEqual({
        value: NO_REMINDER_VALUE,
        label: t.neverRemind,
      });
    }
  });

  it("keeps the two 'nothing happens' choices distinguishable in both languages", () => {
    // They used to be one option labelled "Use my default" under a key called
    // `noReminder`, so the only way to promise silence was to promise the default.
    for (const t of [en.tasks, he.tasks]) {
      const labels = reminderOptions(null, t).map((option) => option.label);
      expect(labels).toContain(t.neverRemind);
      expect(labels).toContain(t.useDefaultReminders);
      expect(t.neverRemind).not.toBe(t.useDefaultReminders);
    }
  });

  it("includes a non-standard stored offset so it does not look like the default", () => {
    const labels = reminderOptions(45, en.tasks).map((option) => option.value);
    expect(labels).toContain("45");
  });
});
