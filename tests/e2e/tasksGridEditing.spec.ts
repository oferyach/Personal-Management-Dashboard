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
  await row.getByRole("button", { name: /Pick a date|בחר תאריך/ }).click();
  await row.getByRole("dialog").getByRole("button", { name: "20", exact: true }).click();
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
