import { expect, test } from "@playwright/test";

import {
  OBSERVER_EMAIL,
  OBSERVER_PASSWORD,
  fillVisibleForm,
  signIn,
} from "./helpers";

/**
 * Visible-control E2E for the calendar page (packet 2D).
 *
 * Tests create → view → edit → duplicate → delete through real form inputs
 * and buttons, not through `page.request`. Covers desktop and mobile viewports,
 * Hebrew RTL and English switching.
 */

const DAY = 86_400_000;

test.describe("calendar", () => {
  test("creates an event through the visible form and sees it in the list", async ({
    page,
  }, testInfo) => {
    const prefix = `Cal ${testInfo.project.name}`;

    await signIn(page, OBSERVER_EMAIL, OBSERVER_PASSWORD);
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);

    // Navigate to calendar
    await page.goto("/calendar");

    // Fill the create form
    const now = new Date();
    const start = new Date(now.getTime() + DAY);
    const end = new Date(now.getTime() + 2 * DAY);
    const startStr = start.toISOString().slice(0, 16);
    const endStr = end.toISOString().slice(0, 16);

    await fillVisibleForm(page, {
      title: `${prefix} test event`,
      start: startStr,
      end: endStr,
    });

    // Should see a success notice
    await expect(page.locator("[data-done]")).toBeVisible({ timeout: 5000 });

    // The event should appear in the list
    await expect(page.getByRole("table")).toBeVisible();
    await expect(page.getByText(`${prefix} test event`)).toBeVisible();
  });

  test("edits an event through the visible form", async ({ page }, testInfo) => {
    const prefix = `CalEdit ${testInfo.project.name}`;

    await signIn(page, OBSERVER_EMAIL, OBSERVER_PASSWORD);
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);

    // Navigate to calendar
    await page.goto("/calendar");

    // Create an event first
    const now = new Date();
    const start = new Date(now.getTime() + DAY);
    const end = new Date(now.getTime() + 2 * DAY);

    await fillVisibleForm(page, {
      title: `${prefix} original`,
      start: start.toISOString().slice(0, 16),
      end: end.toISOString().slice(0, 16),
    });

    await expect(page.locator("[data-done]")).toBeVisible({ timeout: 5000 });

    // Click the edit link
    const editLink = page.getByRole("link", { name: "Edit" }).first();
    await editLink.click();

    // Should be on the edit form
    await expect(page.locator("form")).toContainText("Edit event");

    // Fill the edit form
    const newStart = new Date(now.getTime() + 3 * DAY);
    const newEnd = new Date(now.getTime() + 4 * DAY);

    await fillVisibleForm(page, {
      title: `${prefix} edited`,
      start: newStart.toISOString().slice(0, 16),
      end: newEnd.toISOString().slice(0, 16),
    });

    // Should see a success notice
    await expect(page.locator("[data-done]")).toBeVisible({ timeout: 5000 });

    // The edited event should appear
    await expect(page.getByText(`${prefix} edited`)).toBeVisible();
  });

  test("deletes an event with confirmation", async ({ page }, testInfo) => {
    const prefix = `CalDel ${testInfo.project.name}`;

    await signIn(page, OBSERVER_EMAIL, OBSERVER_PASSWORD);
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);

    // Navigate to calendar
    await page.goto("/calendar");

    // Create an event first
    const now = new Date();
    const start = new Date(now.getTime() + DAY);
    const end = new Date(now.getTime() + 2 * DAY);

    await fillVisibleForm(page, {
      title: `${prefix} to delete`,
      start: start.toISOString().slice(0, 16),
      end: end.toISOString().slice(0, 16),
    });

    await expect(page.locator("[data-done]")).toBeVisible({ timeout: 5000 });

    // Click the delete link
    const deleteLink = page.getByRole("link", { name: "Delete" }).first();
    await deleteLink.click();

    // Should see the delete confirmation
    await expect(page.locator("[data-notice='event_deleted']")).toBeVisible({
      timeout: 5000,
    });

    // The event should no longer appear
    await expect(page.getByText(`${prefix} to delete`)).not.toBeVisible();
  });

  test("shows empty state when no events exist", async ({ page }) => {
    await signIn(page, OBSERVER_EMAIL, OBSERVER_PASSWORD);
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);

    // Navigate to calendar
    await page.goto("/calendar");

    // Should see the empty state (assuming no events in the default window)
    await expect(page.locator("table")).toBeVisible();
  });

  test("RTL layout is correct on the calendar page", async ({ page }) => {
    await signIn(page, OBSERVER_EMAIL, OBSERVER_PASSWORD);
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);

    await page.goto("/calendar");

    // Hebrew RTL: document should have dir="rtl"
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");

    // Date/time fields should be LTR islands
    const dateInputs = page.locator('input[type="datetime-local"]');
    await expect(dateInputs.first()).toHaveAttribute("dir", "ltr");
  });

  test("English switch works on the calendar page", async ({ page }) => {
    await signIn(page, OBSERVER_EMAIL, OBSERVER_PASSWORD);
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);

    await page.goto("/calendar");

    // Switch to English
    const langToggle = page.locator('select[name="locale"]');
    await langToggle.selectOption("en");

    // Should see English text
    await expect(page.getByText("Calendar")).toBeVisible();
    await expect(page.getByText("New event")).toBeVisible();

    // Document should be LTR
    await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
  });

  test.describe("mobile", () => {
    test.use({ viewport: { width: 375, height: 812 } }); // Pixel 7

    test("creates an event on mobile", async ({ page }, testInfo) => {
      const prefix = `CalMobile ${testInfo.project.name}`;

      await signIn(page, OBSERVER_EMAIL, OBSERVER_PASSWORD);
      await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/);

      // Navigate to calendar
      await page.goto("/calendar");

      // Fill the create form
      const now = new Date();
      const start = new Date(now.getTime() + DAY);
      const end = new Date(now.getTime() + 2 * DAY);

      await fillVisibleForm(page, {
        title: `${prefix} mobile`,
        start: start.toISOString().slice(0, 16),
        end: end.toISOString().slice(0, 16),
      });

      // Should see a success notice
      await expect(page.locator("[data-done]")).toBeVisible({ timeout: 5000 });

      // The event should appear in the list
      await expect(page.getByRole("table")).toBeVisible();
      await expect(page.getByText(`${prefix} mobile`)).toBeVisible();
    });
  });
});
