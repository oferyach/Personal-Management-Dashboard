/**
 * Holiday data for calendar display.
 *
 * Sources:
 * 1. **Israeli/Jewish holidays** — computed dynamically using the `hebcal` library.
 *    Supports any Gregorian year (no hardcoded limits).
 * 2. **General holidays** — fixed Gregorian dates (Halloween, elections, etc.).
 *
 * Each holiday has:
 * - `date`: the Gregorian date (YYYY-MM-DD)
 * - `name`: display name (English)
 * - `nameHe`: display name (Hebrew)
 * - `category`: category id (israeli, general, observances)
 * - `color`: display color (hex)
 */

import { GregYear, type HolidayEvent } from "hebcal";

// ─── Type definitions ────────────────────────────────────────────────────────

export interface Holiday {
  date: string;
  name: string;
  nameHe: string;
  category: string;
  color: string;
}

// ─── Israeli/Jewish holidays (computed via hebcal) ───────────────────────────

/**
 * Known chagim patterns in English descriptions from hebcal.
 */
const CHAG_PATTERNS = [
  "Rosh Hashana",
  "Yom Kippur",
  "Sukkot",
  "Shmini Atzeret",
  "Simchat Torah",
  "Chanukah",
  "Hanukkah",
  "Pesach",
  "Passover",
  "Shavuot",
  "Purim",
  "Tu Bishvat",
  "Tu BiShvat",
  "Tisha B'Av",
  "Tisha BAv",
  "Yom HaShoah",
  "Yom HaZikaron",
  "Yom HaAtzmaut",
  "Lag BaOmer",
  "Erev Pesach",
  "Erev Shavuot",
  "Erev Sukkot",
  "Erev Yom Kippur",
  "Erev Chanukah",
  "Erev Purim",
];

/**
 * Normalize a hebcal English description to a clean holiday name.
 */
function normalizeHolidayName(desc: string): string {
  // Remove day suffixes like ": 1", ": 2", etc.
  const name = desc.replace(/: \d+$/, "").replace(/: Candle \d+$/, "");

  // Map common variants
  if (name.includes("Chanukah") || name.includes("Hanukkah")) {
    return "Hanukkah";
  }
  if (name.includes("Pesach") || name.includes("Passover")) {
    return "Passover";
  }
  if (name.includes("Sukkot")) {
    return "Sukkot";
  }
  if (name.includes("Shmini Atzeret") && name.includes("Simchat")) {
    return "Shemini Atzeret / Simchat Torah";
  }
  if (name.includes("Shmini Atzeret")) {
    return "Shemini Atzeret";
  }
  if (name.includes("Simchat Torah")) {
    return "Simchat Torah";
  }
  if (name.includes("Rosh Hashana")) {
    return "Rosh Hashanah";
  }
  if (name.includes("Yom Kippur")) {
    return "Yom Kippur";
  }
  if (name.includes("Shavuot")) {
    return "Shavuot";
  }
  if (name.includes("Purim")) {
    return "Purim";
  }
  if (name.includes("Tu Bishvat") || name.includes("Tu BiShvat")) {
    return "Tu Bishvat";
  }
  if (name.includes("Tisha B'Av") || name.includes("Tisha BAv")) {
    return "Tisha B'Av";
  }
  if (name.includes("Yom HaShoah")) {
    return "Yom HaShoah";
  }
  if (name.includes("Yom HaZikaron")) {
    return "Yom HaZikaron";
  }
  if (name.includes("Yom HaAtzmaut")) {
    return "Yom HaAtzmaut";
  }
  if (name.includes("Lag BaOmer")) {
    return "Lag BaOmer";
  }
  if (name.startsWith("Erev ")) {
    return name; // Keep "Erev X" as-is
  }

  return name;
}

/**
 * Check if a holiday should be excluded for Israel calendar.
 * Israel uses 7-day Passover (no 8th day), 1-day Shavuot (no 2nd day),
 * and 1-day Rosh Hashanah (no 2nd day — though RH is 2 days in Israel too).
 */
function isIsraelHoliday(hebrewDate: string): boolean {
  // Extract month and day from Hebrew date string (e.g., "22 Nisan 5787")
  const parts = hebrewDate.split(" ");
  if (parts.length < 2) return true;

  const dayPart = parts[0];
  const monthName = parts[1];
  if (dayPart === undefined || monthName === undefined) return true;

  const day = parseInt(dayPart, 10);

  // Passover: Israel has 7 days (15-21 Nisan), Diaspora has 8 days (15-22 Nisan)
  // Exclude day 22 Nisan (8th day of Passover in Diaspora)
  if ((monthName === "Nisan" || monthName === "1 Nisan") && day === 22) {
    return false;
  }

  // Shavuot: Israel has 1 day (6 Sivan), Diaspora has 2 days (6-7 Sivan)
  // Exclude day 7 Sivan (2nd day of Shavuot in Diaspora)
  if ((monthName === "Sivan" || monthName === "1 Sivan") && day === 7) {
    return false;
  }

  return true;
}

/**
 * Get Israeli/Jewish holidays for a given Gregorian year using the hebcal library.
 */
function israeliHolidays(year: number): Holiday[] {
  const gy = new GregYear(year);
  gy.il = true; // Use Israel calendar (7-day Passover, 1-day Shavuot, etc.)
  const allHolidays = gy.holidays;
  const keys = Object.keys(allHolidays);

  const result: Holiday[] = [];
  const seen = new Set<string>();

  keys.forEach((k) => {
    const events = allHolidays[k];
    if (!events) return;
    events.forEach((e: HolidayEvent) => {
      const desc = e.desc[0]; // English description
      if (
        typeof desc === "string" &&
        CHAG_PATTERNS.some((p) => desc.toLowerCase().includes(p.toLowerCase()))
      ) {
        // e.date is already an HDate instance from hebcal
        const hd = e.date as { greg: () => Date };
        try {
          // greg() returns the date at 21:00 UTC (sunset), so the UTC date
          // is one day before the actual Hebrew calendar date. Add one day.
          const gregDate = hd.greg();
          const date = new Date(gregDate);
          date.setUTCDate(date.getUTCDate() + 1);
          const yyyy = date.getUTCFullYear();
          const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
          const dd = String(date.getUTCDate()).padStart(2, "0");
          const dateStr = `${yyyy}-${mm}-${dd}`;

          // Skip if not in the target year
          if (yyyy !== year) return;

          // Normalize names
          const normalizedName = normalizeHolidayName(desc);
          const hebrewName = e.desc[2] || desc;

          // Filter out Diaspora-only holidays (8th day Passover, 2nd day Shavuot)
          if (!isIsraelHoliday(k)) return;

          // Deduplicate by date + normalized name
          const key = `${dateStr}-${normalizedName}`;
          if (seen.has(key)) return;
          seen.add(key);

          result.push({
            date: dateStr,
            name: normalizedName,
            nameHe: hebrewName,
            category: "israeli",
            color: "#6366f1",
          });
        } catch {
          // Skip dates that can't be converted
        }
      }
    });
  });

  return result;
}

// ─── General holidays (fixed Gregorian dates) ────────────────────────────────

function generalHolidays(year: number): Holiday[] {
  const m = (month: number, day: number) =>
    `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

  return [
    // New Year's Day
    {
      date: m(1, 1),
      name: "New Year's Day",
      nameHe: "ראש השנה הגרגוריאני",
      category: "general",
      color: "#f59e0b",
    },

    // International Women's Day
    {
      date: m(3, 8),
      name: "International Women's Day",
      nameHe: "יום האישה הבינלאומי",
      category: "observances",
      color: "#ec4899",
    },

    // Labor Day
    {
      date: m(5, 1),
      name: "Labor Day",
      nameHe: "יום העבודה",
      category: "general",
      color: "#f59e0b",
    },

    // Holocaust Remembrance Day (fixed dates for 2024-2026)
    ...(year <= 2026
      ? [
          {
            date: m(
              year === 2024 ? 4 : year === 2025 ? 4 : 4,
              year === 2024 ? 24 : year === 2025 ? 15 : 27,
            ),
            name: "Holocaust Remembrance Day",
            nameHe: "יום השואה",
            category: "general",
            color: "#4b5563",
          },
        ]
      : []),

    // Israel Independence Day (fixed dates for 2024-2026)
    ...(year <= 2026
      ? [
          {
            date: m(
              year === 2024 ? 5 : year === 2025 ? 5 : 5,
              year === 2024 ? 8 : year === 2025 ? 1 : 13,
            ),
            name: "Israel Independence Day",
            nameHe: "יום העצמאות",
            category: "general",
            color: "#3b82f6",
          },
        ]
      : []),

    // Memorial Day (fixed dates for 2024-2026)
    ...(year <= 2026
      ? [
          {
            date: m(
              year === 2024 ? 5 : year === 2025 ? 5 : 5,
              year === 2024 ? 7 : year === 2025 ? 1 : 12,
            ),
            name: "Israel Memorial Day",
            nameHe: "יום הזיכרון",
            category: "general",
            color: "#4b5563",
          },
        ]
      : []),

    // Election Day (placeholder)
    ...(year === 2022
      ? [
          {
            date: m(11, 1),
            name: "Election Day",
            nameHe: "יום הבחירות",
            category: "general",
            color: "#8b5cf6",
          },
        ]
      : []),

    // Halloween
    {
      date: m(10, 31),
      name: "Halloween",
      nameHe: "ליל כל הקדושים",
      category: "observances",
      color: "#f97316",
    },

    // Thanksgiving (US - 4th Thursday of November, fixed for 2024-2026)
    ...(year === 2024
      ? [
          {
            date: m(11, 28),
            name: "Thanksgiving",
            nameHe: "יום ההודיה",
            category: "observances",
            color: "#f59e0b",
          },
        ]
      : year === 2025
        ? [
            {
              date: m(11, 27),
              name: "Thanksgiving",
              nameHe: "יום ההודיה",
              category: "observances",
              color: "#f59e0b",
            },
          ]
        : year === 2026
          ? [
              {
                date: m(11, 26),
                name: "Thanksgiving",
                nameHe: "יום ההודיה",
                category: "observances",
                color: "#f59e0b",
              },
            ]
          : []),

    // Christmas
    {
      date: m(12, 25),
      name: "Christmas",
      nameHe: "חג המולד",
      category: "observances",
      color: "#10b981",
    },

    // New Year's Eve
    {
      date: m(12, 31),
      name: "New Year's Eve",
      nameHe: "ליל סילבסטר",
      category: "observances",
      color: "#f59e0b",
    },
  ];
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Get all holidays for a given year.
 */
export function getHolidays(year: number): Holiday[] {
  return [...israeliHolidays(year), ...generalHolidays(year)];
}

/**
 * Get holidays for a specific date.
 */
export function getHolidaysForDate(dateStr: string): Holiday[] {
  const year = parseInt(dateStr.slice(0, 4), 10);
  return getHolidays(year).filter((h) => h.date === dateStr);
}

/**
 * Get holidays for a range of years (server-side only).
 * Returns a flat array of all holidays in the range.
 */
export function getHolidaysRange(fromYear: number, toYear: number): Holiday[] {
  const result: Holiday[] = [];
  for (let year = fromYear; year <= toYear; year++) {
    result.push(...getHolidays(year));
  }
  return result;
}

/**
 * Get all holiday categories.
 */
export const HOLIDAY_CATEGORIES = [
  { id: "israeli", label: "Israeli holidays", labelHe: "חגים ישראלים", defaultColor: "#6366f1" },
  { id: "general", label: "General holidays", labelHe: "חגים כלליים", defaultColor: "#f59e0b" },
  {
    id: "observances",
    label: "Observances",
    labelHe: "אירועים בינלאומיים",
    defaultColor: "#10b981",
  },
] as const;

/**
 * Get default holiday colors.
 */
export function getDefaultHolidayColors(): Record<string, string> {
  return Object.fromEntries(HOLIDAY_CATEGORIES.map((c) => [c.id, c.defaultColor]));
}
