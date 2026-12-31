import path from "node:path";
import { expect, test } from "@playwright/test";

const SYNTHETIC_BILL_PATH = path.resolve(
  process.cwd(),
  "eval/synthetic/syn-kirana-001.png"
);

test("login and cross-shop isolation: Shop A uploads, views image & downloads CSV; Shop B logs in and cannot access Shop A bill", async ({
  page,
}) => {
  const unique = Date.now();
  const emailA = `e2e-shop-a-${unique}@example.com`;
  const emailB = `e2e-shop-b-${unique}@example.com`;
  const password = "Password123!";

  // 1. Shop A signs up, exports CSV, and uploads synthetic bill syn-kirana-001.png
  await page.goto("/signup");
  await page.getByLabel("Shop name").fill("E2E Shop A");
  await page.getByLabel("Owner email").fill(emailA);
  await page.getByLabel("Password (min 8 characters)").fill(password);
  await page.getByRole("button", { name: "Create shop account" }).click();

  await expect(page).toHaveURL(/\/$/);

  // Summary CSV download works under strict preview security headers
  const listDownloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: /Summary CSV/i }).click();
  const listDownload = await listDownloadPromise;
  expect(listDownload.suggestedFilename()).toBe("pramaan-bills.csv");

  // Upload a synthetic bill (never real data)
  await page.getByRole("link", { name: /Upload bill/i }).click();
  await expect(page).toHaveURL(/\/upload/);
  await page.locator("#bill-files").setInputFiles(SYNTHETIC_BILL_PATH);
  await page.getByRole("button", { name: "Upload bill" }).click();
  await expect(page.getByText(/Bill uploaded/i)).toBeVisible();

  await page.getByRole("link", { name: /View bills list/i }).click();
  await expect(page).toHaveURL(/\/$/);

  // Open Shop A's uploaded bill
  const billLink = page.locator('a[href^="/bills/"]').first();
  await expect(billLink).toBeVisible();
  await billLink.click();
  await expect(page).toHaveURL(/\/bills\/[0-9a-f-]+$/);
  const billAUrl = page.url();

  // Confirm CSP & signed S3 headers allow bill image rendering + per-bill CSV download
  const billImg = page.locator("img").first();
  await expect(billImg).toBeVisible();
  await expect
    .poll(async () =>
      billImg.evaluate((img: HTMLImageElement) => img.naturalWidth)
    )
    .toBeGreaterThan(0);

  const billCsvPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: /Download CSV/i }).click();
  const billCsv = await billCsvPromise;
  expect(billCsv.suggestedFilename()).toMatch(/\.csv$/);

  await page.getByRole("button", { name: /Log out/i }).click();
  await expect(page).toHaveURL(/\/login/);

  // 2. Shop B signs up, logs out, signs back in via /login, and probes Shop A's bill
  await page.goto("/signup");
  await page.getByLabel("Shop name").fill("E2E Shop B");
  await page.getByLabel("Owner email").fill(emailB);
  await page.getByLabel("Password (min 8 characters)").fill(password);
  await page.getByRole("button", { name: "Create shop account" }).click();
  await expect(page).toHaveURL(/\/$/);

  await page.getByRole("button", { name: /Log out/i }).click();
  await expect(page).toHaveURL(/\/login/);

  await page.getByLabel("Email").fill(emailB);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/$/);

  // Shop B's bills list must not show Shop A's bill
  await expect(page.getByText("No matching bills")).toBeVisible();

  // Direct cross-shop navigation to Shop A's bill URL must fail cleanly (404 / Bill not found)
  await page.goto(billAUrl);
  await expect(page.getByText(/Bill not found/i)).toBeVisible();
});
