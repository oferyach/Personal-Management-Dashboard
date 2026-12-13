import { expect, type Page } from "@playwright/test";
import { scheduler } from "node:timers/promises";

/**
 * Shared E2E plumbing. Everything here fills *visible* form inputs and submits
 * through the shipped client path (a click on the real submit button), so a
 * passing test means a browser user could actually do it: no invented shortcuts,
 * no direct API calls.
 *
 * E2E-only identity: mirrored literally in scripts/e2e-server.mjs, which creates
 * this account through the real admin:create CLI before the server boots.
 */
export const ADMIN_EMAIL = "e2e-admin@dashboard.local";
export const ADMIN_PASSWORD = "e2e-admin-password-1";
// An ordinary account (role `user`, no factor): the specs that only need a session
// sign in as this one, so they never depend on the admin's factor state.
export const OBSERVER_EMAIL = "e2e-observer@dashboard.local";
export const OBSERVER_PASSWORD = "e2e-observer-password-1";
// A `read_only` account: holds the calendar read grants and none of the write
// grants, so a denied write reads as 403 rather than an unauthenticated 401.
export const READER_EMAIL = "e2e-reader@dashboard.local";
export const READER_PASSWORD = "e2e-reader-password-1";

/** The database file the running server measures, port-derived like the config does. */
export const E2E_DB_PATH = `./data/e2e-${process.env.E2E_PORT ?? 4100}.db`;

/**
 * Fills the one form that offers every name in `fields` as a (non-hidden) control
 * and asks for nothing beyond them - its own required controls must all be names in
 * `fields`. A datetime field is a single `datetime-local` control named `start` or
 * `end`, so passing it a `YYYY-MM-DDTHH:MM` wall clock fills it directly. Tags that
 * form, then clicks that form's own submit button. Throws when the screen is
 * ambiguous - two forms matching would leave a test to guess, which is a UI bug, not
 * something tests should paper over. Optional controls (a Quick Add field with a
 * `defaultValue`, say) may be passed without being required.
 *
 * Returns the required-name set it filled, so a test can assert what it meant.
 */
export async function fillVisibleForm(
  page: Page,
  fields: Record<string, string>,
): Promise<string[]> {
  const wanted = Object.keys(fields).slice().sort();
  const state = await page.evaluate((payload: Record<string, string>) => {
    const controlsOf = (form: HTMLElement): Element[] =>
      Array.from(
        form.querySelectorAll(
          'input:not([type="submit"]):not([type="hidden"]):not([disabled]), select:not([disabled])',
        ),
      );
    const nameOf = (control: Element) => control.getAttribute("name") ?? "";
    const offers = (names: string[], name: string): boolean => names.includes(name);
    const covers = (required: string, names: string[]): boolean => names.includes(required);

    const forms = Array.from(document.querySelectorAll("form"));
    const key = Object.keys(payload).slice().sort().join("|");
    const matches = forms.filter((form) => {
      const controls = controlsOf(form);
      const names = controls.map(nameOf);
      const required = controls.filter((c) => c.hasAttribute("required")).map(nameOf);
      // Every asked-for name must exist, and the form must not demand a name we
      // are not prepared to fill.
      return (
        Object.keys(payload).every((name) => offers(names, name)) &&
        required.every((name) => covers(name, Object.keys(payload)))
      );
    });
    if (matches.length !== 1) return { count: matches.length, wanted: key };

    const form = matches[0];
    if (!form) return { count: matches.length, wanted: key };
    form.setAttribute("data-pmd-filled", key);
    return { count: 1, wanted: key };
  }, fields);

  if (state.count !== 1) {
    throw new Error(
      `expected exactly one form offering ${state.wanted} on this screen, found ${state.count}`,
    );
  }

  const matchedForm = page.locator("form[data-pmd-filled]").first();
  for (const [name, value] of Object.entries(fields)) {
    const field = matchedForm.locator(`[name=${JSON.stringify(name)}]`);
    if ((await field.count()) === 0) {
      throw new Error(`no control named "${name}" on the filled form`);
    }
    if ((await field.evaluate((element) => element.tagName)) === "SELECT") {
      await field.selectOption(value);
    } else {
      await field.fill(value);
    }
  }

  const submit = matchedForm.locator("button[type='submit']").first();
  await submit.click();
  return wanted;
}

/** Signs in through the visible login form and waits for the landing screen. */
export async function signIn(page: Page, email: string, password: string): Promise<void> {
  await page.goto("/login");
  await fillVisibleForm(page, { email, password });
  // The hand-off is client-side: the form posts to Better Auth, then the router
  // pushes the landing screen. A test that navigates before that push races it and
  // ends up back on "/", losing the address it meant to read.
  await expect(page).not.toHaveURL(/\/login/, { timeout: 15_000 });
}

/** Whole-page text, for asserting localized copy next to machine codes. */
export async function bodyText(page: Page): Promise<string> {
  const body = await page.evaluate(() => document.body?.innerText ?? "");
  return body.replace(/\s+/g, " ");
}

/** The rendered otpauth:// machine value (an enrollment shows it exactly once). */
export async function otpauthUri(page: Page): Promise<string> {
  const values = await page.evaluate(() =>
    Array.from(document.querySelectorAll("dd")).map((cell) => cell.textContent.trim()),
  );
  const found = values.find((value: string) => value.startsWith("otpauth://"));
  return found ?? "";
}

/** Wait after a server-action navigation before trusting the re-rendered DOM. */
export const MUTATION_SETTLE_MS = 220;

/** Returns the "name<US>value" lines of every visible control inside the first row that carries the `task-row-` marker. */
export async function formControls(page: Page): Promise<string[]> {
  const rows = await page.evaluate<string[]>(
    `(() => {
      const marker = new RegExp("task-row-\\\\S+");
      const cells = [...document.querySelectorAll("td")].filter((cell) => marker.test(cell.innerHTML));
      if (cells.length === 0) return [];
      const controls = cells[0].querySelectorAll?.("td") ?? [];
      const cell = [...document.querySelectorAll("td")].find((c) => marker.test(c.innerHTML));
      const fields = [...(cell?.querySelectorAll("input, select") ?? [])];
      return fields.map((f) => {
        const el = f;
        const value = el.tagName === "SELECT" ? (el.options?.[el.selectedIndex]?.getAttribute("data-value") ?? el.value) : (el.getAttribute("value") ?? el.value);
        return el.getAttribute("name") + String.fromCharCode(31) + value;
      });
    })()`,
  );
  return rows;
}

/** Id of the first row rendered with the `task-row-` marker. */
export async function firstTaskRowId(page: Page): Promise<string> {
  const field = page.locator('input[name="taskId"]').first();
  await expect(field).toBeAttached();
  const id = await field.getAttribute("value");
  if (id === null) throw new Error("no saved task row on the page");
  return id;
}

/** Opens the first row's edit form, retitles it, and submits. */
export async function saveFirstTaskRow(page: Page, title: string): Promise<string> {
  await page.goto(`/tasks?edit=${encodeURIComponent(await firstTaskRowId(page))}`);
  await scheduler.wait(MUTATION_SETTLE_MS);
  const form = page.locator('form[action]:has(input[name="taskId"])').first();
  await form.locator('input[name="title"]').fill(title);
  await form.locator('button[name="update"]').click();
  await scheduler.wait(MUTATION_SETTLE_MS);
  await expect(page).toHaveURL(/tasks/);
  return title;
}
