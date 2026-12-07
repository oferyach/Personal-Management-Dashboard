import { expect, test } from "@playwright/test";

import { OBSERVER_EMAIL, OBSERVER_PASSWORD, signIn } from "./helpers";

/**
 * Packet 2D.3 gate for the transient confirmation.
 *
 * A saved change is confirmed by a card that floats over the bottom edge of the
 * viewport and dismisses itself a few seconds later, so the list under it stays
 * readable without a reload or a click - `pointer-events: none` keeps it from
 * covering the controls it happens to sit on. A failure keeps its place in the
 * flow instead: an item that could not be saved must still be findable after the
 * notice is gone, so nothing about it fades.
 *
 * The copy is read from the dictionary (the locale follows the browser), so the
 * assertions ride the machine code chip beside the sentence rather than the
 * sentence. `e2e-observer` is an ordinary `user` account: it reaches the task
 * screens but never the privileged ones.
 */
test("the saved change confirms itself at the bottom edge, then dismisses itself", async ({
  page,
}) => {
  const marker = `toast spec ${(Math.random() * 1e9) | 0}`;
  await signIn(page, OBSERVER_EMAIL, OBSERVER_PASSWORD);

  // A row is born through the create form the console offers; the confirmation
  // arrives with the write itself, no further navigation.
  await page.goto("/tasks?create=1");
  const titleField = page.locator("#title").first();
  await expect(titleField).toBeVisible();
  await titleField.fill(`Task for the toast spec ${marker}`);
  await page.locator('form:has(#title) button[type="submit"]').first().click();

  const confirmation = page.locator('[role="status"][data-done="taskCreated"]');
  await expect(confirmation).toHaveText(/taskCreated/);

  // Floating, not flowing: out of the document, in the lower part of the viewport.
  await expect(confirmation).toHaveCSS("position", "fixed");
  await expect(confirmation).toHaveCSS("opacity", "1");
  const viewport = page.viewportSize();
  expect(viewport).not.toBeNull();
  const bottom = await confirmation.evaluate((el) => el.getBoundingClientRect().bottom);
  expect(bottom).toBeGreaterThan(viewport!.height * 0.75);

  // Gone a few seconds later, with no reload and no click. The card cannot be
  // dismissed by hand: it takes no pointer events.
  await expect(confirmation).toHaveCSS("opacity", "0", { timeout: 15_000 });
  await expect(confirmation).toBeVisible(); // hidden only by transparency
  await expect(confirmation).toHaveCSS("pointer-events", "none");

  // Re-reading the same address must not replay the confirmation: the claim is
  // taken once per change, while the list still reports the saved row.
  await page.reload();
  await expect(page.locator('[role="status"]')).toHaveCount(0);
  await expect(page.getByRole("row", { name: new RegExp(marker) })).toBeVisible();
});

test("a failure keeps its place instead of dismissing itself", async ({ page }) => {
  await signIn(page, OBSERVER_EMAIL, OBSERVER_PASSWORD);
  await page.goto("/tasks?notice=task_status_missing");

  const notice = page.locator('[role="alert"][data-notice="task_status_missing"]');
  await expect(notice).toHaveText(/task_status_missing/);

  // In the flow and fully opaque: nothing about a refusal fades.
  await expect(notice).toHaveCSS("position", "static");
  await expect(notice).toHaveCSS("opacity", "1");

  // It is still there after a success would have vanished.
  await page.waitForTimeout(6_000);
  await expect(notice).toHaveCSS("opacity", "1");
});
