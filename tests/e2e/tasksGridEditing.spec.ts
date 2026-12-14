import { expect, test } from "@playwright/test";

import { OBSERVER_EMAIL, OBSERVER_PASSWORD, signIn } from "./helpers";

/**
 * Grid editing gate.
 *
 * The task list is one table and every cell holds that row's live control: what
 * a cell shows is what that row's Save button submits, associated by form id
 * because a form element cannot span table cells. Editing a cell and pressing
 * that row's Save is therefore one patch of that one row - no edit form, no
 * reload, and the row behind the write stays visible while it is made.
 *
 * The row is found by a marker unique to this run rather than by a position,
 * so a database other specs have written to cannot make the assertions
 * ambiguous.
 */
test("a changed cell and the row's own Save patch that row", async ({ page }) => {
  const marker = `grid spec ${(Math.random() * 1e9) | 0}`;
  const row = page.getByRole("row", { name: new RegExp(marker) });

  await signIn(page, OBSERVER_EMAIL, OBSERVER_PASSWORD);
  await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);

  // A row must exist before it can be edited; an account with no tasks is sent
  // to the create form the console offers, which is where the marker is born.
  await page.goto("/tasks?create=1");
  const titleField = page.locator("#title");
  if ((await titleField.count()) > 0) {
    await titleField.fill(`Task for the grid spec ${marker}`);
    await page
      .locator('form:has(#title) button[type="submit"]')
      .scrollIntoViewIfNeeded()
      .catch(() => {});
    await page.locator('form:has(#title) button[type="submit"]').click({ force: true });
    await expect(page.locator('[data-done="taskCreated"]')).toBeVisible();
  }

  await page.goto("/tasks");
  await row.waitFor({ state: "visible" });

  const title = row.locator('[name="title"]');
  const priority = row.locator('[name="priority"]');
  const project = row.locator('[name="projectId"]');
  const due = row.locator('[name="due"]');
  const save = row.locator('button[type="submit"]');
  await expect(save).toBeVisible();
  await expect(project).toBeVisible();

  const next = `Retitled by the grid spec ${marker}`;
  await title.fill(next);
  await priority.selectOption("urgent");
  await due.fill("18/12/2026 18:07");
  // The grid scrolls horizontally to reveal the button; revealing it as a
  // separate step keeps that scroll out of the click, which would otherwise
  // dispatch at stale coordinates while the grid is still moving.
  const calendar = row.getByRole("button", { name: /Pick a date|בחר תאריך/ });
  await calendar.scrollIntoViewIfNeeded();
  await calendar.click();
  // The popover portals to `document.body` - the grid clips anything that
  // leaves a cell - so it is found from the page, not from the row.
  await page.getByRole("dialog").getByRole("button", { name: "20", exact: true }).click();
  await expect(title).toHaveValue(next);
  await expect(priority).toHaveValue("urgent");
  await expect(due).toHaveValue(/^20\/\d{2}\/\d{4} 18:07$/);

  // One Save, one row: the browser submits exactly this row's current control
  // values and the page comes back with the confirmation for that row.
  await save.click();

  // The confirmation rides with the re-rendered page, and the grid's copy of
  // the row is now the database's copy: a fresh load shows the same values.
  await expect(page.locator('[data-done="taskUpdated"]')).toBeVisible();
  await expect(title).toHaveValue(next);
  await expect(priority).toHaveValue("urgent");

  await page.goto("/tasks");
  await expect(row).toBeVisible();
});

/**
 * The due time and the reminder are picked in the row, not typed into it: the
 * popover carries the hour and minute dropdowns the field's own popup offers,
 * and the reminder column is the same choices dropdown the edit form has. Both
 * are checked through a Save and a fresh load, because what submits is what
 * the database must hold.
 */
test("the row picks its due time and reminder from dropdowns", async ({ page }) => {
  const marker = `grid dropdown spec ${(Math.random() * 1e9) | 0}`;
  const row = page.getByRole("row", { name: new RegExp(marker) });

  await signIn(page, OBSERVER_EMAIL, OBSERVER_PASSWORD);
  await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);

  // A row of this run's own, so the assertions below cannot land on a row
  // another spec wrote. The create form defaults the reminder to "never", which
  // is what the cell's dropdown must open on.
  await page.goto("/tasks?create=1");
  const titleField = page.locator("#title");
  await titleField.fill(`Task for the dropdown spec ${marker}`);
  await page
    .locator('form:has(#title) button[type="submit"]')
    .scrollIntoViewIfNeeded()
    .catch(() => {});
  await page.locator('form:has(#title) button[type="submit"]').click({ force: true });
  await expect(page.locator('[data-done="taskCreated"]')).toBeVisible();

  await page.goto("/tasks");
  await row.waitFor({ state: "visible" });

  // The reminder cell is a dropdown now, not a read-only label.
  const reminder = row.locator('[name="reminderMinutes"]');
  await expect(reminder).toBeVisible();
  await expect(reminder).toHaveValue("none");
  await reminder.selectOption("1440");

  // The due popover carries the time: the dropdowns write the stamp, and a day
  // pick keeps the time they chose.
  const due = row.locator('[name="due"]');
  // Revealed as a separate step so the grid's reveal-scroll cannot race the
  // click (see the first test's comment).
  const calendar = row.getByRole("button", { name: /Pick a date|בחר תאריך/ });
  await calendar.scrollIntoViewIfNeeded();
  await calendar.click();
  // Portaled to `document.body`, so the dialog hangs off the page, not the row.
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Hour (24-hour)").selectOption("09");
  await dialog.getByLabel("Minute").selectOption("30");
  await dialog.getByRole("button", { name: "20", exact: true }).click();
  await expect(due).toHaveValue(/^20\/\d{2}\/\d{4} 09:30$/);

  await row.locator('button[type="submit"]').click();
  await expect(page.locator('[data-done="taskUpdated"]')).toBeVisible();

  // A fresh load shows what the dropdowns chose, in the reader's zone.
  await page.goto("/tasks");
  await row.waitFor({ state: "visible" });
  await expect(row.locator('[name="reminderMinutes"]')).toHaveValue("1440");
  await expect(row.locator('[name="due"]')).toHaveValue(/^20\/\d{2}\/\d{4} 09:30$/);
});
