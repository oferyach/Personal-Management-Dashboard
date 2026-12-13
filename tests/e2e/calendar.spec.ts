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

// Titles carry a run tag: both projects share one account and therefore one
// event store, and rows created by earlier runs are still in it.
const RUN_TAG = Date.now().toString(36);

/**
 * Opens the Quick Add modal by clicking a day cell. The month grid is the only
 * `grid-cols-7` container on the page, and every cell is a button, so the cell
 * locator stays independent of the grid's class churn. The cell clicked is
 * *today's*: the event the flow creates starts a day after the prefill, so it
 * is in the future - and inside the agenda window - at whatever hour the suite
 * runs. The muted (other-month) cells are excluded so the day number cannot
 * match a leading or trailing cell of a neighbouring month.
 */
async function openQuickAdd(page: import("@playwright/test").Page): Promise<void> {
  const today = new Date().getDate();
  const cell = page
    .locator('div[class*="grid-cols-7"] button:not([class*="bg-muted"])')
    .filter({ has: page.locator(`span:text-is("${today}")`) });
  await expect(cell).toHaveCount(1, { timeout: 10_000 });
  // The sticky top bar owns the viewport's top strip at mobile width, and a
  // cell the browser scrolls flush to that edge sits underneath it - the first
  // repair run's trace shows the tap intercepted by the header and retried
  // until the test timed out. Centring the cell in the viewport first puts it
  // clear of the bar, which is also what a reader's thumb does.
  await cell.evaluate((el) => el.scrollIntoView({ block: "center" }));
  // A plain click, not a forced one: Playwright waits for the cell to stop
  // moving before it presses. The old forced click on cell 0 skipped that wait
  // and landed on whatever the re-laying-out grid had put under the stale
  // coordinates - on mobile, that was the navigation's OneDrive link.
  await cell.click();
  await expect(page.locator("form:has(#qa-title)")).toBeVisible();
}

/**
 * Reads the form's two datetime fields back out of their text stamps.
 * `DateTimeField` renders one `DD/MM/YYYY HH:mm` input per field, so the test can
 * shift whole days without re-deriving local clocks.
 */
async function readPrefill(page: import("@playwright/test").Page) {
  const read = async (base: "start" | "end") => {
    const value = await page.locator(`input[name="${base}"]`).inputValue();
    if (!value) {
      throw new Error(`the ${base} field is not fully prefilled`);
    }
    return value;
  };
  return { start: await read("start"), end: await read("end") };
}

/**
 * Pushes a `DD/MM/YYYY HH:mm` wall clock by whole days. The arithmetic happens
 * in wall space (a UTC Date as a scratch pad), so no offset conversion can move
 * the clock the field will submit - it holds a wall value, not an instant.
 */
function shiftDays(wall: string, days: number): string {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2})$/.exec(wall);
  if (m === null) throw new Error(`not a wall clock: "${wall}"`);
  const moved = new Date(
    Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]), Number(m[4]), Number(m[5])),
  );
  moved.setUTCDate(moved.getUTCDate() + days);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(moved.getUTCDate())}/${pad(moved.getUTCMonth() + 1)}/${moved.getUTCFullYear()} ${pad(moved.getUTCHours())}:${pad(moved.getUTCMinutes())}`;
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

    // The agenda row's Edit link carries the id; the row is found by this
    // test's own title so an event left by an earlier run cannot be picked
    // up instead. Following it is how the server edit screen is reached.
    await page
      .locator("tr")
      .filter({ hasText: title })
      .locator('a[href*="calendar?edit="]')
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
      .locator("tr")
      .filter({ hasText: title })
      .locator('a[href*="calendar?delete="]')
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

    // An event window nothing can fall inside: the agenda reads `from` and `to`
    // straight off the query, so a window in 2030 is empty no matter what other
    // specs have created in this browser's account.
    await page.goto("/calendar?from=2030-01-01T00%3A00%3A00.000Z&to=2030-01-08T00%3A00%3A00.000Z");

    // The agenda table is rendered only for a non-empty window, so its absence
    // is the empty state; the grid above it is still there. The weekday header
    // row shares the `grid-cols-7` class, so the cells grid is named by the
    // class only it carries.
    await expect(page.getByRole("table")).toHaveCount(0);
    await expect(page.locator('div[class*="auto-rows-fr"]')).toBeVisible();

    // The agenda card always renders now, so an empty window shows its
    // empty-state note. Targeted by test id because the copy is in the
    // account's language (Hebrew for this profile) and the muted class alone
    // also matches the page subtitle, the user email and the role label.
    await expect(page.getByTestId("calendar-empty")).toBeVisible();
  });

  test("keeps datetime controls LTR inside the RTL shell", async ({ page }) => {
    // The observer profile's saved language is Hebrew, so this is the default
    // reading direction for the whole page and for its visible form.
    await signIn(page, OBSERVER_EMAIL, OBSERVER_PASSWORD);
    await page.goto("/calendar");
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");

    await openQuickAdd(page);

    // The form itself sits in the RTL flow, but the datetime stamp is
    // direction-neutral, so the picker's text input keeps its own `dir="ltr"`
    // (one input, not five selects in a wrapper) and the submit button
    // remains reachable.
    const startField = page.locator('input[name="start"]');
    const endField = page.locator('input[name="end"]');
    await expect(startField).toBeVisible();
    await expect(endField).toBeVisible();
    await expect(startField).toHaveAttribute("dir", "ltr");
    await expect(endField).toHaveAttribute("dir", "ltr");
    await expect(page.locator('form:has(#qa-title) button[type="submit"]')).toBeEnabled();

    // The prefill opens on the clicked day at 09:00, which is already past for
    // most of the day, so the probe shifts both fields a day forward like every
    // other create flow here; the action refuses a past start, and a submission
    // it refuses would prove nothing about the direction.
    const prefill = await readPrefill(page);
    await fillVisibleForm(page, {
      title: "Cal rtl probe event",
      start: shiftDays(prefill.start, 1),
      end: shiftDays(prefill.end, 1),
    });
    await expect(page.locator('[data-done="eventCreated"]')).toBeVisible({
      timeout: 5_000,
    });
  });

  test("the date and time picker is 24-hour and never shows AM/PM", async ({ page }) => {
    // The native control was replaced precisely because its popup follows the
    // browser's language and renders AM/PM. This pins the replacement's
    // contract: the field is a DD/MM/YYYY HH:mm stamp, and the popup it opens
    // is drawn 24-hour - a labelled time row and no meridiem marker anywhere.
    await signIn(page, OBSERVER_EMAIL, OBSERVER_PASSWORD);
    await page.goto("/calendar");
    await openQuickAdd(page);

    // The field holds the locale-neutral stamp: slashes and a colon, and no
    // meridiem marker - not the reordered or AM/PM value a 12-hour locale's
    // native control produced.
    const startValue = await page.locator('input[name="start"]').inputValue();
    expect(startValue).toContain("/");
    expect(startValue).toContain(":");
    expect(startValue).not.toContain("AM");
    expect(startValue).not.toContain("PM");

    // Open the picker and prove it is 24-hour.
    await page.locator('button[aria-label="Open date and time picker"]').first().click();
    const dialog = page.locator('[role="dialog"]').first();
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Time (24h)");
    await expect(dialog).not.toContainText("AM");
    await expect(dialog).not.toContainText("PM");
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

    // The single datetime text input is the first control the reader touches
    // at this width, and being in the viewport is what the old assertion checked.
    await expect(page.locator('input[name="start"]')).toBeInViewport();

    // As everywhere else, the prefill's 09:00 is in the past for most of the
    // day, so both fields move a day forward before submitting.
    const prefill = await readPrefill(page);
    await fillVisibleForm(page, {
      title: "Cal mobile spec event",
      start: shiftDays(prefill.start, 1),
      end: shiftDays(prefill.end, 1),
    });
    // The chip is the completion signal at this width; the agenda list itself is
    // only rendered in the desktop-scale layout.
    await expect(page.locator('[data-done="eventCreated"]')).toBeVisible({
      timeout: 5_000,
    });
  });
});
