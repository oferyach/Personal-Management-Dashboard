import { expect, test } from "@playwright/test";

import { OBSERVER_EMAIL, OBSERVER_PASSWORD, fillVisibleForm, signIn } from "./helpers";

/**
 * Visible-control E2E for the calendar page (packet 2D).
 *
 * Creating an event happens through the Quick Add modal, which the calendar grid
 * opens when a day cell (month view) is clicked. Editing and deleting run through
 * the agenda table's row links, which load the server-rendered `?edit=` and
 * `?delete=` screens. Tests drive those controls, never `page.request`.
 */

const DAY = 86_400_000;

// Titles carry a run tag: both projects share one account and therefore one
// event store, and rows created by earlier runs are still in it.
const RUN_TAG = Date.now().toString(36);

/**
 * Opens the Quick Add modal by clicking a day cell. The month grid is the only
 * `grid-cols-7` container on the page, and every cell is a button, so the cell
 * locator stays independent of the grid's class churn. Cell 15 sits mid-month,
 * always inside the agenda window.
 */
async function openQuickAdd(page: import("@playwright/test").Page): Promise<void> {
  // The click is forced because the grid re-measures its own rows as the page
  // lays out, so Playwright never sees a stable box. The assertion right after
  // still requires the modal to have opened, which only the cell's handler does.
  await page.locator('div[class*="grid-cols-7"] button').nth(0).click({ force: true });
  await expect(page.locator("form:has(#qa-title)")).toBeVisible();
}

/** Reads the ISO minute stamps out of the Quick Add form so the test submits
 * whole numbers of days ahead of now rather than re-deriving local clocks. */
async function readPrefill(page: import("@playwright/test").Page) {
  const start = page.locator('input:visible[name="start"]');
  const end = page.locator('input:visible[name="end"]');
  return {
    start: (await start.inputValue()) as string,
    end: (await end.inputValue()) as string,
  };
}

/** Pushes an ISO minute stamp by whole days, keeping the minute precision the
 * datetime-local control uses. */
function shiftDays(iso: string, days: number): string {
  return new Date(new Date(iso).getTime() + days * DAY).toISOString().slice(0, 16);
}

/**
 * Creates an event the way the UI does: click a month-grid day cell, then submit
 * the Quick Add form. The prefilled times are pushed a day forward so the event
 * is inside the agenda window no matter what hour the suite runs at; the
 * confirmation chip proves the row reached the database before the test reads it
 * back from the server-rendered agenda.
 */
async function createVisibleEvent(
  page: import("@playwright/test").Page,
  title: string,
): Promise<void> {
  await openQuickAdd(page);
  const prefill = await readPrefill(page);
  await fillVisibleForm(page, {
    title,
    start: shiftDays(prefill.start, 1),
    end: shiftDays(prefill.end, 1),
  });
  await expect(page.locator('[data-done="eventCreated"]')).toBeVisible({
    timeout: 5_000,
  });
}

test.describe("calendar visible form flow", () => {
  test.describe.configure({ mode: "serial" });

  test("creates an event through the visible form and sees it in the list", async ({
    page,
  }, testInfo) => {
    const title = `Cal ${testInfo.project.name} ${RUN_TAG}`;

    await signIn(page, OBSERVER_EMAIL, OBSERVER_PASSWORD);
    await page.goto("/calendar");

    await createVisibleEvent(page, title);

    await expect(page.getByRole("table")).toBeVisible();
    await expect(page.locator("table").getByText(title)).toBeVisible();
  });

  test("edits the event through the visible form", async ({ page }, testInfo) => {
    const title = `Cal ${testInfo.project.name} ${RUN_TAG} a`;
    const edited = `Cal ${testInfo.project.name} ${RUN_TAG} b`;

    await signIn(page, OBSERVER_EMAIL, OBSERVER_PASSWORD);
    await page.goto("/calendar");

    await createVisibleEvent(page, title);

    // The agenda row's Edit link carries the id; the sibling lookup starts at
    // this test's own title so an event left by an earlier run cannot be picked
    // up instead. Following it is how the server edit screen is reached.
    await page
      .locator(
        `xpath://p[text="${title}"]/following-sibling::p/a[contains(@href,"calendar?edit=")]`,
      )
      .first()
      .click();
    await expect(page).toHaveURL(/\/calendar\?edit=/);
    await expect(page.locator("form:has(#edit-title)")).toBeVisible();

    // The edit screen prefills every required field from the stored event; the
    // test re-reads those stamps and submits them back unchanged alongside the
    // new title, so the only thing written is what the form showed.
    const prefill = await readPrefill(page);
    await fillVisibleForm(page, {
      title: edited,
      start: prefill.start,
      end: prefill.end,
    });
    await expect(page.locator('[data-done="eventUpdated"]')).toBeVisible({
      timeout: 5_000,
    });
    await expect(page.locator("table").getByText(edited)).toBeVisible();
  });

  test("deletes the event through the visible confirm form", async ({ page }, testInfo) => {
    const title = `Cal ${testInfo.project.name} ${RUN_TAG} c`;

    await signIn(page, OBSERVER_EMAIL, OBSERVER_PASSWORD);
    await page.goto("/calendar");

    await createVisibleEvent(page, title);

    await page
      .locator(
        `xpath://p[text="${title}"]/following-sibling::p/a[contains(@href,"calendar?delete=")]`,
      )
      .first()
      .click();
    await expect(page).toHaveURL(/\/calendar\?delete=/);

    // The confirm screen's only controls are hidden ids plus the submit button,
    // so the button is pressed directly rather than through the field filler.
    await page.locator('form:has(input[name="eventId"]) button[type="submit"]').click();
    await expect(page.locator('[data-done="eventDeleted"]')).toBeVisible({
      timeout: 5_000,
    });
    // The row the form acted on is the one whose id the link carried, so the
    // check names that event instead of counting rows left by other runs.
    const deletedId = new URL(page.url()).searchParams.get("delete");
    await page.goto("/calendar");
    await expect(page.locator(`a[href*="calendar?edit=${deletedId}"]`)).toHaveCount(0);
    await expect(page.getByText(title)).toBeHidden();
  });

  test("shows the empty state with no rows when nothing matches", async ({ page }) => {
    await signIn(page, OBSERVER_EMAIL, OBSERVER_PASSWORD);

    // A search term no event can match, so the agenda half is empty no matter
    // what other specs have created in this browser's account.
    await page.goto("/calendar?search=zz-no-such-event-xyz");

    // The agenda table is rendered only for a non-empty window, so its absence
    // is the empty state; the grid above it is still there.
    await expect(page.getByRole("table")).toHaveCount(0);
    await expect(page.locator('div[class*="grid-cols-7"]')).toBeVisible();

    // The agenda SectionCard renders only for a non-empty window, so the
    // empty-state copy is the sole remaining paragraph; its muted class is the
    // styling hook the page puts on it. Asserted via the class because the
    // copy itself is in the account's language (Hebrew for this profile).
    await expect(
      page.locator('p[class*="text-muted-foreground"]').filter({ hasNot: page.locator("a") }),
    ).toBeVisible();
  });

  test("keeps datetime controls LTR inside the RTL shell", async ({ page }) => {
    // The observer profile's saved language is Hebrew, so this is the default
    // reading direction for the whole page and for its visible form.
    await signIn(page, OBSERVER_EMAIL, OBSERVER_PASSWORD);
    await page.goto("/calendar");
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");

    await openQuickAdd(page);

    // The form itself sits in the RTL flow, but ISO datetime stamps are
    // direction-neutral, so both fields stay LTR islands and the submit button
    // remains reachable.
    await expect(page.locator('input:visible[name="start"]')).toHaveAttribute("dir", "ltr");
    await expect(page.locator('input:visible[name="end"]')).toHaveAttribute("dir", "ltr");
    await expect(page.locator('form:has(#qa-title) button[type="submit"]')).toBeEnabled();

    await fillVisibleForm(page, { title: "Cal rtl probe event" });
    await expect(page.locator('[data-done="eventCreated"]')).toBeVisible({
      timeout: 5_000,
    });
  });

  test("visible create flow works at mobile viewport widths", async ({ page }) => {
    // Viewport projects only; the form flow is the month grid's, with the same
    // control set as at desktop width.
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page, OBSERVER_EMAIL, OBSERVER_PASSWORD);

    // At mobile width the calendar defaults to the compact day view; the month
    // override is what keeps this same day-cell grid, and therefore this same
    // Quick Add entry point, at that width. That is the case under test.
    await page.goto("/calendar?view=month");
    await openQuickAdd(page);

    const start = page.locator('input:visible[name="start"]');
    await expect(start).toBeInViewport();

    await fillVisibleForm(page, { title: "Cal mobile spec event" });
    // The chip is the completion signal at this width; the agenda list itself is
    // only rendered in the desktop-scale layout.
    await expect(page.locator('[data-done="eventCreated"]')).toBeVisible({
      timeout: 5_000,
    });
  });
});
