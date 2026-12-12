import { test, expect } from "playwright/test";

test("a saved departure receipt expires when its workbench is disposed", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-ready", "true");

  await page.evaluate(async () => {
    window.departureReceipt = await window.demo.prepareDeparture("first");
  });
  expect(await page.evaluate(() => window.departureReceipt.status)).toBe(
    "saved",
  );
  expect(await page.evaluate(() => window.departureReceipt.isCurrent())).toBe(
    true,
  );

  await page.evaluate(() => window.demo.dispose("first"));
  expect(await page.evaluate(() => window.departureReceipt.isCurrent())).toBe(
    false,
  );
});
